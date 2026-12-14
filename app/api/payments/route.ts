import { NextRequest, NextResponse } from 'next/server'
import { getSession } from '@/lib/session'
import { prisma } from '@/lib/prisma'
import { z } from 'zod'
import { generateTicketNumber, generateTicketQrData } from '@/lib/ticket-generator'
import { createAuditLog } from '@/lib/audit'
import { calcScoreEventType, calcDiasDiferencia, getScoreChange, aplicarCambioScore } from '@/lib/score-calculator'
import { todayMx, endOfDayMx } from '@/lib/timezone'
import { getSaturday, getFriday } from '@/lib/week-utils'
import { crearNotificacion, getDirectoresIds, getGerentesZonalesIds } from '@/lib/notifications'
import { assertNoDoublePayment, DoublePaymentError } from '@/lib/paymentGuard'
import { detectarMora } from '@/lib/moras'

const cashBreakdownSchema = z.object({
  denominacion: z.number().int().positive(),
  cantidad: z.number().int().positive(),
  subtotal: z.number().positive(),
})

const createPaymentSchema = z.object({
  scheduleId: z.string().uuid(),
  metodoPago: z.enum(['CASH', 'CARD', 'TRANSFER']),
  monto: z.number().positive(),
  cambioEntregado: z.number().min(0).default(0),
  notas: z.string().optional(),
  cashBreakdown: z.array(cashBreakdownSchema).optional().default([]),
  // Transferencia
  cuentaDestinoId: z.string().uuid().optional(),
  idTransferencia: z.string().optional(),
  // Flujo nuevo (Fase 1): el UI primero genera un TransferCode y sube
  // la foto, y acá sólo manda el id — la cuenta destino, el código y la
  // URL de la foto se toman del TransferCode como fuente de verdad.
  transferCodeId:  z.string().uuid().optional(),
  referenciaBanco: z.string().max(100).optional(),
  // Admin override: permite cobrar más del montoEsperado de la cuota.
  // Sólo DG / SUPER_ADMIN; coordinadores/gerentes nunca pueden sobrepasar.
  excedeMontoConfirmado: z.boolean().optional(),
})

export async function GET(req: NextRequest) {
  const session = await getSession()
  if (!session?.user) return NextResponse.json({ error: 'No autorizado' }, { status: 401 })

  const { companyId, rol, branchId, id: userId } = session.user
  const metodo = req.nextUrl.searchParams.get('metodo')
  const status = req.nextUrl.searchParams.get('status')

  // Scope by role — coordinadores solo ven sus propios pagos
  const roleFilter: Record<string, unknown> = {}
  if (rol === 'COORDINADOR' || rol === 'COBRADOR') {
    roleFilter.cobradorId = userId
  } else if (rol === 'GERENTE') {
    const branchIds = session.user.zonaBranchIds?.length
      ? session.user.zonaBranchIds
      : branchId ? [branchId] : null
    if (branchIds?.length) roleFilter.loan = { companyId: companyId!, branchId: { in: branchIds } }
  } else if (rol === 'GERENTE_ZONAL') {
    const zoneIds = session.user.zonaBranchIds
    if (zoneIds?.length) roleFilter.loan = { companyId: companyId!, branchId: { in: zoneIds } }
  }

  const payments = await prisma.payment.findMany({
    where: {
      loan: { companyId: companyId! },
      ...roleFilter,
      ...(metodo ? { metodoPago: metodo as 'CASH' | 'CARD' | 'TRANSFER' } : {}),
      ...(status && metodo === 'TRANSFER' ? { statusTransferencia: status } : {}),
    },
    orderBy: { fechaHora: 'desc' },
    take: 100,
    select: {
      id: true,
      monto: true,
      metodoPago: true,
      fechaHora: true,
      cambioEntregado: true,
      notas: true,
      idTransferencia: true,
      statusTransferencia: true,
      cobrador: { select: { nombre: true } },
      client: { select: { nombreCompleto: true } },
      loan: { select: { tipo: true } },
      cuentaDestino: { select: { banco: true, titular: true, clabe: true } },
    },
  })

  return NextResponse.json({ data: payments })
}

export async function POST(req: NextRequest) {
  const session = await getSession()
  if (!session?.user) return NextResponse.json({ error: 'No autorizado' }, { status: 401 })

  const { companyId, branchId, id: userId, rol } = session.user

  // Guard semana MK: si el user ya entregó su corte de hoy (parcial para
  // coord normal, consolidado para concentradora), queda bloqueado el
  // resto del día. Se desbloquea mañana (nuevo día MK).
  const { yaEntregoCorteHoy } = await import('@/lib/cortes')
  const bloqueo = await yaEntregoCorteHoy(prisma, { id: userId, rol, branchId })
  if (bloqueo.bloqueado) {
    return NextResponse.json({
      error: bloqueo.tipo === 'CONSOLIDADO'
        ? 'Ya entregaste tu consolidado de hoy. No puedes registrar más cobros hasta mañana.'
        : 'Ya entregaste tu corte de hoy. No puedes registrar más cobros hasta mañana.',
    }, { status: 409 })
  }

  const cobrador = await prisma.user.findFirst({
    where: { companyId: companyId!, email: session.user.email! },
    select: { id: true, rol: true, nombre: true, branchId: true, permisoAplicarPagos: true },
  })
  if (!cobrador) return NextResponse.json({ error: 'Cobrador no encontrado' }, { status: 403 })

  const body = await req.json()
  const parsed = createPaymentSchema.safeParse(body)
  if (!parsed.success) {
    return NextResponse.json({ error: parsed.error.flatten().fieldErrors }, { status: 400 })
  }

  const data = parsed.data

  // 1. Buscar el schedule dentro de la misma empresa y aún cobrable.
  const schedule = await prisma.paymentSchedule.findFirst({
    where: {
      id: data.scheduleId,
      loan: { companyId: companyId! },
      estado: { in: ['PENDING', 'OVERDUE', 'PARTIAL'] },
    },
    include: {
      loan: {
        include: {
          client: true,
          branch: { select: { nombre: true } },
          cobrador: { select: { nombre: true } },
          company: { select: { nombre: true } },
          schedule: { where: { estado: { in: ['PENDING', 'OVERDUE', 'PARTIAL'] } } },
        },
      },
    },
  })

  if (!schedule) {
    return NextResponse.json({ error: 'Cobro no encontrado o ya procesado' }, { status: 404 })
  }

  // 2. Autorizar por rol contra el préstamo ya cargado:
  //   - COORDINADOR / COBRADOR: solo loans asignados a ellos
  //   - GERENTE / GERENTE_ZONAL: loans en sus sucursales (zonaBranchIds o branchId)
  //                              — si ambos vienen vacíos, se permite (misma regla que la UI)
  //   - DIRECTOR_GENERAL / SUPER_ADMIN: cualquier loan de la empresa
  //   - Otros con permisoAplicarPagos: loans de su sucursal
  const esOpAdmin = rol === 'DIRECTOR_GENERAL' || rol === 'SUPER_ADMIN'
  const esGerente = rol === 'GERENTE' || rol === 'GERENTE_ZONAL'
  const esCoordinador = rol === 'COORDINADOR' || rol === 'COBRADOR'

  let autorizado = false
  if (esOpAdmin) {
    autorizado = true
  } else if (esCoordinador) {
    autorizado = schedule.loan.cobradorId === cobrador.id
  } else if (esGerente) {
    const zonas = session.user.zonaBranchIds?.length
      ? session.user.zonaBranchIds
      : branchId ? [branchId] : []
    // Consistente con la UI: si no hay zonas definidas, no se restringe por sucursal
    autorizado = zonas.length === 0 || zonas.includes(schedule.loan.branchId)
  } else if (cobrador.permisoAplicarPagos) {
    autorizado = !!branchId && schedule.loan.branchId === branchId
  }

  if (!autorizado) {
    return NextResponse.json({ error: 'No autorizado para cobrar este préstamo' }, { status: 403 })
  }

  // ── Anti-doble cobro: cuota futura ──────────────────────────────────────
  // No se permite cobrar cuotas cuya fecha sea posterior a hoy (AGIL) o a
  // la semana sáb-vie en curso (SOLIDARIO/INDIVIDUAL). Cuotas atrasadas SÍ
  // se permiten — es atraso del cliente. DG/SUPER_ADMIN omiten.
  //
  // ANTES había también una regla "Sólo cobra la cuota más antigua
  // pendiente" pero quitada porque generaba falsos positivos comunes en
  // AGIL: cliente falta un día y el coordinador no podía capturar la
  // cuota de HOY hasta primero capturar la del día anterior. La regla
  // del monto (anti-sobrepago) y la de cuota futura cubren el caso real
  // de doble cobro sin restringir al coordinador de más.
  if (!esOpAdmin) {
    const venc = new Date(schedule.fechaVencimiento)
    const esCuotaFutura =
      schedule.loan.tipo === 'AGIL'
        ? venc > endOfDayMx(new Date())
        : venc > getFriday(getSaturday(new Date()))
    if (esCuotaFutura) {
      return NextResponse.json(
        {
          error: 'PAGO_CUOTA_FUTURA',
          message:
            schedule.loan.tipo === 'AGIL'
              ? `Esta cuota corresponde a un día futuro (${venc.toLocaleDateString('es-MX', { day: '2-digit', month: '2-digit' })}). Sólo se pueden capturar cobros del día de hoy o atrasados.`
              : `Esta cuota corresponde a una semana futura (vence ${venc.toLocaleDateString('es-MX', { day: '2-digit', month: '2-digit' })}). Sólo se pueden capturar cobros de esta semana o atrasados. Verifica que no sea cobro duplicado.`,
          fechaVencimiento: schedule.fechaVencimiento,
        },
        { status: 400 }
      )
    }
  }

  // ── Anti-sobrepago dentro de la misma cuota ────────────────────────────
  const montoEsperado = Number(schedule.montoEsperado)
  const yaPagado = Number(schedule.montoPagado ?? 0)
  // Transferencias de la MISMA cuota que ya se capturaron y están en
  // espera de verificación (statusTransferencia=PENDIENTE). Ese dinero
  // no se refleja en `schedule.montoPagado` hasta que el GZ lo valide,
  // pero sí "ocupa" espacio de la cuota — un nuevo cobro que rebase
  // el restante real duplica. Antes esta guardia no existía: un coord
  // capturaba una transfer de $1,190, no la veía en el calendario y
  // capturaba otra igual; ambas quedaban PENDIENTES.
  const transferenciasPendientes = await prisma.payment.aggregate({
    where: {
      scheduleId: schedule.id,
      canceledAt: null,
      metodoPago: 'TRANSFER',
      statusTransferencia: 'PENDIENTE',
    },
    _sum: { monto: true },
  })
  const pendienteSinVerificar = Number(transferenciasPendientes._sum.monto ?? 0)
  const montoFaltante = Math.max(0, montoEsperado - yaPagado - pendienteSinVerificar)
  if (data.monto > montoFaltante) {
    const overrideAdmin = esOpAdmin && data.excedeMontoConfirmado === true
    if (!overrideAdmin) {
      // Dos mensajes distintos: si lo que ocupa el espacio es una
      // transferencia pendiente, le decimos al coord que espere la
      // verificación — no que revise si es duplicado.
      const message =
        pendienteSinVerificar > 0 && yaPagado + pendienteSinVerificar >= montoEsperado
          ? `Esta cuota ya tiene una transferencia de $${pendienteSinVerificar.toFixed(2)} esperando verificación del GZ. No captures otra — en cuanto el GZ la valide, la cuota queda cerrada.`
          : yaPagado > 0 || pendienteSinVerificar > 0
            ? `Esta cuota ya tiene $${yaPagado.toFixed(2)} cobrado${pendienteSinVerificar > 0 ? ` + $${pendienteSinVerificar.toFixed(2)} en verificación` : ''} y solo faltan $${montoFaltante.toFixed(2)}. El monto de $${data.monto.toFixed(2)} la sobrepasa — revisa que no sea cobro duplicado.`
            : `El cobro de $${data.monto.toFixed(2)} excede el monto esperado de la cuota ($${montoEsperado.toFixed(2)}). Revisa que no estés capturando un cobro duplicado.`
      return NextResponse.json(
        {
          error: 'PAGO_EXCEDE_MONTO',
          message,
          montoEsperado,
          yaPagado,
          pendienteSinVerificar,
          montoFaltante,
        },
        { status: 400 }
      )
    }
  }

  const loan = schedule.loan
  // El ticket y el corte se asignan a la sucursal del préstamo, no a la del usuario
  // (un gerente zonal puede cobrar créditos de distintas sucursales).
  const targetBranchId = loan.branchId

  // Determinar prefijo de sucursal para el ticket
  const branchName = loan.branch.nombre
  const branchPrefix = branchName
    .split(' ')
    .map((w) => w[0]?.toUpperCase() ?? '')
    .join('')
    .slice(0, 4)

  const esTransferencia = data.metodoPago === 'TRANSFER'

  // Resolver TransferCode cuando el UI nuevo lo manda. Fuente de verdad
  // para cuentaDestino / idTransferencia / foto comprobante.
  // Legacy: TRANSFER sin transferCodeId sigue aceptado (compat).
  let transferCode: {
    id: string
    code: string
    cuentaDestinoId: string
    comprobanteFotoUrl: string | null
    comprobanteFotoAt: Date | null
  } | null = null
  if (esTransferencia && data.transferCodeId) {
    const tc = await prisma.transferCode.findFirst({
      where: {
        id:        data.transferCodeId,
        companyId: companyId!,
        loanId:    loan.id,
        tipo:      'PAYMENT',
      },
    })
    if (!tc)                                return NextResponse.json({ error: 'Código de transferencia inválido' }, { status: 400 })
    if (tc.usedAt)                          return NextResponse.json({ error: 'Este código ya fue usado' }, { status: 409 })
    if (tc.invalidatedAt)                   return NextResponse.json({ error: 'Este código fue invalidado' }, { status: 409 })
    if (tc.expiresAt.getTime() <= Date.now()) return NextResponse.json({ error: 'Este código ya expiró. Regenera uno nuevo.' }, { status: 409 })
    if (!tc.comprobanteFotoUrl)             return NextResponse.json({ error: 'Falta subir la foto del comprobante' }, { status: 400 })
    transferCode = {
      id:                 tc.id,
      code:               tc.code,
      cuentaDestinoId:    tc.cuentaDestinoId,
      comprobanteFotoUrl: tc.comprobanteFotoUrl,
      comprobanteFotoAt:  tc.comprobanteFotoAt,
    }
  }
  const efectivoCuentaDestinoId = transferCode?.cuentaDestinoId ?? data.cuentaDestinoId ?? null
  const efectivoIdTransferencia = transferCode?.code ?? data.idTransferencia ?? null
  const efectivoComprobanteUrl  = transferCode?.comprobanteFotoUrl ?? null
  const efectivoComprobanteAt   = transferCode?.comprobanteFotoAt ?? null

  // Generar número de ticket ANTES de abrir la transacción (solo para CASH/CARD;
  // TRANSFER ticketiza al verificar). generateTicketNumber usa el prisma
  // global (no tx), así que si se invocara dentro de $transaction deadlockearía
  // con pgbouncer + connection_limit=1 (la transacción tiene la única conexión
  // y el generador pide una segunda) → timeout 5s default → Vercel devuelve
  // HTML 500 → Safari iOS tira "The string did not match the expected pattern".
  const yearForTicket = new Date().getFullYear()
  const numeroTicketPre = esTransferencia
    ? null
    : await generateTicketNumber(branchPrefix, yearForTicket)
  const qrCodePre = numeroTicketPre ? generateTicketQrData(numeroTicketPre) : null

  const runPaymentTx = () => prisma.$transaction(async (tx) => {
    const now = new Date()

    // Idempotencia: rechazar doble-click. Si ya existe un Payment no
    // cancelado del mismo (scheduleId, cobradorId, monto) en los
    // últimos 30 segundos, lanzamos DoublePaymentError → 409.
    await assertNoDoublePayment(tx, schedule.id, cobrador.id, data.monto)

    // 1. Crear pago
    const payment = await tx.payment.create({
      data: {
        loanId: loan.id,
        scheduleId: schedule.id,
        cobradorId: cobrador.id,
        clientId: loan.clientId,
        monto: data.monto,
        metodoPago: data.metodoPago,
        cambioEntregado: data.cambioEntregado,
        notas: data.notas ?? null,
        fechaHora: now,
        ...(esTransferencia ? {
          cuentaDestinoId:     efectivoCuentaDestinoId,
          idTransferencia:     efectivoIdTransferencia,
          statusTransferencia: 'PENDIENTE',
          comprobanteFotoUrl:  efectivoComprobanteUrl,
          comprobanteFotoAt:   efectivoComprobanteAt,
          referenciaBanco:     data.referenciaBanco?.trim() || null,
        } : {}),
      },
    })

    // Marcar el TransferCode como usado y linkear al payment creado.
    if (esTransferencia && transferCode) {
      await tx.transferCode.update({
        where: { id: transferCode.id },
        data:  { usedAt: now, paymentId: payment.id },
      })
    }

    // 2. Crear desglose de efectivo
    if (data.metodoPago === 'CASH' && data.cashBreakdown.length > 0) {
      await tx.cashBreakdown.createMany({
        data: data.cashBreakdown.map((d) => ({
          paymentId: payment.id,
          denominacion: d.denominacion,
          cantidad: d.cantidad,
          subtotal: d.subtotal,
        })),
      })
    }

    // Transferencias: se quedan pendientes hasta que el Gerente Zonal verifique
    // que el dinero llegó a la cuenta. Los efectos (schedule, score, caja, ticket)
    // se aplican en POST /api/payments/verify-transfer.
    if (esTransferencia) {
      return { payment, pending: true as const }
    }

    // 3. Actualizar estado del schedule.
    // Comparamos el TOTAL que quedará abonado (previo + este pago) contra
    // lo esperado — no solo el monto del pago actual. Si el schedule ya
    // tenía un abono parcial, el pago que lo cierra debe marcarlo PAID.
    const totalDespuesDelPago = Number(schedule.montoPagado) + data.monto
    const nuevoEstado = totalDespuesDelPago >= Number(schedule.montoEsperado) ? 'PAID' : 'PARTIAL'
    await tx.paymentSchedule.update({
      where: { id: schedule.id },
      data: {
        montoPagado: { increment: data.monto },
        estado: nuevoEstado,
        pagadoAt: nuevoEstado === 'PAID' ? now : null,
      },
    })

    // 4. ¿Todos los schedules cerrados? → liquidar préstamo.
    // "Cerrado" = PAID, ADVANCE o FINANCIADO (los últimos los absorbe la
    // renovación anticipada). Antes el filtro era "longitud 0" sin excluir
    // los ya cerrados, lo que NUNCA marcaba LIQUIDATED en loans que ya
    // tenían schedules FINANCIADO.
    const pendingSchedules = loan.schedule.filter(
      (s) => s.id !== schedule.id
          && s.estado !== 'PAID'
          && s.estado !== 'ADVANCE'
          && s.estado !== 'FINANCIADO',
    )
    if (pendingSchedules.length === 0 && nuevoEstado === 'PAID') {
      await tx.loan.update({
        where: { id: loan.id },
        data: { estado: 'LIQUIDATED' },
      })
    }

    // 5. Score: calcular evento
    const diasDiff = calcDiasDiferencia(schedule.fechaVencimiento, now)
    const tipoEvento = calcScoreEventType(diasDiff)
    const cambioScore = getScoreChange(tipoEvento)
    const nuevoScore = aplicarCambioScore(loan.client.score, cambioScore)

    await tx.scoreEvent.create({
      data: {
        clientId: loan.clientId,
        loanId: loan.id,
        paymentId: payment.id,
        registradoPorId: cobrador.id,
        tipoEvento,
        diasDiferencia: diasDiff,
        cambioScore,
        scoreResultado: nuevoScore,
      },
    })

    await tx.client.update({
      where: { id: loan.clientId },
      data: { score: nuevoScore },
    })

    // 6. Actualizar caja del cobrador (día CDMX, no UTC)
    const fecha = todayMx()

    await tx.cashRegister.upsert({
      where: { cobradorId_fecha: { cobradorId: cobrador.id, fecha } },
      create: {
        cobradorId: cobrador.id,
        branchId: targetBranchId!,
        fecha,
        cobradoEfectivo: data.metodoPago === 'CASH' ? data.monto : 0,
        cobradoTarjeta: data.metodoPago === 'CARD' ? data.monto : 0,
        cobradoTransferencia: 0,
        cambioEntregado: data.cambioEntregado,
      },
      update: {
        cobradoEfectivo: data.metodoPago === 'CASH' ? { increment: data.monto } : undefined,
        cobradoTarjeta: data.metodoPago === 'CARD' ? { increment: data.monto } : undefined,
        cambioEntregado: { increment: data.cambioEntregado },
      },
    })

    // 7. Ticket — generado antes de la transacción (ver nota arriba) para
    //    evitar deadlock con pgbouncer + connection_limit=1.
    const numeroTicket = numeroTicketPre!
    const qrCode = qrCodePre!

    const ticket = await tx.ticket.create({
      data: {
        paymentId: payment.id,
        companyId: companyId!,
        branchId: targetBranchId!,
        numeroTicket,
        impresoPorId: cobrador.id,
        qrCode,
      },
    })

    // 8. Multa/Mora: si el pago fue tardío según CDMX, se registra la
    // MoraCobro como PENDIENTE. El cobro es un flujo aparte — el
    // cobrador captura la mora desde la sub-fila del calendario, no
    // acoplada a este pago. Único por (schedule, tipo): pueden coexistir
    // una MULTA y una MORA para el mismo schedule.
    const mora = detectarMora(schedule.fechaVencimiento, now)
    if (mora) {
      const yaExisteMora = await tx.moraCobro.findUnique({
        where: { scheduleId_tipo: { scheduleId: schedule.id, tipo: mora.tipo } },
        select: { id: true },
      })
      if (!yaExisteMora) {
        await tx.moraCobro.create({
          data: {
            companyId: companyId!,
            branchId: targetBranchId!,
            loanId: loan.id,
            scheduleId: schedule.id,
            clientId: loan.clientId,
            cobradorId: cobrador.id,
            tipo: mora.tipo,
            monto: mora.monto,
            paymentOrigenId: payment.id,
            cobrada: false,
          },
        })
      }
    }

    return {
      payment,
      ticket,
      companyName: loan.company.nombre,
      branchName: loan.branch.nombre,
      cobradorName: cobrador.nombre,
      pending: false as const,
    }
  }, { timeout: 20000, maxWait: 10000 })

  let result: Awaited<ReturnType<typeof runPaymentTx>>
  try {
    result = await runPaymentTx()
  } catch (e) {
    if (e instanceof DoublePaymentError) {
      return NextResponse.json({ error: e.message, code: e.code }, { status: 409 })
    }
    throw e
  }

  createAuditLog({
    userId,
    accion: result.pending ? 'CREATE_PAYMENT_PENDING' : 'CREATE_PAYMENT',
    tabla: 'Payment',
    registroId: result.payment.id,
    valoresNuevos: {
      scheduleId: data.scheduleId,
      monto: data.monto,
      metodoPago: data.metodoPago,
      ...(result.pending
        ? { statusTransferencia: 'PENDIENTE', idTransferencia: data.idTransferencia }
        : { ticket: result.ticket.numeroTicket }),
    },
  })

  // Notificaciones del flujo de pago. Best-effort.
  try {
    const clienteNombre = loan.client.nombreCompleto
    if (result.pending) {
      // Transferencia pendiente → avisar a GZ del branch para que verifique
      const gerentes = await getGerentesZonalesIds(prisma, companyId!, loan.branchId)
      await crearNotificacion(prisma, {
        companyId: companyId!,
        destinatariosIds: gerentes,
        tipo: 'TRANSFERENCIA_PENDIENTE',
        nivel: 'IMPORTANTE',
        titulo: 'Transferencia pendiente de verificar',
        mensaje: `${clienteNombre} — $${Number(data.monto).toFixed(2)} por transferencia. Verifícala en /transferencias.`,
        loanId: loan.id,
        clientId: loan.clientId,
        linkUrl: '/transferencias',
      })
    } else {
      // Pago CASH/CARD aplicado. ¿Quedó liquidado el préstamo?
      const fuePagoCompleto = (Number(schedule.montoPagado) + Number(data.monto)) >= Number(schedule.montoEsperado)
      const quedoLiquidado = fuePagoCompleto && loan.schedule.filter((s) => s.id !== schedule.id).length === 0
      if (quedoLiquidado) {
        const directores = await getDirectoresIds(prisma, companyId!)
        await crearNotificacion(prisma, {
          companyId: companyId!,
          destinatariosIds: [...directores, loan.cobradorId],
          tipo: 'PRESTAMO_LIQUIDADO',
          nivel: 'INFORMATIVA',
          titulo: 'Préstamo liquidado completamente',
          mensaje: `${clienteNombre} — terminó de pagar`,
          loanId: loan.id,
          clientId: loan.clientId,
        })
      }
    }
  } catch (e) {
    console.error('[payments POST] notif failed:', e)
  }

  return NextResponse.json({ data: result }, { status: 201 })
}
