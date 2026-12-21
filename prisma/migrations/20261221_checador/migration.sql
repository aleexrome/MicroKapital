-- Checador de asistencia: entrada / salida con geolocalización.
-- Una checada inmutable por (userId, fecha, tipo).

CREATE TYPE "ChecadaTipo" AS ENUM ('ENTRADA', 'SALIDA');

CREATE TABLE "Checada" (
  "id"         TEXT NOT NULL,
  "companyId"  TEXT NOT NULL,
  "userId"     TEXT NOT NULL,
  "fecha"      TEXT NOT NULL,
  "tipo"       "ChecadaTipo" NOT NULL,
  "timestamp"  TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
  "lat"        DOUBLE PRECISION NOT NULL,
  "lng"        DOUBLE PRECISION NOT NULL,
  "accuracy"   DOUBLE PRECISION,
  "createdAt"  TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

  CONSTRAINT "Checada_pkey" PRIMARY KEY ("id")
);

ALTER TABLE "Checada"
  ADD CONSTRAINT "Checada_companyId_fkey"
  FOREIGN KEY ("companyId") REFERENCES "Company"("id")
  ON DELETE RESTRICT ON UPDATE CASCADE;

ALTER TABLE "Checada"
  ADD CONSTRAINT "Checada_userId_fkey"
  FOREIGN KEY ("userId") REFERENCES "User"("id")
  ON DELETE RESTRICT ON UPDATE CASCADE;

CREATE UNIQUE INDEX "Checada_userId_fecha_tipo_key"
  ON "Checada" ("userId", "fecha", "tipo");

CREATE INDEX "Checada_companyId_fecha_idx"
  ON "Checada" ("companyId", "fecha");

CREATE INDEX "Checada_userId_fecha_idx"
  ON "Checada" ("userId", "fecha");
