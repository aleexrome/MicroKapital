import { redirect } from 'next/navigation'
import { getSession } from '@/lib/session'
import { prisma } from '@/lib/prisma'
import { canChecar, canVerChecadorAdmin } from '@/lib/checador'
import { todayMxYMD } from '@/lib/timezone'
import { ChecadorClient } from '@/components/checador/ChecadorClient'

export const dynamic = 'force-dynamic'

export default async function ChecadorPage() {
  const session = await getSession()
  if (!session?.user) redirect('/login')

  const { id: userId, rol, name } = session.user

  // Admin directo si no checan: los mandamos al panel.
  if (!canChecar(rol)) {
    if (canVerChecadorAdmin(rol)) redirect('/checador/admin')
    redirect('/dashboard')
  }

  const fecha = todayMxYMD()
  const checadasHoy = await prisma.checada.findMany({
    where: { userId, fecha },
    orderBy: { timestamp: 'asc' },
    select: { tipo: true, timestamp: true, lat: true, lng: true, accuracy: true },
  })

  const entrada = checadasHoy.find((c) => c.tipo === 'ENTRADA') ?? null
  const salida = checadasHoy.find((c) => c.tipo === 'SALIDA') ?? null

  return (
    <ChecadorClient
      nombre={name || 'Tu cuenta'}
      fecha={fecha}
      initialEntrada={
        entrada
          ? { timestamp: entrada.timestamp.toISOString(), lat: entrada.lat, lng: entrada.lng, accuracy: entrada.accuracy ?? null }
          : null
      }
      initialSalida={
        salida
          ? { timestamp: salida.timestamp.toISOString(), lat: salida.lat, lng: salida.lng, accuracy: salida.accuracy ?? null }
          : null
      }
      puedeAdmin={canVerChecadorAdmin(rol)}
    />
  )
}
