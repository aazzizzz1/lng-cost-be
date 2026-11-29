-- DropTable
DROP TABLE IF EXISTS "LayeredSupplyChainConfig";

-- DropTable
DROP TABLE IF EXISTS "LNGEngineeringReference";

-- CreateTable
CREATE TABLE "SupplyChainSourceFile" (
    "id" SERIAL NOT NULL,
    "fileName" TEXT NOT NULL,
    "sha256" TEXT NOT NULL,
    "sheetCount" INTEGER NOT NULL,
    "excelErrorCells" INTEGER NOT NULL DEFAULT 0,
    "missingFormulaResults" INTEGER NOT NULL DEFAULT 0,
    "importedAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "SupplyChainSourceFile_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "SupplyChainDataVersion" (
    "id" INTEGER NOT NULL DEFAULT 1,
    "version" INTEGER NOT NULL DEFAULT 1,
    "seededAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "note" TEXT,

    CONSTRAINT "SupplyChainDataVersion_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "ModelParameter" (
    "id" SERIAL NOT NULL,
    "group" TEXT NOT NULL,
    "key" TEXT NOT NULL,
    "valueNum" DOUBLE PRECISION,
    "valueText" TEXT,
    "unit" TEXT,
    "basis" TEXT,
    "source" TEXT,

    CONSTRAINT "ModelParameter_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "SiteCondition" (
    "code" TEXT NOT NULL,
    "name" TEXT NOT NULL,
    "lngcClass" TEXT NOT NULL,
    "fsruClass" TEXT NOT NULL,
    "windKt" DOUBLE PRECISION NOT NULL,
    "hsM" DOUBLE PRECISION NOT NULL,
    "currentKt" DOUBLE PRECISION NOT NULL,
    "tideM" DOUBLE PRECISION NOT NULL,
    "lengthM" DOUBLE PRECISION NOT NULL,
    "depthM" DOUBLE PRECISION NOT NULL,
    "exposureClass" INTEGER NOT NULL,
    "geotechClass" INTEGER NOT NULL,
    "jettyCapexFactor" DOUBLE PRECISION NOT NULL,
    "jettyOpexFactor" DOUBLE PRECISION NOT NULL,
    "trestleScenario" TEXT NOT NULL,
    "fsruWindKt" DOUBLE PRECISION,
    "fsruHsM" DOUBLE PRECISION,
    "fsruCurrentKt" DOUBLE PRECISION,
    "fsruTideM" DOUBLE PRECISION,
    "fsruLengthM" DOUBLE PRECISION,
    "fsruDepthM" DOUBLE PRECISION,
    "source" TEXT,

    CONSTRAINT "SiteCondition_pkey" PRIMARY KEY ("code")
);

-- CreateTable
CREATE TABLE "TrestleScenarioFactor" (
    "code" TEXT NOT NULL,
    "capexFactor" DOUBLE PRECISION NOT NULL,
    "opexFactor" DOUBLE PRECISION NOT NULL,
    "extraPileM" DOUBLE PRECISION NOT NULL,
    "source" TEXT,

    CONSTRAINT "TrestleScenarioFactor_pkey" PRIMARY KEY ("code")
);

-- CreateTable
CREATE TABLE "JettyLngcCostBand" (
    "type" TEXT NOT NULL,
    "minCapacityM3" DOUBLE PRECISION NOT NULL,
    "maxCapacityM3" DOUBLE PRECISION NOT NULL,
    "concept" TEXT,
    "status" TEXT,
    "capexUsd" DOUBLE PRECISION NOT NULL,
    "basis" TEXT,
    "source" TEXT,

    CONSTRAINT "JettyLngcCostBand_pkey" PRIMARY KEY ("type")
);

-- CreateTable
CREATE TABLE "FsruModuleCost" (
    "sizeClass" TEXT NOT NULL,
    "minStorageM3" DOUBLE PRECISION NOT NULL,
    "maxStorageM3" DOUBLE PRECISION NOT NULL,
    "capexUsd" DOUBLE PRECISION NOT NULL,
    "primaryBenchmark" TEXT,
    "topologySignal" TEXT,
    "confidence" TEXT,
    "source" TEXT,

    CONSTRAINT "FsruModuleCost_pkey" PRIMARY KEY ("sizeClass")
);

-- CreateTable
CREATE TABLE "FsruAsset" (
    "id" SERIAL NOT NULL,
    "assetId" TEXT,
    "name" TEXT NOT NULL,
    "status" TEXT,
    "selectionRole" TEXT,
    "storageM3" DOUBLE PRECISION NOT NULL,
    "sendoutMmscfd" DOUBLE PRECISION,
    "draftM" DOUBLE PRECISION,
    "draftScreeningProxyM" DOUBLE PRECISION,
    "assetCapexValueM" DOUBLE PRECISION,
    "currency" TEXT,
    "capexBasis" TEXT,
    "preferredCapex2022UsdM" DOUBLE PRECISION,
    "preferredOpex2022UsdDay" DOUBLE PRECISION,
    "tcLow2022UsdDay" DOUBLE PRECISION,
    "tcBase2022UsdDay" DOUBLE PRECISION,
    "tcHigh2022UsdDay" DOUBLE PRECISION,
    "governingSourceIds" TEXT,
    "lastVerified" TEXT,
    "sourceFile" TEXT NOT NULL,
    "sourceSheet" TEXT NOT NULL,
    "sourceRow" INTEGER NOT NULL,

    CONSTRAINT "FsruAsset_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "FsuCandidate" (
    "id" SERIAL NOT NULL,
    "name" TEXT NOT NULL,
    "segment" TEXT,
    "storageM3" DOUBLE PRECISION NOT NULL,
    "builtYear" INTEGER,
    "propulsion" TEXT,
    "totalCapexUsdM" DOUBLE PRECISION NOT NULL,
    "annualOpexUsdM" DOUBLE PRECISION,
    "readyYear" DOUBLE PRECISION,
    "scheduleGate" TEXT,
    "costLowUsdM" DOUBLE PRECISION,
    "costHighUsdM" DOUBLE PRECISION,
    "caution" TEXT,
    "sourceFile" TEXT NOT NULL,
    "sourceSheet" TEXT NOT NULL,
    "sourceRow" INTEGER NOT NULL,

    CONSTRAINT "FsuCandidate_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "TrestleScenarioCapex" (
    "id" SERIAL NOT NULL,
    "level" TEXT NOT NULL,
    "siteCondition" TEXT,
    "depthM" DOUBLE PRECISION NOT NULL,
    "lengthM" DOUBLE PRECISION NOT NULL,
    "engineScenario" TEXT,
    "slopeDeg" DOUBLE PRECISION,
    "trestleFunction" TEXT,
    "pileType" TEXT,
    "pipelineFunction" TEXT,
    "diameterInch" DOUBLE PRECISION,
    "upperUsd" DOUBLE PRECISION,
    "pilingUsd" DOUBLE PRECISION,
    "substructureUsd" DOUBLE PRECISION,
    "totalTrestleUsd" DOUBLE PRECISION NOT NULL,
    "totalPipelineUsd" DOUBLE PRECISION NOT NULL,
    "totalUsd" DOUBLE PRECISION NOT NULL,
    "pilePenetrationM" DOUBLE PRECISION,
    "installedPileM" DOUBLE PRECISION,
    "sourceFile" TEXT NOT NULL,
    "sourceSheet" TEXT NOT NULL,
    "sourceRow" INTEGER NOT NULL,

    CONSTRAINT "TrestleScenarioCapex_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "SiteSensitivity" (
    "id" SERIAL NOT NULL,
    "assetType" TEXT NOT NULL,
    "assetName" TEXT NOT NULL,
    "level" TEXT NOT NULL,
    "description" TEXT,
    "typicalDesign" TEXT,
    "jettyCapexUsdM" DOUBLE PRECISION,
    "trestleCapexUsdM" DOUBLE PRECISION,
    "totalCapexUsdM" DOUBLE PRECISION,
    "opexUsdMPerYear" DOUBLE PRECISION,
    "gate" TEXT,
    "sourceFile" TEXT NOT NULL,
    "sourceSheet" TEXT NOT NULL,
    "sourceRow" INTEGER NOT NULL,

    CONSTRAINT "SiteSensitivity_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "ReceivingConfig" (
    "code" TEXT NOT NULL,
    "name" TEXT NOT NULL,
    "receiver" TEXT NOT NULL,
    "access" TEXT NOT NULL,
    "hasTank" BOOLEAN NOT NULL,
    "regas" TEXT NOT NULL,
    "sortOrder" INTEGER NOT NULL,
    "components" TEXT[],

    CONSTRAINT "ReceivingConfig_pkey" PRIMARY KEY ("code")
);

-- CreateTable
CREATE TABLE "RegasPumpCapex" (
    "capacityMmscfd" DOUBLE PRECISION NOT NULL,
    "oruIdr" DOUBLE PRECISION NOT NULL,
    "orfIdr" DOUBLE PRECISION NOT NULL,
    "regasPumpIdr" DOUBLE PRECISION NOT NULL,
    "extrapolated" BOOLEAN,
    "negative" BOOLEAN,
    "sourceFile" TEXT NOT NULL,
    "sourceSheet" TEXT NOT NULL,
    "sourceRow" INTEGER NOT NULL,

    CONSTRAINT "RegasPumpCapex_pkey" PRIMARY KEY ("capacityMmscfd")
);

-- CreateIndex
CREATE UNIQUE INDEX "SupplyChainSourceFile_fileName_key" ON "SupplyChainSourceFile"("fileName");

-- CreateIndex
CREATE UNIQUE INDEX "ModelParameter_group_key_key" ON "ModelParameter"("group", "key");

-- CreateIndex
CREATE UNIQUE INDEX "FsruAsset_assetId_key" ON "FsruAsset"("assetId");

-- CreateIndex
CREATE UNIQUE INDEX "FsruAsset_name_key" ON "FsruAsset"("name");

-- CreateIndex
CREATE INDEX "FsruAsset_storageM3_idx" ON "FsruAsset"("storageM3");

-- CreateIndex
CREATE UNIQUE INDEX "FsuCandidate_name_key" ON "FsuCandidate"("name");

-- CreateIndex
CREATE INDEX "FsuCandidate_storageM3_idx" ON "FsuCandidate"("storageM3");

-- CreateIndex
CREATE INDEX "TrestleScenarioCapex_level_depthM_lengthM_idx" ON "TrestleScenarioCapex"("level", "depthM", "lengthM");

-- CreateIndex
CREATE INDEX "SiteSensitivity_assetType_assetName_level_idx" ON "SiteSensitivity"("assetType", "assetName", "level");

-- CreateIndex
CREATE UNIQUE INDEX "SiteSensitivity_sourceSheet_sourceRow_level_key" ON "SiteSensitivity"("sourceSheet", "sourceRow", "level");
