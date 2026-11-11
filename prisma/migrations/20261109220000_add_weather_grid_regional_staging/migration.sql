CREATE TABLE "WeatherGridFrameRegionalStaging" (
    "timestamp" TIMESTAMP(3) NOT NULL,
    "kind" TEXT NOT NULL,
    "wave" BYTEA NOT NULL,
    "wind" BYTEA NOT NULL,
    "importedAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    CONSTRAINT "WeatherGridFrameRegionalStaging_pkey" PRIMARY KEY ("timestamp")
);

CREATE INDEX "WeatherGridFrameRegionalStaging_kind_timestamp_idx"
    ON "WeatherGridFrameRegionalStaging"("kind", "timestamp");

CREATE TABLE "WeatherGridCellRegionalStaging" (
    "idx" INTEGER NOT NULL,
    "latitude" DOUBLE PRECISION NOT NULL,
    "longitude" DOUBLE PRECISION NOT NULL,
    CONSTRAINT "WeatherGridCellRegionalStaging_pkey" PRIMARY KEY ("idx")
);

CREATE INDEX "WeatherGridCellRegionalStaging_latitude_longitude_idx"
    ON "WeatherGridCellRegionalStaging"("latitude", "longitude");
