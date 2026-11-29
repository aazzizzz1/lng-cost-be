ALTER TABLE "LngcOperatingParam"
  ADD COLUMN "vesselId" INTEGER,
  ADD COLUMN "sourceFile" TEXT,
  ADD COLUMN "sourceSheet" TEXT,
  ADD COLUMN "sourceRow" INTEGER;

CREATE UNIQUE INDEX "LngcOperatingParam_vesselId_key" ON "LngcOperatingParam"("vesselId");
ALTER TABLE "LngcOperatingParam"
  ADD CONSTRAINT "LngcOperatingParam_vesselId_fkey"
  FOREIGN KEY ("vesselId") REFERENCES "Vessel"("id") ON DELETE SET NULL ON UPDATE CASCADE;

WITH matches AS (
  SELECT p."id" AS parameter_id, v."id" AS vessel_id,
         COUNT(*) OVER (PARTITION BY p."id") AS vessels_per_parameter,
         COUNT(*) OVER (PARTITION BY v."id") AS parameters_per_vessel
  FROM "LngcOperatingParam" p
  JOIN "Vessel" v ON lower(trim(v."name")) = CASE lower(trim(p."vesselName"))
    WHEN 'shinju maru no. 2' THEN 'shinju maru'
    WHEN 'norgas innovation' THEN 'norgas'
    ELSE lower(trim(p."vesselName"))
  END
)
UPDATE "LngcOperatingParam" p SET "vesselId" = matches.vessel_id
FROM matches
WHERE p."id" = matches.parameter_id
  AND matches.vessels_per_parameter = 1
  AND matches.parameters_per_vessel = 1;
