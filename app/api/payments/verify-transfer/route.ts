import { NextRequest, NextResponse } from 'next/server'
import { getSession } from '@/lib/session'
import { prisma } from '@/lib/prisma'
import { z } from 'zod'
import { createAuditLog } from '@/lib/audit'
import { generateTicketNumber, generateTicketQrData } from '@/lib/ticket-generator'
import { calcScoreEventType, calcDiasDiferencia, getScoreChange, aplicarCambioScore } from '@/lib/score-calculator'
import { todayMx } from '@/lib/timezone'
import { crearNotificacion, getDirectoresIds } from '@/lib/notifications'

const schema = z.object({
  paymentId: z.string().uuid(),
})

export async function POST(req: NextRequest) {
  const session = await getSession()
  if (!session?.user) return NextResponse.json({ error: 'No autorizado' }, { status: 401 })

  const { rol, companyId, id: userId } = session.user

  // Quiénes pueden verificar transferencias:
  //   - DIRECTOR_GENERAL / DIRECTOR_COMERCIAL: autoridad máxima, sin
  //     restricción de sucursal.
  //   - MESA_CONTROL: autoridad de verificación cruzada — puede en cualquier
  //     sucursal (Direccion pidio que Carol pueda cubrir a los GZ).
  //   - GERENTE_ZONAL / GERENTE: solo en sucursales de su zona Y solo si
  //     la sucursal NO está marcada como verificacionCentralizada.
  //   - SUPER_ADMIN: técnico.
  // Coordinadores y cobradores NO pueden verificar (capturan, no aprueban).
  const rolesPermitidos = ['DIRECTOR_GENERAL', 'DIRECTOR_COMERCIAL', 'MESA_CONTROL', 'GERENTE_ZONAL', 'GERENTE', 'SUPER_ADMIN']
  if (!rolesPermitidos.includes(rol)) {
    return NextResponse.json({ error: 'Sin permisos para verificar transferencias' }, { status: 403 })
  }

  const body = await req.json()
  const parsed = schema.safeParse(body)
  if (!parsed.success) return NextResponse.json({ error: 'Datos inválidos' }, { status: 400 })

  const { paymentId } = parsed.data

  // Scope de sucursal:
  // - GZ/GERENTE: solo en su zona (bloqueados en centralizadas).
  // - DG/DC/SA: por default toda la empresa; pero si tienen la lista
  //   `permisoVerificarTransferBranchIds`, se interpreta como
  //   RESTRICTIVA (whitelist) — solo esas sucursales. Esto permite
  //   seccionar la autoridad de un DC a 2-3 sucursales sin tocar sus
  //   otros permisos de dirección.
  // - Override para GZ/GERENTE sigue siendo ADITIVO (suma zonas
  //   adicionales).
  const branchScope: Record<string, unknown> = {}
  const overrideBranchIds = session.user.permisoVerificarTransferBranchIds ?? []
  const esDireccion = rol === 'DIRECTOR_GENERAL' || rol === 'DIRECTOR_COMERCIAL' || rol === 'SUPER_ADMIN'
  if (rol === 'GERENTE' || rol === 'GERENTE_ZONAL') {
    const zonaIds = session.user.zonaBranchIds?.length
      ? session.user.zonaBranchIds
      : session.user.branchId ? [session.user.branchId] : []
    const branchIds = Array.from(new Set([...zonaIds, ...overrideBranchIds]))
    if (branchIds.length) branchScope.branchId = { in: branchIds }
  } else if (esDireccion && overrideBranchIds.length > 0) {
    branchScope.branchId = { in: overrideBranchIds }
  }

  const payment = await prisma.payment.findFirst({
    where: {
      id: paymentId,
      metodoPago: 'TRANSFER',
      statusTransferencia: 'PENDIENTE',
      loan: { companyId: companyId!, ...branchScope },
    },
    include: {
      schedule: true,
      loan: {
        include: {
          client: true,
          branch: { select: { id: true, nombre: true, verificacionCentralizada: true } },
          schedule: { where: { estado: { in: ['PENDING', 'OVERDUE', 'PARTIAL'] } } },
        },
      },
    },
  })

  if (!payment || !payment.schedule) {
    return NextResponse.json({ error: 'Pago no encontrado o ya verificado' }, { status: 404 })
  }

  // Bloqueo por sucursal:
  // - GZ/GERENTE no verifica sucursales centralizadas (a menos que el
  //   override permisoVerificarTransferBranchIds las liste).
  // - MC solo verifica sucursales centralizadas (para no cruzar con GZ).
  const overrideCubre = overrideBranchIds.includes(payment.loan.branch.id)
  if ((rol === 'GERENTE' || rol === 'GERENTE_ZONAL')
      && payment.loan.branch.verificacionCentralizada
      && !overrideCubre) {
    return NextResponse.json({
      error: 'Las transferencias de esta sucursal deben ser verificadas por Dirección General o Mesa de Control.',
    }, { status: 403 })
  }
  if (rol === 'MESA_CONTROL' && !payment.loan.branch.verificacionCentralizada) {
    return NextResponse.json({
      error: 'Esta sucursal la verifica el Gerente Zonal, no Mesa de Control.',
    }, { status: 403 })
  }
  // DG/DC/SA restringidos por override: si la sucursal no está en la
  // lista permitida, rechazamos aquí (el findFirst de arriba ya filtró,
  // pero este check extra deja el mensaje claro si algún camino lo omite).
  if (esDireccion && overrideBranchIds.length > 0 && !overrideBranchIds.includes(payment.loan.branch.id)) {
    return NextResponse.json({
      error: 'Tu acceso de verificación de transferencias está limitado a sucursales específicas que no incluyen esta.',
    }, { status: 403 })
  }

  const verificador = await prisma.user.findFirst({
    where: { companyId: companyId!, email: session.user.email! },
  })

  const schedule = payment.schedule
  const loan = payment.loan
  const monto = Number(payment.monto)
  const cambio = Number(payment.cambioEntregado)

  const branchPrefix = loan.branch.nombre
    .split(' ')
    .map((w) => w[0]?.toUpperCase() ?? '')
    .join('')
    .slice(0, 4)

  // yaContabilizado se calcula también aquí (ya lo tenemos en los datos
  // pre-cargados del schedule) para decidir si pre-generar número de ticket.
  // generateTicketNumber usa el prisma global, no tx — dentro de $transaction
  // deadlockea con pgbouncer + connection_limit=1 (la transacción tiene la
  // única conexión y el generador pide otra) → timeout → Vercel HTML 500 →
  // Safari iOS tira "The string did not match the expected pattern".
  const yaContabilizadoPre =
    schedule.estado === 'PAID' &&
    Number(schedule.montoPagado) >= Number(schedule.montoEsperado)
  const numeroTicketPre = yaContabilizadoPre
    ? null
    : await generateTicketNumber(branchPrefix, new Date().getFullYear())
  const qrCodePre = numeroTicketPre ? generateTicketQrData(numeroTicketPre) : null

  await prisma.$transaction(async (tx) => {
    const now = new Date()

    // ¿El schedule ya fue contabilizado por el flujo viejo (apply endpoint)?
    // Antes del fix de transferencias, los apply marcaban schedule.estado=PAID
    // y sumaban a CashRegister al instante. El backfill puso esos Payments
    // en PENDIENTE para que aparezcan en /transferencias y el Gerente Zonal
    // pueda cerrar el ciclo. Cuando ese gerente le da "Verificar":
    //   - Schedule ya está PAID y montoPagado cubre lo esperado → solo
    //     marcamos VERIFICADO. NO incrementamos caja/montoPagado de nuevo
    //     (sería doble conteo) ni creamos score/ticket (la cobranza ya pasó).
    //   - Schedule está PENDING/PARTIAL → flujo nuevo: verify es lo que
    //     contabiliza por primera vez (caja, score, ticket).
    const yaContabilizado =
      schedule.estado === 'PAID' &&
      Number(schedule.montoPagado) >= Number(schedule.montoEsperado)

    // 1. Marcar pago como verificado (siempre)
    await tx.payment.update({
      where: { id: payment.id },
      data: {
        statusTransferencia: 'VERIFICADO',
        verificadoPorId: verificador?.id ?? userId,
        verificadoAt: now,
      },
    })

    if (yaContabilizado) {
      // Backfilled / contabilizado previamente → fin del flujo
      return
    }

    // 2. Actualizar estado del schedule (PAID/PARTIAL)
    // Comparamos el TOTAL abonado (previo + este) contra lo esperado —
    // si este pago cierra una cuota que ya tenía abono parcial, debe
    // marcarse PAID.
    const totalDespuesDelPago = Number(schedule.montoPagado) + monto
    const nuevoEstado = totalDespuesDelPago >= Number(schedule.montoEsperado) ? 'PAID' : 'PARTIAL'
    await tx.paymentSchedule.update({
      where: { id: schedule.id },
      data: {
        montoPagado: { increment: monto },
        estado: nuevoEstado,
        pagadoAt: nuevoEstado === 'PAID' ? now : null,
      },
    })

    // 3. ¿Todos los schedules cerrados? → liquidar préstamo.
    // "Cerrado" = PAID, ADVANCE o FINANCIADO (los últimos los absorbe la
    // renovación anticipada).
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

    // 4. Score del cliente (usando la fecha de captura del pago)
    const diasDiff = calcDiasDiferencia(schedule.fechaVencimiento, payment.fechaHora)
    const tipoEvento = calcScoreEventType(diasDiff)
    const cambioScore = getScoreChange(tipoEvento)
    const nuevoScore = aplicarCambioScore(loan.client.score, cambioScore)

    await tx.scoreEvent.create({
      data: {
        clientId: loan.clientId,
        loanId: loan.id,
        paymentId: payment.id,
        registradoPorId: payment.cobradorId,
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

    // 5. Caja del cobrador original (a la fecha de verificación, día CDMX)
    const fecha = todayMx()

    await tx.cashRegister.upsert({
      where: { cobradorId_fecha: { cobradorId: payment.cobradorId, fecha } },
      create: {
        cobradorId: payment.cobradorId,
        branchId: loan.branchId,
        fecha,
        cobradoEfectivo: 0,
        cobradoTarjeta: 0,
        cobradoTransferencia: monto,
        cambioEntregado: cambio,
      },
      update: {
        cobradoTransferencia: { increment: monto },
        cambioEntregado: { increment: cambio },
      },
    })

    // 6. Ticket — número generado antes de la transacción (ver nota arriba)
    //    para evitar deadlock con pgbouncer + connection_limit=1.
    if (numeroTicketPre && qrCodePre) {
      await tx.ticket.create({
        data: {
          paymentId: payment.id,
          companyId: companyId!,
          branchId: loan.branchId,
          numeroTicket: numeroTicketPre,
          impresoPorId: payment.cobradorId,
          qrCode: qrCodePre,
        },
      })
    }
  }, { timeout: 20000, maxWait: 10000 })

  createAuditLog({
    userId,
    accion: 'VERIFY_TRANSFER',
    tabla: 'Payment',
    registroId: paymentId,
    valoresNuevos: { statusTransferencia: 'VERIFICADO' },
  })

  // Notificaciones informativas: pago verificado (para la cobradora) y, si
  // el préstamo quedó liquidado con este pago, "préstamo liquidado".
  try {
    const clienteNombre = loan.client.nombreCompleto
    const quedoLiquidado = loan.schedule.filter((s) => s.id !== schedule.id).length === 0
    await crearNotificacion(prisma, {
      companyId: companyId!,
      destinatariosIds: [payment.cobradorId],
      tipo: 'PAGO_VERIFICADO',
      nivel: 'INFORMATIVA',
      titulo: 'Pago verificado por gerente',
      mensaje: `${clienteNombre} — transferencia de $${monto.toFixed(2)} verificada`,
      loanId: loan.id,
      clientId: loan.clientId,
    })
    if (quedoLiquidado) {
      const directores = await getDirectoresIds(prisma, companyId!)
      await crearNotificacion(prisma, {
        companyId: companyId!,
        destinatariosIds: [...directores, payment.cobradorId],
        tipo: 'PRESTAMO_LIQUIDADO',
        nivel: 'INFORMATIVA',
        titulo: 'Préstamo liquidado completamente',
        mensaje: `${clienteNombre} — terminó de pagar`,
        loanId: loan.id,
        clientId: loan.clientId,
      })
    }
  } catch (e) {
    console.error('[verify-transfer] notif failed:', e)
  }

  return NextResponse.json({ success: true })
}
