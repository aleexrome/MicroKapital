export const dynamic = 'force-dynamic'

import { getSession } from '@/lib/session'
import { prisma } from '@/lib/prisma'
import { redirect } from 'next/navigation'
import { Card, CardContent, CardHeader, CardTitle } from '@/components/ui/card'
import { MetricCard } from '@/components/dashboard/MetricCard'
import { BancaSucursalFilter } from '@/components/dashboard/BancaSucursalFilter'
import { BancaAddExtraFundButton } from '@/components/dashboard/BancaAddExtraFundButton'
import { BancaAddMoraButton } from '@/components/dashboard/BancaAddMoraButton'
import { BancaDeleteExtraFundButton } from '@/components/dashboard/BancaDeleteExtraFundButton'
import { BancaAddWithdrawalButton } from '@/components/dashboard/BancaAddWithdrawalButton'
import { BancaDeleteWithdrawalButton } from '@/components/dashboard/BancaDeleteWithdrawalButton'
import { formatMoney, formatDate } from '@/lib/utils'
import { toMxYMD, parseMxYMD } from '@/lib/timezone'
import {
  semanasRecientesSatFri,
  getFriday,
  saturdayToId,
  formatWeekLabelSatFri,
} from '@/lib/week-utils'
import { scopedLoanWhere, loanNotDeletedWhere } from '@/lib/access'
import {
  virtualBranchesFor,
  isSplitBranch,
  expandBranchesForBanca,
  resolveVirtualBranchId,
  resolveVirtualBranchIdFromTag,
  virtualToRealBranchId,
} from '@/lib/banca/virtual-branches'
import { calcTarifaApertura } from '@/lib/financial-formulas'
import { Landmark, Banknote, TrendingDown, Wallet, PlusCircle, MinusCircle, ArrowRightLeft, AlertTriangle } from 'lucide-react'

// Semanas laborales (sábado→viernes) hacia atrás que se muestran (incluye la actual).
const WEEKS_BACK = 8

// Día calendario CDMX de un timestamp, formateado dd/MM/yyyy.
function diaMx(d: Date): string {
  return formatDate(parseMxYMD(toMxYMD(d)))
}

interface CorteRow {
  key: string
  fecha: Date
  cobrador: string
  efectivo: number
  tarjeta: number
  transferencia: number
  total: number
  // Detalle pago por pago de este corte (cobrador, día): para
  // auditar quién y cuánto compone la cifra agregada. Se expande en
  // el UI bajo la fila del corte.
  pagos: Array<{
    id:        string
    cliente:   string
    monto:     number
    metodo:    string
    fechaHora: Date
  }>
}

interface DesembolsoRow {
  id: string
  fecha: Date
  cobrador: string
  cliente: string
  capital: number
  // "cargoApertura" cubre comisión (INDIVIDUAL / FIDUCIARIO) o seguro
  // (SOLIDARIO / ÁGIL). Calculado con calcTarifaApertura para que ambos
  // aparezcan siempre — antes solo mostrábamos loan.comision, que
  // queda en 0 para solidario y ágil (su fee vive en loan.seguro).
  cargoApertura: number
  cargoConcepto: 'COMISION' | 'SEGURO'
  // Pagos financiados retenidos al desembolsar (SOLIDARIO/ÁGIL típicos):
  // capital = cargoApertura + financiado + montoReal.
  // Para INDIVIDUAL/FIDUCIARIO suele ser 0.
  financiado: number
  montoReal: number
}

interface AdicionalRow {
  id: string
  fecha: Date
  monto: number
  concepto: string | null
  creadoPor: string
}

interface RetiroRow {
  id: string
  fecha: Date
  monto: number
  concepto: string | null
  creadoPor: string
}

interface MoraRow {
  id: string
  fecha: Date
  cobrador: string
  cliente: string
  tipo: string                // 'MULTA' | 'MORA'
  monto: number
  metodoPago: string | null   // CASH | CARD | TRANSFER (del paymentCobro)
  statusTransferencia: string | null  // PENDIENTE | VERIFICADO | null
  idTransferencia: string | null
}

interface MoraPendienteRow {
  id: string
  fechaGenerada: Date  // createdAt — cuándo se gatilló la multa/mora
  cobrador: string     // coord responsable
  cliente: string
  tipo: string         // 'MULTA' | 'MORA'
  monto: number
}

interface BranchAgg {
  branchId: string
  branchName: string
  cortes: Map<string, CorteRow>
  desembolsos: DesembolsoRow[]
  adicionales: AdicionalRow[]
  retiros: RetiroRow[]
  moras: MoraRow[]
  morasPendientes: MoraPendienteRow[]
  totalCortes: number          // efectivo + tarjeta (dinero físico que entra a sucursal)
  totalTransferencia: number   // transferencias — ya están en banca, NO entran al neto físico
  totalDesembolsos: number
  totalAdicional: number
  totalRetiro: number
  totalMoras: number              // total cobrado por multas/moras (ya incluido en totalCortes / totalTransferencia)
  totalMorasGeneradas: number     // multas/moras generadas en la semana (todas, cobradas o no)
  totalMorasPendientes: number    // generadas - cobradas (lo que la sucursal todavía debería recuperar)
}

interface WeekAgg {
  key: string
  saturday: Date
  branches: Map<string, BranchAgg>
}

export default async function BancaPage({
  searchParams,
}: {
  searchParams: { sucursal?: string }
}) {
  const session = await getSession()
  if (!session?.user) redirect('/login')

  const { rol, companyId, id: userId } = session.user
  if (!companyId) redirect('/dashboard')

  // Acceso: DG/DC ven todo y pueden agregar/eliminar. Otros usuarios
  // pueden ver /banca en modo solo lectura si tienen bancaViewerBranchId
  // asignado — se les filtra a esa sucursal y se ocultan botones de
  // acción / borrado.
  const esDireccion = rol === 'DIRECTOR_GENERAL' || rol === 'DIRECTOR_COMERCIAL'
  const viewer = esDireccion
    ? null
    : await prisma.user.findUnique({
        where: { id: userId },
        select: { bancaViewerBranchId: true },
      })
  const viewerBranchId = viewer?.bancaViewerBranchId ?? null
  if (!esDireccion && !viewerBranchId) redirect('/dashboard')
  const soloLectura = !esDireccion

  const accessUser = {
    id: session.user.id,
    rol,
    branchId: session.user.branchId,
    zonaBranchIds: session.user.zonaBranchIds,
  }

  // Viewers están forzados a su branch; se ignora ?sucursal= porque no
  // debe poder cambiar el filtro. DG/DC sí respeta el query param.
  const sucursalFilter = soloLectura
    ? viewerBranchId
    : (searchParams.sucursal && searchParams.sucursal !== 'ALL' ? searchParams.sucursal : null)

  // Si el filtro es una sub-sucursal virtual (ej. "vb:<toluca>:TOL_I"),
  // convertimos a la branch real para la query a DB. El filtrado por
  // virtual se aplica después en memoria durante la agregación.
  const sucursalFilterReal = sucursalFilter ? virtualToRealBranchId(sucursalFilter) : null

  // Rango: desde el sábado más antiguo mostrado hasta el viernes de la semana actual.
  const semanas = semanasRecientesSatFri(WEEKS_BACK)
  const periodoStart = semanas[semanas.length - 1]
  const periodoEnd = getFriday(semanas[0])

  const branchWhere = sucursalFilterReal ? { branchId: sucursalFilterReal } : {}

  const [branches, pagos, desembolsos, adicionales, retiros, moraCobros, cuentasBancoRaw] = await Promise.all([
    // Sucursales de la empresa (para el filtro)
    prisma.branch.findMany({
      where: { companyId },
      select: { id: true, nombre: true },
      orderBy: { nombre: 'asc' },
    }),

    // Cobros del periodo (mismo criterio que "Corte del Día")
    prisma.payment.findMany({
      where: {
        canceledAt: null,
        fechaHora: { gte: periodoStart, lte: periodoEnd },
        loan: {
          companyId,
          AND: [scopedLoanWhere(accessUser), loanNotDeletedWhere],
          ...branchWhere,
        },
      },
      select: {
        id: true,
        monto: true,
        metodoPago: true,
        fechaHora: true,
        cobrador: {
          select: {
            id: true, nombre: true,
            // branch actual del cobrador: la sucursal donde físicamente
            // está entregando el dinero. Es la que importa para /banca
            // (reporte de dinero físico), NO la del loan — el loan puede
            // haberse reasignado a otra sucursal después, pero el efectivo
            // real entró en la caja del cobrador.
            branch: { select: { id: true, nombre: true } },
          },
        },
        client:   { select: { id: true, nombreCompleto: true, heredadoDeId: true } },
        loan: { select: {
          cobradorId: true,
          branch: { select: { id: true, nombre: true } },
        } },
      },
    }),

    // Desembolsos netos: préstamos desembolsados en el periodo.
    prisma.loan.findMany({
      where: {
        companyId,
        AND: [scopedLoanWhere(accessUser), loanNotDeletedWhere],
        ...branchWhere,
        fechaDesembolso: { gte: periodoStart, lte: periodoEnd },
        estado: { in: ['ACTIVE', 'LIQUIDATED', 'RESTRUCTURED', 'DEFAULTED'] },
      },
      select: {
        id: true,
        tipo: true,
        fechaDesembolso: true,
        capital: true,
        comision: true,
        montoReal: true,
        cobradorId: true,
        cobrador: { select: { id: true, nombre: true } },
        client: { select: { nombreCompleto: true, heredadoDeId: true } },
        branch: { select: { id: true, nombre: true } },
      },
    }),

    // Aportes adicionales que Dirección envió a las sucursales.
    prisma.branchExtraFund.findMany({
      where: {
        companyId,
        fecha: { gte: periodoStart, lte: periodoEnd },
        ...branchWhere,
      },
      select: {
        id: true,
        fecha: true,
        monto: true,
        concepto: true,
        subBranchTag: true,
        branch: { select: { id: true, nombre: true } },
        createdBy: { select: { nombre: true } },
      },
      orderBy: { fecha: 'asc' },
    }),

    // Retiros de recurso que Dirección hizo desde las sucursales.
    prisma.branchWithdrawal.findMany({
      where: {
        companyId,
        fecha: { gte: periodoStart, lte: periodoEnd },
        ...branchWhere,
      },
      select: {
        id: true,
        fecha: true,
        monto: true,
        concepto: true,
        subBranchTag: true,
        branch: { select: { id: true, nombre: true } },
        createdBy: { select: { nombre: true } },
      },
      orderBy: { fecha: 'asc' },
    }),

    // Multas/moras — todas las creadas o cobradas en el periodo.
    // - Las cobradas (cobrada=true, cobradaAt en rango) ya aportaron
    //   dinero vía el paymentCobro (Payment ligado) y por tanto están
    //   sumadas en los totales de "Cortes físicos" / "Transferencia".
    //   Se desglosan aparte para auditar cómo se cobraron.
    // - Las pendientes (cobrada=false, createdAt en rango) son dinero
    //   que la sucursal TODAVÍA debería recuperar — el coord no ha
    //   presionado "Cobrar multa / Cobrar mora" en el calendario.
    //   OR { cobradaAt in range } OR { createdAt in range AND cobrada=false }
    //   captura las dos sin duplicar.
    prisma.moraCobro.findMany({
      where: {
        companyId,
        OR: [
          { cobrada: true,  cobradaAt: { gte: periodoStart, lte: periodoEnd } },
          { cobrada: false, createdAt: { gte: periodoStart, lte: periodoEnd } },
        ],
        ...branchWhere,
        loan: {
          AND: [scopedLoanWhere(accessUser), loanNotDeletedWhere],
        },
      },
      select: {
        id:        true,
        tipo:      true,
        monto:     true,
        cobrada:   true,
        cobradaAt: true,
        createdAt: true,
        branch:    { select: { id: true, nombre: true } },
        cobrador:  { select: { nombre: true } },
        client:    { select: { nombreCompleto: true, heredadoDeId: true } },
        loan:      { select: { cobradorId: true } },
        paymentCobro: {
          select: {
            metodoPago:          true,
            statusTransferencia: true,
            idTransferencia:     true,
          },
        },
      },
      orderBy: { createdAt: 'asc' },
    }),
    // Cuentas bancarias — ahora entra en el Promise.all para no sumar
    // otro round-trip en serie. Solo DG/DC/SA las necesitan (para el
    // modal "Agregar mora" en el caso de TRANSFER).
    esDireccion
      ? prisma.companyBankAccount.findMany({
          where:  { companyId, activa: true },
          select: { id: true, titular: true, banco: true },
          orderBy: { createdAt: 'asc' },
        })
      : Promise.resolve([]),
  ])

  const cuentasBanco = cuentasBancoRaw.map((c) => ({ id: c.id, nombre: c.titular, banco: c.banco }))

  // ── Rangos de cada semana (sáb→vie) para asignar cada registro ──
  const weekRanges = semanas.map((sat) => ({
    sat,
    friday: getFriday(sat),
    key: saturdayToId(sat),
  }))
  // IMPORTANTE: comparamos el DÍA CALENDARIO CDMX de `t` contra los
  // límites de la semana, no el timestamp UTC crudo. Si no, un pago
  // hecho un viernes 10 PM CDMX (= sábado 04:00 UTC) terminaba en la
  // semana siguiente, aunque visualmente se mostrara con fecha viernes
  // (porque `diaMx` sí usa CDMX). Mediodía UTC del YMD CDMX siempre cae
  // dentro de las 24 h de ese día tanto en UTC como en CDMX.
  function findWeek(t: Date) {
    const ymd = toMxYMD(t)
    const dayAsUtc = new Date(`${ymd}T12:00:00.000Z`)
    return weekRanges.find((w) => dayAsUtc >= w.sat && dayAsUtc <= w.friday) ?? null
  }

  // Para BranchExtraFund / BranchWithdrawal: el campo `fecha` es
  // `@db.Date` (día sin hora). Postgres lo devuelve como medianoche UTC
  // (`2026-11-14T00:00:00Z`), y toMxYMD lo convierte al día CDMX anterior
  // (`2026-11-13`) por el shift de 6h — tirando el adicional a la semana
  // anterior aunque DG lo haya creado "para esta semana". Como el campo
  // guarda un día conceptual (no un instante), usamos el YMD UTC crudo
  // sin pasar por CDMX, y así cae en la semana correcta.
  function findWeekByDbDate(t: Date) {
    const ymd = t.toISOString().slice(0, 10)
    const dayAsUtc = new Date(`${ymd}T12:00:00.000Z`)
    return weekRanges.find((w) => dayAsUtc >= w.sat && dayAsUtc <= w.friday) ?? null
  }

  // Nombre que se muestra para cada sub-sucursal virtual. Si es una
  // branch no partida, el nombre es el real.
  const branchNameMap = new Map<string, string>()
  for (const b of branches) {
    const subs = virtualBranchesFor(b.id)
    if (subs.length > 0) {
      for (const s of subs) branchNameMap.set(s.id, s.nombre)
    }
    branchNameMap.set(b.id, b.nombre)
  }
  function nombreDeVirtual(_branches: unknown, realId: string, realNombre: string, virtualId: string): string {
    return branchNameMap.get(virtualId) ?? (virtualId === realId ? realNombre : virtualId)
  }

  const weeks = new Map<string, WeekAgg>()
  function getBranchAgg(weekKey: string, saturday: Date, branchId: string, branchName: string): BranchAgg {
    let week = weeks.get(weekKey)
    if (!week) {
      week = { key: weekKey, saturday, branches: new Map() }
      weeks.set(weekKey, week)
    }
    let branch = week.branches.get(branchId)
    if (!branch) {
      branch = {
        branchId,
        branchName,
        cortes: new Map(),
        desembolsos: [],
        adicionales: [],
        retiros: [],
        moras: [],
        morasPendientes: [],
        totalCortes: 0,
        totalTransferencia: 0,
        totalDesembolsos: 0,
        totalAdicional: 0,
        totalRetiro: 0,
        totalMoras: 0,
        totalMorasGeneradas: 0,
        totalMorasPendientes: 0,
      }
      week.branches.set(branchId, branch)
    }
    return branch
  }

  // Cortes: agrupados por (cobrador, día). Se contabiliza efectivo,
  // tarjeta Y transferencia por separado. Pero el "Neto para banca"
  // (= dinero físico disponible en la sucursal) suma SOLO efectivo
  // + tarjeta. Las transferencias se muestran como columna informativa
  // porque ese dinero ya está en banca directamente y no forma parte
  // de lo que la sucursal tiene físicamente que depositar.
  for (const p of pagos) {
    const cuenta =
      p.metodoPago === 'CASH' ||
      p.metodoPago === 'CARD' ||
      p.metodoPago === 'TRANSFER'
    if (!cuenta) continue

    const fecha = new Date(p.fechaHora)
    const w = findWeek(fecha)
    if (!w) continue

    // /banca es reporte de dinero FÍSICO. Lo que importa es DÓNDE entró
    // el efectivo = la sucursal del cobrador que lo recibió. Antes
    // usábamos `p.loan.branch` pero eso da falsos cuando el loan se
    // reasigna a otra sucursal DESPUÉS del pago (ej. cliente que se
    // mueve de Tenancingo I a II, pero el pago anterior quedó colgado
    // de Julio que sigue en Tenancingo I). El dinero físico lo entregó
    // Julio en Tenancingo I; que aparezca ahí.
    //
    // Fallback: si por alguna razón el cobrador no tiene branch (edge
    // case de usuarios heredados), usamos el branch del loan.
    const branch = p.cobrador.branch ?? p.loan.branch
    // División virtual: si la sucursal real está partida, el cobrador del
    // LOAN (dueño del préstamo) + heredadoDeId del cliente definen la
    // sub-sucursal. Si no está partida, se usa el id real.
    const vbId     = resolveVirtualBranchId(branch.id, p.loan.cobradorId, p.client.heredadoDeId)
    const vbNombre = nombreDeVirtual(branches, branch.id, branch.nombre, vbId)
    const b = getBranchAgg(w.key, w.sat, vbId, vbNombre)

    const dayKey = toMxYMD(fecha)
    const ck = `${p.cobrador.id}|${dayKey}`
    let corte = b.cortes.get(ck)
    if (!corte) {
      corte = {
        key: ck,
        fecha: parseMxYMD(dayKey),
        cobrador: p.cobrador.nombre,
        efectivo: 0,
        tarjeta: 0,
        transferencia: 0,
        total: 0,
        pagos: [],
      }
      b.cortes.set(ck, corte)
    }
    const m = Number(p.monto)
    // `corte.total` = efectivo + transferencia (lo que el cobrador
    // realmente cobró en la calle que acaba en banca). Tarjeta se
    // muestra aparte pero no suma a `total` — queda como columna
    // informativa. El `b.totalCortes` (físico que entrega la sucursal)
    // sigue sumando efectivo + tarjeta como antes.
    if (p.metodoPago === 'CASH') {
      corte.efectivo += m
      corte.total += m
      b.totalCortes += m
    } else if (p.metodoPago === 'CARD') {
      corte.tarjeta += m
      b.totalCortes += m
    } else {
      corte.transferencia += m
      corte.total += m
      b.totalTransferencia += m
    }
    corte.pagos.push({
      id:        p.id,
      cliente:   p.client.nombreCompleto,
      monto:     m,
      metodo:    p.metodoPago,
      fechaHora: new Date(p.fechaHora),
    })
  }

  // Desembolsos netos — el fee "cargoApertura" se calcula con la fórmula
  // del producto (comisión para INDIVIDUAL/FIDUCIARIO, seguro para
  // SOLIDARIO/ÁGIL). Antes solo mostrábamos loan.comision y los seguros
  // de solidario/ágil quedaban en $0 en la vista.
  for (const d of desembolsos) {
    if (!d.fechaDesembolso) continue
    const fecha = new Date(d.fechaDesembolso)
    const w = findWeek(fecha)
    if (!w) continue

    const vbIdD     = resolveVirtualBranchId(d.branch.id, d.cobradorId, d.client.heredadoDeId)
    const vbNombreD = nombreDeVirtual(branches, d.branch.id, d.branch.nombre, vbIdD)
    const b = getBranchAgg(w.key, w.sat, vbIdD, vbNombreD)
    const capitalNum = Number(d.capital)
    const montoReal = Number(d.montoReal)
    const tarifa = calcTarifaApertura(
      d.tipo as 'SOLIDARIO' | 'INDIVIDUAL' | 'AGIL' | 'FIDUCIARIO',
      capitalNum,
      Number(d.comision),
    )
    // Pagos financiados retenidos al desembolsar — es lo que explica
    // la diferencia cuando capital - cargoApertura ≠ montoReal (típico
    // en SOLIDARIO/ÁGIL). Piso en 0 por redondeos.
    const financiado = Math.max(0, capitalNum - tarifa.monto - montoReal)
    b.desembolsos.push({
      id: d.id,
      fecha,
      cobrador: d.cobrador.nombre,
      cliente: d.client.nombreCompleto,
      capital: capitalNum,
      cargoApertura: tarifa.monto,
      cargoConcepto: tarifa.concepto,
      financiado,
      montoReal,
    })
    b.totalDesembolsos += montoReal
  }

  // Aportes adicionales de Dirección — se suman al saldo bancable.
  for (const a of adicionales) {
    const fecha = new Date(a.fecha)
    // `fecha` es @db.Date: usar findWeekByDbDate para no restarle 6h de
    // CDMX y mandar el adicional a la semana anterior.
    const w = findWeekByDbDate(fecha)
    if (!w) continue

    // Adicional: usa el subBranchTag guardado (lo eligió el DG al crear).
    // Si es null (histórico pre-división) cae al default de esa sucursal.
    const vbIdA     = resolveVirtualBranchIdFromTag(a.branch.id, a.subBranchTag)
    const vbNombreA = nombreDeVirtual(branches, a.branch.id, a.branch.nombre, vbIdA)
    const b = getBranchAgg(w.key, w.sat, vbIdA, vbNombreA)
    const monto = Number(a.monto)
    b.adicionales.push({
      id: a.id,
      fecha,
      monto,
      concepto: a.concepto,
      creadoPor: a.createdBy?.nombre ?? '—',
    })
    b.totalAdicional += monto
  }

  // Retiros de Dirección — se restan del saldo bancable.
  for (const r of retiros) {
    const fecha = new Date(r.fecha)
    // `fecha` es @db.Date: mismo fix que para adicionales.
    const w = findWeekByDbDate(fecha)
    if (!w) continue

    // Retiro: igual que adicional — usa subBranchTag o cae al default.
    const vbIdR     = resolveVirtualBranchIdFromTag(r.branch.id, r.subBranchTag)
    const vbNombreR = nombreDeVirtual(branches, r.branch.id, r.branch.nombre, vbIdR)
    const b = getBranchAgg(w.key, w.sat, vbIdR, vbNombreR)
    const monto = Number(r.monto)
    b.retiros.push({
      id: r.id,
      fecha,
      monto,
      concepto: r.concepto,
      creadoPor: r.createdBy?.nombre ?? '—',
    })
    b.totalRetiro += monto
  }

  // Multas y moras — se parten en dos listas:
  //
  //   Cobradas (ya aportaron dinero al corte físico):
  //     Se asignan a la semana por cobradaAt. Informativo — el dinero
  //     YA está sumado en Cortes/Transferencia, no se re-suma al neto.
  //
  //   Pendientes (siguen abiertas, dinero por cobrar):
  //     Se asignan a la semana por createdAt (cuándo se gatilló la
  //     multa/mora). Representan dinero que la sucursal todavía debería
  //     recuperar — los coord no han presionado "Cobrar multa/mora".
  for (const m of moraCobros) {
    const monto = Number(m.monto)
    if (m.cobrada && m.cobradaAt) {
      const fecha = new Date(m.cobradaAt)
      const w = findWeek(fecha)
      if (!w) continue
      const vbIdM     = resolveVirtualBranchId(m.branch.id, m.loan?.cobradorId, m.client.heredadoDeId)
      const vbNombreM = nombreDeVirtual(branches, m.branch.id, m.branch.nombre, vbIdM)
      const b = getBranchAgg(w.key, w.sat, vbIdM, vbNombreM)
      b.moras.push({
        id:                  m.id,
        fecha,
        cobrador:            m.cobrador?.nombre ?? '—',
        cliente:             m.client.nombreCompleto,
        tipo:                m.tipo,
        monto,
        metodoPago:          m.paymentCobro?.metodoPago ?? null,
        statusTransferencia: m.paymentCobro?.statusTransferencia ?? null,
        idTransferencia:     m.paymentCobro?.idTransferencia ?? null,
      })
      b.totalMoras += monto
      b.totalMorasGeneradas += monto
    } else if (!m.cobrada) {
      const fecha = new Date(m.createdAt)
      const w = findWeek(fecha)
      if (!w) continue
      const vbIdMP     = resolveVirtualBranchId(m.branch.id, m.loan?.cobradorId, m.client.heredadoDeId)
      const vbNombreMP = nombreDeVirtual(branches, m.branch.id, m.branch.nombre, vbIdMP)
      const b = getBranchAgg(w.key, w.sat, vbIdMP, vbNombreMP)
      b.morasPendientes.push({
        id:            m.id,
        fechaGenerada: fecha,
        cobrador:      m.cobrador?.nombre ?? '—',
        cliente:       m.client.nombreCompleto,
        tipo:          m.tipo,
        monto,
      })
      b.totalMorasPendientes += monto
      b.totalMorasGeneradas += monto
    }
  }

  const weeksSorted = Array.from(weeks.values()).sort(
    (a, b) => b.saturday.getTime() - a.saturday.getTime()
  )

  // Totales del periodo mostrado.
  let grandCortes = 0
  let grandTransferencia = 0
  let grandDesembolsos = 0
  let grandAdicional = 0
  let grandRetiro = 0
  let grandMoras = 0
  let grandMorasGeneradas = 0
  let grandMorasPendientes = 0
  for (const w of weeksSorted) {
    for (const b of Array.from(w.branches.values())) {
      grandCortes += b.totalCortes
      grandTransferencia += b.totalTransferencia
      grandDesembolsos += b.totalDesembolsos
      grandAdicional += b.totalAdicional
      grandRetiro += b.totalRetiro
      grandMoras += b.totalMoras
      grandMorasGeneradas += b.totalMorasGeneradas
      grandMorasPendientes += b.totalMorasPendientes
    }
  }
  // Neto para banca = SOLO dinero físico (cortes = efectivo + tarjeta)
  // + aportes - desembolsos - retiros. Las transferencias NO entran
  // porque caen directamente en las cuentas de la empresa — no son
  // dinero que la sucursal le entregue aparte.
  const grandNeto = grandCortes + grandAdicional - grandDesembolsos - grandRetiro

  const sucursalNombre = sucursalFilter
    ? branches.find((b) => b.id === sucursalFilter)?.nombre ?? null
    : null

  return (
    <div className="p-6 space-y-6">
      <div className="flex flex-col gap-4 sm:flex-row sm:items-start sm:justify-between">
        <div>
          <h1 className="flex items-center gap-2 text-2xl font-bold text-foreground">
            <Landmark className="h-6 w-6 text-primary-700" />
            Banca
          </h1>
          <p className="text-muted-foreground text-sm">
            Corte semanal (sábado a viernes): cortes del día menos desembolsos netos, por sucursal
            {sucursalNombre ? ` · ${sucursalNombre}` : ' · Empresa completa'}
          </p>
        </div>
        <div className="flex flex-wrap items-center gap-2">
          {!soloLectura && (
            <>
              {/* Lista expandida: cada sucursal dividida (Toluca) se
                  reemplaza por sus sub-sucursales (Toluca I / Toluca II).
                  Los endpoints resuelven el virtualId → branch real + tag. */}
              <BancaSucursalFilter
                branches={expandBranchesForBanca(branches)}
                selected={sucursalFilter ?? 'ALL'}
              />
              <BancaAddExtraFundButton
                branches={expandBranchesForBanca(branches)}
                defaultBranchId={sucursalFilter ?? undefined}
              />
              <BancaAddWithdrawalButton
                branches={expandBranchesForBanca(branches)}
                defaultBranchId={sucursalFilter ?? undefined}
              />
              <BancaAddMoraButton cuentasBanco={cuentasBanco} />
            </>
          )}
          {soloLectura && (
            <span className="text-xs rounded-full border border-primary-500/40 bg-primary-500/10 text-primary-300 px-2.5 py-1 font-medium">
              Solo lectura · {sucursalNombre}
            </span>
          )}
        </div>
      </div>

      {/* Resumen del periodo */}
      <div className="grid grid-cols-2 lg:grid-cols-7 gap-4">
        <MetricCard
          title={`Cortes físicos (${WEEKS_BACK} sem.)`}
          value={formatMoney(grandCortes)}
          icon={Banknote}
          color="green"
        />
        <MetricCard
          title="Transferencia (ya en banca)"
          value={formatMoney(grandTransferencia)}
          icon={ArrowRightLeft}
          color="blue"
        />
        <MetricCard
          title="Multas / Moras"
          value={formatMoney(grandMoras)}
          description={grandMorasPendientes > 0
            ? `${formatMoney(grandMorasPendientes)} pendiente de cobrar`
            : 'Al día — nada pendiente'}
          icon={AlertTriangle}
          color="orange"
        />
        <MetricCard
          title="Monto adicional"
          value={formatMoney(grandAdicional)}
          icon={PlusCircle}
          color="purple"
        />
        <MetricCard
          title="Retiros de recurso"
          value={formatMoney(grandRetiro)}
          icon={MinusCircle}
          color="red"
        />
        <MetricCard
          title="Desembolsos netos"
          value={formatMoney(grandDesembolsos)}
          icon={TrendingDown}
          color="yellow"
        />
        <MetricCard
          title="Neto para banca"
          value={formatMoney(grandNeto)}
          icon={Wallet}
          color={grandNeto >= 0 ? 'blue' : 'red'}
        />
      </div>

      {weeksSorted.length === 0 ? (
        <Card className="glass-hover-card">
          <CardContent className="py-12 text-center text-muted-foreground">
            Sin movimientos en el periodo seleccionado.
          </CardContent>
        </Card>
      ) : (
        weeksSorted.map((week) => {
          const branchesSorted = Array.from(week.branches.values()).sort((a, b) =>
            a.branchName.localeCompare(b.branchName)
          )
          const weekCortes = branchesSorted.reduce((s, b) => s + b.totalCortes, 0)
          const weekDesembolsos = branchesSorted.reduce((s, b) => s + b.totalDesembolsos, 0)
          const weekAdicional = branchesSorted.reduce((s, b) => s + b.totalAdicional, 0)
          const weekRetiro = branchesSorted.reduce((s, b) => s + b.totalRetiro, 0)
          const weekNeto = weekCortes + weekAdicional - weekDesembolsos - weekRetiro

          return (
            <Card key={week.key}>
              <CardHeader className="flex flex-row items-center justify-between gap-2 flex-wrap">
                <CardTitle className="text-base">
                  Semana {formatWeekLabelSatFri(week.saturday)}
                </CardTitle>
                <div className="text-right">
                  <p className="text-xs text-muted-foreground">Neto para banca</p>
                  <p
                    className={`text-lg font-bold money ${
                      weekNeto >= 0 ? 'text-blue-300' : 'text-red-400'
                    }`}
                  >
                    {formatMoney(weekNeto)}
                  </p>
                </div>
              </CardHeader>
              <CardContent className="space-y-4">
                {branchesSorted.map((b) => {
                  const neto = b.totalCortes + b.totalAdicional - b.totalDesembolsos - b.totalRetiro
                  const cortesRows = Array.from(b.cortes.values()).sort(
                    (x, y) => x.fecha.getTime() - y.fecha.getTime() || x.cobrador.localeCompare(y.cobrador)
                  )
                  const desembolsosRows = [...b.desembolsos].sort(
                    (x, y) => x.fecha.getTime() - y.fecha.getTime()
                  )
                  const adicionalRows = [...b.adicionales].sort(
                    (x, y) => x.fecha.getTime() - y.fecha.getTime()
                  )
                  const retiroRows = [...b.retiros].sort(
                    (x, y) => x.fecha.getTime() - y.fecha.getTime()
                  )
                  const moraRows = [...b.moras].sort(
                    (x, y) => x.fecha.getTime() - y.fecha.getTime()
                  )
                  const moraPendRows = [...b.morasPendientes].sort(
                    (x, y) => x.fechaGenerada.getTime() - y.fechaGenerada.getTime()
                  )
                  return (
                    <div key={b.branchId} className="rounded-lg border border-border">
                      {/* Resumen de la sucursal */}
                      <div className="grid grid-cols-2 sm:grid-cols-8 gap-2 border-b border-border bg-secondary/40 px-4 py-3">
                        <div className="col-span-2 sm:col-span-1">
                          <p className="text-xs text-muted-foreground">Sucursal</p>
                          <p className="font-semibold text-foreground">🏢 {b.branchName}</p>
                        </div>
                        <div>
                          <p className="text-xs text-muted-foreground">Cortes (físico)</p>
                          <p className="font-semibold text-green-700 money">{formatMoney(b.totalCortes)}</p>
                        </div>
                        <div>
                          <p className="text-xs text-muted-foreground">Transferencia</p>
                          <p className="font-semibold text-blue-300 money" title="Cae directo en cuentas de la empresa — no suma al neto físico de sucursal">
                            {b.totalTransferencia > 0 ? formatMoney(b.totalTransferencia) : formatMoney(0)}
                          </p>
                        </div>
                        <div>
                          <p className="text-xs text-muted-foreground">Multas/Moras</p>
                          <p
                            className="font-semibold text-orange-300 money"
                            title="Multas/moras cobradas en la semana. Ya están sumadas en Cortes/Transferencia — no se re-suman al neto."
                          >
                            {b.totalMoras > 0 ? formatMoney(b.totalMoras) : formatMoney(0)}
                          </p>
                          {b.totalMorasPendientes > 0 && (
                            <p
                              className="text-[11px] text-rose-400 money"
                              title="Multas/moras generadas en la semana por atrasos y que el coord todavía NO ha cobrado (botón 'Cobrar' en el calendario)."
                            >
                              + {formatMoney(b.totalMorasPendientes)} pend.
                            </p>
                          )}
                        </div>
                        <div>
                          <p className="text-xs text-muted-foreground">Adicional</p>
                          <p className="font-semibold text-violet-300 money">
                            {b.totalAdicional > 0 ? `+ ${formatMoney(b.totalAdicional)}` : formatMoney(0)}
                          </p>
                        </div>
                        <div>
                          <p className="text-xs text-muted-foreground">Retiros</p>
                          <p className="font-semibold text-rose-400 money">
                            {b.totalRetiro > 0 ? `- ${formatMoney(b.totalRetiro)}` : formatMoney(0)}
                          </p>
                        </div>
                        <div>
                          <p className="text-xs text-muted-foreground">Desembolsos</p>
                          <p className="font-semibold text-yellow-600 money">- {formatMoney(b.totalDesembolsos)}</p>
                        </div>
                        <div>
                          <p className="text-xs text-muted-foreground">Neto</p>
                          <p className={`font-bold money ${neto >= 0 ? 'text-blue-300' : 'text-red-400'}`}>
                            {formatMoney(neto)}
                          </p>
                        </div>
                      </div>

                      {/* Detalle: cortes del día, adicionales, retiros y desembolsos */}
                      <details className="group">
                        <summary className="cursor-pointer select-none px-4 py-2 text-sm font-medium text-white hover:bg-white/5">
                          Ver detalle ({cortesRows.length} cortes · {adicionalRows.length} adicionales · {retiroRows.length} retiros · {moraRows.length} moras cobradas · {moraPendRows.length} pendientes · {desembolsosRows.length} desembolsos)
                        </summary>
                        <div className="space-y-4 px-4 py-3">
                          {/* Cortes del día */}
                          <div>
                            <p className="mb-1 text-xs font-semibold uppercase tracking-wide text-muted-foreground">
                              Cortes del día
                            </p>
                            {cortesRows.length === 0 ? (
                              <p className="text-sm text-muted-foreground">Sin cobros.</p>
                            ) : (
                              <div className="rounded-md border border-border/40 overflow-hidden">
                                {/* Header fijo con los mismos anchos que las filas de abajo */}
                                <div className="grid grid-cols-[1.5rem_minmax(5rem,0.9fr)_minmax(10rem,1.6fr)_repeat(4,minmax(5rem,1fr))] items-center gap-x-3 px-3 py-1.5 bg-muted/20 text-xs text-muted-foreground">
                                  <div />
                                  <div>Fecha</div>
                                  <div>Cobrador</div>
                                  <div className="text-right">Efectivo</div>
                                  <div className="text-right">Tarjeta</div>
                                  <div className="text-right text-blue-300">Transferencia</div>
                                  <div className="text-right">Total cobrado</div>
                                </div>
                                <div className="divide-y divide-border/40">
                                  {cortesRows.map((c) => (
                                    <details key={c.key} className="group/corte">
                                      <summary className="grid grid-cols-[1.5rem_minmax(5rem,0.9fr)_minmax(10rem,1.6fr)_repeat(4,minmax(5rem,1fr))] items-center gap-x-3 px-3 py-1.5 text-sm cursor-pointer hover:bg-muted/20 list-none">
                                        <span className="text-muted-foreground group-open/corte:rotate-90 transition-transform inline-block w-3">▸</span>
                                        <span>{formatDate(c.fecha)}</span>
                                        <span>{c.cobrador}</span>
                                        <span className="text-right money">{formatMoney(c.efectivo)}</span>
                                        <span className="text-right money">{formatMoney(c.tarjeta)}</span>
                                        <span className="text-right money text-blue-300">{formatMoney(c.transferencia)}</span>
                                        <span className="text-right font-medium money">{formatMoney(c.total)}</span>
                                      </summary>
                                      <div className="bg-background/30 px-3 pb-3 pt-1 border-t border-border/40">
                                        <p className="text-[10px] uppercase tracking-wider text-muted-foreground mb-1 pl-5">
                                          Cobros que forman este total ({c.pagos.length})
                                        </p>
                                        <div className="pl-5 overflow-x-auto">
                                          <table className="w-full text-xs">
                                            <thead className="text-muted-foreground">
                                              <tr>
                                                <th className="text-left px-2 py-1 font-medium">Hora</th>
                                                <th className="text-left px-2 py-1 font-medium">Cliente</th>
                                                <th className="text-left px-2 py-1 font-medium">Método</th>
                                                <th className="text-right px-2 py-1 font-medium">Monto</th>
                                              </tr>
                                            </thead>
                                            <tbody className="divide-y divide-border/40">
                                              {c.pagos
                                                .slice()
                                                .sort((a, b2) => a.fechaHora.getTime() - b2.fechaHora.getTime())
                                                .map((pg) => (
                                                  <tr key={pg.id}>
                                                    <td className="px-2 py-1 text-muted-foreground tabular-nums whitespace-nowrap">
                                                      {pg.fechaHora.toLocaleTimeString('es-MX', { hour: '2-digit', minute: '2-digit', hour12: true, timeZone: 'America/Mexico_City' })}
                                                    </td>
                                                    <td className="px-2 py-1">{pg.cliente}</td>
                                                    <td className="px-2 py-1 whitespace-nowrap">
                                                      {pg.metodo === 'CASH' ? 'Efectivo' : pg.metodo === 'CARD' ? 'Tarjeta' : 'Transferencia'}
                                                    </td>
                                                    <td className="px-2 py-1 text-right tabular-nums money">{formatMoney(pg.monto)}</td>
                                                  </tr>
                                                ))}
                                            </tbody>
                                          </table>
                                        </div>
                                      </div>
                                    </details>
                                  ))}
                                </div>
                              </div>
                            )}
                          </div>

                          {/* Aportes adicionales de Dirección */}
                          <div>
                            <p className="mb-1 text-xs font-semibold uppercase tracking-wide text-muted-foreground">
                              Monto adicional
                            </p>
                            {adicionalRows.length === 0 ? (
                              <p className="text-sm text-muted-foreground">Sin aportes.</p>
                            ) : (
                              <div className="overflow-x-auto">
                                <table className="w-full text-sm">
                                  <thead>
                                    <tr className="text-left text-xs text-muted-foreground">
                                      <th className="py-1 pr-3 font-medium">Fecha</th>
                                      <th className="py-1 pr-3 font-medium">Registrado por</th>
                                      <th className="py-1 pr-3 font-medium">Concepto</th>
                                      <th className="py-1 pr-3 text-right font-medium">Monto</th>
                                      <th className="py-1 text-right font-medium w-8"></th>
                                    </tr>
                                  </thead>
                                  <tbody className="divide-y divide-border/50">
                                    {adicionalRows.map((a) => (
                                      <tr key={a.id}>
                                        <td className="py-1.5 pr-3">{diaMx(a.fecha)}</td>
                                        <td className="py-1.5 pr-3">{a.creadoPor}</td>
                                        <td className="py-1.5 pr-3 text-muted-foreground">{a.concepto ?? '—'}</td>
                                        <td className="py-1.5 pr-3 text-right font-medium text-violet-300 money">
                                          + {formatMoney(a.monto)}
                                        </td>
                                        <td className="py-1.5 text-right">
                                          {!soloLectura && (
                                            <BancaDeleteExtraFundButton
                                              id={a.id}
                                              label={`de ${formatMoney(a.monto)} en ${diaMx(a.fecha)}`}
                                            />
                                          )}
                                        </td>
                                      </tr>
                                    ))}
                                  </tbody>
                                </table>
                              </div>
                            )}
                          </div>

                          {/* Retiros de Dirección */}
                          <div>
                            <p className="mb-1 text-xs font-semibold uppercase tracking-wide text-muted-foreground">
                              Retiros de recurso
                            </p>
                            {retiroRows.length === 0 ? (
                              <p className="text-sm text-muted-foreground">Sin retiros.</p>
                            ) : (
                              <div className="overflow-x-auto">
                                <table className="w-full text-sm">
                                  <thead>
                                    <tr className="text-left text-xs text-muted-foreground">
                                      <th className="py-1 pr-3 font-medium">Fecha</th>
                                      <th className="py-1 pr-3 font-medium">Registrado por</th>
                                      <th className="py-1 pr-3 font-medium">Concepto</th>
                                      <th className="py-1 pr-3 text-right font-medium">Monto</th>
                                      <th className="py-1 text-right font-medium w-8"></th>
                                    </tr>
                                  </thead>
                                  <tbody className="divide-y divide-border/50">
                                    {retiroRows.map((r) => (
                                      <tr key={r.id}>
                                        <td className="py-1.5 pr-3">{diaMx(r.fecha)}</td>
                                        <td className="py-1.5 pr-3">{r.creadoPor}</td>
                                        <td className="py-1.5 pr-3 text-muted-foreground">{r.concepto ?? '—'}</td>
                                        <td className="py-1.5 pr-3 text-right font-medium text-rose-400 money">
                                          - {formatMoney(r.monto)}
                                        </td>
                                        <td className="py-1.5 text-right">
                                          {!soloLectura && (
                                            <BancaDeleteWithdrawalButton
                                              id={r.id}
                                              label={`de ${formatMoney(r.monto)} en ${diaMx(r.fecha)}`}
                                            />
                                          )}
                                        </td>
                                      </tr>
                                    ))}
                                  </tbody>
                                </table>
                              </div>
                            )}
                          </div>

                          {/* Multas y moras cobradas (informativo — ya sumado en Cortes/Transferencia) */}
                          <div>
                            <p className="mb-1 text-xs font-semibold uppercase tracking-wide text-muted-foreground">
                              Multas y moras cobradas
                              <span className="ml-2 font-normal normal-case text-[11px] text-muted-foreground/80">
                                (ya incluidas en los cortes del día — se desglosan para auditoría)
                              </span>
                            </p>
                            {moraRows.length === 0 ? (
                              <p className="text-sm text-muted-foreground">Sin multas ni moras cobradas en la semana.</p>
                            ) : (
                              <div className="overflow-x-auto">
                                <table className="w-full text-sm">
                                  <thead>
                                    <tr className="text-left text-xs text-muted-foreground">
                                      <th className="py-1 pr-3 font-medium">Fecha</th>
                                      <th className="py-1 pr-3 font-medium">Cobrador</th>
                                      <th className="py-1 pr-3 font-medium">Cliente</th>
                                      <th className="py-1 pr-3 font-medium">Tipo</th>
                                      <th className="py-1 pr-3 font-medium">Método</th>
                                      <th className="py-1 pr-3 font-medium">Referencia</th>
                                      <th className="py-1 text-right font-medium">Monto</th>
                                    </tr>
                                  </thead>
                                  <tbody className="divide-y divide-border/50">
                                    {moraRows.map((m) => {
                                      const metodo = m.metodoPago
                                        ? m.metodoPago === 'CASH'
                                          ? 'Efectivo'
                                          : m.metodoPago === 'CARD'
                                            ? 'Tarjeta'
                                            : m.statusTransferencia === 'VERIFICADO'
                                              ? 'Transfer ✓'
                                              : m.statusTransferencia === 'PENDIENTE'
                                                ? 'Transfer ⏳'
                                                : 'Transfer'
                                        : '—'
                                      const tipoColor = m.tipo === 'MULTA'
                                        ? 'bg-amber-500/15 text-amber-300 border-amber-500/30'
                                        : 'bg-rose-500/15 text-rose-300 border-rose-500/30'
                                      return (
                                        <tr key={m.id}>
                                          <td className="py-1.5 pr-3">{diaMx(m.fecha)}</td>
                                          <td className="py-1.5 pr-3">{m.cobrador}</td>
                                          <td className="py-1.5 pr-3">{m.cliente}</td>
                                          <td className="py-1.5 pr-3">
                                            <span className={`inline-flex items-center rounded-full border px-1.5 py-0.5 text-[10px] font-medium ${tipoColor}`}>
                                              {m.tipo}
                                            </span>
                                          </td>
                                          <td className="py-1.5 pr-3">{metodo}</td>
                                          <td className="py-1.5 pr-3 text-muted-foreground">{m.idTransferencia ?? '—'}</td>
                                          <td className="py-1.5 text-right font-medium text-orange-300 money">
                                            {formatMoney(m.monto)}
                                          </td>
                                        </tr>
                                      )
                                    })}
                                  </tbody>
                                </table>
                              </div>
                            )}
                          </div>

                          {/* Multas y moras PENDIENTES de cobro (dinero que la sucursal todavía debe recuperar) */}
                          <div>
                            <p className="mb-1 text-xs font-semibold uppercase tracking-wide text-muted-foreground">
                              Multas y moras pendientes de cobro
                              <span className="ml-2 font-normal normal-case text-[11px] text-rose-400/80">
                                (generadas por atraso en la semana — el coord aún NO presionó "Cobrar" en el calendario)
                              </span>
                            </p>
                            {moraPendRows.length === 0 ? (
                              <p className="text-sm text-muted-foreground">Sin multas ni moras pendientes de la semana.</p>
                            ) : (
                              <div className="overflow-x-auto">
                                <table className="w-full text-sm">
                                  <thead>
                                    <tr className="text-left text-xs text-muted-foreground">
                                      <th className="py-1 pr-3 font-medium">Fecha generada</th>
                                      <th className="py-1 pr-3 font-medium">Cobrador</th>
                                      <th className="py-1 pr-3 font-medium">Cliente</th>
                                      <th className="py-1 pr-3 font-medium">Tipo</th>
                                      <th className="py-1 text-right font-medium">Monto</th>
                                    </tr>
                                  </thead>
                                  <tbody className="divide-y divide-border/50">
                                    {moraPendRows.map((m) => {
                                      const tipoColor = m.tipo === 'MULTA'
                                        ? 'bg-amber-500/15 text-amber-300 border-amber-500/30'
                                        : 'bg-rose-500/15 text-rose-300 border-rose-500/30'
                                      return (
                                        <tr key={m.id}>
                                          <td className="py-1.5 pr-3">{diaMx(m.fechaGenerada)}</td>
                                          <td className="py-1.5 pr-3">{m.cobrador}</td>
                                          <td className="py-1.5 pr-3">{m.cliente}</td>
                                          <td className="py-1.5 pr-3">
                                            <span className={`inline-flex items-center rounded-full border px-1.5 py-0.5 text-[10px] font-medium ${tipoColor}`}>
                                              {m.tipo}
                                            </span>
                                          </td>
                                          <td className="py-1.5 text-right font-medium text-rose-400 money">
                                            {formatMoney(m.monto)}
                                          </td>
                                        </tr>
                                      )
                                    })}
                                    <tr className="border-t-2 border-border/70">
                                      <td colSpan={4} className="py-1.5 pr-3 text-xs font-semibold text-muted-foreground text-right">
                                        Total pendiente de cobrar en la semana
                                      </td>
                                      <td className="py-1.5 text-right font-bold text-rose-400 money">
                                        {formatMoney(b.totalMorasPendientes)}
                                      </td>
                                    </tr>
                                  </tbody>
                                </table>
                              </div>
                            )}
                          </div>

                          {/* Desembolsos netos */}
                          <div>
                            <p className="mb-1 text-xs font-semibold uppercase tracking-wide text-muted-foreground">
                              Desembolsos netos
                            </p>
                            {desembolsosRows.length === 0 ? (
                              <p className="text-sm text-muted-foreground">Sin desembolsos.</p>
                            ) : (
                              <div className="overflow-x-auto">
                                <table className="w-full text-sm">
                                  <thead>
                                    <tr className="text-left text-xs text-muted-foreground">
                                      <th className="py-1 pr-3 font-medium">Fecha</th>
                                      <th className="py-1 pr-3 font-medium">Cobrador</th>
                                      <th className="py-1 pr-3 font-medium">Cliente</th>
                                      <th className="py-1 pr-3 text-right font-medium">Capital</th>
                                      <th className="py-1 pr-3 text-right font-medium">Comisión / Seguro</th>
                                      <th className="py-1 pr-3 text-right font-medium text-fuchsia-300">Pagos financiados</th>
                                      <th className="py-1 text-right font-medium">Neto</th>
                                    </tr>
                                  </thead>
                                  <tbody className="divide-y divide-border/50">
                                    {desembolsosRows.map((d) => (
                                      <tr key={d.id}>
                                        <td className="py-1.5 pr-3">{diaMx(d.fecha)}</td>
                                        <td className="py-1.5 pr-3">{d.cobrador}</td>
                                        <td className="py-1.5 pr-3">{d.cliente}</td>
                                        <td className="py-1.5 pr-3 text-right money">{formatMoney(d.capital)}</td>
                                        <td
                                          className="py-1.5 pr-3 text-right text-yellow-600 money"
                                          title={d.cargoConcepto === 'SEGURO' ? 'Seguro de apertura' : 'Comisión de apertura'}
                                        >
                                          - {formatMoney(d.cargoApertura)}
                                        </td>
                                        <td
                                          className="py-1.5 pr-3 text-right text-fuchsia-300 money"
                                          title="Pagos retenidos al desembolsar (solidario/ágil). Se descuentan del capital para quedar como pagos 'prefinanciados' en el calendario."
                                        >
                                          {d.financiado > 0 ? `- ${formatMoney(d.financiado)}` : formatMoney(0)}
                                        </td>
                                        <td className="py-1.5 text-right font-medium money">{formatMoney(d.montoReal)}</td>
                                      </tr>
                                    ))}
                                  </tbody>
                                </table>
                              </div>
                            )}
                          </div>
                        </div>
                      </details>
                    </div>
                  )
                })}
              </CardContent>
            </Card>
          )
        })
      )}
    </div>
  )
}
