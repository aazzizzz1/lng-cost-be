-- Batas gelombang & angin per kapal (VWRM transit + TOM per fase). Idempoten.
CREATE TABLE IF NOT EXISTS "VesselWeatherLimit" (
    "id" SERIAL NOT NULL,
    "vesselName" TEXT NOT NULL,
    "vesselId" INTEGER,
    "lngcClass" TEXT,
    "jettyProfile" TEXT,
    "sbsProfile" TEXT,
    "sbsProfileStatus" TEXT,
    "gmAssumedM" DOUBLE PRECISION,
    "lppUsedM" DOUBLE PRECISION,
    "rollPeriodS" DOUBLE PRECISION,
    "hsHeadM" DOUBLE PRECISION,
    "hsBeamM" DOUBLE PRECISION,
    "hsModelM" DOUBLE PRECISION,
    "windModelMs" DOUBLE PRECISION,
    "windModelKt" DOUBLE PRECISION,
    "beaufort" INTEGER,
    "imoIndicatorM" DOUBLE PRECISION,
    "vwrmProfile" TEXT,
    "vwrmHsAvoidM" DOUBLE PRECISION,
    "vwrmWindAvoidKt" DOUBLE PRECISION,
    "transitHsM" DOUBLE PRECISION,
    "transitWindKt" DOUBLE PRECISION,
    "fixdApproachHsM" DOUBLE PRECISION,
    "fixdApproachWindKt" DOUBLE PRECISION,
    "fixdBerthHsM" DOUBLE PRECISION,
    "fixdBerthWindKt" DOUBLE PRECISION,
    "fixdTpS" DOUBLE PRECISION,
    "fixdCurrentMs" DOUBLE PRECISION,
    "fixdStopWindKt" DOUBLE PRECISION,
    "fixdDepartWindKt" DOUBLE PRECISION,
    "sbsStartHsM" DOUBLE PRECISION,
    "sbsStartWindKt" DOUBLE PRECISION,
    "sbsStartTpS" DOUBLE PRECISION,
    "sbsStopHsM" DOUBLE PRECISION,
    "sbsStopWindKt" DOUBLE PRECISION,
    "sbsStopTpS" DOUBLE PRECISION,
    "sbsCurrentMs" DOUBLE PRECISION,
    "limitingFactor" TEXT,
    "note" TEXT,
    "source" TEXT NOT NULL DEFAULT 'XLSX_HS_MAX_LNGC_ENERGIS',
    "sourceRow" INTEGER,
    "updatedAt" TIMESTAMP(3) NOT NULL,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    CONSTRAINT "VesselWeatherLimit_pkey" PRIMARY KEY ("id")
);
CREATE UNIQUE INDEX IF NOT EXISTS "VesselWeatherLimit_vesselName_key" ON "VesselWeatherLimit"("vesselName");
CREATE UNIQUE INDEX IF NOT EXISTS "VesselWeatherLimit_vesselId_key" ON "VesselWeatherLimit"("vesselId");
DO $$ BEGIN
  ALTER TABLE "VesselWeatherLimit" ADD CONSTRAINT "VesselWeatherLimit_vesselId_fkey"
    FOREIGN KEY ("vesselId") REFERENCES "Vessel"("id") ON DELETE SET NULL ON UPDATE CASCADE;
EXCEPTION WHEN duplicate_object THEN NULL; END $$;
