'use client'

import { useEffect, useRef, useState } from 'react'
import dynamic from 'next/dynamic'
import Link from 'next/link'
import { Button } from '@/components/ui/button'
import { Clock, LogIn, LogOut, MapPin, ShieldCheck, Users } from 'lucide-react'
import { useToast } from '@/components/ui/use-toast'

// Leaflet usa `window`; solo del lado del cliente.
const ChecadorMap = dynamic(() => import('./ChecadorMap').then((m) => m.ChecadorMap), {
  ssr: false,
  loading: () => (
    <div className="h-80 animate-pulse rounded-2xl border border-border/50 bg-secondary/40" />
  ),
})

type Checada = { timestamp: string; lat: number; lng: number; accuracy: number | null } | null

export function ChecadorClient({
  nombre,
  fecha,
  initialEntrada,
  initialSalida,
  puedeAdmin,
}: {
  nombre: string
  fecha: string
  initialEntrada: Checada
  initialSalida: Checada
  puedeAdmin: boolean
}) {
  const { toast } = useToast()
  const [entrada, setEntrada] = useState<Checada>(initialEntrada)
  const [salida, setSalida] = useState<Checada>(initialSalida)
  const [pos, setPos] = useState<{ lat: number; lng: number } | null>(null)
  const [accuracy, setAccuracy] = useState<number | null>(null)
  const [gpsError, setGpsError] = useState<string | null>(null)
  const [enviando, setEnviando] = useState<'ENTRADA' | 'SALIDA' | null>(null)
  const watchId = useRef<number | null>(null)

  // Suscripción continua a la ubicación (como WhatsApp Live Location).
  useEffect(() => {
    if (typeof window === 'undefined' || !navigator.geolocation) {
      setGpsError('Tu navegador no soporta geolocalización.')
      return
    }
    watchId.current = navigator.geolocation.watchPosition(
      (p) => {
        setPos({ lat: p.coords.latitude, lng: p.coords.longitude })
        setAccuracy(p.coords.accuracy ?? null)
        setGpsError(null)
      },
      (err) => {
        const msg =
          err.code === err.PERMISSION_DENIED
            ? 'Permiso de ubicación denegado. Actívalo en el navegador para poder checar.'
            : err.code === err.POSITION_UNAVAILABLE
            ? 'No pudimos obtener tu ubicación. Verifica que el GPS esté activo.'
            : 'No pudimos obtener tu ubicación.'
        setGpsError(msg)
      },
      { enableHighAccuracy: true, maximumAge: 5000, timeout: 15000 },
    )
    return () => {
      if (watchId.current !== null) navigator.geolocation.clearWatch(watchId.current)
    }
  }, [])

  const checar = async (tipo: 'ENTRADA' | 'SALIDA') => {
    if (!pos) {
      toast({ title: 'Sin ubicación', description: 'Espera a que el GPS encuentre tu posición.', variant: 'destructive' })
      return
    }
    setEnviando(tipo)
    try {
      const res = await fetch('/api/checador/check', {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ tipo, lat: pos.lat, lng: pos.lng, accuracy: accuracy ?? undefined }),
      })
      const data = await res.json().catch(() => null)
      if (!res.ok) {
        toast({
          title: tipo === 'ENTRADA' ? 'No se pudo checar entrada' : 'No se pudo checar salida',
          description: data?.error ?? 'Intenta de nuevo.',
          variant: 'destructive',
        })
        return
      }
      // Hidrata el estado con la respuesta.
      const nuevaEntrada = data?.checadas?.find((c: { tipo: string }) => c.tipo === 'ENTRADA') ?? null
      const nuevaSalida = data?.checadas?.find((c: { tipo: string }) => c.tipo === 'SALIDA') ?? null
      setEntrada(
        nuevaEntrada
          ? { timestamp: nuevaEntrada.timestamp, lat: nuevaEntrada.lat, lng: nuevaEntrada.lng, accuracy: nuevaEntrada.accuracy ?? null }
          : entrada,
      )
      setSalida(
        nuevaSalida
          ? { timestamp: nuevaSalida.timestamp, lat: nuevaSalida.lat, lng: nuevaSalida.lng, accuracy: nuevaSalida.accuracy ?? null }
          : salida,
      )
      toast({
        title: tipo === 'ENTRADA' ? 'Entrada registrada' : 'Salida registrada',
        description: 'Tu checada quedó guardada y ya no puede modificarse.',
      })
    } finally {
      setEnviando(null)
    }
  }

  const fmtHora = (iso: string) =>
    new Date(iso).toLocaleTimeString('es-MX', { hour: '2-digit', minute: '2-digit', timeZone: 'America/Mexico_City' })

  const yaEntro = !!entrada
  const yaSalio = !!salida
  const estadoLabel = yaSalio ? 'Jornada cerrada' : yaEntro ? 'En jornada' : 'Sin checar'
  const estadoColor = yaSalio
    ? 'bg-amber-500/20 text-amber-400 border-amber-500/30'
    : yaEntro
    ? 'bg-emerald-500/20 text-emerald-400 border-emerald-500/30'
    : 'bg-secondary text-muted-foreground border-border/50'

  return (
    <div className="mx-auto max-w-2xl p-4 sm:p-6">
      <div className="mb-4 flex items-center justify-between gap-3">
        <div>
          <h1 className="text-xl font-semibold text-foreground sm:text-2xl">Checador</h1>
          <p className="text-sm text-muted-foreground">
            {nombre} · {new Date(fecha + 'T12:00:00').toLocaleDateString('es-MX', { weekday: 'long', day: 'numeric', month: 'long' })}
          </p>
        </div>
        {puedeAdmin && (
          <Link href="/checador/admin">
            <Button variant="outline" size="sm" className="gap-2">
              <Users className="h-4 w-4" /> Ver todos
            </Button>
          </Link>
        )}
      </div>

      <div className={`mb-4 rounded-2xl border px-4 py-3 ${estadoColor}`}>
        <div className="flex items-center gap-2 text-sm font-medium">
          <ShieldCheck className="h-4 w-4" /> {estadoLabel}
        </div>
      </div>

      <ChecadorMap pos={pos} accuracy={accuracy} entrada={entrada} salida={salida} />

      <div className="mt-3 flex items-start gap-2 text-xs text-muted-foreground">
        <MapPin className="mt-0.5 h-3.5 w-3.5 shrink-0" />
        <div>
          {gpsError ? (
            <span className="text-destructive">{gpsError}</span>
          ) : pos ? (
            <>
              Ubicación actual: {pos.lat.toFixed(5)}, {pos.lng.toFixed(5)}
              {accuracy ? ` · precisión ±${Math.round(accuracy)} m` : ''}
            </>
          ) : (
            'Buscando tu ubicación…'
          )}
        </div>
      </div>

      <div className="mt-6 grid grid-cols-1 gap-3 sm:grid-cols-2">
        <div className="rounded-2xl border border-border/50 bg-card p-4">
          <div className="mb-2 flex items-center gap-2 text-sm text-muted-foreground">
            <Clock className="h-4 w-4 text-emerald-400" /> Entrada
          </div>
          {entrada ? (
            <div>
              <div className="text-2xl font-semibold text-foreground">{fmtHora(entrada.timestamp)}</div>
              <div className="mt-1 text-xs text-muted-foreground">Guardada · no editable</div>
            </div>
          ) : (
            <Button
              size="lg"
              className="w-full gap-2 bg-emerald-500 text-white hover:bg-emerald-400"
              onClick={() => checar('ENTRADA')}
              disabled={!pos || enviando !== null}
            >
              <LogIn className="h-4 w-4" />
              {enviando === 'ENTRADA' ? 'Guardando…' : 'Checar entrada'}
            </Button>
          )}
        </div>

        <div className="rounded-2xl border border-border/50 bg-card p-4">
          <div className="mb-2 flex items-center gap-2 text-sm text-muted-foreground">
            <Clock className="h-4 w-4 text-amber-400" /> Salida
          </div>
          {salida ? (
            <div>
              <div className="text-2xl font-semibold text-foreground">{fmtHora(salida.timestamp)}</div>
              <div className="mt-1 text-xs text-muted-foreground">Guardada · no editable</div>
            </div>
          ) : (
            <Button
              size="lg"
              className="w-full gap-2 bg-amber-500 text-white hover:bg-amber-400"
              onClick={() => checar('SALIDA')}
              disabled={!pos || !yaEntro || enviando !== null}
              title={!yaEntro ? 'Primero checa entrada' : undefined}
            >
              <LogOut className="h-4 w-4" />
              {enviando === 'SALIDA' ? 'Guardando…' : 'Checar salida'}
            </Button>
          )}
        </div>
      </div>

      <p className="mt-4 text-center text-xs text-muted-foreground">
        Las checadas quedan selladas con fecha, hora y ubicación. No se pueden editar ni eliminar.
      </p>
    </div>
  )
}
