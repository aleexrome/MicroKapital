-- Performance pass — índices sobre columnas muy consultadas que
-- faltaban. Todas las queries pesadas del sistema (banca, dashboard,
-- rutas, corte-del-dia, calendario de /prestamos/[id], reportes de mora
-- y cartera) se apoyan en estas combinaciones.
--
-- Los índices se crean CONCURRENTLY — no bloquean la tabla y se pueden
-- aplicar en producción sin downtime. Si uno ya existe por nombre, se
-- omite (IF NOT EXISTS). Cada statement corre fuera de transacción
-- (requerido por CONCURRENTLY).

-- ── PaymentSchedule ─────────────────────────────────────────────────
-- Ventana de fechas de vencimiento con estado (rutas, dashboard, banca).
CREATE INDEX CONCURRENTLY IF NOT EXISTS "PaymentSchedule_fechaVenc_estado_idx"
  ON "PaymentSchedule" ("fechaVencimiento", "estado");

-- Cuotas no cerradas de un loan (undo, apply, listado del préstamo).
CREATE INDEX CONCURRENTLY IF NOT EXISTS "PaymentSchedule_loanId_estado_idx"
  ON "PaymentSchedule" ("loanId", "estado");

-- ── Payment ────────────────────────────────────────────────────────
-- Pagos vivos de un schedule (desglose en calendario, parciales map).
CREATE INDEX CONCURRENTLY IF NOT EXISTS "Payment_scheduleId_canceledAt_idx"
  ON "Payment" ("scheduleId", "canceledAt");

-- Pagos de un cobrador en ventana (banca, corte-del-dia, caja diaria).
CREATE INDEX CONCURRENTLY IF NOT EXISTS "Payment_cobradorId_fechaHora_idx"
  ON "Payment" ("cobradorId", "fechaHora");

-- Pagos por ventana global (reportes de cobranza / dashboard empresa).
CREATE INDEX CONCURRENTLY IF NOT EXISTS "Payment_fechaHora_canceledAt_idx"
  ON "Payment" ("fechaHora", "canceledAt");

-- Transferencias PENDIENTES (vista /transferencias, radar de mora).
CREATE INDEX CONCURRENTLY IF NOT EXISTS "Payment_statusTransfer_canceledAt_idx"
  ON "Payment" ("statusTransferencia", "canceledAt");

-- ── CashRegister ────────────────────────────────────────────────────
-- Por sucursal y ventana (/banca, /corte-del-dia a nivel sucursal).
CREATE INDEX CONCURRENTLY IF NOT EXISTS "CashRegister_branchId_fecha_idx"
  ON "CashRegister" ("branchId", "fecha");

-- Por fecha global (dashboard empresa).
CREATE INDEX CONCURRENTLY IF NOT EXISTS "CashRegister_fecha_idx"
  ON "CashRegister" ("fecha");

-- ── Corte ──────────────────────────────────────────────────────────
-- "Mis cortes del día en estado X" — guard yaEntregoCorteHoy y
-- cortePendienteDe corren esto en TODAS las páginas de coord/conc.
CREATE INDEX CONCURRENTLY IF NOT EXISTS "Corte_userId_estado_fecha_idx"
  ON "Corte" ("userId", "estado", "fecha");

-- ── Client ─────────────────────────────────────────────────────────
-- Cartera de un cobrador activa / de una sucursal.
CREATE INDEX CONCURRENTLY IF NOT EXISTS "Client_cobradorId_eliminadoEn_idx"
  ON "Client" ("cobradorId", "eliminadoEn");

CREATE INDEX CONCURRENTLY IF NOT EXISTS "Client_branchId_eliminadoEn_idx"
  ON "Client" ("branchId", "eliminadoEn");

-- ── Loan ───────────────────────────────────────────────────────────
-- Cartera activa por cobrador / sucursal.
CREATE INDEX CONCURRENTLY IF NOT EXISTS "Loan_cobradorId_estado_idx"
  ON "Loan" ("cobradorId", "estado");

CREATE INDEX CONCURRENTLY IF NOT EXISTS "Loan_branchId_estado_idx"
  ON "Loan" ("branchId", "estado");

-- Desembolsos por ventana (banca, colocación, dashboard).
CREATE INDEX CONCURRENTLY IF NOT EXISTS "Loan_branchId_fechaDesembolso_idx"
  ON "Loan" ("branchId", "fechaDesembolso");

CREATE INDEX CONCURRENTLY IF NOT EXISTS "Loan_estado_fechaDesembolso_idx"
  ON "Loan" ("estado", "fechaDesembolso");
