import type { UserRole } from '@prisma/client'

/**
 * Checador de asistencia: qué roles pueden checar entrada/salida y
 * quiénes pueden ver el panel admin con todos los registros.
 *
 * Reglas (acordadas con DG):
 * - Checan los que salen a campo: COORDINADOR, GERENTE_ZONAL,
 *   GERENTE (legacy pero aún en uso en algunas sucursales).
 * - NO checan quienes se quedan en oficina o son externos a operación
 *   de campo: DIRECTOR_GENERAL, DIRECTOR_COMERCIAL, MESA_CONTROL,
 *   SUPER_ADMIN, COBRADOR (legacy), CLIENTE.
 * - Ven el admin (tabla + mapa de todos): DIRECTOR_GENERAL,
 *   DIRECTOR_COMERCIAL, SUPER_ADMIN.
 *
 * Una vez creada una checada no puede editarse ni borrarse desde la
 * UI — la inmutabilidad la refuerza no exponer endpoint de edición y
 * el unique (userId, fecha, tipo) en BD.
 */

export function canChecar(rol: UserRole): boolean {
  return rol === 'COORDINADOR' || rol === 'GERENTE_ZONAL' || rol === 'GERENTE'
}

export function canVerChecadorAdmin(rol: UserRole): boolean {
  return rol === 'DIRECTOR_GENERAL' || rol === 'DIRECTOR_COMERCIAL' || rol === 'SUPER_ADMIN'
}

/** Lista de roles que pueden checar — útil para filtrar en el admin. */
export const ROLES_CHECABLES: UserRole[] = ['COORDINADOR', 'GERENTE_ZONAL', 'GERENTE']
