import { NextRequest, NextResponse } from 'next/server'
import { prisma } from '@/lib/prisma'
import { getSaturday } from '@/lib/week-utils'
import { createAuditLog } from '@/lib/audit'

/**
 * Cron semanal (viernes 23:00 CDMX = sábado 05:00 UTC) que sella con
 * `enRezagoDesde = NOW()` todos los loans ACTIVE que esta semana
 * califican como rezago recuperable y que aún NO tienen el sello.
 *
 * Mismo criterio que `rezagoLoanFilter`:
 *   - loan.estado = ACTIVE
 *   - cliente no soft-deleted
 *   - sin solicitud de cancelación por limbo
 *   - al menos una cuota del plan con fechaVencimiento >= hace 14 d
 *     respecto al sábado de la semana en curso
 *   - al menos una cuota PENDING/OVERDUE/PARTIAL con fechaVencimiento
 *     < sábado (es decir, con rezago real)
 *
 * Así los nuevos que entren por la "puerta de 14 días" cada semana
 * quedan marcados antes de que esa ventana se cierre. Después del
 * sello se arrastran indefinidamente hasta cobrarse o pasar a
 * LIQUIDATED/DEFAULTED.
 *
 * Idempotente: los ya sellados no se tocan.
 *
 * Vercel Cron invoca GET con header Authorization Bearer = CRON_SECRET.
 */
export async function GET(req: NextRequest) {
  const auth = req.headers.get('authorization')
  const expected = `Bearer ${process.env.CRON_SECRET ?? ''}`
  if (!process.env.CRON_SECRET || auth !== expected) {
    return NextResponse.json({ error: 'Unauthorized' }, { status: 401 })
  }

  const saturday = getSaturday(new Date())
  const hace14 = new Date(saturday.getTime() - 14 * 24 * 60 * 60 * 1000)
  const now = new Date()

  // Procesamos todas las companies — por si en algún futuro hay más
  // de una, el cron no queda atado a una sola.
  const companies = await prisma.company.findMany({
    where: { activa: true },
    select: { id: true, nombre: true },
  })

  const resumen: Array<{ companyId: string; nombre: string; sellados: number }> = []

  for (const empresa of companies) {
    const candidatos = await prisma.loan.findMany({
      where: {
        companyId: empresa.id,
        estado: 'ACTIVE',
        enRezagoDesde: null,
        client: { eliminadoEn: null },
        solicitudCancelacionLimbo: { is: null },
        schedule: {
          some: { fechaVencimiento: { gte: hace14 } },
        },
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
      resumen.push({ companyId: empresa.id, nombre: empresa.nombre, sellados: 0 })
      continue
    }

    const ids = candidatos.map((l) => l.id)
    await prisma.loan.updateMany({
      where: { id: { in: ids } },
      data: { enRezagoDesde: now },
    })

    createAuditLog({
      userId: null,
      accion: 'REZAGO_SELLAR_CRON',
      tabla: 'Loan',
      registroId: ids[0],
      valoresNuevos: {
        companyId: empresa.id,
        cantidad: ids.length,
        ids,
        enRezagoDesde: now.toISOString(),
      },
    })

    resumen.push({ companyId: empresa.id, nombre: empresa.nombre, sellados: ids.length })
  }

  return NextResponse.json({ ok: true, corridoEn: now.toISOString(), resumen })
}
