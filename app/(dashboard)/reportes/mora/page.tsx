export const dynamic = 'force-dynamic'

import { getSession } from '@/lib/session'
import { redirect } from 'next/navigation'
import Link from 'next/link'
import { prisma } from '@/lib/prisma'
import { Card, CardContent, CardHeader, CardTitle } from '@/components/ui/card'
import { ArrowLeft, AlertTriangle, Users } from 'lucide-react'
import { formatMoney } from '@/lib/utils'
import { MetricCard } from '@/components/dashboard/MetricCard'
import { FiltrosBar } from '@/components/reportes/FiltrosBar'
import { parseFiltrosFromSearchParams } from '@/lib/reportes/filterParse'
import { ReportBarChart, ReportPieChart } from '@/components/reportes/Charts'
import { ImprimirReporteButton, type SeccionReporte } from '@/components/reportes/ImprimirReporteButton'
import { getMoraSnapshot, getFiltrosOpciones, getTransferenciasPendientesSnapshot } from '@/lib/reportes/queries'
import { Clock } from 'lucide-react'

const ALLOWED_ROLES = [
  'DIRECTOR_GENERAL', 'DIRECTOR_COMERCIAL', 'GERENTE_ZONAL', 'GERENTE',
  'COORDINADOR', 'COBRADOR',
] as const

const BUCKET_COLORS: Record<string, string> = {
  '1-7':  '#fbbf24',
  '8-15': '#f97316',
  '16+':  '#f43f5e',
}

const TIPO_LABEL: Record<string, string> = {
  SOLIDARIO: 'Solidario',
  INDIVIDUAL: 'Individual',
  AGIL: 'Ágil',
  FIDUCIARIO: 'Fiduciario',
}

type ClienteMoraRow = {
  clientId: string
  nombre: string
  telefono: string | null
  tipo: string
  branchNombre: string
  cobradorNombre: string
  avalNombre: string | null
  avalTelefono: string | null
  pagosVencidos: number
  diasMax: number
  monto: number
}

function renderClienteRow(c: ClienteMoraRow) {
  return (
    <tr key={c.clientId} className="hover:bg-secondary/30">
      <td className="px-4 py-2 font-medium truncate">{c.nombre}</td>
      <td className="px-4 py-2 text-muted-foreground tabular-nums whitespace-nowrap">{c.telefono ?? '—'}</td>
      <td className="px-4 py-2 text-muted-foreground truncate">{TIPO_LABEL[c.tipo] ?? c.tipo}</td>
      <td className="px-4 py-2 text-muted-foreground truncate">{c.branchNombre}</td>
      <td className="px-4 py-2 text-muted-foreground truncate">{c.cobradorNombre}</td>
      <td className="px-4 py-2 text-muted-foreground truncate">{c.avalNombre ?? '—'}</td>
      <td className="px-4 py-2 text-muted-foreground tabular-nums whitespace-nowrap">{c.avalTelefono ?? '—'}</td>
      <td className="px-4 py-2 text-right tabular-nums">{c.pagosVencidos}</td>
      <td className={`px-4 py-2 text-right tabular-nums ${
        c.diasMax > 15 ? 'text-rose-500 font-semibold'
        : c.diasMax > 7 ? 'text-orange-500'
        : 'text-amber-500'
      }`}>{c.diasMax}</td>
      <td className="px-4 py-2 text-right money tabular-nums text-rose-400">
        {formatMoney(c.monto)}
      </td>
    </tr>
  )
}

export default async function MoraReportePage({
  searchParams,
}: {
  searchParams: Record<string, string | string[] | undefined>
}) {
  const session = await getSession()
  if (!session?.user) redirect('/login')
  const { rol, companyId } = session.user
  if (!ALLOWED_ROLES.includes(rol as typeof ALLOWED_ROLES[number])) redirect('/dashboard')

  const accessUser = {
    id: session.user.id,
    rol,
    branchId: session.user.branchId,
    zonaBranchIds: session.user.zonaBranchIds,
  }

  const { filtros } = parseFiltrosFromSearchParams(searchParams)
  const [snapshot, transferPend, opciones, empresa] = await Promise.all([
    getMoraSnapshot(accessUser, companyId!, filtros),
    getTransferenciasPendientesSnapshot(accessUser, companyId!),
    getFiltrosOpciones(accessUser, companyId!),
    prisma.company.findUnique({ where: { id: companyId! }, select: { nombre: true } }),
  ])

  const dataBuckets = snapshot.buckets.map((b) => ({
    name: `${b.rango} días`,
    value: b.monto,
    color: BUCKET_COLORS[b.rango],
  })).filter((x) => x.value > 0)

  const dataPorSucursal = snapshot.porSucursal.slice(0, 10).map((s) => ({
    nombre: s.nombre,
    monto: s.monto,
  }))

  const seccionesPrint: SeccionReporte[] = [
    {
      tipo: 'metricas',
      titulo: 'Resumen',
      items: [
        { label: 'Mora total', valor: formatMoney(snapshot.total) },
        { label: 'Pagos en mora', valor: snapshot.numSchedules.toLocaleString('es-MX') },
        { label: 'Clientes en mora', valor: snapshot.numClientes.toLocaleString('es-MX') },
      ],
    },
    {
      tipo: 'tabla',
      titulo: 'Por edad de mora',
      headers: ['Rango', 'Pagos', 'Monto'],
      rightAlign: [1, 2],
      rows: snapshot.buckets.map((b) => [`${b.rango} días`, b.count, formatMoney(b.monto)]),
      footer: ['Total', snapshot.numSchedules, formatMoney(snapshot.total)],
    },
    {
      tipo: 'tabla',
      titulo: 'Por sucursal',
      headers: ['Sucursal', 'Pagos', 'Mora'],
      rightAlign: [1, 2],
      rows: snapshot.porSucursal.map((s) => [s.nombre, s.count, formatMoney(s.monto)]),
    },
    {
      tipo: 'tabla',
      titulo: 'Por cobrador',
      headers: ['Cobrador', 'Pagos', 'Mora'],
      rightAlign: [1, 2],
      rows: snapshot.porCobrador.map((c) => [c.nombre, c.count, formatMoney(c.monto)]),
    },
    // Detalle cliente por cliente — la sección que Dirección pidió
    // para poder ver e imprimir quiénes son los deudores concretos.
    // Se agrupa igual que el print de rutas:
    //   - primero los grupos solidarios (una fila-encabezado por grupo
    //     con nombre, integrantes y total del grupo), y
    //   - al final un bloque "Individuales y Ágiles" con los que no
    //     pertenecen a un grupo solidario.
    (() => {
      const clientes = snapshot.clientes
      const solidarios = clientes.filter((c) => c.tipo === 'SOLIDARIO')
      const otros      = clientes.filter((c) => c.tipo !== 'SOLIDARIO')

      const grupos = new Map<string, typeof clientes>()
      for (const c of solidarios) {
        const key = c.nombreGrupo ?? 'Sin grupo asignado'
        const arr = grupos.get(key) ?? []
        arr.push(c)
        grupos.set(key, arr)
      }
      const nombresOrdenados = Array.from(grupos.keys())
        .sort((a, b) => a.localeCompare(b, 'es', { sensitivity: 'base' }))

      const rows: Array<Array<string | number> | { groupHeader: string }> = []
      for (const nombre of nombresOrdenados) {
        const filas = grupos.get(nombre)!
        const totalGrupo = filas.reduce((s, c) => s + c.monto, 0)
        rows.push({
          groupHeader: `Grupo: ${nombre} · ${filas.length} integrante${filas.length === 1 ? '' : 's'} · Total ${formatMoney(totalGrupo)}`,
        })
        for (const c of filas) {
          rows.push([
            c.nombre, c.telefono ?? '—',
            TIPO_LABEL[c.tipo] ?? c.tipo, c.branchNombre, c.cobradorNombre,
            c.avalNombre ?? '—', c.avalTelefono ?? '—',
            c.pagosVencidos, c.diasMax, formatMoney(c.monto),
          ])
        }
      }
      if (otros.length > 0) {
        const totalOtros = otros.reduce((s, c) => s + c.monto, 0)
        rows.push({
          groupHeader: `Individuales y Ágiles · ${otros.length} · Total ${formatMoney(totalOtros)}`,
        })
        for (const c of otros) {
          rows.push([
            c.nombre, c.telefono ?? '—',
            TIPO_LABEL[c.tipo] ?? c.tipo, c.branchNombre, c.cobradorNombre,
            c.avalNombre ?? '—', c.avalTelefono ?? '—',
            c.pagosVencidos, c.diasMax, formatMoney(c.monto),
          ])
        }
      }

      return {
        tipo: 'tabla' as const,
        titulo: 'Clientes en mora',
        headers: [
          'Cliente', 'Teléfono',
          'Producto', 'Sucursal', 'Cobrador',
          'Aval', 'Tel. aval',
          'Pagos', 'Días máx', 'Mora',
        ],
        rightAlign: [7, 8, 9],
        rows,
        footer: [
          'Total', '', '', '', '', '', '',
          snapshot.numSchedules, '', formatMoney(snapshot.total),
        ],
      }
    })(),
  ]

  return (
    <div className="p-6 space-y-6">
      <div className="flex flex-wrap items-start justify-between gap-3">
        <div className="flex items-start gap-3">
          <Link href="/reportes" className="rounded-xl p-2 hover:bg-secondary transition-colors">
            <ArrowLeft className="h-4 w-4" />
          </Link>
          <div>
            <h1 className="text-2xl font-bold text-foreground">Mora</h1>
            <p className="text-muted-foreground text-sm">
              Cartera vencida hasta hoy. Buckets por edad: 1-7, 8-15, 16+ días.
            </p>
          </div>
        </div>
        <ImprimirReporteButton
          data={{
            titulo: 'Reporte de mora',
            empresa: empresa?.nombre ?? 'MicroKapital',
            subtitulo: `Corte: ${new Date().toLocaleDateString('es-MX')}`,
            filtros: [],
            secciones: seccionesPrint,
          }}
          landscape
        />
      </div>

      <FiltrosBar branches={opciones.branches} cobradores={opciones.cobradores} hidePeriodo />

      {/* Transferencias pendientes de verificar: parte de los schedules
          en mora pueden tener una transferencia esperando verificacion.
          Es "mora correcta contablemente" (plata no confirmada) pero no
          la del cobrador — es del GZ que no verifica. Lista aqui para
          que Direccion vea cuanto esta colgado. */}
      {transferPend.numPagos > 0 && (
        <Card className="glass-hover-card border-amber-500/40">
          <CardHeader>
            <CardTitle className="text-base flex items-center gap-2">
              <Clock className="h-4 w-4 text-amber-400" />
              Transferencias pendientes de verificar
              <span className="ml-2 text-xs font-normal text-muted-foreground">
                ({transferPend.numPagos} · {formatMoney(transferPend.total)})
              </span>
            </CardTitle>
          </CardHeader>
          <CardContent className="space-y-4">
            <div className="grid grid-cols-3 gap-3">
              <div className="rounded-lg border border-border/60 bg-background/30 p-3">
                <div className="text-xs text-muted-foreground">Menos de 24h</div>
                <div className="text-lg font-semibold tabular-nums">
                  {transferPend.buckets.hoy.count} · {formatMoney(transferPend.buckets.hoy.monto)}
                </div>
              </div>
              <div className="rounded-lg border border-amber-500/40 bg-amber-500/10 p-3">
                <div className="text-xs text-amber-200">1 a 3 días</div>
                <div className="text-lg font-semibold tabular-nums text-amber-100">
                  {transferPend.buckets.unoATres.count} · {formatMoney(transferPend.buckets.unoATres.monto)}
                </div>
              </div>
              <div className="rounded-lg border border-rose-500/40 bg-rose-500/10 p-3">
                <div className="text-xs text-rose-200">Más de 3 días · acción urgente</div>
                <div className="text-lg font-semibold tabular-nums text-rose-100">
                  {transferPend.buckets.masDeTres.count} · {formatMoney(transferPend.buckets.masDeTres.monto)}
                </div>
              </div>
            </div>

            {transferPend.porSucursal.length > 0 && (
              <div className="overflow-x-auto">
                <table className="w-full text-sm">
                  <thead className="bg-secondary/40 text-muted-foreground text-xs uppercase tracking-wide">
                    <tr>
                      <th className="text-left px-3 py-2">Sucursal</th>
                      <th className="text-right px-3 py-2">Pagos</th>
                      <th className="text-right px-3 py-2">Monto</th>
                      <th className="text-right px-3 py-2">Más vieja</th>
                    </tr>
                  </thead>
                  <tbody className="divide-y divide-border/50">
                    {transferPend.porSucursal.map((s) => (
                      <tr key={s.branchId} className="hover:bg-secondary/30">
                        <td className="px-3 py-2 font-medium">{s.nombre}</td>
                        <td className="px-3 py-2 text-right tabular-nums">{s.count}</td>
                        <td className="px-3 py-2 text-right tabular-nums money">{formatMoney(s.monto)}</td>
                        <td className={`px-3 py-2 text-right tabular-nums ${
                          s.masViejoHoras >= 72 ? 'text-rose-400 font-semibold'
                          : s.masViejoHoras >= 24 ? 'text-amber-400'
                          : 'text-muted-foreground'
                        }`}>
                          {s.masViejoHoras < 24
                            ? `${s.masViejoHoras}h`
                            : `${Math.floor(s.masViejoHoras / 24)}d ${s.masViejoHoras % 24}h`}
                        </td>
                      </tr>
                    ))}
                  </tbody>
                </table>
              </div>
            )}

            <div className="text-xs text-muted-foreground">
              Verificalas en <Link href="/transferencias" className="text-primary-400 underline">/transferencias</Link>.
              Una vez verificadas, los schedules asociados pasan a PAID y salen del reporte de mora.
            </div>
          </CardContent>
        </Card>
      )}

      <div className="grid grid-cols-1 sm:grid-cols-3 gap-4">
        <MetricCard
          title="Mora total"
          value={formatMoney(snapshot.total)}
          icon={AlertTriangle}
          color="red"
        />
        <MetricCard
          title="Pagos vencidos"
          value={snapshot.numSchedules.toLocaleString('es-MX')}
          icon={AlertTriangle}
          color="yellow"
        />
        <MetricCard
          title="Clientes en mora"
          value={snapshot.numClientes.toLocaleString('es-MX')}
          icon={Users}
          color="purple"
        />
      </div>

      {snapshot.numSchedules === 0 ? (
        <Card className="glass-hover-card"><CardContent className="p-8 text-center text-muted-foreground">
          Sin mora registrada con los filtros actuales.
        </CardContent></Card>
      ) : (
        <>
          <div className="grid grid-cols-1 lg:grid-cols-2 gap-4">
            <Card className="glass-hover-card">
              <CardHeader><CardTitle className="text-base">Mora por edad</CardTitle></CardHeader>
              <CardContent>
                <ReportPieChart data={dataBuckets} formatter="money" />
              </CardContent>
            </Card>
            <Card className="glass-hover-card">
              <CardHeader><CardTitle className="text-base">Top 10 sucursales con mora</CardTitle></CardHeader>
              <CardContent>
                <ReportBarChart
                  data={dataPorSucursal}
                  xKey="nombre"
                  series={[{ dataKey: 'monto', name: 'Mora', color: '#f43f5e' }]}
                  formatter="money"
                />
              </CardContent>
            </Card>
          </div>

          <Card className="glass-hover-card">
            <CardHeader><CardTitle className="text-base">Detalle por cobrador</CardTitle></CardHeader>
            <CardContent className="p-0 overflow-x-auto max-h-96 overflow-y-auto">
              <table className="w-full text-sm">
                <thead className="bg-secondary/40 text-muted-foreground text-xs uppercase tracking-wide sticky top-0">
                  <tr>
                    <th className="text-left px-4 py-2.5">Cobrador</th>
                    <th className="text-right px-4 py-2.5">Pagos</th>
                    <th className="text-right px-4 py-2.5">Mora</th>
                  </tr>
                </thead>
                <tbody className="divide-y divide-border/50">
                  {snapshot.porCobrador.map((c) => (
                    <tr key={c.cobradorId} className="hover:bg-secondary/30">
                      <td className="px-4 py-2 font-medium truncate">{c.nombre}</td>
                      <td className="px-4 py-2 text-right tabular-nums">{c.count}</td>
                      <td className="px-4 py-2 text-right money tabular-nums text-rose-400">
                        {formatMoney(c.monto)}
                      </td>
                    </tr>
                  ))}
                </tbody>
              </table>
            </CardContent>
          </Card>

          {/* Detalle cliente por cliente — muestra a quién visitar y cuánto
              debe. Respeta los filtros activos (sucursal / cobrador) y también
              se imprime en el reporte de arriba. */}
          <Card className="glass-hover-card">
            <CardHeader>
              <CardTitle className="text-base">
                Clientes en mora
                <span className="ml-2 text-xs font-normal text-muted-foreground">
                  ({snapshot.clientes.length} cliente{snapshot.clientes.length === 1 ? '' : 's'})
                </span>
              </CardTitle>
            </CardHeader>
            <CardContent className="p-0 overflow-x-auto max-h-[36rem] overflow-y-auto">
              <table className="w-full text-sm">
                <thead className="bg-secondary/40 text-muted-foreground text-xs uppercase tracking-wide sticky top-0">
                  <tr>
                    <th className="text-left px-4 py-2.5">Cliente</th>
                    <th className="text-left px-4 py-2.5">Teléfono</th>
                    <th className="text-left px-4 py-2.5">Producto</th>
                    <th className="text-left px-4 py-2.5">Sucursal</th>
                    <th className="text-left px-4 py-2.5">Cobrador</th>
                    <th className="text-left px-4 py-2.5">Aval</th>
                    <th className="text-left px-4 py-2.5">Tel. aval</th>
                    <th className="text-right px-4 py-2.5">Pagos</th>
                    <th className="text-right px-4 py-2.5">Días máx</th>
                    <th className="text-right px-4 py-2.5">Mora</th>
                  </tr>
                </thead>
                <tbody className="divide-y divide-border/50">
                  {(() => {
                    // Mismo agrupamiento que el print: primero grupos
                    // solidarios (con header por grupo + total), después
                    // Individuales y Ágiles al final.
                    const solidarios = snapshot.clientes.filter((c) => c.tipo === 'SOLIDARIO')
                    const otros      = snapshot.clientes.filter((c) => c.tipo !== 'SOLIDARIO')
                    const grupos = new Map<string, typeof snapshot.clientes>()
                    for (const c of solidarios) {
                      const key = c.nombreGrupo ?? 'Sin grupo asignado'
                      const arr = grupos.get(key) ?? []
                      arr.push(c)
                      grupos.set(key, arr)
                    }
                    const nombres = Array.from(grupos.keys())
                      .sort((a, b) => a.localeCompare(b, 'es', { sensitivity: 'base' }))

                    const filas: React.ReactNode[] = []
                    for (const nombre of nombres) {
                      const g = grupos.get(nombre)!
                      const total = g.reduce((s, c) => s + c.monto, 0)
                      filas.push(
                        <tr key={`gh-${nombre}`} className="bg-primary-900/20 text-primary-100">
                          <td colSpan={10} className="px-4 py-2 text-xs font-semibold uppercase tracking-wide">
                            Grupo: {nombre} · {g.length} integrante{g.length === 1 ? '' : 's'} · Total {formatMoney(total)}
                          </td>
                        </tr>,
                      )
                      for (const c of g) filas.push(renderClienteRow(c))
                    }
                    if (otros.length > 0) {
                      const total = otros.reduce((s, c) => s + c.monto, 0)
                      filas.push(
                        <tr key="gh-otros" className="bg-primary-900/20 text-primary-100">
                          <td colSpan={10} className="px-4 py-2 text-xs font-semibold uppercase tracking-wide">
                            Individuales y Ágiles · {otros.length} · Total {formatMoney(total)}
                          </td>
                        </tr>,
                      )
                      for (const c of otros) filas.push(renderClienteRow(c))
                    }
                    return filas
                  })()}
                </tbody>
                <tfoot className="bg-secondary/30 text-sm font-semibold">
                  <tr>
                    <td className="px-4 py-2.5" colSpan={7}>Total</td>
                    <td className="px-4 py-2.5 text-right tabular-nums">{snapshot.numSchedules}</td>
                    <td className="px-4 py-2.5"></td>
                    <td className="px-4 py-2.5 text-right money tabular-nums text-rose-400">
                      {formatMoney(snapshot.total)}
                    </td>
                  </tr>
                </tfoot>
              </table>
            </CardContent>
          </Card>
        </>
      )}
    </div>
  )
}
