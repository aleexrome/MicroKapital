'use client'

import { useState, Fragment } from 'react'
import { Card } from '@/components/ui/card'
import { Calendar, ChevronDown, ChevronUp, Banknote, CreditCard, ArrowRightLeft } from 'lucide-react'

type Pago = {
  id:            string
  clienteNombre: string
  monto:         number
  metodoPago:    'CASH' | 'CARD' | 'TRANSFER'
  fechaHora:     string
  statusTransferencia: 'PENDIENTE' | 'VERIFICADO' | 'RECHAZADO' | null
}
type Row = {
  branchNombre:   string
  cobradorNombre: string
  efectivo:       number
  tarjeta:        number
  transferencia:  number
  total:          number
  pagos:          Pago[]
}
type Dia = {
  fecha: string
  rows:  Row[]
  subtotal: {
    efectivo:      number
    tarjeta:       number
    transferencia: number
    total:         number
    fisico:        number
  }
}
type Total = {
  efectivo:      number
  tarjeta:       number
  transferencia: number
  total:         number
  fisico:        number
}

interface Props {
  dias: Dia[]
  totalSemana: Total
  sucursales: string[]
  desde: string
  hasta: string
}

function money(n: number) {
  return `$${n.toLocaleString('es-MX', { minimumFractionDigits: 0, maximumFractionDigits: 0 })}`
}
function money2(n: number) {
  return `$${n.toLocaleString('es-MX', { minimumFractionDigits: 2, maximumFractionDigits: 2 })}`
}
function dowLabel(ymd: string): string {
  const [y, m, d] = ymd.split('-').map(Number)
  const date = new Date(Date.UTC(y, (m ?? 1) - 1, d ?? 1, 12))
  return date.toLocaleDateString('es-MX', { weekday: 'long', day: '2-digit', month: 'short', timeZone: 'UTC' })
}
function horaCdmx(iso: string): string {
  return new Date(iso).toLocaleTimeString('es-MX', {
    hour: '2-digit', minute: '2-digit', hour12: true, timeZone: 'America/Mexico_City',
  })
}
function metodoLabel(m: Pago['metodoPago']) {
  return m === 'CASH' ? 'Efectivo' : m === 'CARD' ? 'Tarjeta' : 'Transfer.'
}
function metodoColor(m: Pago['metodoPago']) {
  return m === 'CASH' ? 'text-emerald-300' : m === 'CARD' ? 'text-sky-300' : 'text-amber-300'
}

/**
 * Detalle semanal "Cortes del día" — mismo cálculo que la tabla de /banca
 * (Payment filtrado por sucursal del cobrador). 7 días (sáb→vie),
 * incluye sábado y domingo. Cada fila cobrador es expandible para ver
 * cada cobro individual (cliente, hora, monto, método).
 */
export function CortesSemanaDetalleSection({ dias, totalSemana, sucursales, desde, hasta }: Props) {
  // Por default abrir solo los días con movimiento.
  const [diaOpen, setDiaOpen] = useState<Record<string, boolean>>(
    Object.fromEntries(dias.map((d) => [d.fecha, d.rows.length > 0])),
  )
  const [rowOpen, setRowOpen] = useState<Record<string, boolean>>({})

  const desdeLabel = new Date(desde).toLocaleDateString('es-MX', { day: '2-digit', month: 'short', timeZone: 'America/Mexico_City' })
  const hastaLabel = new Date(hasta).toLocaleDateString('es-MX', { day: '2-digit', month: 'short', timeZone: 'America/Mexico_City' })

  return (
    <section className="space-y-3">
      <div className="flex items-center justify-between flex-wrap gap-2">
        <h2 className="text-sm font-semibold uppercase tracking-wider text-muted-foreground flex items-center gap-2">
          <Calendar className="h-4 w-4" />
          Cortes del día — semana actual ({desdeLabel} → {hastaLabel})
        </h2>
        <span className="text-[11px] text-muted-foreground italic">
          Mismo cálculo que Banca · {sucursales.length === 0 ? 'sin sucursales' : sucursales.join(' · ')}
        </span>
      </div>

      <Card className="p-4 space-y-3">
        <div className="grid grid-cols-2 md:grid-cols-5 gap-3 border border-border/40 rounded-md p-3 bg-muted/20">
          <Tile label="Efectivo"      value={totalSemana.efectivo}      color="text-emerald-300" />
          <Tile label="Tarjeta"       value={totalSemana.tarjeta}       color="text-sky-300" />
          <Tile label="Transferencia" value={totalSemana.transferencia} color="text-amber-300" />
          <Tile label="Físico (ef+tj)" value={totalSemana.fisico}       color="text-foreground" strong />
          <Tile label="Total semana"  value={totalSemana.total}         color="text-primary-200" strong />
        </div>

        <div className="space-y-2">
          {dias.map((d) => {
            const vacio = d.rows.length === 0
            const open = !!diaOpen[d.fecha]
            return (
              <div key={d.fecha} className="border border-border/40 rounded-md overflow-hidden">
                <button
                  type="button"
                  onClick={() => !vacio && setDiaOpen((e) => ({ ...e, [d.fecha]: !e[d.fecha] }))}
                  disabled={vacio}
                  className="w-full flex items-center justify-between gap-2 px-3 py-2 bg-muted/20 hover:bg-muted/30 disabled:cursor-default disabled:opacity-60"
                >
                  <div className="flex items-center gap-2">
                    <span className="capitalize text-sm font-medium">{dowLabel(d.fecha)}</span>
                    {vacio && <span className="text-[10px] text-muted-foreground italic">sin cobros</span>}
                  </div>
                  <div className="flex items-center gap-3 text-xs">
                    <span className="tabular-nums text-emerald-300">{money(d.subtotal.efectivo)}</span>
                    <span className="tabular-nums text-sky-300">{money(d.subtotal.tarjeta)}</span>
                    <span className="tabular-nums text-amber-300">{money(d.subtotal.transferencia)}</span>
                    <span className="tabular-nums font-semibold">{money(d.subtotal.total)}</span>
                    {!vacio && (open ? <ChevronUp className="h-4 w-4 text-muted-foreground" /> : <ChevronDown className="h-4 w-4 text-muted-foreground" />)}
                  </div>
                </button>
                {open && !vacio && (
                  <div className="overflow-x-auto">
                    <table className="w-full text-xs">
                      <thead className="bg-muted/10 text-muted-foreground">
                        <tr>
                          <th className="w-6"></th>
                          <th className="text-left px-3 py-1.5 font-medium">Sucursal</th>
                          <th className="text-left px-3 py-1.5 font-medium">Cobrador</th>
                          <th className="text-right px-3 py-1.5 font-medium">Efectivo</th>
                          <th className="text-right px-3 py-1.5 font-medium">Tarjeta</th>
                          <th className="text-right px-3 py-1.5 font-medium">Transfer.</th>
                          <th className="text-right px-3 py-1.5 font-medium">Total</th>
                          <th className="text-right px-3 py-1.5 font-medium"># cobros</th>
                        </tr>
                      </thead>
                      <tbody className="divide-y divide-border/30">
                        {d.rows.map((r, i) => {
                          const rowKey = `${d.fecha}|${i}`
                          const rOpen = !!rowOpen[rowKey]
                          return (
                            <Fragment key={rowKey}>
                              <tr
                                className="hover:bg-muted/10 cursor-pointer"
                                onClick={() => setRowOpen((e) => ({ ...e, [rowKey]: !e[rowKey] }))}
                                title="Click para ver los cobros individuales"
                              >
                                <td className="px-2 py-1.5 text-center text-muted-foreground">
                                  {rOpen ? <ChevronUp className="h-3 w-3 inline" /> : <ChevronDown className="h-3 w-3 inline" />}
                                </td>
                                <td className="px-3 py-1.5 text-muted-foreground">{r.branchNombre}</td>
                                <td className="px-3 py-1.5">{r.cobradorNombre}</td>
                                <td className="px-3 py-1.5 text-right tabular-nums text-emerald-300">{r.efectivo > 0 ? money(r.efectivo) : '—'}</td>
                                <td className="px-3 py-1.5 text-right tabular-nums text-sky-300">{r.tarjeta > 0 ? money(r.tarjeta) : '—'}</td>
                                <td className="px-3 py-1.5 text-right tabular-nums text-amber-300">{r.transferencia > 0 ? money(r.transferencia) : '—'}</td>
                                <td className="px-3 py-1.5 text-right tabular-nums font-semibold">{money(r.total)}</td>
                                <td className="px-3 py-1.5 text-right tabular-nums text-muted-foreground">{r.pagos.length}</td>
                              </tr>
                              {rOpen && (
                                <tr className="bg-background/30">
                                  <td></td>
                                  <td colSpan={7} className="p-0">
                                    <div className="px-3 py-2">
                                      <div className="text-[10px] uppercase tracking-wider text-muted-foreground mb-1">
                                        Cobros ({r.pagos.length})
                                      </div>
                                      <table className="w-full text-[11px]">
                                        <thead className="text-muted-foreground">
                                          <tr>
                                            <th className="text-left py-0.5 pr-2 font-normal w-14">Hora</th>
                                            <th className="text-left py-0.5 pr-2 font-normal">Cliente</th>
                                            <th className="text-left py-0.5 pr-2 font-normal w-24">Método</th>
                                            <th className="text-right py-0.5 pl-2 font-normal w-24">Monto</th>
                                          </tr>
                                        </thead>
                                        <tbody>
                                          {r.pagos.map((p) => (
                                            <tr key={p.id} className="border-t border-border/20">
                                              <td className="py-0.5 pr-2 text-muted-foreground tabular-nums">{horaCdmx(p.fechaHora)}</td>
                                              <td className="py-0.5 pr-2">{p.clienteNombre}</td>
                                              <td className={`py-0.5 pr-2 ${metodoColor(p.metodoPago)}`}>
                                                <span className="inline-flex items-center gap-1">
                                                  {p.metodoPago === 'CASH' ? <Banknote className="h-3 w-3" />
                                                    : p.metodoPago === 'CARD' ? <CreditCard className="h-3 w-3" />
                                                    : <ArrowRightLeft className="h-3 w-3" />}
                                                  {metodoLabel(p.metodoPago)}
                                                  {p.metodoPago === 'TRANSFER' && p.statusTransferencia === 'PENDIENTE' && (
                                                    <span className="ml-1 text-[9px] uppercase text-amber-400">pend.</span>
                                                  )}
                                                </span>
                                              </td>
                                              <td className="py-0.5 pl-2 text-right tabular-nums">{money2(p.monto)}</td>
                                            </tr>
                                          ))}
                                        </tbody>
                                      </table>
                                    </div>
                                  </td>
                                </tr>
                              )}
                            </Fragment>
                          )
                        })}
                        <tr className="bg-muted/15 border-t border-border/40">
                          <td></td>
                          <td className="px-3 py-1.5 font-semibold" colSpan={2}>Subtotal</td>
                          <td className="px-3 py-1.5 text-right tabular-nums font-semibold text-emerald-300">{money(d.subtotal.efectivo)}</td>
                          <td className="px-3 py-1.5 text-right tabular-nums font-semibold text-sky-300">{money(d.subtotal.tarjeta)}</td>
                          <td className="px-3 py-1.5 text-right tabular-nums font-semibold text-amber-300">{money(d.subtotal.transferencia)}</td>
                          <td className="px-3 py-1.5 text-right tabular-nums font-bold">{money(d.subtotal.total)}</td>
                          <td></td>
                        </tr>
                      </tbody>
                    </table>
                  </div>
                )}
              </div>
            )
          })}
        </div>
      </Card>
    </section>
  )
}

function Tile({ label, value, color, strong }: { label: string; value: number; color: string; strong?: boolean }) {
  return (
    <div>
      <div className="text-[10px] uppercase tracking-wider text-muted-foreground">{label}</div>
      <div className={`tabular-nums ${strong ? 'text-base font-bold' : 'text-sm font-semibold'} ${color}`}>
        {money(value)}
      </div>
    </div>
  )
}
