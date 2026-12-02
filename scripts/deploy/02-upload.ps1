# STEP 2 (local): uploads the prepared files with scp. Only writes into ~/deploy on each server (plus data/sea_land.geojson on the app server if missing).
#   powershell -ExecutionPolicy Bypass -File scripts\deploy\02-upload.ps1        (add -SkipGrid if grid_export is already on the DB server)
param([switch]$SkipGrid)
$ErrorActionPreference = 'Stop'
. "$PSScriptRoot\deploy.config.ps1"
$be = (Resolve-Path "$PSScriptRoot\..\..").Path
Set-Location $be
$db = "$($cfg.User)@$($cfg.DbHost)"
$app = "$($cfg.User)@$($cfg.AppHost)"
foreach ($f in 'deploy_out\layered_config.sql', 'deploy_out\lngc_operating_param.json') { if (-not (Test-Path $f)) { throw "$f belum ada; jalankan 01-prepare-local.ps1" } }
if (-not $SkipGrid -and -not (Test-Path 'grid_export\grid_cells.bin')) { throw 'grid_export belum ada; jalankan 01-prepare-local.ps1' }

Write-Host "== Server database $($cfg.DbHost) (port $($cfg.DbSshPort))"
Exec { ssh -p $cfg.DbSshPort $db 'mkdir -p ~/deploy' }
Exec { scp -P $cfg.DbSshPort deploy_out\layered_config.sql scripts\gridImport.sh scripts\deploy\db-server-217.sh "${db}:~/deploy/" }
if (-not $SkipGrid) { Exec { scp -C -P $cfg.DbSshPort -r grid_export "${db}:~/deploy/" } }

Write-Host "== Server aplikasi $($cfg.AppHost) (port $($cfg.AppSshPort))"
Exec { ssh -p $cfg.AppSshPort $app 'mkdir -p ~/deploy' }
Exec { scp -P $cfg.AppSshPort deploy_out\lngc_operating_param.json scripts\deploy\app-server-241.sh "${app}:~/deploy/" }
ssh -p $cfg.AppSshPort $app "test -f '$($cfg.AppDir)/data/sea_land.geojson'"
if ($LASTEXITCODE -ne 0) {
  Write-Host 'data/sea_land.geojson belum ada di server aplikasi, mengirim (145 MB)...'
  Exec { scp -C -P $cfg.AppSshPort data\sea_land.geojson "${app}:$($cfg.AppDir)/data/" }
}
Write-Host "`nSelesai. Berikutnya di server database: bash ~/deploy/db-server-217.sh, lalu di server aplikasi: bash ~/deploy/app-server-241.sh"
