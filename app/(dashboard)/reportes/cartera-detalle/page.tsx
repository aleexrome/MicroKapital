export const dynamic = 'force-dynamic'

import { getSession } from '@/lib/session'
import { redirect } from 'next/navigation'
import Link from 'next/link'
import { prisma } from '@/lib/prisma'
import { Card, CardContent, CardHeader, CardTitle } from '@/components/ui/card'
import { ArrowLeft, FileText } from 'lucide-react'
import { formatMoney } from '@/lib/utils'
import { FiltrosBar } from '@/components/reportes/FiltrosBar'
import { parseFiltrosFromSearchParams } from '@/lib/reportes/filterParse'
import { ImprimirReporteButton, type SeccionReporte } from '@/components/reportes/ImprimirReporteButton'
import { getCarteraDetalle, getFiltrosOpciones } from '@/lib/reportes/queries'

// Reporte de Cartera (detalle por cobrador). Dirección pidió un
// imprimible para cada coordinador con todos sus clientes y sus datos
// de contacto, aval, próximo pago y saldo adeudado. Solo para los
// roles de dirección.
const ALLOWED_ROLES = ['DIRECTOR_GENERAL', 'DIRECTOR_COMERCIAL', 'SUPER_ADMIN'] as const

const TIPO_LABEL: Record<string, string> = {
  SOLIDARIO: 'Solidario',
  INDIVIDUAL: 'Individual',
  AGIL: 'Ágil',
  FIDUCIARIO: 'Fiduciario',
}

export default async function CarteraDetallePage({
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
  const [detalle, opciones, empresa] = await Promise.all([
    getCarteraDetalle(accessUser, companyId!, filtros),
    getFiltrosOpciones(accessUser, companyId!),
    prisma.company.findUnique({ where: { id: companyId! }, select: { nombre: true } }),
  ])

  // ─── Agrupar para render e impresión: sucursal → cobrador → clientes
  const bySucursal = new Map<string, {
    nombre: string
    cobradores: Map<string, { nombre: string; rows: typeof detalle.rows }>
  }>()
  for (const r of detalle.rows) {
    let branch = bySucursal.get(r.branchId)
    if (!branch) {
      branch = { nombre: r.branchNombre, cobradores: new Map() }
      bySucursal.set(r.branchId, branch)
    }
    let cob = branch.cobradores.get(r.cobradorId)
    if (!cob) {
      cob = { nombre: r.cobradorNombre, rows: [] }
      branch.cobradores.set(r.cobradorId, cob)
    }
    cob.rows.push(r)
  }
  const sucursalesOrdenadas = Array.from(bySucursal.entries())
    .sort(([, a], [, b]) => a.nombre.localeCompare(b.nombre, 'es'))

  // ─── Sección de impresión: una fila por cliente agrupada por
  //     (sucursal → cobrador). Cada sucursal + cobrador es un groupHeader
  //     para separar bloques en el print.
  const headersPrint = [
    'Cliente', 'Teléfono', 'Domicilio',
    'Aval', 'Tel. aval', 'Dir. aval',
    'Producto', 'Grupo (solidario)',
    'Capital', 'Monto real',
    'Pago', 'Cuota #', 'Monto cuota', 'Adeudado',
  ]
  const printRows: Array<Array<string | number> | { groupHeader: string }> = []
  for (const [, branch] of sucursalesOrdenadas) {
    printRows.push({ groupHeader: `Sucursal: ${branch.nombre}` })
    const cobradoresOrdenados = Array.from(branch.cobradores.entries())
      .sort(([, a], [, b]) => a.nombre.localeCompare(b.nombre, 'es'))
    for (const [, cob] of cobradoresOrdenados) {
      const capitalCob = cob.rows.reduce((s, r) => s + r.capitalOtorgado, 0)
      const adeudadoCob = cob.rows.reduce((s, r) => s + r.totalAdeudado, 0)
      printRows.push({
        groupHeader: `Cobrador: ${cob.nombre} · ${cob.rows.length} clientes · Capital ${formatMoney(capitalCob)} · Adeudado ${formatMoney(adeudadoCob)}`,
      })
      for (const r of cob.rows) {
        printRows.push([
          r.clienteNombre,
          r.clienteTelefono ?? '—',
          r.clienteDomicilio ?? '—',
          r.avalNombre ?? '—',
          r.avalTelefono ?? '—',
          r.avalDireccion ?? '—',
          TIPO_LABEL[r.tipo] ?? r.tipo,
          r.grupoNombre ?? '—',
          formatMoney(r.capitalOtorgado),
          formatMoney(r.montoReal),
          formatMoney(r.pagoPorPeriodo),
          r.numeroProximoPago ? `${r.numeroProximoPago}/${r.plazo}` : '—',
          r.montoProximoPago != null ? formatMoney(r.montoProximoPago) : '—',
          formatMoney(r.totalAdeudado),
        ])
      }
    }
  }
  const totalCapital = detalle.rows.reduce((s, r) => s + r.capitalOtorgado, 0)
  const totalAdeudado = detalle.rows.reduce((s, r) => s + r.totalAdeudado, 0)
  const seccionesPrint: SeccionReporte[] = [
    {
      tipo: 'metricas',
      titulo: 'Resumen',
      items: [
        { label: 'Créditos activos', valor: detalle.rows.length.toLocaleString('es-MX') },
        { label: 'Capital total', valor: formatMoney(totalCapital) },
        { label: 'Adeudado total', valor: formatMoney(totalAdeudado) },
      ],
    },
    {
      tipo: 'tabla',
      titulo: 'Detalle de cartera',
      headers: headersPrint,
      rightAlign: [8, 9, 10, 12, 13],
      rows: printRows,
      footer: [
        'Total', '', '', '', '', '', '', '',
        formatMoney(totalCapital), '', '', '', '', formatMoney(totalAdeudado),
      ],
    },
  ]

  return (
    <div className="p-6 space-y-6">
      <div className="flex flex-wrap items-start justify-between gap-3">
        <div className="flex items-start gap-3">
          <Link href="/reportes" className="rounded-xl p-2 hover:bg-secondary transition-colors">
            <ArrowLeft className="h-4 w-4" />
          </Link>
          <div>
            <h1 className="text-2xl font-bold text-foreground">Reporte de cartera (detalle)</h1>
            <p className="text-muted-foreground text-sm">
              Clientes activos por sucursal y cobrador, con datos de contacto, aval, próximo pago y saldo adeudado. Para generar el archivo de un coordinador, filtra por él y aprieta "Imprimir".
            </p>
          </div>
        </div>
        <ImprimirReporteButton
          data={{
            titulo: 'Reporte de cartera (detalle por cobrador)',
            empresa: empresa?.nombre ?? 'MicroKapital',
            subtitulo: `Corte: ${new Date().toLocaleDateString('es-MX')}`,
            filtros: [],
            secciones: seccionesPrint,
          }}
          landscape
        />
      </div>

      <FiltrosBar branches={opciones.branches} cobradores={opciones.cobradores} hidePeriodo />

      {detalle.rows.length === 0 ? (
        <Card className="glass-hover-card">
          <CardContent className="p-8 text-center text-muted-foreground">
            Sin cartera activa con los filtros actuales.
          </CardContent>
        </Card>
      ) : (
        sucursalesOrdenadas.map(([branchId, branch]) => (
          <div key={branchId} className="space-y-3">
            <h2 className="text-base font-semibold flex items-center gap-2">
              <FileText className="h-4 w-4 text-primary-400" />
              {branch.nombre}
            </h2>
            {Array.from(branch.cobradores.entries())
              .sort(([, a], [, b]) => a.nombre.localeCompare(b.nombre, 'es'))
              .map(([cobradorId, cob]) => {
                const capitalCob = cob.rows.reduce((s, r) => s + r.capitalOtorgado, 0)
                const adeudadoCob = cob.rows.reduce((s, r) => s + r.totalAdeudado, 0)
                return (
                  <Card key={cobradorId} className="glass-hover-card">
                    <CardHeader>
                      <CardTitle className="text-sm flex items-center justify-between flex-wrap gap-2">
                        <span>{cob.nombre}</span>
                        <span className="text-xs font-normal text-muted-foreground">
                          {cob.rows.length} cliente{cob.rows.length === 1 ? '' : 's'} · Capital {formatMoney(capitalCob)} · Adeudado {formatMoney(adeudadoCob)}
                        </span>
                      </CardTitle>
                    </CardHeader>
                    <CardContent className="p-0 overflow-x-auto">
                      <table className="w-full text-xs">
                        <thead className="bg-secondary/40 text-muted-foreground uppercase tracking-wide">
                          <tr>
                            <th className="text-left px-3 py-2">Cliente</th>
                            <th className="text-left px-3 py-2">Tel.</th>
                            <th className="text-left px-3 py-2">Domicilio</th>
                            <th className="text-left px-3 py-2">Aval</th>
                            <th className="text-left px-3 py-2">Tel. aval</th>
                            <th className="text-left px-3 py-2">Dir. aval</th>
                            <th className="text-left px-3 py-2">Producto</th>
                            <th className="text-left px-3 py-2">Grupo</th>
                            <th className="text-right px-3 py-2">Capital</th>
                            <th className="text-right px-3 py-2">Monto real</th>
                            <th className="text-right px-3 py-2">Pago</th>
                            <th className="text-right px-3 py-2">Cuota #</th>
                            <th className="text-right px-3 py-2">Monto cuota</th>
                            <th className="text-right px-3 py-2">Adeudado</th>
                          </tr>
                        </thead>
                        <tbody className="divide-y divide-border/40">
                          {cob.rows.map((r) => (
                            <tr key={r.loanId} className="hover:bg-secondary/20">
                              <td className="px-3 py-2 font-medium">{r.clienteNombre}</td>
                              <td className="px-3 py-2 text-muted-foreground tabular-nums">{r.clienteTelefono ?? '—'}</td>
                              <td className="px-3 py-2 text-muted-foreground max-w-[18rem] truncate" title={r.clienteDomicilio ?? ''}>{r.clienteDomicilio ?? '—'}</td>
                              <td className="px-3 py-2 text-muted-foreground">{r.avalNombre ?? '—'}</td>
                              <td className="px-3 py-2 text-muted-foreground tabular-nums">{r.avalTelefono ?? '—'}</td>
                              <td className="px-3 py-2 text-muted-foreground max-w-[14rem] truncate" title={r.avalDireccion ?? ''}>{r.avalDireccion ?? '—'}</td>
                              <td className="px-3 py-2 text-muted-foreground">{TIPO_LABEL[r.tipo] ?? r.tipo}</td>
                              <td className="px-3 py-2 text-muted-foreground">{r.grupoNombre ?? '—'}</td>
                              <td className="px-3 py-2 text-right tabular-nums money">{formatMoney(r.capitalOtorgado)}</td>
                              <td className="px-3 py-2 text-right tabular-nums money">{formatMoney(r.montoReal)}</td>
                              <td className="px-3 py-2 text-right tabular-nums money">{formatMoney(r.pagoPorPeriodo)}</td>
                              <td className="px-3 py-2 text-right tabular-nums">{r.numeroProximoPago ? `${r.numeroProximoPago}/${r.plazo}` : '—'}</td>
                              <td className="px-3 py-2 text-right tabular-nums money">{r.montoProximoPago != null ? formatMoney(r.montoProximoPago) : '—'}</td>
                              <td className="px-3 py-2 text-right tabular-nums money text-rose-400">{formatMoney(r.totalAdeudado)}</td>
                            </tr>
                          ))}
                        </tbody>
                      </table>
                    </CardContent>
                  </Card>
                )
              })}
          </div>
        ))
      )}
    </div>
  )
}
