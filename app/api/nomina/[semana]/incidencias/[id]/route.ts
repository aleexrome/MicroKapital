import { NextRequest, NextResponse } from 'next/server'
import { getSession } from '@/lib/session'
import { prisma } from '@/lib/prisma'
import { createAuditLog } from '@/lib/audit'

export const dynamic = 'force-dynamic'

const ROLES_PUEDEN = new Set(['DIRECTOR_GENERAL', 'DIRECTOR_COMERCIAL', 'SUPER_ADMIN'])

export async function DELETE(
  _req: NextRequest,
  { params }: { params: { semana: string; id: string } },
) {
  const session = await getSession()
  if (!session?.user) return NextResponse.json({ error: 'No autorizado' }, { status: 401 })

  const { rol, companyId, id: userId } = session.user
  if (!ROLES_PUEDEN.has(rol)) {
    return NextResponse.json({ error: 'Solo Dirección puede eliminar incidencias' }, { status: 403 })
  }

  const inc = await prisma.nominaIncidencia.findFirst({
    where: { id: params.id, companyId: companyId! },
    select: {
      id: true, userId: true, motivo: true, monto: true, semanaSabado: true,
      user: { select: { nombre: true } },
    },
  })
  if (!inc) {
    return NextResponse.json({ error: 'Incidencia no encontrada' }, { status: 404 })
  }

  await prisma.nominaIncidencia.delete({ where: { id: inc.id } })

  createAuditLog({
    userId,
    accion: 'NOMINA_INCIDENCIA_ELIMINADA',
    tabla: 'NominaIncidencia',
    registroId: inc.id,
    valoresAnteriores: {
      empleadoId: inc.userId,
      empleado: inc.user?.nombre,
      semanaSabado: inc.semanaSabado.toISOString().slice(0, 10),
      motivo: inc.motivo,
      monto: Number(inc.monto),
    },
  })

  return NextResponse.json({ ok: true })
}
