-- AlterTable
ALTER TABLE "JettyBerthReport" ADD COLUMN     "accessReduced" BOOLEAN DEFAULT false,
ADD COLUMN     "maxJettyExceeded" BOOLEAN DEFAULT false;

-- AlterTable
ALTER TABLE "SupplyChainRun" ADD COLUMN     "report" JSONB;

-- AlterTable
ALTER TABLE "Vessel" ADD COLUMN     "borPctDay" DOUBLE PRECISION,
ADD COLUMN     "builtYear" INTEGER,
ADD COLUMN     "engineTypeIMO" TEXT,
ADD COLUMN     "fuelType" TEXT,
ADD COLUMN     "gasConsumption" DOUBLE PRECISION,
ADD COLUMN     "loa" DOUBLE PRECISION,
ADD COLUMN     "pilotMDOBallast" DOUBLE PRECISION DEFAULT 0,
ADD COLUMN     "pilotMDOVoyage" DOUBLE PRECISION DEFAULT 0,
ADD COLUMN     "propulsion" TEXT,
ADD COLUMN     "transferRateM3H" DOUBLE PRECISION,
ADD COLUMN     "unberthFuel" DOUBLE PRECISION DEFAULT 0;

-- CreateTable
CREATE TABLE "Layer1ReferenceMeta" (
    "key" TEXT NOT NULL,
    "payload" JSONB NOT NULL,
    "sourceFile" TEXT,
    "updatedAt" TIMESTAMP(3) NOT NULL,

    CONSTRAINT "Layer1ReferenceMeta_pkey" PRIMARY KEY ("key")
);

-- CreateTable
CREATE TABLE "Layer1InflationRate" (
    "year" INTEGER NOT NULL,
    "rate" DOUBLE PRECISION NOT NULL,
    "percentage" TEXT,
    "period" TEXT,

    CONSTRAINT "Layer1InflationRate_pkey" PRIMARY KEY ("year")
);

-- CreateTable
CREATE TABLE "Layer1ExchangeRate" (
    "year" INTEGER NOT NULL,
    "avgKurs" DOUBLE PRECISION NOT NULL,
    "minKurs" DOUBLE PRECISION,
    "maxKurs" DOUBLE PRECISION,
    "tradingDays" INTEGER,

    CONSTRAINT "Layer1ExchangeRate_pkey" PRIMARY KEY ("year")
);

-- CreateTable
CREATE TABLE "Layer1OrfCapex" (
    "seq" INTEGER NOT NULL,
    "capacityMmscfd" DOUBLE PRECISION NOT NULL,
    "capexIdr" DOUBLE PRECISION NOT NULL,
    "year" INTEGER NOT NULL,
    "pipelineDiameterDesc" TEXT,
    "pipelineLines" JSONB NOT NULL,

    CONSTRAINT "Layer1OrfCapex_pkey" PRIMARY KEY ("seq")
);

-- CreateTable
CREATE TABLE "Layer1RegasPumpCapex" (
    "seq" INTEGER NOT NULL,
    "capacityMmscfd" DOUBLE PRECISION NOT NULL,
    "capexRegasPumpIdr" DOUBLE PRECISION NOT NULL,
    "year" INTEGER NOT NULL,

    CONSTRAINT "Layer1RegasPumpCapex_pkey" PRIMARY KEY ("seq")
);

-- CreateTable
CREATE TABLE "Layer1OffshorePipelineCost" (
    "seq" INTEGER NOT NULL,
    "lengthKm" DOUBLE PRECISION NOT NULL,
    "costPerMeterInchUsd" DOUBLE PRECISION NOT NULL,
    "baseYear" INTEGER NOT NULL,
    "costPerMeterInchIdr2023" DOUBLE PRECISION NOT NULL,
    "kursBi2023" DOUBLE PRECISION NOT NULL,

    CONSTRAINT "Layer1OffshorePipelineCost_pkey" PRIMARY KEY ("seq")
);

-- CreateTable
CREATE TABLE "Layer1OnshorePipelineCost" (
    "seq" INTEGER NOT NULL,
    "lengthMeters" DOUBLE PRECISION NOT NULL,
    "lengthKm" DOUBLE PRECISION NOT NULL,
    "costPerDiaInchUsd" DOUBLE PRECISION NOT NULL,
    "baseYear" INTEGER NOT NULL,
    "unit" TEXT,
    "note" TEXT,

    CONSTRAINT "Layer1OnshorePipelineCost_pkey" PRIMARY KEY ("seq")
);

-- CreateTable
CREATE TABLE "Layer1TerminalMaster" (
    "seq" INTEGER NOT NULL,
    "terminalId" TEXT NOT NULL,
    "name" TEXT NOT NULL,
    "payload" JSONB NOT NULL,

    CONSTRAINT "Layer1TerminalMaster_pkey" PRIMARY KEY ("seq")
);

-- CreateTable
CREATE TABLE "Layer1LngcCatalog" (
    "seq" INTEGER NOT NULL,
    "name" TEXT NOT NULL,
    "capacityM3" DOUBLE PRECISION NOT NULL,
    "payload" JSONB NOT NULL,

    CONSTRAINT "Layer1LngcCatalog_pkey" PRIMARY KEY ("seq")
);

-- CreateTable
CREATE TABLE "Layer1JettyCatalogRow" (
    "id" SERIAL NOT NULL,
    "dataset" TEXT NOT NULL,
    "section" TEXT NOT NULL,
    "seq" INTEGER NOT NULL,
    "name" TEXT,
    "capacityM3" DOUBLE PRECISION,
    "payload" JSONB NOT NULL,

    CONSTRAINT "Layer1JettyCatalogRow_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "Layer1FsruVessel" (
    "seq" INTEGER NOT NULL,
    "fsruName" TEXT NOT NULL,
    "storageM3" DOUBLE PRECISION,
    "payload" JSONB NOT NULL,

    CONSTRAINT "Layer1FsruVessel_pkey" PRIMARY KEY ("seq")
);

-- CreateTable
CREATE TABLE "Layer1FsuCandidate" (
    "seq" INTEGER NOT NULL,
    "candidateName" TEXT NOT NULL,
    "capacityM3" DOUBLE PRECISION,
    "payload" JSONB NOT NULL,

    CONSTRAINT "Layer1FsuCandidate_pkey" PRIMARY KEY ("seq")
);

-- CreateTable
CREATE TABLE "Layer1TrestleScenario" (
    "seq" INTEGER NOT NULL,
    "level" TEXT NOT NULL,
    "siteCondition" TEXT NOT NULL,
    "depthM" DOUBLE PRECISION NOT NULL,
    "trestleLengthM" DOUBLE PRECISION NOT NULL,
    "engineScenario" TEXT NOT NULL,
    "slopeAngleDeg" DOUBLE PRECISION,
    "trestleFunction" TEXT NOT NULL,
    "pileType" TEXT NOT NULL,
    "pipelineFunction" TEXT NOT NULL,
    "diameterPipelineInch" DOUBLE PRECISION NOT NULL,
    "upperCapexUSD" DOUBLE PRECISION,
    "pilingCapexUSD" DOUBLE PRECISION,
    "substructureCapexUSD" DOUBLE PRECISION,
    "totalTrestleCapexUSD" DOUBLE PRECISION,
    "totalPipelineCapexUSD" DOUBLE PRECISION,
    "totalTrestlePlusPipelineUSD" DOUBLE PRECISION,
    "pilePenetrationM" DOUBLE PRECISION,
    "installedPileM" DOUBLE PRECISION,
    "upperCapexIDR2022" DOUBLE PRECISION,
    "pilingCapexIDR2022" DOUBLE PRECISION,
    "substructureCapexIDR2022" DOUBLE PRECISION,
    "totalTrestleCapexIDR2022" DOUBLE PRECISION,
    "totalPipelineCapexIDR2022" DOUBLE PRECISION,
    "totalTrestlePlusPipelineIDR2022" DOUBLE PRECISION,

    CONSTRAINT "Layer1TrestleScenario_pkey" PRIMARY KEY ("seq")
);

-- CreateTable
CREATE TABLE "Layer1WeatherGridCell" (
    "idx" INTEGER NOT NULL,
    "latitude" DOUBLE PRECISION NOT NULL,
    "longitude" DOUBLE PRECISION NOT NULL,
    "maxHs" DOUBLE PRECISION,
    "maxHsDate" TEXT,
    "maxWind" DOUBLE PRECISION,
    "maxWindDate" TEXT,
    "monthlyHs" JSONB NOT NULL,
    "monthlyWind" JSONB NOT NULL,

    CONSTRAINT "Layer1WeatherGridCell_pkey" PRIMARY KEY ("idx")
);

-- CreateTable
CREATE TABLE "Layer1WeatherRegionExtreme" (
    "id" SERIAL NOT NULL,
    "kind" TEXT NOT NULL,
    "region" TEXT NOT NULL,
    "latitude" DOUBLE PRECISION NOT NULL,
    "longitude" DOUBLE PRECISION NOT NULL,
    "months" JSONB NOT NULL,
    "allTimeMaxWave" DOUBLE PRECISION,
    "allTimeMaxWind" DOUBLE PRECISION,
    "worstWaveMonth" TEXT,
    "worstWindMonth" TEXT,

    CONSTRAINT "Layer1WeatherRegionExtreme_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "LngProperty" (
    "id" SERIAL NOT NULL,
    "terminalName" TEXT NOT NULL,
    "origin" TEXT NOT NULL,
    "nitrogenN2" DOUBLE PRECISION NOT NULL,
    "methaneC1" DOUBLE PRECISION NOT NULL,
    "ethaneC2" DOUBLE PRECISION NOT NULL,
    "propaneC3" DOUBLE PRECISION NOT NULL,
    "c4Plus" DOUBLE PRECISION NOT NULL,
    "lngDensityKgM3" DOUBLE PRECISION NOT NULL,
    "gasDensityKgM3" DOUBLE PRECISION NOT NULL,
    "gasGcvBMjM3" DOUBLE PRECISION NOT NULL,
    "gasGcvCMjM3" DOUBLE PRECISION NOT NULL,
    "gasNcvMjKg" DOUBLE PRECISION NOT NULL,
    "wobbeIndexB" DOUBLE PRECISION NOT NULL,
    "wobbeIndexC" DOUBLE PRECISION NOT NULL,
    "methaneNumberD" DOUBLE PRECISION NOT NULL,
    "methaneNumberE" DOUBLE PRECISION NOT NULL,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updatedAt" TIMESTAMP(3) NOT NULL,

    CONSTRAINT "LngProperty_pkey" PRIMARY KEY ("id")
);

-- CreateIndex
CREATE UNIQUE INDEX "Layer1TerminalMaster_terminalId_key" ON "Layer1TerminalMaster"("terminalId");

-- CreateIndex
CREATE UNIQUE INDEX "Layer1LngcCatalog_name_key" ON "Layer1LngcCatalog"("name");

-- CreateIndex
CREATE UNIQUE INDEX "Layer1JettyCatalogRow_dataset_section_seq_key" ON "Layer1JettyCatalogRow"("dataset", "section", "seq");

-- CreateIndex
CREATE UNIQUE INDEX "Layer1FsruVessel_fsruName_key" ON "Layer1FsruVessel"("fsruName");

-- CreateIndex
CREATE UNIQUE INDEX "Layer1FsuCandidate_candidateName_key" ON "Layer1FsuCandidate"("candidateName");

-- CreateIndex
CREATE INDEX "Layer1TrestleScenario_trestleLengthM_depthM_idx" ON "Layer1TrestleScenario"("trestleLengthM", "depthM");

-- CreateIndex
CREATE UNIQUE INDEX "Layer1WeatherRegionExtreme_kind_region_key" ON "Layer1WeatherRegionExtreme"("kind", "region");

-- CreateIndex
CREATE UNIQUE INDEX "LngProperty_terminalName_key" ON "LngProperty"("terminalName");
