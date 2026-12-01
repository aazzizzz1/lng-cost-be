const path = require('path');
const fs = require('fs');
const { Client } = require('pg');
require('dotenv').config({ path: path.join(__dirname, '..', '.env') });
const JSON_F = path.join(__dirname, '..', 'prisma', 'seedData', 'layer1', 'weather', 'weather_forecast_monthly_extremes.json');
(async () => {
  const c = new Client({ connectionString: process.env.DATABASE_URL.split('?')[0] }); await c.connect();
  const t0 = Date.now();
  const r = await c.query(`select region, to_char("timestamp",'YYYY-MM') ym, max("waveHeight") w, max("windSpeed") s, count(*)::int n from "WeatherForecast3h" where "timestamp" >= '2026-05-01' group by 1,2`);
  console.log('rows', r.rows.length, ((Date.now() - t0) / 1000).toFixed(0) + 's');
  await c.end();
  const ref = JSON.parse(fs.readFileSync(JSON_F, 'utf8'));
  const db = {}; for (const x of r.rows) (db[x.region] ||= {})[x.ym] = x;
  let cmpN = 0, same = 0, diffs = [], missing = 0, extra = 0, regionsMissing = 0;
  for (const [reg, v] of Object.entries(ref)) {
    if (!db[reg]) { regionsMissing++; continue; }
    for (const [ym, rec] of Object.entries(v.months)) {
      const d = db[reg][ym]; if (!d) { missing++; continue; }
      cmpN++;
      const ok = Math.abs(d.w - rec.max_wave) < 1e-3 && Math.abs(d.s - rec.max_wind) < 1e-3;
      if (ok) same++; else if (diffs.length < 8) diffs.push(`${reg} ${ym}: db=${d.w.toFixed(4)}/${d.s.toFixed(4)} json=${rec.max_wave}/${rec.max_wind}`);
    }
  }
  for (const reg of Object.keys(db)) for (const ym of Object.keys(db[reg])) if (!ref[reg]?.months[ym]) extra++;
  console.log({ regionsInJson: Object.keys(ref).length, regionsInDb: Object.keys(db).length, regionsMissing, compared: cmpN, same, missingInDb: missing, extraInDb: extra });
  console.log(diffs.join('\n'));
  const months = Object.keys(ref[Object.keys(ref)[0]].months); console.log('json months', months[0], '..', months[months.length - 1], months.length);
})();
