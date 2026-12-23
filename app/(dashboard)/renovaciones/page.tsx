export const dynamic = 'force-dynamic'

import Link from 'next/link'
import { redirect } from 'next/navigation'
import { getSession } from '@/lib/session'
import { prisma } from '@/lib/prisma'
import { Card } from '@/components/ui/card'
import { formatMoney, formatDate } from '@/lib/utils'
import { Zap, RefreshCcw, Sparkles, Users, Building2, User as UserIcon, ChevronDown, Clock, AlertTriangle, History } from 'lucide-react'
import { loanNotDeletedWhere } from '@/lib/access'
import { inicioSemanaMk } from '@/lib/timezone'
import { SucursalChips } from './SucursalChips'
import { AsesorFilter } from './AsesorFilter'
import { MoraFilter } from './MoraFilter'
import { getScoreFromOverdue } from '@/lib/score-calculator'
import { isOverdue } from '@/lib/schedule'

const UMBRAL_POR_TIPO: Record<string, number> = {
  INDIVIDUAL: 10,
  SOLIDARIO:  7,
  AGIL:       20,
}

const LABEL_TIPO: Record<string, string> = {
  INDIVIDUAL: 'Individual',
  SOLIDARIO:  'Solidario',
  AGIL:       'Ágil',
  FIDUCIARIO: 'Fiduciario',
}

// Badge basado en el score VISUAL del cliente (getScoreFromOverdue):
//   500 "Al Corriente" verde (0 vencidos)
//   350 "Con Atrasos"  amarillo (1-2 vencidos)
//   150 "Atrasos Graves" rojo (3+ vencidos)
function scoreBadgeByOverdue(overdueCount: number): { className: string; label: string; value: number } {
  const info = getScoreFromOverdue(overdueCount)
  const className =
    info.nivel === 'BUEN_CLIENTE' ? 'bg-emerald-500/15 text-emerald-300 border-emerald-500/40' :
    info.nivel === 'REGULAR'      ? 'bg-amber-500/15 text-amber-300 border-amber-500/40' :
                                    'bg-rose-500/15 text-rose-300 border-rose-500/40'
  return { className, label: info.label, value: info.score }
}

function diasSinColor(dias: number): string {
  if (dias <= 14) return 'text-emerald-400'
  if (dias <= 30) return 'text-amber-400'
  return 'text-rose-400'
}

/**
 * Celda de la columna "Mora" en Renovación anticipada y Próximos.
 * - Sin mora: guión gris.
 * - Con mora: días en rojo/ámbar según severidad + # de cuotas vencidas
 *   como subtítulo. El tooltip explica "desde cuota vencida más antigua".
 */
function MoraCell({ dias, cuotas }: { dias: number | null; cuotas: number }) {
  if (dias === null) {
    return <span className="text-muted-foreground text-xs">—</span>
  }
  const color = dias >= 30 ? 'text-rose-400' : dias >= 7 ? 'text-amber-400' : 'text-amber-300'
  return (
    <div className="inline-flex flex-col items-center leading-tight" title="Días desde la cuota vencida más antigua">
      <span className={`font-semibold tabular-nums ${color}`}>{dias} d</span>
      <span className="text-[10px] text-muted-foreground tabular-nums">
        {cuotas} cuota{cuotas === 1 ? '' : 's'}
      </span>
    </div>
  )
}

type GrupoCoord<T> = {
  cobradorId:     string
  cobradorNombre: string
  rows:           T[]
}

type GrupoSucursal<T> = {
  branchId:     string
  branchNombre: string
  totalRows:    number
  coords:       GrupoCoord<T>[]
}

function agrupar<T extends { branchId: string; branchNombre: string; cobradorId: string; cobradorNombre: string }>(
  rows: T[],
): GrupoSucursal<T>[] {
  const porBranch = new Map<string, Map<string, GrupoCoord<T>>>()
  const branchNombres = new Map<string, string>()
  for (const r of rows) {
    branchNombres.set(r.branchId, r.branchNombre)
    const coords = porBranch.get(r.branchId) ?? new Map<string, GrupoCoord<T>>()
    const cob = coords.get(r.cobradorId) ?? { cobradorId: r.cobradorId, cobradorNombre: r.cobradorNombre, rows: [] }
    cob.rows.push(r)
    coords.set(r.cobradorId, cob)
    porBranch.set(r.branchId, coords)
  }
  return Array.from(porBranch.entries())
    .map(([branchId, coords]) => {
      const coordArr = Array.from(coords.values())
        .sort((a, b) => b.rows.length - a.rows.length || a.cobradorNombre.localeCompare(b.cobradorNombre))
      const total = coordArr.reduce((s, c) => s + c.rows.length, 0)
      return {
        branchId,
        branchNombre: branchNombres.get(branchId) ?? '—',
        totalRows: total,
        coords: coordArr,
      }
    })
    .sort((a, b) => b.totalRows - a.totalRows || a.branchNombre.localeCompare(b.branchNombre))
}

// Slug para anchors — sin tildes ni espacios para document.getElementById.
function slug(nombre: string): string {
  return nombre.toLowerCase().normalize('NFD').replace(/[̀-ͯ]/g, '').replace(/[^a-z0-9]+/g, '-')
}

type MoraFiltro = 'todos' | 'al_corriente' | 'con_mora'

export default async function RenovacionesPage({
  searchParams,
}: {
  searchParams?: { asesor?: string; mora?: string }
}) {
  const session = await getSession()
  if (!session?.user) redirect('/login')
  const { rol, companyId } = session.user
  if (!['MESA_CONTROL', 'DIRECTOR_GENERAL', 'DIRECTOR_COMERCIAL', 'SUPER_ADMIN'].includes(rol)) {
    redirect('/dashboard')
  }
  if (!companyId) redirect('/dashboard')

  const asesorFiltro = searchParams?.asesor?.trim() || null
  const moraFiltroRaw = searchParams?.mora?.trim() ?? 'todos'
  const moraFiltro: MoraFiltro = (moraFiltroRaw === 'al_corriente' || moraFiltroRaw === 'con_mora')
    ? moraFiltroRaw
    : 'todos'

  const hoy = new Date()
  const hace7Dias = new Date(hoy.getTime() - 7 * 24 * 60 * 60 * 1000)
  const hace90Dias = new Date(hoy.getTime() - 90 * 24 * 60 * 60 * 1000)
  // Ventana máxima para "reactivaciones largas". 18 meses captura
  // clientes que todavía recuerdan al coord pero que ya se dieron de
  // baja; más atrás que eso suele ser ruido de lista.
  const hace540Dias = new Date(hoy.getTime() - 540 * 24 * 60 * 60 * 1000)
  const inicioSemMk = inicioSemanaMk(hoy)

  // ─── RENOVACIÓN ANTICIPADA + PRÓXIMOS ────────────────────────────────
  const loansActivos = await prisma.loan.findMany({
    where: {
      companyId,
      estado: 'ACTIVE',
      tipo:   { in: ['INDIVIDUAL', 'SOLIDARIO', 'AGIL'] },
      AND:    [loanNotDeletedWhere],
    },
    select: {
      id: true, tipo: true, capital: true,
      client:   { select: { id: true, nombreCompleto: true, telefono: true, score: true } },
      branch:   { select: { id: true, nombre: true } },
      cobrador: { select: { id: true, nombre: true } },
      loanGroup:{ select: { nombre: true } },
      schedule: { select: { numeroPago: true, estado: true, pagadoAt: true, fechaVencimiento: true } },
      loanRenovado: {
        where:  { estado: { in: ['PENDING_REVIEW', 'RETURNED_TO_COORDINATOR', 'PENDING_APPROVAL', 'APPROVED', 'IN_ACTIVATION', 'ACTIVE'] } },
        select: { id: true },
      },
    },
  })

  type RenovRow = {
    loanId:         string
    tipo:           string
    cliente:        string
    telefono:       string | null
    score:          number
    overdueCount:   number
    diasEnMora:     number | null  // null si está al corriente
    clientId:       string
    branchId:       string
    branchNombre:   string
    cobradorId:     string
    cobradorNombre: string
    grupoNombre:    string | null
    capital:        number
    pagados:        number
    totalCuotas:    number  // schedule.length — total del plan de pagos
    umbral:         number
    excedente:      number
    esNuevo:        boolean  // cruzó el umbral en los últimos 7 días
  }

  type ProxRow = RenovRow & { faltan: number }

  const renovaciones: RenovRow[] = []
  const proximos:     ProxRow[]  = []
  for (const l of loansActivos) {
    if (l.loanRenovado.length > 0) continue
    const umbral = UMBRAL_POR_TIPO[l.tipo]
    if (!umbral) continue
    const schedulesPagados = l.schedule.filter((s) => s.estado === 'PAID' || s.estado === 'ADVANCE' || s.estado === 'FINANCIADO')
    const pagados = schedulesPagados.length
    // Total REAL del plan — no el umbral. El umbral es el mínimo para
    // calificar a renovar; el total es cuántas cuotas tiene el crédito
    // en total (10, 12, 15, 20…). Antes mostrábamos pagados / umbral
    // y confundía: la ficha dice "x/12" y aquí decía "x/10".
    const totalCuotas = l.schedule.length

    const vencidas = l.schedule.filter((s) => isOverdue(s))
    const overdueCount = vencidas.length
    // Días en mora = (hoy - cuota vencida más antigua). Null si al corriente.
    // Usamos la fecha de vencimiento más vieja de las cuotas marcadas
    // como vencidas (ya sea por estado OVERDUE, PARTIAL, o PENDING
    // pasadas de fecha — isOverdue cubre los 3 casos).
    const diasEnMora = vencidas.length > 0
      ? Math.max(
          0,
          Math.floor(
            (hoy.getTime() -
              Math.min(...vencidas.map((s) => new Date(s.fechaVencimiento).getTime()))
            ) / (24 * 60 * 60 * 1000)
          ),
        )
      : null
    const base = {
      loanId:         l.id,
      tipo:           l.tipo,
      cliente:        l.client.nombreCompleto,
      telefono:       l.client.telefono,
      score:          l.client.score,
      overdueCount,
      diasEnMora,
      clientId:       l.client.id,
      branchId:       l.branch.id,
      branchNombre:   l.branch.nombre,
      cobradorId:     l.cobrador.id,
      cobradorNombre: l.cobrador.nombre,
      grupoNombre:    l.loanGroup?.nombre ?? null,
      capital:        Number(l.capital),
      pagados,
      totalCuotas,
      umbral,
    }

    if (pagados >= umbral) {
      // "Nuevo" = el pago N=umbral se marcó PAID en los últimos 7 días.
      const scheduleUmbral = schedulesPagados.find((s) => s.numeroPago === umbral)
      const esNuevo = !!scheduleUmbral?.pagadoAt && scheduleUmbral.pagadoAt.getTime() >= hace7Dias.getTime()
      renovaciones.push({
        ...base,
        excedente: pagados - umbral,
        esNuevo,
      })
    } else if (umbral - pagados <= 3) {
      // Faltan 1-3 pagos para cumplir — próximos a renovar.
      proximos.push({
        ...base,
        excedente: 0,
        esNuevo:   false,
        faltan:    umbral - pagados,
      })
    }
  }
  const renovacionesPorSucursal = agrupar(renovaciones)
  for (const suc of renovacionesPorSucursal) {
    for (const c of suc.coords) {
      c.rows.sort((a, b) => Number(b.esNuevo) - Number(a.esNuevo) || b.score - a.score || b.excedente - a.excedente)
    }
  }
  const proximosPorSucursal = agrupar(proximos)
  for (const suc of proximosPorSucursal) {
    for (const c of suc.coords) {
      c.rows.sort((a, b) => a.faltan - b.faltan || b.score - a.score)
    }
  }

  // ─── REACTIVACIÓN ───────────────────────────────────────────────────
  // Traemos liquidados de hasta 540 d atrás (18 meses) para poder
  // subdividir en tres buckets: ≤7 d (acaba de vencer), 7-90 d
  // (últimos 3 meses) y 90-540 d (perdidos — oportunidad de
  // reactivación larga).
  const loansLiquidadosRecientes = await prisma.loan.findMany({
    where: {
      companyId,
      estado:    'LIQUIDATED',
      updatedAt: { gte: hace540Dias },
      AND:       [loanNotDeletedWhere],
    },
    select: {
      id: true, tipo: true, capital: true, updatedAt: true,
      client: {
        select: {
          id: true, nombreCompleto: true, telefono: true, score: true,
          loans: {
            where: {
              companyId,
              estado: { in: ['PENDING_REVIEW', 'RETURNED_TO_COORDINATOR', 'PENDING_APPROVAL', 'APPROVED', 'IN_ACTIVATION', 'ACTIVE', 'DEFAULTED'] },
              AND:    [loanNotDeletedWhere],
            },
            select: { id: true },
          },
        },
      },
      branch:   { select: { id: true, nombre: true } },
      cobrador: { select: { id: true, nombre: true } },
    },
    orderBy: { updatedAt: 'desc' },
  })

  type ReactivRow = {
    loanId:         string
    tipo:           string
    cliente:        string
    telefono:       string | null
    score:          number
    overdueCount:   number  // siempre 0 (no tienen loans activos)
    clientId:       string
    branchId:       string
    branchNombre:   string
    cobradorId:     string
    cobradorNombre: string
    capital:        number
    liquidadoAt:    Date
    diasSin:        number
    esNuevo:        boolean  // liquidó esta semana MK
  }

  // Un cliente puede tener varios loans liquidados en la ventana;
  // nos quedamos con el MÁS RECIENTE para no duplicarlo.
  const reactivacionesPorCliente = new Map<string, ReactivRow>()
  for (const l of loansLiquidadosRecientes) {
    if (l.client.loans.length > 0) continue
    const dias = Math.floor((hoy.getTime() - l.updatedAt.getTime()) / (24 * 60 * 60 * 1000))
    const row: ReactivRow = {
      loanId:         l.id,
      tipo:           l.tipo,
      cliente:        l.client.nombreCompleto,
      telefono:       l.client.telefono,
      score:          l.client.score,
      overdueCount:   0,
      clientId:       l.client.id,
      branchId:       l.branch.id,
      branchNombre:   l.branch.nombre,
      cobradorId:     l.cobrador.id,
      cobradorNombre: l.cobrador.nombre,
      capital:        Number(l.capital),
      liquidadoAt:    l.updatedAt,
      diasSin:        dias,
      esNuevo:        l.updatedAt.getTime() >= inicioSemMk.getTime(),
    }
    const ya = reactivacionesPorCliente.get(l.client.id)
    if (!ya || row.diasSin < ya.diasSin) reactivacionesPorCliente.set(l.client.id, row)
  }
  const todasReactivaciones = Array.from(reactivacionesPorCliente.values())

  // 3 buckets por tiempo sin crédito:
  //   - Acaba de vencer: 0-7 d (sorpresa para el coord que acaba de
  //     liquidar — oportunidad fresca de renovar).
  //   - Últimos 3 meses: 7-90 d (no renovaron recientes — fácil
  //     recuperar).
  //   - Reactivación larga: 90-540 d (clientes "perdidos" pero aún
  //     con historial, para el equipo comercial).
  const recienLiquidadas = todasReactivaciones.filter((r) => r.diasSin <= 7)
  const noRenovadosRecientes = todasReactivaciones.filter((r) => r.diasSin > 7 && r.diasSin <= 90)
  const reactivacionesLargas = todasReactivaciones.filter((r) => r.diasSin > 90)

  const recienLiquidadasPorSucursal = agrupar(recienLiquidadas)
  const noRenovadosRecientesPorSucursal = agrupar(noRenovadosRecientes)
  const reactivacionesLargasPorSucursal = agrupar(reactivacionesLargas)
  for (const suc of recienLiquidadasPorSucursal) {
    for (const c of suc.coords) {
      c.rows.sort((a, b) => Number(b.esNuevo) - Number(a.esNuevo) || b.score - a.score || a.diasSin - b.diasSin)
    }
  }
  for (const suc of noRenovadosRecientesPorSucursal) {
    for (const c of suc.coords) {
      c.rows.sort((a, b) => a.diasSin - b.diasSin || b.score - a.score)
    }
  }
  for (const suc of reactivacionesLargasPorSucursal) {
    for (const c of suc.coords) {
      c.rows.sort((a, b) => b.capital - a.capital || a.diasSin - b.diasSin)
    }
  }

  // Lista única de sucursales (unión de todas las secciones) — para el
  // selector de anclaje arriba.
  const todosGrupos = [
    renovacionesPorSucursal,
    proximosPorSucursal,
    recienLiquidadasPorSucursal,
    noRenovadosRecientesPorSucursal,
    reactivacionesLargasPorSucursal,
  ]
  const todasSucursales = Array.from(new Set(
    todosGrupos.flatMap((gs) => gs.map((s) => s.branchId))
  )).map((bid) => {
    const encontrada = todosGrupos.map((gs) => gs.find((s) => s.branchId === bid)).find(Boolean)
    return { branchId: bid, branchNombre: encontrada?.branchNombre ?? '—' }
  }).sort((a, b) => a.branchNombre.localeCompare(b.branchNombre))

  // Lista de asesores (coordinadores) que aparecen en CUALQUIER sección
  // con conteo total (para que el select muestre quién trae más).
  type AsesorAgg = { id: string; nombre: string; count: number }
  const asesoresMap = new Map<string, AsesorAgg>()
  const sumarAsesor = (id: string, nombre: string) => {
    const prev = asesoresMap.get(id)
    if (prev) prev.count += 1
    else asesoresMap.set(id, { id, nombre, count: 1 })
  }
  for (const r of renovaciones) sumarAsesor(r.cobradorId, r.cobradorNombre)
  for (const r of proximos) sumarAsesor(r.cobradorId, r.cobradorNombre)
  for (const r of todasReactivaciones) sumarAsesor(r.cobradorId, r.cobradorNombre)
  const asesoresDisponibles = Array.from(asesoresMap.values())
    .sort((a, b) => b.count - a.count || a.nombre.localeCompare(b.nombre))

  // Filtros combinados:
  //  - `?asesor=<id>`: recorta a un solo coordinador.
  //  - `?mora=al_corriente|con_mora`: recorta por estado de mora.
  // El filtro de mora aplica solo a las secciones que tienen cuotas
  // vencidas (renovación anticipada, próximos). Las secciones de
  // reactivación (clientes liquidados) no tienen mora por definición
  // — su `rowsMatchMora` queda "pasa siempre".
  function filtrarVista<T extends { cobradorId: string }>(
    grupos: GrupoSucursal<T>[],
    rowMatchMora: (row: T) => boolean = () => true,
  ): GrupoSucursal<T>[] {
    const necesitaFiltro = !!asesorFiltro || moraFiltro !== 'todos'
    if (!necesitaFiltro) return grupos
    return grupos
      .map((suc) => ({
        ...suc,
        coords: suc.coords
          .filter((c) => !asesorFiltro || c.cobradorId === asesorFiltro)
          .map((c) => ({
            ...c,
            rows: c.rows.filter((r) => rowMatchMora(r)),
          }))
          .filter((c) => c.rows.length > 0),
      }))
      .filter((suc) => suc.coords.length > 0)
      .map((suc) => ({
        ...suc,
        totalRows: suc.coords.reduce((s, c) => s + c.rows.length, 0),
      }))
  }

  const moraMatcher = (r: { diasEnMora: number | null }) => {
    if (moraFiltro === 'al_corriente') return r.diasEnMora === null
    if (moraFiltro === 'con_mora') return r.diasEnMora !== null
    return true
  }

  const renovacionesVista = filtrarVista(renovacionesPorSucursal, moraMatcher)
  const proximosVista     = filtrarVista(proximosPorSucursal, moraMatcher)
  const recienVista       = filtrarVista(recienLiquidadasPorSucursal)
  const noRenovVista      = filtrarVista(noRenovadosRecientesPorSucursal)
  const largasVista       = filtrarVista(reactivacionesLargasPorSucursal)

  const contar = <T,>(gs: GrupoSucursal<T>[]) => gs.reduce((s, g) => s + g.totalRows, 0)
  const countRenov    = contar(renovacionesVista)
  const countProx     = contar(proximosVista)
  const countRecien   = contar(recienVista)
  const countNoRenov  = contar(noRenovVista)
  const countLargas   = contar(largasVista)

  const totalNuevosRenov = (asesorFiltro
    ? renovaciones.filter((r) => r.cobradorId === asesorFiltro)
    : renovaciones
  ).filter((r) => r.esNuevo).length
  const totalNuevosRecien = (asesorFiltro
    ? recienLiquidadas.filter((r) => r.cobradorId === asesorFiltro)
    : recienLiquidadas
  ).filter((r) => r.esNuevo).length

  return (
    <div className="p-6 space-y-8 max-w-7xl">
      <div>
        <h1 className="text-2xl font-bold flex items-center gap-2">
          <Zap className="h-6 w-6 text-primary-400" />
          Renovaciones
        </h1>
        <p className="text-sm text-muted-foreground">
          Informativo — la lista se actualiza semana MK (sáb→vie) con los nuevos candidatos y próximos a renovar. Umbral: Individual ≥ 10 pagos · Solidario ≥ 7 · Ágil ≥ 20 · Fiduciario no aplica.
        </p>
      </div>

      {/* Filtros: asesor + chips de sucursal, sueltos — sin wrapper
          plegable, porque colapsados ocultaban información útil
          (el chip "Asesor activo" quedaba al lado de un plegable
          innecesario). */}
      <div className="space-y-3">
        <AsesorFilter asesores={asesoresDisponibles} value={asesorFiltro} />
        <MoraFilter value={moraFiltro} />
        <SucursalChips sucursales={todasSucursales} />
      </div>

      {/* Resumen tiles */}
      <div className="grid grid-cols-2 md:grid-cols-5 gap-3">
        <Card className="p-3">
          <div className="flex items-center gap-2">
            <div className="rounded-lg p-1.5 bg-emerald-500/15"><Sparkles className="h-4 w-4 text-emerald-400" /></div>
            <div>
              <p className="text-[10px] uppercase tracking-wider text-muted-foreground">Anticipada</p>
              <p className="text-xl font-bold">
                {countRenov}
                {totalNuevosRenov > 0 && (
                  <span className="ml-1 text-[10px] font-semibold text-emerald-400 align-middle">
                    +{totalNuevosRenov}
                  </span>
                )}
              </p>
            </div>
          </div>
        </Card>
        <Card className="p-3">
          <div className="flex items-center gap-2">
            <div className="rounded-lg p-1.5 bg-sky-500/15"><Clock className="h-4 w-4 text-sky-400" /></div>
            <div>
              <p className="text-[10px] uppercase tracking-wider text-muted-foreground">Próximos (≤3)</p>
              <p className="text-xl font-bold">{countProx}</p>
            </div>
          </div>
        </Card>
        <Card className="p-3">
          <div className="flex items-center gap-2">
            <div className="rounded-lg p-1.5 bg-rose-500/15"><AlertTriangle className="h-4 w-4 text-rose-400" /></div>
            <div>
              <p className="text-[10px] uppercase tracking-wider text-muted-foreground">Acaba de vencer (7d)</p>
              <p className="text-xl font-bold">
                {countRecien}
                {totalNuevosRecien > 0 && (
                  <span className="ml-1 text-[10px] font-semibold text-rose-300 align-middle">
                    +{totalNuevosRecien}
                  </span>
                )}
              </p>
            </div>
          </div>
        </Card>
        <Card className="p-3">
          <div className="flex items-center gap-2">
            <div className="rounded-lg p-1.5 bg-amber-500/15"><RefreshCcw className="h-4 w-4 text-amber-400" /></div>
            <div>
              <p className="text-[10px] uppercase tracking-wider text-muted-foreground">No renov. 3m</p>
              <p className="text-xl font-bold">{countNoRenov}</p>
            </div>
          </div>
        </Card>
        <Card className="p-3">
          <div className="flex items-center gap-2">
            <div className="rounded-lg p-1.5 bg-violet-500/15"><History className="h-4 w-4 text-violet-400" /></div>
            <div>
              <p className="text-[10px] uppercase tracking-wider text-muted-foreground">Reactivación larga</p>
              <p className="text-xl font-bold">{countLargas}</p>
            </div>
          </div>
        </Card>
      </div>

      {/* ═══ RENOVACIÓN ANTICIPADA ═══ */}
      <section className="space-y-3">
        <div className="flex items-center gap-2 border-b border-border/50 pb-2">
          <Sparkles className="h-5 w-5 text-emerald-400" />
          <h2 className="text-base font-bold">Renovación anticipada</h2>
          <span className="text-xs text-muted-foreground">({countRenov})</span>
        </div>
        <SucursalesRenovacion grupos={renovacionesVista} aplanarCoord={!!asesorFiltro} />
      </section>

      {/* ═══ PRÓXIMOS A RENOVAR ═══ */}
      <section className="space-y-3">
        <div className="flex items-center gap-2 border-b border-border/50 pb-2">
          <Clock className="h-5 w-5 text-sky-400" />
          <h2 className="text-base font-bold">Próximos a renovar</h2>
          <span className="text-xs text-muted-foreground">
            ({countProx}) · Les faltan ≤3 pagos para cumplir el umbral
          </span>
        </div>
        <SucursalesProximos grupos={proximosVista} aplanarCoord={!!asesorFiltro} />
      </section>

      {/* ═══ ACABA DE VENCER (últimos 7 días) ═══ */}
      <section className="space-y-3">
        <div className="flex items-center gap-2 border-b border-border/50 pb-2">
          <AlertTriangle className="h-5 w-5 text-rose-400" />
          <h2 className="text-base font-bold">Vencieron hace ≤ 1 semana</h2>
          <span className="text-xs text-muted-foreground">
            ({countRecien}) · Acaban de liquidar y aún no renuevan — oportunidad fresca
          </span>
        </div>
        <SucursalesReactivacion grupos={recienVista} tono="urgente" aplanarCoord={!!asesorFiltro} />
      </section>

      {/* ═══ NO RENOVADOS ÚLTIMOS 3 MESES ═══ */}
      <section className="space-y-3">
        <div className="flex items-center gap-2 border-b border-border/50 pb-2">
          <RefreshCcw className="h-5 w-5 text-amber-400" />
          <h2 className="text-base font-bold">No renovados — últimos 3 meses</h2>
          <span className="text-xs text-muted-foreground">
            ({countNoRenov}) · Entre 7 y 90 días sin crédito activo
          </span>
        </div>
        <SucursalesReactivacion grupos={noRenovVista} tono="normal" aplanarCoord={!!asesorFiltro} />
      </section>

      {/* ═══ REACTIVACIÓN LARGA (>3 MESES) ═══ */}
      <section className="space-y-3">
        <div className="flex items-center gap-2 border-b border-border/50 pb-2">
          <History className="h-5 w-5 text-violet-400" />
          <h2 className="text-base font-bold">Reactivaciones largas (&gt; 3 meses)</h2>
          <span className="text-xs text-muted-foreground">
            ({countLargas}) · Entre 3 y 18 meses sin crédito — clientes a recuperar
          </span>
        </div>
        <SucursalesReactivacion grupos={largasVista} tono="historico" aplanarCoord={!!asesorFiltro} />
      </section>
    </div>
  )
}

// ──── Subcomponentes de renderizado por sección ─────────────────────────

function SucursalShell({
  grupo,
  nuevosCount,
  sectionKey,
  defaultOpen = false,
  children,
}: {
  grupo: GrupoSucursal<unknown>
  nuevosCount?: number
  sectionKey: string
  defaultOpen?: boolean
  children: React.ReactNode
}) {
  return (
    <details open={defaultOpen} className="rounded-xl border border-border/50 bg-background/40" id={`suc-${grupo.branchId}`}>
      <summary className="cursor-pointer select-none px-4 py-3 flex items-center justify-between flex-wrap gap-2 hover:bg-muted/20 rounded-xl">
        <div className="flex items-center gap-2">
          <ChevronDown className="h-4 w-4 text-muted-foreground transition-transform details-arrow" />
          <Building2 className="h-4 w-4 text-muted-foreground" />
          <span className="font-semibold">{grupo.branchNombre}</span>
          <span className="text-xs text-muted-foreground">
            {grupo.totalRows} · {grupo.coords.length} coord
          </span>
          {nuevosCount != null && nuevosCount > 0 && (
            <span className="ml-1 rounded-full bg-emerald-500/15 text-emerald-300 border border-emerald-500/40 px-2 py-0.5 text-[10px] font-semibold">
              +{nuevosCount} NUEVO{nuevosCount === 1 ? '' : 'S'}
            </span>
          )}
        </div>
        <span className="text-[10px] uppercase tracking-wider text-muted-foreground">{sectionKey}</span>
      </summary>
      <div className="p-4 pt-0 space-y-3">{children}</div>
    </details>
  )
}

function SucursalesRenovacion({ grupos, aplanarCoord = false }: { grupos: GrupoSucursal<{ loanId: string; cliente: string; grupoNombre: string | null; score: number; overdueCount: number; diasEnMora: number | null; tipo: string; capital: number; pagados: number; totalCuotas: number; umbral: number; excedente: number; telefono: string | null; clientId: string; esNuevo: boolean; cobradorId: string; cobradorNombre: string; branchId: string; branchNombre: string }>[]; aplanarCoord?: boolean }) {
  if (grupos.length === 0) {
    return (
      <Card className="p-6 text-center text-sm text-muted-foreground">
        Ningún crédito activo ha cumplido el umbral para renovación anticipada.
      </Card>
    )
  }
  return (
    <div className="space-y-3">
      {grupos.map((suc) => {
        const nuevos = suc.coords.reduce((s, c) => s + c.rows.filter((r) => r.esNuevo).length, 0)
        return (
          <SucursalShell key={suc.branchId} grupo={suc} nuevosCount={nuevos} sectionKey="renovación" defaultOpen={aplanarCoord}>
            {suc.coords.map((cob) => {
              const tabla = (
                <div className="overflow-x-auto">
                  <table className="w-full text-sm">
                    <thead className="bg-muted/20 text-[11px] uppercase text-muted-foreground">
                      <tr>
                        <th className="text-left px-3 py-1.5 font-medium">Cliente</th>
                        <th className="text-left px-3 py-1.5 font-medium">Score</th>
                        <th className="text-left px-3 py-1.5 font-medium">Tipo</th>
                        <th className="text-right px-3 py-1.5 font-medium">Capital</th>
                        <th className="text-center px-3 py-1.5 font-medium">Pagos</th>
                        <th className="text-center px-3 py-1.5 font-medium">Mora</th>
                        <th className="text-left px-3 py-1.5 font-medium">Teléfono</th>
                        <th className="px-3 py-1.5 w-24" />
                      </tr>
                    </thead>
                    <tbody className="divide-y divide-border/30">
                      {cob.rows.map((r) => (
                        <tr key={r.loanId} className="hover:bg-muted/20">
                          <td className="px-3 py-1.5">
                            <div className="flex items-center gap-1.5">
                              <span className="font-medium">{r.cliente}</span>
                              {r.esNuevo && (
                                <span className="rounded-sm bg-emerald-500/20 text-emerald-300 border border-emerald-500/40 px-1.5 py-0.5 text-[9px] font-bold uppercase tracking-wider">
                                  Nuevo
                                </span>
                              )}
                            </div>
                            {r.grupoNombre && (
                              <div className="text-[10px] text-muted-foreground flex items-center gap-1">
                                <Users className="h-3 w-3" /> {r.grupoNombre}
                              </div>
                            )}
                          </td>
                          <td className="px-3 py-1.5">
                            <span className={`inline-flex items-center rounded-full border px-2 py-0.5 text-[11px] font-semibold ${scoreBadgeByOverdue(r.overdueCount).className}`} title={scoreBadgeByOverdue(r.overdueCount).label}>{scoreBadgeByOverdue(r.overdueCount).value}</span>
                          </td>
                          <td className="px-3 py-1.5 text-xs">{LABEL_TIPO[r.tipo] ?? r.tipo}</td>
                          <td className="px-3 py-1.5 text-right tabular-nums">{formatMoney(r.capital)}</td>
                          <td className="px-3 py-1.5 text-center">
                            <span className="font-semibold tabular-nums">{r.pagados}</span>
                            <span className="text-muted-foreground"> / {r.totalCuotas}</span>
                            {r.excedente > 0 && (
                              <span className="text-emerald-400 text-[10px] ml-1" title={`Umbral de renovación: ${r.umbral}`}>+{r.excedente}</span>
                            )}
                          </td>
                          <td className="px-3 py-1.5 text-center">
                            <MoraCell dias={r.diasEnMora} cuotas={r.overdueCount} />
                          </td>
                          <td className="px-3 py-1.5 text-xs text-muted-foreground">{r.telefono ?? '—'}</td>
                          <td className="px-3 py-1.5 text-right">
                            <Link href={`/clientes/${r.clientId}`} className="text-primary-400 hover:underline text-xs">Ver ficha →</Link>
                          </td>
                        </tr>
                      ))}
                    </tbody>
                  </table>
                </div>
              )
              return aplanarCoord ? (
                <div key={cob.cobradorId} className="rounded-md border border-border/40">{tabla}</div>
              ) : (
                <details key={cob.cobradorId} className="rounded-md border border-border/40">
                  <summary className="cursor-pointer select-none px-3 py-2 text-xs flex items-center justify-between hover:bg-muted/20">
                    <span className="flex items-center gap-2">
                      <UserIcon className="h-3.5 w-3.5 text-muted-foreground" />
                      <span className="font-medium">{cob.cobradorNombre}</span>
                      <span className="text-muted-foreground">({cob.rows.length})</span>
                    </span>
                  </summary>
                  {tabla}
                </details>
              )
            })}
          </SucursalShell>
        )
      })}
    </div>
  )
}

function SucursalesProximos({ grupos, aplanarCoord = false }: { grupos: GrupoSucursal<{ loanId: string; cliente: string; grupoNombre: string | null; score: number; overdueCount: number; diasEnMora: number | null; tipo: string; capital: number; pagados: number; totalCuotas: number; umbral: number; faltan: number; telefono: string | null; clientId: string; cobradorId: string; cobradorNombre: string; branchId: string; branchNombre: string }>[]; aplanarCoord?: boolean }) {
  if (grupos.length === 0) {
    return (
      <Card className="p-6 text-center text-sm text-muted-foreground">
        Ningún crédito está a ≤3 pagos del umbral.
      </Card>
    )
  }
  return (
    <div className="space-y-3">
      {grupos.map((suc) => (
        <SucursalShell key={suc.branchId} grupo={suc} sectionKey="próximos" defaultOpen={aplanarCoord}>
          {suc.coords.map((cob) => {
            const tabla = (
              <div className="overflow-x-auto">
                <table className="w-full text-sm">
                  <thead className="bg-muted/20 text-[11px] uppercase text-muted-foreground">
                    <tr>
                      <th className="text-left px-3 py-1.5 font-medium">Cliente</th>
                      <th className="text-left px-3 py-1.5 font-medium">Score</th>
                      <th className="text-left px-3 py-1.5 font-medium">Tipo</th>
                      <th className="text-right px-3 py-1.5 font-medium">Capital</th>
                      <th className="text-center px-3 py-1.5 font-medium">Pagos</th>
                      <th className="text-center px-3 py-1.5 font-medium">Faltan</th>
                      <th className="text-center px-3 py-1.5 font-medium">Mora</th>
                      <th className="text-left px-3 py-1.5 font-medium">Teléfono</th>
                      <th className="px-3 py-1.5 w-24" />
                    </tr>
                  </thead>
                  <tbody className="divide-y divide-border/30">
                    {cob.rows.map((r) => (
                      <tr key={r.loanId} className="hover:bg-muted/20">
                        <td className="px-3 py-1.5">
                          <div className="font-medium">{r.cliente}</div>
                          {r.grupoNombre && (
                            <div className="text-[10px] text-muted-foreground flex items-center gap-1">
                              <Users className="h-3 w-3" /> {r.grupoNombre}
                            </div>
                          )}
                        </td>
                        <td className="px-3 py-1.5">
                          <span className={`inline-flex items-center rounded-full border px-2 py-0.5 text-[11px] font-semibold ${scoreBadgeByOverdue(r.overdueCount).className}`} title={scoreBadgeByOverdue(r.overdueCount).label}>{scoreBadgeByOverdue(r.overdueCount).value}</span>
                        </td>
                        <td className="px-3 py-1.5 text-xs">{LABEL_TIPO[r.tipo] ?? r.tipo}</td>
                        <td className="px-3 py-1.5 text-right tabular-nums">{formatMoney(r.capital)}</td>
                        <td className="px-3 py-1.5 text-center">
                          <span className="font-semibold tabular-nums">{r.pagados}</span>
                          <span className="text-muted-foreground"> / {r.totalCuotas}</span>
                        </td>
                        <td className="px-3 py-1.5 text-center" title={`Umbral de renovación: ${r.umbral}`}>
                          <span className="font-semibold text-sky-300">{r.faltan}</span>
                        </td>
                        <td className="px-3 py-1.5 text-center">
                          <MoraCell dias={r.diasEnMora} cuotas={r.overdueCount} />
                        </td>
                        <td className="px-3 py-1.5 text-xs text-muted-foreground">{r.telefono ?? '—'}</td>
                        <td className="px-3 py-1.5 text-right">
                          <Link href={`/clientes/${r.clientId}`} className="text-primary-400 hover:underline text-xs">Ver ficha →</Link>
                        </td>
                      </tr>
                    ))}
                  </tbody>
                </table>
              </div>
            )
            return aplanarCoord ? (
              <div key={cob.cobradorId} className="rounded-md border border-border/40">{tabla}</div>
            ) : (
              <details key={cob.cobradorId} className="rounded-md border border-border/40">
                <summary className="cursor-pointer select-none px-3 py-2 text-xs flex items-center justify-between hover:bg-muted/20">
                  <span className="flex items-center gap-2">
                    <UserIcon className="h-3.5 w-3.5 text-muted-foreground" />
                    <span className="font-medium">{cob.cobradorNombre}</span>
                    <span className="text-muted-foreground">({cob.rows.length})</span>
                  </span>
                </summary>
                {tabla}
              </details>
            )
          })}
        </SucursalShell>
      ))}
    </div>
  )
}

function SucursalesReactivacion({
  grupos,
  tono = 'normal',
  aplanarCoord = false,
}: {
  grupos: GrupoSucursal<{ loanId: string; cliente: string; score: number; overdueCount: number; tipo: string; capital: number; liquidadoAt: Date; diasSin: number; telefono: string | null; clientId: string; esNuevo: boolean; cobradorId: string; cobradorNombre: string; branchId: string; branchNombre: string }>[]
  tono?: 'urgente' | 'normal' | 'historico'
  aplanarCoord?: boolean
}) {
  if (grupos.length === 0) {
    const mensaje =
      tono === 'urgente'
        ? 'Nadie ha liquidado en la última semana sin renovar.'
        : tono === 'historico'
          ? 'Ningún cliente con crédito liquidado entre 3 y 18 meses atrás.'
          : 'Ningún cliente con crédito liquidado en los últimos 3 meses sin crédito activo.'
    return (
      <Card className="p-6 text-center text-sm text-muted-foreground">{mensaje}</Card>
    )
  }
  const sectionKey =
    tono === 'urgente' ? 'reciente' : tono === 'historico' ? 'reactivación larga' : 'reactivación'
  return (
    <div className="space-y-3">
      {grupos.map((suc) => {
        const nuevos = tono === 'urgente'
          ? suc.coords.reduce((s, c) => s + c.rows.filter((r) => r.esNuevo).length, 0)
          : 0
        return (
          <SucursalShell key={suc.branchId} grupo={suc} nuevosCount={nuevos} sectionKey={sectionKey} defaultOpen={aplanarCoord}>
            {suc.coords.map((cob) => {
              const tabla = (
                <div className="overflow-x-auto">
                  <table className="w-full text-sm">
                    <thead className="bg-muted/20 text-[11px] uppercase text-muted-foreground">
                      <tr>
                        <th className="text-left px-3 py-1.5 font-medium">Cliente</th>
                        <th className="text-left px-3 py-1.5 font-medium">Score</th>
                        <th className="text-left px-3 py-1.5 font-medium">Últ. tipo</th>
                        <th className="text-right px-3 py-1.5 font-medium">Últ. capital</th>
                        <th className="text-left px-3 py-1.5 font-medium">Liquidado</th>
                        <th className="text-right px-3 py-1.5 font-medium">Días sin crédito</th>
                        <th className="text-left px-3 py-1.5 font-medium">Teléfono</th>
                        <th className="px-3 py-1.5 w-24" />
                      </tr>
                    </thead>
                    <tbody className="divide-y divide-border/30">
                      {cob.rows.map((r) => (
                        <tr key={r.clientId} className="hover:bg-muted/20">
                          <td className="px-3 py-1.5">
                            <div className="flex items-center gap-1.5">
                              <span className="font-medium">{r.cliente}</span>
                              {r.esNuevo && (
                                <span className="rounded-sm bg-amber-500/20 text-amber-300 border border-amber-500/40 px-1.5 py-0.5 text-[9px] font-bold uppercase tracking-wider">
                                  Nuevo
                                </span>
                              )}
                            </div>
                          </td>
                          <td className="px-3 py-1.5">
                            <span className={`inline-flex items-center rounded-full border px-2 py-0.5 text-[11px] font-semibold ${scoreBadgeByOverdue(r.overdueCount).className}`} title={scoreBadgeByOverdue(r.overdueCount).label}>{scoreBadgeByOverdue(r.overdueCount).value}</span>
                          </td>
                          <td className="px-3 py-1.5 text-xs">{LABEL_TIPO[r.tipo] ?? r.tipo}</td>
                          <td className="px-3 py-1.5 text-right tabular-nums">{formatMoney(r.capital)}</td>
                          <td className="px-3 py-1.5 text-xs text-muted-foreground">{formatDate(r.liquidadoAt)}</td>
                          <td className={`px-3 py-1.5 text-right tabular-nums font-semibold ${diasSinColor(r.diasSin)}`}>{r.diasSin} d</td>
                          <td className="px-3 py-1.5 text-xs text-muted-foreground">{r.telefono ?? '—'}</td>
                          <td className="px-3 py-1.5 text-right">
                            <Link href={`/clientes/${r.clientId}`} className="text-primary-400 hover:underline text-xs">Ver ficha →</Link>
                          </td>
                        </tr>
                      ))}
                    </tbody>
                  </table>
                </div>
              )
              return aplanarCoord ? (
                <div key={cob.cobradorId} className="rounded-md border border-border/40">{tabla}</div>
              ) : (
                <details key={cob.cobradorId} className="rounded-md border border-border/40">
                  <summary className="cursor-pointer select-none px-3 py-2 text-xs flex items-center justify-between hover:bg-muted/20">
                    <span className="flex items-center gap-2">
                      <UserIcon className="h-3.5 w-3.5 text-muted-foreground" />
                      <span className="font-medium">{cob.cobradorNombre}</span>
                      <span className="text-muted-foreground">({cob.rows.length})</span>
                    </span>
                  </summary>
                  {tabla}
                </details>
              )
            })}
          </SucursalShell>
        )
      })}
    </div>
  )
}
