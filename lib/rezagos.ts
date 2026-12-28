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
    // otro flujo. Coincide con la query del reporte.
    solicitudCancelacionLimbo: { is: null },
    // Calendario vigente O recién vencido (≤14 d): al menos una cuota
    // del plan tiene fechaVencimiento >= hace 14 días. Los defaulted
    // viejos (última cuota hace > 14 d) quedan fuera.
    schedule: {
      some: { fechaVencimiento: { gte: hace14Dias } },
    },
  }
}
