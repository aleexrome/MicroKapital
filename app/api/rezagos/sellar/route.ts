import { NextRequest, NextResponse } from 'next/server'
import { getSession } from '@/lib/session'
import { prisma } from '@/lib/prisma'
import { getSaturday } from '@/lib/week-utils'
import { createAuditLog } from '@/lib/audit'

export const dynamic = 'force-dynamic'

/**
 * Sella `enRezagoDesde = NOW()` sobre todos los loans ACTIVE que hoy
 * califican como rezago recuperable y que aún NO tienen el sello.
 *
 * Mismo criterio que el helper `rezagoLoanFilter`:
 *   - loan.estado = ACTIVE
 *   - cliente no soft-deleted
 *   - sin solicitud de cancelación por limbo
 *   - al menos una cuota con fechaVencimiento >= hace 14 d del sábado
 *   - al menos una cuota PENDING/OVERDUE/PARTIAL con fechaVencimiento
 *     < sábado (es decir, hay rezago real)
 *
 * Idempotente: los loans ya sellados no se tocan. Solo DG/DC/SA pueden
 * correrlo. Devuelve cuántos loans quedaron recién sellados.
 */
const ROLES_PUEDEN = new Set(['DIRECTOR_GENERAL', 'DIRECTOR_COMERCIAL', 'SUPER_ADMIN'])

export async function POST(_req: NextRequest) {
  const session = await getSession()
  if (!session?.user) return NextResponse.json({ error: 'No autorizado' }, { status: 401 })
  if (!ROLES_PUEDEN.has(session.user.rol)) {
    return NextResponse.json({ error: 'Sin permiso' }, { status: 403 })
  }

  const saturday = getSaturday(new Date())
  const hace14 = new Date(saturday.getTime() - 14 * 24 * 60 * 60 * 1000)

  const candidatos = await prisma.loan.findMany({
    where: {
      companyId: session.user.companyId!,
      estado: 'ACTIVE',
      enRezagoDesde: null,
      client: { eliminadoEn: null },
      solicitudCancelacionLimbo: { is: null },
      schedule: {
        some: { fechaVencimiento: { gte: hace14 } },
      },
      // Al menos una cuota vencida sin cerrar.
      AND: [{
        schedule: {
          some: {
            fechaVencimiento: { lt: saturday },
            estado: { in: ['PENDING', 'OVERDUE', 'PARTIAL'] },
          },
        },
      }],
    },
    select: { id: true },
  })

  if (candidatos.length === 0) {
    return NextResponse.json({ ok: true, sellados: 0 })
  }

  const ids = candidatos.map((l) => l.id)
  const now = new Date()
  await prisma.loan.updateMany({
    where: { id: { in: ids } },
    data: { enRezagoDesde: now },
  })

  createAuditLog({
    userId: session.user.id,
    accion: 'REZAGO_SELLAR_BATCH',
    tabla: 'Loan',
    registroId: ids[0],
    valoresNuevos: { ids, cantidad: ids.length, enRezagoDesde: now.toISOString() },
  })

  return NextResponse.json({ ok: true, sellados: ids.length })
}
