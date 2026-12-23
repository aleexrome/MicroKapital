'use client'

import { useRouter, useSearchParams, usePathname } from 'next/navigation'
import { useTransition } from 'react'
import { AlertTriangle } from 'lucide-react'

/**
 * Chips para filtrar las secciones "Renovación anticipada" y "Próximos
 * a renovar" por estado de mora: todos, solo al corriente, o solo con
 * mora. Preserva otros query params (asesor, ancla de sucursal).
 */
export function MoraFilter({ value }: { value: 'todos' | 'al_corriente' | 'con_mora' }) {
  const router = useRouter()
  const pathname = usePathname()
  const sp = useSearchParams()
  const [pending, startTransition] = useTransition()

  function navegar(nuevo: 'todos' | 'al_corriente' | 'con_mora') {
    const params = new URLSearchParams(sp?.toString() ?? '')
    if (nuevo === 'todos') params.delete('mora')
    else params.set('mora', nuevo)
    const qs = params.toString()
    startTransition(() => {
      router.push(qs ? `${pathname}?${qs}` : pathname)
    })
  }

  const chipClass = (activo: boolean, tono?: 'ok' | 'alerta') => {
    const base = 'text-xs rounded-full border px-2.5 py-1 transition-colors disabled:opacity-60'
    if (activo && tono === 'ok') return `${base} border-emerald-500/60 bg-emerald-500/15 text-emerald-300`
    if (activo && tono === 'alerta') return `${base} border-rose-500/60 bg-rose-500/15 text-rose-300`
    if (activo) return `${base} border-primary-500/60 bg-primary-500/15 text-primary-200`
    return `${base} border-border/60 bg-background/60 hover:bg-muted/40`
  }

  return (
    <div className="flex flex-wrap items-center gap-2 pb-2 border-b border-border/40">
      <span className="text-xs uppercase tracking-wider text-muted-foreground mr-1 inline-flex items-center gap-1">
        <AlertTriangle className="h-3 w-3" /> Mora:
      </span>
      <button type="button" disabled={pending} onClick={() => navegar('todos')} className={chipClass(value === 'todos')}>
        Todos
      </button>
      <button type="button" disabled={pending} onClick={() => navegar('al_corriente')} className={chipClass(value === 'al_corriente', 'ok')}>
        Solo al corriente
      </button>
      <button type="button" disabled={pending} onClick={() => navegar('con_mora')} className={chipClass(value === 'con_mora', 'alerta')}>
        Solo con mora
      </button>
    </div>
  )
}
