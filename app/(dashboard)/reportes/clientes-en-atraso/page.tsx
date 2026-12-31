export const dynamic = 'force-dynamic'

import Link from 'next/link'
import { redirect } from 'next/navigation'
import { getSession } from '@/lib/session'
import { prisma } from '@/lib/prisma'
import { Card, CardContent } from '@/components/ui/card'
import { Badge } from '@/components/ui/badge'
import {
  ArrowLeft, AlertTriangle, Users, Phone, Building2, User as UserIcon,
  ChevronDown, Search,
} from 'lucide-react'
import { formatMoney } from '@/lib/utils'
import { loanNotDeletedWhere, scopedLoanWhere } from '@/lib/access'
import { isOverdue } from '@/lib/schedule'
import { todayMx, inicioSemanaMk } from '@/lib/timezone'

const ALLOWED_ROLES = [
  'DIRECTOR_GENERAL', 'DIRECTOR_COMERCIAL', 'SUPER_ADMIN',
  'MESA_CONTROL', 'GERENTE_ZONAL', 'GERENTE',
] as const

const TIPO_LABEL: Record<string, string> = {
  SOLIDARIO: 'Solidario', INDIVIDUAL: 'Individual', AGIL: 'Ágil', FIDUCIARIO: 'Fiduciario',
}

function renderSucursales(sucursales: Sucursal[], mensajeVacio: string) {
  if (sucursales.length === 0) {
    return (
      <Card className="p-8 text-center text-sm text-muted-foreground">
        {mensajeVacio}
      </Card>
    )
  }
  return (
    <div className="space-y-3">
      {sucursales.map((suc) => (
        <details key={suc.branchId} open className="rounded-2xl border border-border/50 bg-background/40">
          <summary className="cursor-pointer select-none px-4 py-3 flex items-center justify-between flex-wrap gap-2 hover:bg-muted/20 rounded-2xl">
            <div className="flex items-center gap-2">
              <ChevronDown className="h-4 w-4 text-muted-foreground" />
              <Building2 className="h-4 w-4 text-muted-foreground" />
              <span className="font-semibold">{suc.branchNombre}</span>
              <span className="text-xs text-muted-foreground">
                {suc.totalClientes} client{suc.totalClientes === 1 ? 'e' : 'es'} · {suc.coords.length} coord
              </span>
            </div>
            <div className="text-right">
              <Badge variant="outline" className="text-rose-300 border-rose-500/40 bg-rose-500/5">
                {formatMoney(suc.totalPendiente)}
              </Badge>
            </div>
          </summary>
          <div className="p-4 pt-0 space-y-3">
            {suc.coords.map((cob) => (
              <details key={cob.cobradorId} open className="rounded-md border border-border/40">
                <summary className="cursor-pointer select-none px-3 py-2 text-xs flex items-center justify-between gap-2 hover:bg-muted/20">
                  <span className="flex items-center gap-2">
                    <UserIcon className="h-3.5 w-3.5 text-muted-foreground" />
                    <span className="font-medium">{cob.cobradorNombre}</span>
                    <span className="text-muted-foreground">({cob.totalClientes})</span>
                  </span>
                  <span className="text-rose-300 font-semibold tabular-nums">
                    {formatMoney(cob.totalPendiente)}
                  </span>
                </summary>
                <div className="overflow-x-auto">
                  <table className="w-full text-sm">
                    <thead className="bg-muted/20 text-[11px] uppercase text-muted-foreground">
                      <tr>
                        <th className="text-left px-3 py-1.5 font-medium">Cliente</th>
                        <th className="text-left px-3 py-1.5 font-medium">Teléfono</th>
                        <th className="text-left px-3 py-1.5 font-medium">Tipo</th>
                        <th className="text-center px-3 py-1.5 font-medium">Cuotas vencidas</th>
                        <th className="text-center px-3 py-1.5 font-medium">Días atraso</th>
                        <th className="text-right px-3 py-1.5 font-medium">Para al corriente</th>
                        <th className="px-3 py-1.5 w-24" />
                      </tr>
                    </thead>
                    <tbody className="divide-y divide-border/30">
                      {cob.rows.map((r) => {
                        const diasColor =
                          r.diasAtraso >= 30 ? 'text-rose-400'
                          : r.diasAtraso >= 7 ? 'text-amber-400'
                          : 'text-amber-300'
                        const saldoReal = Math.max(0, r.pendiente - r.transfPendientes)
                        return (
                          <tr key={`${r.clientId}-${r.loanId}`} className="hover:bg-muted/20">
                            <td className="px-3 py-1.5 font-medium">{r.nombre}</td>
                            <td className="px-3 py-1.5 text-xs text-muted-foreground">
                              {r.telefono ? (
                                <a href={`tel:${r.telefono}`} className="inline-flex items-center gap-1 hover:text-foreground">
                                  <Phone className="h-3 w-3" /> {r.telefono}
                                </a>
                              ) : '—'}
                            </td>
                            <td className="px-3 py-1.5 text-xs">{TIPO_LABEL[r.tipo] ?? r.tipo}</td>
                            <td className="px-3 py-1.5 text-center font-semibold tabular-nums">{r.cuotasVencidas}</td>
                            <td className={`px-3 py-1.5 text-center font-semibold tabular-nums ${diasColor}`}>
                              {r.diasAtraso} d
                            </td>
                            <td className="px-3 py-1.5 text-right tabular-nums font-semibold text-rose-300">
                              {formatMoney(saldoReal)}
                              {r.transfPendientes > 0 && (
                                <div className="text-[10px] font-normal text-amber-400">
                                  −{formatMoney(r.transfPendientes)} en validación
                                </div>
                              )}
                            </td>
                            <td className="px-3 py-1.5 text-right">
                              <Link href={`/clientes/${r.clientId}`} className="text-primary-400 hover:underline text-xs">
                                Ver ficha →
                              </Link>
                            </td>
                          </tr>
                        )
                      })}
                    </tbody>
                  </table>
                </div>
              </details>
            ))}
          </div>
        </details>
      ))}
    </div>
  )
}

type Row = {
  clientId:       string
  nombre:         string
  telefono:       string | null
  tipo:           string
  loanId:         string
  branchId:       string
  branchNombre:   string
  cobradorId:     string
  cobradorNombre: string
  cuotasVencidas: number
  diasAtraso:     number       // del vencimiento más antiguo
  diasAtrasoMin:  number       // del vencimiento más RECIENTE (para "calendario recién vencido")
  pendiente:      number       // monto esperado - pagado de las vencidas (lo que necesitaría pagar para ponerse al corriente HOY)
  transfPendientes: number     // suma de transferencias del loan con statusTransferencia=PENDIENTE (se restan al pendiente)
  proximaVence:   string | null // ISO de la próxima cuota aún no vencida (para contexto de "esta semana")
}

type Grupo = {
  cobradorId:     string
  cobradorNombre: string
  rows:           Row[]
  totalPendiente: number
  totalClientes:  number
}

type Sucursal = {
  branchId:     string
  branchNombre: string
  coords:       Grupo[]
  totalPendiente: number
  totalClientes:  number
}

export default async function ClientesEnAtrasoPage({
  searchParams,
}: {
  searchParams?: { sucursal?: string; coord?: string; q?: string }
}) {
  const session = await getSession()
  if (!session?.user) redirect('/login')
  const { rol, companyId } = session.user
  if (!ALLOWED_ROLES.includes(rol as typeof ALLOWED_ROLES[number])) redirect('/reportes')

  const filtroSucursal = searchParams?.sucursal?.trim() || null
  const filtroCoord    = searchParams?.coord?.trim()    || null
  const q              = (searchParams?.q ?? '').trim().toLowerCase()

  // Traer schedules vencidos con estado operativo (sin cerrar) de
  // préstamos activos. Excluimos liquidados / cancelados / financiados
  // y los que ya están en solicitud de cancelación por limbo (están en
  // otro flujo). El cliente no debe estar soft-deleted.
  // Rezago = (A) loans ya en seguimiento (enRezagoDesde sellado por
  // el backfill del 31-dic-2026 o por el endpoint /api/rezagos/sellar)
  // + (B) loans que acaban de entrar con cuota reciente (≤14 d del
  // sábado). Los defaulted viejos que nunca tuvieron sello siguen
  // fuera — van por otro flujo de recuperación.
  const hoyRezago = todayMx()
  const inicioSemanaRezago = inicioSemanaMk(hoyRezago)
  const hace14DiasRezago = new Date(inicioSemanaRezago.getTime() - 14 * 24 * 60 * 60 * 1000)
  const schedules = await prisma.paymentSchedule.findMany({
    where: {
      estado: { in: ['PENDING', 'OVERDUE', 'PARTIAL'] },
      loan: {
        companyId: companyId!,
        estado: 'ACTIVE',
        AND: [scopedLoanWhere(session.user), loanNotDeletedWhere],
        solicitudCancelacionLimbo: { is: null },
        OR: [
          { enRezagoDesde: { not: null } },
          { schedule: { some: { fechaVencimiento: { gte: hace14DiasRezago } } } },
        ],
        ...(filtroSucursal ? { branchId: filtroSucursal } : {}),
        ...(filtroCoord ? { cobradorId: filtroCoord } : {}),
      },
    },
    select: {
      id: true,
      numeroPago: true,
      fechaVencimiento: true,
      montoEsperado: true,
      montoPagado: true,
      estado: true,
      loan: {
        select: {
          id: true,
          tipo: true,
          branch: { select: { id: true, nombre: true } },
          cobrador: { select: { id: true, nombre: true } },
          client: {
            select: {
              id: true, nombreCompleto: true, telefono: true,
            },
          },
        },
      },
    },
    orderBy: { fechaVencimiento: 'asc' },
  })

  // Agrupar por cliente. Un cliente con dos préstamos activos aparece
  // dos veces (uno por loan) — es lo esperado, cada loan tiene su
  // propia ruta de cobro.
  type ClientLoanKey = string
  const acc = new Map<ClientLoanKey, Row>()
  const hoy = todayMx()
  // Inicio de la semana MK en curso (sábado 00:00 CDMX). Las cuotas
  // cuya fechaVencimiento >= este timestamp son "de esta semana" —
  // el DG pidió no reportarlas como atraso porque todavía el coord
  // tiene días hábiles para cobrarlas. Solo nos importan las que
  // vienen arrastradas de SEMANAS ANTERIORES.
  const inicioSemMk = inicioSemanaMk(hoy)

  for (const s of schedules) {
    const yaVencida = isOverdue(s)
    const esDeSemanasAnteriores = s.fechaVencimiento.getTime() < inicioSemMk.getTime()
    const key: ClientLoanKey = `${s.loan.client.id}::${s.loan.id}`
    const existente = acc.get(key)

    if (yaVencida && esDeSemanasAnteriores) {
      const dias = Math.max(
        0,
        Math.floor((hoy.getTime() - new Date(s.fechaVencimiento).getTime()) / (24 * 60 * 60 * 1000)),
      )
      const faltante = Math.max(0, Number(s.montoEsperado) - Number(s.montoPagado))

      if (existente) {
        existente.cuotasVencidas += 1
        existente.pendiente += faltante
        if (dias > existente.diasAtraso)   existente.diasAtraso = dias
        if (dias < existente.diasAtrasoMin) existente.diasAtrasoMin = dias
      } else {
        acc.set(key, {
          clientId:       s.loan.client.id,
          nombre:         s.loan.client.nombreCompleto,
          telefono:       s.loan.client.telefono,
          tipo:           s.loan.tipo,
          loanId:         s.loan.id,
          branchId:       s.loan.branch.id,
          branchNombre:   s.loan.branch.nombre,
          cobradorId:     s.loan.cobrador.id,
          cobradorNombre: s.loan.cobrador.nombre,
          cuotasVencidas: 1,
          diasAtraso:     dias,
          diasAtrasoMin:  dias,
          pendiente:      faltante,
          transfPendientes: 0,
          proximaVence:   null,
        })
      }
    } else {
      // Guardamos la próxima cuota aún no vencida (la más cercana)
      // para contexto — "si viene esta semana pague eso + lo
      // atrasado".
      if (existente && !existente.proximaVence) {
        existente.proximaVence = new Date(s.fechaVencimiento).toISOString()
      }
    }
  }

  // Transferencias pendientes de validar: si un cliente ya mandó
  // dinero y nada más falta que alguien lo verifique, en la práctica
  // ya pagó. Las restamos del pendiente — y si con eso quedaría al
  // corriente (o sobrando), lo excluimos de la lista.
  const loanIds = Array.from(acc.values()).map((r) => r.loanId)
  if (loanIds.length > 0) {
    const transfersPendientes = await prisma.payment.findMany({
      where: {
        loanId: { in: loanIds },
        metodoPago: 'TRANSFER',
        statusTransferencia: 'PENDIENTE',
        canceledAt: null,
      },
      select: { loanId: true, clientId: true, monto: true },
    })
    for (const t of transfersPendientes) {
      // Buscamos por (clientId, loanId) para que si un cliente tiene
      // varios loans, los pendientes de cada loan se apliquen al que
      // corresponde.
      const key = `${t.clientId}::${t.loanId}`
      const row = acc.get(key)
      if (row) row.transfPendientes += Number(t.monto)
    }
  }

  // Después de restar transferencias pendientes, partimos en 2 cubetas:
  //  1) Calendario vigente — todavía le quedan pagos a futuro.
  //  2) Calendario recién vencido — plan ya terminó pero la última
  //     cuota venció hace ≤ 14 días. Aún recuperables.
  // Los calendarios vencidos más antiguos (>14 d) no entran: son
  // defaulted y van por otro flujo.
  const base = Array.from(acc.values()).filter((r) => {
    if (r.cuotasVencidas <= 0) return false
    if (r.transfPendientes >= r.pendiente) return false
    return true
  })
  let rows = base.filter((r) => r.proximaVence !== null)
  let rowsRecienVencido = base.filter(
    (r) => r.proximaVence === null && r.diasAtrasoMin <= 14,
  )

  if (q) {
    const match = (r: Row) =>
      r.nombre.toLowerCase().includes(q) || (r.telefono ?? '').includes(q)
    rows = rows.filter(match)
    rowsRecienVencido = rowsRecienVencido.filter(match)
  }

  function agruparPorSuc(src: Row[]): Sucursal[] {
    const porSuc = new Map<string, Sucursal>()
    for (const r of src) {
      const suc = porSuc.get(r.branchId) ?? {
        branchId:     r.branchId,
        branchNombre: r.branchNombre,
        coords:       [] as Grupo[],
        totalPendiente: 0,
        totalClientes:  0,
      }
      let coord = suc.coords.find((c) => c.cobradorId === r.cobradorId)
      if (!coord) {
        coord = { cobradorId: r.cobradorId, cobradorNombre: r.cobradorNombre, rows: [], totalPendiente: 0, totalClientes: 0 }
        suc.coords.push(coord)
      }
      const saldoReal = Math.max(0, r.pendiente - r.transfPendientes)
      coord.rows.push(r)
      coord.totalPendiente += saldoReal
      coord.totalClientes  += 1
      suc.totalPendiente  += saldoReal
      suc.totalClientes   += 1
      porSuc.set(r.branchId, suc)
    }
    // Ordenar: dentro de cada coord, por días de atraso desc. Dentro
    // de sucursal, coords con más monto pendiente primero. Sucursales
    // por # de clientes desc (así las zonas con más rezago salen arriba).
    const sucursales = Array.from(porSuc.values())
    for (const suc of sucursales) {
      for (const c of suc.coords) c.rows.sort((a, b) => b.diasAtraso - a.diasAtraso || b.pendiente - a.pendiente)
      suc.coords.sort((a, b) => b.totalPendiente - a.totalPendiente || a.cobradorNombre.localeCompare(b.cobradorNombre))
    }
    sucursales.sort((a, b) => b.totalClientes - a.totalClientes || a.branchNombre.localeCompare(b.branchNombre))
    return sucursales
  }

  const sucursales = agruparPorSuc(rows)
  const sucursalesRecienVencido = agruparPorSuc(rowsRecienVencido)

  // Para los filtros: lista de sucursales y lista de coordinadores.
  const todasSucursales = await prisma.branch.findMany({
    where:  { companyId: companyId!, activa: true },
    select: { id: true, nombre: true },
    orderBy:{ nombre: 'asc' },
  })
  const todosCoords = await prisma.user.findMany({
    where: {
      companyId: companyId!,
      activo: true,
      rol: { in: ['COORDINADOR', 'COBRADOR', 'GERENTE', 'GERENTE_ZONAL'] },
      ...(filtroSucursal ? { branchId: filtroSucursal } : {}),
    },
    select: { id: true, nombre: true, branchId: true },
    orderBy: { nombre: 'asc' },
  })

  const totalClientesTodo = rows.length
  const totalPendienteTodo = rows.reduce(
    (s, r) => s + Math.max(0, r.pendiente - r.transfPendientes),
    0,
  )
  const totalRecienVencido = rowsRecienVencido.length
  const totalPendienteRecienVencido = rowsRecienVencido.reduce(
    (s, r) => s + Math.max(0, r.pendiente - r.transfPendientes),
    0,
  )

  return (
    <div className="p-6 space-y-6 max-w-7xl mx-auto">
      <Link href="/reportes" className="inline-flex items-center gap-2 text-sm text-muted-foreground hover:text-foreground">
        <ArrowLeft className="h-4 w-4" /> Volver a Reportes
      </Link>

      <div>
        <h1 className="text-2xl font-bold flex items-center gap-2">
          <AlertTriangle className="h-6 w-6 text-amber-400" />
          Clientes activos en atraso
        </h1>
        <p className="text-sm text-muted-foreground">
          Lista por sucursal y coordinador de clientes con préstamo activo que ya tienen cuotas vencidas. Útil para armar llamadas / visitas de esta semana y buscar que queden al corriente.
        </p>
      </div>

      {/* KPIs */}
      <div className="grid grid-cols-2 sm:grid-cols-4 gap-3">
        <Card className="p-4">
          <div className="flex items-center gap-3">
            <div className="rounded-xl p-2 bg-amber-500/15"><AlertTriangle className="h-5 w-5 text-amber-400" /></div>
            <div>
              <p className="text-[11px] uppercase tracking-wider text-muted-foreground">Vigentes en atraso</p>
              <p className="text-2xl font-bold">{totalClientesTodo}</p>
            </div>
          </div>
        </Card>
        <Card className="p-4">
          <div className="flex items-center gap-3">
            <div className="rounded-xl p-2 bg-rose-500/15"><AlertTriangle className="h-5 w-5 text-rose-400" /></div>
            <div>
              <p className="text-[11px] uppercase tracking-wider text-muted-foreground">Para al corriente</p>
              <p className="text-2xl font-bold">{formatMoney(totalPendienteTodo)}</p>
            </div>
          </div>
        </Card>
        <Card className="p-4">
          <div className="flex items-center gap-3">
            <div className="rounded-xl p-2 bg-orange-500/15"><AlertTriangle className="h-5 w-5 text-orange-400" /></div>
            <div>
              <p className="text-[11px] uppercase tracking-wider text-muted-foreground">Recién vencidos (≤2 sem)</p>
              <p className="text-2xl font-bold">{totalRecienVencido}</p>
              {totalRecienVencido > 0 && (
                <p className="text-[10px] text-orange-300 tabular-nums">{formatMoney(totalPendienteRecienVencido)}</p>
              )}
            </div>
          </div>
        </Card>
        <Card className="p-4">
          <div className="flex items-center gap-3">
            <div className="rounded-xl p-2 bg-primary-500/15"><Building2 className="h-5 w-5 text-primary-300" /></div>
            <div>
              <p className="text-[11px] uppercase tracking-wider text-muted-foreground">Sucursales con rezago</p>
              <p className="text-2xl font-bold">{sucursales.length}</p>
            </div>
          </div>
        </Card>
      </div>

      {/* Filtros simples server-side (query params) */}
      <form method="get" className="flex flex-wrap items-end gap-2 pb-3 border-b border-border/40">
        <div>
          <label className="block text-[10px] uppercase tracking-wider text-muted-foreground mb-1">Sucursal</label>
          <select name="sucursal" defaultValue={filtroSucursal ?? ''}
            className="rounded-xl border border-border/60 bg-card px-3 py-2 text-sm">
            <option value="">Todas</option>
            {todasSucursales.map((b) => (
              <option key={b.id} value={b.id}>{b.nombre}</option>
            ))}
          </select>
        </div>
        <div>
          <label className="block text-[10px] uppercase tracking-wider text-muted-foreground mb-1">Coordinador</label>
          <select name="coord" defaultValue={filtroCoord ?? ''}
            className="rounded-xl border border-border/60 bg-card px-3 py-2 text-sm">
            <option value="">Todos</option>
            {todosCoords.map((u) => (
              <option key={u.id} value={u.id}>{u.nombre}</option>
            ))}
          </select>
        </div>
        <div className="flex-1 min-w-[220px]">
          <label className="block text-[10px] uppercase tracking-wider text-muted-foreground mb-1">Buscar</label>
          <div className="relative">
            <Search className="absolute left-2.5 top-2.5 h-4 w-4 text-muted-foreground" />
            <input type="search" name="q" defaultValue={q}
              placeholder="Nombre o teléfono…"
              className="w-full rounded-xl border border-border/60 bg-card px-3 py-2 pl-9 text-sm" />
          </div>
        </div>
        <button type="submit" className="rounded-xl border border-primary-500/40 bg-primary-500/10 hover:bg-primary-500/20 px-4 py-2 text-sm text-primary-200">
          Aplicar filtros
        </button>
        {(filtroSucursal || filtroCoord || q) && (
          <Link href="/reportes/clientes-en-atraso" className="rounded-xl border border-border/60 hover:bg-muted/40 px-4 py-2 text-sm">
            Limpiar
          </Link>
        )}
      </form>

      <section className="space-y-3">
        <div className="flex items-center gap-2 border-b border-border/50 pb-2">
          <AlertTriangle className="h-5 w-5 text-rose-400" />
          <h2 className="text-base font-bold">Con calendario vigente</h2>
          <span className="text-xs text-muted-foreground">
            ({totalClientesTodo}) · Todavía les quedan cuotas a futuro — recuperables esta semana
          </span>
        </div>
        {renderSucursales(sucursales, 'Nadie en atraso con los filtros actuales.')}
      </section>

      <section className="space-y-3">
        <div className="flex items-center gap-2 border-b border-border/50 pb-2">
          <AlertTriangle className="h-5 w-5 text-orange-400" />
          <h2 className="text-base font-bold">Calendario recién vencido (≤ 2 semanas)</h2>
          <span className="text-xs text-muted-foreground">
            ({totalRecienVencido}) · Plan de pagos ya terminó pero la última cuota venció hace 14 días o menos
          </span>
        </div>
        {renderSucursales(sucursalesRecienVencido, 'Ningún cliente con calendario recién vencido en esta ventana.')}
      </section>
    </div>
  )
}
