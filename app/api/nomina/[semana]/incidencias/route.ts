import { NextRequest, NextResponse } from 'next/server'
import { z } from 'zod'
import { getSession } from '@/lib/session'
import { prisma } from '@/lib/prisma'
import { idToSaturday } from '@/lib/week-utils'
import { createAuditLog } from '@/lib/audit'

export const dynamic = 'force-dynamic'

const ROLES_PUEDEN = new Set(['DIRECTOR_GENERAL', 'DIRECTOR_COMERCIAL', 'SUPER_ADMIN'])

const bodySchema = z.object({
  userId: z.string().uuid(),
  motivo: z.string().trim().min(3, 'El motivo debe tener al menos 3 caracteres').max(500),
  // Default $50 pero editable. Positivo, hasta 10,000 por seguridad.
  monto: z.number().positive().max(10_000).optional(),
})

export async function POST(
  req: NextRequest,
  { params }: { params: { semana: string } },
) {
  const session = await getSession()
  if (!session?.user) return NextResponse.json({ error: 'No autorizado' }, { status: 401 })

  const { rol, companyId, id: userId } = session.user
  if (!ROLES_PUEDEN.has(rol)) {
    return NextResponse.json({ error: 'Solo Dirección puede crear incidencias' }, { status: 403 })
  }

  if (!/^\d{4}-\d{2}-\d{2}$/.test(params.semana)) {
    return NextResponse.json({ error: 'Semana inválida' }, { status: 400 })
  }
  const saturday = idToSaturday(params.semana)
  if (isNaN(saturday.getTime())) {
    return NextResponse.json({ error: 'Semana inválida' }, { status: 400 })
  }

  const body = await req.json().catch(() => null)
  const parsed = bodySchema.safeParse(body)
  if (!parsed.success) {
    return NextResponse.json({ error: 'Datos inválidos', detalles: parsed.error.flatten() }, { status: 400 })
  }
  const { userId: empleadoId, motivo, monto } = parsed.data

  // El empleado señalado debe pertenecer a la misma empresa (defensa
  // contra IDs forjados). No restringimos por rol — se puede cargar
  // incidencia incluso a otro director si así se decide.
  const empleado = await prisma.user.findFirst({
    where: { id: empleadoId, companyId: companyId!, activo: true },
    select: { id: true, nombre: true },
  })
  if (!empleado) {
    return NextResponse.json({ error: 'Empleado no encontrado en la empresa' }, { status: 404 })
  }

  const incidencia = await prisma.nominaIncidencia.create({
    data: {
      companyId: companyId!,
      userId: empleadoId,
      semanaSabado: saturday,
      motivo: motivo.trim(),
      monto: monto ?? 50,
      creadoPorId: userId,
    },
    select: {
      id: true, motivo: true, monto: true, createdAt: true,
      creadoPor: { select: { nombre: true } },
    },
  })

  createAuditLog({
    userId,
    accion: 'NOMINA_INCIDENCIA_CREADA',
    tabla: 'NominaIncidencia',
    registroId: incidencia.id,
    valoresNuevos: {
      empleadoId, empleado: empleado.nombre, semanaSabado: params.semana,
      motivo: motivo.trim(), monto: Number(incidencia.monto),
    },
  })

  return NextResponse.json({
    ok: true,
    incidencia: {
      id: incidencia.id,
      motivo: incidencia.motivo,
      monto: Number(incidencia.monto),
      creadoPor: incidencia.creadoPor?.nombre ?? '—',
      createdAt: incidencia.createdAt.toISOString(),
    },
  })
}
