-- Rezagos persistentes (política DG 2026-12-31). Agrega el sello
-- `enRezagoDesde` a Loan y hace un backfill con TODOS los loans que
-- hoy califican como rezago recuperable (ACTIVE, no limbo, no soft-
-- deleted, al menos una cuota del plan con fechaVencimiento >= hace
-- 14 d respecto al sábado 27-dic-2026, y al menos una cuota vencida
-- sin cerrar). A partir de este backfill el reporte "Clientes en
-- atraso" y /rutas arrastran estos loans hasta que se cobren o pasen
-- a LIQUIDATED/DEFAULTED, sin reactivar nunca a los defaulted viejos
-- que ya quedaron fuera.

ALTER TABLE "Loan"
  ADD COLUMN "enRezagoDesde" TIMESTAMP(3);

-- Backfill: congela el estado del rezago AL CORTE DE HOY.
--
-- El filtro espeja el helper `rezagoLoanFilter` + los requisitos del
-- loop del reporte (al menos una cuota PENDING/OVERDUE/PARTIAL con
-- fechaVencimiento < saturday + estado ACTIVE + no limbo + cliente no
-- eliminado + al menos un schedule >= saturday - 14d).
--
-- Fechas usadas (Dic 31 2026, jueves):
--   saturday MK semana en curso = 2026-12-27 06:00 UTC
--   hace 14 d = 2026-12-13 06:00 UTC
--
-- Si se corre después de esa semana, el resultado sigue siendo válido
-- (es un sello de "estuve en rezago al 31-dic"); solo queda sellado lo
-- que a esa fecha calificaba.

UPDATE "Loan" l
SET "enRezagoDesde" = NOW()
WHERE l.estado = 'ACTIVE'
  AND l.id IN (
    SELECT DISTINCT l2.id
    FROM "Loan" l2
    JOIN "Client" c ON c.id = l2."clientId"
    LEFT JOIN "SolicitudCancelacionLimbo" scl ON scl."loanId" = l2.id
    WHERE l2.estado = 'ACTIVE'
      AND c."eliminadoEn" IS NULL
      AND scl.id IS NULL
      -- Calendario vigente o recién vencido (≤14 d del sábado 27-dic).
      AND EXISTS (
        SELECT 1 FROM "PaymentSchedule" s
        WHERE s."loanId" = l2.id
          AND s."fechaVencimiento" >= '2026-12-13 06:00:00'::timestamptz
      )
      -- Al menos una cuota vencida sin cerrar.
      AND EXISTS (
        SELECT 1 FROM "PaymentSchedule" s
        WHERE s."loanId" = l2.id
          AND s."fechaVencimiento" < '2026-12-27 06:00:00'::timestamptz
          AND s.estado IN ('PENDING','OVERDUE','PARTIAL')
      )
  );
