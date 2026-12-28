import { getSaturday } from '@/lib/week-utils'

/**
 * Rezagos (atrasos arrastrados de semanas anteriores).
 *
 * Política acordada con DG (2026-12-28): a partir de hoy la "semana
 * en curso" incluye los pagos de calendario que ya debieron cobrarse
 * en semanas pasadas y siguen sin cerrarse. Cuentan como pactado y,
 * si el coord los cobra esta semana, como cobrado. Suben la cobranza
 * semanal visible, los bonos de nómina y los KPIs de dashboards.
 *
 * Reglas:
 *   - Solo aplica a la SEMANA EN CURSO. Para semanas pasadas los
 *     cálculos NO deben incluir rezagos — el histórico de bonos y
 *     cobranza ya reportado se preserva.
 *   - Un schedule es "rezago" si cumple todo lo siguiente:
 *       • fechaVencimiento < saturday (vence antes del inicio de la
 *         semana en curso).
 *       • estado en PENDING / OVERDUE / PARTIAL (sin cerrar).
 *       • loan.estado = ACTIVE y no soft-deleted.
 *
 * Este módulo solo exporta la verificación de "semana en curso";
 * cada caller trae los rezagos con el select que necesita.
 */

/** ¿La semana cuyo sábado es `saturday` es la semana en curso? */
export function esSemanaEnCurso(saturday: Date, now: Date = new Date()): boolean {
  return saturday.getTime() === getSaturday(now).getTime()
}

/** Filtro Prisma de schedules que califican como rezago. Pensado
 *  para hacer merge con otras condiciones del caller. */
export function rezagoScheduleFilter(saturday: Date) {
  return {
    fechaVencimiento: { lt: saturday },
    estado: { in: ['PENDING', 'OVERDUE', 'PARTIAL'] as const },
  }
}
