-- TOM Rev.03.1: tabel batas operasional per profil × limit set × parameter
-- Idempoten: aman bila tabel sudah dibuat sebelumnya oleh `prisma db push`.
CREATE TABLE IF NOT EXISTS "TomOperationalLimit" (
    "id" SERIAL NOT NULL,
    "profileId" TEXT NOT NULL,
    "limitSet" TEXT NOT NULL,
    "parameterId" TEXT NOT NULL,
    "activityId" TEXT NOT NULL,
    "limitType" TEXT NOT NULL,
    "threshold" DOUBLE PRECISION,
    "unit" TEXT NOT NULL,
    "method" TEXT NOT NULL,
    "sourceOperator" TEXT,
    "simulationOperator" TEXT,
    "location" TEXT,
    "fallbackThreshold" DOUBLE PRECISION,
    "fallbackStatus" TEXT,
    "confidenceGrade" TEXT,
    "source" TEXT,
    "note" TEXT,
    "requiresCombinedResponseCheck" BOOLEAN NOT NULL DEFAULT true,
    "approvedForTargetTerminal" BOOLEAN NOT NULL DEFAULT false,
    "updatedAt" TIMESTAMP(3) NOT NULL,
    CONSTRAINT "TomOperationalLimit_pkey" PRIMARY KEY ("id")
);
CREATE UNIQUE INDEX IF NOT EXISTS "TomOperationalLimit_profileId_limitSet_parameterId_key" ON "TomOperationalLimit"("profileId", "limitSet", "parameterId");
CREATE INDEX IF NOT EXISTS "TomOperationalLimit_profileId_idx" ON "TomOperationalLimit"("profileId");
