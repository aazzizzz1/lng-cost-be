/**
 * Derives the Layer 1 coastal-weather grid extremes (all-time + calendar-month max Hs / wind per cell)
 * from the WeatherGridFrame history frames in PostgreSQL and compares them with the Code Layer 1 JSON
 * (weather_grid_monthly_extremes_39k.json) to show whether the DB can replace the static file.
 *
 * node scripts/deriveLayer1WeatherFromFrames.js [--cutoff=2026-06-01] [--write] [--out=path]
 */
const path = require('path');
const fs = require('fs');
const { Client } = require('pg');
require('dotenv').config({ path: path.join(__dirname, '..', '.env') });

const arg = (n, d) => (process.argv.find((a) => a.startsWith(`--${n}=`)) || '').split('=')[1] || d;
const CUTOFF = arg('cutoff', '2026-06-01');
const JSON_PATH = arg('json', path.join(__dirname, '..', 'prisma', 'seedData', 'layer1', 'weather', 'weather_grid_monthly_extremes_39k.json'));
const BATCH = 400;

(async () => {
  const c = new Client({ connectionString: process.env.DATABASE_URL.split('?')[0] });
  await c.connect();
  const nCells = (await c.query('select count(*)::int n from "WeatherGridCell"')).rows[0].n;
  const total = (await c.query(`select count(*)::int n from "WeatherGridFrame" where kind='history' and timestamp < $1`, [CUTOFF])).rows[0].n;
  console.log(`cells=${nCells} history frames before ${CUTOFF}: ${total}`);

  const allHs = new Float64Array(nCells).fill(-1), allWind = new Float64Array(nCells).fill(-1);
  const dateHs = new Array(nCells).fill(null), dateWind = new Array(nCells).fill(null);
  const mHs = Array.from({ length: 13 }, () => new Float64Array(nCells).fill(-1));
  const mWind = Array.from({ length: 13 }, () => new Float64Array(nCells).fill(-1));

  let last = '0001-01-01 00:00:00', done = 0;
  const t0 = Date.now();
  for (;;) {
    const r = await c.query(
      `select timestamp::text ts, wave, wind from "WeatherGridFrame" where kind='history' and timestamp > $1::timestamp and timestamp < $2::timestamp order by timestamp limit ${BATCH}`,
      [last, CUTOFF],
    );
    if (!r.rows.length) break;
    for (const row of r.rows) {
      const month = Number(row.ts.slice(5, 7));
      const w = new Int16Array(row.wave.buffer.slice(row.wave.byteOffset, row.wave.byteOffset + row.wave.length));
      const s = new Int16Array(row.wind.buffer.slice(row.wind.byteOffset, row.wind.byteOffset + row.wind.length));
      for (let i = 0; i < nCells; i++) {
        const hv = w[i];
        if (hv !== -32768) {
          if (hv > allHs[i]) { allHs[i] = hv; dateHs[i] = row.ts.slice(0, 16); }
          if (hv > mHs[month][i]) mHs[month][i] = hv;
        }
        const wv = s[i];
        if (wv !== -32768) {
          if (wv > allWind[i]) { allWind[i] = wv; dateWind[i] = row.ts.slice(0, 16); }
          if (wv > mWind[month][i]) mWind[month][i] = wv;
        }
      }
      last = row.ts;
    }
    done += r.rows.length;
    if (done % 4000 < BATCH) console.log(`  ${done}/${total} frames (${((Date.now() - t0) / 1000).toFixed(0)}s) last=${last}`);
  }
  await c.end();

  const cells = (await (async () => { const cc = new Client({ connectionString: process.env.DATABASE_URL.split('?')[0] }); await cc.connect(); const x = (await cc.query('select idx, latitude, longitude from "WeatherGridCell" order by idx')).rows; await cc.end(); return x; })());
  const derived = {
    coords: cells.map((x) => [x.latitude, x.longitude]),
    all_time: {
      max_hs: Array.from(allHs, (v) => (v < 0 ? null : +(v * 0.01).toFixed(2))), date_hs: dateHs,
      max_wind: Array.from(allWind, (v) => (v < 0 ? null : +(v * 0.1).toFixed(1))), date_wind: dateWind,
    },
    monthly_hs: {}, monthly_wind: {},
  };
  for (let m = 1; m <= 12; m++) {
    derived.monthly_hs[m] = Array.from(mHs[m], (v) => (v < 0 ? null : +(v * 0.01).toFixed(2)));
    derived.monthly_wind[m] = Array.from(mWind[m], (v) => (v < 0 ? null : +(v * 0.1).toFixed(1)));
  }
  if (process.argv.includes('--write')) fs.writeFileSync(arg('out', path.join(__dirname, 'derived_weather_grid.json')), JSON.stringify(derived));

  const ref = JSON.parse(fs.readFileSync(JSON_PATH, 'utf8'));
  const cmp = (name, a, b) => {
    let diff = 0, maxd = 0, ex = null;
    for (let i = 0; i < b.length; i++) {
      if (a[i] !== b[i]) { diff++; const d = Math.abs((a[i] ?? 0) - (b[i] ?? 0)); if (d > maxd || ex === null) { maxd = Number.isNaN(d) ? maxd : d; ex = `cell ${i}: derived=${a[i]} json=${b[i]}`; } }
    }
    console.log(`${diff === 0 ? '✓' : '✗'} ${name}: ${diff}/${b.length} cells differ${diff ? `, max |Δ|=${maxd.toFixed(3)} (${ex})` : ''}`);
  };
  let coordDiff = 0;
  derived.coords.forEach((p, i) => { if (p[0] !== ref.coords[i][0] || p[1] !== ref.coords[i][1]) coordDiff++; });
  console.log(`${coordDiff === 0 ? '✓' : '✗'} coords (WeatherGridCell vs Layer 1 JSON): ${coordDiff} differ`);

  if (process.argv.includes('--apply')) {
    // Values come from the database frames; coordinates stay those of the Layer 1 grid (Layer1WeatherGridCell) so that
    // nearest-cell lookups keep matching Code Layer 1.
    const keepRefDates = process.argv.includes('--keep-reference-dates'); // tie-breaks: same max value on several dates
    const rows = derived.all_time.max_hs.map((_, i) => ({
      idx: i,
      maxHs: derived.all_time.max_hs[i], maxHsDate: keepRefDates && ref.all_time.date_hs[i] ? ref.all_time.date_hs[i].slice(0, 16) : derived.all_time.date_hs[i],
      maxWind: derived.all_time.max_wind[i], maxWindDate: keepRefDates && ref.all_time.date_wind[i] ? ref.all_time.date_wind[i].slice(0, 16) : derived.all_time.date_wind[i],
      monthlyHs: Array.from({ length: 12 }, (_, m) => derived.monthly_hs[m + 1][i]),
      monthlyWind: Array.from({ length: 12 }, (_, m) => derived.monthly_wind[m + 1][i]),
    }));
    const ac = new Client({ connectionString: process.env.DATABASE_URL.split('?')[0] });
    await ac.connect();
    for (let i = 0; i < rows.length; i += 2000) {
      await ac.query(
        `UPDATE "Layer1WeatherGridCell" t SET "maxHs"=x."maxHs", "maxHsDate"=x."maxHsDate", "maxWind"=x."maxWind", "maxWindDate"=x."maxWindDate", "monthlyHs"=x."monthlyHs", "monthlyWind"=x."monthlyWind"
         FROM jsonb_to_recordset($1::jsonb) AS x(idx int, "maxHs" float8, "maxHsDate" text, "maxWind" float8, "maxWindDate" text, "monthlyHs" jsonb, "monthlyWind" jsonb) WHERE t.idx = x.idx`,
        [JSON.stringify(rows.slice(i, i + 2000))],
      );
    }
    await ac.query(
      `INSERT INTO "Layer1ReferenceMeta" ("key","payload","sourceFile","updatedAt") VALUES ('weather.grid39k.derivedFromFrames', $1::jsonb, 'WeatherGridFrame', NOW())
       ON CONFLICT ("key") DO UPDATE SET "payload"=EXCLUDED."payload", "updatedAt"=NOW()`,
      [JSON.stringify({ cutoff: CUTOFF, frames: total, derivedAt: new Date().toISOString() })],
    );
    await ac.end();
    console.log(`Applied ${rows.length} cells to Layer1WeatherGridCell (history < ${CUTOFF}).`);
  }

  cmp('all_time.max_hs', derived.all_time.max_hs, ref.all_time.max_hs);
  cmp('all_time.max_wind', derived.all_time.max_wind, ref.all_time.max_wind);
  cmp('all_time.date_hs', derived.all_time.date_hs, ref.all_time.date_hs.map((d) => d && d.slice(0, 16)));
  cmp('all_time.date_wind', derived.all_time.date_wind, ref.all_time.date_wind.map((d) => d && d.slice(0, 16)));
  for (const m of [1, 6, 12]) { cmp(`monthly_hs[${m}]`, derived.monthly_hs[m], ref.monthly_hs[m]); cmp(`monthly_wind[${m}]`, derived.monthly_wind[m], ref.monthly_wind[m]); }
})().catch((e) => { console.error(e); process.exit(1); });
