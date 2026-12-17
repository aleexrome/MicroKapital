import { Prisma } from '@prisma/client'
import type { PrismaClient } from '@prisma/client'

/**
 * Error lanzado cuando se detecta un intento de doble-aplicación de pago
 * (típicamente por doble-click de la UI antes de que la primera request
 * termine). El handler debe convertirlo en 409 Conflict.
 */
export class DoublePaymentError extends Error {
  readonly code = 'DOUBLE_PAYMENT'
  constructor(message: string) {
    super(message)
    this.name = 'DoublePaymentError'
  }
}

type TxClient = Omit<PrismaClient, '$connect' | '$disconnect' | '$on' | '$transaction' | '$use' | '$extends'>

/**
 * Detecta duplicados por (scheduleId, cobradorId, monto) dentro de una
 * ventana corta. Si hay un Payment no cancelado con esos mismos datos
 * creado en los últimos `windowSeconds` segundos, lanza DoublePaymentError.
 *
 * Caso real: botón "Aplicar" sin debounce + sin idempotencia server —
 * un doble-click del coord crea dos Payments al mismo schedule por el
 * mismo monto con 2 segundos de diferencia. Este guard rechaza el
 * segundo.
 *
 * Llamarlo DENTRO de la transacción, justo antes de `tx.payment.create`.
 */
export async function assertNoDoublePayment(
  tx: TxClient,
  scheduleId: string | null,
  cobradorId: string,
  monto: number | Prisma.Decimal,
  windowSeconds = 30,
): Promise<void> {
  if (!scheduleId) return
  const since = new Date(Date.now() - windowSeconds * 1000)
  const reciente = await tx.payment.findFirst({
    where: {
      scheduleId,
      cobradorId,
      monto:      new Prisma.Decimal(monto),
      canceledAt: null,
      fechaHora:  { gte: since },
    },
    select: { id: true, fechaHora: true },
  })
  if (reciente) {
    const segundos = Math.round((Date.now() - reciente.fechaHora.getTime()) / 1000)
    throw new DoublePaymentError(
      `Ya hay un pago de $${Number(monto).toLocaleString('es-MX')} de este cobrador para esta cuota hace ${segundos}s. Si quieres aplicar otro pago igual, espera medio minuto.`,
    )
  }
}

/**
 * Error lanzado cuando un nuevo cobro quiere entrar sobre una cuota
 * que ya está totalmente cubierta por lo pagado + las transferencias
 * PENDIENTES de verificación. El handler debe convertirlo en 400.
 *
 * Caso real: coord captura una transfer de $1,400 por la cuota #2.
 * statusTransferencia queda PENDIENTE hasta que el GZ la verifique
 * (sin actualizar montoPagado del schedule). Si el coord re-entra a
 * cobrar y captura OTRA vez $1,400, el sistema la aceptaba porque la
 * cuota técnicamente sigue en PENDING con montoPagado=0. Este guard
 * lo rechaza.
 */
export class PendingTransferDuplicationError extends Error {
  readonly code = 'PENDING_TRANSFER_DUP'
  constructor(message: string) {
    super(message)
    this.name = 'PendingTransferDuplicationError'
  }
}

/**
 * Rechaza un cobro nuevo si `montoPagado + transfers PENDIENTES + nuevo
 * monto` rebasa el `montoEsperado` de la cuota. Es el corazón del
 * "anti-doble transferencia pendiente": si ya hay una transfer de la
 * cuota entera esperando verificación, no deja meter otra encima.
 *
 * Llamarlo ANTES de abrir la transacción — puede querer cancelar con
 * una query previa para no bloquear si rebasa.
 *
 * Pasa `allowAdminOverride: true` cuando el llamador es un endpoint de
 * dirección (p. ej. /apply) y la dirección ya confirmó que sabe lo que
 * hace (p. ej. `excedeMontoConfirmado` en body).
 */
export async function assertNoPendingTransferDuplication(
  prismaOrTx: TxClient,
  scheduleId: string,
  nuevoMonto: number,
  opts: { allowAdminOverride?: boolean } = {},
): Promise<void> {
  if (opts.allowAdminOverride) return
  const schedule = await prismaOrTx.paymentSchedule.findUnique({
    where: { id: scheduleId },
    select: {
      montoEsperado: true,
      montoPagado:   true,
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
  if (!schedule) return
  const montoEsperado = Number(schedule.montoEsperado)
  const yaPagado      = Number(schedule.montoPagado ?? 0)
  const pendiente     = schedule.payments.reduce((s, p) => s + Number(p.monto), 0)
  const faltanteReal  = Math.max(0, montoEsperado - yaPagado - pendiente)
  if (nuevoMonto > faltanteReal + 0.009) {
    const pendienteStr = pendiente > 0
      ? `Esta cuota ya tiene $${pendiente.toLocaleString('es-MX', { minimumFractionDigits: 2 })} en transferencia esperando verificación del GZ.`
      : `Esta cuota ya tiene $${yaPagado.toLocaleString('es-MX', { minimumFractionDigits: 2 })} cobrado.`
    throw new PendingTransferDuplicationError(
      `${pendienteStr} El monto de $${nuevoMonto.toLocaleString('es-MX', { minimumFractionDigits: 2 })} la sobrepasa. Espera a que el GZ verifique la transferencia; cuando la valide, la cuota queda cerrada automáticamente.`,
    )
  }
}
