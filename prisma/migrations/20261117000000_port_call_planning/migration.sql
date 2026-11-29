CREATE TABLE "PortCallPlan" (
  "id" SERIAL PRIMARY KEY,
  "userId" INTEGER,
  "locationId" INTEGER NOT NULL,
  "vesselId" INTEGER NOT NULL,
  "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
  "transferType" TEXT NOT NULL,
  "primaryRole" TEXT NOT NULL,
  "counterpartName" TEXT,
  "arrivalAt" TIMESTAMP(3) NOT NULL,
  "counterpartArrivalAt" TIMESTAMP(3),
  "resourcesReadyAt" TIMESTAMP(3) NOT NULL,
  "startAt" TIMESTAMP(3) NOT NULL,
  "departureAt" TIMESTAMP(3) NOT NULL,
  "primaryWaitHours" DOUBLE PRECISION NOT NULL,
  "counterpartWaitHours" DOUBLE PRECISION,
  "volumeM3" DOUBLE PRECISION NOT NULL,
  "senderAvailableM3" DOUBLE PRECISION NOT NULL,
  "receiverFreeM3" DOUBLE PRECISION NOT NULL,
  "senderRateM3h" DOUBLE PRECISION NOT NULL,
  "receiverRateM3h" DOUBLE PRECISION NOT NULL,
  "pathRateM3h" DOUBLE PRECISION NOT NULL,
  "effectiveRateM3h" DOUBLE PRECISION NOT NULL,
  "transferHours" DOUBLE PRECISION NOT NULL,
  "durationSource" TEXT NOT NULL,
  "transferSource" TEXT NOT NULL,
  "readinessSource" TEXT NOT NULL,
  "status" TEXT NOT NULL,
  CONSTRAINT "PortCallPlan_userId_fkey" FOREIGN KEY ("userId") REFERENCES "User"("id") ON DELETE SET NULL ON UPDATE CASCADE,
  CONSTRAINT "PortCallPlan_locationId_fkey" FOREIGN KEY ("locationId") REFERENCES "Location"("id") ON DELETE RESTRICT ON UPDATE CASCADE,
  CONSTRAINT "PortCallPlan_vesselId_fkey" FOREIGN KEY ("vesselId") REFERENCES "Vessel"("id") ON DELETE RESTRICT ON UPDATE CASCADE
);
CREATE INDEX "PortCallPlan_userId_createdAt_idx" ON "PortCallPlan"("userId", "createdAt");

CREATE TABLE "PortCallStage" (
  "id" SERIAL PRIMARY KEY,
  "planId" INTEGER NOT NULL,
  "sequence" INTEGER NOT NULL,
  "kind" TEXT NOT NULL,
  "startAt" TIMESTAMP(3) NOT NULL,
  "endAt" TIMESTAMP(3) NOT NULL,
  "hours" DOUBLE PRECISION NOT NULL,
  CONSTRAINT "PortCallStage_planId_fkey" FOREIGN KEY ("planId") REFERENCES "PortCallPlan"("id") ON DELETE CASCADE ON UPDATE CASCADE
);
CREATE UNIQUE INDEX "PortCallStage_planId_sequence_key" ON "PortCallStage"("planId", "sequence");
