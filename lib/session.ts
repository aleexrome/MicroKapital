import { cache } from 'react'
import { cookies } from 'next/headers'
import { decode } from 'next-auth/jwt'
import { prisma } from '@/lib/prisma'
import type { UserRole } from '@prisma/client'

const SECRET = process.env.AUTH_SECRET ?? process.env.NEXTAUTH_SECRET ?? ''
// En producción (HTTPS) NextAuth usa el prefijo __Secure-
const COOKIE_NAMES = ['authjs.session-token', '__Secure-authjs.session-token']

export interface SessionUser {
  id: string
  email: string
  name: string
  rol: UserRole
  companyId: string | null
  branchId: string | null
  zonaBranchIds?: string[] | null
  permisoAplicarPagos?: boolean
  /** Override por usuario: sucursales adicionales donde puede verificar
   *  transferencias (ademas de las que le da rol + zona). Se refresca
   *  desde BD en cada request. */
  permisoVerificarTransferBranchIds?: string[] | null
  /** Cartera por jerarquía (GZ/GERENTE): cuando true, el scope se
   *  construye con la lista de coordinadores subordinados en lugar de
   *  sucursales. Ver `lib/access.ts`. */
  carteraPorJerarquia?: boolean
  /** IDs de coordinadores subordinados (gerenteId = self, activos).
   *  Solo precargado cuando `carteraPorJerarquia` = true. */
  subordinadosIds?: string[] | null
}

export interface AppSession {
  user: SessionUser
}

// Dedupe por request: cualquier server component / helper que llame
// getSession() en el mismo render comparte el resultado y evita hits
// repetidos a la BD. Antes el layout y el page de cada ruta hacían
// cada uno un findUnique(User) idéntico — 2 queries en serie por
// pgbouncer connection_limit. Con React.cache es 1 sola.
export const getSession = cache(_getSession)

async function _getSession(): Promise<AppSession | null> {
  try {
    const cookieStore = cookies()
    let tokenValue: string | undefined
    let usedCookieName = COOKIE_NAMES[0]
    for (const name of COOKIE_NAMES) {
      const val = cookieStore.get(name)?.value
      if (val) { tokenValue = val; usedCookieName = name; break }
    }
    if (!tokenValue) return null

    const decoded = await decode({ token: tokenValue, secret: SECRET, salt: usedCookieName })
    if (!decoded?.sub) return null

    // Refresca de BD los campos que pueden cambiar después del login.
    // Sin esto, modificaciones en BD (zonaBranchIds, rol, branchId,
    // permisoAplicarPagos) no se reflejan hasta que el usuario cierre y
    // vuelva a abrir sesión. Caso real: Edgar Solís — DG le agregó
    // sucursales pero la app seguía mostrando solo Veracruz porque el
    // JWT tenía la versión vieja.
    //
    // Costo: una query findUnique por id en cada render de Server
    // Component que llama getSession(). Es el patrón que ya usa el
    // layout para zonaBranchIds — aquí lo aplicamos al resto.
    let fresh: {
      rol: UserRole
      branchId: string | null
      zonaBranchIds: unknown
      permisoAplicarPagos: boolean
      permisoVerificarTransferBranchIds: unknown
      activo: boolean
      carteraPorJerarquia: boolean
      coordinadores?: { id: string }[]
    } | null = null
    try {
      fresh = await prisma.user.findUnique({
        where: { id: decoded.sub as string },
        select: {
          rol: true,
          branchId: true,
          zonaBranchIds: true,
          permisoAplicarPagos: true,
          permisoVerificarTransferBranchIds: true,
          activo: true,
          carteraPorJerarquia: true,
          // Solo necesitamos la lista cuando el scope la usa. Prisma
          // trae el array igual pero vacío si el user no tiene
          // subordinados, lo cual es ignorable.
          coordinadores: { where: { activo: true }, select: { id: true } },
        },
      })
    } catch {
      // Si la BD falla por algún motivo, caemos al JWT — mejor que
      // mostrar pantalla en blanco.
    }

    // Usuario desactivado → invalidamos la sesión
    if (fresh && !fresh.activo) return null

    return {
      user: {
        id: decoded.sub as string,
        email: decoded.email as string,
        name: decoded.name as string,
        rol: (fresh?.rol ?? decoded.rol) as UserRole,
        companyId: (decoded.companyId as string | null) ?? null,
        branchId: fresh ? fresh.branchId : ((decoded.branchId as string | null) ?? null),
        zonaBranchIds: fresh
          ? (Array.isArray(fresh.zonaBranchIds) ? (fresh.zonaBranchIds as string[]) : null)
          : ((decoded.zonaBranchIds as string[] | null) ?? null),
        permisoAplicarPagos: fresh
          ? fresh.permisoAplicarPagos
          : ((decoded.permisoAplicarPagos as boolean | null) ?? false),
        permisoVerificarTransferBranchIds: fresh
          ? (Array.isArray(fresh.permisoVerificarTransferBranchIds)
              ? (fresh.permisoVerificarTransferBranchIds as string[])
              : null)
          : null,
        carteraPorJerarquia: fresh?.carteraPorJerarquia ?? false,
        subordinadosIds: fresh?.carteraPorJerarquia
          ? (fresh.coordinadores ?? []).map((c) => c.id)
          : null,
      },
    }
  } catch {
    return null
  }
}

