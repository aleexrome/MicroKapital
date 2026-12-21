'use client'

import { useEffect, useRef } from 'react'
import { MapContainer, TileLayer, Marker, Circle, useMap } from 'react-leaflet'
import L from 'leaflet'
import 'leaflet/dist/leaflet.css'

// Fix para iconos default de Leaflet con Next: webpack no resuelve las
// URLs de imágenes del paquete, así que armamos un icono inline.
const defaultIcon = L.divIcon({
  className: 'checador-marker',
  html: `<div style="width:14px;height:14px;background:#3b82f6;border:3px solid #fff;border-radius:999px;box-shadow:0 0 0 2px rgba(59,130,246,.4);"></div>`,
  iconSize: [20, 20],
  iconAnchor: [10, 10],
})

const pinIcon = (color: string) =>
  L.divIcon({
    className: 'checador-pin',
    html: `<div style="width:18px;height:18px;background:${color};border:3px solid #fff;border-radius:999px;box-shadow:0 2px 6px rgba(0,0,0,.4);"></div>`,
    iconSize: [24, 24],
    iconAnchor: [12, 12],
  })

const entradaIcon = pinIcon('#10b981')
const salidaIcon = pinIcon('#f59e0b')

type Punto = { lat: number; lng: number } | null

function Recenter({ center, zoom }: { center: [number, number]; zoom?: number }) {
  const map = useMap()
  // Recentrar solo cuando cambian coordenadas (no en cada render).
  const prev = useRef<[number, number] | null>(null)
  useEffect(() => {
    if (!prev.current || prev.current[0] !== center[0] || prev.current[1] !== center[1]) {
      map.setView(center, zoom ?? map.getZoom())
      prev.current = center
    }
  }, [center, zoom, map])
  return null
}

export function ChecadorMap({
  pos,
  accuracy,
  entrada,
  salida,
  height = 320,
}: {
  pos: { lat: number; lng: number } | null
  accuracy: number | null
  entrada: Punto
  salida: Punto
  height?: number
}) {
  // Centro inicial: posición del usuario, o si no hay, pin de entrada,
  // o si tampoco hay, centro de México.
  const center: [number, number] = pos
    ? [pos.lat, pos.lng]
    : entrada
    ? [entrada.lat, entrada.lng]
    : salida
    ? [salida.lat, salida.lng]
    : [19.4326, -99.1332]

  return (
    <div style={{ height }} className="overflow-hidden rounded-2xl border border-border/50">
      <MapContainer center={center} zoom={16} style={{ height: '100%', width: '100%' }} scrollWheelZoom={false}>
        <TileLayer
          attribution='&copy; <a href="https://www.openstreetmap.org/copyright">OpenStreetMap</a>'
          url="https://{s}.tile.openstreetmap.org/{z}/{x}/{y}.png"
        />
        <Recenter center={center} />
        {pos && (
          <>
            <Marker position={[pos.lat, pos.lng]} icon={defaultIcon} />
            {accuracy && accuracy > 0 ? (
              <Circle center={[pos.lat, pos.lng]} radius={accuracy} pathOptions={{ color: '#3b82f6', fillOpacity: 0.08 }} />
            ) : null}
          </>
        )}
        {entrada && <Marker position={[entrada.lat, entrada.lng]} icon={entradaIcon} />}
        {salida && <Marker position={[salida.lat, salida.lng]} icon={salidaIcon} />}
      </MapContainer>
    </div>
  )
}
