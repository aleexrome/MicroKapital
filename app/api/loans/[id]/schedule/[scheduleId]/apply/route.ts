import { NextRequest, NextResponse } from 'next/server'
import { getSession } from '@/lib/session'
import { prisma } from '@/lib/prisma'
import { createAuditLogAsync } from '@/lib/audit'
import { todayMx } from '@/lib/timezone'
import { detectarMora } from '@/lib/moras'
import { assertNoDoublePayment, DoublePaymentError, assertNoPendingTransferDuplication, PendingTransferDuplicationError } from '@/lib/paymentGuard'
import { z } from 'zod'

// El "aplicar pago" lo usa Dirección/Op. Admin para registrar cobros que
// llegaron por transferencia (default). Antes esto solo movía el schedule
// a PAID y no creaba Payment ni movimiento en caja, por lo que la cobranza
// efectiva e ingresos a caja no cuadraban. Ahora siempre se genera Payment
// y se actualiza CashRegister para que la cobranza efectiva refleje únicamente
// lo respaldado por un movimiento real.
const schema = z.object({
  metodoPago: z.enum(['CASH', 'CARD', 'TRANSFER']).optional(),
}).optional()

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
    return NextResponse.json({ error: 'No autorizado para aplicar pagos' }, { status: 403 })
  }

  // Parseo del cuerpo (opcional). Default = TRANSFER porque el caso de uso
  // típico es la dirección registrando un depósito/transferencia recibido.
  let metodoPago: 'CASH' | 'CARD' | 'TRANSFER' = 'TRANSFER'
  try {
    const raw = await req.json().catch(() => null)
    if (raw) {
      const parsed = schema.safeParse(raw)
      if (parsed.success && parsed.data?.metodoPago) {
        metodoPago = parsed.data.metodoPago
      }
    }
  } catch {
    // body opcional — ignoramos errores de parseo y seguimos con TRANSFER
  }

  // Usuarios con permiso: solo pueden actuar sobre préstamos de su sucursal
  const loanFilter = esOpAdmin
    ? { companyId: companyId! }
    : { companyId: companyId!, ...(userBranchId ? { branchId: userBranchId } : {}) }

  const schedule = await prisma.paymentSchedule.findFirst({
    where: {
      id: params.scheduleId,
      loanId: params.id,
      loan: loanFilter,
    },
    include: {
      loan: {
        select: {
          id: true,
          estado: true,
          companyId: true,
          clientId: true,
          branchId: true,
          cobradorId: true,
        },
      },
      // Traemos las transferencias PENDIENTES de esta cuota para
      // descontarlas del monto a aplicar — si ya hay una transfer de
      // $1,400 esperando verificación, aplicar OTRA vez $1,400 duplica.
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

  if (!schedule) {
    return NextResponse.json({ error: 'Pago no encontrado' }, { status: 404 })
  }
  if (schedule.estado === 'PAID' || schedule.estado === 'ADVANCE') {
    return NextResponse.json({ error: 'Este pago ya está marcado como pagado' }, { status: 400 })
  }

  // `now` (UTC) para timestamps universales: Payment.fechaHora, verificadoAt.
  // `pagadoAtMx` (06:00 UTC del día CDMX) para PaymentSchedule.pagadoAt, que
  // representa fecha calendario y se cruza con rangos semanales en CDMX.
  const now = new Date()
  const pagadoAtMx = todayMx()
  // El Payment creado al aplicar debe cubrir SOLO el faltante — si la cuota
  // ya traía un abono parcial (p.ej. coord capturó $7,000 y Dirección cierra
  // los $11,333.33 restantes de una cuota de $18,333.33), registrar el
  // montoEsperado completo genera un sobre-cobro que duplica en caja/banca.
  // Si además hay una transfer PENDIENTE sobre la cuota, también se
  // descuenta — si ya está cubierta, bloqueamos la aplicación con mensaje
  // claro al user.
  const montoEsperadoNum = Number(schedule.montoEsperado)
  const montoPagadoPrev  = Number(schedule.montoPagado ?? 0)
  const pendienteTransfer = schedule.payments.reduce((sum, p) => sum + Number(p.monto), 0)
  const monto = Math.max(0, montoEsperadoNum - montoPagadoPrev - pendienteTransfer)
  if (monto <= 0.009) {
    return NextResponse.json({
      error: 'CUOTA_YA_CUBIERTA',
      message: pendienteTransfer > 0
        ? `Esta cuota ya tiene $${pendienteTransfer.toFixed(2)} en transferencia esperando verificación del GZ. No apliques otro pago — cuando el GZ la valide, la cuota queda cerrada automáticamente.`
        : 'La cuota ya está completamente cubierta.',
    }, { status: 400 })
  }
  // El movimiento de caja se registra contra el cobrador titular del crédito
  // (no contra el director que aplica), así la caja diaria del cobrador
  // refleja todo lo cobrado en su ruta — efectivo, tarjeta y transferencias.
  const cobradorRegistroId = schedule.loan.cobradorId
  const fechaCaja = todayMx()

  const snapshotAntes = {
    estado: schedule.estado,
    montoPagado: schedule.montoPagado,
    pagadoAt: schedule.pagadoAt,
    loanEstado: schedule.loan.estado,
  }

  try {
    await prisma.$transaction(async (tx) => {
    // Idempotencia: rechazar doble-click. Si ya existe un Payment no
    // cancelado del mismo (scheduleId, cobradorId, monto) en los
    // últimos 30 segundos, lanzamos DoublePaymentError → 409.
    await assertNoDoublePayment(tx, schedule.id, cobradorRegistroId, monto)

    const esTransferencia = metodoPago === 'TRANSFER'

    // 1. Crear el Payment de respaldo.
    //
    //    Para TRANSFER aplicado vía este endpoint: queda VERIFICADO directo
    //    porque quien usa /apply es DG/DC/SA o un usuario con
    //    permisoAplicarPagos (Cristina) — todos ellos son la autoridad
    //    final para validar transferencias. El flujo de "Validar en
    //    /transferencias" es para cobros capturados por cobradores
    //    regulares, no para los aplicados por dirección.
    const payment = await tx.payment.create({
      data: {
        loanId:     schedule.loan.id,
        scheduleId: schedule.id,
        cobradorId: cobradorRegistroId,
        clientId:   schedule.loan.clientId,
        monto,
        metodoPago,
        fechaHora:  now,
        notas:      `Aplicado por ${esOpAdmin ? 'dirección' : 'op. admin'} (${metodoPago})`,
        ...(esTransferencia ? {
          statusTransferencia: 'VERIFICADO' as const,
          verificadoPorId:     userId,
          verificadoAt:        now,
        } : {}),
      },
    })

    // Detección de multa/mora: si `now` en CDMX ya pasó la hora límite
    // del día del vencimiento o pasó al día siguiente, generar MoraCobro
    // como registro pendiente (no cobrada) para reportería. Único por
    // (schedule, tipo) — si ya existía uno de un intento previo del mismo
    // tipo, no duplicamos (pero pueden coexistir MULTA + MORA).
    const mora = detectarMora(schedule.fechaVencimiento, now)
    if (mora) {
      const ya = await tx.moraCobro.findUnique({
        where: { scheduleId_tipo: { scheduleId: schedule.id, tipo: mora.tipo } },
        select: { id: true },
      })
      if (!ya) {
        await tx.moraCobro.create({
          data: {
            companyId:       schedule.loan.companyId,
            branchId:        schedule.loan.branchId,
            loanId:          schedule.loan.id,
            scheduleId:      schedule.id,
            clientId:        schedule.loan.clientId,
            cobradorId:      cobradorRegistroId,
            tipo:            mora.tipo,
            monto:           mora.monto,
            paymentOrigenId: payment.id,
            cobrada:         false,
          },
        })
      }
    }

    // 2. Schedule pasa a PAID y caja del cobrador suma — siempre, porque
    //    quien aplicó tiene autoridad para confirmar el cobro al instante.
    await tx.paymentSchedule.update({
      where: { id: schedule.id },
      data: {
        estado:      'PAID',
        montoPagado: schedule.montoEsperado,
        pagadoAt:    pagadoAtMx,
      },
    })

    await tx.cashRegister.upsert({
      where: { cobradorId_fecha: { cobradorId: cobradorRegistroId, fecha: fechaCaja } },
      create: {
        cobradorId:           cobradorRegistroId,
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

    // 3. Si todos los pagos del crédito quedan cerrados → liquidar el crédito.
    // "Cerrado" = PAID, ADVANCE o FINANCIADO (los últimos son los que la
    // renovación anticipada absorbe). Antes solo se contaban los NOT 'PAID'
    // como pendientes, lo que dejaba loans fantasma en ACTIVE cuando ya
    // tenían schedules FINANCIADO.
    const pendientes = await tx.paymentSchedule.count({
      where: {
        loanId: params.id,
        id:     { not: schedule.id },
        estado: { notIn: ['PAID', 'ADVANCE', 'FINANCIADO'] },
      },
    })

    if (pendientes === 0 && schedule.loan.estado === 'ACTIVE') {
      await tx.loan.update({
        where: { id: schedule.loan.id },
        data:  { estado: 'LIQUIDATED' },
      })
    }
    })
  } catch (e) {
    if (e instanceof DoublePaymentError) {
      return NextResponse.json({ error: e.message, code: e.code }, { status: 409 })
    }
    throw e
  }

  // Awaited: en Vercel serverless un createAuditLog fire-and-forget
  // puede perderse si el request termina antes de que la promesa resuelva.
  // La UI del detalle del préstamo lee este AuditLog para pintar el
  // ícono "i" con quién/cuándo aplicó el pago — si se pierde, la burbuja
  // de info muestra al cobrador titular como si él hubiera cobrado.
  await createAuditLogAsync({
    userId,
    accion: 'DG_APPLY_PAYMENT',
    tabla:  'PaymentSchedule',
    registroId: schedule.id,
    valoresAnteriores: snapshotAntes,
    valoresNuevos: {
      estado:      'PAID',
      montoPagado: schedule.montoEsperado,
      pagadoAt:    pagadoAtMx,
      metodoPago,
      monto,
      ...(metodoPago === 'TRANSFER' ? { statusTransferencia: 'VERIFICADO' } : {}),
    },
  })

  return NextResponse.json({
    message: 'Pago aplicado correctamente',
  })
}
