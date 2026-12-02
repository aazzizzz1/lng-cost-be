#!/usr/bin/env bash
# STEP 3 (run on the DATABASE server 217): backup, layered config (one transaction), weather grid.
#   bash ~/deploy/db-server-217.sh              (SKIP_GRID=1 bash ... to skip the grid)
set -euo pipefail
D="$HOME/deploy"
export PGHOST="${PGHOST:-127.0.0.1}" PGPORT="${PGPORT:-5432}" PGUSER="${PGUSER:-costx}" PGDATABASE="${PGDATABASE:-hargasatuan}"
if [ -z "${PGPASSWORD:-}" ]; then read -r -s -p "Password PostgreSQL user $PGUSER: " PGPASSWORD; echo; export PGPASSWORD; fi

[ -f "$D/layered_config.sql" ] || { echo "layered_config.sql tidak ada di $D"; exit 1; }
GRID="$D/grid_export"; [ -d "$GRID" ] || GRID="$HOME/grid_export"
if [ "${SKIP_GRID:-0}" != "1" ] && [ ! -f "$GRID/grid_cells.bin" ]; then
  echo "Folder grid tidak ditemukan ($D/grid_export atau $HOME/grid_export). Kirim dulu dari lokal: scripts\\deploy\\02-upload.ps1 (tanpa -SkipGrid)."
  echo "Tidak ada yang diubah. Untuk hanya memuat konfigurasi: SKIP_GRID=1 bash $0"
  exit 1
fi
echo "Database: $PGDATABASE di $PGHOST ($(psql -X -tA -c 'select version()' | cut -c1-40))"
echo "Yang akan dilakukan: (1) backup tabel konfigurasi, (2) ganti isi 15 tabel konfigurasi layered (lewati dengan SKIP_CONFIG=1), (3) ganti isi WeatherGridFrame/WeatherGridCell dari $GRID (lewati dengan SKIP_GRID=1)"
read -r -p "Ketik YA untuk lanjut: " ans; [ "$ans" = "YA" ] || { echo "Dibatalkan"; exit 1; }

if [ "${SKIP_CONFIG:-0}" = "1" ]; then echo "== 1-2. Konfigurasi dilewati (SKIP_CONFIG=1)"; else
echo "== 1. Backup tabel konfigurasi -> $D/backup_config_$(date +%Y%m%d%H%M).dump"
pg_dump -Fc --data-only -f "$D/backup_config_$(date +%Y%m%d%H%M).dump" \
  -t '"SupplyChainDataVersion"' -t '"SupplyChainSourceFile"' -t '"SiteCondition"' -t '"TrestleScenarioFactor"' -t '"JettyLngcCostBand"' \
  -t '"FsruModuleCost"' -t '"FsruAsset"' -t '"FsuCandidate"' -t '"ReceivingConfig"' -t '"CapexCurvePoint"' -t '"ModelParameter"' \
  -t '"RegasPumpCapex"' -t '"FsruConversionOption"' -t '"OruModuleCombo"' -t '"RegasModuleSpec"' "$PGDATABASE"

echo "== 2. Tabel konfigurasi layered (satu transaksi: gagal = tidak ada yang berubah)"
psql -X -1 -v ON_ERROR_STOP=1 -q -o /dev/null -f "$D/layered_config.sql"
for t in SupplyChainDataVersion SiteCondition ModelParameter ReceivingConfig CapexCurvePoint FsruAsset; do
  printf '   %-24s %s baris\n' "$t" "$(psql -X -tA -c "select count(*) from \"$t\"")"
done
fi

if [ "${SKIP_GRID:-0}" = "1" ]; then echo "== 3. Grid dilewati (SKIP_GRID=1)"; exit 0; fi
echo "== 3. Grid cuaca"
bash "$D/gridImport.sh" "$GRID" --truncate
echo "Selesai di server database. Hapus $GRID setelah angka grid benar (jangan dihapus sebelum itu), lalu jalankan app-server-241.sh di server aplikasi."
