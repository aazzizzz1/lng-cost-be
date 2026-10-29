ALTER TABLE "Vessel"
ADD COLUMN "eligibleForOptimization" BOOLEAN NOT NULL DEFAULT true;

CREATE TABLE "LNGEngineeringReference" (
    "id" TEXT NOT NULL,
    "dataset" TEXT NOT NULL,
    "recordKey" TEXT NOT NULL,
    "name" TEXT,
    "capacityM3" DOUBLE PRECISION,
    "sourceFile" TEXT NOT NULL,
    "sourceSheet" TEXT NOT NULL,
    "sourceRow" INTEGER NOT NULL,
    "data" JSONB NOT NULL,
    "importedAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "LNGEngineeringReference_pkey" PRIMARY KEY ("id")
);

CREATE UNIQUE INDEX "LNGEngineeringReference_dataset_recordKey_key"
ON "LNGEngineeringReference"("dataset", "recordKey");

CREATE INDEX "LNGEngineeringReference_dataset_name_idx"
ON "LNGEngineeringReference"("dataset", "name");

CREATE INDEX "LNGEngineeringReference_sourceFile_sourceSheet_idx"
ON "LNGEngineeringReference"("sourceFile", "sourceSheet");
