-- CreateTable
CREATE TABLE "WeatherForecast3h" (
    "id" SERIAL NOT NULL,
    "region" TEXT NOT NULL,
    "timestamp" TIMESTAMP(3) NOT NULL,
    "latitude" DOUBLE PRECISION NOT NULL,
    "longitude" DOUBLE PRECISION NOT NULL,
    "waveHeight" DOUBLE PRECISION NOT NULL,
    "windSpeed" DOUBLE PRECISION NOT NULL,
    "importedAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updatedAt" TIMESTAMP(3) NOT NULL,

    CONSTRAINT "WeatherForecast3h_pkey" PRIMARY KEY ("id")
);

-- CreateIndex
CREATE UNIQUE INDEX "WeatherForecast3h_region_timestamp_key" ON "WeatherForecast3h"("region", "timestamp");

-- CreateIndex
CREATE INDEX "WeatherForecast3h_timestamp_idx" ON "WeatherForecast3h"("timestamp");