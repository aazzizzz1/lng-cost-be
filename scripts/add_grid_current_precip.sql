-- Tambah kolom arus + curah hujan ke frame grid (aman: additive, nullable, idempotent).
-- Dijalankan langsung tanpa shadow DB / tanpa memutar ulang migrasi lama yang sudah drift.
ALTER TABLE "WeatherGridFrame"
  ADD COLUMN IF NOT EXISTS "current" BYTEA,
  ADD COLUMN IF NOT EXISTS "precip"  BYTEA;

ALTER TABLE "WeatherGridFrameRegionalStaging"
  ADD COLUMN IF NOT EXISTS "current" BYTEA,
  ADD COLUMN IF NOT EXISTS "precip"  BYTEA;
