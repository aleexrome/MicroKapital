import type { PrismaClient } from '@prisma/client'
import { getSaturday } from '@/lib/week-utils'
import { loanNotDeletedWhere } from '@/lib/access'

/**
 * Rezagos (atrasos arrastrados de semanas anteriores).
 *
 * Política acordada con DG (2026-12-28): a partir de hoy la "semana
 * en curso" incluye los pagos de calendario que ya debieron cobrarse
 * en semanas pasadas y siguen sin cerrarse. Cuentan como pactado y,
 * si el coord los cobra esta semana, como cobrado. Suben la cobranza
 * semanal visible, los bonos de nómina y los KPIs de dashboards.
 *
 * MISMOS FILTROS que el reporte /reportes/clientes-en-atraso, para
 * que los números cuadren. Un schedule es "rezago" si cumple todo
 * lo siguiente:
 *
 *   • fechaVencimiento < sábado de la semana en curso.
 *   • estado en PENDING / OVERDUE / PARTIAL (sin cerrar).
 *   • loan.estado = ACTIVE y no soft-deleted.
 *   • loan sin solicitud de cancelación por limbo (están en otro flujo).
 *   • El loan tiene al menos una cuota con fechaVencimiento >= hace
 *     14 días desde `saturday`. Esto cubre los dos grupos del reporte:
 *       — Calendario vigente (hay cuota futura).
 *       — Calendario recién vencido (última cuota ≤ 14 d). Los
 *         defaulted viejos quedan fuera.
 *
 * NO cubierto todavía (futuro trabajo): descontar transferencias en
 * PENDIENTE del saldo. Si una transferencia cubre todo el pendiente
 * de un cliente, en el reporte ya no aparece — aquí sí seguiría
 * sumando al pactado. Es menor en impacto global y requiere query
 * extra. Si lo detectas en producción, lo hacemos como siguiente PR.
 *
 * Reglas de aplicación:
 *   - Solo aplica a la SEMANA EN CURSO. Para semanas pasadas los
 *     cálculos NO incluyen rezagos — el histórico ya reportado se
 *     preserva.
 */

/** ¿La semana cuyo sábado es `saturday` es la semana en curso? */
export function esSemanaEnCurso(saturday: Date, now: Date = new Date()): boolean {
  return saturday.getTime() === getSaturday(now).getTime()
}

/**
 * Filtro Prisma del lado `where.loan` para aplicar los requisitos del
 * reporte "Clientes en atraso" a los rezagos. Úsalo dentro del
 * `OR[rezago]` de cualquier query de PaymentSchedule.
 *
 * El caller sigue aportando `companyId` y, cuando corresponda, su
 * propio filtro de scope (cobradorId / branchId). Este helper suma
 * encima las restricciones de estado + limbo + calendario.
 */
export function rezagoLoanFilter(saturday: Date) {
  const hace14Dias = new Date(saturday.getTime() - 14 * 24 * 60 * 60 * 1000)
  return {
    estado: 'ACTIVE' as const,
    AND: [loanNotDeletedWhere],
    // Excluir préstamos en proceso de cancelación por limbo — van por
    // otro flujo.
    solicitudCancelacionLimbo: { is: null },
    // Dos puertas (OR):
    //   (A) El loan ya está en seguimiento de rezago (enRezagoDesde
    //       sellado por el backfill del 31-dic-2026 o por el endpoint
    //       /api/rezagos/sellar). Lo arrastra indefinidamente hasta
    //       que se cobre o el loan pase a LIQUIDATED/DEFAULTED.
    //   (B) El loan tiene al menos una cuota con fechaVencimiento >=
    //       hace 14 días (calendario vigente o recién vencido).
    //       Captura los nuevos entrantes.
    // Los defaulted viejos que nunca pasaron por el seguimiento y hoy
    // ya tienen >14 d sin cuotas recientes siguen fuera.
    OR: [
      { enRezagoDesde: { not: null } },
      { schedule: { some: { fechaVencimiento: { gte: hace14Dias } } } },
    ],
  }
}

/**
 * Post-procesa una lista de rezagos para descartar los loans cuyas
 * transferencias en PENDIENTE cubren por completo (o superan) el
 * pendiente arrastrado. En la práctica el cliente ya pagó; solo
 * falta que alguien valide la transferencia. Mismo criterio que
 * /reportes/clientes-en-atraso.
 *
 * Los que cubren solo parcial siguen contando — su rezago restante
 * sigue siendo recuperable.
 */
/**
 * Dada una lista de rezagos ya cargados, devuelve el Set de loanIds
 * que SE DEBEN EXCLUIR porque sus transferencias en PENDIENTE
 * cubren por completo el pendiente arrastrado. El caller filtra sus
 * schedules contra ese Set.
 *
 * `datosPorSchedule` extrae (loanId, pendienteDelSchedule) — así el
 * helper no necesita conocer el shape exacto del select.
 */
export async function loansCubiertosPorTransferPendientes<T>(
  prisma: PrismaClient,
  schedules: T[],
  datosPorSchedule: (s: T) => { loanId: string; pendiente: number },
): Promise<Set<string>> {
  if (schedules.length === 0) return new Set()

  const pendientePorLoan = new Map<string, number>()
  for (const s of schedules) {
    const { loanId, pendiente } = datosPorSchedule(s)
    pendientePorLoan.set(loanId, (pendientePorLoan.get(loanId) ?? 0) + pendiente)
  }

  const loanIds = Array.from(pendientePorLoan.keys())
  const transfs = await prisma.payment.findMany({
    where: {
      loanId: { in: loanIds },
      metodoPago: 'TRANSFER',
      statusTransferencia: 'PENDIENTE',
      canceledAt: null,
    },
    select: { loanId: true, monto: true },
  })
  const transfPorLoan = new Map<string, number>()
  for (const t of transfs) {
    transfPorLoan.set(t.loanId, (transfPorLoan.get(t.loanId) ?? 0) + Number(t.monto))
  }

  const cubiertos = new Set<string>()
  pendientePorLoan.forEach((pendiente, loanId) => {
    const transfPend = transfPorLoan.get(loanId) ?? 0
    if (transfPend >= pendiente && pendiente > 0) cubiertos.add(loanId)
  })
  return cubiertos
}
