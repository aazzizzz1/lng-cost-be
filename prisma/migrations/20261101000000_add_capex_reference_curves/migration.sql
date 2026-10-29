CREATE TABLE IF NOT EXISTS "CapexCurvePoint" (
    "id" SERIAL NOT NULL,
    "dataset" TEXT NOT NULL,
    "series" TEXT NOT NULL DEFAULT 'primary',
    "label" TEXT NOT NULL DEFAULT '',
    "x" DOUBLE PRECISION NOT NULL,
    "xUnit" TEXT NOT NULL,
    "y" DOUBLE PRECISION NOT NULL,
    "yUnit" TEXT NOT NULL,
    "basisYear" INTEGER NOT NULL,
    "note" TEXT,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    CONSTRAINT "CapexCurvePoint_pkey" PRIMARY KEY ("id")
);
CREATE UNIQUE INDEX IF NOT EXISTS "CapexCurvePoint_dataset_series_x_label_key" ON "CapexCurvePoint"("dataset", "series", "x", "label");
CREATE INDEX IF NOT EXISTS "CapexCurvePoint_dataset_series_idx" ON "CapexCurvePoint"("dataset", "series");

CREATE TABLE IF NOT EXISTS "OruModuleCombo" (
    "id" SERIAL NOT NULL,
    "capacityMmscfd" DOUBLE PRECISION NOT NULL,
    "moduleSet" TEXT NOT NULL,
    "vaporizer" TEXT NOT NULL,
    "pumpPower" TEXT NOT NULL,
    "totalPumps" INTEGER NOT NULL,
    "totalPowerKw" DOUBLE PRECISION NOT NULL,
    "capexIdr" DOUBLE PRECISION NOT NULL,
    "basisYear" INTEGER NOT NULL DEFAULT 2025,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    CONSTRAINT "OruModuleCombo_pkey" PRIMARY KEY ("id")
);
CREATE UNIQUE INDEX IF NOT EXISTS "OruModuleCombo_capacityMmscfd_key" ON "OruModuleCombo"("capacityMmscfd");

CREATE TABLE IF NOT EXISTS "FsruConversionOption" (
    "id" SERIAL NOT NULL,
    "capacityM3" DOUBLE PRECISION NOT NULL,
    "regasMmscfd" DOUBLE PRECISION NOT NULL,
    "configuration" TEXT NOT NULL,
    "totalVessels" INTEGER NOT NULL,
    "capexIdrRaw" DOUBLE PRECISION NOT NULL,
    "linearIdr" DOUBLE PRECISION NOT NULL,
    "poly2Idr" DOUBLE PRECISION NOT NULL,
    "poly3Idr" DOUBLE PRECISION NOT NULL,
    "separateIdr" DOUBLE PRECISION NOT NULL,
    "basisYear" INTEGER NOT NULL DEFAULT 2025,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    CONSTRAINT "FsruConversionOption_pkey" PRIMARY KEY ("id")
);
CREATE UNIQUE INDEX IF NOT EXISTS "FsruConversionOption_capacityM3_key" ON "FsruConversionOption"("capacityM3");
