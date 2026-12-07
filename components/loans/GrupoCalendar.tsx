'use client'

import { useEffect, useState } from 'react'
import { createPortal } from 'react-dom'
import Link from 'next/link'
import { useRouter } from 'next/navigation'
import { useToast } from '@/components/ui/use-toast'
import { Badge } from '@/components/ui/badge'
import { Button } from '@/components/ui/button'
import { Card, CardContent, CardHeader, CardTitle } from '@/components/ui/card'
import { ScheduleDateEditor } from './ScheduleDateEditor'
import { formatMoney, formatDate } from '@/lib/utils'
import { ChevronDown, ChevronRight, Loader2, Undo2, CheckCircle2, AlertCircle, RefreshCw, Info } from 'lucide-react'
import type { ScheduleStatus } from '@prisma/client'

interface ScheduleItem {
  id: string
  numeroPago: number
  fechaVencimiento: Date | string
  montoEsperado: number
  montoPagado: number
  estado: ScheduleStatus
  pagadoAt?: Date | string | null
}

interface LoanEntry {
  id: string
  clientId: string
  clientNombre: string
  capital: number
  pagoSemanal: number | null
  schedule: ScheduleItem[]
}

interface GroupRow {
  numeroPago: number
  fechaVencimiento: Date | string
  montoGrupal: number
  montoPagadoGrupal: number
  estado: 'PAID' | 'PARTIAL' | 'PENDING' | 'OVERDUE' | 'FINANCIADO'
  pagados: number
  total: number
}

function computeGroupRows(loans: LoanEntry[]): GroupRow[] {
  const byNumero = new Map<number, { schedules: ScheduleItem[]; fecha: Date | string }>()

  for (const loan of loans) {
    for (const s of loan.schedule) {
      if (!byNumero.has(s.numeroPago)) {
        byNumero.set(s.numeroPago, { schedules: [], fecha: s.fechaVencimiento })
      }
      byNumero.get(s.numeroPago)!.schedules.push(s)
    }
  }

  const today = new Date()
  today.setHours(0, 0, 0, 0)

  const rows: GroupRow[] = []
  const entries = Array.from(byNumero.entries()).sort(([a], [b]) => a - b)
  for (const [numeroPago, { schedules, fecha }] of entries) {
    const montoGrupal       = schedules.reduce((s: number, i: ScheduleItem) => s + i.montoEsperado, 0)
    const montoPagadoGrupal = schedules.reduce((s: number, i: ScheduleItem) => s + i.montoPagado, 0)
    // FINANCIADO cuenta como cerrado: cuando la renovación anticipada
    // absorbe las últimas cuotas del crédito anterior, el schedule queda
    // en FINANCIADO. Si no lo incluimos, esos pagos aparecen como
    // "Pendiente" en el calendario grupal aunque ya estén cubiertos.
    const cerrados = schedules.filter((i: ScheduleItem) =>
      i.estado === 'PAID' || i.estado === 'ADVANCE' || i.estado === 'FINANCIADO'
    ).length
    const todosFinanciado = schedules.length > 0 && schedules.every((i: ScheduleItem) => i.estado === 'FINANCIADO')
    const total           = schedules.length

    const _d     = typeof fecha === 'string' ? new Date(fecha) : fecha
    const dueDate = new Date(_d.getUTCFullYear(), _d.getUTCMonth(), _d.getUTCDate())

    let estado: GroupRow['estado']
    if (cerrados === total) {
      // Si todos los miembros tienen la cuota FINANCIADA, mostramos
      // "Financiado". Cualquier otra combinación cerrada → PAID.
      estado = todosFinanciado ? 'FINANCIADO' : 'PAID'
    } else if (cerrados > 0) {
      estado = 'PARTIAL'
    } else if (dueDate < today) {
      estado = 'OVERDUE'
    } else {
      estado = 'PENDING'
    }

    rows.push({ numeroPago, fechaVencimiento: fecha, montoGrupal, montoPagadoGrupal, estado, pagados: cerrados, total })
  }

  return rows
}

const GROUP_STATUS_VARIANT: Record<GroupRow['estado'], 'success' | 'info' | 'warning' | 'error'> = {
  PAID:        'success',
  PARTIAL:     'info',
  PENDING:     'warning',
  OVERDUE:     'error',
  FINANCIADO:  'info',
}
const GROUP_STATUS_LABEL: Record<GroupRow['estado'], string> = {
  PAID:        'Pagado',
  PARTIAL:     'Parcial',
  PENDING:     'Pendiente',
  OVERDUE:     'Vencido',
  FINANCIADO:  'Financiado',
}

interface MemberRenewalData {
  loanId: string
  clientNombre: string
  currentCapital: number
  pagosFinanciadosCount: number
  montoFinanciado: number
}

/** Para el ícono "i" de quién/cuándo se aplicó cada pago. Viene del
 *  server component (solo se construye para DG/DC/SA). */
interface PaymentInfo {
  quien: string
  rol: string
  cuando: string
}

interface Props {
  groupId: string
  loans: LoanEntry[]
  canActGroup: boolean   // DIRECTOR_GENERAL / SUPER_ADMIN
  canRenewGroup?: boolean
  memberRenewalData?: MemberRenewalData[]
  paymentInfoMap?: Record<string, PaymentInfo>
  /** Rastreo de "quién revirtió" para cuotas PENDING tras un undo. */
  revertInfoMap?: Record<string, PaymentInfo>
  /** Si la cobradora del grupo tiene préstamos en limbo > 72h. */
  bloqueoLimbo?: { bloqueado: boolean; prestamosCount: number }
}

export function GrupoCalendar({
  groupId, loans, canActGroup, canRenewGroup, memberRenewalData, paymentInfoMap, revertInfoMap, bloqueoLimbo,
}: Props) {
  const router    = useRouter()
  const { toast } = useToast()

  const [expandedClients, setExpandedClients] = useState<Set<string>>(new Set())
  const [confirmApply, setConfirmApply]       = useState<number | null>(null)
  const [confirmUndo,  setConfirmUndo]        = useState<number | null>(null)
  const [loadingApply, setLoadingApply]       = useState(false)
  const [loadingUndo,  setLoadingUndo]        = useState(false)
  const [undoReason,   setUndoReason]         = useState('')
  const [mounted, setMounted] = useState(false)
  useEffect(() => { setMounted(true) }, [])

  const [renewOpen,    setRenewOpen]    = useState(false)
  const [renewLoading, setRenewLoading] = useState(false)
  const [capitales,    setCapitales]    = useState<Record<string, string>>(() =>
    memberRenewalData
      ? Object.fromEntries(memberRenewalData.map((m) => [m.loanId, m.currentCapital.toString()]))
      : {}
  )

  const groupRows = computeGroupRows(loans)

  function toggleClient(loanId: string) {
    setExpandedClients((prev) => {
      const next = new Set(prev)
      next.has(loanId) ? next.delete(loanId) : next.add(loanId)
      return next
    })
  }

  async function applyGroup(numeroPago: number, metodoPago: 'CASH' | 'TRANSFER') {
    setLoadingApply(true)
    try {
      const res = await fetch(`/api/loan-groups/${groupId}/schedule/apply`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ numeroPago, metodoPago }),
      })
      // Capturamos el body como texto primero por si la respuesta no es
      // JSON válido (p.ej. error 500 con HTML de Next.js). Así el toast
      // nos dice el status y los primeros chars del body — útil para
      // diagnosticar errores nativos del browser (Safari a veces lanza
      // "The string did not match the expected pattern" si la respuesta
      // está malformada).
      const raw = await res.text()
      let data: Record<string, unknown> = {}
      try { data = raw ? JSON.parse(raw) : {} } catch { /* no-json */ }

      if (!res.ok) {
        const msg = (typeof data.error === 'string' && data.error) ||
                    (typeof data.message === 'string' && data.message) ||
                    `HTTP ${res.status}: ${raw.slice(0, 120) || 'sin cuerpo'}`
        throw new Error(msg)
      }
      toast({ title: (data.message as string) ?? `Pago ${numeroPago} aplicado al grupo` })
      setConfirmApply(null)
      router.refresh()
    } catch (e) {
      const msg = e instanceof Error ? e.message : 'Error desconocido'
      // eslint-disable-next-line no-console
      console.error('[applyGroup] falló:', e)
      toast({ title: 'Error al aplicar', description: msg, variant: 'destructive' })
    } finally {
      setLoadingApply(false)
    }
  }

  async function undoGroup(numeroPago: number) {
    const justificacion = undoReason.trim()
    if (justificacion.length < 5) {
      toast({ title: 'Justificación muy corta', description: 'Mínimo 5 caracteres.', variant: 'destructive' })
      return
    }
    setLoadingUndo(true)
    try {
      const res  = await fetch(`/api/loan-groups/${groupId}/schedule/undo`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ numeroPago, justificacion }),
      })
      const data = await res.json()
      if (!res.ok) throw new Error(data.error ?? 'Error')
      toast({ title: data.message ?? `Pago ${numeroPago} revertido en el grupo` })
      setConfirmUndo(null)
      setUndoReason('')
      router.refresh()
    } catch (e) {
      toast({ title: 'Error', description: e instanceof Error ? e.message : 'Error', variant: 'destructive' })
    } finally {
      setLoadingUndo(false)
    }
  }

  async function handleGroupRenew() {
    if (!memberRenewalData) return

    for (const m of memberRenewalData) {
      const cap = parseFloat(capitales[m.loanId] ?? '')
      if (!cap || cap <= 0) {
        toast({ title: 'Error', description: `Capital inválido para ${m.clientNombre}`, variant: 'destructive' })
        return
      }
    }

    setRenewLoading(true)
    try {
      await Promise.all(
        memberRenewalData.map(async (m) => {
          const res = await fetch(`/api/loans/${m.loanId}/renew`, {
            method: 'POST',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({ capital: parseFloat(capitales[m.loanId] ?? '0') }),
          })
          const data = await res.json()
          if (!res.ok) throw new Error(`${m.clientNombre}: ${data.error ?? 'Error'}`)
        })
      )
      toast({
        title: '✅ Solicitud de renovación grupal enviada',
        description: 'Pendiente de aprobación del Director General',
      })
      setRenewOpen(false)
      router.refresh()
    } catch (err) {
      toast({ title: 'Error', description: err instanceof Error ? err.message : 'Error', variant: 'destructive' })
    } finally {
      setRenewLoading(false)
    }
  }

  return (
    <div className="space-y-6">
      {/* ── Nivel 1: Calendario grupal ────────────────────────────────── */}
      <Card className="glass-hover-card">
        <CardHeader>
          <CardTitle className="text-base flex items-center justify-between">
            <span>Calendario grupal</span>
            <span className="text-sm font-normal text-muted-foreground">
              {groupRows.filter((r) => r.estado === 'PAID').length}/{groupRows.length} semanas pagadas
            </span>
          </CardTitle>
        </CardHeader>
        <CardContent className="p-0">
          <div className="divide-y">
            {groupRows.map((row) => {
              // FINANCIADO también cierra la cuota (no se puede aplicar
              // ni deshacer desde aquí — para revertir una renovación hay
              // que deshacer desde el préstamo original).
              const canApplyRow = canActGroup && row.estado !== 'PAID' && row.estado !== 'FINANCIADO'
              // Revertir funciona para la cuota grupal cuando está PAID
              // o PARTIAL — un PARTIAL grupal deja todos los integrantes
              // con abonos erróneos que hay que limpiar de una.
              const canUndoRow  = canActGroup && (row.estado === 'PAID' || row.estado === 'PARTIAL')
              const isOverdue   = row.estado === 'OVERDUE'

              return (
                <div
                  key={row.numeroPago}
                  className={`px-4 py-3 text-sm flex items-center gap-2 flex-wrap ${isOverdue ? 'bg-red-500/5' : ''}`}
                >
                  <span className={`w-7 shrink-0 font-medium ${isOverdue ? 'text-red-400' : 'text-muted-foreground'}`}>
                    {row.numeroPago}.
                  </span>

                  <span className={`w-24 shrink-0 flex items-center gap-1 ${isOverdue ? 'text-red-400 font-medium' : ''}`}>
                    {formatDate(row.fechaVencimiento)}
                    {isOverdue && <AlertCircle className="h-3 w-3 text-red-400 shrink-0" />}
                  </span>

                  <span className="font-semibold w-20 shrink-0">
                    {formatMoney(row.montoGrupal)}
                  </span>

                  <Badge variant={GROUP_STATUS_VARIANT[row.estado]} className="text-xs shrink-0">
                    {GROUP_STATUS_LABEL[row.estado]}
                  </Badge>

                  <span className="text-xs text-muted-foreground">
                    {row.pagados}/{row.total}
                    {row.estado === 'PARTIAL' && (
                      <> · <span className="text-emerald-400">{formatMoney(row.montoPagadoGrupal)}</span> de {formatMoney(row.montoGrupal)}</>
                    )}
                  </span>

                  {/* Aplicar todos — Dirección elige método (efectivo/transfer) */}
                  {canApplyRow && (
                    <div className="ml-auto shrink-0">
                      {confirmApply === row.numeroPago ? (
                        <div className="flex items-center gap-1.5 flex-wrap">
                          <span className="text-xs text-emerald-400">¿Método?</span>
                          <Button
                            size="sm"
                            variant="success"
                            className="h-6 px-2 text-xs"
                            disabled={loadingApply}
                            onClick={() => applyGroup(row.numeroPago, 'CASH')}
                            title="Aplicar a todos en efectivo"
                          >
                            {loadingApply ? <Loader2 className="h-3 w-3 animate-spin" /> : '💵 Efectivo'}
                          </Button>
                          <Button
                            size="sm"
                            variant="default"
                            className="h-6 px-2 text-xs"
                            disabled={loadingApply}
                            onClick={() => applyGroup(row.numeroPago, 'TRANSFER')}
                            title="Aplicar a todos como transferencia"
                          >
                            {loadingApply ? <Loader2 className="h-3 w-3 animate-spin" /> : '🏦 Transfer'}
                          </Button>
                          <Button
                            size="sm"
                            variant="outline"
                            className="h-6 px-2 text-xs"
                            disabled={loadingApply}
                            onClick={() => setConfirmApply(null)}
                          >Cancelar</Button>
                        </div>
                      ) : (
                        <button
                          onClick={() => setConfirmApply(row.numeroPago)}
                          className="flex items-center gap-1 text-xs text-muted-foreground hover:text-emerald-400 transition-colors border border-dashed border-border/50 rounded px-2 py-1 hover:border-emerald-400/50"
                        >
                          <CheckCircle2 className="h-3 w-3" />
                          Aplicar todos
                        </button>
                      )}
                    </div>
                  )}

                  {/* Deshacer todos — abre modal con justificación obligatoria */}
                  {canUndoRow && (
                    <div className="ml-auto shrink-0">
                      <button
                        onClick={() => { setUndoReason(''); setConfirmUndo(row.numeroPago) }}
                        className="flex items-center gap-1 text-xs text-muted-foreground hover:text-amber-400 transition-colors border border-dashed border-border/50 rounded px-2 py-1 hover:border-amber-400/50"
                        title="Deshacer pago del grupo (requiere justificación)"
                      >
                        <Undo2 className="h-3 w-3" />
                        Deshacer grupo
                      </button>
                    </div>
                  )}
                </div>
              )
            })}
          </div>
        </CardContent>
      </Card>

      {/* ── Renovación Grupal Anticipada ──────────────────────────────── */}
      {canRenewGroup && memberRenewalData && (
        <Card className="glass-hover-card border-green-200 bg-green-50">
          <CardHeader className="pb-2">
            <CardTitle className="text-base flex items-center justify-between">
              <span className="flex items-center gap-2 text-green-800">
                <RefreshCw className="h-4 w-4" />
                Renovación Anticipada Disponible
              </span>
              <div className="flex items-center gap-2">
                <Button size="sm" variant="ghost" className="h-7 px-2" onClick={() => setRenewOpen(!renewOpen)}>
                  {renewOpen ? <ChevronDown className="h-4 w-4" /> : <ChevronRight className="h-4 w-4" />}
                </Button>
              </div>
            </CardTitle>
          </CardHeader>

          {renewOpen && (
            <CardContent className="space-y-4">
              {/* Info */}
              <div className="bg-white rounded-lg p-3 border border-green-100 text-sm">
                <div className="flex items-start gap-2 text-green-700">
                  <Info className="h-4 w-4 mt-0.5 shrink-0" />
                  <p>
                    Crédito <strong>Solidario</strong> elegible desde pago 6.
                    La empresa financia los <strong>últimos {memberRenewalData[0]?.pagosFinanciadosCount ?? 2} pagos</strong> de
                    cada integrante — el monto se descuenta del capital entregado.
                  </p>
                </div>
              </div>

              {/* Capital por integrante */}
              <div className="space-y-2">
                <p className="text-sm font-medium text-gray-700">Capital del nuevo crédito por integrante</p>
                {memberRenewalData.map((m) => (
                  <div key={m.loanId} className="flex items-center gap-3">
                    <span className="flex-1 text-sm text-green-800 truncate">{m.clientNombre}</span>
                    {m.montoFinanciado > 0 && (
                      <span className="text-xs text-orange-600 shrink-0">
                        -{formatMoney(m.montoFinanciado)} financiado
                      </span>
                    )}
                    <div className="relative w-32 shrink-0">
                      <span className="absolute left-2 top-1/2 -translate-y-1/2 text-green-600 text-xs">$</span>
                      <input
                        type="number"
                        min={100}
                        step={500}
                        className="border border-green-300 rounded pl-5 pr-2 py-1.5 text-sm w-full bg-white"
                        value={capitales[m.loanId] ?? ''}
                        onChange={(e) => setCapitales((prev) => ({ ...prev, [m.loanId]: e.target.value }))}
                      />
                    </div>
                  </div>
                ))}
              </div>

              {bloqueoLimbo?.bloqueado && (
                <div className="rounded-md border border-red-300 bg-red-50 px-3 py-2 text-xs text-red-700 mb-2">
                  <strong>Bloqueado:</strong> tienes {bloqueoLimbo.prestamosCount} préstamo(s) pendiente(s) de activar por más de 72 horas. Activa o cancela esos antes de renovar al grupo.
                </div>
              )}

              <div className="flex gap-2">
                <Button
                  size="sm"
                  className="bg-green-600 hover:bg-green-700 text-white"
                  disabled={renewLoading || bloqueoLimbo?.bloqueado === true}
                  onClick={handleGroupRenew}
                  title={bloqueoLimbo?.bloqueado ? `Bloqueado por ${bloqueoLimbo.prestamosCount} préstamo(s) en limbo > 72h` : undefined}
                >
                  {renewLoading
                    ? <Loader2 className="h-3 w-3 animate-spin" />
                    : <><RefreshCw className="h-4 w-4 mr-1" />Solicitar renovación grupal</>
                  }
                </Button>
                <Button size="sm" variant="outline" onClick={() => setRenewOpen(false)}>Cancelar</Button>
              </div>
            </CardContent>
          )}
        </Card>
      )}

      {/* ── Nivel 2: Calendarios individuales ─────────────────────────── */}
      <div>
        <h2 className="text-base font-semibold mb-3">Calendarios por integrante</h2>
        <div className="space-y-2">
          {loans.map((loan) => {
            const isExpanded = expandedClients.has(loan.id)
            const pagadosCount = loan.schedule.filter((s) => s.estado === 'PAID' || s.estado === 'ADVANCE').length

            return (
              <div key={loan.id} className="border rounded-lg overflow-hidden">
                {/* Row del integrante: click en el chevron o area vacia
                    expande/colapsa el calendario; click en el nombre
                    navega a /prestamos/<id> (resumen financiero, docs,
                    calendario individual, etc.). Se usa un div en lugar
                    de button para poder anidar el Link sin romper HTML;
                    el toggle se dispara con onClick + soporte de
                    teclado. */}
                <div
                  role="button"
                  tabIndex={0}
                  onClick={() => toggleClient(loan.id)}
                  onKeyDown={(e) => {
                    if (e.key === 'Enter' || e.key === ' ') {
                      e.preventDefault()
                      toggleClient(loan.id)
                    }
                  }}
                  className="w-full flex items-center gap-2 px-4 py-3 text-left hover:bg-muted/40 transition-colors cursor-pointer"
                >
                  {isExpanded
                    ? <ChevronDown  className="h-4 w-4 shrink-0 text-muted-foreground" />
                    : <ChevronRight className="h-4 w-4 shrink-0 text-muted-foreground" />
                  }
                  <div className="flex-1 min-w-0">
                    <Link
                      href={`/prestamos/${loan.id}`}
                      onClick={(e) => e.stopPropagation()}
                      className="font-medium truncate block hover:underline hover:text-primary-600 transition-colors"
                    >
                      {loan.clientNombre}
                    </Link>
                    <div className="text-xs text-muted-foreground mt-0.5 flex items-center gap-2 flex-wrap">
                      <span>Monto: <span className="font-medium">{formatMoney(loan.capital)}</span></span>
                      {loan.pagoSemanal !== null && (
                        <>
                          <span>·</span>
                          <span>Pago: <span className="font-medium">{formatMoney(loan.pagoSemanal)}</span></span>
                        </>
                      )}
                    </div>
                  </div>
                  <span className="text-xs text-muted-foreground shrink-0">
                    {pagadosCount}/{loan.schedule.length} pagados
                  </span>
                </div>

                {isExpanded && (
                  <div className="border-t px-4 py-3">
                    <ScheduleDateEditor
                      loanId={loan.id}
                      schedule={loan.schedule.map((s) => ({
                        id:               s.id,
                        numeroPago:       s.numeroPago,
                        fechaVencimiento: s.fechaVencimiento,
                        montoEsperado:    s.montoEsperado,
                        estado:           s.estado,
                        pagadoAt:         s.pagadoAt ?? null,
                        paymentInfo:      paymentInfoMap?.[s.id],
                        revertInfo:       revertInfoMap?.[s.id],
                      }))}
                      canCapture={false}
                      canEditDates={canActGroup}
                      canUndo={canActGroup}
                    />
                  </div>
                )}
              </div>
            )
          })}
        </div>
      </div>

      {/* Modal de justificación para "Deshacer grupo" */}
      {confirmUndo !== null && mounted && createPortal(
        <div
          className="fixed inset-0 z-[100] flex items-center justify-center bg-black/50 p-4"
          onClick={(e) => {
            if (e.target === e.currentTarget && !loadingUndo) {
              setConfirmUndo(null); setUndoReason('')
            }
          }}
        >
          <div className="bg-white rounded-lg shadow-xl max-w-md w-full p-6 space-y-4 max-h-[90vh] overflow-y-auto">
            <h2 className="text-lg font-semibold text-gray-900">
              Deshacer pago #{confirmUndo} del grupo
            </h2>
            <p className="text-sm text-gray-600">
              Esta acción regresa la cuota a <strong>Pendiente para todos los integrantes</strong> y
              borra los tickets. Escribe por qué estás revirtiendo este pago — se guarda en el
              histórico de pagos revertidos para auditoría.
            </p>
            <textarea
              autoFocus
              value={undoReason}
              onChange={(e) => setUndoReason(e.target.value)}
              disabled={loadingUndo}
              rows={3}
              maxLength={500}
              placeholder="Ej.: Grupo reportó que el depósito no se concretó, cargo erróneo."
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
                disabled={loadingUndo}
                onClick={() => { setConfirmUndo(null); setUndoReason('') }}
                className="px-4 py-2 text-sm rounded-md border border-input bg-background hover:bg-secondary disabled:opacity-50"
              >
                Cancelar
              </button>
              <button
                type="button"
                disabled={loadingUndo || undoReason.trim().length < 5}
                onClick={() => undoGroup(confirmUndo)}
                className="px-4 py-2 text-sm rounded-md bg-amber-600 text-white hover:bg-amber-700 disabled:opacity-60 inline-flex items-center gap-2"
              >
                {loadingUndo && <Loader2 className="h-3.5 w-3.5 animate-spin" />}
                Revertir pago del grupo
              </button>
            </div>
          </div>
        </div>,
        document.body,
      )}
    </div>
  )
}
