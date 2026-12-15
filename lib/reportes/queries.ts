import type { Prisma, LoanType } from '@prisma/client'
import { unstable_cache } from 'next/cache'
import { prisma } from '@/lib/prisma'
import { loanNotDeletedWhere, scopedLoanWhere, type AccessUser } from '@/lib/access'
import { overdueWhere } from '@/lib/schedule'
import { todayMx, startOfDayMx } from '@/lib/timezone'
import { dailyBuckets, type DateRange } from './dateRanges'

// Cache key stable para scope + filtros. Incluye el id del user para
// no cruzar scopes entre usuarios, y una representación serializada
// de los filtros activos.
function reporteCacheKey(name: string, user: AccessUser, companyId: string, filtros: unknown): string[] {
  return [`report:${name}:${companyId}:${user.id}:${JSON.stringify(filtros ?? {})}:v1`]
}

/**
 * Filtros que se aplican a todas las consultas de reportes. Se construyen
 * a partir de la barra de filtros (FiltrosBar) y se traducen en `where`
 * de Prisma respetando el scope del usuario.
 */
export interface ReporteFiltros {
  branchIds?: string[]      // multi-select sucursal (null/empty = todas las del scope)
  cobradorIds?: string[]    // multi-select cobrador
  loanTypes?: LoanType[]    // multi-select producto
}

/**
 * Aplica filtros opcionales (sucursal/cobrador/producto) sobre el scope
 * base. El scope siempre manda — los filtros UI sólo pueden restringir más.
 *
 * Combina scope + soft-delete usando `AND` para no perder los OR del
 * scope (ej. GERENTE) al hacer spread. Mismo patrón usado en
 * `cobros/agenda/page.tsx` y `dashboard/page.tsx`.
 */
export function buildLoanWhere(
  user: AccessUser,
  companyId: string,
  filtros: ReporteFiltros = {},
): Prisma.LoanWhereInput {
  const where: Prisma.LoanWhereInput = {
    companyId,
    AND: [scopedLoanWhere(user), loanNotDeletedWhere],
  }
  if (filtros.branchIds?.length)   where.branchId   = { in: filtros.branchIds }
  if (filtros.cobradorIds?.length) where.cobradorId = { in: filtros.cobradorIds }
  if (filtros.loanTypes?.length)   where.tipo       = { in: filtros.loanTypes }
  return where
}

// ─── Cartera activa ──────────────────────────────────────────────

export interface CarteraSnapshot {
  totalCapital: number    // suma de capital de loans ACTIVE
  totalSaldoTeorico: number  // suma de totalPago (capital + interés)
  totalRecuperado: number    // suma de pagos aplicados (no cancelados) a esos loans
  totalCarteraVigente: number  // teórica - recuperado = lo que falta por recuperar
  numCreditos: number
  porTipo: Array<{ tipo: LoanType; capital: number; numCreditos: number }>
  porSucursal: Array<{ branchId: string; nombre: string; capital: number; numCreditos: number }>
  porCobrador: Array<{ cobradorId: string; nombre: string; capital: number; numCreditos: number }>
}

export async function getCarteraSnapshot(
  user: AccessUser,
  companyId: string,
  filtros: ReporteFiltros = {},
): Promise<CarteraSnapshot> {
  const where: Prisma.LoanWhereInput = { ...buildLoanWhere(user, companyId, filtros), estado: 'ACTIVE' }

  const [totales, byTipo, byBranch, byCobrador, branches, cobradores, recuperado] = await Promise.all([
    prisma.loan.aggregate({
      where,
      _sum: { capital: true, totalPago: true },
      _count: true,
    }),
    prisma.loan.groupBy({
      by: ['tipo'],
      where,
      _sum: { capital: true },
      _count: true,
    }),
    prisma.loan.groupBy({
      by: ['branchId'],
      where,
      _sum: { capital: true },
      _count: true,
    }),
    prisma.loan.groupBy({
      by: ['cobradorId'],
      where,
      _sum: { capital: true },
      _count: true,
    }),
    prisma.branch.findMany({
      where: { companyId },
      select: { id: true, nombre: true },
    }),
    prisma.user.findMany({
      where: { companyId },
      select: { id: true, nombre: true },
    }),
    // Total recuperado = pagos aplicados (no cancelados) a los mismos loans
    // filtrados. Delegamos al `where` del Loan vía la relación `loan` para
    // que el scope de rol/sucursal se aplique idéntico. Excluimos pagos
    // cancelados (canceledAt IS NULL) — solo cuenta la cobranza real.
    prisma.payment.aggregate({
      where: {
        canceledAt: null,
        loan: where,
      },
      _sum: { monto: true },
    }),
  ])

  const totalSaldoTeorico = Number(totales._sum.totalPago ?? 0)
  const totalRecuperado = Number(recuperado._sum.monto ?? 0)
  // Piso en 0 por seguridad — si por alguna razón la cobranza superara al
  // saldo teórico (redondeos, pagos duplicados), mostramos 0 en vez de un
  // negativo confuso.
  const totalCarteraVigente = Math.max(0, totalSaldoTeorico - totalRecuperado)

  const branchMap = new Map(branches.map((b) => [b.id, b.nombre]))
  const cobradorMap = new Map(cobradores.map((c) => [c.id, c.nombre]))

  return {
    totalCapital: Number(totales._sum.capital ?? 0),
    totalSaldoTeorico,
    totalRecuperado,
    totalCarteraVigente,
    numCreditos: totales._count,
    porTipo: byTipo.map((g) => ({
      tipo: g.tipo,
      capital: Number(g._sum.capital ?? 0),
      numCreditos: g._count,
    })),
    porSucursal: byBranch
      .map((g) => ({
        branchId: g.branchId,
        nombre: branchMap.get(g.branchId) ?? '—',
        capital: Number(g._sum.capital ?? 0),
        numCreditos: g._count,
      }))
      .sort((a, b) => b.capital - a.capital),
    porCobrador: byCobrador
      .map((g) => ({
        cobradorId: g.cobradorId,
        nombre: cobradorMap.get(g.cobradorId) ?? '—',
        capital: Number(g._sum.capital ?? 0),
        numCreditos: g._count,
      }))
      .sort((a, b) => b.capital - a.capital),
  }
}

// ─── Cobranza efectiva en periodo ─────────────────────────────────

export interface CobranzaSnapshot {
  total: number
  efectivo: number
  tarjeta: number
  transferenciaVerificada: number
  transferenciaPendiente: number
  numPagos: number
  porDia: Array<{ label: string; total: number; efectivo: number; tarjeta: number; transferencia: number }>
  porSucursal: Array<{ branchId: string; nombre: string; total: number; numPagos: number }>
  porCobrador: Array<{ cobradorId: string; nombre: string; total: number; numPagos: number }>
}

export async function getCobranzaSnapshot(
  user: AccessUser,
  companyId: string,
  range: DateRange,
  filtros: ReporteFiltros = {},
): Promise<CobranzaSnapshot> {
  const loanWhere = buildLoanWhere(user, companyId, filtros)
  const paymentWhere: Prisma.PaymentWhereInput = {
    fechaHora: { gte: range.inicio, lte: range.fin },
    loan: loanWhere,
    OR: [
      { metodoPago: { in: ['CASH', 'CARD'] } },
      { AND: [{ metodoPago: 'TRANSFER' }, { statusTransferencia: 'VERIFICADO' }] },
    ],
  }

  const [pagos, transfPendientes, branches, cobradores] = await Promise.all([
    prisma.payment.findMany({
      where: paymentWhere,
      select: {
        monto: true,
        metodoPago: true,
        fechaHora: true,
        cobradorId: true,
        loan: { select: { branchId: true } },
      },
    }),
    prisma.payment.aggregate({
      where: {
        fechaHora: { gte: range.inicio, lte: range.fin },
        loan: loanWhere,
        metodoPago: 'TRANSFER',
        OR: [{ statusTransferencia: { not: 'VERIFICADO' } }, { statusTransferencia: null }],
      },
      _sum: { monto: true },
    }),
    prisma.branch.findMany({ where: { companyId }, select: { id: true, nombre: true } }),
    prisma.user.findMany({ where: { companyId }, select: { id: true, nombre: true } }),
  ])

  let efectivo = 0, tarjeta = 0, transferencia = 0
  const buckets = dailyBuckets(range)
  const dayMap = new Map(
    buckets.map((b) => [
      b.label,
      { label: b.label, total: 0, efectivo: 0, tarjeta: 0, transferencia: 0 },
    ]),
  )
  const branchAcc = new Map<string, { total: number; numPagos: number }>()
  const cobradorAcc = new Map<string, { total: number; numPagos: number }>()

  function bucketLabelFor(d: Date): string {
    const fmt = new Intl.DateTimeFormat('es-MX', { weekday: 'short', day: '2-digit' })
    return fmt.format(d).replace('.', '')
  }

  for (const p of pagos) {
    const monto = Number(p.monto)
    if (p.metodoPago === 'CASH')        efectivo      += monto
    else if (p.metodoPago === 'CARD')   tarjeta       += monto
    else                                 transferencia += monto

    const dayLabel = bucketLabelFor(p.fechaHora)
    const day = dayMap.get(dayLabel)
    if (day) {
      day.total += monto
      if (p.metodoPago === 'CASH')      day.efectivo      += monto
      else if (p.metodoPago === 'CARD') day.tarjeta       += monto
      else                              day.transferencia += monto
    }

    const branchId = p.loan.branchId
    const ba = branchAcc.get(branchId) ?? { total: 0, numPagos: 0 }
    ba.total += monto; ba.numPagos += 1
    branchAcc.set(branchId, ba)

    const ca = cobradorAcc.get(p.cobradorId) ?? { total: 0, numPagos: 0 }
    ca.total += monto; ca.numPagos += 1
    cobradorAcc.set(p.cobradorId, ca)
  }

  const branchMap = new Map(branches.map((b) => [b.id, b.nombre]))
  const cobradorMap = new Map(cobradores.map((c) => [c.id, c.nombre]))

  return {
    total: efectivo + tarjeta + transferencia,
    efectivo,
    tarjeta,
    transferenciaVerificada: transferencia,
    transferenciaPendiente: Number(transfPendientes._sum.monto ?? 0),
    numPagos: pagos.length,
    porDia: Array.from(dayMap.values()),
    porSucursal: Array.from(branchAcc.entries())
      .map(([id, acc]) => ({ branchId: id, nombre: branchMap.get(id) ?? '—', ...acc }))
      .sort((a, b) => b.total - a.total),
    porCobrador: Array.from(cobradorAcc.entries())
      .map(([id, acc]) => ({ cobradorId: id, nombre: cobradorMap.get(id) ?? '—', ...acc }))
      .sort((a, b) => b.total - a.total),
  }
}

// ─── Cobranza esperada (lo que DEBÍA cobrarse en el periodo) ────────

export async function getCobranzaEsperada(
  user: AccessUser,
  companyId: string,
  range: DateRange,
  filtros: ReporteFiltros = {},
): Promise<{ total: number; numSchedules: number }> {
  const loanWhere = buildLoanWhere(user, companyId, filtros)
  const agg = await prisma.paymentSchedule.aggregate({
    where: {
      loan: loanWhere,
      fechaVencimiento: { gte: range.inicio, lte: range.fin },
      // Excluimos FINANCIADO porque esos pagos los cubre la renovación,
      // no son cobranza esperada del periodo.
      estado: { not: 'FINANCIADO' },
    },
    _sum: { montoEsperado: true },
    _count: true,
  })
  return {
    total: Number(agg._sum.montoEsperado ?? 0),
    numSchedules: agg._count,
  }
}

// ─── Mora — buckets 1-7, 8-15, 16+ ─────────────────────────────────

export interface MoraSnapshot {
  total: number
  numSchedules: number
  numClientes: number
  buckets: { rango: '1-7' | '8-15' | '16+'; monto: number; count: number }[]
  porSucursal: Array<{ branchId: string; nombre: string; monto: number; count: number }>
  porCobrador: Array<{ cobradorId: string; nombre: string; monto: number; count: number }>
  // Detalle línea-por-cliente para la vista y el reporte impreso.
  // Un cliente puede tener varios pagos vencidos: agregamos su mora
  // total, el conteo de pagos y el máximo de días de atraso.
  // El tipo y grupo son del "primer" loan vencido del cliente (en la
  // práctica un cliente tiene un solo crédito activo por tipo, y para
  // el reporte impreso alcanza con esa dimensión para agrupar).
  clientes: Array<{
    clientId: string
    nombre: string
    telefono: string | null
    cobradorId: string
    cobradorNombre: string
    branchId: string
    branchNombre: string
    tipo: LoanType
    nombreGrupo: string | null
    avalNombre: string | null
    avalTelefono: string | null
    pagosVencidos: number
    monto: number
    diasMax: number
  }>
}

export async function getMoraSnapshot(
  user: AccessUser,
  companyId: string,
  filtros: ReporteFiltros = {},
): Promise<MoraSnapshot> {
  // Cache 30s por scope + filtros. El reporte de mora es pesado
  // (overdueWhere + agregados por cliente) y rara vez se consulta
  // dos veces en segundos distintos con cambios reales. 30s es un
  // compromiso entre frescura y no reventar BD cada click.
  return unstable_cache(
    () => getMoraSnapshotNoCache(user, companyId, filtros),
    reporteCacheKey('mora', user, companyId, filtros),
    { revalidate: 30 },
  )()
}

async function getMoraSnapshotNoCache(
  user: AccessUser,
  companyId: string,
  filtros: ReporteFiltros = {},
): Promise<MoraSnapshot> {
  const today = todayMx()
  const loanWhere = buildLoanWhere(user, companyId, filtros)

  // Solo cuenta la mora de préstamos ACTIVOS o en DEFAULT. Los
  // LIQUIDATED (ya cerrados), RESTRUCTURED (reemplazados), REJECTED,
  // DECLINED y los estados pre-activación nunca cobran, así que un
  // schedule PENDING/PARTIAL colgado de ellos NO es mora.
  const overdues = await prisma.paymentSchedule.findMany({
    where: {
      ...overdueWhere(today),
      loan: {
        ...loanWhere,
        estado: { in: ['ACTIVE', 'DEFAULTED'] },
      },
    },
    select: {
      fechaVencimiento: true,
      montoEsperado: true,
      montoPagado: true,
      loan: {
        select: {
          branchId: true,
          cobradorId: true,
          clientId: true,
          tipo: true,
          // Aval: nombre libre (legacy) o compuesto a partir de los
          // subcampos estructurados. Teléfono del aval también se
          // imprime para que la cobradora tenga a quién llamar.
          avalNombre: true,
          avalNombres: true,
          avalApellidoPaterno: true,
          avalApellidoMaterno: true,
          avalTelefono: true,
          client: { select: { nombreCompleto: true, telefono: true } },
          loanGroup: { select: { nombre: true } },
        },
      },
    },
  })

  const [branches, cobradores] = await Promise.all([
    prisma.branch.findMany({ where: { companyId }, select: { id: true, nombre: true } }),
    prisma.user.findMany({ where: { companyId }, select: { id: true, nombre: true } }),
  ])
  const branchMap = new Map(branches.map((b) => [b.id, b.nombre]))
  const cobradorMap = new Map(cobradores.map((c) => [c.id, c.nombre]))

  const buckets = {
    '1-7':  { monto: 0, count: 0 },
    '8-15': { monto: 0, count: 0 },
    '16+':  { monto: 0, count: 0 },
  }
  const branchAcc = new Map<string, { monto: number; count: number }>()
  const cobradorAcc = new Map<string, { monto: number; count: number }>()
  const clientesUnicos = new Set<string>()
  // Agregado por cliente para el detalle línea-por-cliente. Un cliente
  // puede tener varios schedules vencidos: sumamos monto, contamos pagos
  // y guardamos el máximo de días de atraso.
  const clienteAcc = new Map<string, {
    clientId: string
    nombre: string
    telefono: string | null
    cobradorId: string
    branchId: string
    tipo: LoanType
    nombreGrupo: string | null
    avalNombre: string | null
    avalTelefono: string | null
    pagosVencidos: number
    monto: number
    diasMax: number
  }>()
  let total = 0

  for (const s of overdues) {
    const dueDate = startOfDayMx(new Date(s.fechaVencimiento))
    const diasAtraso = Math.floor((today.getTime() - dueDate.getTime()) / 86_400_000)
    const pendiente = Number(s.montoEsperado) - Number(s.montoPagado)
    if (pendiente <= 0) continue
    total += pendiente
    clientesUnicos.add(s.loan.clientId)

    const bucketKey = diasAtraso <= 7 ? '1-7' : diasAtraso <= 15 ? '8-15' : '16+'
    buckets[bucketKey].monto += pendiente
    buckets[bucketKey].count += 1

    const ba = branchAcc.get(s.loan.branchId) ?? { monto: 0, count: 0 }
    ba.monto += pendiente; ba.count += 1
    branchAcc.set(s.loan.branchId, ba)

    const ca = cobradorAcc.get(s.loan.cobradorId) ?? { monto: 0, count: 0 }
    ca.monto += pendiente; ca.count += 1
    cobradorAcc.set(s.loan.cobradorId, ca)

    const cli = clienteAcc.get(s.loan.clientId)
    if (cli) {
      cli.pagosVencidos += 1
      cli.monto += pendiente
      if (diasAtraso > cli.diasMax) cli.diasMax = diasAtraso
    } else {
      // Aval: preferir avalNombre (string libre legacy); si no, armar
      // de los subcampos estructurados. Si ninguno existe, null.
      const avalArmado = [s.loan.avalNombres, s.loan.avalApellidoPaterno, s.loan.avalApellidoMaterno]
        .filter((x): x is string => !!x && x.trim().length > 0)
        .join(' ')
        .trim()
      const avalNombre = s.loan.avalNombre?.trim() || avalArmado || null
      clienteAcc.set(s.loan.clientId, {
        clientId: s.loan.clientId,
        nombre: s.loan.client.nombreCompleto,
        telefono: s.loan.client.telefono ?? null,
        cobradorId: s.loan.cobradorId,
        branchId: s.loan.branchId,
        tipo: s.loan.tipo,
        nombreGrupo: s.loan.loanGroup?.nombre ?? null,
        avalNombre,
        avalTelefono: s.loan.avalTelefono ?? null,
        pagosVencidos: 1,
        monto: pendiente,
        diasMax: diasAtraso,
      })
    }
  }

  return {
    total,
    numSchedules: overdues.length,
    numClientes: clientesUnicos.size,
    buckets: [
      { rango: '1-7',  ...buckets['1-7']  },
      { rango: '8-15', ...buckets['8-15'] },
      { rango: '16+',  ...buckets['16+']  },
    ],
    porSucursal: Array.from(branchAcc.entries())
      .map(([id, acc]) => ({ branchId: id, nombre: branchMap.get(id) ?? '—', ...acc }))
      .sort((a, b) => b.monto - a.monto),
    porCobrador: Array.from(cobradorAcc.entries())
      .map(([id, acc]) => ({ cobradorId: id, nombre: cobradorMap.get(id) ?? '—', ...acc }))
      .sort((a, b) => b.monto - a.monto),
    clientes: Array.from(clienteAcc.values())
      .map((c) => ({
        ...c,
        cobradorNombre: cobradorMap.get(c.cobradorId) ?? '—',
        branchNombre: branchMap.get(c.branchId) ?? '—',
      }))
      .sort((a, b) => b.monto - a.monto),
  }
}

// ─── Transferencias pendientes de verificar ────────────────────────
//
// El Payment TRANSFER queda en statusTransferencia='PENDIENTE' hasta
// que el GZ (o quien tenga permiso) confirma que el dinero llego a la
// cuenta. Mientras tanto el schedule queda PENDING y aparece en mora —
// correctamente, porque la plata no esta confirmada. Esta vista le
// muestra a Direccion que transferencias llevan tiempo colgadas para
// presionar al verificador.

export interface TransferPendienteRow {
  paymentId:    string
  clienteNombre: string
  branchId:     string
  branchNombre: string
  cobradorNombre: string
  monto:        number
  fechaHora:    string   // ISO
  antiguedadHoras: number
  idTransferencia: string | null
}

export interface TransferenciasPendientesSnapshot {
  total:         number
  numPagos:      number
  buckets: {
    hoy:        { count: number; monto: number }  // < 24h
    unoATres:   { count: number; monto: number }  // 24h – 72h
    masDeTres:  { count: number; monto: number }  // > 72h — accion urgente
  }
  porSucursal: Array<{ branchId: string; nombre: string; count: number; monto: number; masViejoHoras: number }>
  masViejas:   TransferPendienteRow[]   // top 20
}

export async function getTransferenciasPendientesSnapshot(
  user: AccessUser,
  companyId: string,
): Promise<TransferenciasPendientesSnapshot> {
  const now = Date.now()
  const loanWhere = buildLoanWhere(user, companyId, {})

  const payments = await prisma.payment.findMany({
    where: {
      metodoPago:          'TRANSFER',
      statusTransferencia: 'PENDIENTE',
      canceledAt:          null,
      loan:                loanWhere,
    },
    select: {
      id:              true,
      monto:           true,
      fechaHora:       true,
      idTransferencia: true,
      cobrador:        { select: { nombre: true } },
      client:          { select: { nombreCompleto: true } },
      loan:            {
        select: {
          branchId: true,
          branch:   { select: { nombre: true } },
        },
      },
    },
    orderBy: { fechaHora: 'asc' },
  })

  const buckets = {
    hoy:       { count: 0, monto: 0 },
    unoATres:  { count: 0, monto: 0 },
    masDeTres: { count: 0, monto: 0 },
  }
  const sucursalAcc = new Map<string, { nombre: string; count: number; monto: number; masViejoHoras: number }>()
  let total    = 0
  const rows: TransferPendienteRow[] = []

  for (const p of payments) {
    const monto = Number(p.monto)
    const horas = Math.floor((now - p.fechaHora.getTime()) / 3_600_000)
    total += monto

    if      (horas < 24) { buckets.hoy.count       += 1; buckets.hoy.monto       += monto }
    else if (horas < 72) { buckets.unoATres.count  += 1; buckets.unoATres.monto  += monto }
    else                 { buckets.masDeTres.count += 1; buckets.masDeTres.monto += monto }

    const bAcc = sucursalAcc.get(p.loan.branchId) ?? { nombre: p.loan.branch.nombre, count: 0, monto: 0, masViejoHoras: 0 }
    bAcc.count         += 1
    bAcc.monto         += monto
    if (horas > bAcc.masViejoHoras) bAcc.masViejoHoras = horas
    sucursalAcc.set(p.loan.branchId, bAcc)

    rows.push({
      paymentId:       p.id,
      clienteNombre:   p.client.nombreCompleto,
      branchId:        p.loan.branchId,
      branchNombre:    p.loan.branch.nombre,
      cobradorNombre:  p.cobrador.nombre,
      monto,
      fechaHora:       p.fechaHora.toISOString(),
      antiguedadHoras: horas,
      idTransferencia: p.idTransferencia,
    })
  }

  return {
    total,
    numPagos:    payments.length,
    buckets,
    porSucursal: Array.from(sucursalAcc.entries())
      .map(([branchId, acc]) => ({ branchId, ...acc }))
      .sort((a, b) => b.masViejoHoras - a.masViejoHoras),
    masViejas:   rows.slice(0, 20),  // ya ordenado por fechaHora asc
  }
}

// ─── Colocación (créditos desembolsados en periodo) ─────────────────

export interface ColocacionSnapshot {
  totalCapital: number
  numCreditos: number
  porTipo: Array<{ tipo: LoanType; capital: number; numCreditos: number }>
  porSucursal: Array<{ branchId: string; nombre: string; capital: number; numCreditos: number }>
  porCobrador: Array<{ cobradorId: string; nombre: string; capital: number; numCreditos: number }>
}

export async function getColocacionSnapshot(
  user: AccessUser,
  companyId: string,
  range: DateRange,
  filtros: ReporteFiltros = {},
): Promise<ColocacionSnapshot> {
  const loanWhere = buildLoanWhere(user, companyId, filtros)
  const where: Prisma.LoanWhereInput = {
    ...loanWhere,
    fechaDesembolso: { gte: range.inicio, lte: range.fin },
    estado: { in: ['ACTIVE', 'LIQUIDATED', 'RESTRUCTURED', 'DEFAULTED'] },
  }
  const [totales, byTipo, byBranch, byCobrador, branches, cobradores] = await Promise.all([
    prisma.loan.aggregate({ where, _sum: { capital: true }, _count: true }),
    prisma.loan.groupBy({ by: ['tipo'],     where, _sum: { capital: true }, _count: true }),
    prisma.loan.groupBy({ by: ['branchId'], where, _sum: { capital: true }, _count: true }),
    prisma.loan.groupBy({ by: ['cobradorId'], where, _sum: { capital: true }, _count: true }),
    prisma.branch.findMany({ where: { companyId }, select: { id: true, nombre: true } }),
    prisma.user.findMany({ where: { companyId }, select: { id: true, nombre: true } }),
  ])
  const branchMap = new Map(branches.map((b) => [b.id, b.nombre]))
  const cobradorMap = new Map(cobradores.map((c) => [c.id, c.nombre]))
  return {
    totalCapital: Number(totales._sum.capital ?? 0),
    numCreditos: totales._count,
    porTipo: byTipo.map((g) => ({ tipo: g.tipo, capital: Number(g._sum.capital ?? 0), numCreditos: g._count })),
    porSucursal: byBranch
      .map((g) => ({ branchId: g.branchId, nombre: branchMap.get(g.branchId) ?? '—', capital: Number(g._sum.capital ?? 0), numCreditos: g._count }))
      .sort((a, b) => b.capital - a.capital),
    porCobrador: byCobrador
      .map((g) => ({ cobradorId: g.cobradorId, nombre: cobradorMap.get(g.cobradorId) ?? '—', capital: Number(g._sum.capital ?? 0), numCreditos: g._count }))
      .sort((a, b) => b.capital - a.capital),
  }
}

// ─── Liquidaciones ─────────────────────────────────────────────────

export interface LiquidacionesSnapshot {
  numLiquidados: number
  capitalLiquidado: number
  porTipo: Array<{ tipo: LoanType; numLiquidados: number; capital: number }>
  ultimos: Array<{
    id: string
    cliente: string
    tipo: LoanType
    capital: number
    fechaDesembolso: Date | null
    liquidadoEn: Date
  }>
}

export async function getLiquidacionesSnapshot(
  user: AccessUser,
  companyId: string,
  range: DateRange,
  filtros: ReporteFiltros = {},
): Promise<LiquidacionesSnapshot> {
  const loanWhere = buildLoanWhere(user, companyId, filtros)
  const where: Prisma.LoanWhereInput = {
    ...loanWhere,
    estado: 'LIQUIDATED',
    updatedAt: { gte: range.inicio, lte: range.fin },
  }
  const [totales, byTipo, ultimos] = await Promise.all([
    prisma.loan.aggregate({ where, _sum: { capital: true }, _count: true }),
    prisma.loan.groupBy({ by: ['tipo'], where, _sum: { capital: true }, _count: true }),
    prisma.loan.findMany({
      where,
      orderBy: { updatedAt: 'desc' },
      take: 50,
      select: {
        id: true,
        tipo: true,
        capital: true,
        fechaDesembolso: true,
        updatedAt: true,
        client: { select: { nombreCompleto: true } },
      },
    }),
  ])
  return {
    numLiquidados: totales._count,
    capitalLiquidado: Number(totales._sum.capital ?? 0),
    porTipo: byTipo.map((g) => ({ tipo: g.tipo, numLiquidados: g._count, capital: Number(g._sum.capital ?? 0) })),
    ultimos: ultimos.map((l) => ({
      id: l.id,
      cliente: l.client.nombreCompleto,
      tipo: l.tipo,
      capital: Number(l.capital),
      fechaDesembolso: l.fechaDesembolso,
      liquidadoEn: l.updatedAt,
    })),
  }
}

// ─── Crecimiento de cartera (semana actual vs anterior) ─────────────

export async function getCrecimientoCartera(
  user: AccessUser,
  companyId: string,
  filtros: ReporteFiltros = {},
): Promise<{
  carteraActual: number
  carteraSemanaAnterior: number
  crecimientoPct: number
}> {
  const loanWhere = buildLoanWhere(user, companyId, filtros)
  const now = new Date()
  const haceUnaSemana = new Date(now)
  haceUnaSemana.setDate(haceUnaSemana.getDate() - 7)

  // Cartera actual: capital de loans ACTIVE ahora
  const actual = await prisma.loan.aggregate({
    where: { ...loanWhere, estado: 'ACTIVE' },
    _sum: { capital: true },
  })
  // Cartera "hace 1 semana" aproximada: loans desembolsados antes de esa
  // fecha y que no fueron liquidados/rechazados antes de esa fecha
  // tampoco. Es una aproximación razonable con los datos que hay.
  const anterior = await prisma.loan.aggregate({
    where: {
      ...loanWhere,
      fechaDesembolso: { lt: haceUnaSemana },
      OR: [
        { estado: 'ACTIVE' },
        { AND: [{ estado: { in: ['LIQUIDATED', 'RESTRUCTURED', 'DEFAULTED'] } }, { updatedAt: { gte: haceUnaSemana } }] },
      ],
    },
    _sum: { capital: true },
  })

  const carteraActual = Number(actual._sum.capital ?? 0)
  const carteraSemanaAnterior = Number(anterior._sum.capital ?? 0)
  const crecimientoPct = carteraSemanaAnterior > 0
    ? ((carteraActual - carteraSemanaAnterior) / carteraSemanaAnterior) * 100
    : 0

  return { carteraActual, carteraSemanaAnterior, crecimientoPct }
}

// ─── Helper: branches y cobradores visibles para los filtros ─────────

export async function getFiltrosOpciones(user: AccessUser, companyId: string) {
  // Sucursales que el usuario puede ver (mismo criterio que el scope)
  const branchWhere: Prisma.BranchWhereInput = { companyId, activa: true }
  if (user.rol === 'COORDINADOR' || user.rol === 'COBRADOR') {
    if (user.branchId) branchWhere.id = user.branchId
    else branchWhere.id = '__NO_BRANCH_ASSIGNED__'
  } else if (user.rol === 'GERENTE_ZONAL' || user.rol === 'GERENTE') {
    const ids = user.zonaBranchIds?.length
      ? user.zonaBranchIds
      : user.branchId
        ? [user.branchId]
        : []
    branchWhere.id = ids.length ? { in: ids } : '__NO_BRANCH_ASSIGNED__'
  }

  // Cobradores visibles: si el usuario es coordinador/cobrador → solo él
  // mismo. Si es gerente → cobradores de su zona. DG/DC ven todos.
  const cobradorWhere: Prisma.UserWhereInput = {
    companyId,
    rol: { in: ['COBRADOR', 'COORDINADOR', 'GERENTE', 'GERENTE_ZONAL'] },
    activo: true,
  }
  if (user.rol === 'COORDINADOR' || user.rol === 'COBRADOR') {
    cobradorWhere.id = user.id
  } else if (user.rol === 'GERENTE_ZONAL' || user.rol === 'GERENTE') {
    const ids = user.zonaBranchIds?.length
      ? user.zonaBranchIds
      : user.branchId
        ? [user.branchId]
        : []
    if (ids.length) cobradorWhere.branchId = { in: ids }
    else cobradorWhere.id = '__NO_BRANCH_ASSIGNED__'
  }

  const [branches, cobradores] = await Promise.all([
    prisma.branch.findMany({
      where: branchWhere,
      select: { id: true, nombre: true },
      orderBy: { nombre: 'asc' },
    }),
    prisma.user.findMany({
      where: cobradorWhere,
      select: { id: true, nombre: true, branchId: true, rol: true },
      orderBy: { nombre: 'asc' },
    }),
  ])
  return { branches, cobradores }
}

// ─── Cartera DETALLE por cliente (Reporte de Cartera DG/DC/SA) ─────────

/**
 * Fila del reporte detallado de cartera: una línea por crédito ACTIVO,
 * con información de cliente, aval, próximo pago, saldo adeudado,
 * producto y grupo (si aplica).
 *
 * Diseñado para imprimirse agrupado por (sucursal → cobrador → clientes),
 * para que cada coordinador tenga su "archivo de cartera" imprimible
 * con todo el detalle de contacto y estatus del crédito.
 */
export interface CarteraDetalleRow {
  loanId:         string
  branchId:       string
  branchNombre:   string
  cobradorId:     string
  cobradorNombre: string
  // Cliente
  clienteNombre:   string
  clienteTelefono: string | null
  clienteDomicilio: string | null
  // Aval
  avalNombre:    string | null
  avalTelefono:  string | null
  avalDireccion: string | null
  // Crédito
  tipo:          LoanType
  grupoNombre:   string | null       // solo SOLIDARIO
  capitalOtorgado: number            // loan.capital
  montoReal:       number            // lo que físicamente recibió el cliente
  pagoPorPeriodo:  number            // semanal / quincenal / diario según tipo
  // Avance
  numeroProximoPago:   number | null  // # de la próxima cuota PENDING/OVERDUE/PARTIAL
  montoProximoPago:    number | null  // montoEsperado de esa cuota (o restante si PARTIAL)
  totalAdeudado:       number         // Σ(montoEsperado - montoPagado) de cuotas no cerradas
  // Útiles para ordenar en el print
  plazo:           number
  numeroPagosHechos: number
}

export interface CarteraDetalleSnapshot {
  rows: CarteraDetalleRow[]
}

export async function getCarteraDetalle(
  user: AccessUser,
  companyId: string,
  filtros: ReporteFiltros = {},
): Promise<CarteraDetalleSnapshot> {
  // Cache 30s por scope + filtros. El detalle de cartera carga N loans
  // con sus 20+ campos de aval/domicilio/schedule — es la query más
  // costosa de los reportes. 30s mantiene razonablemente fresco sin
  // hacer trabajar al servidor en cada click.
  return unstable_cache(
    () => getCarteraDetalleNoCache(user, companyId, filtros),
    reporteCacheKey('cartera-detalle', user, companyId, filtros),
    { revalidate: 30 },
  )()
}

async function getCarteraDetalleNoCache(
  user: AccessUser,
  companyId: string,
  filtros: ReporteFiltros = {},
): Promise<CarteraDetalleSnapshot> {
  const where: Prisma.LoanWhereInput = {
    ...buildLoanWhere(user, companyId, filtros),
    estado: 'ACTIVE',
  }

  const loans = await prisma.loan.findMany({
    where,
    select: {
      id: true,
      tipo: true,
      capital: true,
      montoReal: true,
      pagoSemanal: true,
      pagoDiario: true,
      pagoQuincenal: true,
      plazo: true,
      // Aval (vive en Loan, no en Client)
      avalNombre: true,
      avalNombres: true,
      avalApellidoPaterno: true,
      avalApellidoMaterno: true,
      avalTelefono: true,
      avalDireccion: true,
      avalDomicilioCalle: true,
      avalDomicilioNumExt: true,
      avalDomicilioNumInt: true,
      avalDomicilioColonia: true,
      avalDomicilioMunicipio: true,
      avalDomicilioEstado: true,
      avalDomicilioCP: true,
      branch:   { select: { id: true, nombre: true } },
      cobrador: { select: { id: true, nombre: true } },
      client:   {
        select: {
          nombreCompleto: true,
          telefono: true,
          domicilio: true,
          domicilioCalle: true,
          domicilioNumExt: true,
          domicilioNumInt: true,
          domicilioColonia: true,
          domicilioMunicipio: true,
          domicilioEstado: true,
          domicilioCP: true,
        },
      },
      loanGroup: { select: { nombre: true } },
      schedule: {
        select: {
          numeroPago: true,
          estado: true,
          montoEsperado: true,
          montoPagado: true,
          fechaVencimiento: true,
        },
        orderBy: { numeroPago: 'asc' },
      },
    },
  })

  // Armar el domicilio (libre si existe; si no, compuesto de subcampos)
  function armarDomicilio(
    libre: string | null,
    calle: string | null,
    numExt: string | null,
    numInt: string | null,
    colonia: string | null,
    municipio: string | null,
    estado: string | null,
    cp: string | null,
  ): string | null {
    const trimmed = libre?.trim()
    if (trimmed) return trimmed
    const partes = [
      calle,
      numExt ? `#${numExt}` : null,
      numInt ? `Int. ${numInt}` : null,
      colonia,
      municipio,
      estado,
      cp ? `CP ${cp}` : null,
    ].filter((x): x is string => !!x && x.trim().length > 0)
    return partes.length ? partes.join(', ') : null
  }

  // Aval nombre: libre si existe; si no, los subcampos
  function armarAval(
    libre: string | null,
    nombres: string | null,
    apP: string | null,
    apM: string | null,
  ): string | null {
    const t = libre?.trim()
    if (t) return t
    const compuesto = [nombres, apP, apM]
      .filter((x): x is string => !!x && x.trim().length > 0)
      .join(' ').trim()
    return compuesto || null
  }

  const rows: CarteraDetalleRow[] = loans.map((l) => {
    // Próximo pago = primera cuota no cerrada (PENDING/OVERDUE/PARTIAL)
    const cerrados: Array<string> = ['PAID', 'ADVANCE', 'FINANCIADO']
    const prox = l.schedule.find((s) => !cerrados.includes(s.estado as string))
    const pagosHechos = l.schedule.filter((s) => s.estado === 'PAID' || s.estado === 'ADVANCE').length

    const totalAdeudado = l.schedule
      .filter((s) => !cerrados.includes(s.estado as string))
      .reduce((sum, s) => sum + Math.max(0, Number(s.montoEsperado) - Number(s.montoPagado)), 0)

    const pagoPorPeriodo =
      l.tipo === 'AGIL'                  ? Number(l.pagoDiario ?? 0)
      : l.tipo === 'FIDUCIARIO' && l.pagoQuincenal ? Number(l.pagoQuincenal)
      : Number(l.pagoSemanal ?? 0)

    return {
      loanId:         l.id,
      branchId:       l.branch.id,
      branchNombre:   l.branch.nombre,
      cobradorId:     l.cobrador.id,
      cobradorNombre: l.cobrador.nombre,
      clienteNombre:   l.client.nombreCompleto,
      clienteTelefono: l.client.telefono ?? null,
      clienteDomicilio: armarDomicilio(
        l.client.domicilio,
        l.client.domicilioCalle,
        l.client.domicilioNumExt,
        l.client.domicilioNumInt,
        l.client.domicilioColonia,
        l.client.domicilioMunicipio,
        l.client.domicilioEstado,
        l.client.domicilioCP,
      ),
      avalNombre:    armarAval(l.avalNombre, l.avalNombres, l.avalApellidoPaterno, l.avalApellidoMaterno),
      avalTelefono:  l.avalTelefono ?? null,
      avalDireccion: armarDomicilio(
        l.avalDireccion,
        l.avalDomicilioCalle,
        l.avalDomicilioNumExt,
        l.avalDomicilioNumInt,
        l.avalDomicilioColonia,
        l.avalDomicilioMunicipio,
        l.avalDomicilioEstado,
        l.avalDomicilioCP,
      ),
      tipo:          l.tipo,
      grupoNombre:   l.tipo === 'SOLIDARIO' ? (l.loanGroup?.nombre ?? null) : null,
      capitalOtorgado: Number(l.capital),
      montoReal:       Number(l.montoReal),
      pagoPorPeriodo,
      numeroProximoPago: prox?.numeroPago ?? null,
      montoProximoPago:  prox
        ? Math.max(0, Number(prox.montoEsperado) - Number(prox.montoPagado))
        : null,
      totalAdeudado,
      plazo:            l.plazo,
      numeroPagosHechos: pagosHechos,
    }
  })

  // Orden: sucursal → cobrador → cliente
  rows.sort((a, b) =>
    a.branchNombre.localeCompare(b.branchNombre, 'es') ||
    a.cobradorNombre.localeCompare(b.cobradorNombre, 'es') ||
    a.clienteNombre.localeCompare(b.clienteNombre, 'es'))

  return { rows }
}
