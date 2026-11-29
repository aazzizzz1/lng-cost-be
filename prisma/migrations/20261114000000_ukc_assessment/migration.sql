CREATE TABLE "UkcAssessment" (
    "id" SERIAL NOT NULL,
    "userId" INTEGER NOT NULL,
    "locationId" INTEGER NOT NULL,
    "vesselId" INTEGER NOT NULL,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "observationTime" TIMESTAMP(3) NOT NULL,
    "datum" TEXT NOT NULL,
    "bottomType" TEXT NOT NULL,
    "depthSource" TEXT NOT NULL,
    "waterSource" TEXT NOT NULL,
    "vesselSource" TEXT NOT NULL,
    "allowanceSource" TEXT NOT NULL,
    "bottomSource" TEXT NOT NULL,
    "datumConfirmed" BOOLEAN NOT NULL,
    "allowancesSeparate" BOOLEAN NOT NULL,
    "chartDepthM" DOUBLE PRECISION NOT NULL,
    "waterLevelM" DOUBLE PRECISION NOT NULL,
    "actualDraftM" DOUBLE PRECISION NOT NULL,
    "squatM" DOUBLE PRECISION NOT NULL,
    "motionM" DOUBLE PRECISION NOT NULL,
    "otherAllowanceM" DOUBLE PRECISION NOT NULL,
    "uncertaintyM" DOUBLE PRECISION NOT NULL,
    "minimumUkcM" DOUBLE PRECISION NOT NULL,
    "bottomAllowanceM" DOUBLE PRECISION NOT NULL,
    "availableUkcM" DOUBLE PRECISION NOT NULL,
    "requiredUkcM" DOUBLE PRECISION NOT NULL,
    "marginM" DOUBLE PRECISION NOT NULL,
    "result" TEXT NOT NULL,
    CONSTRAINT "UkcAssessment_pkey" PRIMARY KEY ("id")
);
CREATE INDEX "UkcAssessment_userId_createdAt_idx" ON "UkcAssessment"("userId", "createdAt");
ALTER TABLE "UkcAssessment" ADD CONSTRAINT "UkcAssessment_userId_fkey" FOREIGN KEY ("userId") REFERENCES "User"("id") ON DELETE RESTRICT ON UPDATE CASCADE;
ALTER TABLE "UkcAssessment" ADD CONSTRAINT "UkcAssessment_locationId_fkey" FOREIGN KEY ("locationId") REFERENCES "Location"("id") ON DELETE RESTRICT ON UPDATE CASCADE;
ALTER TABLE "UkcAssessment" ADD CONSTRAINT "UkcAssessment_vesselId_fkey" FOREIGN KEY ("vesselId") REFERENCES "Vessel"("id") ON DELETE RESTRICT ON UPDATE CASCADE;
