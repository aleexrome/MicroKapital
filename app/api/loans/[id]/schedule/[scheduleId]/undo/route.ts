import { NextRequest, NextResponse } from 'next/server'
import { z } from 'zod'
import { getSession } from '@/lib/session'
import { prisma } from '@/lib/prisma'
import { createAuditLog } from '@/lib/audit'
import { startOfDayMx } from '@/lib/timezone'

// Justificación: mínimo 5 caracteres para evitar texto chatarra tipo
// ".", "x", "ok" — se guarda en el AuditLog y se consulta en la vista
// /pagos-revertidos. Dirección puede auditar.
const schema = z.object({
  justificacion: z.string().trim().min(5, 'La justificación debe tener al menos 5 caracteres').max(500),
})

export async function POST(
  req: NextRequest,
  { params }: { params: { id: string; scheduleId: string } }
) {
  const session = await getSession()
  if (!session?.user) return NextResponse.json({ error: 'No autorizado' }, { status: 401 })

  const esOpAdmin = session.user.rol === 'DIRECTOR_GENERAL' || session.user.rol === 'DIRECTOR_COMERCIAL' || session.user.rol === 'SUPER_ADMIN'
  const { companyId, id: userId, branchId: userBranchId } = session.user

  // Leer permiso directo de BD para evitar problemas de caché en el JWT
  const userPermisos = await prisma.user.findUnique({
    where: { id: userId },
    select: { permisoAplicarPagos: true },
  })
  const tienePermiso = esOpAdmin || userPermisos?.permisoAplicarPagos === true
  if (!tienePermiso) {
    return NextResponse.json({ error: 'No autorizado para deshacer pagos' }, { status: 403 })
  }

  // Parseo tolerante — si el body viene vacío (clientes legacy) no
  // crasheamos con JSON parse error, devolvemos 400 claro.
  const bodyRaw = await req.json().catch(() => ({}))
  const parsed = schema.safeParse(bodyRaw)
  if (!parsed.success) {
    return NextResponse.json(
      { error: parsed.error.errors[0]?.message ?? 'Justificación requerida' },
      { status: 400 },
    )
  }
  const justificacion = parsed.data.justificacion

  const loanFilter = esOpAdmin
    ? { companyId: companyId! }
    : { companyId: companyId!, ...(userBranchId ? { branchId: userBranchId } : {}) }

  // Cargar el schedule con el préstamo y sus pagos
  const schedule = await prisma.paymentSchedule.findFirst({
    where: {
      id: params.scheduleId,
      loanId: params.id,
      loan: loanFilter,
    },
    include: {
      loan: { select: { id: true, estado: true } },
      payments: {
        select: {
          id: true,
          monto: true,
          metodoPago: true,
          fechaHora: true,
          cobradorId: true,
        },
      },
    },
  })

  if (!schedule) {
    return NextResponse.json({ error: 'Pago no encontrado' }, { status: 404 })
  }
  // Se puede revertir PAID o PARTIAL. Un PARTIAL elimina los abonos
  // capturados y deja la cuota en PENDING limpia — útil cuando se
  // capturó un abono erróneo y hay que empezar la cuota de cero.
  if (schedule.estado !== 'PAID' && schedule.estado !== 'PARTIAL') {
    return NextResponse.json({ error: 'Solo se pueden revertir cuotas pagadas o parcialmente pagadas' }, { status: 400 })
  }

  const snapshotAntes = {
    estado: schedule.estado,
    montoPagado: schedule.montoPagado,
    pagadoAt: schedule.pagadoAt,
    loanEstado: schedule.loan.estado,
    pagosEliminados: schedule.payments.length,
  }

  await prisma.$transaction(async (tx) => {
    // 1. Revertir cada Payment asociado y ajustar CashRegister
    for (const pago of schedule.payments) {
      // Día CDMX en que se hizo el Payment (caja del día correspondiente)
      const fechaCaja = startOfDayMx(new Date(pago.fechaHora))

      // Reducir el total de la caja del cobrador ese día
      await tx.cashRegister.updateMany({
        where: { cobradorId: pago.cobradorId, fecha: fechaCaja },
        data: {
          cobradoEfectivo:      pago.metodoPago === 'CASH'     ? { decrement: Number(pago.monto) } : undefined,
          cobradoTarjeta:       pago.metodoPago === 'CARD'     ? { decrement: Number(pago.monto) } : undefined,
          cobradoTransferencia: pago.metodoPago === 'TRANSFER' ? { decrement: Number(pago.monto) } : undefined,
        },
      })

      // Borrar hijos del Payment antes del Payment mismo (no hay onDelete: Cascade
      // en el schema, así que hay que hacerlo a mano para evitar 23503).
      await tx.cashBreakdown.deleteMany({ where: { paymentId: pago.id } })
      // Tickets tienen self-FK (ticketOriginalId → otro Ticket) para
      // marcar reimpresiones. Hay que borrar primero las reimpresiones,
      // luego los originales, o Prisma truena con foreign-key violation.
      // Como las reimpresiones pueden referenciar tickets de OTROS pagos
      // (caso poco común pero posible si re-imprimieron el de otro día),
      // primero anulamos el FK de cualquier reimpresión que apunte a un
      // ticket de este pago.
      const ticketsDelPago = await tx.ticket.findMany({
        where: { paymentId: pago.id },
        select: { id: true },
      })
      if (ticketsDelPago.length > 0) {
        const ticketIds = ticketsDelPago.map((t) => t.id)
        await tx.ticket.updateMany({
          where: { ticketOriginalId: { in: ticketIds } },
          data:  { ticketOriginalId: null },
        })
      }
      // Primero las reimpresiones del propio pago (esReimpresion=true)
      await tx.ticket.deleteMany({ where: { paymentId: pago.id, esReimpresion: true } })
      // Luego los tickets originales
      await tx.ticket.deleteMany({ where: { paymentId: pago.id, esReimpresion: false } })

      // ScoreEvent tiene paymentId nullable sin relación Prisma — desligamos
      // por si el DDL del DB tiene un FK constraint que rompa el delete.
      await tx.scoreEvent.updateMany({
        where: { paymentId: pago.id },
        data:  { paymentId: null },
      })

      // Eliminar el registro del pago
      await tx.payment.delete({ where: { id: pago.id } })
    }

    // 2. Revertir el PaymentSchedule a PENDING
    await tx.paymentSchedule.update({
      where: { id: schedule.id },
      data: {
        estado:      'PENDING',
        montoPagado: 0,
        pagadoAt:    null,
      },
    })

    // 3. Si el préstamo estaba LIQUIDATED, regresarlo a ACTIVE
    //    (hay al menos este schedule que ya no está pagado)
    if (schedule.loan.estado === 'LIQUIDATED') {
      await tx.loan.update({
        where: { id: schedule.loan.id },
        data: { estado: 'ACTIVE' },
      })
    }
  })

  createAuditLog({
    userId,
    accion: 'SUPER_ADMIN_UNDO_PAYMENT',
    tabla: 'PaymentSchedule',
    registroId: schedule.id,
    valoresAnteriores: snapshotAntes,
    valoresNuevos: {
      estado: 'PENDING',
      montoPagado: 0,
      pagadoAt: null,
      loanEstado: schedule.loan.estado === 'LIQUIDATED' ? 'ACTIVE' : schedule.loan.estado,
      justificacion,
      loanId: params.id,
    },
  })

  return NextResponse.json({ message: 'Pago revertido correctamente' })
}
