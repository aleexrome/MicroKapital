import { NextRequest, NextResponse } from 'next/server'
import { getSession } from '@/lib/session'
import { prisma } from '@/lib/prisma'
import { canVerChecadorAdmin, ROLES_CHECABLES } from '@/lib/checador'
import { todayMxYMD } from '@/lib/timezone'

export const dynamic = 'force-dynamic'

/**
 * Lista el estado del día para TODOS los usuarios checables de la
 * empresa (activos). Usado por /checador/admin con polling.
 *
 * Query params (todos opcionales):
 *  - fecha     YYYY-MM-DD       (default: hoy MX)
 *  - branchId  uuid             (filtra por sucursal)
 *  - rol       UserRole         (filtra por rol checable)
 *  - userId    uuid             (un usuario específico)
 *
 * Devuelve [{ user, branch, entrada?, salida?, estado }] ordenados por
 * sucursal + nombre.
 */
export async function GET(req: NextRequest) {
  const session = await getSession()
  if (!session?.user) return NextResponse.json({ error: 'No autorizado' }, { status: 401 })

  const { rol, companyId } = session.user
  if (!canVerChecadorAdmin(rol)) {
    return NextResponse.json({ error: 'Sin acceso' }, { status: 403 })
  }

  const sp = req.nextUrl.searchParams
  const fecha = sp.get('fecha') || todayMxYMD()
  const branchId = sp.get('branchId') || undefined
  const rolFiltro = sp.get('rol') as (typeof ROLES_CHECABLES)[number] | null
  const userIdFiltro = sp.get('userId') || undefined

  // 1. Users checables de la empresa
  const whereUser: Record<string, unknown> = {
    companyId: companyId!,
    activo: true,
    rol: rolFiltro && ROLES_CHECABLES.includes(rolFiltro) ? rolFiltro : { in: ROLES_CHECABLES },
  }
  if (branchId) whereUser.branchId = branchId
  if (userIdFiltro) whereUser.id = userIdFiltro

  const users = await prisma.user.findMany({
    where: whereUser,
    select: {
      id: true,
      nombre: true,
      email: true,
      rol: true,
      fotoPerfilUrl: true,
      branch: { select: { id: true, nombre: true } },
    },
    orderBy: [{ branch: { nombre: 'asc' } }, { nombre: 'asc' }],
  })

  // 2. Checadas de la fecha
  const userIds = users.map((u) => u.id)
  const checadas = userIds.length
    ? await prisma.checada.findMany({
        where: { userId: { in: userIds }, fecha },
        select: {
          userId: true,
          tipo: true,
          timestamp: true,
          lat: true,
          lng: true,
          accuracy: true,
        },
      })
    : []

  const byUser = new Map<string, { ENTRADA?: typeof checadas[number]; SALIDA?: typeof checadas[number] }>()
  for (const c of checadas) {
    const entry = byUser.get(c.userId) ?? {}
    entry[c.tipo] = c
    byUser.set(c.userId, entry)
  }

  const rows = users.map((u) => {
    const d = byUser.get(u.id) ?? {}
    const estado = d.SALIDA ? 'FUERA' : d.ENTRADA ? 'DENTRO' : 'SIN_CHECAR'
    return {
      user: u,
      entrada: d.ENTRADA
        ? { timestamp: d.ENTRADA.timestamp, lat: d.ENTRADA.lat, lng: d.ENTRADA.lng, accuracy: d.ENTRADA.accuracy }
        : null,
      salida: d.SALIDA
        ? { timestamp: d.SALIDA.timestamp, lat: d.SALIDA.lat, lng: d.SALIDA.lng, accuracy: d.SALIDA.accuracy }
        : null,
      estado,
    }
  })

  return NextResponse.json({ fecha, rows })
}
