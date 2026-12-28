'use client'

import { useState } from 'react'
import { Button } from '@/components/ui/button'
import { Card, CardContent, CardHeader, CardTitle } from '@/components/ui/card'
import { Badge } from '@/components/ui/badge'
import { useToast } from '@/components/ui/use-toast'
import { FileDown, Loader2, Building2, User, Users, TrendingUp, Wallet, AlertCircle, Target, Landmark, Eye } from 'lucide-react'
import { formatMoney } from '@/lib/utils'
import type { ReporteEjecutivo, SucursalEjecutivo, CoordinadorEjecutivo, TotalesEmpresaEjecutivo } from '@/lib/reportes/ejecutivo'

const COLOR_STYLES: Record<CoordinadorEjecutivo['color'], { badge: string; row: string; label: string }> = {
  verde:    { badge: 'bg-emerald-500/15 text-emerald-300 border-emerald-500/40', row: 'bg-emerald-500/5 border-l-4 border-l-emerald-500', label: 'Bueno' },
  amarillo: { badge: 'bg-amber-500/15 text-amber-300 border-amber-500/40',       row: 'bg-amber-500/5 border-l-4 border-l-amber-500',       label: 'Medio' },
  rojo:     { badge: 'bg-rose-500/15 text-rose-300 border-rose-500/40',          row: 'bg-rose-500/5 border-l-4 border-l-rose-500',         label: 'Bajo'  },
}

const ROL_LABEL: Record<string, string> = {
  COORDINADOR:   'Coord',
  COBRADOR:      'Cobradora',
  GERENTE:       'Gerente',
  GERENTE_ZONAL: 'GZ',
}

function pctColor(pct: number): string {
  if (pct >= 85) return 'text-emerald-400'
  if (pct >= 60) return 'text-amber-400'
  return 'text-rose-400'
}

const TIPO_CORTO: Record<string, string> = {
  SOLIDARIO: 'Sol',
  INDIVIDUAL: 'Ind',
  AGIL: 'Ágil',
  FIDUCIARIO: 'Fid',
}

type PagoPendiente = CoordinadorEjecutivo['pagosPendientes'][number]
type PagosPendientesAgrupados = {
  clienteNombre:  string
  loanId:         string
  loanTipo:       string
  cuotas:         number
  pagosLabel:     string         // ej "#2, #3" o "#4–#7" si contiguos
  vencMasAntiguo: string         // ISO
  esperado:       number
  pagado:         number
  pendiente:      number
}

function agruparPendientesPorLoan(items: PagoPendiente[]): PagosPendientesAgrupados[] {
  const map = new Map<string, PagosPendientesAgrupados & { numeros: number[] }>()
  for (const p of items) {
    const key = `${p.clienteNombre}::${p.loanId}`
    const prev = map.get(key)
    if (prev) {
      prev.cuotas += 1
      prev.esperado += p.montoEsperado
      prev.pagado   += p.montoPagado
      prev.pendiente += p.pendiente
      if (new Date(p.fechaVencimiento).getTime() < new Date(prev.vencMasAntiguo).getTime()) {
        prev.vencMasAntiguo = p.fechaVencimiento
      }
      prev.numeros.push(p.numeroPago)
    } else {
      map.set(key, {
        clienteNombre:  p.clienteNombre,
        loanId:         p.loanId,
        loanTipo:       p.loanTipo,
        cuotas:         1,
        pagosLabel:     '',
        vencMasAntiguo: p.fechaVencimiento,
        esperado:       p.montoEsperado,
        pagado:         p.montoPagado,
        pendiente:      p.pendiente,
        numeros:        [p.numeroPago],
      })
    }
  }
  // Construir label de los números de pago con rangos contiguos.
  const rows = Array.from(map.values()).map((r) => {
    const nums = r.numeros.slice().sort((a, b) => a - b)
    const partes: string[] = []
    let i = 0
    while (i < nums.length) {
      let j = i
      while (j + 1 < nums.length && nums[j + 1] === nums[j] + 1) j++
      partes.push(i === j ? `#${nums[i]}` : `#${nums[i]}–#${nums[j]}`)
      i = j + 1
    }
    return { ...r, pagosLabel: partes.join(', ') }
  })
  return rows.sort((a, b) => b.pendiente - a.pendiente)
}

export function ReporteEjecutivoView({ data, empresa }: { data: ReporteEjecutivo; empresa: string }) {
  const [expanded, setExpanded] = useState<Set<string>>(new Set())

  function toggleExpand(cobradorId: string) {
    setExpanded((prev) => {
      const next = new Set(prev)
      if (next.has(cobradorId)) next.delete(cobradorId)
      else next.add(cobradorId)
      return next
    })
  }

  // El page.tsx serializa con JSON — las fechas llegan como string ISO,
  // no como Date. Convertimos antes de formatear.
  const semanaInicioDate = new Date(data.semanaInicio)
  const semanaFinDate    = new Date(data.semanaFin)
  const semanaRange = `${semanaInicioDate.toLocaleDateString('es-MX', { day: '2-digit', month: 'short' })} – ${semanaFinDate.toLocaleDateString('es-MX', { day: '2-digit', month: 'short', year: 'numeric' })}`

  return (
    <div className="p-6 space-y-5">
      <div className="flex flex-wrap items-center justify-between gap-3">
        <div>
          <h1 className="text-2xl font-bold">Reporte ejecutivo semanal</h1>
          <p className="text-muted-foreground text-sm">
            Avance de colocación y cobranza por sucursal · {semanaRange} · {empresa}
          </p>
          <p className="text-xs text-muted-foreground mt-1 flex items-center gap-3">
            <span className="flex items-center gap-1">
              <span className="inline-block w-2 h-2 rounded-full bg-emerald-500" /> Bueno (≥85%)
            </span>
            <span className="flex items-center gap-1">
              <span className="inline-block w-2 h-2 rounded-full bg-amber-500" /> Medio (60-84%)
            </span>
            <span className="flex items-center gap-1">
              <span className="inline-block w-2 h-2 rounded-full bg-rose-500" /> Bajo (&lt;60%)
            </span>
          </p>
        </div>
      </div>

      <TotalesEmpresaBanner totales={data.totales} />

      <div className="space-y-4">
        {data.sucursales.length === 0 && (
          <div className="text-center py-10 text-muted-foreground text-sm rounded-xl border border-border/40">
            No hay sucursales activas con datos esta semana.
          </div>
        )}

        {data.sucursales.map((suc) => (
          <SucursalCard
            key={suc.branchId}
            sucursal={suc}
            expanded={expanded}
            onToggle={toggleExpand}
          />
        ))}
      </div>
    </div>
  )
}

function TotalesEmpresaBanner({ totales }: { totales: TotalesEmpresaEjecutivo }) {
  // Targets globales — lo que Dirección mira primero al abrir el reporte.
  // Si no hay nada (empresa sin actividad esta semana), lo escondemos
  // para no ocupar espacio con ceros.
  if (totales.pactadoTotal === 0 && totales.colocacionTotal === 0 && totales.metaColocacionTotal === 0) return null
  return (
    <Card className="border-primary-500/40 bg-gradient-to-br from-primary-950/50 to-background">
      <CardHeader className="pb-3">
        <CardTitle className="text-base flex items-center gap-2">
          <Target className="h-4 w-4 text-primary-300" />
          Totales de la empresa — semana en curso
        </CardTitle>
        <p className="text-[11px] text-muted-foreground mt-1">
          {totales.sucursalesConActividad} sucursal{totales.sucursalesConActividad === 1 ? '' : 'es'} activa{totales.sucursalesConActividad === 1 ? '' : 's'} · {totales.coordinadoresTotal} coordinador{totales.coordinadoresTotal === 1 ? '' : 'es'} con pactado o meta
        </p>
      </CardHeader>
      <CardContent>
        <div className="grid grid-cols-2 md:grid-cols-4 gap-3">
          <div className="rounded-md border border-border/50 bg-background/60 p-3">
            <p className="text-[10px] uppercase tracking-wider text-muted-foreground flex items-center gap-1">
              <TrendingUp className="h-3 w-3" /> Colocación
            </p>
            <p className="text-lg font-bold tabular-nums mt-1">{formatMoney(totales.colocacionTotal)}</p>
            <p className="text-[11px] text-muted-foreground tabular-nums">
              meta {formatMoney(totales.metaColocacionTotal)}
            </p>
            <p className={`text-sm font-bold ${pctColor(totales.colocacionPct)}`}>
              {totales.metaColocacionTotal > 0 ? `${totales.colocacionPct}%` : '—'}
            </p>
          </div>
          <div className="rounded-md border border-border/50 bg-background/60 p-3">
            <p className="text-[10px] uppercase tracking-wider text-muted-foreground flex items-center gap-1">
              <Wallet className="h-3 w-3" /> Cobranza
            </p>
            <p className="text-lg font-bold tabular-nums mt-1">{formatMoney(totales.recuperadoTotal)}</p>
            <p className="text-[11px] text-muted-foreground tabular-nums">
              pactado {formatMoney(totales.pactadoTotal)}
            </p>
            <p className={`text-sm font-bold ${pctColor(totales.cobranzaPct)}`}>
              {totales.pactadoTotal > 0 ? `${totales.cobranzaPct}%` : '—'}
            </p>
          </div>
          <div className="rounded-md border border-border/50 bg-background/60 p-3">
            <p className="text-[10px] uppercase tracking-wider text-muted-foreground flex items-center gap-1">
              <AlertCircle className="h-3 w-3" /> Mora de la semana
            </p>
            <p className={`text-lg font-bold tabular-nums mt-1 ${totales.pagosPendientesTotal > 0 ? 'text-rose-400' : 'text-emerald-400'}`}>
              {formatMoney(totales.pagosPendientesTotal)}
            </p>
            <p className="text-[11px] text-muted-foreground">
              Pagos vencidos sin cobrar
            </p>
          </div>
          <div className="rounded-md border border-border/50 bg-background/60 p-3">
            <p className="text-[10px] uppercase tracking-wider text-muted-foreground flex items-center gap-1">
              <Users className="h-3 w-3" /> Coordinadores por color
            </p>
            <div className="flex items-baseline gap-3 mt-1">
              <span className="flex items-center gap-1 text-sm font-bold text-emerald-300">
                <span className="inline-block w-2 h-2 rounded-full bg-emerald-500" /> {totales.coordVerdes}
              </span>
              <span className="flex items-center gap-1 text-sm font-bold text-amber-300">
                <span className="inline-block w-2 h-2 rounded-full bg-amber-500" /> {totales.coordAmarillos}
              </span>
              <span className="flex items-center gap-1 text-sm font-bold text-rose-300">
                <span className="inline-block w-2 h-2 rounded-full bg-rose-500" /> {totales.coordRojos}
              </span>
            </div>
            <p className="text-[11px] text-muted-foreground mt-1">
              ≥85% / 60-84% / &lt;60%
            </p>
          </div>
        </div>
      </CardContent>
    </Card>
  )
}

function SucursalTotalesStrip({ sucursal }: { sucursal: SucursalEjecutivo }) {
  return (
    <div className="grid grid-cols-2 md:grid-cols-4 gap-2 rounded-lg border border-border/50 bg-background/40 p-2.5">
      <div className="rounded-md border border-border/40 bg-background/60 p-2">
        <p className="text-[10px] uppercase tracking-wider text-muted-foreground flex items-center gap-1">
          <TrendingUp className="h-3 w-3" /> Colocación sucursal
        </p>
        <p className="text-sm font-bold tabular-nums mt-0.5">{formatMoney(sucursal.colocacionTotal)}</p>
        <p className="text-[11px] text-muted-foreground tabular-nums">
          meta {formatMoney(sucursal.metaColocacionTotal)}
        </p>
        <p className={`text-xs font-bold ${pctColor(sucursal.colocacionPct)}`}>
          {sucursal.metaColocacionTotal > 0 ? `${sucursal.colocacionPct}%` : '—'}
        </p>
      </div>
      <div className="rounded-md border border-border/40 bg-background/60 p-2">
        <p className="text-[10px] uppercase tracking-wider text-muted-foreground flex items-center gap-1">
          <Wallet className="h-3 w-3" /> Cobranza sucursal
        </p>
        <p className="text-sm font-bold tabular-nums mt-0.5">{formatMoney(sucursal.recuperadoTotal)}</p>
        <p className="text-[11px] text-muted-foreground tabular-nums">
          pactado {formatMoney(sucursal.pactadoTotal)}
        </p>
        <p className={`text-xs font-bold ${pctColor(sucursal.cobranzaPct)}`}>
          {sucursal.pactadoTotal > 0 ? `${sucursal.cobranzaPct}%` : '—'}
        </p>
      </div>
      <div className="rounded-md border border-border/40 bg-background/60 p-2">
        <p className="text-[10px] uppercase tracking-wider text-muted-foreground flex items-center gap-1">
          <AlertCircle className="h-3 w-3" /> Mora sucursal
        </p>
        <p className={`text-sm font-bold tabular-nums mt-0.5 ${sucursal.pagosPendientesTotal > 0 ? 'text-rose-400' : 'text-emerald-400'}`}>
          {formatMoney(sucursal.pagosPendientesTotal)}
        </p>
        <p className="text-[11px] text-muted-foreground">
          Pagos vencidos sin cobrar
        </p>
      </div>
      <div className="rounded-md border border-border/40 bg-background/60 p-2">
        <p className="text-[10px] uppercase tracking-wider text-muted-foreground flex items-center gap-1">
          <Landmark className="h-3 w-3" /> Equipo
        </p>
        <p className="text-sm font-bold mt-0.5">{sucursal.coordinadores.length} coord</p>
        <p className="text-[11px] text-muted-foreground">
          activos con pactado o meta
        </p>
      </div>
    </div>
  )
}

function PdfSucursalButtons({ branchId, nombre }: { branchId: string; nombre: string }) {
  const { toast } = useToast()
  const [modo, setModo] = useState<'idle' | 'descargar' | 'ver'>('idle')
  // Ver PDF abre un modal con iframe en vez de window.open — Edge/Chrome
  // bloqueaban el popup aunque se dispara del click porque el open iba
  // después de un await. El modal no tiene ese problema.
  const [verUrl, setVerUrl] = useState<string | null>(null)

  async function obtenerBlobUrl(): Promise<string> {
    const res = await fetch(`/api/reportes/ejecutivo/pdf?branchId=${encodeURIComponent(branchId)}`)
    if (!res.ok) {
      // En vez de res.json() directo (que en Safari iOS tira
      // "The string did not match the expected pattern" si la respuesta
      // es HTML — típico 504 Gateway Timeout de Vercel), leemos texto
      // y parseamos defensivamente.
      const raw = await res.text().catch(() => '')
      let d: { error?: string } = {}
      try { d = raw ? JSON.parse(raw) : {} } catch { /* HTML/no-json */ }
      throw new Error(d.error ?? `Error ${res.status}. Intenta de nuevo.`)
    }
    const blob = await res.blob()
    return URL.createObjectURL(blob)
  }

  const filenameSafe = () => {
    const safe = nombre.toLowerCase().normalize('NFD').replace(/[̀-ͯ]/g, '').replace(/[^a-z0-9]+/g, '-')
    return `reporte-ejecutivo_${safe}.pdf`
  }

  async function descargar() {
    setModo('descargar')
    try {
      const url = await obtenerBlobUrl()
      const filename = filenameSafe()
      // El browser necesita el <a> dentro del DOM y necesita tiempo para
      // iniciar la descarga antes de que revoquemos el blob URL. En algunos
      // browsers (Chrome Windows, Safari móvil), hacer click + revoke
      // sincrónico resulta en 'descarga silenciosa' que nunca llega al disco.
      const link = document.createElement('a')
      link.href        = url
      link.download    = filename
      link.rel         = 'noopener'
      link.target      = '_blank'
      document.body.appendChild(link)
      link.click()
      setTimeout(() => {
        document.body.removeChild(link)
        URL.revokeObjectURL(url)
      }, 1000)
      toast({ title: '✅ PDF descargado', description: filename })
    } catch (e) {
      toast({ title: 'Error al generar el PDF', description: e instanceof Error ? e.message : 'Error', variant: 'destructive' })
    } finally { setModo('idle') }
  }

  async function ver() {
    // Abrir modal con iframe — cero riesgo de popup blocker porque no
    // intentamos abrir ventana del navegador.
    setModo('ver')
    try {
      const url = await obtenerBlobUrl()
      setVerUrl(url)
    } catch (e) {
      toast({ title: 'Error al generar el PDF', description: e instanceof Error ? e.message : 'Error', variant: 'destructive' })
    } finally { setModo('idle') }
  }

  function cerrarVer() {
    if (verUrl) URL.revokeObjectURL(verUrl)
    setVerUrl(null)
  }

  const loading = modo !== 'idle'
  return (
    <>
      <div className="flex items-center gap-2 flex-wrap">
        <Button size="sm" variant="outline" onClick={ver} disabled={loading}>
          {modo === 'ver' ? <Loader2 className="h-4 w-4 animate-spin" /> : <Eye className="h-4 w-4" />}
          Ver
        </Button>
        <Button size="sm" variant="outline" onClick={descargar} disabled={loading}>
          {modo === 'descargar' ? <Loader2 className="h-4 w-4 animate-spin" /> : <FileDown className="h-4 w-4" />}
          Descargar PDF
        </Button>
      </div>

      {verUrl && (
        <div
          className="fixed inset-0 z-[80] bg-black/70 backdrop-blur-sm flex items-center justify-center p-3 sm:p-6"
          onClick={cerrarVer}
        >
          <div
            className="relative w-full h-full max-w-5xl max-h-[95vh] bg-neutral-900 rounded-lg shadow-2xl overflow-hidden flex flex-col"
            onClick={(e) => e.stopPropagation()}
          >
            <div className="flex items-center justify-between gap-3 px-4 py-2.5 border-b border-white/10 bg-neutral-900">
              <div className="text-sm font-medium text-white truncate">
                Reporte ejecutivo — {nombre}
              </div>
              <div className="flex items-center gap-2 shrink-0">
                <Button size="sm" variant="outline" onClick={() => { descargar() }}>
                  <FileDown className="h-4 w-4" /> Descargar
                </Button>
                <Button size="sm" variant="outline" onClick={cerrarVer}>
                  Cerrar
                </Button>
              </div>
            </div>
            <iframe
              src={verUrl}
              className="flex-1 w-full bg-neutral-800"
              title={`Reporte ejecutivo ${nombre}`}
            />
          </div>
        </div>
      )}
    </>
  )
}

function SucursalCard({
  sucursal, expanded, onToggle,
}: {
  sucursal: SucursalEjecutivo
  expanded: Set<string>
  onToggle: (id: string) => void
}) {
  if (sucursal.coordinadores.length === 0) {
    return (
      <Card className="border-border/40 bg-background/40">
        <CardHeader className="pb-2">
          <CardTitle className="text-base flex items-center gap-2">
            <Building2 className="h-4 w-4 text-primary-300" />
            {sucursal.nombre}
          </CardTitle>
        </CardHeader>
        <CardContent>
          <p className="text-xs text-muted-foreground">Sin actividad esta semana.</p>
        </CardContent>
      </Card>
    )
  }
  return (
    <Card className="border-border/40 bg-background/40">
      <CardHeader className="pb-3">
        <CardTitle className="text-base flex items-center gap-2 flex-wrap">
          <Building2 className="h-4 w-4 text-primary-300" />
          {sucursal.nombre}
          <PdfSucursalButtons branchId={sucursal.branchId} nombre={sucursal.nombre} />
        </CardTitle>
        <div className="text-xs text-muted-foreground mt-1 space-y-0.5">
          {sucursal.concentradoraNombre && (
            <p><strong className="text-foreground">Concentradora:</strong> {sucursal.concentradoraNombre}</p>
          )}
          {sucursal.gerenteZonalNombre && (
            <p><strong className="text-foreground">GZ:</strong> {sucursal.gerenteZonalNombre}</p>
          )}
        </div>
      </CardHeader>
      <CardContent className="space-y-4">
        <SucursalTotalesStrip sucursal={sucursal} />
        <MiniGraficaCobranza coordinadores={sucursal.coordinadores} />
        <div className="space-y-2">
          {sucursal.coordinadores.map((coord) => (
            <CoordinadorRow key={coord.cobradorId} coord={coord} expanded={expanded.has(coord.cobradorId)} onToggle={onToggle} />
          ))}
        </div>
      </CardContent>
    </Card>
  )
}

/**
 * Mini gráfica de barras horizontales por coordinador — una barra por
 * cada uno con su % de cobranza semanal, coloreada con el semáforo
 * (verde ≥85, amarillo 60-84, rojo <60). Incluye dos líneas de
 * referencia (60% y 85%) para ver visualmente qué coord cruzan el
 * umbral y cuáles están lejos. Ordenado por pct descendente.
 */
function MiniGraficaCobranza({ coordinadores }: { coordinadores: CoordinadorEjecutivo[] }) {
  if (coordinadores.length === 0) return null
  const sorted = [...coordinadores].sort((a, b) => b.cobranzaPct - a.cobranzaPct)
  const nombreCorto = (nombre: string) => {
    const parts = nombre.trim().split(/\s+/)
    return parts.length <= 2 ? nombre : `${parts[0]} ${parts[1][0]}. ${parts[parts.length - 1]}`
  }
  const COLOR: Record<CoordinadorEjecutivo['color'], string> = {
    verde:    'bg-emerald-500',
    amarillo: 'bg-amber-500',
    rojo:     'bg-rose-500',
  }
  const conteo = {
    verde:    sorted.filter((c) => c.color === 'verde').length,
    amarillo: sorted.filter((c) => c.color === 'amarillo').length,
    rojo:     sorted.filter((c) => c.color === 'rojo').length,
  }
  return (
    <div className="rounded-lg border border-border/50 bg-background/40 p-3 space-y-2">
      <div className="flex items-center justify-between flex-wrap gap-2">
        <h3 className="text-xs font-semibold uppercase tracking-wider text-muted-foreground">
          Avance de cobranza por coordinador
        </h3>
        <div className="flex items-center gap-3 text-[11px]">
          <span className="flex items-center gap-1 text-emerald-300">
            <span className="inline-block w-2 h-2 rounded-full bg-emerald-500" /> {conteo.verde}
          </span>
          <span className="flex items-center gap-1 text-amber-300">
            <span className="inline-block w-2 h-2 rounded-full bg-amber-500" /> {conteo.amarillo}
          </span>
          <span className="flex items-center gap-1 text-rose-300">
            <span className="inline-block w-2 h-2 rounded-full bg-rose-500" /> {conteo.rojo}
          </span>
        </div>
      </div>

      <div className="space-y-1.5">
        {sorted.map((c) => {
          const pct = c.pactado > 0 ? Math.min(100, c.cobranzaPct) : 0
          const widthPct = c.pactado > 0 ? pct : 0
          return (
            <div key={c.cobradorId} className="grid grid-cols-[7rem_1fr_auto] items-center gap-2 text-[11px]">
              <div className="truncate" title={c.nombre}>
                {nombreCorto(c.nombre)}
              </div>
              <div className="relative h-3 rounded-sm bg-muted/40 overflow-hidden">
                {/* Línea de referencia 60% */}
                <div className="absolute top-0 bottom-0 border-l border-dashed border-amber-400/50" style={{ left: '60%' }} />
                {/* Línea de referencia 85% */}
                <div className="absolute top-0 bottom-0 border-l border-dashed border-emerald-400/60" style={{ left: '85%' }} />
                {/* Barra */}
                <div
                  className={`h-full ${COLOR[c.color]} transition-all`}
                  style={{ width: `${widthPct}%` }}
                />
              </div>
              <div className="text-right tabular-nums min-w-[6.5rem]">
                {c.pactado > 0 ? (
                  <>
                    <span className={`font-semibold ${pctColor(c.cobranzaPct)}`}>{c.cobranzaPct}%</span>
                    <span className="text-muted-foreground text-[10px] ml-1">
                      {formatMoney(c.recuperado)}/{formatMoney(c.pactado)}
                    </span>
                  </>
                ) : (
                  <span className="text-muted-foreground">sin pactado</span>
                )}
              </div>
            </div>
          )
        })}
      </div>
    </div>
  )
}

function CoordinadorRow({
  coord, expanded, onToggle,
}: {
  coord: CoordinadorEjecutivo
  expanded: boolean
  onToggle: (id: string) => void
}) {
  const style = COLOR_STYLES[coord.color]
  return (
    <div className={`rounded-md p-3 ${style.row}`}>
      <div className="flex items-start justify-between gap-3 flex-wrap">
        <div className="flex-1 min-w-0">
          <div className="flex items-center gap-2 flex-wrap">
            <User className="h-4 w-4 text-muted-foreground" />
            <span className="font-medium truncate">{coord.nombre}</span>
            <span className="text-[11px] text-muted-foreground">{ROL_LABEL[coord.rol] ?? coord.rol}</span>
            <Badge className={`text-[11px] ${style.badge}`}>{style.label} · {coord.score}</Badge>
          </div>
          <div className="grid grid-cols-2 md:grid-cols-4 gap-x-4 gap-y-1 mt-2 text-xs">
            <div>
              <p className="text-muted-foreground">Meta coloc.</p>
              <p className="font-semibold tabular-nums">{formatMoney(coord.metaColocacion)}</p>
            </div>
            <div>
              <p className="text-muted-foreground">Coloc. real</p>
              <p className="font-semibold tabular-nums">{formatMoney(coord.colocacionReal)}</p>
              <p className={`font-bold ${pctColor(coord.colocacionPct)}`}>{coord.metaColocacion > 0 ? `${coord.colocacionPct}%` : '—'}</p>
            </div>
            <div>
              <p className="text-muted-foreground">Pactado</p>
              <p className="font-semibold tabular-nums">{formatMoney(coord.pactado)}</p>
            </div>
            <div>
              <p className="text-muted-foreground">Recuperado</p>
              <p className="font-semibold tabular-nums">{formatMoney(coord.recuperado)}</p>
              <p className={`font-bold ${pctColor(coord.cobranzaPct)}`}>{coord.pactado > 0 ? `${coord.cobranzaPct}%` : '—'}</p>
            </div>
          </div>

          {/* ─── Recuadro "Cómo va al día de hoy" ─────────────────────── */}
          <div className="mt-2 grid grid-cols-2 gap-2">
            <div className="rounded-md border border-border/50 bg-background/60 p-2">
              <p className="text-[10px] uppercase tracking-wider text-muted-foreground">Al día (hasta hoy)</p>
              <div className="flex items-baseline gap-2 mt-0.5">
                <span className={`text-base font-bold ${pctColor(coord.cobranzaAlDiaPct)}`}>
                  {coord.cobranzaAlDiaPct}%
                </span>
                <span className="text-[11px] text-muted-foreground tabular-nums">
                  {formatMoney(coord.recuperadoAlDia)}/{formatMoney(coord.pactadoAlDia)}
                </span>
              </div>
              <p className="text-[10px] text-muted-foreground mt-0.5">
                {coord.pactadoAlDia > 0
                  ? 'Solo lo que ya debió haberse cobrado'
                  : 'Aún no vence ningún pago esta semana'}
              </p>
            </div>
            <div className="rounded-md border border-border/50 bg-background/60 p-2">
              <p className="text-[10px] uppercase tracking-wider text-muted-foreground">Mora de la semana</p>
              <div className="flex items-baseline gap-2 mt-0.5">
                <span className={`text-base font-bold ${coord.moraSemanaMonto > 0 ? 'text-rose-400' : 'text-emerald-400'}`}>
                  {formatMoney(coord.moraSemanaMonto)}
                </span>
                <span className="text-[11px] text-muted-foreground">
                  {coord.moraSemanaCount > 0 ? `${coord.moraSemanaCount} pago${coord.moraSemanaCount === 1 ? '' : 's'}` : '—'}
                </span>
              </div>
              <p className="text-[10px] text-muted-foreground mt-0.5">
                {coord.moraSemanaMonto > 0
                  ? 'Pagos vencidos de esta semana sin cobrar'
                  : 'Sin mora esta semana'}
              </p>
            </div>
          </div>
        </div>
        <div className="text-right text-xs min-w-[120px]">
          <p className="text-muted-foreground flex items-center justify-end gap-1"><AlertCircle className="h-3 w-3" /> Pendientes</p>
          <p className="font-bold text-rose-400 tabular-nums">{formatMoney(coord.pagosPendientesTotal)}</p>
          <p className="text-muted-foreground text-[11px]">{coord.pagosPendientes.length} pagos</p>
          {coord.pagosPendientes.length > 0 && (
            <button
              type="button"
              onClick={() => onToggle(coord.cobradorId)}
              className="text-primary-400 hover:underline text-[11px] mt-1"
            >
              {expanded ? 'Ocultar detalle' : 'Ver detalle'}
            </button>
          )}
        </div>
      </div>

      {/* Detalle de pagos pendientes — agrupados por cliente+préstamo
          para que un mismo cliente con varias cuotas vencidas ocupe
          una sola fila con el total acumulado. */}
      {expanded && coord.pagosPendientes.length > 0 && (
        <div className="mt-3 rounded-md border border-border/50 bg-background/60 p-2">
          <p className="text-[11px] uppercase tracking-wide text-muted-foreground mb-1 flex items-center gap-1">
            <Users className="h-3 w-3" /> Pagos aún pendientes de recuperar esta semana
          </p>
          <table className="w-full text-xs">
            <thead className="text-[10px] uppercase text-muted-foreground">
              <tr>
                <th className="text-left px-2 py-1">Cliente</th>
                <th className="text-center px-2 py-1">Cuotas</th>
                <th className="text-left px-2 py-1">Pagos</th>
                <th className="text-left px-2 py-1">Vence (más antigua)</th>
                <th className="text-right px-2 py-1">Esperado</th>
                <th className="text-right px-2 py-1">Pagado</th>
                <th className="text-right px-2 py-1">Pendiente</th>
              </tr>
            </thead>
            <tbody>
              {agruparPendientesPorLoan(coord.pagosPendientes).map((g) => (
                <tr key={`${g.clienteNombre}-${g.loanId}`} className="border-t border-border/30">
                  <td className="px-2 py-1 truncate">
                    {g.clienteNombre}
                    <span className="ml-1 text-[9px] uppercase tracking-wider text-muted-foreground">
                      · {TIPO_CORTO[g.loanTipo] ?? g.loanTipo}
                    </span>
                  </td>
                  <td className="px-2 py-1 text-center font-semibold tabular-nums">{g.cuotas}</td>
                  <td className="px-2 py-1 text-muted-foreground">{g.pagosLabel}</td>
                  <td className="px-2 py-1">{new Date(g.vencMasAntiguo).toLocaleDateString('es-MX', { weekday: 'short', day: '2-digit' })}</td>
                  <td className="px-2 py-1 text-right tabular-nums">{formatMoney(g.esperado)}</td>
                  <td className="px-2 py-1 text-right tabular-nums">{formatMoney(g.pagado)}</td>
                  <td className="px-2 py-1 text-right tabular-nums text-rose-300 font-medium">{formatMoney(g.pendiente)}</td>
                </tr>
              ))}
            </tbody>
          </table>
        </div>
      )}
    </div>
  )
}
