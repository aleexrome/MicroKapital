export const dynamic = 'force-dynamic'

import { getSession } from '@/lib/session'
import { prisma } from '@/lib/prisma'
import { loanNotDeletedWhere } from '@/lib/access'
import { isOverdue } from '@/lib/schedule'
import { rezagoLoanFilter, loansCubiertosPorTransferPendientes } from '@/lib/rezagos'
import { notFound } from 'next/navigation'
import Link from 'next/link'
import { Button } from '@/components/ui/button'
import { Badge } from '@/components/ui/badge'
import { UserAvatar } from '@/components/ui/UserAvatar'
import { formatMoney } from '@/lib/utils'
import {
  ArrowLeft, TrendingUp, Target, CheckCircle2, Clock, AlertCircle,
  CircleDot, Building2, User,
} from 'lucide-react'
import {
  idToSaturday, getFriday, formatWeekLabelSatFri, getSaturday,
} from '@/lib/week-utils'
import {
  ImprimirRutaButton,
  type RutaCobroRow, type RutaColocacionRow,
} from '@/components/rutas/ImprimirRutaButton'
import { CobrosFilterableSection } from '@/components/rutas/CobrosFilterableSection'
import {
  GERENTES_AGREGADOS_POR_SUCURSAL,
  metaColocacion,
} from '@/lib/cobranza-semanal'
import type { ScheduleStatus, Prisma } from '@prisma/client'

// ── helpers ──────────────────────────────────────────────────────────────

function calcPct(a: number, b: number) {
  return b > 0 ? Math.round((a / b) * 100) : 0
}

function barColor(p: number, type: 'cobranza' | 'meta') {
  if (type === 'cobranza') {
    if (p >= 90) return 'bg-green-500'
    if (p >= 70) return 'bg-emerald-400'
    if (p >= 50) return 'bg-amber-400'
    return 'bg-red-400'
  }
  if (p >= 100) return 'bg-indigo-500'
  if (p >= 70)  return 'bg-violet-500'
  if (p >= 40)  return 'bg-violet-400'
  return 'bg-gray-400'
}

function textColor(p: number, type: 'cobranza' | 'meta') {
  if (type === 'cobranza') {
    if (p >= 90) return 'text-green-600'
    if (p >= 70) return 'text-emerald-600'
    if (p >= 50) return 'text-amber-600'
    return 'text-red-500'
  }
  if (p >= 100) return 'text-indigo-600'
  if (p >= 70)  return 'text-violet-600'
  return 'text-gray-500'
}

// Regla de cobranza semanal (definida por el DG):
//
//   - META = lo pactado esa semana. Todos los schedules cuya
//     fechaVencimiento cae en la ventana sáb→vie, EXCLUYENDO los
//     FINANCIADO (ese dinero no entra a la empresa — se absorbió con
//     el nuevo crédito de renovación).
//
//   - COBRADO = suma de TODOS los payments capados por montoEsperado
//     del schedule. No importa cuándo entró el dinero: si el schedule
//     vencía esta semana, el pago cuenta aquí — anticipado, en día o
//     tardío. Rutas mide "cumplimiento del ciclo semanal".
//
//   - Los FINANCIADO no tienen Payment (el flujo de renovación no
//     crea uno), así que no aportan al cobrado por definición.
//
//   - El día en que entró el dinero se refleja en el Corte del Día
//     (métrica distinta: "ingresos del día"). Ambas conviven.
function calcCobranza(
  schedules: Array<{
    estado: string
    fechaVencimiento: Date | string
    montoEsperado: Prisma.Decimal
    payments: Array<{ monto: Prisma.Decimal; fechaHora: Date | string }>
  }>,
  _weekStart: Date,
  _weekEnd: Date,
) {
  const activos = schedules.filter((r) => r.estado !== 'FINANCIADO')
  const totalAPagar = activos.reduce((s, r) => s + r.montoEsperado.toNumber(), 0)
  const totalCobrado = activos.reduce((s, r) => {
    const paidTotal = r.payments.reduce((acc, p) => acc + p.monto.toNumber(), 0)
    return s + Math.min(paidTotal, r.montoEsperado.toNumber())
  }, 0)
  const cobradosCount = activos.filter((r) => {
    if (r.estado === 'PAID' || r.estado === 'ADVANCE') return true
    return r.payments.reduce((acc, p) => acc + p.monto.toNumber(), 0) > 0
  }).length
  const scheduleCount = activos.length
  return { totalAPagar, totalCobrado, cobradosCount, scheduleCount }
}

/**
 * Consolida cobranza + colocación en un solo objeto con los % ya
 * calculados. Se usa para armar las dos secciones (propia / heredada)
 * de la tarjeta del coordinador sin repetir la aritmética en cada
 * lugar.
 */
function buildPairStats(
  schedules: Parameters<typeof calcCobranza>[0],
  loans: Array<{ capital: Prisma.Decimal | number }>,
  weekStart: Date,
  weekEnd: Date,
) {
  const { totalAPagar, totalCobrado, cobradosCount, scheduleCount } = calcCobranza(schedules, weekStart, weekEnd)
  const colocacion = loans.reduce((s, l) => s + Number(l.capital), 0)
  const metaTarget = metaColocacion(totalAPagar)
  return {
    totalAPagar,
    totalCobrado,
    cobradosCount,
    scheduleCount,
    colocacion,
    metaTarget,
    cobranzaPct: calcPct(totalCobrado, totalAPagar),
    metaPct:     calcPct(colocacion, metaTarget),
  }
}

// ── status icon ───────────────────────────────────────────────────────────

// Estado visual basado en lo que efectivamente cobramos (Payment.monto),
// no en el campo `estado` del schedule. Así la fila siempre concuerda con
// el KPI superior.
function StatusIcon({
  schedule,
  paidAmount,
}: {
  schedule: { estado: ScheduleStatus | string; fechaVencimiento: Date | string; montoEsperado: Prisma.Decimal }
  paidAmount: number
}) {
  const expected = schedule.montoEsperado.toNumber()
  if (paidAmount >= expected) return <CheckCircle2 className="h-4 w-4 text-green-500 shrink-0" />
  if (paidAmount > 0)         return <CircleDot className="h-4 w-4 text-amber-500 shrink-0" />
  if (isOverdue(schedule as { estado: ScheduleStatus; fechaVencimiento: Date | string })) {
    return <AlertCircle className="h-4 w-4 text-red-500 shrink-0" />
  }
  return <Clock className="h-4 w-4 text-gray-400 shrink-0" />
}

const ESTADO_LABEL: Record<string, string> = {
  PAID: 'Cobrado', ADVANCE: 'Cobrado', PARTIAL: 'Parcial',
  PENDING: 'Pendiente', OVERDUE: 'Vencido',
}
const TIPO_LABEL: Record<string, string> = {
  SOLIDARIO: 'Solidario', INDIVIDUAL: 'Individual',
  AGIL: 'Ágil', FIDUCIARIO: 'Fiduciario',
}

// Dom=0, Lun=1, ..., Sáb=6
const DIAS_ES_CORTOS = ['Dom', 'Lun', 'Mar', 'Mié', 'Jue', 'Vie', 'Sáb']
const DIAS_ES_LARGOS = ['Domingo', 'Lunes', 'Martes', 'Miércoles', 'Jueves', 'Viernes', 'Sábado']

/**
 * Chip row para filtrar la ruta por día (Sáb → Vie). Cuando ninguna
 * está activa se ve la semana completa (comportamiento por defecto);
 * al hacer click en un día, la lista y el print se limitan a ese día.
 * "Toda la semana" resetea el filtro.
 */
function DayFilterChips({
  dias,
  active,
  basePath,
  preserveU,
}: {
  dias: Date[]
  active: string | null
  basePath: string
  preserveU: string | null
}) {
  const buildHref = (d: string | null) => {
    const params = new URLSearchParams()
    if (preserveU) params.set('u', preserveU)
    if (d) params.set('d', d)
    const qs = params.toString()
    return qs ? `${basePath}?${qs}` : basePath
  }
  return (
    <div className="flex flex-wrap items-center gap-1.5">
      <span className="text-xs font-medium text-muted-foreground mr-1">Filtrar por día:</span>
      <Link
        href={buildHref(null)}
        className={`px-3 py-1.5 rounded-full text-xs font-medium transition-colors ${
          active === null
            ? 'bg-orange-500 text-white border border-orange-500 shadow-sm'
            : 'bg-transparent text-orange-600 border border-orange-500 hover:bg-orange-500/10'
        }`}
      >
        Toda la semana
      </Link>
      {dias.map((d) => {
        const key = d.toISOString().slice(0, 10)
        const isActive = active === key
        const dia = DIAS_ES_CORTOS[d.getUTCDay()]
        const num = d.getUTCDate()
        return (
          <Link
            key={key}
            href={buildHref(key)}
            className={`px-3 py-1.5 rounded-full text-xs font-medium transition-colors ${
              isActive
                ? 'bg-orange-500 text-white border border-orange-500 shadow-sm'
                : 'bg-transparent text-orange-600 border border-orange-500 hover:bg-orange-500/10'
            }`}
          >
            {dia} {String(num).padStart(2, '0')}
          </Link>
        )
      })}
    </div>
  )
}

// ── KPI card component (server-side) ─────────────────────────────────────

function KpiCard({
  label, sublabel, pctValue, actual, target, type,
}: {
  label: string
  sublabel?: string
  pctValue: number
  actual: number
  target: number
  type: 'cobranza' | 'meta'
}) {
  const bc = barColor(pctValue, type)
  const tc = textColor(pctValue, type)
  const targetLabel = type === 'meta' ? 'meta' : 'total'
  return (
    <div className="glass-hover-card rounded-xl border shadow-sm p-5 flex-1">
      <p className="text-xs font-semibold uppercase tracking-wider text-muted-foreground">{label}</p>
      {sublabel && <p className="text-[11px] text-muted-foreground">{sublabel}</p>}
      <p className={`text-5xl font-black mt-2 mb-4 ${tc}`}>{pctValue}%</p>
      <div className="h-3 bg-gray-100 rounded-full overflow-hidden mb-2">
        <div className={`h-full ${bc} rounded-full transition-all`} style={{ width: `${Math.min(100, pctValue)}%` }} />
      </div>
      <p className="text-sm text-muted-foreground">
        <span className="font-medium text-gray-700">{formatMoney(actual)}</span>
        {' '}<span className="text-gray-400">de</span>{' '}
        <span className="font-medium text-gray-700">{formatMoney(target)}</span>
        {' '}{targetLabel}
      </p>
    </div>
  )
}

// ── small coordinator stat card ──────────────────────────────────────────

/**
 * Sub-bloque Cobranza + Colocación. Se usa tanto para "Su cartera" como
 * para "Cartera heredada". Se extrajo para poder pintarlos apilados
 * cuando el coordinador tiene ambas fuentes.
 */
function CobradorMetricPair({
  totalCobrado, totalAPagar, cobranzaPct,
  colocacion, metaTarget, metaPct,
}: {
  totalCobrado: number
  totalAPagar: number
  cobranzaPct: number
  colocacion: number
  metaTarget: number
  metaPct: number
}) {
  const cbBar = barColor(cobranzaPct, 'cobranza')
  const mtBar = barColor(metaPct, 'meta')
  const cbText = textColor(cobranzaPct, 'cobranza')
  const mtText = textColor(metaPct, 'meta')
  const colocacionSinMeta = metaTarget === 0 && colocacion > 0

  return (
    <div className="grid grid-cols-2 gap-3">
      <div>
        <div className="flex items-center justify-between mb-1">
          <span className="text-xs text-muted-foreground">Cobranza</span>
          <span className={`text-sm font-bold ${cbText}`}>{cobranzaPct}%</span>
        </div>
        <div className="h-1.5 bg-gray-100 rounded-full overflow-hidden">
          <div className={`h-full ${cbBar} rounded-full`} style={{ width: `${Math.min(100, cobranzaPct)}%` }} />
        </div>
        <p className="text-[11px] text-muted-foreground mt-1">{formatMoney(totalCobrado)} / {formatMoney(totalAPagar)}</p>
      </div>
      <div>
        <div className="flex items-center justify-between mb-1">
          <span className="text-xs text-muted-foreground">Colocación</span>
          <span className={`text-sm font-bold ${colocacionSinMeta ? 'text-emerald-600' : mtText}`}>
            {colocacionSinMeta ? '—' : `${metaPct}%`}
          </span>
        </div>
        <div className="h-1.5 bg-gray-100 rounded-full overflow-hidden">
          <div
            className={`h-full ${colocacionSinMeta ? 'bg-emerald-500' : mtBar} rounded-full`}
            style={{ width: colocacionSinMeta ? '100%' : `${Math.min(100, metaPct)}%` }}
          />
        </div>
        {colocacionSinMeta ? (
          <p className="text-[11px] text-muted-foreground mt-1">
            <span className="font-semibold text-emerald-600 money">{formatMoney(colocacion)}</span> colocados · sin meta esta semana
          </p>
        ) : (
          <p className="text-[11px] text-muted-foreground mt-1">{formatMoney(colocacion)} / {formatMoney(metaTarget)}</p>
        )}
      </div>
    </div>
  )
}

interface CobradorPairStats {
  totalCobrado: number
  totalAPagar: number
  cobranzaPct: number
  colocacion: number
  metaTarget: number
  metaPct: number
  cobradosCount: number
  scheduleCount: number
}

function CobradorCard({
  nombre, rolLabel, propia, heredada, cobradosCount, scheduleCount, fotoUrl,
}: {
  nombre: string
  rolLabel: string
  propia: CobradorPairStats
  /** Si el coord tiene clientes heredados y hay actividad esta semana en
   *  ellos, se pinta un bloque adicional. Null si no aplica. */
  heredada: CobradorPairStats | null
  /** Contadores combinados (propia + heredada) para el encabezado. */
  cobradosCount: number
  scheduleCount: number
  fotoUrl?: string | null
}) {
  return (
    <div className="glass-hover-card border rounded-xl p-4 space-y-3">
      <div className="flex items-center justify-between">
        <div className="flex items-center gap-2.5">
          <UserAvatar nombre={nombre} fotoUrl={fotoUrl} size={36} />
          <div>
            <p className="font-semibold text-gray-900 text-sm">{nombre}</p>
            <p className="text-xs text-muted-foreground">{rolLabel}</p>
          </div>
        </div>
        <p className="text-xs text-muted-foreground">{cobradosCount}/{scheduleCount} cobros</p>
      </div>

      {heredada ? (
        <>
          <div>
            <p className="text-[11px] uppercase tracking-wider font-semibold text-muted-foreground mb-2">Su cartera</p>
            <CobradorMetricPair {...propia} />
          </div>
          <div className="pt-2 border-t border-dashed border-border/50">
            <div className="flex items-center gap-2 mb-2">
              <p className="text-[11px] uppercase tracking-wider font-semibold text-muted-foreground">Cartera heredada</p>
              <span className="text-[10px] rounded px-1.5 py-0.5 border border-violet-400/50 text-violet-400 bg-violet-500/10 font-medium">
                Heredada
              </span>
            </div>
            <CobradorMetricPair {...heredada} />
          </div>
        </>
      ) : (
        <CobradorMetricPair {...propia} />
      )}
    </div>
  )
}

// ── page ──────────────────────────────────────────────────────────────────

export default async function RutaDetallePage({
  params,
  searchParams,
}: {
  params: { semana: string }
  searchParams: { u?: string; d?: string }
}) {
  const session = await getSession()
  if (!session?.user) return null

  const { id: userId, rol, companyId, branchId } = session.user

  // Parse and validate week (Sábado–Viernes)
  const saturday = idToSaturday(params.semana)
  if (isNaN(saturday.getTime())) notFound()
  // Reject dates that aren't a Saturday
  if (saturday.getUTCDay() !== 6) notFound()

  const friday = getFriday(saturday)
  const weekLabel = formatWeekLabelSatFri(saturday)
  const isCurrentWeek = saturday.getTime() === getSaturday(new Date()).getTime()

  const isCoordinador = rol === 'COORDINADOR' || rol === 'COBRADOR'
  // Observadora por sucursal (p. ej. Mesa de Control con bancaViewerBranchId)
  // → la tratamos como GERENTE acotada a esa sucursal para que vea el
  // desglose por coordinador. Es solo lectura — /rutas no tiene acciones
  // mutantes, así que el rol de MC + viewer no puede tocar nada.
  const viewerExtras = await prisma.user.findUnique({
    where:  { id: userId },
    select: { bancaViewerBranchId: true },
  })
  const viewerBranchId = viewerExtras?.bancaViewerBranchId ?? null
  const isViewerSucursal = !!viewerBranchId && rol !== 'DIRECTOR_GENERAL'
                                              && rol !== 'DIRECTOR_COMERCIAL'
                                              && rol !== 'SUPER_ADMIN'
                                              && rol !== 'GERENTE'
                                              && rol !== 'GERENTE_ZONAL'
  const isGerente     = rol === 'GERENTE' || rol === 'GERENTE_ZONAL' || isViewerSucursal
  // DIRECTOR_COMERCIAL se sumó al grupo que ve todas las sucursales. Antes
  // quedaba sin vista alguna y caía en el `return null` del final.
  const isDG          = rol === 'DIRECTOR_GENERAL' || rol === 'DIRECTOR_COMERCIAL' || rol === 'SUPER_ADMIN'

  // ── Drill-down: Gerente/DG abrió la ficha detallada de un cobrador ───────
  // Si llega ?u=<userId> y el rol tiene permiso, renderizamos la vista
  // COORDINADOR (detalle con cobros y colocaciones) usando los datos de
  // ese usuario. Validamos que el target esté dentro del alcance del caller:
  //   - Gerente/Gerente Zonal: solo usuarios de su(s) sucursal(es).
  //   - Director/Super Admin: cualquier usuario de la empresa.
  let targetUserId: string = userId
  let targetUserName: string = session.user.name ?? 'Mi ruta'
  let targetBranchId: string | null = branchId ?? null
  // zonaBranchIds del usuario destino — para gerentes con varias sucursales
  // (ej. Héctor: Toluca + San Mateo Atenco) la ruta agregada cubre TODAS.
  let targetZonaBranchIds: string[] = (session.user.zonaBranchIds as string[] | null)?.length
    ? (session.user.zonaBranchIds as string[])
    : []
  let isDrillDown = false
  if (searchParams?.u && (isGerente || isDG)) {
    const target = await prisma.user.findFirst({
      where: { id: searchParams.u, companyId: companyId!, activo: true },
      select: { id: true, nombre: true, branchId: true, zonaBranchIds: true },
    })
    if (target) {
      let allowed = false
      if (isGerente) {
        const branchIds = (session.user.zonaBranchIds as string[] | null)?.length
          ? (session.user.zonaBranchIds as string[])
          : branchId ? [branchId] : []
        allowed = !!target.branchId && branchIds.includes(target.branchId)
      } else {
        allowed = true // DG/DC/SA ven toda la empresa
      }
      if (allowed) {
        targetUserId   = target.id
        targetUserName = target.nombre
        targetBranchId = target.branchId ?? null
        targetZonaBranchIds = Array.isArray(target.zonaBranchIds) ? (target.zonaBranchIds as string[]) : []
        isDrillDown    = true
      }
    }
  }

  // Para los gerentes sin cartera propia, la vista detallada muestra
  // todos los pagos y colocaciones de su sucursal en lugar de su ruta
  // personal (que está vacía y daría 0% / $0). Aplica tanto cuando ellos
  // mismos abren su /rutas como cuando alguien hace drill-down a su ficha.
  const aggregateByBranch =
    GERENTES_AGREGADOS_POR_SUCURSAL.has(targetUserId) && (!!targetBranchId || targetZonaBranchIds.length > 0)

  // Lista efectiva de sucursales a agregar: si el gerente tiene
  // zonaBranchIds (varias sucursales asignadas), agregamos todas; si no,
  // sólo la sucursal individual. Antes sólo se usaba targetBranchId y por
  // eso un gerente de 2 sucursales (ej. Toluca + San Mateo Atenco) sólo
  // veía la cobranza de UNA.
  const targetBranchIds: string[] =
    targetZonaBranchIds.length > 0
      ? targetZonaBranchIds
      : targetBranchId
        ? [targetBranchId]
        : []

  // ── COORDINADOR / COBRADOR view ─────────────────────────────────────
  // También usada en modo drill-down: cuando un Gerente o Director entra
  // con ?u=<userId>, renderizamos esta misma vista pero con los datos del
  // usuario seleccionado.
  if (isCoordinador || isDrillDown) {
    // Para gerentes sin cartera propia el filtro pasa de cobradorId a
    // branchId — así la "ruta" del gerente refleja todas sus sucursales
    // (puede tener una o varias en zonaBranchIds).
    const loanFilterBase = aggregateByBranch && targetBranchIds.length > 0
      ? { branchId: { in: targetBranchIds } }
      : { cobradorId: targetUserId }

    const [schedules, loans, schedulesAtrasados] = await Promise.all([
      prisma.paymentSchedule.findMany({
        where: {
          fechaVencimiento: { gte: saturday, lte: friday },
          // FINANCIADO se incluye a propósito: se pinta en la lista (chip
          // "Financiados") pero NO cuenta en meta ni cobrado — ver
          // calcCobranza para la lógica.
          loan: {
            ...loanFilterBase,
            companyId: companyId!,
            estado: { in: ['ACTIVE', 'LIQUIDATED', 'DEFAULTED'] },
            AND: [loanNotDeletedWhere],
          },
        },
        select: {
          id: true,
          numeroPago: true,
          montoEsperado: true,
          montoPagado:   true,
          estado:        true,
          fechaVencimiento: true,
          // Traemos TODOS los Payments del schedule con su fechaHora —
          // el filtrado por semana vs. antes-de-vencimiento lo hacemos
          // en código. Necesario para distinguir un pago anticipado
          // (prePagado) de un pago tardío (Pagado normal). Antes
          // filtrábamos por fechaHora en la ventana semanal, lo que
          // ocultaba los cobros tardíos.
          payments: {
            where:  { canceledAt: null },
            select: { monto: true, fechaHora: true },
          },
          loan: {
            select: {
              tipo: true,
              client: { select: { nombreCompleto: true } },
              loanGroup: { select: { nombre: true } },
            },
          },
        },
        orderBy: [{ fechaVencimiento: 'asc' }, { id: 'asc' }],
      }),
      prisma.loan.findMany({
        where: {
          ...loanFilterBase,
          companyId: companyId!,
          estado: { in: ['ACTIVE', 'LIQUIDATED'] },
          fechaDesembolso: { gte: saturday, lte: friday },
          AND: [loanNotDeletedWhere],
        },
        select: {
          id: true,
          capital: true,
          tipo: true,
          fechaDesembolso: true,
          loanOriginalId: true,
          client: { select: { nombreCompleto: true } },
        },
        orderBy: { fechaDesembolso: 'asc' },
      }),
      // Rezagos: cuotas que vencieron en semanas ANTERIORES y no están
      // cerradas. Se agregan a la ruta de la semana EN CURSO como
      // "a cobrar también" (sube el total a pagar visible al coord).
      // Para semanas pasadas no las traemos — ese histórico se queda
      // tal cual estaba, para que nómina/reportes no cambien
      // retroactivamente.
      isCurrentWeek
        ? prisma.paymentSchedule.findMany({
            where: {
              fechaVencimiento: { lt: saturday },
              estado: { in: ['PENDING' as const, 'OVERDUE' as const, 'PARTIAL' as const] },
              loan: {
                ...loanFilterBase,
                companyId: companyId!,
                ...rezagoLoanFilter(saturday),
              },
            },
            select: {
              id: true,
              loanId: true,
              numeroPago: true,
              montoEsperado: true,
              montoPagado: true,
              estado: true,
              fechaVencimiento: true,
              payments: {
                where:  { canceledAt: null },
                select: { monto: true, fechaHora: true },
              },
              loan: {
                select: {
                  tipo: true,
                  client: { select: { nombreCompleto: true } },
                  loanGroup: { select: { nombre: true } },
                },
              },
            },
            orderBy: [{ fechaVencimiento: 'asc' }, { id: 'asc' }],
          })
        : Promise.resolve([] as never[]),
    ])

    // Descartar rezagos cuyos loans tienen transfs PENDIENTE que
    // cubren el pendiente. Mismo criterio que /reportes/clientes-en-atraso.
    const coordLoansCubiertos = isCurrentWeek
      ? await loansCubiertosPorTransferPendientes(
          prisma,
          schedulesAtrasados,
          (s) => ({ loanId: s.loanId, pendiente: Math.max(0, Number(s.montoEsperado) - Number(s.montoPagado)) }),
        )
      : new Set<string>()
    const schedulesAtrasadosFiltrados = schedulesAtrasados.filter((s) => !coordLoansCubiertos.has(s.loanId))

    // ── Filtro opcional por día (?d=YYYY-MM-DD) ─────────────────────────
    // Filtra tanto la lista visible como el print. Si no viene o cae fuera
    // de la semana Sáb–Vie, se ignora y la vista queda "completa" — que es
    // el comportamiento por defecto que ya conocemos.
    const daysOfWeek = Array.from({ length: 7 }, (_, i) => {
      const d = new Date(saturday)
      d.setUTCDate(d.getUTCDate() + i)
      return d
    })
    const toDayKey = (d: Date) => d.toISOString().slice(0, 10)
    const validDayKeys = new Set(daysOfWeek.map(toDayKey))
    const dayFilter = searchParams?.d && validDayKeys.has(searchParams.d)
      ? searchParams.d
      : null
    const filteredSchedules = dayFilter
      ? schedules.filter((s) => toDayKey(new Date(s.fechaVencimiento)) === dayFilter)
      : schedules
    const filteredLoans = dayFilter
      ? loans.filter((l) => l.fechaDesembolso && toDayKey(new Date(l.fechaDesembolso)) === dayFilter)
      : loans

    // Los rezagos de semanas anteriores NO se filtran por día (vencieron
    // en otra semana, no caen en ningún chip de día). Se suman tal cual
    // al cálculo y a la lista. Si hay filtro de día activo, el coord
    // los sigue viendo abajo como "a cobrar hoy también porque arrastra".
    const todosSchedules = [...filteredSchedules, ...schedulesAtrasadosFiltrados]

    const { totalAPagar, totalCobrado, cobradosCount, scheduleCount: pactadosCount } = calcCobranza(todosSchedules, saturday, friday)
    const colocacion = filteredLoans.reduce((s, l) => s + Number(l.capital), 0)
    // Meta de colocación se queda sobre el pactado de la semana en curso
    // (no del rezago) — el rezago no es "nuevo pactado" para medir meta.
    const metaTarget = metaColocacion(
      calcCobranza(filteredSchedules, saturday, friday).totalAPagar,
    )
    const cobranzaPct = calcPct(totalCobrado, totalAPagar)
    const metaPct     = calcPct(colocacion, metaTarget)

    // ── Build print data ────────────────────────────────────────────────
    // montoCobrado = suma de todos los payments del schedule, capado por
    // montoEsperado. Sin importar cuándo entró el dinero — rutas mide
    // cumplimiento del ciclo semanal, no ingresos del día. La suma
    // renglón por renglón cuadra con el KPI.
    const printCobros: RutaCobroRow[] = todosSchedules.map((s) => {
      const financiado = s.estado === 'FINANCIADO'
      const paidTotal = s.payments.reduce((acc, p) => acc + Number(p.monto), 0)
      const esperado = Number(s.montoEsperado)
      const montoCobrado = financiado ? 0 : Math.min(paidTotal, esperado)
      const atrasado = new Date(s.fechaVencimiento).getTime() < saturday.getTime()
      return {
        clientNombre:  s.loan.client.nombreCompleto,
        tipo:          s.loan.tipo,
        numeroPago:    s.numeroPago,
        fechaVencimiento: new Date(s.fechaVencimiento).toISOString(),
        montoEsperado: esperado,
        montoCobrado,
        estado:        s.estado,
        financiado,
        atrasado,
        nombreGrupo:   s.loan.loanGroup?.nombre ?? null,
      }
    })
    const printColocaciones: RutaColocacionRow[] = filteredLoans.map((l) => ({
      clientNombre: l.client.nombreCompleto,
      tipo:         l.tipo,
      esRenovacion: !!l.loanOriginalId,
      capital:      Number(l.capital),
    }))

    // En drill-down el "atrás" vuelve al resumen de la semana (sin ?u),
    // no al listado de semanas, para que el Gerente/Director no pierda
    // el contexto de la semana que estaba revisando.
    const backHref = isDrillDown ? `/rutas/${params.semana}` : '/rutas'

    return (
      <div className="p-6 max-w-3xl mx-auto space-y-6">
        {/* Header */}
        <div className="flex items-center gap-3">
          <Button asChild variant="ghost" size="icon">
            <Link href={backHref}><ArrowLeft className="h-4 w-4" /></Link>
          </Button>
          <div>
            <div className="flex items-center gap-2">
              <h1 className="text-xl font-bold text-gray-900">
                {isDrillDown ? `Ruta — ${targetUserName}` : 'Ruta semanal'}
              </h1>
              {isCurrentWeek && (
                <span className="text-[10px] font-bold uppercase tracking-wide bg-primary-100 text-primary-700 px-2 py-0.5 rounded-full">
                  En curso
                </span>
              )}
            </div>
            <p className="text-sm text-muted-foreground">{weekLabel}</p>
          </div>
        </div>

        {/* KPI top section */}
        <div className="flex flex-col sm:flex-row gap-4">
          <KpiCard
            label="Cobranza Efectiva"
            sublabel={`${cobradosCount} cobrados de ${pactadosCount} pactados`}
            pctValue={cobranzaPct}
            actual={totalCobrado}
            target={totalAPagar}
            type="cobranza"
          />
          <KpiCard
            label="Meta de Colocación"
            sublabel="70% del total pactado"
            pctValue={metaPct}
            actual={colocacion}
            target={metaTarget}
            type="meta"
          />
        </div>

        {/* Day filter chips — opcional */}
        {schedules.length > 0 && (
          <DayFilterChips
            dias={daysOfWeek}
            active={dayFilter}
            basePath={`/rutas/${params.semana}`}
            preserveU={isDrillDown ? targetUserId : null}
          />
        )}

        {/* Schedule list — con filtro Todos/Pendientes/Pagados/Pre-pagados
            y print del subset seleccionado (la sección de colocación queda
            aparte porque no se filtra por cobro). */}
        <CobrosFilterableSection
          weekLabel={
            dayFilter
              ? `${weekLabel} · ${DIAS_ES_LARGOS[new Date(dayFilter + 'T00:00:00Z').getUTCDay()]} ${dayFilter.split('-').reverse().join('/')}`
              : weekLabel
          }
          scopeLabel={targetUserName}
          cobros={printCobros}
          colocaciones={printColocaciones}
          colocacionTotal={colocacion}
          metaTarget={metaTarget}
          metaPct={metaPct}
          headerLabel={dayFilter ? 'Cobros del día' : 'Cobros de la semana'}
          totalAPagarReal={totalAPagar}
          totalCobradoReal={totalCobrado}
          cobranzaPctReal={cobranzaPct}
        />

        {/* Colocación list */}
        <div>
          <h2 className="text-base font-semibold text-gray-900 flex items-center gap-2 mb-3">
            <Target className="h-4 w-4 text-primary-600" />
            {dayFilter ? 'Colocación del día' : 'Colocación de la semana'}
            {filteredLoans.length > 0 && (
              <span className="text-sm font-normal text-muted-foreground">
                ({filteredLoans.length} crédito{filteredLoans.length !== 1 ? 's' : ''} · {formatMoney(colocacion)})
              </span>
            )}
          </h2>
          {filteredLoans.length === 0 ? (
            <p className="text-sm text-muted-foreground py-6 text-center border rounded-lg">
              {dayFilter ? 'Sin créditos colocados este día' : 'Sin créditos colocados esta semana'}
            </p>
          ) : (
            <div className="glass-hover-card border rounded-xl overflow-hidden divide-y">
              {filteredLoans.map((l) => (
                <div key={l.id} className="flex items-center gap-3 px-4 py-3 text-sm">
                  <CheckCircle2 className="h-4 w-4 text-indigo-500 shrink-0" />
                  <span className="flex-1 min-w-0 truncate font-medium">{l.client.nombreCompleto}</span>
                  <Badge variant="outline" className="text-xs shrink-0">{TIPO_LABEL[l.tipo] ?? l.tipo}</Badge>
                  <Badge
                    variant="outline"
                    className={`text-xs shrink-0 ${l.loanOriginalId ? 'border-violet-400 text-violet-700 bg-violet-50' : 'border-green-400 text-green-700 bg-green-50'}`}
                  >
                    {l.loanOriginalId ? 'Renovación' : 'Nuevo'}
                  </Badge>
                  <span className="font-semibold w-24 text-right shrink-0">{formatMoney(Number(l.capital))}</span>
                </div>
              ))}
            </div>
          )}
          {metaTarget > 0 && (
            <p className="text-xs text-muted-foreground mt-2 text-right">
              Meta: {formatMoney(metaTarget)} ({formatMoney(totalAPagar)} × 70%)
            </p>
          )}
        </div>

        {/* El botón imprimir vive dentro de CobrosFilterableSection y
            respeta el filtro activo (Todos / Pendientes / Pagados /
            Pre-pagados). */}
      </div>
    )
  }

  // ── GERENTE / GERENTE_ZONAL view (y observadora por sucursal) ────────
  if (isGerente) {
    // Modo cartera por jerarquía (p.ej. Adriana que supervisa solo a
    // Abraham): el conjunto de coordinadores visibles no sale de la
    // zona, sale de `gerenteId → self`. Así no vemos a los demás
    // coords de la misma sucursal.
    const esJerarquia = !!session.user.carteraPorJerarquia
    const subordinadosIds = session.user.subordinadosIds ?? []

    // Para observadoras por sucursal (MC con bancaViewerBranchId), el
    // scope es la sucursal observada. Para GERENTE normal en modo
    // zonal, su zona o branchId individual.
    const branchIds = isViewerSucursal && viewerBranchId
      ? [viewerBranchId]
      : (session.user.zonaBranchIds as string[] | null)?.length
        ? (session.user.zonaBranchIds as string[])
        : branchId ? [branchId] : []

    // 1. Get users in scope — traemos también branchId + nombre
    //    de sucursal para agrupar en la UI (GZ con varias sucursales
    //    quiere ver sus coord separados por sucursal, no en lista plana).
    const usuariosWhere: Record<string, unknown> = {
      companyId: companyId!,
      rol: { in: ['COORDINADOR', 'COBRADOR', 'GERENTE', 'GERENTE_ZONAL'] },
      activo: true,
    }
    if (esJerarquia) {
      // Solo él + sus subordinados por jerarquía.
      usuariosWhere.id = { in: [userId, ...subordinadosIds] }
    } else {
      usuariosWhere.branchId = { in: branchIds }
    }
    const usuarios = await prisma.user.findMany({
      where: usuariosWhere,
      select: {
        id: true, nombre: true, rol: true, fotoPerfilUrl: true,
        branchId: true,
        branch:   { select: { nombre: true } },
      },
      orderBy: { nombre: 'asc' },
    })

    // Include gerente themselves if not already in list
    const allUsers = [...usuarios]
    if (!allUsers.find((u) => u.id === userId)) {
      const me = await prisma.user.findUnique({
        where: { id: userId },
        select: {
          id: true, nombre: true, rol: true, fotoPerfilUrl: true,
          branchId: true,
          branch:   { select: { nombre: true } },
        },
      })
      if (me) allUsers.unshift(me)
    }
    const allIds = allUsers.map((u) => u.id)

    // Catálogo de sucursales del GZ (para agrupar más abajo)
    const branchCatalog = await prisma.branch.findMany({
      where:  { id: { in: branchIds } },
      select: { id: true, nombre: true },
      orderBy:{ nombre: 'asc' },
    })

    // 2. Fetch schedule and loan data for those users
    const [wSchedulesSemana, wLoans, wSchedulesRezagoGZ] = await Promise.all([
      prisma.paymentSchedule.findMany({
        where: {
          fechaVencimiento: { gte: saturday, lte: friday },
          loan: {
            cobradorId: { in: allIds },
            companyId: companyId!,
            estado: { in: ['ACTIVE', 'LIQUIDATED', 'DEFAULTED'] },
          },
        },
        select: {
          montoEsperado: true,
          montoPagado: true,
          estado: true,
          fechaVencimiento: true,
          payments: {
            where:  { canceledAt: null },
            select: { monto: true, fechaHora: true },
          },
          loan: {
            select: {
              cobradorId: true,
              client: { select: { heredadoDeId: true } },
            },
          },
        },
      }),
      prisma.loan.findMany({
        where: {
          cobradorId: { in: allIds },
          companyId: companyId!,
          estado: { in: ['ACTIVE', 'LIQUIDATED'] },
          fechaDesembolso: { gte: saturday, lte: friday },
          AND: [loanNotDeletedWhere],
        },
        select: {
          capital: true,
          cobradorId: true,
          client: { select: { heredadoDeId: true } },
        },
      }),
      // Rezagos válidos (solo semana en curso), mismos filtros que el
      // reporte "Clientes en atraso".
      isCurrentWeek
        ? prisma.paymentSchedule.findMany({
            where: {
              fechaVencimiento: { lt: saturday },
              estado: { in: ['PENDING' as const, 'OVERDUE' as const, 'PARTIAL' as const] },
              loan: {
                cobradorId: { in: allIds },
                companyId: companyId!,
                ...rezagoLoanFilter(saturday),
              },
            },
            select: {
              loanId: true,
              montoEsperado: true,
              montoPagado: true,
              estado: true,
              fechaVencimiento: true,
              payments: {
                where:  { canceledAt: null },
                select: { monto: true, fechaHora: true },
              },
              loan: {
                select: {
                  cobradorId: true,
                  client: { select: { heredadoDeId: true } },
                },
              },
            },
          })
        : Promise.resolve([] as never[]),
    ])
    // Excluir rezagos de loans cuyas transfs PENDIENTE cubren todo.
    const gzLoansCubiertos = isCurrentWeek
      ? await loansCubiertosPorTransferPendientes(
          prisma,
          wSchedulesRezagoGZ,
          (s) => ({ loanId: s.loanId, pendiente: Math.max(0, Number(s.montoEsperado) - Number(s.montoPagado)) }),
        )
      : new Set<string>()
    const wSchedulesRezagoGZFiltrados = wSchedulesRezagoGZ.filter((s) => !gzLoansCubiertos.has(s.loanId))
    const wSchedules = [...wSchedulesSemana, ...wSchedulesRezagoGZFiltrados]

    // Aggregate stats per cobrador
    const ROL_LABEL_MAP: Record<string, string> = {
      COORDINADOR: 'Coordinador', COBRADOR: 'Cobrador',
      GERENTE: 'Gerente', GERENTE_ZONAL: 'Gerente Zonal',
    }

    const stats = allUsers.map((u) => {
      // Para los gerentes sin cartera propia su tarjeta refleja el total de
      // toda la sucursal (todos los wSchedules / wLoans de la vista del
      // gerente, que ya está acotada al alcance del logueado).
      const aggregator = GERENTES_AGREGADOS_POR_SUCURSAL.has(u.id)
      const uSched  = aggregator ? wSchedules : wSchedules.filter((s) => s.loan.cobradorId === u.id)
      const uLoans  = aggregator ? wLoans     : wLoans.filter((l) => l.cobradorId === u.id)

      // Partición: cliente heredado (heredadoDeId != null) vs propio.
      // Los gerentes-agregadores no distinguen — su vista sigue mostrando
      // el total de la sucursal en una sola sección.
      const isHeredado = (x: { loan?: { client: { heredadoDeId: string | null } }; client?: { heredadoDeId: string | null } }) =>
        Boolean((x.loan?.client ?? x.client!)?.heredadoDeId)

      const propiaSched = aggregator ? uSched : uSched.filter((s) => !isHeredado(s))
      const propiaLoans = aggregator ? uLoans : uLoans.filter((l) => !isHeredado(l))
      const heredSched  = aggregator ? [] : uSched.filter((s) => isHeredado(s))
      const heredLoans  = aggregator ? [] : uLoans.filter((l) => isHeredado(l))

      const propia = buildPairStats(propiaSched, propiaLoans, saturday, friday)
      const hered  = buildPairStats(heredSched,  heredLoans,  saturday, friday)
      const hayHered = !aggregator && (heredSched.length > 0 || heredLoans.length > 0)

      return {
        id: u.id,
        nombre: u.nombre,
        rolLabel: ROL_LABEL_MAP[u.rol] ?? u.rol,
        fotoUrl: u.fotoPerfilUrl ?? null,
        branchId:     u.branchId,
        branchNombre: u.branch?.nombre ?? null,
        // Totales combinados para encabezado + agregado de sucursal.
        totalAPagar: propia.totalAPagar + hered.totalAPagar,
        totalCobrado: propia.totalCobrado + hered.totalCobrado,
        cobradosCount: propia.cobradosCount + hered.cobradosCount,
        colocacion: propia.colocacion + hered.colocacion,
        metaTarget: propia.metaTarget + hered.metaTarget,
        cobranzaPct: calcPct(propia.totalCobrado + hered.totalCobrado, propia.totalAPagar + hered.totalAPagar),
        metaPct:     calcPct(propia.colocacion + hered.colocacion,       propia.metaTarget + hered.metaTarget),
        scheduleCount: propia.scheduleCount + hered.scheduleCount,
        propia,
        heredada: hayHered ? hered : null,
      }
    })

    // Agrupar por sucursal — solo cuando el GZ cubre más de una.
    type StatRow = (typeof stats)[number]
    const porSucursal = new Map<string, { branchId: string; branchNombre: string; items: StatRow[] }>()
    for (const s of stats) {
      if (!s.branchId) continue
      const prev = porSucursal.get(s.branchId) ?? {
        branchId:     s.branchId,
        branchNombre: s.branchNombre ?? branchCatalog.find((b) => b.id === s.branchId)?.nombre ?? '—',
        items:        [],
      }
      prev.items.push(s)
      porSucursal.set(s.branchId, prev)
    }
    // Sucursales que no tienen coord pero deben aparecer vacías igual
    for (const b of branchCatalog) {
      if (!porSucursal.has(b.id)) {
        porSucursal.set(b.id, { branchId: b.id, branchNombre: b.nombre, items: [] })
      }
    }
    const sucursalesOrdenadas = Array.from(porSucursal.values())
      .sort((a, b) => a.branchNombre.localeCompare(b.branchNombre))
    const mostrarAgrupado = sucursalesOrdenadas.length > 1

    // Total de la sucursal — calculado directamente sobre wSchedules/wLoans
    // (no sumando las tarjetas) porque la tarjeta del gerente sin cartera
    // propia ya contiene el total y duplicaría si se sumara.
    const {
      totalAPagar: aggAPagar,
      totalCobrado: aggCobrado,
      cobradosCount: aggCobradosCount,
    } = calcCobranza(wSchedules, saturday, friday)
    const aggColocacion = wLoans.reduce((s, l) => s + Number(l.capital), 0)
    const aggMeta      = metaColocacion(aggAPagar)
    const aggCobranzaPct = calcPct(aggCobrado, aggAPagar)
    const aggMetaPct     = calcPct(aggColocacion, aggMeta)
    const aggSchedCount = wSchedules.length

    return (
      <div className="p-6 max-w-3xl mx-auto space-y-6">
        <div className="flex items-center gap-3">
          <Button asChild variant="ghost" size="icon">
            <Link href="/rutas"><ArrowLeft className="h-4 w-4" /></Link>
          </Button>
          <div>
            <div className="flex items-center gap-2">
              <h1 className="text-xl font-bold text-gray-900">Ruta semanal — Mi sucursal</h1>
              {isCurrentWeek && (
                <span className="text-[10px] font-bold uppercase tracking-wide bg-primary-100 text-primary-700 px-2 py-0.5 rounded-full">
                  En curso
                </span>
              )}
            </div>
            <p className="text-sm text-muted-foreground">{weekLabel}</p>
          </div>
        </div>

        <div className="flex flex-col sm:flex-row gap-4">
          <KpiCard
            label="Cobranza Efectiva"
            sublabel={`${aggCobradosCount} cobrados de ${aggSchedCount} pactados`}
            pctValue={aggCobranzaPct}
            actual={aggCobrado}
            target={aggAPagar}
            type="cobranza"
          />
          <KpiCard
            label="Meta de Colocación"
            sublabel="70% del total pactado"
            pctValue={aggMetaPct}
            actual={aggColocacion}
            target={aggMeta}
            type="meta"
          />
        </div>

        <div>
          {/* Cards clickables — navegan al detalle del coordinador con
              ?u=<userId>. Desde ahí el Gerente puede imprimir la lista
              detallada por cliente (la misma que ve el coordinador). */}
          {!mostrarAgrupado ? (
            <>
              <h2 className="text-base font-semibold text-gray-900 mb-3">Coordinadores ({stats.length})</h2>
              <div className="space-y-3">
                {stats.map((s) => (
                  <Link
                    key={s.id}
                    href={`/rutas/${params.semana}?u=${s.id}`}
                    className="block rounded-xl hover:shadow-md hover:border-primary-300 transition-all"
                  >
                    <CobradorCard {...s} />
                  </Link>
                ))}
              </div>
            </>
          ) : (
            <div className="space-y-6">
              {sucursalesOrdenadas.map((suc) => (
                <section key={suc.branchId} className="space-y-3">
                  <div className="flex items-end justify-between flex-wrap gap-2 border-b border-border/40 pb-2">
                    <h2 className="text-base font-semibold text-gray-900 flex items-center gap-2">
                      <Building2 className="h-4 w-4 text-muted-foreground" />
                      {suc.branchNombre}
                    </h2>
                    <span className="text-xs text-muted-foreground">
                      {suc.items.length} coord{suc.items.length === 1 ? '' : 'inadores'}
                    </span>
                  </div>
                  {suc.items.length === 0 ? (
                    <p className="text-sm text-muted-foreground italic py-2">Sin coordinadores activos esta semana.</p>
                  ) : (
                    <div className="space-y-3">
                      {suc.items.map((s) => (
                        <Link
                          key={s.id}
                          href={`/rutas/${params.semana}?u=${s.id}`}
                          className="block rounded-xl hover:shadow-md hover:border-primary-300 transition-all"
                        >
                          <CobradorCard {...s} />
                        </Link>
                      ))}
                    </div>
                  )}
                </section>
              ))}
            </div>
          )}
        </div>

        {/* El imprimir agregado se removió a propósito: no servía de nada
            (era solo el resumen de coordinadores). El print útil vive
            dentro del detalle de cada coordinador (click en una card → ?u=). */}
      </div>
    )
  }

  // ── DIRECTOR GENERAL / DIRECTOR_COMERCIAL / SUPER_ADMIN view ──────────
  if (isDG) {
    const [allUsuarios, branches] = await Promise.all([
      prisma.user.findMany({
        where: {
          companyId: companyId!,
          rol: { in: ['COORDINADOR', 'COBRADOR', 'GERENTE', 'GERENTE_ZONAL'] },
          activo: true,
        },
        // zonaBranchIds nos sirve para gerentes que cubren varias sucursales
        // (ej. Héctor: Toluca + San Mateo Atenco) — su tarjeta debe agregar
        // TODAS sus sucursales, no sólo la "principal" de `branchId`.
        select: { id: true, nombre: true, rol: true, branchId: true, zonaBranchIds: true, fotoPerfilUrl: true },
        orderBy: { nombre: 'asc' },
      }),
      prisma.branch.findMany({
        where: { companyId: companyId! },
        select: { id: true, nombre: true },
        orderBy: { nombre: 'asc' },
      }),
    ])

    const allIds = allUsuarios.map((u) => u.id)

    const [wSchedulesSemanaDG, wLoans, wSchedulesRezagoDG] = await Promise.all([
      prisma.paymentSchedule.findMany({
        where: {
          fechaVencimiento: { gte: saturday, lte: friday },
          loan: {
            cobradorId: { in: allIds },
            companyId: companyId!,
            estado: { in: ['ACTIVE', 'LIQUIDATED', 'DEFAULTED'] },
          },
        },
        select: {
          montoEsperado: true,
          montoPagado: true,
          estado: true,
          fechaVencimiento: true,
          payments: {
            where:  { canceledAt: null },
            select: { monto: true, fechaHora: true },
          },
          loan: {
            select: {
              cobradorId: true,
              branchId: true,
              client: { select: { heredadoDeId: true } },
            },
          },
        },
      }),
      prisma.loan.findMany({
        where: {
          cobradorId: { in: allIds },
          companyId: companyId!,
          estado: { in: ['ACTIVE', 'LIQUIDATED'] },
          fechaDesembolso: { gte: saturday, lte: friday },
          AND: [loanNotDeletedWhere],
        },
        select: {
          capital: true,
          cobradorId: true,
          branchId: true,
          client: { select: { heredadoDeId: true } },
        },
      }),
      // Rezagos válidos (semana en curso) — mismos filtros que el
      // reporte "Clientes en atraso".
      isCurrentWeek
        ? prisma.paymentSchedule.findMany({
            where: {
              fechaVencimiento: { lt: saturday },
              estado: { in: ['PENDING' as const, 'OVERDUE' as const, 'PARTIAL' as const] },
              loan: {
                cobradorId: { in: allIds },
                companyId: companyId!,
                ...rezagoLoanFilter(saturday),
              },
            },
            select: {
              loanId: true,
              montoEsperado: true,
              montoPagado: true,
              estado: true,
              fechaVencimiento: true,
              payments: {
                where:  { canceledAt: null },
                select: { monto: true, fechaHora: true },
              },
              loan: {
                select: {
                  cobradorId: true,
                  branchId: true,
                  client: { select: { heredadoDeId: true } },
                },
              },
            },
          })
        : Promise.resolve([] as never[]),
    ])
    // Excluir rezagos de loans cuyas transfs PENDIENTE cubren todo.
    const dgLoansCubiertos = isCurrentWeek
      ? await loansCubiertosPorTransferPendientes(
          prisma,
          wSchedulesRezagoDG,
          (s) => ({ loanId: s.loanId, pendiente: Math.max(0, Number(s.montoEsperado) - Number(s.montoPagado)) }),
        )
      : new Set<string>()
    const wSchedulesRezagoDGFiltrados = wSchedulesRezagoDG.filter((s) => !dgLoansCubiertos.has(s.loanId))
    const wSchedules = [...wSchedulesSemanaDG, ...wSchedulesRezagoDGFiltrados]

    const ROL_LABEL_MAP: Record<string, string> = {
      COORDINADOR: 'Coordinador', COBRADOR: 'Cobrador',
      GERENTE: 'Gerente', GERENTE_ZONAL: 'Gerente Zonal',
    }

    // Per-user stats
    const userStats = allUsuarios.map((u) => {
      // Para los gerentes sin cartera propia la tarjeta refleja TODA(S)
      // su(s) sucursal(es). Si tiene zonaBranchIds (varias sucursales),
      // agregamos todas (caso Héctor: Toluca + San Mateo Atenco). Si sólo
      // tiene branchId, agregamos esa única.
      const aggregatorBranchIds = (() => {
        if (!GERENTES_AGREGADOS_POR_SUCURSAL.has(u.id)) return null
        const zona = Array.isArray(u.zonaBranchIds) ? (u.zonaBranchIds as string[]) : []
        if (zona.length > 0) return zona
        return u.branchId ? [u.branchId] : null
      })()
      const aggregator = !!aggregatorBranchIds
      const uSched = aggregator
        ? wSchedules.filter((s) => aggregatorBranchIds!.includes(s.loan.branchId))
        : wSchedules.filter((s) => s.loan.cobradorId === u.id)
      const uLoans = aggregator
        ? wLoans.filter((l) => aggregatorBranchIds!.includes(l.branchId))
        : wLoans.filter((l) => l.cobradorId === u.id)

      const isHeredado = (x: { loan?: { client: { heredadoDeId: string | null } }; client?: { heredadoDeId: string | null } }) =>
        Boolean((x.loan?.client ?? x.client!)?.heredadoDeId)
      const propiaSched = aggregator ? uSched : uSched.filter((s) => !isHeredado(s))
      const propiaLoans = aggregator ? uLoans : uLoans.filter((l) => !isHeredado(l))
      const heredSched  = aggregator ? [] : uSched.filter((s) => isHeredado(s))
      const heredLoans  = aggregator ? [] : uLoans.filter((l) => isHeredado(l))
      const propia = buildPairStats(propiaSched, propiaLoans, saturday, friday)
      const hered  = buildPairStats(heredSched,  heredLoans,  saturday, friday)
      const hayHered = !aggregator && (heredSched.length > 0 || heredLoans.length > 0)

      return {
        id: u.id,
        nombre: u.nombre,
        rolLabel: ROL_LABEL_MAP[u.rol] ?? u.rol,
        fotoUrl: u.fotoPerfilUrl ?? null,
        branchId: u.branchId ?? '',
        aggregator,
        totalAPagar: propia.totalAPagar + hered.totalAPagar,
        totalCobrado: propia.totalCobrado + hered.totalCobrado,
        cobradosCount: propia.cobradosCount + hered.cobradosCount,
        colocacion: propia.colocacion + hered.colocacion,
        metaTarget: propia.metaTarget + hered.metaTarget,
        cobranzaPct: calcPct(propia.totalCobrado + hered.totalCobrado, propia.totalAPagar + hered.totalAPagar),
        metaPct:     calcPct(propia.colocacion + hered.colocacion,       propia.metaTarget + hered.metaTarget),
        scheduleCount: propia.scheduleCount + hered.scheduleCount,
        propia,
        heredada: hayHered ? hered : null,
      }
    })

    // Total empresa — derivado directo del set completo, no de sumar
    // tarjetas (las tarjetas-agregadoras duplicarían si se sumaran).
    const {
      totalAPagar: aggAPagar,
      totalCobrado: aggCobrado,
      cobradosCount: aggCobradosCount,
    } = calcCobranza(wSchedules, saturday, friday)
    const aggColocacion = wLoans.reduce((s, l) => s + Number(l.capital), 0)
    const aggMeta       = metaColocacion(aggAPagar)
    const aggCobranzaPct = calcPct(aggCobrado, aggAPagar)
    const aggMetaPct     = calcPct(aggColocacion, aggMeta)
    const aggSchedCount = wSchedules.length

    return (
      <div className="p-6 max-w-4xl mx-auto space-y-6">
        <div className="flex items-center gap-3">
          <Button asChild variant="ghost" size="icon">
            <Link href="/rutas"><ArrowLeft className="h-4 w-4" /></Link>
          </Button>
          <div>
            <div className="flex items-center gap-2">
              <h1 className="text-xl font-bold text-gray-900">Ruta semanal — Todas las sucursales</h1>
              {isCurrentWeek && (
                <span className="text-[10px] font-bold uppercase tracking-wide bg-primary-100 text-primary-700 px-2 py-0.5 rounded-full">
                  En curso
                </span>
              )}
            </div>
            <p className="text-sm text-muted-foreground">{weekLabel}</p>
          </div>
        </div>

        {/* Global KPIs */}
        <div className="flex flex-col sm:flex-row gap-4">
          <KpiCard
            label="Cobranza Efectiva"
            sublabel={`${aggCobradosCount} cobrados de ${aggSchedCount} pactados`}
            pctValue={aggCobranzaPct}
            actual={aggCobrado}
            target={aggAPagar}
            type="cobranza"
          />
          <KpiCard
            label="Meta de Colocación"
            sublabel="70% del total pactado"
            pctValue={aggMetaPct}
            actual={aggColocacion}
            target={aggMeta}
            type="meta"
          />
        </div>

        {/* Per-branch sections */}
        {branches.map((branch) => {
          const branchUsers = userStats.filter((u) => u.branchId === branch.id)
          if (branchUsers.length === 0) return null

          // Las tarjetas-agregadoras (gerentes sin cartera propia) ya
          // contienen el total de la sucursal — excluirlas del reduce
          // evita el doble conteo en el encabezado.
          const branchUsersForSum = branchUsers.filter((u) => !u.aggregator)
          const bAPagar     = branchUsersForSum.reduce((s, x) => s + x.totalAPagar, 0)
          const bCobrado    = branchUsersForSum.reduce((s, x) => s + x.totalCobrado, 0)
          const bColocacion = branchUsersForSum.reduce((s, x) => s + x.colocacion, 0)
          const bMeta       = bAPagar * 0.7
          const bCobranzaPct = calcPct(bCobrado, bAPagar)
          const bMetaPct     = calcPct(bColocacion, bMeta)

          return (
            <div key={branch.id} className="space-y-3">
              <div className="flex items-center gap-2 pb-1 border-b">
                <Building2 className="h-4 w-4 text-muted-foreground" />
                <h2 className="text-base font-semibold text-gray-900">{branch.nombre}</h2>
                {bAPagar > 0 ? (
                  <span className="text-xs text-muted-foreground ml-auto">
                    Cobranza {bCobranzaPct}% · Colocación {bMetaPct}%
                  </span>
                ) : bColocacion > 0 && (
                  <span className="text-xs text-muted-foreground ml-auto">
                    <span className="font-semibold text-emerald-600">{formatMoney(bColocacion)}</span> colocados · sin meta esta semana
                  </span>
                )}
              </div>
              {/* Layout:
                  - Sin ningún heredado en la sucursal → grid regular 2
                    cols (cards fluyen normalmente).
                  - Con al menos uno heredado → masonry manual: cortas
                    apiladas a la izq, heredadas apiladas a la der. Así
                    una card alta no deja hueco al lado de otras cortas.
                  Móvil siempre en una sola columna. */}
              {branchUsers.some((u) => u.heredada) ? (
                <div className="grid grid-cols-1 md:grid-cols-2 gap-3 items-start">
                  <div className="space-y-3">
                    {branchUsers.filter((u) => !u.heredada).map((u) => (
                      <Link
                        key={u.id}
                        href={`/rutas/${params.semana}?u=${u.id}`}
                        className="block rounded-xl hover:shadow-md hover:border-primary-300 transition-all"
                      >
                        <CobradorCard {...u} />
                      </Link>
                    ))}
                  </div>
                  <div className="space-y-3">
                    {branchUsers.filter((u) => u.heredada).map((u) => (
                      <Link
                        key={u.id}
                        href={`/rutas/${params.semana}?u=${u.id}`}
                        className="block rounded-xl hover:shadow-md hover:border-primary-300 transition-all"
                      >
                        <CobradorCard {...u} />
                      </Link>
                    ))}
                  </div>
                </div>
              ) : (
                <div className="grid grid-cols-1 md:grid-cols-2 gap-3">
                  {branchUsers.map((u) => (
                    <Link
                      key={u.id}
                      href={`/rutas/${params.semana}?u=${u.id}`}
                      className="block rounded-xl hover:shadow-md hover:border-primary-300 transition-all"
                    >
                      <CobradorCard {...u} />
                    </Link>
                  ))}
                </div>
              )}
            </div>
          )
        })}

        {/* Users with no branch assigned */}
        {(() => {
          const noBranch = userStats.filter((u) => !u.branchId || !branches.find((b) => b.id === u.branchId))
          if (noBranch.length === 0) return null
          return (
            <div className="space-y-3">
              <div className="flex items-center gap-2 pb-1 border-b">
                <Building2 className="h-4 w-4 text-muted-foreground" />
                <h2 className="text-base font-semibold text-gray-900">Sin sucursal asignada</h2>
              </div>
              {noBranch.some((u) => u.heredada) ? (
                <div className="grid grid-cols-1 md:grid-cols-2 gap-3 items-start">
                  <div className="space-y-3">
                    {noBranch.filter((u) => !u.heredada).map((u) => (
                      <Link
                        key={u.id}
                        href={`/rutas/${params.semana}?u=${u.id}`}
                        className="block rounded-xl hover:shadow-md hover:border-primary-300 transition-all"
                      >
                        <CobradorCard {...u} />
                      </Link>
                    ))}
                  </div>
                  <div className="space-y-3">
                    {noBranch.filter((u) => u.heredada).map((u) => (
                      <Link
                        key={u.id}
                        href={`/rutas/${params.semana}?u=${u.id}`}
                        className="block rounded-xl hover:shadow-md hover:border-primary-300 transition-all"
                      >
                        <CobradorCard {...u} />
                      </Link>
                    ))}
                  </div>
                </div>
              ) : (
                <div className="grid grid-cols-1 md:grid-cols-2 gap-3">
                  {noBranch.map((u) => (
                    <Link
                      key={u.id}
                      href={`/rutas/${params.semana}?u=${u.id}`}
                      className="block rounded-xl hover:shadow-md hover:border-primary-300 transition-all"
                    >
                      <CobradorCard {...u} />
                    </Link>
                  ))}
                </div>
              )}
            </div>
          )
        })()}

        {/* El imprimir agregado de "todas las sucursales" se removió a
            propósito: era solo un resumen sin detalle por cliente. El
            print útil vive dentro del detalle de cada coordinador
            (click en una card → ?u=<userId>). */}
      </div>
    )
  }

  return null
}
