import { NextRequest, NextResponse } from 'next/server'
import { getSession } from '@/lib/session'
import { prisma } from '@/lib/prisma'
import { z } from 'zod'
import { generateTicketQrData } from '@/lib/ticket-generator'
import { createAuditLog } from '@/lib/audit'
import { calcScoreEventType, calcDiasDiferencia, getScoreChange, aplicarCambioScore } from '@/lib/score-calculator'
import { todayMx } from '@/lib/timezone'
import { getSaturday, getFriday } from '@/lib/week-utils'
import { crearNotificacion, getDirectoresIds, getGerentesZonalesIds } from '@/lib/notifications'
import { assertNoDoublePayment, DoublePaymentError } from '@/lib/paymentGuard'

const cashBreakdownSchema = z.object({
  denominacion: z.number().int().positive(),
  cantidad:     z.number().int().positive(),
  subtotal:     z.number().positive(),
})

/**
 * Flujo B: todos los integrantes del grupo pagan juntos con el mismo método.
 * Si alguno no trae su parte, el cobrador la cobra después desde el flujo
 * individual. Por eso este endpoint ya no recibe estado por integrante:
 * solo el método de pago y (para efectivo/transferencia) su información.
 */
const bodySchema = z.object({
  metodoPago:      z.enum(['CASH', 'CARD', 'TRANSFER']),
  cambioEntregado: z.number().min(0).default(0),
  cashBreakdown:   z.array(cashBreakdownSchema).optional().default([]),
  cuentaDestinoId: z.string().uuid().optional(),
  idTransferencia: z.string().optional(),
  // Flujo nuevo (Fase 1 validación transferencias): el UI genera primero
  // un TransferCode (tipo GROUP_PAYMENT) y sube la foto; aquí llega el id
  // y se toman cuenta destino / código / url foto desde ese registro.
  // Legacy: TRANSFER sin transferCodeId sigue aceptado (compat).
  transferCodeId:  z.string().uuid().optional(),
  referenciaBanco: z.string().max(100).optional(),
  // Número de cuota que el coordinador piensa estar cobrando. Lo manda el
  // frontend tomado de la UI (Pago N de M). Si el backend encuentra que
  // la próxima cuota pendiente del grupo es distinta, rechaza para evitar
  // doble cobro (ej. ya se cobró el pago 3 y por error se vuelve a entrar
  // al grupo: el "siguiente pendiente" sería el 4, pero el coordinador
  // sigue viendo "Pago 3" en pantalla → mismatch → bloqueo).
  numeroPago: z.number().int().positive().optional(),
})

export async function POST(
  req: NextRequest,
  { params }: { params: { groupId: string } }
) {
  const session = await getSession()
  if (!session?.user) return NextResponse.json({ error: 'No autorizado' }, { status: 401 })

  const { companyId, branchId: userBranchId, id: userId, rol } = session.user
  const tienePermisoAplicar = session.user.permisoAplicarPagos === true

  // Guard semana MK: si el user ya entregó su corte de hoy (parcial para
  // coord normal, consolidado para concentradora), queda bloqueado el
  // resto del día. Se desbloquea mañana (nuevo día MK).
  const { yaEntregoCorteHoy } = await import('@/lib/cortes')
  const bloqueoCorte = await yaEntregoCorteHoy(prisma, { id: userId, rol, branchId: userBranchId })
  if (bloqueoCorte.bloqueado) {
    return NextResponse.json({
      error: bloqueoCorte.tipo === 'CONSOLIDADO'
        ? 'Ya entregaste tu consolidado de hoy. No puedes registrar más cobros hasta mañana.'
        : 'Ya entregaste tu corte de hoy. No puedes registrar más cobros hasta mañana.',
    }, { status: 409 })
  }

  const body = await req.json().catch(() => ({}))
  const parsed = bodySchema.safeParse(body)
  if (!parsed.success) {
    const first = parsed.error.issues[0]
    const path = first?.path?.join('.') ?? ''
    const msg = `Datos inválidos${path ? ` (${path})` : ''}: ${first?.message ?? 'verifica los campos'}`
    return NextResponse.json({ error: msg, fieldErrors: parsed.error.flatten().fieldErrors }, { status: 400 })
  }
  const data = parsed.data

  // ── Verificar que el grupo existe y pertenece a la empresa ────────────────
  const grupo = await prisma.loanGroup.findFirst({
    where: { id: params.groupId, loans: { some: { companyId: companyId! } } },
    select: { id: true, nombre: true },
  })
  if (!grupo) return NextResponse.json({ error: 'Grupo no encontrado' }, { status: 404 })

  // ── Alcance por rol (quién puede cobrar este grupo) ───────────────────────
  const zonaBranchIds = session.user.zonaBranchIds ?? []
  const autorizaLoan = (loan: { cobradorId: string; branchId: string }): boolean => {
    if (rol === 'DIRECTOR_GENERAL' || rol === 'SUPER_ADMIN') return true
    if (rol === 'COORDINADOR' || rol === 'COBRADOR') return loan.cobradorId === userId
    if (rol === 'GERENTE' || rol === 'GERENTE_ZONAL') {
      const zonas = zonaBranchIds.length ? zonaBranchIds : userBranchId ? [userBranchId] : []
      return zonas.length === 0 || zonas.includes(loan.branchId)
    }
    if (tienePermisoAplicar && userBranchId) return loan.branchId === userBranchId
    return false
  }

  // ── Cargar préstamos activos del grupo dentro del alcance ─────────────────
  // Traemos TODAS las cuotas no cerradas + sus Payments pendientes
  // (TRANSFER no verificada) para poder saltar las cuotas que ya están
  // cubiertas por una transfer esperando verificación. Sin este filtro
  // el coord vuelve a entrar al grupo y captura sobre la misma cuota.
  const loans = await prisma.loan.findMany({
    where: {
      loanGroupId: params.groupId,
      estado:      'ACTIVE',
      companyId:   companyId!,
    },
    include: {
      client:   true,
      branch:   { select: { nombre: true } },
      cobrador: { select: { nombre: true } },
      company:  { select: { nombre: true } },
      schedule: {
        where: { estado: { in: ['PENDING', 'OVERDUE', 'PARTIAL'] } },
        orderBy: { numeroPago: 'asc' },
        select: {
          id:              true,
          numeroPago:      true,
          estado:          true,
          fechaVencimiento: true,
          montoEsperado:   true,
          montoPagado:     true,
          payments: {
            where: {
              canceledAt:          null,
              metodoPago:          'TRANSFER',
              statusTransferencia: 'PENDIENTE',
            },
            select: { monto: true },
          },
        },
      },
    },
  })

  const loansAutorizados = loans.filter((l) => autorizaLoan({ cobradorId: l.cobradorId, branchId: l.branchId }))
  if (loansAutorizados.length === 0) {
    return NextResponse.json({ error: 'No autorizado para cobrar este grupo' }, { status: 403 })
  }

  // Para cada loan, escogemos la primera cuota NO cubierta — salta las
  // cuotas cuyo restante (montoEsperado − montoPagado − transfers
  // PENDIENTES) sea ≤ 0. Normalizamos cada loan con `_sched` = la cuota
  // escogida + `_restante` = lo que falta por cobrar de ella.
  const loansPagables = loansAutorizados
    .map((l) => {
      const sched = l.schedule.find((s) => {
        const pend = s.payments.reduce((sum, p) => sum + Number(p.monto), 0)
        return Number(s.montoEsperado) - Number(s.montoPagado) - pend > 0.009
      })
      if (!sched) return null
      const pendTransfer = sched.payments.reduce((sum, p) => sum + Number(p.monto), 0)
      const restante = Number(sched.montoEsperado) - Number(sched.montoPagado) - pendTransfer
      return { ...l, _sched: sched, _restante: restante }
    })
    .filter((x): x is NonNullable<typeof x> => x !== null)
  if (loansPagables.length === 0) {
    return NextResponse.json({ error: 'El grupo no tiene pagos pendientes' }, { status: 400 })
  }

  // ── Anti-doble cobro grupal ─────────────────────────────────────────────
  // El frontend manda `numeroPago` con la cuota que está mostrando en
  // pantalla. Si la próxima cuota pendiente real del grupo es distinta,
  // significa que ese pago ya fue cobrado por alguien más (o se está
  // intentando recobrar) — rechazamos.
  if (typeof data.numeroPago === 'number') {
    // Cuota pendiente más temprana de cualquier integrante del grupo
    const nextNumeroPago = Math.min(...loansPagables.map((l) => l._sched.numeroPago))
    if (nextNumeroPago !== data.numeroPago) {
      return NextResponse.json(
        {
          error: 'PAGO_NUMERO_NO_COINCIDE',
          message: `La próxima cuota pendiente del grupo es la #${nextNumeroPago}, no la #${data.numeroPago}. Probablemente alguien ya cobró este pago. Recarga la pantalla.`,
          esperado: nextNumeroPago,
          enviado: data.numeroPago,
        },
        { status: 400 }
      )
    }
  }

  // ── No cobrar cuotas de semanas futuras ─────────────────────────────────
  // Grupo SOLIDARIO es semanal. Bloqueamos cobros cuya próxima cuota venza
  // después del viernes de la semana sáb-vie en curso. Cuotas atrasadas
  // (vencidas) sí se permiten. DG/SUPER_ADMIN omiten esta regla.
  if (rol !== 'DIRECTOR_GENERAL' && rol !== 'SUPER_ADMIN') {
    const finSemana = getFriday(getSaturday(new Date()))
    const cuotaFutura = loansPagables.find((l) => new Date(l._sched.fechaVencimiento) > finSemana)
    if (cuotaFutura) {
      return NextResponse.json(
        {
          error: 'PAGO_CUOTA_FUTURA',
          message: `La próxima cuota del grupo vence en una semana futura (${new Date(cuotaFutura._sched.fechaVencimiento).toLocaleDateString('es-MX', { day: '2-digit', month: '2-digit' })}). Sólo se pueden capturar cobros de esta semana o atrasados. Verifica que no sea cobro duplicado.`,
          fechaVencimiento: cuotaFutura._sched.fechaVencimiento,
        },
        { status: 400 }
      )
    }
  }

  // ── Validar breakdown de efectivo ─────────────────────────────────────────
  // Total esperado = suma de los restantes reales, no del montoEsperado
  // completo — esto se compara contra el breakdown de efectivo recibido.
  const totalEsperado = loansPagables.reduce((s, l) => s + l._restante, 0)
  if (data.metodoPago === 'CASH' && data.cashBreakdown.length > 0) {
    const totalBreakdown = data.cashBreakdown.reduce((s, b) => s + b.subtotal, 0)
    if (totalBreakdown < totalEsperado) {
      return NextResponse.json({ error: 'El desglose de efectivo no cubre el total del grupo' }, { status: 400 })
    }
  }

  // `now` (UTC) para timestamps universales: Payment.fechaHora, prefijo de
  // ticket, días de diferencia, response al cliente.
  // `pagadoAtMx` (06:00 UTC del día CDMX) para PaymentSchedule.pagadoAt, que
  // se cruza con rangos semanales en CDMX en los reportes.
  const now = new Date()
  const pagadoAtMx = todayMx()
  // Caja del día = inicio del día CDMX (UTC-6). Antes era setHours(0,0,0,0)
  // que daba medianoche UTC y desfasaba 6h respecto a México.
  const fechaDia = todayMx()
  const cobradorDb = await prisma.user.findUnique({
    where: { id: userId },
    select: { nombre: true },
  })
  const cobradorNombre = cobradorDb?.nombre ?? ''

  const firstLoan = loansPagables[0]!
  const targetBranch = userBranchId ?? firstLoan.branchId
  const branchPrefix = firstLoan.branch.nombre
    .split(' ')
    .map((w) => w[0]?.toUpperCase() ?? '')
    .join('')
    .slice(0, 4)

  const year = now.getFullYear()
  const prefix = `${branchPrefix.toUpperCase()}-${year}-`

  // ── Transacción: crear Payments + schedule updates + ticket por integrante
  const tickets: { id: string; numeroTicket: string; clienteNombre: string; monto: number }[] = []
  const esTransferencia = data.metodoPago === 'TRANSFER'

  // Resolver TransferCode (flujo nuevo). Si no se mandó, fallback a los
  // campos legacy cuentaDestinoId / idTransferencia manuales.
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
        tipo:      'GROUP_PAYMENT',
        groupId:   grupo.id,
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

  try {
    await prisma.$transaction(async (tx) => {
    let breakdownAdjuntado = false

    // El contador de tickets solo se necesita para CASH/CARD (TRANSFER se
    // ticketiza al verificar). Lo leemos solo cuando aplica.
    let nextNum = 1
    if (!esTransferencia) {
      const lastTicket = await tx.ticket.findFirst({
        where: { numeroTicket: { startsWith: prefix } },
        orderBy: { numeroTicket: 'desc' },
        select: { numeroTicket: true },
      })
      if (lastTicket) {
        const parts = lastTicket.numeroTicket.split('-')
        const lastNum = parseInt(parts[parts.length - 1] ?? '', 10)
        if (!isNaN(lastNum)) nextNum = lastNum + 1
      }
    }

    for (let i = 0; i < loansPagables.length; i++) {
      const loan = loansPagables[i]!
      const sched = loan._sched
      // Usar el restante real (descontando lo que ya tiene pagado + lo
      // que está en transfer PENDIENTE), nunca el montoEsperado completo.
      // Si una cuota ya trae un abono parcial o una transfer en
      // verificación, capturar el total duplica contabilidad.
      const montoBase = loan._restante

      // 1. Crear Payment.
      //    TRANSFER → statusTransferencia=PENDIENTE; el resto del flujo
      //    (schedule PAID, score, caja, ticket) se hace en verify-transfer
      //    cuando el gerente zonal confirme el ingreso al banco.
      //    CASH/CARD → flujo directo como antes.
      // Idempotencia por integrante: rechazar doble-click. Si ya existe un
      // Payment no cancelado del mismo (scheduleId, cobradorId, monto)
      // en los últimos 30 segundos, lanza DoublePaymentError → 409.
      await assertNoDoublePayment(tx, sched.id, userId, montoBase)
      const payment = await tx.payment.create({
        data: {
          loanId:     loan.id,
          scheduleId: sched.id,
          cobradorId: userId,
          clientId:   loan.clientId,
          monto:      montoBase,
          metodoPago: data.metodoPago,
          cambioEntregado: 0,
          fechaHora:  now,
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

      // Marcar el TransferCode como usado al 1er payment creado. Los
      // demás integrantes llevan el mismo idTransferencia string (es
      // intencional: todos pertenecen al mismo depósito al banco).
      if (esTransferencia && transferCode && i === 0) {
        await tx.transferCode.update({
          where: { id: transferCode.id },
          data:  { usedAt: now, paymentId: payment.id },
        })
      }

      // TRANSFER: nada más por hacer en este integrante. Sigue el siguiente.
      if (esTransferencia) continue

      // 2. Cash breakdown — se adjunta al PRIMER payment del grupo solamente,
      //    representando el efectivo total recibido por el cobrador.
      if (data.metodoPago === 'CASH' && data.cashBreakdown.length > 0 && !breakdownAdjuntado) {
        await tx.cashBreakdown.createMany({
          data: data.cashBreakdown.map((d) => ({
            paymentId:    payment.id,
            denominacion: d.denominacion,
            cantidad:     d.cantidad,
            subtotal:     d.subtotal,
          })),
        })
        if (data.cambioEntregado > 0) {
          await tx.payment.update({
            where: { id: payment.id },
            data:  { cambioEntregado: data.cambioEntregado },
          })
        }
        breakdownAdjuntado = true
      }

      // 3. Marcar schedule como pagado
      await tx.paymentSchedule.update({
        where: { id: sched.id },
        data: {
          montoPagado: { increment: montoBase },
          estado:      'PAID',
          pagadoAt:    pagadoAtMx,
        },
      })

      // 4. ¿Loan liquidado? "Cerrado" = PAID, ADVANCE o FINANCIADO (los
      // últimos los absorbe la renovación anticipada). Antes el filtro
      // 'not PAID' dejaba loans fantasma en ACTIVE cuando ya tenían
      // schedules FINANCIADO.
      const restantes = await tx.paymentSchedule.count({
        where: {
          loanId: loan.id,
          id: { not: sched.id },
          estado: { notIn: ['PAID', 'ADVANCE', 'FINANCIADO'] },
        },
      })
      if (restantes === 0) {
        await tx.loan.update({ where: { id: loan.id }, data: { estado: 'LIQUIDATED' } })
      }

      // 5. Score event
      const diasDiff    = calcDiasDiferencia(sched.fechaVencimiento, now)
      const tipoEvento  = calcScoreEventType(diasDiff)
      const cambioScore = getScoreChange(tipoEvento)
      const nuevoScore  = aplicarCambioScore(loan.client.score, cambioScore)

      await tx.scoreEvent.create({
        data: {
          clientId:        loan.clientId,
          loanId:          loan.id,
          paymentId:       payment.id,
          registradoPorId: userId,
          tipoEvento,
          diasDiferencia:  diasDiff,
          cambioScore,
          scoreResultado:  nuevoScore,
        },
      })
      await tx.client.update({ where: { id: loan.clientId }, data: { score: nuevoScore } })

      // 6. Ticket individual — reintento si choca con un número ya usado por
      // una captura concurrente del mismo prefijo.
      let ticketRec: { id: string; numeroTicket: string } | null = null
      for (let attempt = 0; attempt < 10 && !ticketRec; attempt++) {
        const numeroTicket = `${prefix}${String(nextNum).padStart(5, '0')}`
        try {
          const created = await tx.ticket.create({
            data: {
              paymentId:    payment.id,
              companyId:    companyId!,
              branchId:     targetBranch!,
              numeroTicket,
              impresoPorId: userId,
              qrCode:       generateTicketQrData(numeroTicket),
            },
            select: { id: true, numeroTicket: true },
          })
          ticketRec = created
          nextNum++
        } catch (err) {
          const code = (err as { code?: string })?.code
          if (code === 'P2002') {
            nextNum++ // conflicto → probar siguiente número
            continue
          }
          throw err
        }
      }
      if (!ticketRec) throw new Error('No se pudo asignar número de ticket único')
      const numeroTicket = ticketRec.numeroTicket

      tickets.push({
        id:            ticketRec.id,
        numeroTicket,
        clienteNombre: loan.client.nombreCompleto,
        monto:         montoBase,
      })
    }

    // 7. Caja del cobrador. Solo CASH/CARD suman aquí. TRANSFER suma cuando
    //    el gerente verifica.
    if (!esTransferencia) {
      await tx.cashRegister.upsert({
        where:  { cobradorId_fecha: { cobradorId: userId, fecha: fechaDia } },
        create: {
          cobradorId:           userId,
          branchId:             targetBranch!,
          fecha:                fechaDia,
          cobradoEfectivo:      data.metodoPago === 'CASH' ? totalEsperado : 0,
          cobradoTarjeta:       data.metodoPago === 'CARD' ? totalEsperado : 0,
          cobradoTransferencia: 0,
          cambioEntregado:      data.cambioEntregado,
        },
        update: {
          cobradoEfectivo: data.metodoPago === 'CASH' ? { increment: totalEsperado } : undefined,
          cobradoTarjeta:  data.metodoPago === 'CARD' ? { increment: totalEsperado } : undefined,
          cambioEntregado: data.cambioEntregado > 0 ? { increment: data.cambioEntregado } : undefined,
        },
      })
    }
    }, { timeout: 20000 })
  } catch (e) {
    if (e instanceof DoublePaymentError) {
      return NextResponse.json({ error: e.message, code: e.code }, { status: 409 })
    }
    console.error('[group-pay] transacción falló', e)
    const msg = e instanceof Error ? e.message : 'Error al registrar el pago grupal'
    return NextResponse.json({ error: msg }, { status: 500 })
  }

  createAuditLog({
    userId,
    accion:     'GROUP_PAYMENT_BATCH',
    tabla:      'LoanGroup',
    registroId: params.groupId,
    valoresNuevos: {
      grupoNombre: grupo.nombre,
      metodoPago:  data.metodoPago,
      totalCobrado: totalEsperado,
      tickets:     tickets.map((t) => t.numeroTicket),
    },
  })

  // Notificaciones del flujo de pago grupal. Best-effort.
  try {
    if (data.metodoPago === 'TRANSFER') {
      // Avisar a GZ del branch que hay transferencias pendientes del grupo
      const gerentes = await getGerentesZonalesIds(prisma, companyId!, targetBranch!)
      await crearNotificacion(prisma, {
        companyId: companyId!,
        destinatariosIds: gerentes,
        tipo: 'TRANSFERENCIA_PENDIENTE',
        nivel: 'IMPORTANTE',
        titulo: 'Transferencias pendientes de verificar',
        mensaje: `Grupo ${grupo.nombre} — $${totalEsperado.toFixed(2)} en ${loansPagables.length} transferencia(s). Verifícalas en /transferencias.`,
        linkUrl: '/transferencias',
      })
    } else {
      // CASH/CARD: detectar préstamos que quedaron LIQUIDATED en este batch
      const idsPagables = loansPagables.map((l) => l.id)
      const liquidados = await prisma.loan.findMany({
        where: { id: { in: idsPagables }, estado: 'LIQUIDATED' },
        select: { id: true, cobradorId: true, clientId: true, client: { select: { nombreCompleto: true } } },
      })
      if (liquidados.length > 0) {
        const directores = await getDirectoresIds(prisma, companyId!)
        for (const l of liquidados) {
          await crearNotificacion(prisma, {
            companyId: companyId!,
            destinatariosIds: [...directores, l.cobradorId],
            tipo: 'PRESTAMO_LIQUIDADO',
            nivel: 'INFORMATIVA',
            titulo: 'Préstamo liquidado completamente',
            mensaje: `${l.client.nombreCompleto} — terminó de pagar`,
            loanId: l.id,
            clientId: l.clientId,
          })
        }
      }
    }
  } catch (e) {
    console.error('[group-pay] notif failed:', e)
  }

  return NextResponse.json({
    tickets,
    grupoNombre: grupo.nombre,
    groupTicketMeta: {
      empresa:  firstLoan.company.nombre,
      sucursal: firstLoan.branch.nombre,
      cobrador: cobradorNombre,
      fecha:    now.toISOString(),
      qrCode:   tickets[0]?.numeroTicket
        ? `${process.env.NEXT_PUBLIC_APP_URL ?? 'https://www.microkapital.com'}/verificar/${tickets[0].numeroTicket}`
        : null,
    },
  })
}
