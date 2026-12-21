import { NextRequest, NextResponse } from 'next/server'
import { z } from 'zod'
import { getSession } from '@/lib/session'
import { prisma } from '@/lib/prisma'
import { canChecar } from '@/lib/checador'
import { todayMxYMD } from '@/lib/timezone'

export const dynamic = 'force-dynamic'

const schema = z.object({
  tipo: z.enum(['ENTRADA', 'SALIDA']),
  lat: z.number().min(-90).max(90),
  lng: z.number().min(-180).max(180),
  accuracy: z.number().min(0).optional(),
})

export async function POST(req: NextRequest) {
  const session = await getSession()
  if (!session?.user) return NextResponse.json({ error: 'No autorizado' }, { status: 401 })

  const { id: userId, rol, companyId } = session.user

  if (!canChecar(rol)) {
    return NextResponse.json({ error: 'Tu rol no checa asistencia' }, { status: 403 })
  }

  const body = await req.json().catch(() => null)
  const parsed = schema.safeParse(body)
  if (!parsed.success) {
    return NextResponse.json({ error: 'Datos inválidos', detalles: parsed.error.flatten() }, { status: 400 })
  }
  const { tipo, lat, lng, accuracy } = parsed.data

  const fecha = todayMxYMD()

  // Reglas de orden:
  //  - No se puede checar SALIDA si no hay ENTRADA del mismo día.
  //  - No se puede checar ENTRADA si ya hay ENTRADA del día (unique
  //    lo refuerza, pero devolvemos mensaje claro).
  //  - No se puede checar SALIDA dos veces (unique).
  const checadasHoy = await prisma.checada.findMany({
    where: { userId, fecha },
    select: { tipo: true, timestamp: true },
  })

  const yaEntrada = checadasHoy.find((c) => c.tipo === 'ENTRADA')
  const yaSalida = checadasHoy.find((c) => c.tipo === 'SALIDA')

  if (tipo === 'ENTRADA' && yaEntrada) {
    return NextResponse.json({
      error: 'Ya registraste tu entrada hoy. Las checadas no se pueden modificar.',
    }, { status: 409 })
  }
  if (tipo === 'SALIDA' && !yaEntrada) {
    return NextResponse.json({
      error: 'Primero debes checar entrada.',
    }, { status: 409 })
  }
  if (tipo === 'SALIDA' && yaSalida) {
    return NextResponse.json({
      error: 'Ya registraste tu salida hoy. Las checadas no se pueden modificar.',
    }, { status: 409 })
  }

  try {
    await prisma.checada.create({
      data: { companyId: companyId!, userId, fecha, tipo, lat, lng, accuracy },
    })
  } catch (err: unknown) {
    // Si otra petición concurrente creó la misma checada, el unique
    // lanza P2002. Devolvemos 409 claro en vez de 500.
    const code = (err as { code?: string } | null)?.code
    if (code === 'P2002') {
      return NextResponse.json({ error: 'Ya existe esa checada para hoy.' }, { status: 409 })
    }
    throw err
  }

  // Devolvemos el estado fresco del día.
  const estado = await prisma.checada.findMany({
    where: { userId, fecha },
    orderBy: { timestamp: 'asc' },
    select: { tipo: true, timestamp: true, lat: true, lng: true, accuracy: true },
  })

  return NextResponse.json({ ok: true, fecha, checadas: estado })
}
