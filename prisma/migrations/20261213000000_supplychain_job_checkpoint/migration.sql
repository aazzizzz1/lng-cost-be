-- Checkpoint job supply chain (resume run multi-kapal / hub-spoke setelah backend restart)
CREATE TABLE "SupplyChainJobCheckpoint" (
    "id" SERIAL NOT NULL,
    "runKey" TEXT NOT NULL,
    "method" TEXT NOT NULL,
    "numVessels" INTEGER NOT NULL DEFAULT 1,
    "status" TEXT NOT NULL DEFAULT 'running',
    "stage" TEXT NOT NULL DEFAULT 'init',
    "percent" INTEGER NOT NULL DEFAULT 0,
    "message" TEXT,
    "detail" TEXT,
    "totalPartitions" TEXT NOT NULL DEFAULT '0',
    "processedPartitions" TEXT NOT NULL DEFAULT '0',
    "checkpointPayload" JSONB,
    "errorDetail" TEXT,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updatedAt" TIMESTAMP(3) NOT NULL,

    CONSTRAINT "SupplyChainJobCheckpoint_pkey" PRIMARY KEY ("id")
);

CREATE UNIQUE INDEX "SupplyChainJobCheckpoint_runKey_key" ON "SupplyChainJobCheckpoint"("runKey");
