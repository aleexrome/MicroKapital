'use client'

import { useCallback, useEffect, useMemo, useState } from 'react'
import dynamic from 'next/dynamic'
import { Button } from '@/components/ui/button'
import { MapPin, RefreshCw, X } from 'lucide-react'

const ChecadorMap = dynamic(() => import('./ChecadorMap').then((m) => m.ChecadorMap), { ssr: false })

type Row = {
  user: {
    id: string
    nombre: string
    email: string
    rol: string
    fotoPerfilUrl: string | null
    branch: { id: string; nombre: string } | null
  }
  entrada: { timestamp: string; lat: number; lng: number; accuracy: number | null } | null
  salida: { timestamp: string; lat: number; lng: number; accuracy: number | null } | null
  estado: 'SIN_CHECAR' | 'DENTRO' | 'FUERA'
}

const labelRol: Record<string, string> = {
  COORDINADOR: 'Coordinador',
  GERENTE_ZONAL: 'Gerente zonal',
  GERENTE: 'Gerente',
}

const estadoBadge: Record<Row['estado'], string> = {
  SIN_CHECAR: 'bg-secondary text-muted-foreground border-border/50',
  DENTRO: 'bg-emerald-500/20 text-emerald-400 border-emerald-500/30',
  FUERA: 'bg-amber-500/20 text-amber-400 border-amber-500/30',
}
const estadoLabel: Record<Row['estado'], string> = {
  SIN_CHECAR: 'Sin checar',
  DENTRO: 'En jornada',
  FUERA: 'Salió',
}

function fmtHora(iso: string) {
  return new Date(iso).toLocaleTimeString('es-MX', { hour: '2-digit', minute: '2-digit', timeZone: 'America/Mexico_City' })
}

export function ChecadorAdminClient({
  branches,
  rolesChecables,
  fechaInicial,
}: {
  branches: { id: string; nombre: string }[]
  rolesChecables: string[]
  fechaInicial: string
}) {
  const [fecha, setFecha] = useState(fechaInicial)
  const [branchId, setBranchId] = useState('')
  const [rol, setRol] = useState('')
  const [q, setQ] = useState('')
  const [rows, setRows] = useState<Row[]>([])
  const [loading, setLoading] = useState(true)
  const [modal, setModal] = useState<Row | null>(null)

  const esHoy = fecha === fechaInicial

  const fetchRows = useCallback(async () => {
    const sp = new URLSearchParams({ fecha })
    if (branchId) sp.set('branchId', branchId)
    if (rol) sp.set('rol', rol)
    try {
      const res = await fetch(`/api/checador/estado?${sp.toString()}`, { cache: 'no-store' })
      if (res.ok) {
        const data = await res.json()
        setRows(data.rows ?? [])
      }
    } finally {
      setLoading(false)
    }
  }, [fecha, branchId, rol])

  useEffect(() => {
    setLoading(true)
    fetchRows()
  }, [fetchRows])

  // Polling solo para el día de hoy — para días pasados no cambia nada.
  useEffect(() => {
    if (!esHoy) return
    const id = setInterval(fetchRows, 20_000)
    return () => clearInterval(id)
  }, [esHoy, fetchRows])

  const rowsFiltradas = useMemo(() => {
    const nq = q.trim().toLowerCase()
    if (!nq) return rows
    return rows.filter(
      (r) => r.user.nombre.toLowerCase().includes(nq) || r.user.email.toLowerCase().includes(nq),
    )
  }, [rows, q])

  const totales = useMemo(() => {
    const t = { total: rows.length, dentro: 0, fuera: 0, sin: 0 }
    for (const r of rows) {
      if (r.estado === 'DENTRO') t.dentro++
      else if (r.estado === 'FUERA') t.fuera++
      else t.sin++
    }
    return t
  }, [rows])

  return (
    <div className="mx-auto max-w-6xl p-4 sm:p-6">
      <div className="mb-4 flex flex-wrap items-center justify-between gap-3">
        <div>
          <h1 className="text-xl font-semibold text-foreground sm:text-2xl">Checador — Panel</h1>
          <p className="text-sm text-muted-foreground">
            {esHoy ? 'Se actualiza automáticamente cada 20 s.' : 'Mostrando histórico.'}
          </p>
        </div>
        <Button variant="outline" size="sm" onClick={fetchRows} className="gap-2">
          <RefreshCw className={`h-4 w-4 ${loading ? 'animate-spin' : ''}`} /> Actualizar
        </Button>
      </div>

      <div className="mb-4 grid grid-cols-2 gap-2 sm:grid-cols-4">
        <div className="rounded-2xl border border-border/50 bg-card p-3">
          <div className="text-xs text-muted-foreground">Total</div>
          <div className="text-2xl font-semibold text-foreground">{totales.total}</div>
        </div>
        <div className="rounded-2xl border border-emerald-500/30 bg-emerald-500/10 p-3">
          <div className="text-xs text-emerald-400">En jornada</div>
          <div className="text-2xl font-semibold text-emerald-400">{totales.dentro}</div>
        </div>
        <div className="rounded-2xl border border-amber-500/30 bg-amber-500/10 p-3">
          <div className="text-xs text-amber-400">Salieron</div>
          <div className="text-2xl font-semibold text-amber-400">{totales.fuera}</div>
        </div>
        <div className="rounded-2xl border border-border/50 bg-card p-3">
          <div className="text-xs text-muted-foreground">Sin checar</div>
          <div className="text-2xl font-semibold text-foreground">{totales.sin}</div>
        </div>
      </div>

      <div className="mb-4 flex flex-wrap items-end gap-2">
        <div>
          <label className="mb-1 block text-xs text-muted-foreground">Fecha</label>
          <input
            type="date"
            value={fecha}
            onChange={(e) => setFecha(e.target.value)}
            className="rounded-xl border border-border/60 bg-card px-3 py-2 text-sm text-foreground"
          />
        </div>
        <div>
          <label className="mb-1 block text-xs text-muted-foreground">Sucursal</label>
          <select
            value={branchId}
            onChange={(e) => setBranchId(e.target.value)}
            className="rounded-xl border border-border/60 bg-card px-3 py-2 text-sm text-foreground"
          >
            <option value="">Todas</option>
            {branches.map((b) => (
              <option key={b.id} value={b.id}>
                {b.nombre}
              </option>
            ))}
          </select>
        </div>
        <div>
          <label className="mb-1 block text-xs text-muted-foreground">Rol</label>
          <select
            value={rol}
            onChange={(e) => setRol(e.target.value)}
            className="rounded-xl border border-border/60 bg-card px-3 py-2 text-sm text-foreground"
          >
            <option value="">Todos</option>
            {rolesChecables.map((r) => (
              <option key={r} value={r}>
                {labelRol[r] ?? r}
              </option>
            ))}
          </select>
        </div>
        <div className="flex-1 min-w-[200px]">
          <label className="mb-1 block text-xs text-muted-foreground">Buscar</label>
          <input
            type="search"
            placeholder="Nombre o email"
            value={q}
            onChange={(e) => setQ(e.target.value)}
            className="w-full rounded-xl border border-border/60 bg-card px-3 py-2 text-sm text-foreground"
          />
        </div>
      </div>

      <div className="overflow-hidden rounded-2xl border border-border/50">
        <table className="w-full text-sm">
          <thead className="bg-secondary/40 text-left text-xs uppercase text-muted-foreground">
            <tr>
              <th className="px-4 py-2">Persona</th>
              <th className="px-4 py-2">Sucursal / Rol</th>
              <th className="px-4 py-2">Entrada</th>
              <th className="px-4 py-2">Salida</th>
              <th className="px-4 py-2">Estado</th>
              <th className="px-4 py-2 text-right">Ubicación</th>
            </tr>
          </thead>
          <tbody>
            {rowsFiltradas.map((r) => (
              <tr key={r.user.id} className="border-t border-border/50 hover:bg-secondary/30">
                <td className="px-4 py-2 font-medium text-foreground">{r.user.nombre}</td>
                <td className="px-4 py-2 text-muted-foreground">
                  {r.user.branch?.nombre ?? '—'}
                  <span className="ml-2 text-xs opacity-70">{labelRol[r.user.rol] ?? r.user.rol}</span>
                </td>
                <td className="px-4 py-2 text-foreground">{r.entrada ? fmtHora(r.entrada.timestamp) : '—'}</td>
                <td className="px-4 py-2 text-foreground">{r.salida ? fmtHora(r.salida.timestamp) : '—'}</td>
                <td className="px-4 py-2">
                  <span className={`inline-flex rounded-full border px-2 py-0.5 text-xs ${estadoBadge[r.estado]}`}>
                    {estadoLabel[r.estado]}
                  </span>
                </td>
                <td className="px-4 py-2 text-right">
                  {r.entrada || r.salida ? (
                    <button
                      onClick={() => setModal(r)}
                      className="inline-flex items-center gap-1 text-xs text-primary-400 hover:text-primary-300"
                    >
                      <MapPin className="h-3.5 w-3.5" /> Ver mapa
                    </button>
                  ) : (
                    <span className="text-xs text-muted-foreground">—</span>
                  )}
                </td>
              </tr>
            ))}
            {!loading && rowsFiltradas.length === 0 && (
              <tr>
                <td colSpan={6} className="px-4 py-8 text-center text-sm text-muted-foreground">
                  Sin registros con los filtros actuales.
                </td>
              </tr>
            )}
          </tbody>
        </table>
      </div>

      {modal && (
        <div
          className="fixed inset-0 z-50 flex items-center justify-center bg-black/60 p-4"
          onClick={() => setModal(null)}
        >
          <div
            className="w-full max-w-lg rounded-2xl border border-border/50 bg-card p-4 shadow-xl"
            onClick={(e) => e.stopPropagation()}
          >
            <div className="mb-3 flex items-start justify-between gap-3">
              <div>
                <div className="font-semibold text-foreground">{modal.user.nombre}</div>
                <div className="text-xs text-muted-foreground">
                  {modal.user.branch?.nombre ?? 'Sin sucursal'} · {labelRol[modal.user.rol] ?? modal.user.rol}
                </div>
              </div>
              <button onClick={() => setModal(null)} aria-label="Cerrar" className="rounded-full p-1 hover:bg-secondary">
                <X className="h-4 w-4" />
              </button>
            </div>
            <ChecadorMap pos={null} accuracy={null} entrada={modal.entrada} salida={modal.salida} height={320} />
            <div className="mt-3 grid grid-cols-2 gap-2 text-xs">
              <div className="rounded-xl border border-emerald-500/30 bg-emerald-500/5 p-2">
                <div className="text-emerald-400">Entrada</div>
                {modal.entrada ? (
                  <>
                    <div className="font-medium text-foreground">{fmtHora(modal.entrada.timestamp)}</div>
                    <div className="text-muted-foreground">
                      {modal.entrada.lat.toFixed(5)}, {modal.entrada.lng.toFixed(5)}
                    </div>
                  </>
                ) : (
                  <div className="text-muted-foreground">—</div>
                )}
              </div>
              <div className="rounded-xl border border-amber-500/30 bg-amber-500/5 p-2">
                <div className="text-amber-400">Salida</div>
                {modal.salida ? (
                  <>
                    <div className="font-medium text-foreground">{fmtHora(modal.salida.timestamp)}</div>
                    <div className="text-muted-foreground">
                      {modal.salida.lat.toFixed(5)}, {modal.salida.lng.toFixed(5)}
                    </div>
                  </>
                ) : (
                  <div className="text-muted-foreground">—</div>
                )}
              </div>
            </div>
          </div>
        </div>
      )}
    </div>
  )
}
