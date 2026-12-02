#!/usr/bin/env bash
# Loads the weather grid binary COPY files (made by scripts/gridExport.sql) into PostgreSQL on this server.
#   bash scripts/gridImport.sh /home/sena/grid_export [--truncate]
# Env (optional): PGHOST=127.0.0.1 PGPORT=5432 PGUSER=costx PGDATABASE=hargasatuan PGPASSWORD=...  (password is asked if unset)
# Resumable: each loaded file leaves a marker ".done_<file>" in the folder; a failed file inserts nothing and is retried next run.
set -euo pipefail

DIR="${1:-}"
[ -d "$DIR" ] || { echo "Usage: bash scripts/gridImport.sh <folder with grid_*.bin> [--truncate]"; exit 1; }
export PGHOST="${PGHOST:-127.0.0.1}" PGPORT="${PGPORT:-5432}" PGUSER="${PGUSER:-costx}" PGDATABASE="${PGDATABASE:-hargasatuan}"
if [ -z "${PGPASSWORD:-}" ]; then read -r -s -p "Password PostgreSQL user $PGUSER: " PGPASSWORD; echo; export PGPASSWORD; fi

q() { psql -v ON_ERROR_STOP=1 -X -tA -c "$1"; }

echo "Server: $(q 'select version()' | cut -c1-60)"
FRAMES=$(q 'select count(*) from "WeatherGridFrame"')
CELLS=$(q 'select count(*) from "WeatherGridCell"')
echo "Sebelum: WeatherGridFrame=$FRAMES WeatherGridCell=$CELLS"
if [ "${2:-}" = "--truncate" ]; then
  q 'TRUNCATE "WeatherGridFrame","WeatherGridCell"' >/dev/null
  rm -f "$DIR"/.done_* 
  echo "Tabel dikosongkan"
elif [ "$FRAMES" != "0" ] && ! ls "$DIR"/.done_* >/dev/null 2>&1; then
  echo "WeatherGridFrame sudah berisi data. Jalankan ulang dengan --truncate jika ingin mengganti seluruh isinya."; exit 1
fi

load() { # file, copy-target
  local f="$1" target="$2" name; name=$(basename "$f")
  [ -f "$DIR/.done_$name" ] && { echo "skip   $name"; return; }
  local t0=$SECONDS
  psql -v ON_ERROR_STOP=1 -X -q -c "\\copy $target from '$f' with (format binary)"
  touch "$DIR/.done_$name"
  echo "loaded $name ($((SECONDS - t0))s)"
}

[ -f "$DIR/grid_cells.bin" ] || { echo "grid_cells.bin tidak ditemukan di $DIR"; exit 1; }
load "$DIR/grid_cells.bin" '"WeatherGridCell" ("idx","latitude","longitude")'
for f in $(ls "$DIR"/grid_frames_*.bin | sort); do
  load "$f" '"WeatherGridFrame" ("timestamp","kind","wave","wind","importedAt")'
done

echo "Sesudah:"
psql -X -c 'select kind, count(*), min(timestamp), max(timestamp) from "WeatherGridFrame" group by kind order by kind'
psql -X -c 'select count(*) as "WeatherGridCell" from "WeatherGridCell"'
echo "Selesai. Jika angka sesuai (±97.480 frame, 39.891 sel), hapus folder $DIR lalu: pm2 restart backend"
