# STEP 1 (local): prepares everything that goes to the servers. Changes nothing on any server.
#   cd "C:\project\1. Energis\lng-cost-be"
#   powershell -ExecutionPolicy Bypass -File scripts\deploy\01-prepare-local.ps1          (add -SkipGrid to reuse an existing grid_export folder)
param([switch]$SkipGrid)
$ErrorActionPreference = 'Stop'
. "$PSScriptRoot\deploy.config.ps1"
$be = (Resolve-Path "$PSScriptRoot\..\..").Path
Set-Location $be
foreach ($t in 'psql', 'pg_dump', 'node') { if (-not (Get-Command $t -ErrorAction SilentlyContinue)) { throw "$t tidak ditemukan di PATH" } }
if (-not $env:PGPASSWORD) {
  $sec = Read-Host "Password PostgreSQL lokal ($($cfg.LocalPgUser))" -AsSecureString
  $env:PGPASSWORD = [Runtime.InteropServices.Marshal]::PtrToStringAuto([Runtime.InteropServices.Marshal]::SecureStringToBSTR($sec))
}
$env:PGCLIENTENCODING = 'UTF8'
$utf8 = New-Object System.Text.UTF8Encoding($false)
New-Item -ItemType Directory -Force deploy_out | Out-Null

# 1) Layered configuration tables -> one SQL file that psql runs in a single transaction (TRUNCATE + INSERT; nothing changes if anything fails)
$tables = 'SupplyChainDataVersion', 'SupplyChainSourceFile', 'SiteCondition', 'TrestleScenarioFactor', 'JettyLngcCostBand', 'FsruModuleCost',
  'FsruAsset', 'FsuCandidate', 'ReceivingConfig', 'CapexCurvePoint', 'ModelParameter', 'RegasPumpCapex', 'FsruConversionOption', 'OruModuleCombo', 'RegasModuleSpec'
[IO.File]::WriteAllText((Join-Path $be 'deploy_out\tables_config.txt'), (($tables | ForEach-Object { "include table `"$_`"" }) -join "`n") + "`n", $utf8)
Write-Host '[1/3] Dump tabel konfigurasi layered...'
Exec { pg_dump -h localhost -U $cfg.LocalPgUser --data-only --column-inserts --filter=deploy_out\tables_config.txt -f deploy_out\layered_config.raw.sql $cfg.LocalDb }
$raw = [IO.File]::ReadAllText((Join-Path $be 'deploy_out\layered_config.raw.sql'), $utf8)
$raw = $raw -replace '(?m)^SET transaction_timeout = 0;\r?\n', ''
foreach ($t in $tables) {
  $n = ([regex]::Matches($raw, "INSERT INTO public\.`"$t`" ")).Count
  Write-Host ("      {0,-26} {1} baris" -f $t, $n)
}
$truncate = 'TRUNCATE ' + (($tables | ForEach-Object { "`"$_`"" }) -join ', ') + ";`n"
[IO.File]::WriteAllText((Join-Path $be 'deploy_out\layered_config.sql'), "-- layered config (run with: psql -1 -v ON_ERROR_STOP=1 -f layered_config.sql)`n" + $truncate + $raw, $utf8)
Remove-Item deploy_out\layered_config.raw.sql

# 2) Vessel operating parameters (mapped by vessel name on import)
Write-Host '[2/3] Export LngcOperatingParam...'
Exec { node scripts/syncLngcOperatingParam.js export deploy_out/lngc_operating_param.json }

# 3) Weather grid (binary COPY files)
if ($SkipGrid) { Write-Host '[3/3] Grid dilewati (-SkipGrid)' }
else {
  Write-Host '[3/3] Export grid cuaca ke grid_export\ (+-9.5 GB, beberapa menit)...'
  New-Item -ItemType Directory -Force grid_export | Out-Null
  Exec { psql -h localhost -U $cfg.LocalPgUser -d $cfg.LocalDb -v ON_ERROR_STOP=1 -q -f scripts/gridExport.sql }
}
$gb = [math]::Round(((Get-ChildItem grid_export -ErrorAction SilentlyContinue | Measure-Object Length -Sum).Sum) / 1GB, 2)
Write-Host "`nSelesai. grid_export: $gb GB. Lanjut: scripts\deploy\02-upload.ps1"
