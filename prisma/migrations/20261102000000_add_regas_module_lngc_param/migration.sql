ALTER TABLE "OruCapex" ADD COLUMN IF NOT EXISTS "capexIdr" DOUBLE PRECISION;
ALTER TABLE "OruCapex" ADD COLUMN IF NOT EXISTS "basisNote" TEXT;

CREATE TABLE IF NOT EXISTS "RegasModuleSpec" (
    "id" SERIAL NOT NULL,
    "module" TEXT NOT NULL,
    "pumpMinM3h" DOUBLE PRECISION NOT NULL,
    "pumpMaxM3h" DOUBLE PRECISION NOT NULL,
    "pumpPowerKw" DOUBLE PRECISION NOT NULL,
    "vaporizerCapacity" TEXT NOT NULL,
    "gensetKva" DOUBLE PRECISION,
    "gensetKw" DOUBLE PRECISION,
    "regasCapexIdr" DOUBLE PRECISION NOT NULL,
    "meteringCapacity" TEXT,
    "meteringGensetKw" DOUBLE PRECISION,
    "meteringCapexIdr" DOUBLE PRECISION NOT NULL,
    "basisYear" INTEGER NOT NULL DEFAULT 2025,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    CONSTRAINT "RegasModuleSpec_pkey" PRIMARY KEY ("id")
);
CREATE UNIQUE INDEX IF NOT EXISTS "RegasModuleSpec_module_key" ON "RegasModuleSpec"("module");

CREATE TABLE IF NOT EXISTS "LngcOperatingParam" (
    "id" SERIAL NOT NULL,
    "vesselName" TEXT NOT NULL,
    "tier" TEXT,
    "engineTypeImo" TEXT,
    "propulsion" TEXT,
    "mainPowerKw" DOUBLE PRECISION,
    "aeSeaKw" DOUBLE PRECISION,
    "aeManoeuvreKw" DOUBLE PRECISION,
    "aeBerthKw" DOUBLE PRECISION,
    "aeBasis" TEXT,
    "gasConsumptionTDay" DOUBLE PRECISION,
    "slipGCh4PerKwh" DOUBLE PRECISION,
    "ttwGhgGco2ePerMj" DOUBLE PRECISION,
    "fuelType" TEXT,
    "generatorKva" DOUBLE PRECISION,
    "generatorKw" DOUBLE PRECISION,
    "manoeuvreFuelTCall" DOUBLE PRECISION,
    "pilotMdoVoyageTDay" DOUBLE PRECISION,
    "pilotMdoBallastTDay" DOUBLE PRECISION,
    "maxTransferM3h" DOUBLE PRECISION,
    "manifoldHeightM" DOUBLE PRECISION,
    "mblKn" DOUBLE PRECISION,
    "borPctDay" DOUBLE PRECISION,
    "note" TEXT,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    CONSTRAINT "LngcOperatingParam_pkey" PRIMARY KEY ("id")
);
CREATE UNIQUE INDEX IF NOT EXISTS "LngcOperatingParam_vesselName_key" ON "LngcOperatingParam"("vesselName");
