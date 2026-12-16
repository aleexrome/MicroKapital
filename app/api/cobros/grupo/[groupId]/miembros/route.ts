import { NextRequest, NextResponse } from 'next/server'
import { getSession } from '@/lib/session'
import { prisma } from '@/lib/prisma'
import type { Prisma } from '@prisma/client'

export async function GET(
  _req: NextRequest,
  { params }: { params: { groupId: string } }
) {
  const session = await getSession()
  if (!session?.user) return NextResponse.json({ error: 'No autorizado' }, { status: 401 })

  const { companyId, rol, branchId, id: userId } = session.user
  const tienePermisoAplicar = session.user.permisoAplicarPagos === true

  // Alcance por rol — mismo criterio que en la página del préstamo y en /cobros/grupo.
  const loanScope: Prisma.LoanWhereInput = { estado: 'ACTIVE', companyId: companyId! }
  if (rol === 'COORDINADOR' || rol === 'COBRADOR') {
    loanScope.cobradorId = userId
  } else if (rol === 'GERENTE' || rol === 'GERENTE_ZONAL') {
    const zoneIds = session.user.zonaBranchIds?.length
      ? session.user.zonaBranchIds
      : branchId ? [branchId] : null
    if (zoneIds?.length) loanScope.branchId = { in: zoneIds }
  } else if (rol !== 'DIRECTOR_GENERAL' && rol !== 'SUPER_ADMIN') {
    if (!tienePermisoAplicar || !branchId) {
      return NextResponse.json({ error: 'No autorizado' }, { status: 403 })
    }
    loanScope.branchId = branchId
  }

  const grupo = await prisma.loanGroup.findFirst({
    where: {
      id: params.groupId,
      loans: { some: loanScope },
    },
    select: { id: true, nombre: true },
  })

  if (!grupo) return NextResponse.json({ error: 'Grupo no encontrado' }, { status: 404 })

  // Préstamos activos del grupo dentro del alcance del usuario.
  // Trae TODAS las cuotas no cerradas + sus Payments vivos. En código
  // escogemos la primera cuota que NO esté cubierta por transferencias
  // PENDIENTES — antes devolvíamos siempre la primera PENDING, y como
  // una transfer no verificada no actualiza `schedule.estado` ni
  // `montoPagado`, el coord volvía a capturar sobre la misma cuota
  // y se apilaban transfers PENDIENTES duplicadas.
  const loans = await prisma.loan.findMany({
    where: {
      loanGroupId: params.groupId,
      ...loanScope,
    },
    include: {
      client: { select: { id: true, nombreCompleto: true } },
      schedule: {
        where: { estado: { in: ['PENDING', 'OVERDUE', 'PARTIAL'] } },
        orderBy: { numeroPago: 'asc' },
        select: {
          id:               true,
          numeroPago:       true,
          estado:           true,
          montoEsperado:    true,
          montoPagado:      true,
          payments: {
            where: {
              canceledAt: null,
              metodoPago: 'TRANSFER',
              statusTransferencia: 'PENDIENTE',
            },
            select: { monto: true },
          },
        },
      },
    },
    orderBy: { createdAt: 'asc' },
  })

  const data = loans
    .map((l) => {
      // Primera cuota no cerrada que todavía necesita dinero (después de
      // restar lo ya abonado + lo que está en transfer PENDIENTE).
      const sched = l.schedule.find((s) => {
        const pendTransfer = s.payments.reduce((sum, p) => sum + Number(p.monto), 0)
        const restante = Number(s.montoEsperado) - Number(s.montoPagado) - pendTransfer
        return restante > 0.009
      })
      if (!sched) return null
      return {
        scheduleId:   sched.id,
        loanId:       l.id,
        clientId:     l.client.id,
        clientNombre: l.client.nombreCompleto,
        numeroPago:   sched.numeroPago,
        totalPagos:   l.plazo,
        monto:        Number(sched.montoEsperado) - Number(sched.montoPagado)
                    - sched.payments.reduce((sum, p) => sum + Number(p.monto), 0),
        estadoActual: sched.estado,
      }
    })
    .filter((x): x is NonNullable<typeof x> => x !== null)

  return NextResponse.json({ data, grupoNombre: grupo.nombre })
}
