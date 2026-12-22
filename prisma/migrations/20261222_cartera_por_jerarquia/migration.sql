-- Cartera por jerarquía: permite que un GZ (o GERENTE) vea solo a sus
-- coordinadores subordinados (via gerenteId) en lugar de toda su zona.
ALTER TABLE "User"
  ADD COLUMN "carteraPorJerarquia" BOOLEAN NOT NULL DEFAULT false;
