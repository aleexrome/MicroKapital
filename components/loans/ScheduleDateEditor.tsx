'use client'

import { useEffect, useState } from 'react'
import { createPortal } from 'react-dom'
import { useRouter } from 'next/navigation'
import { Button } from '@/components/ui/button'
import { useToast } from '@/components/ui/use-toast'
import { Badge } from '@/components/ui/badge'
import { Loader2, Pencil, Check, X, AlertCircle, Undo2, CheckCircle2, Info, Eye } from 'lucide-react'
import { formatMoney } from '@/lib/utils'
import { formatDate } from '@/lib/utils'
import type { ScheduleStatus } from '@prisma/client'
import { opcionesMora, labelMora, type MoraDeteccion } from '@/lib/moras'

export interface PaymentInfo {
  quien: string
  rol: string
  cuando: string
}

const ROL_LABEL: Record<string, string> = {
  SUPER_ADMIN:        'Super Administrador',
  DIRECTOR_GENERAL:   'Director General',
  DIRECTOR_COMERCIAL: 'Director Comercial',
  GERENTE_ZONAL:      'Gerente Zonal',
  GERENTE:            'Gerente',
  COORDINADOR:        'Coordinador',
  COBRADOR:           'Cobrador',
}

const STATUS_VARIANT: Record<ScheduleStatus, 'success' | 'warning' | 'error' | 'info' | 'outline'> = {
  PAID: 'success',
  PENDING: 'warning',
  OVERDUE: 'error',
  PARTIAL: 'info',
  ADVANCE: 'success',
  FINANCIADO: 'outline',
}
const STATUS_LABEL: Record<ScheduleStatus, string> = {
  PAID: 'Pagado',
  PENDING: 'Pendiente',
  OVERDUE: 'Vencido',
  PARTIAL: 'Parcial',
  ADVANCE: 'Adelantado',
  FINANCIADO: 'Financiado',
}

function toInputValue(date: string | Date): string {
  const d = typeof date === 'string' ? new Date(date) : date
  const y = d.getUTCFullYear()
  const m = String(d.getUTCMonth() + 1).padStart(2, '0')
  const day = String(d.getUTCDate()).padStart(2, '0')
  return `${y}-${m}-${day}`
}

interface ScheduleItem {
  id: string
  numeroPago: number
  fechaVencimiento: Date | string
  montoEsperado: number
  /** Suma acumulada de todos los parciales cobrados en esta cuota.
   *  Opcional para retro-compatibilidad con vistas que no envían el
   *  desglose (ej. GrupoCalendar); si no viene, se asume 0. */
  montoPagado?: number
  estado: ScheduleStatus
  pagadoAt?: Date | string | null
  paymentInfo?: PaymentInfo
  /** Si la cuota está PENDING tras un "Deshacer" aplicado por Dirección,
   *  aquí viene quién lo revirtió y cuándo. Se muestra como panel ámbar
   *  debajo del renglón, mismo patrón que paymentInfo pero en rojo/ámbar
   *  para distinguirlo. Si la cuota se vuelve a pagar, el server deja
   *  de enviar este campo (porque ya no está PENDING). */
  revertInfo?: PaymentInfo
  tickets?: { numeroTicket: string; esReimpresion: boolean; impresoAt: string }[]
  /** Historial de cada parcial cobrado (fecha, monto, ticket). Se
   *  muestra desglosado en sub-filas cuando hay más de un cobro o
   *  cuando la cuota está en PARTIAL. */
  parciales?: Array<{
    id: string
    monto: number
    fechaHora: string
    ticketNumero: string | null
    /** Método del Payment. TRANSFER + statusTransferencia=PENDIENTE
     *  significa que el coord ya lo capturó pero el GZ no ha
     *  verificado — el schedule sigue en PENDING/OVERDUE pero la
     *  cuota ya está "cubierta en verificación". */
    metodoPago?: 'CASH' | 'CARD' | 'TRANSFER'
    statusTransferencia?: 'PENDIENTE' | 'VERIFICADO' | 'RECHAZADO' | null
  }>
  /** Moras/multas asociadas al pago. Puede haber hasta 2 (una MULTA y
   *  una MORA) porque el mismo schedule puede acumular ambos recargos. */
  moras?: Array<{
    id: string
    tipo: 'MULTA' | 'MORA'
    monto: number
    cobrada: boolean
    cobradaAt?: string | null
  }>
}

interface Props {
  loanId: string
  schedule: ScheduleItem[]
  canCapture: boolean
  canEditDates: boolean
  canUndo: boolean
}

export function ScheduleDateEditor({ loanId, schedule, canCapture, canEditDates, canUndo }: Props) {
  const router    = useRouter()
  const { toast } = useToast()

  const [editingId, setEditingId]           = useState<string | null>(null)
  const [dateValue, setDateValue]           = useState('')
  const [saving, setSaving]                 = useState(false)

  const [confirmUndoId, setConfirmUndoId]   = useState<string | null>(null)
  const [undoing, setUndoing]               = useState(false)
  const [undoReason, setUndoReason]         = useState('')
  // Mount flag para createPortal — evita hydration mismatch en SSR.
  const [mounted, setMounted]               = useState(false)
  useEffect(() => { setMounted(true) }, [])

  const [confirmApplyId, setConfirmApplyId] = useState<string | null>(null)
  const [applying, setApplying]             = useState(false)

  const [openInfoId, setOpenInfoId]         = useState<string | null>(null)

  const [confirmUndoMoraId, setConfirmUndoMoraId] = useState<string | null>(null)
  const [undoingMora, setUndoingMora]             = useState(false)

  function startEdit(s: ScheduleItem) {
    setEditingId(s.id)
    setDateValue(toInputValue(s.fechaVencimiento))
  }

  async function saveDate(s: ScheduleItem) {
    if (!dateValue) return
    setSaving(true)
    try {
      const res = await fetch(`/api/loans/${loanId}/schedule/${s.id}`, {
        method: 'PATCH',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ fechaVencimiento: dateValue }),
      })
      const data = await res.json()
      if (!res.ok) throw new Error(data.error ?? 'Error')
      toast({ title: data.message ?? `Pago ${s.numeroPago} — fecha actualizada` })
      setEditingId(null)
      router.refresh()
    } catch (e) {
      toast({ title: 'Error', description: e instanceof Error ? e.message : 'Error', variant: 'destructive' })
    } finally {
      setSaving(false)
    }
  }

  async function undoPayment(s: ScheduleItem) {
    const justificacion = undoReason.trim()
    if (justificacion.length < 5) {
      toast({ title: 'Justificación muy corta', description: 'Mínimo 5 caracteres.', variant: 'destructive' })
      return
    }
    setUndoing(true)
    try {
      const res = await fetch(`/api/loans/${loanId}/schedule/${s.id}/undo`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ justificacion }),
      })
      const data = await res.json()
      if (!res.ok) throw new Error(data.error ?? 'Error')
      toast({ title: data.message ?? `Pago ${s.numeroPago} revertido a Pendiente` })
      setConfirmUndoId(null)
      setUndoReason('')
      router.refresh()
    } catch (e) {
      toast({ title: 'Error', description: e instanceof Error ? e.message : 'Error', variant: 'destructive' })
    } finally {
      setUndoing(false)
    }
  }

  async function undoMora(s: ScheduleItem, moraId: string) {
    setUndoingMora(true)
    try {
      const res = await fetch(
        `/api/loans/${loanId}/schedule/${s.id}/mora/${moraId}`,
        { method: 'DELETE' },
      )
      const data = await res.json()
      if (!res.ok) throw new Error(data.error ?? 'Error')
      toast({ title: data.message ?? 'Cobro de multa/mora revertido' })
      setConfirmUndoMoraId(null)
      router.refresh()
    } catch (e) {
      toast({ title: 'Error', description: e instanceof Error ? e.message : 'Error', variant: 'destructive' })
    } finally {
      setUndoingMora(false)
    }
  }

  async function applyPayment(s: ScheduleItem, metodoPago: 'CASH' | 'TRANSFER') {
    setApplying(true)
    try {
      const res = await fetch(`/api/loans/${loanId}/schedule/${s.id}/apply`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ metodoPago }),
      })
      const data = await res.json()
      if (!res.ok) throw new Error(data.error ?? 'Error')
      toast({ title: data.message ?? `Pago ${s.numeroPago} aplicado` })
      setConfirmApplyId(null)
      router.refresh()
    } catch (e) {
      toast({ title: 'Error', description: e instanceof Error ? e.message : 'Error', variant: 'destructive' })
    } finally {
      setApplying(false)
    }
  }

  const today = new Date()
  today.setHours(0, 0, 0, 0)

  return (
    <div className="divide-y">
      {schedule.map((s) => {
        const isEditing = editingId === s.id
        // canUndo (DG/SUPER_ADMIN) → puede editar TODAS las filas, incluyendo PAID.
        // canEditDates sin canUndo → puede editar PENDING, OVERDUE, PARTIAL (no PAID, ADVANCE ni FINANCIADO).
        const editable = canEditDates && (canUndo || (s.estado !== 'PAID' && s.estado !== 'ADVANCE' && s.estado !== 'FINANCIADO'))

        // Visually overdue: fecha pasada con estado pendiente/parcial, OR estado explícito OVERDUE
        const _d = typeof s.fechaVencimiento === 'string' ? new Date(s.fechaVencimiento) : s.fechaVencimiento
        const dueDate = new Date(_d.getUTCFullYear(), _d.getUTCMonth(), _d.getUTCDate())
        const isVisuallyOverdue =
          s.estado === 'OVERDUE' ||
          ((s.estado === 'PENDING' || s.estado === 'PARTIAL') && dueDate < today)

        const canApplyRow  = canUndo && (s.estado === 'PENDING' || s.estado === 'OVERDUE' || s.estado === 'PARTIAL')
        // Revertir también funciona en PARTIAL: elimina los abonos
        // capturados y deja la cuota en PENDING limpia.
        const canUndoRow   = canUndo && (s.estado === 'PAID' || s.estado === 'PARTIAL')

        // Suma de transferencias YA capturadas por esta cuota que aún
        // están esperando verificación. Si cubren lo que falta, se
        // bloquea el botón Capturar — no permitir meter otra captura
        // encima de una pendiente (evita duplicados por confusión).
        const pendienteVerifSum = (s.parciales ?? []).reduce(
          (sum, p) =>
            p.metodoPago === 'TRANSFER' && p.statusTransferencia === 'PENDIENTE'
              ? sum + p.monto
              : sum,
          0,
        )
        const faltanteReal = Math.max(
          0,
          s.montoEsperado - (s.montoPagado ?? 0) - pendienteVerifSum,
        )
        const yaCubiertaConPendientes = pendienteVerifSum > 0 && faltanteReal <= 0.009

        const isPaidStatus = s.estado === 'PAID' || s.estado === 'ADVANCE' || s.estado === 'FINANCIADO'
        const infoOpen = openInfoId === s.id

        return (
          <div
            key={s.id}
            className={`py-2 text-sm ${isVisuallyOverdue ? 'bg-red-500/5' : ''}`}
          >
          <div className="flex items-center gap-2">
            <span className={`w-7 shrink-0 ${isVisuallyOverdue ? 'text-red-400 font-semibold' : 'text-muted-foreground'}`}>
              {s.numeroPago}.
            </span>

            {/* Date cell */}
            {isEditing ? (
              <div className="flex items-center gap-1">
                <input
                  type="date"
                  value={dateValue}
                  onChange={(e) => setDateValue(e.target.value)}
                  className="border rounded px-2 py-0.5 text-xs"
                  autoFocus
                />
                <Button
                  size="sm"
                  className="h-6 w-6 p-0"
                  variant="success"
                  disabled={saving}
                  onClick={() => saveDate(s)}
                >
                  {saving ? <Loader2 className="h-3 w-3 animate-spin" /> : <Check className="h-3 w-3" />}
                </Button>
                <Button
                  size="sm"
                  className="h-6 w-6 p-0"
                  variant="outline"
                  disabled={saving}
                  onClick={() => setEditingId(null)}
                >
                  <X className="h-3 w-3" />
                </Button>
              </div>
            ) : (
              <span className="w-24 shrink-0 flex items-center gap-1">
                <span className={isVisuallyOverdue ? 'text-red-400 font-medium' : ''}>
                  {formatDate(s.fechaVencimiento)}
                </span>
                {isVisuallyOverdue && (
                  <AlertCircle className="h-3.5 w-3.5 text-red-400 shrink-0" />
                )}
                {editable && (
                  <button
                    onClick={() => startEdit(s)}
                    className="text-muted-foreground hover:text-primary-600 transition-colors"
                    title="Editar fecha"
                  >
                    <Pencil className="h-3 w-3" />
                  </button>
                )}
              </span>
            )}

            <span className="font-medium w-20 shrink-0">{formatMoney(s.montoEsperado)}</span>
            <Badge
              variant={isVisuallyOverdue ? 'error' : STATUS_VARIANT[s.estado]}
              className={`text-xs${s.estado === 'FINANCIADO' ? ' border-violet-400 text-violet-700 bg-violet-50' : ''}`}
            >
              {isVisuallyOverdue ? 'Vencido' : STATUS_LABEL[s.estado]}
            </Badge>

            {/* Fecha y hora de cobro — visible para todos los roles cuando está pagado */}
            {isPaidStatus && s.pagadoAt && (
              <span className="text-xs text-emerald-400/80 shrink-0">
                {new Date(s.pagadoAt).toLocaleString('es-MX', {
                  day: '2-digit', month: '2-digit', year: '2-digit',
                  hour: '2-digit', minute: '2-digit',
                })}
              </span>
            )}

            {/* Icono de información — solo si hay datos de quién cobró (DG / SUPER_ADMIN) */}
            {isPaidStatus && s.paymentInfo && (
              <button
                onClick={() => setOpenInfoId(infoOpen ? null : s.id)}
                className={`shrink-0 rounded-full p-0.5 transition-colors ${infoOpen ? 'text-white' : 'text-white/70 hover:text-white'}`}
                title="Ver quién registró este pago"
              >
                <Info className="h-3.5 w-3.5" />
              </button>
            )}

            {/* Icono de información para cuotas REVERTIDAS — mismo patrón
                que el pagado, pero en ámbar porque indica un rollback.
                Solo aparece si el schedule está PENDING por un undo. */}
            {!isPaidStatus && s.revertInfo && (
              <button
                onClick={() => setOpenInfoId(infoOpen ? null : s.id)}
                className={`shrink-0 rounded-full p-0.5 transition-colors ${infoOpen ? 'text-amber-300' : 'text-amber-300/70 hover:text-amber-300'}`}
                title="Ver quién revirtió este pago"
              >
                <Info className="h-3.5 w-3.5" />
              </button>
            )}

            {canCapture && (s.estado === 'PENDING' || s.estado === 'OVERDUE' || s.estado === 'PARTIAL') && (
              yaCubiertaConPendientes ? (
                <span
                  className="ml-auto flex items-center gap-1 text-xs border border-dashed border-amber-500/40 rounded px-2 py-1 bg-amber-500/10 text-amber-200 shrink-0 cursor-default"
                  title="Ya hay una transferencia por el monto completo esperando verificación del GZ. No captures otra."
                >
                  ⏳ En verificación
                </span>
              ) : (
                <a
                  href={`/cobros/capturar/${s.id}`}
                  className="ml-auto flex items-center gap-1 text-xs border rounded px-2 py-1 hover:bg-gray-50 transition-colors shrink-0"
                >
                  Capturar
                </a>
              )
            )}

            {/* Aplicar Pago — solo Director, para filas PENDING / OVERDUE / PARTIAL.
                Pregunta método (efectivo / transferencia) antes de aplicar. */}
            {canApplyRow && (
              <div className={canCapture ? 'shrink-0' : 'ml-auto shrink-0'}>
                {confirmApplyId === s.id ? (
                  <div className="flex items-center gap-1.5 flex-wrap">
                    <span className="text-xs text-emerald-400">¿Método?</span>
                    <Button
                      size="sm"
                      variant="success"
                      className="h-6 px-2 text-xs"
                      disabled={applying}
                      onClick={() => applyPayment(s, 'CASH')}
                      title="Aplicar en efectivo"
                    >
                      {applying ? <Loader2 className="h-3 w-3 animate-spin" /> : '💵 Efectivo'}
                    </Button>
                    <Button
                      size="sm"
                      variant="default"
                      className="h-6 px-2 text-xs"
                      disabled={applying}
                      onClick={() => applyPayment(s, 'TRANSFER')}
                      title="Aplicar como transferencia"
                    >
                      {applying ? <Loader2 className="h-3 w-3 animate-spin" /> : '🏦 Transfer'}
                    </Button>
                    <Button
                      size="sm"
                      variant="outline"
                      className="h-6 px-2 text-xs"
                      disabled={applying}
                      onClick={() => setConfirmApplyId(null)}
                    >
                      Cancelar
                    </Button>
                  </div>
                ) : (
                  <button
                    onClick={() => setConfirmApplyId(s.id)}
                    className="flex items-center gap-1 text-xs text-muted-foreground hover:text-emerald-400 transition-colors border border-dashed border-border/50 rounded px-2 py-1 hover:border-emerald-400/50"
                    title="Aplicar pago (Director)"
                  >
                    <CheckCircle2 className="h-3 w-3" />
                    Aplicar
                  </button>
                )}
              </div>
            )}

            {/* Ver ticket(s) — para filas PAID con tickets registrados (original + reimpresiones) */}
            {s.estado === 'PAID' && s.tickets && s.tickets.length > 0 && (
              <div className="shrink-0 flex items-center gap-1 flex-wrap">
                {s.tickets.map((t, i) => (
                  <a
                    key={t.numeroTicket}
                    href={`/verificar/${encodeURIComponent(t.numeroTicket)}`}
                    target="_blank"
                    rel="noopener noreferrer"
                    className={`flex items-center gap-1 text-xs transition-colors border border-dashed rounded px-2 py-1 ${
                      t.esReimpresion
                        ? 'text-amber-400 border-amber-400/40 hover:border-amber-400/70 hover:bg-amber-500/5'
                        : 'text-muted-foreground border-border/50 hover:text-primary-400 hover:border-primary-400/50'
                    }`}
                    title={t.esReimpresion ? `Reimpresion: ${t.numeroTicket}` : `Ticket original: ${t.numeroTicket}`}
                  >
                    <Eye className="h-3 w-3" />
                    {t.esReimpresion ? `Reimpr. ${i}` : 'Ticket'}
                  </a>
                ))}
              </div>
            )}

            {/* Deshacer Pago — abre modal que pide justificación obligatoria */}
            {canUndoRow && (
              <div className="ml-auto shrink-0">
                <button
                  onClick={() => { setUndoReason(''); setConfirmUndoId(s.id) }}
                  className="flex items-center gap-1 text-xs text-muted-foreground hover:text-amber-400 transition-colors border border-dashed border-border/50 rounded px-2 py-1 hover:border-amber-400/50"
                  title="Deshacer pago (requiere justificación)"
                >
                  <Undo2 className="h-3 w-3" />
                  Deshacer
                </button>
              </div>
            )}
          </div>

          {/* Panel de información de cobro — visible solo al hacer clic en ⓘ.
              Si la cuota está PAID muestra el panel azul (quién registró);
              si está PENDING tras un undo muestra el panel ámbar (quién
              revirtió). Son mutuamente excluyentes porque solo uno de los
              dos campos viene poblado a la vez. */}
          {infoOpen && isPaidStatus && s.paymentInfo && (
            <div className="ml-7 mt-1 mb-1 rounded-lg border border-sky-200 bg-sky-50 px-3 py-2 text-xs text-sky-900 flex flex-col gap-0.5">
              <p><span className="font-semibold">Registrado por:</span> {s.paymentInfo.quien} <span className="text-sky-600">({ROL_LABEL[s.paymentInfo.rol] ?? s.paymentInfo.rol})</span></p>
              <p><span className="font-semibold">Fecha y hora:</span> {new Date(s.paymentInfo.cuando).toLocaleString('es-MX', { day: '2-digit', month: '2-digit', year: 'numeric', hour: '2-digit', minute: '2-digit' })}</p>
            </div>
          )}
          {infoOpen && !isPaidStatus && s.revertInfo && (
            <div className="ml-7 mt-1 mb-1 rounded-lg border border-amber-300/50 bg-amber-500/15 px-3 py-2 text-xs text-amber-100 flex flex-col gap-0.5">
              <p><span className="font-semibold text-amber-200">Revertido por:</span> {s.revertInfo.quien} <span className="text-amber-300/80">({ROL_LABEL[s.revertInfo.rol] ?? s.revertInfo.rol})</span></p>
              <p><span className="font-semibold text-amber-200">Fecha y hora:</span> {new Date(s.revertInfo.cuando).toLocaleString('es-MX', { day: '2-digit', month: '2-digit', year: 'numeric', hour: '2-digit', minute: '2-digit' })}</p>
            </div>
          )}

          {/* Desglose de parciales — se muestra SIEMPRE que haya al
              menos un Payment registrado (aunque sea una sola transfer
              pendiente de verificación). Antes solo se mostraba si
              había >1 parcial o estado=PARTIAL; eso hacía que un coord
              capturara una transfer, no la viera en el calendario y
              terminara capturando otra duplicada. Ahora apenas aparece
              un pago, se ve aquí con su estado (pendiente/verificado).
              Al final se agrega una línea con el adeudo real
              descontando los pagos ya respaldados + los pendientes
              por verificar. */}
          {(() => {
            const parciales = s.parciales ?? []
            if (parciales.length === 0) return null
            const pendienteVerifSum = parciales.reduce(
              (sum, p) =>
                p.metodoPago === 'TRANSFER' && p.statusTransferencia === 'PENDIENTE'
                  ? sum + p.monto
                  : sum,
              0,
            )
            const adeudo = Math.max(
              0,
              s.montoEsperado - (s.montoPagado ?? 0) - pendienteVerifSum,
            )
            return (
              <div className="ml-7 mt-1 mb-1 pl-2 border-l-2 border-dashed border-emerald-400/40 space-y-1">
                {parciales.map((p, i) => {
                  const esTransferPend =
                    p.metodoPago === 'TRANSFER' && p.statusTransferencia === 'PENDIENTE'
                  return (
                    <div
                      key={p.id}
                      className="flex items-center gap-2 text-xs"
                    >
                      <span className="text-muted-foreground shrink-0">
                        {i + 1 === parciales.length ? '└─' : '├─'}
                      </span>
                      <span className="text-muted-foreground">
                        {new Date(p.fechaHora).toLocaleString('es-MX', {
                          day: '2-digit', month: '2-digit', year: '2-digit',
                          hour: '2-digit', minute: '2-digit',
                        })}
                      </span>
                      <span className={esTransferPend
                        ? 'font-medium text-amber-300'
                        : 'font-medium text-emerald-400'}>
                        {formatMoney(p.monto)}
                      </span>
                      {esTransferPend && (
                        <span
                          className="inline-flex items-center gap-1 rounded-full border border-amber-500/40 bg-amber-500/15 px-2 py-0.5 text-[10px] text-amber-200"
                          title="Transferencia capturada — esperando que el GZ la verifique"
                        >
                          ⏳ Pendiente verif.
                        </span>
                      )}
                      {p.ticketNumero && (
                        <span className="ml-auto text-[10px] text-muted-foreground font-mono">
                          {p.ticketNumero}
                        </span>
                      )}
                    </div>
                  )
                })}
                {pendienteVerifSum > 0 && (
                  <div className="flex items-center gap-2 text-xs pt-1 border-t border-border/30">
                    <span className="text-muted-foreground shrink-0">→</span>
                    <span className="text-muted-foreground">En verificación:</span>
                    <span className="ml-auto font-semibold text-amber-300">
                      {formatMoney(pendienteVerifSum)}
                    </span>
                  </div>
                )}
                {adeudo > 0 && (
                  <div className="flex items-center gap-2 text-xs pt-1 border-t border-border/30">
                    <span className="text-muted-foreground shrink-0">→</span>
                    <span className="text-muted-foreground">Adeudo de esta cuota:</span>
                    <span className="ml-auto font-semibold text-amber-400">{formatMoney(adeudo)}</span>
                  </div>
                )}
                {adeudo === 0 && pendienteVerifSum > 0 && (
                  <div className="flex items-center gap-2 text-xs pt-1 border-t border-border/30">
                    <span className="text-muted-foreground shrink-0">→</span>
                    <span className="text-amber-300">
                      Cuota cubierta — esperando verificación para cerrar
                    </span>
                  </div>
                )}
              </div>
            )
          })()}

          {/* Sub-filas de multa y mora — indentadas bajo el pago.
              Cada schedule puede tener HASTA DOS moras cobrables (una
              MULTA y una MORA), gracias al unique compuesto en BD. Para
              cada tipo:
                - si ya está cobrada → fila "Cobrada" con Deshacer (DG/DC),
                - si aplica según opcionesMora() → fila "Pendiente" con
                  botón Cobrar,
                - si no aplica y no está cobrada → nada. */}
          {(() => {
            const moras = s.moras ?? []
            const op = opcionesMora(_d, new Date())
            const opciones: MoraDeteccion[] = []
            if (op.multa) opciones.push(op.multa)
            if (op.mora)  opciones.push(op.mora)

            // Cada tipo aparece si ya esta cobrado (en `moras`) o si aplica
            // como opcion abierta (`opciones`). Duplicados por tipo se
            // colapsan quedandose con la cobrada si existe.
            type FilaMora =
              | { kind: 'cobrada'; tipo: 'MULTA' | 'MORA'; cobrada: NonNullable<ScheduleItem['moras']>[number] }
              | { kind: 'pendiente'; tipo: 'MULTA' | 'MORA'; opcion: MoraDeteccion }
            const tipos: Array<'MULTA' | 'MORA'> = ['MULTA', 'MORA']
            const filas: FilaMora[] = tipos.flatMap<FilaMora>((tipo) => {
              const cobrada = moras.find((m) => m.tipo === tipo && m.cobrada)
              const opcion  = opciones.find((o) => o.tipo === tipo)
              if (cobrada) return [{ kind: 'cobrada', tipo, cobrada }]
              if (opcion)  return [{ kind: 'pendiente', tipo, opcion }]
              return []
            })
            if (filas.length === 0) return null

            return (
              <>
                {filas.map((fila) => {
                  const colorClass = fila.tipo === 'MORA'
                    ? 'border-rose-400/50 text-rose-400 bg-rose-500/10'
                    : 'border-amber-400/50 text-amber-400 bg-amber-500/10'

                  if (fila.kind === 'cobrada') {
                    const mora = fila.cobrada
                    const confirmingUndo = confirmUndoMoraId === mora.id
                    return (
                      <div
                        key={fila.tipo}
                        className="ml-7 mt-1 mb-1 pl-2 border-l-2 border-dashed border-border/50 flex items-center gap-2 text-sm"
                      >
                        <span className="text-xs text-muted-foreground shrink-0">└─</span>
                        <Badge variant="warning" className={`text-xs shrink-0 ${colorClass}`}>
                          {labelMora(mora.tipo)}
                        </Badge>
                        <span className="font-medium w-20 shrink-0">{formatMoney(mora.monto)}</span>
                        <Badge variant="success" className="text-xs shrink-0">Cobrada</Badge>
                        {mora.cobradaAt && (
                          <span className="text-xs text-emerald-400/80 shrink-0">
                            {new Date(mora.cobradaAt).toLocaleString('es-MX', {
                              day: '2-digit', month: '2-digit', year: '2-digit',
                              hour: '2-digit', minute: '2-digit',
                            })}
                          </span>
                        )}
                        {canUndo && (
                          <div className="ml-auto shrink-0">
                            {confirmingUndo ? (
                              <div className="flex items-center gap-1.5">
                                <span className="text-xs text-amber-400">¿Revertir?</span>
                                <Button
                                  size="sm"
                                  variant="destructive"
                                  className="h-6 px-2 text-xs"
                                  disabled={undoingMora}
                                  onClick={() => undoMora(s, mora.id)}
                                >
                                  {undoingMora ? <Loader2 className="h-3 w-3 animate-spin" /> : 'Sí'}
                                </Button>
                                <Button
                                  size="sm"
                                  variant="outline"
                                  className="h-6 px-2 text-xs"
                                  disabled={undoingMora}
                                  onClick={() => setConfirmUndoMoraId(null)}
                                >
                                  No
                                </Button>
                              </div>
                            ) : (
                              <button
                                onClick={() => setConfirmUndoMoraId(mora.id)}
                                className="flex items-center gap-1 text-xs text-muted-foreground hover:text-amber-400 transition-colors border border-dashed border-border/50 rounded px-2 py-1 hover:border-amber-400/50"
                                title="Deshacer cobro de multa/mora (DG/DC)"
                              >
                                <Undo2 className="h-3 w-3" />
                                Deshacer
                              </button>
                            )}
                          </div>
                        )}
                      </div>
                    )
                  }

                  const f = fila.opcion
                  return (
                    <div
                      key={fila.tipo}
                      className="ml-7 mt-1 mb-1 pl-2 border-l-2 border-dashed border-border/50 flex items-center gap-2 text-sm"
                    >
                      <span className="text-xs text-muted-foreground shrink-0">└─</span>
                      <Badge variant="warning" className={`text-xs shrink-0 ${colorClass}`}>
                        {labelMora(f.tipo)}
                      </Badge>
                      <span className="font-medium w-20 shrink-0">{formatMoney(f.monto)}</span>
                      <Badge variant="outline" className="text-xs shrink-0 text-muted-foreground">
                        Pendiente
                      </Badge>
                      {canCapture && (
                        <a
                          href={`/cobros/capturar-mora/${s.id}?tipo=${f.tipo}`}
                          className="ml-auto flex items-center gap-1 text-xs border rounded px-2 py-1 hover:bg-gray-50 transition-colors shrink-0"
                          title={f.tipo === 'MORA'
                            ? 'Cobrar mora de $500'
                            : 'Cobrar multa de $200'}
                        >
                          Cobrar
                        </a>
                      )}
                    </div>
                  )
                })}
              </>
            )
          })()}
          </div>
        )
      })}

      {/* Modal de justificación para "Deshacer". Vive en un portal al
          body para escapar stacking contexts de las cards del detalle
          del préstamo (mismo issue que el modal de eliminar cliente). */}
      {confirmUndoId && mounted && createPortal(
        (() => {
          const target = schedule.find((s) => s.id === confirmUndoId)
          if (!target) return null
          return (
            <div
              className="fixed inset-0 z-[100] flex items-center justify-center bg-black/50 p-4"
              onClick={(e) => {
                if (e.target === e.currentTarget && !undoing) {
                  setConfirmUndoId(null); setUndoReason('')
                }
              }}
            >
              <div className="bg-white rounded-lg shadow-xl max-w-md w-full p-6 space-y-4 max-h-[90vh] overflow-y-auto">
                <h2 className="text-lg font-semibold text-gray-900">
                  Deshacer pago #{target.numeroPago}
                </h2>
                <p className="text-sm text-gray-600">
                  Esta acción regresa la cuota a <strong>Pendiente</strong> y borra el ticket.
                  Escribe por qué estás revirtiendo este pago — se guarda en el histórico
                  de pagos revertidos para auditoría.
                </p>
                <textarea
                  autoFocus
                  value={undoReason}
                  onChange={(e) => setUndoReason(e.target.value)}
                  disabled={undoing}
                  rows={3}
                  maxLength={500}
                  placeholder="Ej.: Cliente reportó que no realizó el depósito, se cargó por error."
                  className="w-full rounded-md border border-input bg-background px-3 py-2 text-sm text-gray-900 placeholder:text-gray-400 focus:outline-none focus:ring-2 focus:ring-amber-500/50 disabled:opacity-50"
                />
                <div className="flex items-center justify-between">
                  <span className="text-xs text-muted-foreground">
                    Mínimo 5 caracteres · {undoReason.trim().length}/500
                  </span>
                </div>
                <div className="flex justify-end gap-2 pt-2">
                  <button
                    type="button"
                    disabled={undoing}
                    onClick={() => { setConfirmUndoId(null); setUndoReason('') }}
                    className="px-4 py-2 text-sm rounded-md border border-input bg-background hover:bg-secondary disabled:opacity-50"
                  >
                    Cancelar
                  </button>
                  <button
                    type="button"
                    disabled={undoing || undoReason.trim().length < 5}
                    onClick={() => undoPayment(target)}
                    className="px-4 py-2 text-sm rounded-md bg-amber-600 text-white hover:bg-amber-700 disabled:opacity-60 inline-flex items-center gap-2"
                  >
                    {undoing && <Loader2 className="h-3.5 w-3.5 animate-spin" />}
                    Revertir pago
                  </button>
                </div>
              </div>
            </div>
          )
        })(),
        document.body,
      )}
    </div>
  )
}
