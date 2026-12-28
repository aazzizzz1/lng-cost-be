'use strict';
/**
 * MODE B — Rebuild SpatialRouteCache (rute A* L1) untuk skenario handoff.
 *
 * Masalah: SpatialRouteCache KOSONG di DB → adapter jatuh ke DistanceRoute (jarak ≠ A* L1) → rtd/SL menyimpang.
 * computeRoute() (services/spatialRouteService.js:2492) OTOMATIS upsert hasil A* ke SpatialRouteCache; jadi skrip ini
 * cukup memanggilnya untuk tiap pasangan lokasi pada rute tiap kapal (draft kapal memengaruhi jalur di teluk dangkal).
 * Setelah ini, acceptance test memakai jarak A* yang konsisten dengan Layer 1 (item 15). Memakai batimetri BATNAS+GEBCO
 * lokal (data/). BERAT & MENULIS DB — user yang menjalankan.
 *
 *   node scripts/modeB/rebuildRouteCache.js                     # 3 skenario acceptance (P2P/MR/H&S) V2-001
 *   node scripts/modeB/rebuildRouteCache.js --scenario=V2-001   # semua run OK skenario itu
 *   node scripts/modeB/rebuildRouteCache.js --run="v2::V2-001::MR_2V"
 *   node scripts/modeB/rebuildRouteCache.js --all               # SELURUH skenario (sangat berat)
 *   node scripts/modeB/rebuildRouteCache.js --force             # paksa recompute walau sudah ter-cache
 */
const H = require('./handoffLoader');
const prisma = require('../../config/db');
const { computeRoute } = require('../../services/spatialRouteService');

const args = process.argv.slice(2);
const flag = (n) => args.includes(`--${n}`);
const opt = (n, d) => { const a = args.find((x) => x.startsWith(`--${n}=`)); return a ? a.slice(n.length + 3) : d; };
const FILE = opt('file', H.DEFAULT_PATH);
const FORCE = flag('force');

/** Kumpulkan rute terarah {from,to} + draft kapal yang dibutuhkan dari kontrak (per partisi / hub). */
function routeNeedsFromContract(c, draftByName) {
  const needs = [];
  // Parameter routing A* diambil dari kontrak L1 agar BIT-IDENTIK: bathyEngine (L1=batnas), bottomType, draft.
  const [btI, btO] = String(c.bottomType || 'mud/mud').split('/');
  const bathyEngine = c.bathyEngine || 'batnas';
  const maxJettyM = Number(c.strukturLaut?.maxJettyM) || 0;
  const add = (from, to, vessel) => { if (from && to && from !== to) needs.push({ from, to, vesselName: vessel, draft: draftByName.get(vessel), bathyEngine, bottomTypeInner: btI, bottomTypeOuter: btO || btI, maxJettyM }); };
  const term = c.terminal;
  if (c.fleetPartitions && c.fleetPartitions.length) {
    // P2P/MR/HYB: tiap partisi berlayar Term → stops... → Term (urutan rute L1).
    for (const p of c.fleetPartitions) {
      const seq = [term, ...(p.stops || []), term];
      for (let i = 1; i < seq.length; i++) add(seq[i - 1], seq[i], p.vessel);
    }
  }
  const hf = c.hubFleet || {};
  if (hf.mother && c.selectedHub) { add(term, c.selectedHub, hf.mother); add(c.selectedHub, term, hf.mother); }
  if ((hf.feeders || []).length && c.selectedHub) {
    const sats = (c.locations || []).filter((n) => n !== term && n !== c.selectedHub);
    for (const s of sats) { add(c.selectedHub, s, hf.feeders[0]); add(s, c.selectedHub, hf.feeders[0]); }
  }
  // Fallback: bila tak ada partisi/hub, semua Term↔stop (kapal mana pun).
  if (!needs.length) {
    const v = [...draftByName.keys()][0];
    for (const s of (c.locations || [])) if (s !== term) { add(term, s, v); add(s, term, v); }
  }
  return needs;
}

(async () => {
  // Pilih kontrak target
  let contracts = [];
  if (opt('run') || opt('scenario')) {
    const c = await H.getContract(FILE, { runUid: opt('run', null), scenarioId: opt('scenario', null) });
    if (c) contracts = [c];
  } else if (flag('all')) {
    await H.streamRuns(FILE, (r) => { if (r.status === 'OK') contracts.push(H.parseContract(r)); });
  } else {
    // default: 3 arsitektur V2-001 (acceptance)
    const want = [(c) => c.outputClass === 'P2P-D' || c.outputClass === 'MR-S', (c) => c.outputClass === 'MR-M' || String(c.outputClass).startsWith('HYB'), (c) => c.outputClass === 'H&S'].map((t) => ({ t, hit: null }));
    await H.streamRuns(FILE, (r) => { if (r.status !== 'OK' || want.every((w) => w.hit)) return; const c = H.parseContract(r); for (const w of want) if (!w.hit && w.t(c)) w.hit = c; });
    contracts = want.map((w) => w.hit).filter(Boolean);
  }
  if (!contracts.length) { console.error('Tak ada kontrak target.'); process.exit(1); }

  // Resolusi koordinat lokasi + draft kapal dari DB
  const locNames = [...new Set(contracts.flatMap((c) => [c.terminal, ...(c.locations || [])]))];
  const locRows = await prisma.location.findMany({ where: { name: { in: locNames } } });
  const locMap = new Map(locRows.map((l) => [l.name, l]));
  const vNames = [...new Set(contracts.flatMap((c) => [...(c.fleetPartitions || []).map((p) => p.vessel), (c.hubFleet || {}).mother, ...((c.hubFleet || {}).feeders || [])]).filter(Boolean))];
  const vRows = await prisma.vessel.findMany({ where: { name: { in: vNames } } });
  const draftByName = new Map(vRows.map((v) => [v.name, Number(v.draft) || 12]));
  const speedByName = new Map(vRows.map((v) => [v.name, Number(v.speedKnot) || 13]));

  // Kumpulkan kebutuhan rute unik (per routeKey: Origin|Dest|Vessel|Draft)
  const seen = new Set();
  const needs = [];
  for (const c of contracts) {
    for (const n of routeNeedsFromContract(c, draftByName)) {
      const k = `${n.from}|${n.to}|${n.vesselName}|${n.draft}`;
      if (seen.has(k)) continue; seen.add(k); needs.push(n);
    }
  }
  console.log(`=== REBUILD SpatialRouteCache ===`);
  console.log(`kontrak=${contracts.length} · lokasi=${locNames.length} · kapal=${vNames.length} · rute unik=${needs.length}${FORCE ? ' (FORCE recompute)' : ''}`);

  let ok = 0, miss = 0, err = 0;
  for (let i = 0; i < needs.length; i++) {
    const n = needs[i];
    const a = locMap.get(n.from), b = locMap.get(n.to);
    if (!a || !b || a.latitude == null || b.latitude == null) { miss++; console.log(`  [${i + 1}/${needs.length}] SKIP ${n.from}→${n.to} (koordinat tak ada)`); continue; }
    try {
      const r = await computeRoute(
        { name: n.from, lat: a.latitude, lon: a.longitude },
        { name: n.to, lat: b.latitude, lon: b.longitude },
        { draft: n.draft, vesselName: n.vesselName, speedKts: speedByName.get(n.vesselName) || 13, forceRecompute: FORCE,
          bathyEngine: n.bathyEngine, bottomTypeInner: n.bottomTypeInner, bottomTypeOuter: n.bottomTypeOuter, maxJettyM: n.maxJettyM },
      );
      const nm = Number(r?.distanceNm) || 0;
      ok++;
      console.log(`  [${i + 1}/${needs.length}] ${n.from.slice(0, 18).padEnd(18)}→${n.to.slice(0, 18).padEnd(18)} ${n.vesselName.padEnd(14)} d=${n.draft} ${n.bathyEngine} → ${nm.toFixed(1)} NM (${r?.engineUsed || '?'})`);
    } catch (e) { err++; console.log(`  [${i + 1}/${needs.length}] ERROR ${n.from}→${n.to}: ${e.message}`); }
  }
  console.log(`\nSELESAI: ${ok} ter-cache · ${miss} skip (koordinat) · ${err} error.`);
  console.log('Verifikasi: node scripts/modeBAcceptance.js  (rute kini dari SpatialRouteCache)');
  await prisma.$disconnect();
})().catch(async (e) => { console.error('FATAL', e && e.stack ? e.stack : e); try { await prisma.$disconnect(); } catch (_) {} process.exit(1); });
