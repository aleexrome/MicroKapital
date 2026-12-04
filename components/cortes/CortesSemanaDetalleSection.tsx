'use client'

import { useState } from 'react'
import { Card } from '@/components/ui/card'
import { Calendar, ChevronDown, ChevronUp } from 'lucide-react'

type Row = {
  branchNombre:   string
  cobradorNombre: string
  efectivo:       number
  tarjeta:        number
  transferencia:  number
  total:          number
}
type Dia = {
  fecha: string // YYYY-MM-DD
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

function dowLabel(ymd: string): string {
  // Reconstruimos el día desde el YMD sin recorrerlo por zona horaria.
  const [y, m, d] = ymd.split('-').map(Number)
  const date = new Date(Date.UTC(y, (m ?? 1) - 1, d ?? 1, 12))
  return date.toLocaleDateString('es-MX', {
    weekday: 'long', day: '2-digit', month: 'short', timeZone: 'UTC',
  })
}

/**
 * Detalle semanal "Cortes del día" — mismo cálculo que la tabla de /banca
 * (Payment filtrado por sucursal del cobrador). Muestra los 7 días de la
 * semana MK (sáb→vie), incluyendo sábado y domingo aunque no haya cobros.
 * Por día, agrupa por (sucursal, cobrador) con efectivo/tarjeta/transfer
 * y totales. Los totales cuadran exacto con banca.
 */
export function CortesSemanaDetalleSection({ dias, totalSemana, sucursales, desde, hasta }: Props) {
  const [expand, setExpand] = useState<Record<string, boolean>>(
    // Por default abrir solo los días con movimiento — así el usuario ve
    // detalle sin tener que clicar, pero sábado/domingo sin cobros no
    // ocupan pantalla.
    Object.fromEntries(dias.map((d) => [d.fecha, d.rows.length > 0])),
  )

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
        {/* Totales semana — cuadran con el banner "Cortes (físico)" de Banca */}
        <div className="grid grid-cols-2 md:grid-cols-5 gap-3 border border-border/40 rounded-md p-3 bg-muted/20">
          <Tile label="Efectivo"      value={totalSemana.efectivo}      color="text-emerald-300" />
          <Tile label="Tarjeta"       value={totalSemana.tarjeta}       color="text-sky-300" />
          <Tile label="Transferencia" value={totalSemana.transferencia} color="text-amber-300" />
          <Tile label="Físico (ef+tj)" value={totalSemana.fisico}       color="text-foreground" strong />
          <Tile label="Total semana"  value={totalSemana.total}         color="text-primary-200" strong />
        </div>

        {/* Días — 7 cards, incluyendo sábado y domingo. Cada día colapsable. */}
        <div className="space-y-2">
          {dias.map((d) => {
            const vacio = d.rows.length === 0
            const open = !!expand[d.fecha]
            return (
              <div key={d.fecha} className="border border-border/40 rounded-md overflow-hidden">
                <button
                  type="button"
                  onClick={() => !vacio && setExpand((e) => ({ ...e, [d.fecha]: !e[d.fecha] }))}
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
                          <th className="text-left px-3 py-1.5 font-medium">Sucursal</th>
                          <th className="text-left px-3 py-1.5 font-medium">Cobrador</th>
                          <th className="text-right px-3 py-1.5 font-medium">Efectivo</th>
                          <th className="text-right px-3 py-1.5 font-medium">Tarjeta</th>
                          <th className="text-right px-3 py-1.5 font-medium">Transfer.</th>
                          <th className="text-right px-3 py-1.5 font-medium">Total</th>
                        </tr>
                      </thead>
                      <tbody className="divide-y divide-border/30">
                        {d.rows.map((r, i) => (
                          <tr key={`${d.fecha}-${i}`} className="hover:bg-muted/10">
                            <td className="px-3 py-1.5 text-muted-foreground">{r.branchNombre}</td>
                            <td className="px-3 py-1.5">{r.cobradorNombre}</td>
                            <td className="px-3 py-1.5 text-right tabular-nums text-emerald-300">{r.efectivo > 0 ? money(r.efectivo) : '—'}</td>
                            <td className="px-3 py-1.5 text-right tabular-nums text-sky-300">{r.tarjeta > 0 ? money(r.tarjeta) : '—'}</td>
                            <td className="px-3 py-1.5 text-right tabular-nums text-amber-300">{r.transferencia > 0 ? money(r.transferencia) : '—'}</td>
                            <td className="px-3 py-1.5 text-right tabular-nums font-semibold">{money(r.total)}</td>
                          </tr>
                        ))}
                        <tr className="bg-muted/15 border-t border-border/40">
                          <td className="px-3 py-1.5 font-semibold" colSpan={2}>Subtotal</td>
                          <td className="px-3 py-1.5 text-right tabular-nums font-semibold text-emerald-300">{money(d.subtotal.efectivo)}</td>
                          <td className="px-3 py-1.5 text-right tabular-nums font-semibold text-sky-300">{money(d.subtotal.tarjeta)}</td>
                          <td className="px-3 py-1.5 text-right tabular-nums font-semibold text-amber-300">{money(d.subtotal.transferencia)}</td>
                          <td className="px-3 py-1.5 text-right tabular-nums font-bold">{money(d.subtotal.total)}</td>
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
