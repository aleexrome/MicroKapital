-- Descuentos por incidencia en nómina semanal. Solo DG/DC/SA pueden
-- crear/eliminar. Cada incidencia descuenta del total de la semana al
-- empleado señalado por motivo libre y monto (default $50).

CREATE TABLE "NominaIncidencia" (
  "id"           TEXT NOT NULL,
  "companyId"    TEXT NOT NULL,
  "userId"       TEXT NOT NULL,
  "semanaSabado" DATE NOT NULL,
  "motivo"       TEXT NOT NULL,
  "monto"        DECIMAL(10, 2) NOT NULL DEFAULT 50.00,
  "creadoPorId"  TEXT NOT NULL,
  "createdAt"    TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

  CONSTRAINT "NominaIncidencia_pkey" PRIMARY KEY ("id")
);

ALTER TABLE "NominaIncidencia"
  ADD CONSTRAINT "NominaIncidencia_companyId_fkey"
  FOREIGN KEY ("companyId") REFERENCES "Company"("id")
  ON DELETE RESTRICT ON UPDATE CASCADE;

ALTER TABLE "NominaIncidencia"
  ADD CONSTRAINT "NominaIncidencia_userId_fkey"
  FOREIGN KEY ("userId") REFERENCES "User"("id")
  ON DELETE RESTRICT ON UPDATE CASCADE;

ALTER TABLE "NominaIncidencia"
  ADD CONSTRAINT "NominaIncidencia_creadoPorId_fkey"
  FOREIGN KEY ("creadoPorId") REFERENCES "User"("id")
  ON DELETE RESTRICT ON UPDATE CASCADE;

CREATE INDEX "NominaIncidencia_companyId_semanaSabado_idx"
  ON "NominaIncidencia" ("companyId", "semanaSabado");

CREATE INDEX "NominaIncidencia_userId_semanaSabado_idx"
  ON "NominaIncidencia" ("userId", "semanaSabado");
