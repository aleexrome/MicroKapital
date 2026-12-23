'use client'

import { useRouter, useSearchParams, usePathname } from 'next/navigation'
import { useTransition } from 'react'
import { User as UserIcon, X } from 'lucide-react'

/**
 * Select de asesor para /renovaciones. Filtra las secciones mostradas
 * a solo las filas cuyo cobradorId coincida. Se controla con el
 * query param `?asesor=<userId>`. Preserva cualquier otro query param
 * (p.ej. el ancla de sucursal).
 */
export function AsesorFilter({
  asesores,
  value,
}: {
  asesores: Array<{ id: string; nombre: string; count: number }>
  value: string | null
}) {
  const router = useRouter()
  const pathname = usePathname()
  const sp = useSearchParams()
  const [pending, startTransition] = useTransition()

  if (asesores.length <= 1) return null

  function navegarConAsesor(nuevo: string | null) {
    const params = new URLSearchParams(sp?.toString() ?? '')
    if (nuevo) params.set('asesor', nuevo)
    else params.delete('asesor')
    const qs = params.toString()
    startTransition(() => {
      router.push(qs ? `${pathname}?${qs}` : pathname)
    })
  }

  return (
    <div className="flex flex-wrap items-center gap-2 pb-2 border-b border-border/40">
      <span className="text-xs uppercase tracking-wider text-muted-foreground mr-1 inline-flex items-center gap-1">
        <UserIcon className="h-3 w-3" /> Asesor:
      </span>
      <select
        value={value ?? ''}
        onChange={(e) => navegarConAsesor(e.target.value || null)}
        disabled={pending}
        className="text-xs rounded-full border border-border/60 bg-background/60 hover:bg-muted/40 px-2.5 py-1 transition-colors disabled:opacity-60"
      >
        <option value="">Todos ({asesores.reduce((s, a) => s + a.count, 0)})</option>
        {asesores.map((a) => (
          <option key={a.id} value={a.id}>
            {a.nombre} ({a.count})
          </option>
        ))}
      </select>
      {value && (
        <button
          type="button"
          onClick={() => navegarConAsesor(null)}
          className="text-xs rounded-full border border-border/60 bg-background/60 hover:bg-muted/40 px-2.5 py-1 inline-flex items-center gap-1"
          title="Quitar filtro"
        >
          <X className="h-3 w-3" /> Quitar
        </button>
      )}
    </div>
  )
}
