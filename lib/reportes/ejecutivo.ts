import type { LoanType } from '@prisma/client'
import { prisma } from '@/lib/prisma'
import { getSaturday, getFriday } from '@/lib/week-utils'
import { loanNotDeletedWhere } from '@/lib/access'
import { rezagoLoanFilter } from '@/lib/rezagos'
import { todayMx } from '@/lib/timezone'

/**
 * Snapshot ejecutivo semanal — radar por sucursal que Dirección usa
 * para ver colocación y cobranza en la semana en curso.
 *
 * MISMA FUENTE DE VERDAD que /rutas (DG lo pidió explícitamente):
 *   - Semana sábado 00:00 UTC → viernes 23:59 UTC (del día calendario CDMX).
 *   - Pactado = schedules cuyo `fechaVencimiento` cae en esa semana,
 *     excluyendo FINANCIADO, de loans ACTIVE/LIQUIDATED/DEFAULTED no
 *     eliminados.
 *   - Recuperado = suma de `Payment.monto` ligados a esos schedules,
 *     CAPADA por `montoEsperado`. Un pago anticipado o tardío cuenta
 *     en la semana del schedule, no del pago (así se mide cumplimiento
 *     del ciclo semanal, no ingresos del día).
 *   - Colocación = loans con `fechaDesembolso` en la semana (ACTIVE/
 *     LIQUIDATED, no eliminados).
 *   - Pagos pendientes al momento = schedules de la semana cuyo
 *     vencimiento ya pasó y aún no se liquidaron.
 */

export interface PagoPendienteSemana {
  scheduleId:    string
  numeroPago:    number
  fechaVencimiento: string  // ISO
  montoEsperado: number
  montoPagado:   number
  pendiente:     number
  clienteNombre: string
  loanId:        string
  loanTipo:      LoanType
}

/** Un cliente con el total pagado hoy (verde). Un cliente con varios
 *  pagos se agrupa en una sola fila. */
export interface PagoCobradoHoy {
  clienteNombre: string
  monto:         number     // suma de todos los pagos del cliente hoy
  pagos:         number     // # de pagos sumados
  ultimoAt:      string     // ISO del pago más reciente
}

/** Un cliente con transferencias pendientes de validar (ámbar).
 *  Agrupado por cliente. */
export interface TransferPendienteValidar {
  clienteNombre: string
  monto:         number     // suma
  pagos:         number     // # de transfers pendientes
}

export interface CoordinadorEjecutivo {
  cobradorId:          string
  nombre:              string
  rol:                 string
  metaColocacion:      number
  colocacionReal:      number
  colocacionPct:       number
  pactado:             number
  recuperado:          number
  cobranzaPct:         number
  // "Al día": solo schedules de la semana cuyo vencimiento ya pasó
  // (fechaVencimiento ≤ ahora). Mide "cómo voy HASTA HOY" contra lo
  // que ya debí haber cobrado, sin castigar por pactados futuros aún
  // no vencidos. Si pactadoAlDia = 0 (nada vence todavía esta semana),
  // cobranzaAlDiaPct = 100.
  pactadoAlDia:        number
  recuperadoAlDia:     number
  cobranzaAlDiaPct:    number
  // "Cobrado hoy": suma de pagos cuya fechaHora cae en el día civil
  // CDMX de la fecha de generación del reporte. Sirve para ver el
  // AVANCE del día en el imprimible — Dirección lo revisa en tiempo
  // real para medir si el equipo ya cobró lo que debió hoy.
  cobradoHoy:          number
  // Mora de la semana: schedules de la semana vencidos y no cobrados
  // (lo que ya debería estar cobrado pero no lo está).
  moraSemanaMonto:     number
  moraSemanaCount:     number
  pagosPendientes:     PagoPendienteSemana[]
  pagosPendientesTotal: number
  /** Lista de pagos aplicados HOY (CDMX). Se muestra en verde abajo
   *  del detalle de pendientes. */
  cobradosHoyLista:    PagoCobradoHoy[]
  /** Suma de montos de `cobradosHoyLista` — no capada. */
  cobradosHoyTotal:    number
  /** Transferencias en statusTransferencia=PENDIENTE del cobrador. Se
   *  muestran en amarillo abajo del detalle. No se acotan a esta
   *  semana: cualquier transfer sin validar que afecte su cobranza
   *  debería estar visible. */
  transferPendientesValidar:      TransferPendienteValidar[]
  transferPendientesValidarTotal: number
  score:               number
  color:               'verde' | 'amarillo' | 'rojo'
}

export interface SucursalEjecutivo {
  branchId:            string
  nombre:              string
  concentradoraNombre: string | null
  gerenteZonalNombre:  string | null
  metaColocacionTotal: number
  colocacionTotal:     number
  colocacionPct:       number
  pactadoTotal:        number
  recuperadoTotal:     number
  cobranzaPct:         number
  /** Suma del `cobradoHoy` de todos los coordinadores de la sucursal. */
  cobradoHoyTotal:     number
  pagosPendientesTotal: number
  coordinadores:       CoordinadorEjecutivo[]
}

export interface TotalesEmpresaEjecutivo {
  // Suma de todas las sucursales activas con actividad esta semana.
  // Dirección usa este bloque como "resumen de página 1" del reporte
  // para ver en una sola línea cómo va la empresa, antes de abrir
  // sucursal por sucursal.
  metaColocacionTotal:  number
  colocacionTotal:      number
  colocacionPct:        number
  pactadoTotal:         number
  recuperadoTotal:      number
  cobranzaPct:          number
  pagosPendientesTotal: number
  sucursalesConActividad: number
  coordinadoresTotal:     number
  coordVerdes:            number
  coordAmarillos:         number
  coordRojos:             number
}

export interface ReporteEjecutivo {
  semanaInicio: Date
  semanaFin:    Date
  totales:      TotalesEmpresaEjecutivo
  sucursales:   SucursalEjecutivo[]
}

function clasificar(score: number): 'verde' | 'amarillo' | 'rojo' {
  if (score >= 85) return 'verde'
  if (score >= 60) return 'amarillo'
  return 'rojo'
}

export async function getReporteEjecutivoSemanal(
  companyId: string,
  // Opcional: si se pasa, todas las queries pesadas se restringen a esa
  // sucursal. Reduce drásticamente el tiempo del PDF por sucursal (antes
  // calculaba TODAS las sucursales de la empresa aunque se pidiera una) y
  // evita que la lambda de Vercel timee a los 10 s default.
  branchId?: string
): Promise<ReporteEjecutivo> {
  // Semana Rutas: sábado 00:00 UTC → viernes 23:59 UTC CDMX
  const saturday = getSaturday(new Date())
  const friday   = getFriday(saturday)
  const ahora    = new Date()

  const branches = await prisma.branch.findMany({
    where:  { companyId, activa: true, ...(branchId ? { id: branchId } : {}) },
    select: {
      id: true,
      nombre: true,
      concentrador: { select: { id: true, nombre: true, activo: true } },
    },
    orderBy: { nombre: 'asc' },
  })

  const gerentes = await prisma.user.findMany({
    where: { companyId, rol: 'GERENTE_ZONAL', activo: true },
    select: { id: true, nombre: true, branchId: true, zonaBranchIds: true },
  })

  function gzDeBranch(branchId: string): string | null {
    for (const g of gerentes) {
      const zonaIds = Array.isArray(g.zonaBranchIds) ? (g.zonaBranchIds as string[]) : []
      if (g.branchId === branchId || zonaIds.includes(branchId)) return g.nombre
    }
    return null
  }

  // Metas semanales (si Dirección las definió en Goal)
  const goals = await prisma.goal.findMany({
    where: {
      companyId,
      semanaInicio: { lte: friday },
      semanaFin:    { gte: saturday },
    },
    select: {
      cobradorId:          true,
      branchId:            true,
      metaCapitalColocado: true,
    },
  })
  const metaColocPorCobrador = new Map<string, number>()
  const metaColocPorSucursal = new Map<string, number>()
  for (const g of goals) {
    const meta = Number(g.metaCapitalColocado ?? 0)
    if (meta <= 0) continue
    if (g.cobradorId) {
      metaColocPorCobrador.set(g.cobradorId, (metaColocPorCobrador.get(g.cobradorId) ?? 0) + meta)
    } else if (g.branchId) {
      metaColocPorSucursal.set(g.branchId, (metaColocPorSucursal.get(g.branchId) ?? 0) + meta)
    }
  }

  // Pactado + Recuperado — MISMA query/lógica que /rutas.
  // El reporte ejecutivo siempre es sobre la semana en curso, así que
  // SIEMPRE incluye rezagos de semanas anteriores (política DG
  // 2026-12-28). Si en algún futuro se extiende a semanas pasadas,
  // el OR del rezago debe gatear por esSemanaEnCurso(saturday).
  const schedulesSemana = await prisma.paymentSchedule.findMany({
    where: {
      OR: [
        {
          fechaVencimiento: { gte: saturday, lte: friday },
          loan: {
            companyId,
            estado: { in: ['ACTIVE', 'LIQUIDATED', 'DEFAULTED'] },
            AND: [loanNotDeletedWhere],
            ...(branchId ? { branchId } : {}),
          },
        },
        {
          fechaVencimiento: { lt: saturday },
          estado: { in: ['PENDING', 'OVERDUE', 'PARTIAL'] },
          // Rezago válido: mismos filtros que /reportes/clientes-en-atraso
          loan: {
            companyId,
            ...(branchId ? { branchId } : {}),
            ...rezagoLoanFilter(saturday),
          },
        },
      ],
    },
    select: {
      id:               true,
      numeroPago:       true,
      fechaVencimiento: true,
      montoEsperado:    true,
      montoPagado:      true,
      estado:           true,
      payments: {
        where:  { canceledAt: null },
        select: { monto: true, fechaHora: true },
      },
      loan: {
        select: {
          id:         true,
          cobradorId: true,
          branchId:   true,
          tipo:       true,
          client:     { select: { nombreCompleto: true } },
        },
      },
    },
    orderBy: { fechaVencimiento: 'asc' },
  })

  const pactadoPorCobrador        = new Map<string, number>()
  const recuperadoPorCobrador     = new Map<string, number>()
  const pactadoAlDiaPorCobrador   = new Map<string, number>()
  const recuperadoAlDiaPorCobrador = new Map<string, number>()
  const cobradoHoyPorCobrador     = new Map<string, number>()
  const cobradosHoyListaPorCobrador = new Map<string, PagoCobradoHoy[]>()
  const pendientesPorCobrador     = new Map<string, PagoPendienteSemana[]>()

  // Ventana del día civil CDMX. Un pago cuenta como "hoy" si su
  // fechaHora cae entre 00:00 CDMX y 23:59:59.999 CDMX.
  const inicioHoy = todayMx()
  const finHoy    = new Date(inicioHoy.getTime() + 24 * 60 * 60 * 1000 - 1)

  for (const s of schedulesSemana) {
    if (s.estado === 'FINANCIADO') continue

    const monto = Number(s.montoEsperado)
    pactadoPorCobrador.set(s.loan.cobradorId, (pactadoPorCobrador.get(s.loan.cobradorId) ?? 0) + monto)

    // Cobranza efectiva ESTRICTA (igual que la semana actual/anterior en /rutas):
    // suma Payments del schedule, capada por montoEsperado. Pagos
    // anticipados o tardíos cuentan en la semana del schedule.
    const paidTotal = s.payments.reduce((acc, p) => acc + Number(p.monto), 0)
    const cobrado   = Math.min(paidTotal, monto)
    recuperadoPorCobrador.set(s.loan.cobradorId, (recuperadoPorCobrador.get(s.loan.cobradorId) ?? 0) + cobrado)

    // "Cobrado hoy" — suma montos de pagos del schedule cuya fechaHora
    // cae en el día civil CDMX actual. No se capa por montoEsperado:
    // si hoy entró más de lo pactado para esta cuota, igual se cuenta
    // (es dinero real recibido en el día).
    let cobradoHoyParaEsteSchedule = 0
    let ultimoAtHoy = 0
    for (const p of s.payments) {
      const t = new Date(p.fechaHora).getTime()
      if (t >= inicioHoy.getTime() && t <= finHoy.getTime()) {
        cobradoHoyParaEsteSchedule += Number(p.monto)
        if (t > ultimoAtHoy) ultimoAtHoy = t
      }
    }
    if (cobradoHoyParaEsteSchedule > 0) {
      cobradoHoyPorCobrador.set(
        s.loan.cobradorId,
        (cobradoHoyPorCobrador.get(s.loan.cobradorId) ?? 0) + cobradoHoyParaEsteSchedule,
      )
      // Lista por cobrador agrupada por cliente (evitamos que un
      // mismo cliente aparezca en varias filas si tiene varios pagos
      // hoy — sumamos monto y actualizamos el timestamp más reciente).
      const arr = cobradosHoyListaPorCobrador.get(s.loan.cobradorId) ?? []
      const prev = arr.find((x) => x.clienteNombre === s.loan.client.nombreCompleto)
      if (prev) {
        prev.monto += cobradoHoyParaEsteSchedule
        prev.pagos += 1
        if (new Date(ultimoAtHoy).toISOString() > prev.ultimoAt) {
          prev.ultimoAt = new Date(ultimoAtHoy).toISOString()
        }
      } else {
        arr.push({
          clienteNombre: s.loan.client.nombreCompleto,
          monto:         cobradoHoyParaEsteSchedule,
          pagos:         1,
          ultimoAt:      new Date(ultimoAtHoy).toISOString(),
        })
      }
      cobradosHoyListaPorCobrador.set(s.loan.cobradorId, arr)
    }

    // "Al día" — contabilizar solo si el schedule ya venció. Permite
    // separar "voy al 50% semanal pero 100% al día porque el resto
    // vence miércoles/jueves/viernes".
    const yaVencio = s.fechaVencimiento.getTime() <= ahora.getTime()
    if (yaVencio) {
      pactadoAlDiaPorCobrador.set(s.loan.cobradorId, (pactadoAlDiaPorCobrador.get(s.loan.cobradorId) ?? 0) + monto)
      recuperadoAlDiaPorCobrador.set(s.loan.cobradorId, (recuperadoAlDiaPorCobrador.get(s.loan.cobradorId) ?? 0) + cobrado)
    }

    // Pendiente al momento: schedule vencido no completo (para el detalle)
    const pendiente = monto - cobrado
    if (yaVencio && pendiente > 0 && s.estado !== 'PAID' && s.estado !== 'ADVANCE') {
      const arr = pendientesPorCobrador.get(s.loan.cobradorId) ?? []
      arr.push({
        scheduleId:       s.id,
        numeroPago:       s.numeroPago,
        fechaVencimiento: s.fechaVencimiento.toISOString(),
        montoEsperado:    monto,
        montoPagado:      cobrado,
        pendiente,
        clienteNombre:    s.loan.client.nombreCompleto,
        loanId:           s.loan.id,
        loanTipo:         s.loan.tipo,
      })
      pendientesPorCobrador.set(s.loan.cobradorId, arr)
    }
  }

  // Transferencias pendientes de validar (por cobrador). No se acotan
  // a la semana: cualquier transfer PENDIENTE del cobrador bloquea su
  // cobranza real. Se agrupan por cliente para no repetir filas.
  const transferPendientes = await prisma.payment.findMany({
    where: {
      loan: { companyId, ...(branchId ? { branchId } : {}) },
      metodoPago: 'TRANSFER',
      statusTransferencia: 'PENDIENTE',
      canceledAt: null,
    },
    select: {
      id: true,
      monto: true,
      fechaHora: true,
      cobradorId: true,
      client: { select: { nombreCompleto: true } },
    },
    orderBy: { fechaHora: 'desc' },
  })
  const transferPendientesListaPorCobrador = new Map<string, TransferPendienteValidar[]>()
  for (const t of transferPendientes) {
    const arr = transferPendientesListaPorCobrador.get(t.cobradorId) ?? []
    const prev = arr.find((x) => x.clienteNombre === t.client.nombreCompleto)
    const monto = Number(t.monto)
    if (prev) {
      prev.monto += monto
      prev.pagos += 1
    } else {
      arr.push({
        clienteNombre: t.client.nombreCompleto,
        monto,
        pagos: 1,
      })
    }
    transferPendientesListaPorCobrador.set(t.cobradorId, arr)
  }

  // Colocación — MISMO filtro que /rutas
  const loansDesembolsados = await prisma.loan.findMany({
    where: {
      companyId,
      estado: { in: ['ACTIVE', 'LIQUIDATED'] },
      fechaDesembolso: { gte: saturday, lte: friday },
      AND: [loanNotDeletedWhere],
      ...(branchId ? { branchId } : {}),
    },
    select: { capital: true, cobradorId: true, branchId: true },
  })
  const colocPorCobrador = new Map<string, number>()
  for (const l of loansDesembolsados) {
    colocPorCobrador.set(l.cobradorId, (colocPorCobrador.get(l.cobradorId) ?? 0) + Number(l.capital))
  }

  const users = await prisma.user.findMany({
    where: {
      companyId,
      activo: true,
      rol: { in: ['COBRADOR', 'COORDINADOR', 'GERENTE', 'GERENTE_ZONAL'] },
      ...(branchId ? { branchId } : {}),
    },
    select: { id: true, nombre: true, rol: true, branchId: true },
    orderBy: { nombre: 'asc' },
  })

  const sucursales: SucursalEjecutivo[] = branches.map((b) => {
    const coordRaw = users.filter((u) => u.branchId === b.id)
    const coordinadores: CoordinadorEjecutivo[] = coordRaw.map((u) => {
      const metaColoc       = metaColocPorCobrador.get(u.id) ?? 0
      const colocReal       = colocPorCobrador.get(u.id)    ?? 0
      const pactado         = pactadoPorCobrador.get(u.id)  ?? 0
      const recuperado      = recuperadoPorCobrador.get(u.id) ?? 0
      const pactadoAlDia    = pactadoAlDiaPorCobrador.get(u.id)    ?? 0
      const recuperadoAlDia = recuperadoAlDiaPorCobrador.get(u.id) ?? 0
      const cobradoHoy      = cobradoHoyPorCobrador.get(u.id)      ?? 0
      const cobradosHoyLista = (cobradosHoyListaPorCobrador.get(u.id) ?? [])
        .sort((a, b) => b.monto - a.monto)
      const transferPendientesValidar = (transferPendientesListaPorCobrador.get(u.id) ?? [])
        .sort((a, b) => b.monto - a.monto)
      const transferPendientesValidarTotal = transferPendientesValidar.reduce((s, x) => s + x.monto, 0)
      const pagosPend       = pendientesPorCobrador.get(u.id) ?? []
      const pagosPendTot    = pagosPend.reduce((s, p) => s + p.pendiente, 0)

      const colocacionPct    = metaColoc    > 0 ? Math.round((colocReal / metaColoc) * 100) : 0
      const cobranzaPct      = pactado      > 0 ? Math.round((recuperado / pactado) * 100) : 0
      // Si pactadoAlDia = 0 significa que todavía no vence nada esta
      // semana — se considera 100% al día.
      const cobranzaAlDiaPct = pactadoAlDia > 0 ? Math.round((recuperadoAlDia / pactadoAlDia) * 100) : 100

      let score: number
      if (pactado > 0 && metaColoc > 0) {
        score = Math.min(100, cobranzaPct) * 0.7 + Math.min(100, colocacionPct) * 0.3
      } else if (pactado > 0) {
        score = Math.min(100, cobranzaPct)
      } else if (metaColoc > 0) {
        score = Math.min(100, colocacionPct)
      } else {
        score = 0
      }

      return {
        cobradorId:          u.id,
        nombre:              u.nombre,
        rol:                 u.rol,
        metaColocacion:      metaColoc,
        colocacionReal:      colocReal,
        colocacionPct,
        pactado,
        recuperado,
        cobranzaPct,
        pactadoAlDia,
        recuperadoAlDia,
        cobranzaAlDiaPct,
        cobradoHoy,
        cobradosHoyLista,
        cobradosHoyTotal: cobradoHoy,
        transferPendientesValidar,
        transferPendientesValidarTotal,
        moraSemanaMonto:     pagosPendTot,
        moraSemanaCount:     pagosPend.length,
        pagosPendientes:     pagosPend.sort((a, b) => b.pendiente - a.pendiente),
        pagosPendientesTotal: pagosPendTot,
        score:               Math.round(score),
        color:               clasificar(score),
      }
    })
      .filter((c) => c.pactado > 0 || c.recuperado > 0 || c.metaColocacion > 0 || c.colocacionReal > 0)
      .sort((a, b) => b.score - a.score)

    const metaColocSuc = Math.max(
      metaColocPorSucursal.get(b.id) ?? 0,
      coordinadores.reduce((s, c) => s + c.metaColocacion, 0),
    )
    const colocTotal   = coordinadores.reduce((s, c) => s + c.colocacionReal, 0)
    const pactadoTotal = coordinadores.reduce((s, c) => s + c.pactado, 0)
    const recupTotal   = coordinadores.reduce((s, c) => s + c.recuperado, 0)
    const cobradoHoyTotal = coordinadores.reduce((s, c) => s + c.cobradoHoy, 0)
    const pagosPendTotal = coordinadores.reduce((s, c) => s + c.pagosPendientesTotal, 0)

    return {
      branchId:             b.id,
      nombre:               b.nombre,
      concentradoraNombre:  b.concentrador?.activo ? b.concentrador.nombre : null,
      gerenteZonalNombre:   gzDeBranch(b.id),
      metaColocacionTotal:  metaColocSuc,
      colocacionTotal:      colocTotal,
      colocacionPct:        metaColocSuc > 0 ? Math.round((colocTotal / metaColocSuc) * 100) : 0,
      pactadoTotal,
      recuperadoTotal:      recupTotal,
      cobranzaPct:          pactadoTotal > 0 ? Math.round((recupTotal / pactadoTotal) * 100) : 0,
      cobradoHoyTotal,
      pagosPendientesTotal: pagosPendTotal,
      coordinadores,
    }
  })

  // ─── Totales empresa ─────────────────────────────────────────────
  // Suma sobre TODAS las sucursales activas (incluso las sin actividad
  // aportan $0, no distorsionan). Los conteos por color consideran
  // solo coords listados (ya filtrados por actividad en el map).
  const sucursalesConActividad = sucursales.filter((s) => s.coordinadores.length > 0).length
  const todosLosCoords = sucursales.flatMap((s) => s.coordinadores)
  const metaColocacionTotal  = sucursales.reduce((s, b) => s + b.metaColocacionTotal, 0)
  const colocacionTotal      = sucursales.reduce((s, b) => s + b.colocacionTotal,     0)
  const pactadoTotal         = sucursales.reduce((s, b) => s + b.pactadoTotal,        0)
  const recuperadoTotal      = sucursales.reduce((s, b) => s + b.recuperadoTotal,     0)
  const pagosPendientesTotal = sucursales.reduce((s, b) => s + b.pagosPendientesTotal, 0)

  const totales: TotalesEmpresaEjecutivo = {
    metaColocacionTotal,
    colocacionTotal,
    colocacionPct: metaColocacionTotal > 0 ? Math.round((colocacionTotal / metaColocacionTotal) * 100) : 0,
    pactadoTotal,
    recuperadoTotal,
    cobranzaPct:   pactadoTotal > 0 ? Math.round((recuperadoTotal / pactadoTotal) * 100) : 0,
    pagosPendientesTotal,
    sucursalesConActividad,
    coordinadoresTotal: todosLosCoords.length,
    coordVerdes:    todosLosCoords.filter((c) => c.color === 'verde').length,
    coordAmarillos: todosLosCoords.filter((c) => c.color === 'amarillo').length,
    coordRojos:     todosLosCoords.filter((c) => c.color === 'rojo').length,
  }

  return {
    semanaInicio: saturday,
    semanaFin:    friday,
    totales,
    sucursales,
  }
}
