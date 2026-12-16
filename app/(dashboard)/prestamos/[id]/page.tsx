import { getSession } from '@/lib/session'
import { prisma } from '@/lib/prisma'
import { notFound } from 'next/navigation'
import { ApprovalBadge } from '@/components/loans/ApprovalBadge'
import { LoanApprovalActions } from '@/components/loans/LoanApprovalActions'
import { MesaControlActions } from '@/components/loans/MesaControlActions'
import { ResubmitLoanButton } from '@/components/loans/ResubmitLoanButton'
import { CancelReturnedLoanButton } from '@/components/loans/CancelReturnedLoanButton'
import { DisbursementVideo } from '@/components/loans/DisbursementVideo'
import { TransferenciaFotoUpload } from '@/components/loans/TransferenciaFotoUpload'
import { LoanActivateButton } from '@/components/loans/LoanActivateButton'
import { LoanClientRejectButton } from '@/components/loans/LoanClientRejectButton'
import { LoanRenewButton } from '@/components/loans/LoanRenewButton'
import { DocumentChecklist } from '@/components/loans/DocumentChecklist'
import { LoanDocumentUpload } from '@/components/loans/LoanDocumentUpload'
import { ScheduleDateEditor } from '@/components/loans/ScheduleDateEditor'
import { EstadoFlujoActivacion } from '@/components/loans/EstadoFlujoActivacion'
import { ComenzarActivacionButton } from '@/components/loans/ComenzarActivacionButton'
import { EditarAvalDialog } from '@/components/loans/EditarAvalDialog'
import { Card, CardContent, CardHeader, CardTitle } from '@/components/ui/card'
import { Button } from '@/components/ui/button'
import { formatMoney, formatDate } from '@/lib/utils'
import { ArrowLeft, ShieldAlert, AlertTriangle, Info } from 'lucide-react'
import Link from 'next/link'
import type { LoanStatus, LoanType, ScheduleStatus, Prisma } from '@prisma/client'
import { findAvalMatches, getAvalRiskLevel } from '@/lib/aval-check'
import { calcTarifaApertura } from '@/lib/financial-formulas'
import { canViewInterestData } from '@/lib/access'

// Umbral de pagos para renovación anticipada por producto
const UMBRAL_RENOVACION: Record<string, number> = {
  SOLIDARIO:  6,
  INDIVIDUAL: 9,
  AGIL:       20,
}

// Pagos que financia la empresa al renovar
const PAGOS_FINANCIADOS: Record<string, number> = {
  SOLIDARIO:  2,
  INDIVIDUAL: 3,
  AGIL:       4,
}

export default async function PrestamoDetallePage({ params }: { params: { id: string } }) {
  const session = await getSession()
  if (!session?.user) return null

  const { companyId, rol, branchId, id: userId } = session.user

  // Scope loan access by role — prevents cross-coordinator data leakage
  const loanWhere: Prisma.LoanWhereInput = { id: params.id, companyId: companyId! }
  if (rol === 'COORDINADOR' || rol === 'COBRADOR') {
    loanWhere.cobradorId = userId
  } else if (rol === 'GERENTE') {
    const branchIds = session.user.zonaBranchIds?.length
      ? session.user.zonaBranchIds
      : branchId ? [branchId] : null
    if (branchIds?.length) loanWhere.branchId = { in: branchIds }
  } else if (rol === 'GERENTE_ZONAL') {
    const zoneIds = session.user.zonaBranchIds
    if (zoneIds?.length) loanWhere.branchId = { in: zoneIds }
  }

  // ── WAVE 1 — queries independientes en paralelo ────────────────────
  // userPermisos + loan + contrato dependen todas solo de userId/params.
  // Antes se corrían en 3 awaits secuenciales (~150-300ms). En paralelo
  // colapsa al tiempo del más lento (el loan con sus includes).
  const [userPermisos, loan, contratoRow] = await Promise.all([
    prisma.user.findUnique({
      where: { id: userId },
      select: { permisoAplicarPagos: true },
    }),
    prisma.loan.findFirst({
      where: loanWhere,
      include: {
        client: { select: { id: true, nombreCompleto: true, telefono: true, score: true } },
        cobrador: { select: { nombre: true } },
        aprobadoPor: { select: { nombre: true } },
        loanOriginal: { select: { id: true, loanGroupId: true } },
        schedule: { orderBy: { numeroPago: 'asc' } },
        moraCobros: {
          orderBy: { createdAt: 'desc' },
          include: {
            schedule: { select: { numeroPago: true, fechaVencimiento: true } },
            cobrador: { select: { nombre: true } },
          },
        },
      },
    }),
    // Contract puede estar por loanId directo o por ContractGroupMember
    // (caso integrantes de solidario). El `OR` cubre ambos sin necesidad
    // de conocer el loan.id — el `loan.id` del param es el mismo.
    prisma.contract.findFirst({
      where: {
        companyId: companyId!,
        OR: [
          { loanId: params.id },
          { groupMembers: { some: { loanId: params.id } } },
        ],
      },
      select: {
        id: true,
        numeroContrato: true,
        pdfGeneradoUrl: true,
        loanDocumentFirmadoId: true,
      },
    }),
  ])

  // Para DG y SUPER_ADMIN: construir mapa de quién y cuándo cobró/aplicó cada pago
  type PaymentInfo = { quien: string; rol: string; cuando: string }
  let paymentInfoMap: Record<string, PaymentInfo> = {}
  // Mapa paralelo para "quién revirtió" — solo poblado para cuotas que
  // están PENDING tras un undo (individual o grupal). Se consulta del
  // AuditLog; no hay columna dedicada en PaymentSchedule.
  let revertInfoMap:  Record<string, PaymentInfo> = {}

  type ChecklistItem = { id: string; label: string; checked: boolean }

  if (!loan) notFound()

  let contratoFirmadoUrl: string | null = null
  if (contratoRow?.loanDocumentFirmadoId) {
    const doc = await prisma.loanDocument.findUnique({
      where: { id: contratoRow.loanDocumentFirmadoId },
      select: { archivoUrl: true },
    })
    contratoFirmadoUrl = doc?.archivoUrl ?? null
  }

  // ── Info del grupo solidario para el componente de video ─────────
  // Solo se calcula si el prestamo es SOLIDARIO. Sirve para:
  //   - Coord: el video se graba con TODAS las integrantes y se
  //     valida contra el nombre del grupo + total prestado.
  //   - No-coord: no graban su propio video. La UI muestra un mensaje
  //     apuntando al perfil de la coordinadora + (si ya se grabo) el
  //     mismo video de la coord como evidencia.
  type GrupoInfo = {
    nombre: string
    esCoord: boolean
    coordLoanId: string | null
    coordCliente: string | null
    coordVideoUrl: string | null
    coordVideoAt: string | null
  }
  let grupoInfo: GrupoInfo | null = null
  if (loan.tipo === 'SOLIDARIO' && loan.loanGroupId) {
    const grupo = await prisma.loanGroup.findUnique({
      where: { id: loan.loanGroupId },
      select: { nombre: true },
    })
    if (grupo) {
      if (loan.esCoordinadora) {
        grupoInfo = {
          nombre:         grupo.nombre,
          esCoord:        true,
          coordLoanId:    null,
          coordCliente:   null,
          coordVideoUrl:  null,
          coordVideoAt:   null,
        }
      } else {
        const esRenovacion = loan.loanOriginalId !== null
        const cicloFilter: Prisma.LoanWhereInput = esRenovacion
          ? { loanOriginalId: { not: null } }
          : { loanOriginalId: null }
        const coord = await prisma.loan.findFirst({
          where: {
            loanGroupId: loan.loanGroupId,
            esCoordinadora: true,
            companyId: companyId!,
            ...cicloFilter,
          },
          select: {
            id: true,
            client: { select: { nombreCompleto: true } },
            desembolsoVideoUrl: true,
            desembolsoVideoSubidoAt: true,
          },
        })
        grupoInfo = {
          nombre:        grupo.nombre,
          esCoord:       false,
          coordLoanId:   coord?.id ?? null,
          coordCliente:  coord?.client.nombreCompleto ?? null,
          coordVideoUrl: coord?.desembolsoVideoUrl ?? null,
          coordVideoAt:  coord?.desembolsoVideoSubidoAt?.toISOString() ?? null,
        }
      }
    }
  }

  const contratoExistente = contratoRow
    ? {
        id: contratoRow.id,
        numeroContrato: contratoRow.numeroContrato,
        pdfGeneradoUrl: contratoRow.pdfGeneradoUrl,
        loanDocumentFirmadoId: contratoRow.loanDocumentFirmadoId,
        loanDocumentFirmadoUrl: contratoFirmadoUrl,
      }
    : null

  // ── Estado del flujo de activación (Fase 5) ───────────────────────────────
  // Chip 1 — contrato firmado: existe Contract con loanDocumentFirmadoId.
  const contratoFirmadoSubido = !!contratoRow?.loanDocumentFirmadoId

  // Chip 2 — pago de comisión/seguro: existe Payment de tarifa de apertura ya
  // cobrado, NO cancelado (canceledAt null) y NO pendiente de verificación.
  // Lo distinguimos de las cuotas regulares por `scheduleId === null` (no
  // liga a una cuota) y por las notas que el endpoint genera ("Seguro de
  // apertura" / "Comisión de apertura"). Si el préstamo ya pasó a ACTIVE,
  // asumimos que el flujo completó la cobranza con éxito.
  const seguroPagado = loan.estado === 'ACTIVE'
    || (await prisma.payment.count({
      where: {
        loanId: loan.id,
        scheduleId: null,
        canceledAt: null,
        AND: [
          {
            OR: [
              { notas: { contains: 'apertura', mode: 'insensitive' } },
              { notas: { contains: 'seguro',   mode: 'insensitive' } },
              { notas: { contains: 'comisi',   mode: 'insensitive' } },
            ],
          },
          {
            // statusTransferencia es NULL para CASH/CARD/FINANCIADO. Un filtro
            // `NOT: { statusTransferencia: 'PENDIENTE' }` los descartaba porque
            // en SQL `NULL != 'PENDIENTE'` evalúa a NULL, no TRUE.
            OR: [
              { statusTransferencia: null },
              { statusTransferencia: { not: 'PENDIENTE' } },
            ],
          },
        ],
      },
    })) > 0

  // Chip 3 — evidencia del desembolso: video (flujo nuevo con IA) o
  // foto (flujo legacy) o transferencia (Activación Virtual). Cualquiera
  // cierra el candado 3 en la UI para no romper la visual de préstamos
  // historicos activados con foto.
  const desembolsoSubido = !!loan.desembolsoVideoUrl
    || !!loan.desembolsoFotoUrl
    || !!loan.transferenciaFotoUrl

  // Check if the client applying for this loan is a guarantor (aval) for someone else
  const avalMatches = loan.estado === 'PENDING_APPROVAL'
    ? await findAvalMatches(loan.client.nombreCompleto, loan.client.telefono, companyId!)
    : []
  const avalRiskLevel = getAvalRiskLevel(avalMatches)

  const ESTADO_LABELS: Record<string, string> = {
    ACTIVE: 'Activo',
    PENDING_APPROVAL: 'Pendiente',
    DEFAULTED: 'Incumplido',
    RESTRUCTURED: 'Reestructurado',
  }

  // Construir paymentInfoMap solo para DG/DC/SA — son los únicos que ven
  // el ícono "i" con quién registró cada pago. Coordinadores y gerentes
  // no necesitan ese trazado de auditoría en pantalla.
  // Mapa de scheduleId → tickets (original + reimpresiones) para mostrar botones "Ver ticket"
  type TicketItem = { numeroTicket: string; esReimpresion: boolean; impresoAt: string }
  const ticketMap: Record<string, TicketItem[]> = {}
  // Mapa de scheduleId → cada Payment individual, para desglosar
  // parciales debajo del pago en el calendario ("Pago 5 · $200 el 12/03,
  // $300 el 15/03, adeudo $400").
  type ParcialItem = {
    id: string
    monto: number
    fechaHora: string
    ticketNumero: string | null
    metodoPago?: 'CASH' | 'CARD' | 'TRANSFER'
    statusTransferencia?: 'PENDIENTE' | 'VERIFICADO' | 'RECHAZADO' | null
  }
  const parcialesMap: Record<string, ParcialItem[]> = {}

  const puedeVerInfoPago = canViewInterestData(rol)

  if (loan.schedule.length > 0) {
    const scheduleIds = loan.schedule.map((s) => s.id)

    if (puedeVerInfoPago) {
      // Primero AuditLog DG_APPLY_PAYMENT / DG_APPLY_PAYMENT_GRUPO — refleja
      // a quien realmente hizo click en "Aplicar" (DG/DC/Cristina). Si no
      // hay audit, caemos al Payment (cobrador que capturó normalmente).
      const audits = await prisma.auditLog.findMany({
        where: {
          accion: { in: ['DG_APPLY_PAYMENT', 'DG_APPLY_PAYMENT_GRUPO'] },
          registroId: { in: scheduleIds },
        },
        select: {
          registroId: true,
          createdAt: true,
          user: { select: { nombre: true, rol: true } },
        },
        orderBy: { createdAt: 'desc' },
      })
      for (const a of audits) {
        if (a.registroId && !paymentInfoMap[a.registroId] && a.user) {
          paymentInfoMap[a.registroId] = {
            quien: a.user.nombre,
            rol: a.user.rol,
            cuando: a.createdAt.toISOString(),
          }
        }
      }

      // Pagos capturados por coordinador/cobrador (Payment record).
      // Excluye los Payment cancelados — si no, en el detalle del
      // préstamo el schedule sigue mostrando un pago muerto (sin ticket,
      // sin sumar al montoPagado) y los desgloses por parcial lo
      // listan como si fuera real.
      const pagosInfo = await prisma.payment.findMany({
        where: { scheduleId: { in: scheduleIds }, canceledAt: null },
        select: {
          scheduleId: true,
          fechaHora: true,
          cobrador: { select: { nombre: true, rol: true } },
        },
        orderBy: { fechaHora: 'desc' },
      })
      for (const p of pagosInfo) {
        if (p.scheduleId && !paymentInfoMap[p.scheduleId]) {
          paymentInfoMap[p.scheduleId] = {
            quien: p.cobrador.nombre,
            rol: p.cobrador.rol,
            cuando: p.fechaHora.toISOString(),
          }
        }
      }

      // "Quién revirtió" — leer del AuditLog. Dos acciones posibles:
      //   SUPER_ADMIN_UNDO_PAYMENT        → registroId = scheduleId
      //   SUPER_ADMIN_UNDO_PAYMENT_GRUPO  → registroId = loanGroupId,
      //                                     valoresNuevos.numeroPago indica cuál cuota
      // Solo poblamos para schedules que están PENDING ahora (si volvió a
      // pagarse, el undo ya quedó obsoleto y no tiene sentido mostrarlo).
      const schedulesPendientes = loan.schedule.filter((s) => s.estado === 'PENDING')
      if (schedulesPendientes.length > 0) {
        const scheduleIdsPend = schedulesPendientes.map((s) => s.id)
        const undoAudits = await prisma.auditLog.findMany({
          where: {
            OR: [
              { accion: 'SUPER_ADMIN_UNDO_PAYMENT', registroId: { in: scheduleIdsPend } },
              ...(loan.loanGroupId
                ? [{ accion: 'SUPER_ADMIN_UNDO_PAYMENT_GRUPO', registroId: loan.loanGroupId }]
                : []),
            ],
          },
          select: {
            accion: true,
            registroId: true,
            createdAt: true,
            valoresNuevos: true,
            user: { select: { nombre: true, rol: true } },
          },
          orderBy: { createdAt: 'desc' },
        })
        for (const a of undoAudits) {
          if (!a.user) continue
          if (a.accion === 'SUPER_ADMIN_UNDO_PAYMENT' && a.registroId) {
            if (!revertInfoMap[a.registroId]) {
              revertInfoMap[a.registroId] = {
                quien:  a.user.nombre,
                rol:    a.user.rol,
                cuando: a.createdAt.toISOString(),
              }
            }
          } else if (a.accion === 'SUPER_ADMIN_UNDO_PAYMENT_GRUPO') {
            const numPago = (a.valoresNuevos as { numeroPago?: unknown } | null)?.numeroPago
            if (typeof numPago === 'number') {
              for (const s of schedulesPendientes) {
                if (s.numeroPago === numPago && !revertInfoMap[s.id]) {
                  revertInfoMap[s.id] = {
                    quien:  a.user.nombre,
                    rol:    a.user.rol,
                    cuando: a.createdAt.toISOString(),
                  }
                }
              }
            }
          }
        }
      }
    }

    // Tickets + parciales — independiente del rol, todos los ven en sus filas.
    // Filtrar los cancelados: si un coord duplicó una transferencia y DG
    // la canceló (canceledAt != null), no debe aparecer en el desglose
    // de la cuota ni contar para el badge de parciales.
    const pagos = await prisma.payment.findMany({
      where: { scheduleId: { in: scheduleIds }, canceledAt: null },
      select: {
        id: true, scheduleId: true, monto: true, fechaHora: true,
        // Necesarios para que el calendario muestre un badge "Pendiente
        // verif." sobre transferencias no verificadas y bloquee la
        // recaptura cuando la cuota ya está cubierta por una transfer
        // esperando verificación.
        metodoPago: true,
        statusTransferencia: true,
        tickets: {
          where: { anulado: false, esReimpresion: false },
          select: { numeroTicket: true },
          take: 1,
        },
      },
      orderBy: { fechaHora: 'asc' },
    })
    const paymentIds = pagos.map((p) => p.id)
    if (paymentIds.length > 0) {
      // Ticket map (los que se muestran en el schedule row: todos, incluso reimpresiones)
      const tickets = await prisma.ticket.findMany({
        where: { paymentId: { in: paymentIds }, anulado: false },
        select: { paymentId: true, numeroTicket: true, esReimpresion: true, impresoAt: true },
        orderBy: { impresoAt: 'asc' },
      })
      const paymentToTickets: Record<string, TicketItem[]> = {}
      for (const t of tickets) {
        if (!paymentToTickets[t.paymentId]) paymentToTickets[t.paymentId] = []
        paymentToTickets[t.paymentId].push({
          numeroTicket: t.numeroTicket,
          esReimpresion: t.esReimpresion,
          impresoAt: t.impresoAt.toISOString(),
        })
      }
      // Parciales map: cada Payment del schedule con su monto/fecha/ticket.
      // Si un schedule tiene un solo Payment (caso más común), igual va —
      // la UI decide si desglosa según cuántos parciales tenga.
      for (const p of pagos) {
        if (!p.scheduleId) continue
        if (paymentToTickets[p.id]) {
          ticketMap[p.scheduleId] = paymentToTickets[p.id]
        }
        if (!parcialesMap[p.scheduleId]) parcialesMap[p.scheduleId] = []
        parcialesMap[p.scheduleId].push({
          id: p.id,
          monto: Number(p.monto),
          fechaHora: p.fechaHora.toISOString(),
          ticketNumero: p.tickets[0]?.numeroTicket ?? null,
          metodoPago: p.metodoPago,
          statusTransferencia: (p.statusTransferencia ?? null) as
            | 'PENDIENTE' | 'VERIFICADO' | 'RECHAZADO' | null,
        })
      }
    }
  }

  // Para SOLIDARIO pendiente de aprobación: cargar todos los integrantes del grupo
  let grupoMiembros: Array<{ loanId: string; clientNombre: string; capital: number; esCoordinadora: boolean }> | undefined
  if (
    loan.tipo === 'SOLIDARIO' &&
    loan.estado === 'PENDING_APPROVAL' &&
    (rol === 'DIRECTOR_GENERAL' || rol === 'SUPER_ADMIN') &&
    loan.loanGroupId &&
    !loan.loanOriginalId  // NO renovación — las renovaciones se manejan abajo
  ) {
    // Crédito nuevo solidario: cargar los integrantes del grupo. Filtramos
    // a los créditos nuevos pendientes (loanOriginalId null) para no incluir
    // renovaciones de este grupo, que comparten el mismo loanGroupId.
    const siblings = await prisma.loan.findMany({
      where: {
        loanGroupId: loan.loanGroupId,
        loanOriginalId: null,
        estado: 'PENDING_APPROVAL',
        companyId: companyId!,
      },
      include: { client: { select: { nombreCompleto: true } } },
      orderBy: { createdAt: 'asc' },
    })
    grupoMiembros = siblings.map((s) => ({
      loanId: s.id,
      clientNombre: s.client.nombreCompleto,
      capital: Number(s.capital),
      esCoordinadora: s.esCoordinadora,
    }))
  } else if (
    loan.tipo === 'SOLIDARIO' &&
    loan.estado === 'PENDING_APPROVAL' &&
    (rol === 'DIRECTOR_GENERAL' || rol === 'SUPER_ADMIN') &&
    loan.loanOriginalId
  ) {
    // Renovación solidaria: las renovaciones del grupo comparten loanGroupId
    // (heredado del crédito original). Cargar SOLO las renovaciones pendientes
    // del grupo — no los créditos viejos que siguen ACTIVE ni renovaciones de
    // ciclos anteriores.
    const renovGroupId = loan.loanGroupId ?? loan.loanOriginal?.loanGroupId ?? null
    if (renovGroupId) {
      const renewalLoans = await prisma.loan.findMany({
        where: {
          loanGroupId: renovGroupId,
          loanOriginalId: { not: null },
          estado: 'PENDING_APPROVAL',
          companyId: companyId!,
        },
        include: { client: { select: { nombreCompleto: true } } },
        orderBy: { createdAt: 'asc' },
      })
      grupoMiembros = renewalLoans.map((r) => ({
        loanId: r.id,
        clientNombre: r.client.nombreCompleto,
        capital: Number(r.capital),
        esCoordinadora: r.esCoordinadora,
      }))
    }
  }

  const pagados = loan.schedule.filter((s) => s.estado === 'PAID').length

  // Determinar si aplica renovación anticipada
  const umbral = UMBRAL_RENOVACION[loan.tipo]
  const pagosFinanciados = PAGOS_FINANCIADOS[loan.tipo]
  const puedeRenovar =
    loan.estado === 'ACTIVE' &&
    umbral !== undefined &&
    pagados >= umbral &&
    (rol === 'COORDINADOR' || rol === 'COBRADOR' || rol === 'GERENTE_ZONAL' || rol === 'GERENTE')

  // Tarifa de apertura (seguro o comisión según tipo)
  const tarifaApertura = calcTarifaApertura(
    loan.tipo as 'SOLIDARIO' | 'INDIVIDUAL' | 'AGIL' | 'FIDUCIARIO',
    Number(loan.capital),
    Number(loan.comision)
  )

  // Defaults de día/hora de cobro para que el modal de aprobación los
  // pre-llene cuando el préstamo aún no tenga los suyos (creados antes del
  // backfill). Se sacan de la BranchContractConfig de la sucursal del loan.
  const branchConfigDefaults =
    loan.estado === 'PENDING_APPROVAL'
      ? await prisma.branchContractConfig.findUnique({
          where: { branchId: loan.branchId },
          select: { diaCobro: true, horaLimiteCobro: true },
        })
      : null

  // ── Info grupal SOLIDARIO (para EstadoFlujoActivacion) ────────────────────
  // Si este loan es SOLIDARIO + tiene grupo, calculamos:
  //   - Si es coordinadora: monto total agregado del seguro/comisión grupal
  //     y cuántos integrantes va a activar al disparar el flujo.
  //   - Si es integrante: nombre de la coordinadora del grupo para mostrar
  //     "Se activa con ella" y bloquear los botones de los candados.
  let solidarioGroupInfo:
    | {
        esCoordinadora: boolean
        feeTotalGrupo?: number
        integrantesCount?: number
        coordinadora?: { loanId: string; clientNombre: string } | null
      }
    | undefined
  if (
    loan.tipo === 'SOLIDARIO' &&
    loan.loanGroupId &&
    (loan.estado === 'APPROVED' || loan.estado === 'IN_ACTIVATION')
  ) {
    const esRenovacionLoan = loan.loanOriginalId !== null
    const cicloFilter = esRenovacionLoan
      ? { loanOriginalId: { not: null } }
      : { loanOriginalId: null }

    const integrantes = await prisma.loan.findMany({
      where: {
        loanGroupId: loan.loanGroupId,
        estado: { in: ['APPROVED', 'IN_ACTIVATION'] },
        ...cicloFilter,
        companyId: companyId!,
      },
      include: { client: { select: { nombreCompleto: true } } },
    })

    if (loan.esCoordinadora) {
      const feeTotalGrupo = integrantes.reduce((sum, m) => {
        const t = calcTarifaApertura(
          m.tipo as 'SOLIDARIO' | 'INDIVIDUAL' | 'AGIL' | 'FIDUCIARIO',
          Number(m.capital),
          Number(m.comision)
        )
        return sum + t.monto
      }, 0)
      solidarioGroupInfo = {
        esCoordinadora: true,
        feeTotalGrupo,
        integrantesCount: integrantes.length,
      }
    } else {
      const coord = integrantes.find((m) => m.esCoordinadora) ?? null
      solidarioGroupInfo = {
        esCoordinadora: false,
        coordinadora: coord
          ? { loanId: coord.id, clientNombre: coord.client.nombreCompleto }
          : null,
      }
    }
  }

  // Director General y SUPER_ADMIN: pueden editar fechas en cualquier estado,
  // incluyendo filas PAID, y pueden deshacer pagos.
  const esOpAdmin = rol === 'DIRECTOR_GENERAL' || rol === 'SUPER_ADMIN'

  // Visibilidad del desglose de interés: DG, DC, SA. El resto ve solo
  // capital, monto entregado y pago periódico (sin "Total a pagar"
  // ni "Interés" ni "Tasa").
  const verInteres = canViewInterestData(rol)

  // Leer permiso directo de BD (no del JWT) para evitar problemas de caché
  const tienePermisoAplicar = userPermisos?.permisoAplicarPagos === true

  const puedeEditarFechas = esOpAdmin
  const puedeDeshacerPago = esOpAdmin || tienePermisoAplicar

  // Coordinador/Cobrador/Gerente (y usuarios con permiso) pueden capturar pagos.
  // Evidencia = video (flow nuevo con IA), foto (legacy) o foto de
  // transferencia (Activación Virtual — clientes 100% online, marcados
  // por DG). Sin este último los créditos virtuales quedaban con el
  // calendario bloqueado (opacity-40 pointer-events-none) sin poder
  // aplicar pagos ni editar fechas.
  //
  // SOLIDARIO: solo la coordinadora del grupo sube la evidencia (el
  // video grupal que vale para todos los integrantes). Para que los
  // demás integrantes puedan recibir pagos, miramos la evidencia del
  // loan de la coordinadora del mismo grupo y ciclo. Sin esto, los
  // integrantes se quedaban con "requiereFotoDesembolso = true" y
  // no se podía aplicar ningún pago en su calendario.
  let evidenciaCoordinadoraGrupal = false
  if (loan.tipo === 'SOLIDARIO' && !loan.esCoordinadora && loan.loanGroupId) {
    const esRenovacion = loan.loanOriginalId !== null
    const cicloFilter = esRenovacion
      ? { loanOriginalId: { not: null } }
      : { loanOriginalId: null }
    const coordLoan = await prisma.loan.findFirst({
      where: {
        loanGroupId:    loan.loanGroupId,
        esCoordinadora: true,
        companyId:      companyId!,
        ...cicloFilter,
      },
      select: {
        desembolsoVideoUrl:   true,
        desembolsoFotoUrl:    true,
        transferenciaFotoUrl: true,
      },
    })
    evidenciaCoordinadoraGrupal = !!coordLoan && (
      !!coordLoan.desembolsoVideoUrl ||
      !!coordLoan.desembolsoFotoUrl  ||
      !!coordLoan.transferenciaFotoUrl
    )
  }
  const tieneEvidenciaDesembolso =
    !!loan.desembolsoVideoUrl ||
    !!loan.desembolsoFotoUrl  ||
    !!loan.transferenciaFotoUrl ||
    evidenciaCoordinadoraGrupal
  // Solo bloquear pagos si el crédito no tiene pagos aún (nuevo) y no tiene evidencia
  const requiereFotoDesembolso = !tieneEvidenciaDesembolso && pagados === 0
  const rolPuedeCapturar =
    rol === 'COBRADOR' ||
    rol === 'COORDINADOR' ||
    rol === 'GERENTE' ||
    rol === 'GERENTE_ZONAL' ||
    tienePermisoAplicar
  const puedeCapturar = loan.estado === 'ACTIVE' && rolPuedeCapturar && !requiereFotoDesembolso
  const puedeSubirEvidencia = loan.estado === 'ACTIVE' && !tieneEvidenciaDesembolso && (rol === 'COORDINADOR' || rol === 'GERENTE' || rol === 'GERENTE_ZONAL')

  return (
    <div className="p-6 max-w-3xl mx-auto space-y-6">
      <div className="flex items-center gap-3">
        <Button asChild variant="ghost" size="icon">
          <Link href="/prestamos"><ArrowLeft className="h-4 w-4" /></Link>
        </Button>
        <div className="flex-1 space-y-2">
          <div className="flex items-center gap-3 flex-wrap">
            <h1 className="text-2xl font-bold">Préstamo {loan.tipo}</h1>
            <ApprovalBadge status={loan.estado as LoanStatus} />
            {loan.activacionVirtual && (
              <span
                className="inline-flex items-center gap-1 rounded-full bg-violet-100 border border-violet-300 text-violet-800 px-2 py-0.5 text-xs font-medium"
                title="Este préstamo se aprobó con Activación Virtual — se activa con foto del comprobante de transferencia (sin video de desembolso)."
              >
                📱 Activación Virtual
              </span>
            )}
          </div>

          {/* Alerta de aval — si el cliente es garantía de otro préstamo con riesgo */}
          {loan.estado === 'PENDING_APPROVAL' && avalMatches.length > 0 && (
            <div className={`rounded-xl p-4 border-2 ${
              avalRiskLevel === 'red'
                ? 'bg-red-500/10 border-red-500/50'
                : avalRiskLevel === 'yellow'
                ? 'bg-yellow-500/10 border-yellow-500/50'
                : 'bg-blue-500/10 border-blue-500/40'
            }`}>
              <div className="flex items-start gap-3">
                {avalRiskLevel === 'red' ? (
                  <ShieldAlert className="h-8 w-8 text-red-400 mt-0.5 flex-shrink-0" />
                ) : avalRiskLevel === 'yellow' ? (
                  <AlertTriangle className="h-8 w-8 text-yellow-400 mt-0.5 flex-shrink-0" />
                ) : (
                  <Info className="h-8 w-8 text-blue-400 mt-0.5 flex-shrink-0" />
                )}
                <div className="flex-1">
                  <p className={`text-base font-bold ${
                    avalRiskLevel === 'red' ? 'text-red-400' : avalRiskLevel === 'yellow' ? 'text-yellow-400' : 'text-blue-400'
                  }`}>
                    {avalRiskLevel === 'red'
                      ? 'ALERTA: Este cliente es aval de un préstamo con riesgo alto'
                      : avalRiskLevel === 'yellow'
                      ? 'Advertencia: Este cliente es aval de un préstamo con atraso'
                      : 'Info: Este cliente aparece como aval en otro préstamo'}
                  </p>
                  <div className="mt-2 space-y-1.5">
                    {avalMatches.map((m) => (
                      <div key={m.loanId} className="text-sm flex items-center gap-2 text-gray-300">
                        <span
                          className="inline-block w-3 h-3 rounded-full flex-shrink-0"
                          style={{ backgroundColor: m.scoreColor }}
                        />
                        <span>
                          Aval de <strong className="text-white">{m.clienteNombre}</strong> — {m.loanTipo} {ESTADO_LABELS[m.loanEstado] ?? m.loanEstado} — Score: {m.clienteScore} ({m.scoreLabel})
                        </span>
                      </div>
                    ))}
                  </div>
                </div>
              </div>
            </div>
          )}

          {/* Mesa de Control: enviar a DG o regresar al coordinador */}
          {loan.estado === 'PENDING_REVIEW' && (rol === 'MESA_CONTROL' || rol === 'SUPER_ADMIN') && (
            <MesaControlActions
              loanId={loan.id}
              tipo={loan.tipo as 'SOLIDARIO' | 'INDIVIDUAL' | 'AGIL' | 'FIDUCIARIO'}
              capital={Number(loan.capital)}
              comisionActual={Number(loan.comision)}
            />
          )}

          {/* Solicitud regresada al coordinador — mostrar observaciones + botón reenviar */}
          {loan.estado === 'RETURNED_TO_COORDINATOR' && (
            <div className="rounded-xl border border-amber-300 bg-amber-50 p-4 space-y-3">
              <p className="text-sm font-semibold text-amber-900">Observaciones de Mesa de Control</p>
              {loan.revisionNotasGenerales ? (
                <p className="text-sm text-amber-900 whitespace-pre-wrap">{loan.revisionNotasGenerales}</p>
              ) : (
                <p className="text-sm italic text-amber-800">Sin nota general — revisa las observaciones por documento del expediente.</p>
              )}
              <div className="flex items-center gap-2 flex-wrap">
                {(rol === 'COORDINADOR' || rol === 'GERENTE_ZONAL' || rol === 'SUPER_ADMIN') && (loan.cobradorId === userId || rol !== 'COORDINADOR') && (
                  <ResubmitLoanButton loanId={loan.id} />
                )}
                {(loan.cobradorId === userId
                  || (rol === 'GERENTE' && session.user.branchId === loan.branchId)
                  || rol === 'GERENTE_ZONAL'
                  || rol === 'SUPER_ADMIN') && (
                  <CancelReturnedLoanButton loanId={loan.id} clienteNombre={loan.client.nombreCompleto} />
                )}
              </div>
            </div>
          )}

          {/* Director General: aprobar / contrapropuesta / rechazar */}
          {loan.estado === 'PENDING_APPROVAL' && (rol === 'DIRECTOR_GENERAL' || rol === 'SUPER_ADMIN') && (
            <LoanApprovalActions
              loanId={loan.id}
              tipo={loan.tipo}
              capital={Number(loan.capital)}
              comisionActual={Number(loan.comision)}
              grupoMiembros={grupoMiembros}
              defaultDiaCobro={loan.diaCobro ?? branchConfigDefaults?.diaCobro ?? ''}
              defaultHoraLimite={loan.horaLimiteCobro ?? branchConfigDefaults?.horaLimiteCobro ?? ''}
              defaultFrecuenciaFiduciario={
                loan.tipo === 'FIDUCIARIO'
                  ? ((loan.frecuenciaFiduciario as 'QUINCENAL' | 'SEMANAL' | null | undefined) ?? 'QUINCENAL')
                  : undefined
              }
            />
          )}

          {/* APPROVED — pre-flujo: presentar al cliente */}
          {loan.estado === 'APPROVED' && (rol === 'COORDINADOR' || rol === 'GERENTE' || rol === 'GERENTE_ZONAL' || rol === 'SUPER_ADMIN' || rol === 'DIRECTOR_GENERAL') && (
            <div className="pt-1 space-y-2">
              <p className="text-sm text-blue-400 font-medium">
                Crédito aprobado por el Director General. Preséntalo al cliente y comienza la activación si acepta.
              </p>
              {loan.requiereDocumentos && (
                <div className="rounded-lg bg-amber-500/10 border border-amber-500/30 px-3 py-2 text-xs text-amber-300 flex items-start gap-2">
                  <span className="text-amber-400 font-bold mt-0.5">⚠</span>
                  <span>El Director General solicitó documentación completa antes de activar. Sube todos los archivos en la sección de documentos de abajo.</span>
                </div>
              )}
              <div className="flex flex-wrap gap-2">
                {solidarioGroupInfo?.esCoordinadora === false && solidarioGroupInfo.coordinadora ? (
                  // SOLIDARIO integrante: no muestra botones — todo arranca desde la coordinadora.
                  <div className="text-xs text-amber-700 bg-amber-50 border border-amber-300 rounded-lg px-3 py-2">
                    Este crédito se activa con todo el grupo desde el perfil de la coordinadora:{' '}
                    <strong>{solidarioGroupInfo.coordinadora.clientNombre}</strong>.
                  </div>
                ) : (
                  <>
                    <ComenzarActivacionButton loanId={loan.id} />
                    <LoanClientRejectButton loanId={loan.id} />
                  </>
                )}
              </div>
            </div>
          )}

          {/* Estado del flujo — visible en APPROVED / IN_ACTIVATION / DECLINED
              y en ACTIVE solo si el préstamo nació post-Fase 6 (tiene Contract).
              Para préstamos ACTIVE pre-Fase 6 (sin Contract) no se renderiza
              porque sus chips serían inconsistentes (nunca pasaron por candados). */}
          {(loan.estado === 'APPROVED'
            || loan.estado === 'IN_ACTIVATION'
            || loan.estado === 'DECLINED'
            || (loan.estado === 'ACTIVE' && !!contratoRow)) && (
            <div className="pt-1 space-y-3">
              <EstadoFlujoActivacion
                loanId={loan.id}
                loanEstado={loan.estado}
                contratoFirmadoSubido={contratoFirmadoSubido}
                seguroPagado={seguroPagado}
                seguroPendienteTransfer={loan.seguroPendiente}
                desembolsoSubido={desembolsoSubido}
                contrato={contratoExistente}
                feeConcepto={tarifaApertura.concepto}
                feeMonto={tarifaApertura.monto}
                capital={Number(loan.capital)}
                descuentoRenovacion={loan.descuentoRenovacion ? Number(loan.descuentoRenovacion) : 0}
                solidarioGroupInfo={solidarioGroupInfo}
                activacionVirtual={loan.activacionVirtual}
                userRole={rol}
                userId={userId}
                loanCobradorId={loan.cobradorId}
                loanGerenteZonalIds={session.user.zonaBranchIds ?? undefined}
                loanBranchId={loan.branchId}
                userBranchId={session.user.branchId}
              />
            </div>
          )}

          {/* Verificador de transferencia pendiente. DG/DC/MC pueden en
              cualquier sucursal; GZ/GERENTE solo si la sucursal no es
              centralizada — el server aplica el bloqueo real. */}
          {loan.estado === 'IN_ACTIVATION' && loan.seguroPendiente && (
            rol === 'DIRECTOR_GENERAL' || rol === 'DIRECTOR_COMERCIAL' ||
            rol === 'MESA_CONTROL' ||
            rol === 'GERENTE' || rol === 'GERENTE_ZONAL' || rol === 'SUPER_ADMIN'
          ) && (
            <div className="pt-1">
              <LoanActivateButton
                loanId={loan.id}
                seguroPendiente
                feeConcepto={tarifaApertura.concepto}
                feeMonto={tarifaApertura.monto}
                capital={Number(loan.capital)}
                descuentoRenovacion={loan.descuentoRenovacion ? Number(loan.descuentoRenovacion) : 0}
              />
            </div>
          )}

          <p className="text-muted-foreground">
            <Link href={`/clientes/${loan.client.id}`} className="hover:underline">
              {loan.client.nombreCompleto}
            </Link>
          </p>
        </div>
      </div>

      {/* Resumen financiero */}
      <Card className="glass-hover-card">
        <CardHeader><CardTitle className="text-base">Resumen financiero</CardTitle></CardHeader>
        <CardContent className="grid grid-cols-2 sm:grid-cols-3 gap-4 text-sm">
          {/* Banner de renovación con desglose del descuento */}
          {loan.loanOriginalId && loan.descuentoRenovacion && (
            <div className="col-span-2 sm:col-span-3 rounded-lg bg-green-50 border border-green-200 p-3 text-sm space-y-1">
              <p className="font-semibold text-green-800">Renovación anticipada</p>
              <div className="text-green-700 space-y-0.5">
                <p>Capital del nuevo crédito: <span className="font-medium money">{formatMoney(Number(loan.capital))}</span></p>
                <p>Descuento — pagos financiados por la empresa:
                  <span className="font-bold text-orange-600 money ml-1">-{formatMoney(Number(loan.descuentoRenovacion))}</span>
                </p>
                <p className="font-bold">Monto entregado al cliente:
                  <span className="money ml-1">{formatMoney(Number(loan.montoReal))}</span>
                </p>
              </div>
              <p className="text-xs text-muted-foreground">
                Crédito anterior:{' '}
                <Link href={`/prestamos/${loan.loanOriginalId}`} className="underline">
                  ver historial
                </Link>
              </p>
            </div>
          )}
          <div><p className="text-muted-foreground">Capital</p><p className="font-bold money">{formatMoney(Number(loan.capital))}</p></div>
          {Number(loan.comision) > 0 && <div><p className="text-muted-foreground">Comisión</p><p className="font-bold text-orange-600 money">-{formatMoney(Number(loan.comision))}</p></div>}
          {loan.descuentoRenovacion && Number(loan.descuentoRenovacion) > 0 && (
            <div><p className="text-muted-foreground">Descuento renovación</p><p className="font-bold text-orange-600 money">-{formatMoney(Number(loan.descuentoRenovacion))}</p></div>
          )}
          <div><p className="text-muted-foreground">Monto entregado</p><p className="font-bold money">{formatMoney(Number(loan.montoReal))}</p></div>
          {verInteres && (
            <div><p className="text-muted-foreground">Interés</p><p className="font-bold money">{formatMoney(Number(loan.interes))}</p></div>
          )}
          {/* Interés por período (ganancia semanal/diaria/quincenal) — solo DG/DC/SA */}
          {verInteres && (
            <div>
              <p className="text-muted-foreground">
                {loan.tipo === 'AGIL' ? 'Interés diario' : loan.tipo === 'FIDUCIARIO' ? 'Interés quincenal' : 'Interés semanal'}
              </p>
              <p className="font-bold money">{formatMoney(Number(loan.interes) / loan.plazo)}</p>
            </div>
          )}
          {/* Pago por período — aparece junto a Interés semanal para que los 3 campos queden en el mismo row del grid */}
          <div>
            <p className="text-muted-foreground">
              {loan.tipo === 'AGIL' ? 'Pago diario' : loan.tipo === 'FIDUCIARIO' ? 'Pago quincenal' : 'Pago semanal'}
            </p>
            <p className="font-bold money">
              {loan.tipo === 'AGIL'
                ? formatMoney(Number(loan.pagoDiario))
                : loan.tipo === 'FIDUCIARIO'
                ? formatMoney(Number(loan.pagoQuincenal))
                : formatMoney(Number(loan.pagoSemanal))}
            </p>
          </div>
          {verInteres && (
            <div><p className="text-muted-foreground">Total a pagar</p><p className="font-bold text-primary-700 money">{formatMoney(Number(loan.totalPago))}</p></div>
          )}
          {/* Saldo vigente: suma de pagos pendientes */}
          {loan.schedule.some((s) => s.estado !== 'PAID') && (
            <div>
              <p className="text-muted-foreground">Saldo vigente</p>
              <p className="font-bold text-blue-700 money">
                {formatMoney(
                  loan.schedule
                    .filter((s) => s.estado !== 'PAID')
                    .reduce((sum, s) => sum + Number(s.montoEsperado), 0)
                )}
              </p>
            </div>
          )}
          {/* Tasa (pago_por_mil / xc_por_mil) — solo DG/DC/SA */}
          {verInteres && Number(loan.tasaInteres) > 0 && (
            <div>
              <p className="text-muted-foreground">Tasa</p>
              <p className="font-semibold">{Number(loan.tasaInteres).toFixed(4)} x/mil</p>
            </div>
          )}
          <div>
            <p className="text-muted-foreground">Plazo</p>
            <p className="font-semibold">{loan.plazo} {loan.tipo === 'AGIL' ? 'días hábiles' : loan.tipo === 'FIDUCIARIO' ? 'quincenas' : 'semanas'}</p>
          </div>
          {/* Día de cobro (hora_pago) */}
          {loan.diaPago && (
            <div>
              <p className="text-muted-foreground">Día de cobro</p>
              <p className="font-semibold capitalize">{loan.diaPago.toLowerCase()}</p>
            </div>
          )}
          <div><p className="text-muted-foreground">Cobrador</p><p className="font-semibold">{loan.cobrador.nombre}</p></div>
          {loan.fechaDesembolso && <div><p className="text-muted-foreground">Desembolso</p><p className="font-semibold">{formatDate(loan.fechaDesembolso)}</p></div>}
          {loan.aprobadoPor && <div><p className="text-muted-foreground">Aprobado por</p><p className="font-semibold">{loan.aprobadoPor.nombre}</p></div>}
          {loan.seguro && Number(loan.seguro) > 0 && (
            <div>
              <p className="text-muted-foreground">Seguro de apertura</p>
              <p className="font-semibold text-indigo-700">
                {formatMoney(Number(loan.seguro))}
                {loan.seguroPendiente && <span className="ml-1 text-xs text-amber-600">(por verificar)</span>}
              </p>
            </div>
          )}
          {(loan.tipo === 'INDIVIDUAL' || loan.tipo === 'FIDUCIARIO') && (
            <div>
              <div className="flex items-center justify-between gap-2">
                <p className="text-muted-foreground">Aval</p>
                <EditarAvalDialog
                  loanId={loan.id}
                  initialNombre={loan.avalNombre}
                  initialTelefono={loan.avalTelefono}
                  initialTelefonoAlt={loan.avalTelefonoAlt}
                  initialDireccion={loan.avalDireccion}
                  initialRelacion={loan.avalRelacion}
                  tieneAval={!!loan.avalNombre || !!loan.avalTelefono || !!loan.avalDireccion}
                />
              </div>
              {loan.avalNombre || loan.avalTelefono || loan.avalDireccion ? (
                <>
                  {loan.avalNombre && (
                    <p className="font-semibold">{loan.avalNombre}{loan.avalRelacion ? ` (${loan.avalRelacion})` : ''}</p>
                  )}
                  {loan.avalTelefono && (
                    <p className="text-xs text-muted-foreground">
                      {loan.avalTelefono}
                      {loan.avalTelefonoAlt ? ` / ${loan.avalTelefonoAlt}` : ''}
                    </p>
                  )}
                  {loan.avalDireccion && (
                    <p className="text-xs text-muted-foreground">{loan.avalDireccion}</p>
                  )}
                </>
              ) : (
                <p className="text-sm text-muted-foreground italic">Sin aval registrado</p>
              )}
            </div>
          )}
        </CardContent>
      </Card>

      {/* Renovación anticipada — los últimos N pagos pendientes son los
          financiables. El componente los muestra con checkboxes para que
          el coordinador elija cuáles financiar (default: todos). */}
      {puedeRenovar && pagosFinanciados && (() => {
        const pendientesOrdenados = loan.schedule
          .filter((s) => s.estado === 'PENDING' || s.estado === 'PARTIAL' || s.estado === 'OVERDUE')
          .sort((a, b) => a.numeroPago - b.numeroPago)
        // Tomar los ÚLTIMOS N (los de mayor numeroPago) — esos son los
        // que la empresa financia.
        const ultimosN = pendientesOrdenados.slice(-pagosFinanciados)
        return (
          <LoanRenewButton
            loanId={loan.id}
            tipo={loan.tipo as LoanType}
            pagosRealizados={pagados}
            umbral={umbral}
            pagosFinanciables={ultimosN.map((s) => ({
              id: s.id,
              numeroPago: s.numeroPago,
              montoEsperado: Number(s.montoEsperado),
            }))}
            clientId={loan.client.id}
            clientNombre={loan.client.nombreCompleto}
            cobradorId={loan.cobradorId}
            branchId={loan.branchId}
          />
        )
      })()}

      {/* Checklist de documentos */}
      <DocumentChecklist
        loanId={loan.id}
        tipo={loan.tipo as LoanType}
        savedChecklist={(loan.documentChecklist as ChecklistItem[] | null) ?? null}
      />

      {/* Archivos PDF del crédito */}
      <LoanDocumentUpload
        loanId={loan.id}
        tipo={loan.tipo as LoanType}
        readOnly={rol === 'DIRECTOR_COMERCIAL' || rol === 'DIRECTOR_GENERAL' || rol === 'MESA_CONTROL'}
        canObserve={rol === 'MESA_CONTROL' && loan.estado === 'PENDING_REVIEW'}
      />

      {/* Moras y multas del crédito */}
      {loan.moraCobros.length > 0 && (
        <Card className="glass-hover-card">
          <CardHeader>
            <CardTitle className="text-base flex items-center gap-2">
              <AlertTriangle className="h-4 w-4 text-amber-500" />
              Moras y multas
              <span className="text-sm font-normal text-muted-foreground">
                ({loan.moraCobros.filter((m) => m.cobrada).length} cobradas · {loan.moraCobros.filter((m) => !m.cobrada).length} pendientes)
              </span>
            </CardTitle>
          </CardHeader>
          <CardContent className="p-0 overflow-x-auto">
            <table className="w-full text-sm">
              <thead>
                <tr className="border-b border-border/60 bg-muted/40 text-xs text-muted-foreground">
                  <th className="text-left px-4 py-2 font-medium">Pago #</th>
                  <th className="text-left px-4 py-2 font-medium">Tipo</th>
                  <th className="text-left px-4 py-2 font-medium">Fecha</th>
                  <th className="text-left px-4 py-2 font-medium">Cobrador</th>
                  <th className="text-right px-4 py-2 font-medium">Monto</th>
                  <th className="text-right px-4 py-2 font-medium">Estado</th>
                </tr>
              </thead>
              <tbody className="divide-y">
                {loan.moraCobros.map((m) => (
                  <tr key={m.id} className="hover:glass-hover-card">
                    <td className="px-4 py-2">{m.schedule.numeroPago}</td>
                    <td className="px-4 py-2">
                      <span className={m.tipo === 'MORA' ? 'text-rose-500 font-medium' : 'text-amber-500 font-medium'}>
                        {m.tipo === 'MORA' ? 'Mora' : 'Multa'}
                      </span>
                    </td>
                    <td className="px-4 py-2 text-muted-foreground">{formatDate(m.createdAt)}</td>
                    <td className="px-4 py-2 text-muted-foreground">{m.cobrador.nombre}</td>
                    <td className="px-4 py-2 text-right font-semibold money">{formatMoney(Number(m.monto))}</td>
                    <td className="px-4 py-2 text-right">
                      {m.cobrada ? (
                        <span className="text-emerald-500 text-xs font-medium">Cobrada</span>
                      ) : (
                        <span className="text-muted-foreground text-xs">Pendiente</span>
                      )}
                    </td>
                  </tr>
                ))}
              </tbody>
            </table>
          </CardContent>
        </Card>
      )}

      {/* Evidencia de desembolso.
          Dos flujos según el flag `activacionVirtual` del préstamo:
            - true: TransferenciaFotoUpload — foto del comprobante,
              sin video, sin IA. Solo para los 3 clientes 100% online
              que DG marca como excepción al aprobar.
            - false (default): DisbursementVideo — flujo estándar con
              video validado por Whisper + Claude Vision. */}
      {(loan.estado === 'IN_ACTIVATION' || loan.estado === 'ACTIVE') && (
        <div id="desembolso-video-block" className="scroll-mt-4">
          {loan.activacionVirtual ? (
            <TransferenciaFotoUpload
              loanId={loan.id}
              transferenciaFotoUrl={loan.transferenciaFotoUrl}
              transferenciaFotoAt={loan.transferenciaFotoAt?.toISOString() ?? null}
              readOnly={rol === 'DIRECTOR_COMERCIAL' || rol === 'DIRECTOR_GENERAL'}
              estadoLoan={loan.estado}
            />
          ) : (
            <DisbursementVideo
              loanId={loan.id}
              videoUrl={loan.desembolsoVideoUrl}
              fotoUrl={loan.desembolsoFotoUrl}
              lat={loan.desembolsoLat}
              lng={loan.desembolsoLng}
              videoAt={loan.desembolsoVideoSubidoAt?.toISOString() ?? null}
              fotoAt={loan.desembolsoFotoAt?.toISOString() ?? null}
              readOnly={rol === 'DIRECTOR_COMERCIAL' || rol === 'DIRECTOR_GENERAL'}
              estadoLoan={loan.estado}
              grupoInfo={grupoInfo}
            />
          )}
        </div>
      )}

      {/* Calendario de pagos */}
      {loan.schedule.length > 0 && (
        <Card className={requiereFotoDesembolso ? 'opacity-40 pointer-events-none select-none' : ''}>
          <CardHeader>
            <CardTitle className="text-base flex items-center justify-between">
              <span>Calendario de pagos</span>
              <div className="flex items-center gap-2">
                {puedeEditarFechas && (
                  <span className="text-xs text-amber-600 font-normal">Haz clic en el lápiz para editar fechas</span>
                )}
                <span className="text-sm font-normal text-muted-foreground">{pagados}/{loan.schedule.length} pagados</span>
              </div>
            </CardTitle>
          </CardHeader>
          <CardContent>
            <ScheduleDateEditor
              loanId={loan.id}
              schedule={loan.schedule.map((s) => {
                // Un schedule puede tener hasta 2 moras (una MULTA + una MORA).
                const ms = loan.moraCobros.filter((mc) => mc.scheduleId === s.id)
                return {
                  id: s.id,
                  numeroPago: s.numeroPago,
                  fechaVencimiento: s.fechaVencimiento,
                  montoEsperado: Number(s.montoEsperado),
                  montoPagado: Number(s.montoPagado ?? 0),
                  estado: s.estado as ScheduleStatus,
                  pagadoAt: s.pagadoAt ?? null,
                  paymentInfo: paymentInfoMap[s.id],
                  revertInfo:  revertInfoMap[s.id],
                  tickets: ticketMap[s.id] ?? [],
                  parciales: parcialesMap[s.id] ?? [],
                  moras: ms.map((m) => ({
                    id: m.id,
                    tipo: m.tipo as 'MULTA' | 'MORA',
                    monto: Number(m.monto),
                    cobrada: m.cobrada,
                    cobradaAt: m.cobradaAt?.toISOString() ?? null,
                  })),
                }
              })}
              canCapture={puedeCapturar}
              canEditDates={puedeEditarFechas}
              canUndo={puedeDeshacerPago}
            />
          </CardContent>
        </Card>
      )}
    </div>
  )
}
