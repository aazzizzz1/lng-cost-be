# STEP 5 (local): builds the frontend and swaps it into the web root on the app server WITH a backup of the current files.
# Fill FeDir in deploy.config.ps1 first (the document root of https://engimate.pgnlng.co.id; find it with the commands in the instructions).
#   cd "C:\project\1. Energis\lng-cost-be"
#   powershell -ExecutionPolicy Bypass -File scripts\deploy\03-deploy-frontend.ps1
$ErrorActionPreference = 'Stop'
. "$PSScriptRoot\deploy.config.ps1"
if (-not $cfg.FeDir) { throw 'Isi FeDir di scripts\deploy\deploy.config.ps1 (document root frontend di server aplikasi).' }
$fe = (Resolve-Path "$PSScriptRoot\..\..\..\lng-cost-fe").Path
$app = "$($cfg.User)@$($cfg.AppHost)"
Set-Location $fe

Write-Host "== Build FE dengan REACT_APP_API=$($cfg.ApiUrl)"
$env:REACT_APP_API = $cfg.ApiUrl
$env:CI = 'false'
Exec { npm run build }
if (-not (Test-Path 'build\index.html')) { throw 'build\index.html tidak ada, build gagal' }

Write-Host '== Upload ke staging ~/deploy/fe_new'
Exec { ssh -p $cfg.AppSshPort $app 'rm -rf ~/deploy/fe_new && mkdir -p ~/deploy/fe_new' }
Exec { scp -C -P $cfg.AppSshPort -r build "${app}:~/deploy/fe_new/" }

# remote swap script (LF line endings): backup current web root, copy the new build over it, verify index.html
$sh = @"
set -euo pipefail
FE='$($cfg.FeDir)'
TS=`$(date +%Y%m%d%H%M)
test -d "`$FE" || { echo "FeDir `$FE tidak ada di server"; exit 1; }
cp -a "`$FE" "`$FE.bak.`$TS"
echo "Backup: `$FE.bak.`$TS"
cp -a ~/deploy/fe_new/build/. "`$FE"/
test -f "`$FE/index.html" || { echo "index.html tidak ada setelah copy"; exit 1; }
ls -la "`$FE" | head -15
"@
$tmp = Join-Path $env:TEMP 'fe_swap.sh'
[IO.File]::WriteAllText($tmp, ($sh -replace "`r`n", "`n"), (New-Object System.Text.UTF8Encoding($false)))
Exec { scp -P $cfg.AppSshPort $tmp "${app}:~/deploy/fe_swap.sh" }
Exec { ssh -p $cfg.AppSshPort $app 'bash ~/deploy/fe_swap.sh' }
Write-Host "`nSelesai. Buka https://engimate.pgnlng.co.id dan refresh keras (Ctrl+F5)."
