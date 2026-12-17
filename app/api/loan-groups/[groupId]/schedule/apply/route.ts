import { NextRequest, NextResponse } from 'next/server'
import { getSession } from '@/lib/session'
import { prisma } from '@/lib/prisma'
import { createAuditLog, createAuditLogAsync } from '@/lib/audit'
import { todayMx } from '@/lib/timezone'
import { z } from 'zod'

// Aplicar pago grupal genera un Payment + movimiento de caja por cada
// integrante del grupo en ese numeroPago. Antes solo movía el schedule a
// PAID, lo que rompía la cobranza efectiva (aparecía cobrado sin Payment) y
// el cuadre con caja. Default = TRANSFER (caso típico: depósito grupal).
const schema = z.object({
  numeroPago: z.number().int().positive(),
  metodoPago: z.enum(['CASH', 'CARD', 'TRANSFER']).optional(),
})

export async function POST(
  req: NextRequest,
  { params }: { params: { groupId: string } }
) {
  const session = await getSession()
  if (!session?.user) return NextResponse.json({ error: 'No autorizado' }, { status: 401 })

  const esOpAdmin = session.user.rol === 'DIRECTOR_GENERAL' || session.user.rol === 'DIRECTOR_COMERCIAL' || session.user.rol === 'SUPER_ADMIN'
  const tienePermiso = esOpAdmin || session.user.permisoAplicarPagos === true
  if (!tienePermiso) {
    return NextResponse.json({ error: 'No autorizado para aplicar pagos grupales' }, { status: 403 })
  }

  const { companyId, id: userId, branchId: userBranchId } = session.user

  const body = await req.json()
  const parsed = schema.safeParse(body)
  if (!parsed.success) return NextResponse.json({ error: 'Datos inválidos' }, { status: 400 })

  const { numeroPago, metodoPago = 'TRANSFER' } = parsed.data

  const loanFilter = esOpAdmin
    ? { loanGroupId: params.groupId, companyId: companyId! }
    : { loanGroupId: params.groupId, companyId: companyId!, branchId: userBranchId! }

  const schedules = await prisma.paymentSchedule.findMany({
    where: {
      numeroPago,
      estado: { notIn: ['PAID', 'ADVANCE'] },
      loan: loanFilter,
    },
    include: {
      loan: {
        select: {
          id: true,
          estado: true,
          clientId: true,
          branchId: true,
          cobradorId: true,
        },
      },
      // Transferencias PENDIENTES sobre la cuota — se descuentan para
      // no aplicar encima de un cobro que ya está esperando verificación.
      payments: {
        where: {
          canceledAt: null,
          metodoPago: 'TRANSFER',
          statusTransferencia: 'PENDIENTE',
        },
        select: { monto: true },
      },
    },
  })

  if (schedules.length === 0) {
    return NextResponse.json(
      { error: 'No hay pagos pendientes para este número de pago en el grupo' },
      { status: 404 }
    )
  }

  // Filtrar las cuotas ya cubiertas por transfers PENDIENTES — así el
  // apply grupal no mete pagos sobre cuotas que están en espera.
  const schedulesConFaltante = schedules.filter((s) => {
    const pend = s.payments.reduce((sum, p) => sum + Number(p.monto), 0)
    return Number(s.montoEsperado) - Number(s.montoPagado) - pend > 0.009
  })
  if (schedulesConFaltante.length === 0) {
    return NextResponse.json(
      { error: 'CUOTA_YA_CUBIERTA', message: 'Todas las cuotas de este número ya están cubiertas por pagos o transferencias en verificación.' },
      { status: 400 }
    )
  }

  const now = new Date()
  const fechaCaja = todayMx()

  const esTransferencia = metodoPago === 'TRANSFER'

  await prisma.$transaction(async (tx) => {
    for (const schedule of schedulesConFaltante) {
      // Solo el faltante real (descontando abonos previos + transfers
      // PENDIENTES). Aplicar montoEsperado completo duplica caja/banca.
      const montoEsperadoNum = Number(schedule.montoEsperado)
      const montoPagadoPrev  = Number(schedule.montoPagado ?? 0)
      const pendTransfer     = schedule.payments.reduce((sum, p) => sum + Number(p.monto), 0)
      const monto = Math.max(0, montoEsperadoNum - montoPagadoPrev - pendTransfer)

      // /apply lo usa DG/DC/SA o un usuario con permisoAplicarPagos
      // (Cristina). Todos son autoridad para validar transferencias —
      // no requieren paso adicional por /transferencias.
      // Por eso: TRANSFER aquí queda VERIFICADO directo + schedule PAID
      // + caja al día (igual que CASH/CARD).
      await tx.payment.create({
        data: {
          loanId:     schedule.loan.id,
          scheduleId: schedule.id,
          cobradorId: schedule.loan.cobradorId,
          clientId:   schedule.loan.clientId,
          monto,
          metodoPago,
          fechaHora:  now,
          notas:      `Aplicado grupal pago ${numeroPago} (${metodoPago})`,
          ...(esTransferencia ? {
            statusTransferencia: 'VERIFICADO' as const,
            verificadoPorId:     userId,
            verificadoAt:        now,
          } : {}),
        },
      })

      await tx.paymentSchedule.update({
        where: { id: schedule.id },
        data: {
          estado:      'PAID',
          montoPagado: schedule.montoEsperado,
          pagadoAt:    now,
        },
      })

      await tx.cashRegister.upsert({
        where: { cobradorId_fecha: { cobradorId: schedule.loan.cobradorId, fecha: fechaCaja } },
        create: {
          cobradorId:           schedule.loan.cobradorId,
          branchId:             schedule.loan.branchId,
          fecha:                fechaCaja,
          cobradoEfectivo:      metodoPago === 'CASH'     ? monto : 0,
          cobradoTarjeta:       metodoPago === 'CARD'     ? monto : 0,
          cobradoTransferencia: metodoPago === 'TRANSFER' ? monto : 0,
        },
        update: {
          cobradoEfectivo:      metodoPago === 'CASH'     ? { increment: monto } : undefined,
          cobradoTarjeta:       metodoPago === 'CARD'     ? { increment: monto } : undefined,
          cobradoTransferencia: metodoPago === 'TRANSFER' ? { increment: monto } : undefined,
        },
      })

      const pendientes = await tx.paymentSchedule.count({
        where: {
          loanId: schedule.loanId,
          id:     { not: schedule.id },
          estado: { notIn: ['PAID', 'ADVANCE'] },
        },
      })

      if (pendientes === 0 && schedule.loan.estado === 'ACTIVE') {
        await tx.loan.update({
          where: { id: schedule.loan.id },
          data:  { estado: 'LIQUIDATED' },
        })
      }
    }
  })

  // Un AuditLog POR schedule — con registroId=schedule.id para que la
  // UI del detalle del préstamo pueda levantar la info de "quién/cuándo
  // aplicó" vía el mismo lookup que /apply individual (busca por
  // scheduleId en AuditLog, no por groupId). Awaited para que no se
  // pierda en Vercel serverless.
  await Promise.all(
    schedulesConFaltante.map((s) =>
      createAuditLogAsync({
        userId,
        accion: 'DG_APPLY_PAYMENT_GRUPO',
        tabla:  'PaymentSchedule',
        registroId: s.id,
        valoresNuevos: {
          groupId: params.groupId,
          numeroPago,
          metodoPago,
          monto: Number(s.montoEsperado),
          ...(esTransferencia ? { statusTransferencia: 'VERIFICADO' } : {}),
        },
      })
    )
  )

  // Y un AuditLog resumen a nivel de grupo (reportería / historial)
  createAuditLog({
    userId,
    accion: 'DG_APPLY_PAYMENT_GRUPO_SUMMARY',
    tabla: 'LoanGroup',
    registroId: params.groupId,
    valoresNuevos: {
      numeroPago,
      schedulesAplicados: schedulesConFaltante.length,
      metodoPago,
      ...(esTransferencia ? { statusTransferencia: 'VERIFICADO' } : {}),
    },
  })

  return NextResponse.json({
    message: `Pago ${numeroPago} aplicado a ${schedulesConFaltante.length} integrante(s)`,
    aplicados: schedulesConFaltante.length,
  })
}
