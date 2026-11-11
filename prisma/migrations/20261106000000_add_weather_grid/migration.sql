-- CreateTable
CREATE TABLE "WeatherGridFrame" (
    "timestamp" TIMESTAMP(3) NOT NULL,
    "kind" TEXT NOT NULL,
    "wave" BYTEA NOT NULL,
    "wind" BYTEA NOT NULL,
    "importedAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "WeatherGridFrame_pkey" PRIMARY KEY ("timestamp")
);

-- CreateTable
CREATE TABLE "WeatherGridCell" (
    "idx" INTEGER NOT NULL,
    "latitude" DOUBLE PRECISION NOT NULL,
    "longitude" DOUBLE PRECISION NOT NULL,

    CONSTRAINT "WeatherGridCell_pkey" PRIMARY KEY ("idx")
);

-- CreateIndex
CREATE INDEX "WeatherGridFrame_kind_timestamp_idx" ON "WeatherGridFrame"("kind", "timestamp");

-- CreateIndex
CREATE INDEX "WeatherGridCell_latitude_longitude_idx" ON "WeatherGridCell"("latitude", "longitude");
