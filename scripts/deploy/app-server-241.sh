#!/usr/bin/env bash
# STEP 4 (run on the APPLICATION server 241): update code, migration, seeds, restart.
#   bash ~/deploy/app-server-241.sh
# Run AFTER db-server-217.sh. Stops at the first error (set -e); nothing here deletes code or data except the SupplyChainRun result cache.
set -euo pipefail
APP="${APP:-/var/www/html/engimate/backend}"
PM2_NAME="${PM2_NAME:-backend}"
cd "$APP"

echo "== 1. Kode (git pull --ff-only)"
git pull --ff-only
npm install --no-audit --no-fund

echo "== 2. Migration + Prisma client"
npx prisma migrate deploy
npx prisma generate

echo "== 3. Seed data Layer 1 (idempotent; sumber: prisma/seedData/layer1/*.json)"
node prisma/seedLayer1.js

echo "== 3b. Seed supply chain + Layer 2 (idempotent; sumber: prisma/seedData/lngSupplychain/*.json, tanpa Excel)"
node prisma/seedLngSupplychain.js

echo "== 4. Parameter operasi kapal (LngcOperatingParam, dipetakan lewat nama kapal)"
if [ -f "$HOME/deploy/lngc_operating_param.json" ]; then
  node scripts/syncLngcOperatingParam.js import "$HOME/deploy/lngc_operating_param.json"
else
  echo "   (lngc_operating_param.json tidak ada, dilewati)"
fi

echo "== 5. Verifikasi data Layer 1"
node scripts/verifyLayer1ReferenceData.js

echo "== 6. .env: WEATHER_GRID_DIR dinonaktifkan (tile membaca grid dari database)"
if grep -q '^WEATHER_GRID_DIR=' .env; then
  cp .env ".env.bak.$(date +%Y%m%d%H%M)"
  sed -i 's/^WEATHER_GRID_DIR=/# WEATHER_GRID_DIR=/' .env
  echo "   dinonaktifkan (backup .env.bak.* dibuat)"
else
  echo "   sudah tidak aktif"
fi

echo "== 7. Hapus cache hasil run lama (tabel SupplyChainRun; cache rute tetap)"
node -e 'const p=require("./config/db");p.supplyChainRun.deleteMany().then(r=>{console.log("   SupplyChainRun dihapus:",r.count);return p.$disconnect()})'

echo "== 8. Restart $PM2_NAME"
pm2 restart "$PM2_NAME"
sleep 5
pm2 logs "$PM2_NAME" --lines 40 --nostream
echo "Selesai. Tunggu +-2 menit sampai log menampilkan '[Layer1 ReferenceData] loaded from PostgreSQL', lalu uji aplikasi."
