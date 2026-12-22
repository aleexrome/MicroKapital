import type { Prisma, UserRole } from '@prisma/client'

/**
 * Alcance (scope) mínimo para derivar el `where` de Prisma a partir
 * de la sesión del usuario. Se aplica a modelos que tienen `branchId`
 * y/o `cobradorId` a nivel raíz (Client, Loan), y también se puede
 * anidar dentro de un `loan: { ... }` para filtrar PaymentSchedule o
 * Payment por la sucursal y el cobrador del préstamo.
 */
export interface AccessUser {
  id: string
  rol: UserRole
  branchId: string | null
  zonaBranchIds?: string[] | null
  /** Override por usuario: sucursales adicionales donde puede verificar
   *  transferencias, ademas de las que le dan su rol y su zona. Se usa
   *  para casos como "Edgar valida Veracruz Central" (que es
   *  centralizada y normalmente le tocaria a Mesa de Control). Suma;
   *  no le quita permiso a nadie mas. */
  permisoVerificarTransferBranchIds?: string[] | null
  /** Modo de cartera para GZ / GERENTE: cuando true, el scope se arma
   *  con la lista de coordinadores subordinados (gerenteId → self) en
   *  lugar de las sucursales. Ignora zonaBranchIds. */
  carteraPorJerarquia?: boolean
  /** IDs de los coordinadores subordinados (gerenteId = self, activos).
   *  Precargado en session.ts solo cuando `carteraPorJerarquia` = true
   *  para no pagar la query en cada scope. */
  subordinadosIds?: string[] | null
}

/**
 * Para GZ/GERENTE con carteraPorJerarquia=true, construye la lista de
 * cobradores cuyas carteras ve: él mismo + sus subordinados por
 * jerarquía. Fail-closed si no tiene subordinados y no se ve a sí
 * mismo como cobrador tampoco (caso improbable).
 */
function cobradorIdsJerarquia(user: AccessUser): string[] {
  const ids = new Set<string>()
  ids.add(user.id)
  for (const s of user.subordinadosIds ?? []) ids.add(s)
  return Array.from(ids)
}

/**
 * Marcador inalcanzable para forzar que la query no devuelva nada
 * cuando el rol del usuario requiere sucursal pero no tiene ninguna
 * asignada. Preferimos "no ver nada" a "ver todo" (fail-closed).
 */
const NO_MATCH = '__NO_BRANCH_ASSIGNED__'

/**
 * Fragmento `where` para Client / Loan que respeta:
 * - SUPER_ADMIN                           → sin restricción.
 * - DIRECTOR_GENERAL / DIRECTOR_COMERCIAL → toda la cartera de la empresa
 *   (sin restricción de sucursal). El filtro `companyId` lo aplica el
 *   caller. Los directores se siembran con `branchId: null` precisamente
 *   porque manejan toda la empresa; restringirlos por sucursal dejaba
 *   sus dashboards en cero.
 * - GERENTE                               → clientes/préstamos de sus
 *   sucursales asignadas (zonaBranchIds o branchId) + los suyos propios
 *   como cobrador.
 * - GERENTE_ZONAL                         → registros de su zona, con
 *   fallback a su branchId individual si `zonaBranchIds` viene vacío
 *   (p. ej. porque Prisma no lo hidrata como array nativo y el JWT
 *   quedó con `null`).
 * - COORDINADOR / COBRADOR                → solo sus propios registros,
 *   restringidos además a su sucursal cuando la tienen.
 * - Sin alcance válido                    → devuelve nada (fail-closed).
 */
export function scopedClientWhere(user: AccessUser): Prisma.ClientWhereInput {
  const { rol, id: userId, branchId, zonaBranchIds } = user

  if (rol === 'SUPER_ADMIN') return {}

  if (rol === 'DIRECTOR_GENERAL' || rol === 'DIRECTOR_COMERCIAL' || rol === 'MESA_CONTROL') return {}

  if (rol === 'COORDINADOR' || rol === 'COBRADOR') {
    return {
      cobradorId: userId,
      ...(branchId ? { branchId } : {}),
    }
  }

  if (rol === 'GERENTE') {
    if (user.carteraPorJerarquia) {
      return { cobradorId: { in: cobradorIdsJerarquia(user) } }
    }
    const branchIds = zonaBranchIds?.length
      ? zonaBranchIds
      : branchId
        ? [branchId]
        : []
    if (!branchIds.length) return { id: NO_MATCH }
    return {
      OR: [
        { branchId: { in: branchIds } },
        { cobradorId: userId },
      ],
    }
  }

  if (rol === 'GERENTE_ZONAL') {
    if (user.carteraPorJerarquia) {
      return { cobradorId: { in: cobradorIdsJerarquia(user) } }
    }
    // Fallback a `branchId` cuando `zonaBranchIds` viene vacío/null.
    // Es indispensable: el `authorize()` actual aplica
    // `Array.isArray(user.zonaBranchIds)` y devuelve `null` si Prisma
    // hidrata el campo `Json?` como algo que no es array nativo — deja
    // al GERENTE_ZONAL sin alcance aunque sí tenga `branchId` asignado.
    const zoneIds = zonaBranchIds?.length
      ? zonaBranchIds
      : branchId
        ? [branchId]
        : []
    if (!zoneIds.length) return { id: NO_MATCH }
    return { branchId: { in: zoneIds } }
  }

  // Rol desconocido (p.ej. CLIENTE u otro futuro): cero registros.
  return { id: NO_MATCH }
}

/**
 * Igual que `scopedLoanWhere` pero tipado para CashRegister. CashRegister
 * tiene `branchId` y `cobradorId` a nivel raíz (igual que Loan), así que
 * la lógica de scope es idéntica — sólo cambia el tipo de retorno.
 */
export function scopedCashRegisterWhere(user: AccessUser): Prisma.CashRegisterWhereInput {
  const { rol, id: userId, branchId, zonaBranchIds } = user

  if (rol === 'SUPER_ADMIN') return {}

  if (rol === 'DIRECTOR_GENERAL' || rol === 'DIRECTOR_COMERCIAL' || rol === 'MESA_CONTROL') return {}

  if (rol === 'COORDINADOR' || rol === 'COBRADOR') {
    return {
      cobradorId: userId,
      ...(branchId ? { branchId } : {}),
    }
  }

  if (rol === 'GERENTE') {
    if (user.carteraPorJerarquia) {
      return { cobradorId: { in: cobradorIdsJerarquia(user) } }
    }
    const branchIds = zonaBranchIds?.length
      ? zonaBranchIds
      : branchId
        ? [branchId]
        : []
    if (!branchIds.length) return { id: NO_MATCH }
    return {
      OR: [
        { branchId: { in: branchIds } },
        { cobradorId: userId },
      ],
    }
  }

  if (rol === 'GERENTE_ZONAL') {
    if (user.carteraPorJerarquia) {
      return { cobradorId: { in: cobradorIdsJerarquia(user) } }
    }
    const zoneIds = zonaBranchIds?.length
      ? zonaBranchIds
      : branchId
        ? [branchId]
        : []
    if (!zoneIds.length) return { id: NO_MATCH }
    return { branchId: { in: zoneIds } }
  }

  return { id: NO_MATCH }
}

/** Igual que `scopedClientWhere` pero tipado para Loan. */
export function scopedLoanWhere(user: AccessUser): Prisma.LoanWhereInput {
  const { rol, id: userId, branchId, zonaBranchIds } = user

  if (rol === 'SUPER_ADMIN') return {}

  if (rol === 'DIRECTOR_GENERAL' || rol === 'DIRECTOR_COMERCIAL' || rol === 'MESA_CONTROL') return {}

  if (rol === 'COORDINADOR' || rol === 'COBRADOR') {
    return {
      cobradorId: userId,
      ...(branchId ? { branchId } : {}),
    }
  }

  if (rol === 'GERENTE') {
    if (user.carteraPorJerarquia) {
      return { cobradorId: { in: cobradorIdsJerarquia(user) } }
    }
    const branchIds = zonaBranchIds?.length
      ? zonaBranchIds
      : branchId
        ? [branchId]
        : []
    if (!branchIds.length) return { id: NO_MATCH }
    return {
      OR: [
        { branchId: { in: branchIds } },
        { cobradorId: userId },
      ],
    }
  }

  if (rol === 'GERENTE_ZONAL') {
    if (user.carteraPorJerarquia) {
      return { cobradorId: { in: cobradorIdsJerarquia(user) } }
    }
    // Mismo fallback que en `scopedClientWhere` — ver comentario allá.
    const zoneIds = zonaBranchIds?.length
      ? zonaBranchIds
      : branchId
        ? [branchId]
        : []
    if (!zoneIds.length) return { id: NO_MATCH }
    return { branchId: { in: zoneIds } }
  }

  return { id: NO_MATCH }
}

/**
 * Filtro para Loan que excluye préstamos cuyo cliente o grupo (si tiene)
 * fueron soft-deleted vía botón eliminar de DG. Aplicar dentro del
 * `where` de cualquier consulta de Loan, o anidado bajo `loan: {...}`
 * para filtrar PaymentSchedule / Payment del mismo modo. Sin esto,
 * borrar un cliente / grupo no los hace invisibles en cobranza, rutas,
 * agenda, etc. — sus loans aún aparecerían.
 */
export const loanNotDeletedWhere: Prisma.LoanWhereInput = {
  client: { eliminadoEn: null },
  OR: [
    { loanGroupId: null },
    { loanGroup: { eliminadoEn: null } },
  ],
}

/**
 * Visibilidad del desglose de interés.
 *
 * Solo Dirección General, Dirección Comercial y Super Admin pueden ver
 * datos como `tasaInteres`, `interes` y el `totalPago` desglosado como
 * "capital + interés". El resto de roles (gerentes zonales, gerentes,
 * coordinadores, cobradores y clientes) ven únicamente el monto a
 * cobrar/pagar sin exponer cuánto es interés.
 *
 * Aplica a la UI — las queries pueden seguir devolviendo el campo, lo
 * que se controla es qué se renderiza al usuario.
 */
export function canViewInterestData(rol: UserRole): boolean {
  return rol === 'DIRECTOR_GENERAL'
    || rol === 'DIRECTOR_COMERCIAL'
    || rol === 'SUPER_ADMIN'
}

/**
 * Puede este usuario verificar la transferencia PENDIENTE de un pago
 * capturado en la sucursal dada?
 *
 * Reglas:
 * - Override por usuario (permisoVerificarTransferBranchIds): si la
 *   sucursal esta en la lista, se permite sin importar el rol o la
 *   flag verificacionCentralizada. Suma sobre las reglas base — no le
 *   quita permiso a Mesa de Control ni a nadie mas. Se usa para casos
 *   como "Edgar valida transferencias de Veracruz Central" que es
 *   centralizada y normalmente solo Mesa la validaria.
 * - DG / DC / SUPER_ADMIN: pueden verificar en cualquier sucursal
 *   (autoridad máxima; ven todo por escalación).
 * - MESA_CONTROL: verifica SOLO en sucursales con verificacionCentralizada
 *   (Veracruz, Minatitlán, Martínez de la Torre). En las demás lo hace
 *   el GZ, para no cruzar responsabilidades.
 * - GERENTE_ZONAL / GERENTE: verifican SOLO si la sucursal NO es
 *   centralizada y su zona la incluye.
 * - Cualquier otro rol: no puede (a menos que el override lo listee).
 */
export function canVerifyTransfer(
  user: AccessUser,
  branch: { id: string; verificacionCentralizada: boolean },
): boolean {
  const rol = user.rol
  const override = user.permisoVerificarTransferBranchIds ?? null

  // Override: para DG/DC/SA funciona como RESTRICTIVO (whitelist). Si
  // tienen lista no vacía, solo pueden verificar esas sucursales. Si
  // es null, mantienen la autoridad amplia de siempre. Esto permite
  // dar DC acceso de verificación acotado a un par de sucursales sin
  // tocar sus otros permisos de dirección.
  //
  // Para GZ/GERENTE el override sigue siendo ADITIVO (suma sucursales
  // adicionales fuera de su zona, incluyendo centralizadas si aplica).
  // Caso real: Edgar GZ valida Veracruz Central aunque sea centralizada.
  if (override?.includes(branch.id)) {
    return true
  }
  if (rol === 'DIRECTOR_GENERAL' || rol === 'DIRECTOR_COMERCIAL' || rol === 'SUPER_ADMIN') {
    // Si tiene restricción explícita y la sucursal no está en la lista,
    // bloqueamos; si no hay restricción, autoridad plena.
    if (override && override.length > 0) return false
    return true
  }
  if (rol === 'MESA_CONTROL') {
    return branch.verificacionCentralizada
  }
  if (rol === 'GERENTE_ZONAL' || rol === 'GERENTE') {
    if (branch.verificacionCentralizada) return false
    const zones = user.zonaBranchIds?.length
      ? user.zonaBranchIds
      : user.branchId ? [user.branchId] : []
    return zones.includes(branch.id)
  }
  return false
}
