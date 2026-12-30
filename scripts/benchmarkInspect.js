'use strict';
/**
 * Diagnostik: periksa di mana (atau apakah) biaya L2 tersimpan di result.json combo yang sudah ada.
 * Tidak mengubah apa pun. Pemakaian: node scripts/benchmarkInspect.js [--combos=<path>] [--n=3]
 */
const fs = require('fs');
const path = require('path');
const arg = (n, d) => { const a = process.argv.find((x) => x.startsWith(`--${n}=`)); return a ? a.slice(n.length + 3) : d; };
const COMBOS_DIR = path.resolve(arg('combos', path.join(__dirname, '..', 'logs', 'benchmark', 'combos')));
const N = Number(arg('n', 3)) || 3;

function has(v) { return v != null && v !== '' && !Number.isNaN(Number(v)); }

if (!fs.existsSync(COMBOS_DIR)) { console.error(`Folder combos tidak ditemukan: ${COMBOS_DIR}`); process.exit(1); }
const dirs = fs.readdirSync(COMBOS_DIR, { withFileTypes: true }).filter((d) => d.isDirectory()).map((d) => d.name);

// Ringkasan menyeluruh: berapa baris comparison yg punya tiap kandidat field biaya.
const tally = { combos: 0, noResult: 0, noComparison: 0, rows: 0,
  costUsdMmbtuActual: 0, costUsdMmbtuIndicative: 0, costUsdMmbtu: 0, l1_costUsdMmbtu: 0,
  sim_toLayer3_lcos: 0, sim_lcos: 0 };
const l2KeysSeen = new Set();

let shown = 0;
for (const name of dirs) {
  const rp = path.join(COMBOS_DIR, name, 'result.json');
  if (!fs.existsSync(rp)) { tally.noResult++; continue; }
  tally.combos++;
  let o; try { o = JSON.parse(fs.readFileSync(rp, 'utf8')); } catch { continue; }
  const op = (o.layer2 && o.layer2.operability) || null;
  const cmp = (op && op.comparison) || null;
  if (!cmp) { tally.noComparison++; continue; }
  const simByV = new Map(((op.results) || []).map((r) => [r.vessel, r.sim || {}]));
  for (const c of cmp) {
    tally.rows++;
    const l2 = c.l2 || {}; const l1 = c.l1 || {};
    Object.keys(l2).forEach((k) => l2KeysSeen.add(k));
    if (has(l2.costUsdMmbtuActual)) tally.costUsdMmbtuActual++;
    if (has(l2.costUsdMmbtuIndicative)) tally.costUsdMmbtuIndicative++;
    if (has(l2.costUsdMmbtu)) tally.costUsdMmbtu++;
    if (has(l1.costUsdMmbtu)) tally.l1_costUsdMmbtu++;
    const sim = simByV.get(c.vessel) || {}; const t3 = sim.toLayer3 || {};
    if (has(t3.lcosUsdPerMmbtu)) tally.sim_toLayer3_lcos++;
    if (has(sim.lcosUsdPerMmbtu)) tally.sim_lcos++;
  }
  // Tampilkan contoh detail N combo pertama.
  if (shown < N) {
    shown++;
    const sel = op.selectedVessel;
    const c = cmp.find((x) => x.vessel === sel) || cmp[0] || {};
    const sim = simByV.get(c.vessel) || {};
    console.log(`\n================ CONTOH ${shown}: ${name} ================`);
    console.log('selectedVessel :', JSON.stringify(sel), '| #kandidat:', cmp.length);
    console.log('cmp.vessel     :', JSON.stringify(c.vessel));
    console.log('cmp.l1         :', JSON.stringify(c.l1));
    console.log('cmp.l2         :', JSON.stringify(c.l2));
    console.log('sim.toLayer3   :', JSON.stringify(sim.toLayer3));
    console.log('sim cost-ish   :', JSON.stringify(Object.fromEntries(Object.entries(sim).filter(([k]) => /cost|lcos|usd/i.test(k)))));
    const l1p = path.join(COMBOS_DIR, name, 'l1schema.jsonl');
    if (fs.existsSync(l1p)) {
      const r = JSON.parse(fs.readFileSync(l1p, 'utf8').split('\n').filter((x) => x.trim())[0]);
      console.log('l1schema[0]    : vessel=', JSON.stringify(r.selectedVessels), '| runUid=', r.runUid, '| logisticsCostSL=', r.logisticsCostSL);
    }
  }
}

console.log('\n================ RINGKASAN ================');
console.log(tally);
console.log('\nSemua key yg pernah muncul di cmp.l2:', [...l2KeysSeen].sort().join(', '));
