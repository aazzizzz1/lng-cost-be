-- CreateTable
CREATE TABLE "Layer2VesselOperabilityLimit" (
    "id" SERIAL NOT NULL,
    "sizeClass" TEXT NOT NULL,
    "label" TEXT NOT NULL,
    "minCapacityM3" DOUBLE PRECISION NOT NULL,
    "maxCapacityM3" DOUBLE PRECISION NOT NULL,
    "restrictSpeedHsM" DOUBLE PRECISION NOT NULL,
    "restrictSpeedWindKt" DOUBLE PRECISION NOT NULL,
    "restrictSpeedFactor" DOUBLE PRECISION NOT NULL DEFAULT 0.72,
    "shelterSeekHsM" DOUBLE PRECISION NOT NULL,
    "shelterSeekWindKt" DOUBLE PRECISION NOT NULL,
    "weatherDetourHsM" DOUBLE PRECISION NOT NULL,
    "stormAbortHsM" DOUBLE PRECISION NOT NULL,
    "shelterResumeHsM" DOUBLE PRECISION NOT NULL,
    "shelterResumeWindKt" DOUBLE PRECISION NOT NULL,
    "shelterStayHoursBase" DOUBLE PRECISION NOT NULL DEFAULT 6.0,
    "shelterTransitHours" DOUBLE PRECISION NOT NULL DEFAULT 1.5,
    "tomNHsM" DOUBLE PRECISION NOT NULL,
    "tomNWindKt" DOUBLE PRECISION NOT NULL,
    "tomNCurrentKt" DOUBLE PRECISION NOT NULL,
    "tomNUkcFactor" DOUBLE PRECISION NOT NULL DEFAULT 1.10,
    "approachPilotHours" DOUBLE PRECISION NOT NULL,
    "tugAssistCount" INTEGER NOT NULL DEFAULT 2,
    "pilotTugQueueHours" DOUBLE PRECISION NOT NULL DEFAULT 1.5,
    "unberthPilotHours" DOUBLE PRECISION NOT NULL DEFAULT 1.0,
    "tomMHsM" DOUBLE PRECISION NOT NULL,
    "tomMWindKt" DOUBLE PRECISION NOT NULL,
    "tomMCurrentKt" DOUBLE PRECISION NOT NULL,
    "mooringRestraintIdx" DOUBLE PRECISION NOT NULL DEFAULT 1.0,
    "mooringLineHours" DOUBLE PRECISION NOT NULL DEFAULT 1.0,
    "mooringAbortWaitHours" DOUBLE PRECISION NOT NULL DEFAULT 6.0,
    "tomTHsM" DOUBLE PRECISION NOT NULL,
    "tomTWindKt" DOUBLE PRECISION NOT NULL,
    "tomTCurrentKt" DOUBLE PRECISION NOT NULL,
    "stsWaveAmplification" DOUBLE PRECISION NOT NULL DEFAULT 1.25,
    "standardRef" TEXT,
    "updatedAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "Layer2VesselOperabilityLimit_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "Layer2TransferEnvelope" (
    "id" SERIAL NOT NULL,
    "mode" TEXT NOT NULL,
    "description" TEXT NOT NULL,
    "isSts" BOOLEAN NOT NULL DEFAULT false,
    "stsAddedWaveFactor" DOUBLE PRECISION NOT NULL DEFAULT 1.0,
    "normalMaxHsM" DOUBLE PRECISION NOT NULL,
    "normalMaxWindKt" DOUBLE PRECISION NOT NULL,
    "normalMaxCurrentKt" DOUBLE PRECISION NOT NULL,
    "connectHours" DOUBLE PRECISION NOT NULL DEFAULT 1.0,
    "normalDisconnectHours" DOUBLE PRECISION NOT NULL DEFAULT 0.75,
    "suspendHsM" DOUBLE PRECISION NOT NULL,
    "suspendWindKt" DOUBLE PRECISION NOT NULL,
    "suspendCurrentKt" DOUBLE PRECISION NOT NULL,
    "suspendOverheadHours" DOUBLE PRECISION NOT NULL DEFAULT 0.75,
    "disconnectHsM" DOUBLE PRECISION NOT NULL,
    "disconnectWindKt" DOUBLE PRECISION NOT NULL,
    "disconnectCurrentKt" DOUBLE PRECISION NOT NULL,
    "disconnectOverheadHours" DOUBLE PRECISION NOT NULL DEFAULT 4.5,
    "standardRef" TEXT,
    "updatedAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "Layer2TransferEnvelope_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "Layer2SimulationTelemetry" (
    "id" SERIAL NOT NULL,
    "runKey" TEXT NOT NULL,
    "primaryVessel" TEXT NOT NULL,
    "topologyMode" TEXT NOT NULL,
    "routingAlgorithm" TEXT NOT NULL DEFAULT 'permutation',
    "actualSailingHoursYr" DOUBLE PRECISION NOT NULL,
    "weatherDelayHoursYr" DOUBLE PRECISION NOT NULL,
    "shelterHoldHoursYr" DOUBLE PRECISION NOT NULL DEFAULT 0,
    "rerouteDetourNmYr" DOUBLE PRECISION NOT NULL DEFAULT 0,
    "berthWaitHoursYr" DOUBLE PRECISION NOT NULL DEFAULT 0,
    "suspendHoursYr" DOUBLE PRECISION NOT NULL DEFAULT 0,
    "disconnectAbortHoursYr" DOUBLE PRECISION NOT NULL DEFAULT 0,
    "serviceLevelMin" DOUBLE PRECISION NOT NULL,
    "deliveryReliability" DOUBLE PRECISION NOT NULL DEFAULT 1.0,
    "feasible" BOOLEAN NOT NULL,
    "payload" JSONB,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "Layer2SimulationTelemetry_pkey" PRIMARY KEY ("id")
);

-- CreateIndex
CREATE UNIQUE INDEX "Layer2VesselOperabilityLimit_sizeClass_key" ON "Layer2VesselOperabilityLimit"("sizeClass");

-- CreateIndex
CREATE UNIQUE INDEX "Layer2TransferEnvelope_mode_key" ON "Layer2TransferEnvelope"("mode");

-- CreateIndex
CREATE UNIQUE INDEX "Layer2SimulationTelemetry_runKey_key" ON "Layer2SimulationTelemetry"("runKey");
