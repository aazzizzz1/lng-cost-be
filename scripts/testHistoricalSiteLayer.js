'use strict';
// PostgreSQL-backed end-to-end test; reads historical weather and can take several minutes.
const assert = require('node:assert/strict');
const prisma = require('../config/db');
const { layer1, layeredBody } = require('../services/supplychainLayers');

const body = {
  terminal: 'Badak NGL Bontang', locations: ['PLTMG Alor'], method: 'milk-run', numVessels: 1, base_year: 2022,
  demand: { 'PLTMG Alor': 2 }, historicalWeatherRadiusKm: 50,
  params: { harga_bbm: 543, harga_lng: 350, scf_lng: 0.13, scf_mgo: 0.18, loading_hour: 12, maintenance_days: 10, unpumpable_pct: 0.05, bog_pct: 0.0015, filling_pct: 0.98, gross_storage_pct: 1.1, analysis_year: 2024, inflation_rate: 0.05, Penyaluran: 20, heating_value: 1050 },
};

async function main() {
  const result = await layer1(body);
  const site = result.criticalPoints.cp2_site.sites[0];
  assert.equal(site.detected.weatherBasis, 'historical-maxima');
  const history = site.detected.history;
  assert.equal(history.location.name, body.locations[0]);
  assert.equal(history.radiusKm, body.historicalWeatherRadiusKm);
  assert.equal(site.detected.hsM, history.wave.maximum.value);
  assert.ok(Math.abs(site.detected.windKt - history.wind.maximum.value * 3600 / 1852) < 1e-9);
  assert.equal(result.infraPlan[0].level, site.detected.level);
  const chosen = site.levels.find((level) => level.level === result.infraPlan[0].level).rcs.find((rc) => rc.rc === result.infraPlan[0].rc);
  assert.ok(chosen);
  assert.equal(result.infraPlan[0].annualUsd, chosen.annualUsd);
  const next = await layeredBody(body, result.shortlist, result.infraPlan);
  assert.equal(next.overrides[site.locationId].level, site.detected.level);
  const overridden = await layeredBody({ ...body, infraByLocation: { [body.locations[0]]: { level: 'MS2', rc: 'RC-1' } } }, result.shortlist, result.infraPlan);
  assert.deepEqual(overridden.overrides[site.locationId], { level: 'MS2', rc: 'RC-1' });
  await assert.rejects(layer1({ ...body, historicalWeatherRadiusKm: 101 }), /Radius cuaca historis/);
  // Klasifikasi historis otomatis: radius kosong = 25 km (atau 50/100 km bila tidak ada pusat grid) tanpa centang apa pun.
  const { historicalWeatherRadiusKm: _omit, ...withoutRadius } = body;
  const auto = await layer1({ ...withoutRadius, historicalWeatherRadiusKm: '' });
  const autoSite = auto.criticalPoints.cp2_site.sites[0];
  assert.ok(['historical-maxima', 'forecast-p90', 'default'].includes(autoSite.detected.weatherBasis));
  if (autoSite.detected.weatherBasis === 'historical-maxima') assert.ok([25, 50, 100].includes(autoSite.detected.history.radiusKm));
  else assert.ok(autoSite.detected.historyNote, 'fallback must explain why history was not used');
  console.log(`PASS historical site: ${site.name}, ${site.detected.level}, ${history.availablePeriod.frames} frames, Layer 2 override`);
}

main().then(() => prisma.$disconnect()).catch(async (err) => {
  console.error(err);
  await prisma.$disconnect();
  process.exitCode = 1;
});
