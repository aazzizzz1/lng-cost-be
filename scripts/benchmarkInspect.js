'use strict';
/**
 * Diagnostik MENYELURUH: periksa di mana (atau apakah) biaya L2/L1 tersimpan di result.json combo yang ada.
 * Tidak mengubah apa pun. Pemakaian: node scripts/benchmarkInspect.js [--combos=<path>] [--n=2]
 */
const fs = require('fs');
const path = require('path');
const arg = (n, d) => { const a = process.argv.find((x) => x.startsWith(`--${n}=`)); return a ? a.slice(n.length + 3) : d; };
const COMBOS_DIR = path.resolve(arg('combos', path.join(__dirname, '..', 'logs', 'benchmark_l1', 'combos')));
const N = Number(arg('n', 2)) || 2;

function isNum(v) { return typeof v === 'number' && !Number.isNaN(v); }

// Pindai rekursif semua key yg mengandung cost/lcos/usd → path → {nonNull, nullCnt, sample}.
function scanCosts(obj, acc, prefix, depth) {
  if (!obj || typeof obj !== 'object' || depth > 6) return;
  if (Array.isArray(obj)) { for (let i = 0; i < Math.min(obj.length, 3); i++) scanCosts(obj[i], acc, `${prefix}[]`, depth + 1); return; }
  for (const [k, v] of Object.entries(obj)) {
    const pathK = prefix ? `${prefix}.${k}` : k;
    if (/cost|lcos|usd/i.test(k)) {
      const e = acc[pathK] || (acc[pathK] = { nonNull: 0, nullCnt: 0, sample: undefined });
      if (isNum(v)) { e.nonNull++; if (e.sample === undefined) e.sample = v; } else if (v == null) e.nullCnt++;
    }
    if (v && typeof v === 'object') scanCosts(v, acc, pathK, depth + 1);
  }
}

if (!fs.existsSync(COMBOS_DIR)) { console.error(`Folder combos tidak ditemukan: ${COMBOS_DIR}`); process.exit(1); }
const dirs = fs.readdirSync(COMBOS_DIR, { withFileTypes: true }).filter((d) => d.isDirectory()).map((d) => d.name);

const acc = {};
let withResult = 0, noResult = 0, shown = 0;
for (const name of dirs) {
  const rp = path.join(COMBOS_DIR, name, 'result.json');
  if (!fs.existsSync(rp)) { noResult++; continue; }
  withResult++;
  let o; try { o = JSON.parse(fs.readFileSync(rp, 'utf8')); } catch { continue; }
  scanCosts(o, acc, '', 0);
  if (shown < N) {
    shown++;
    console.log(`\n================ STRUKTUR ${shown}: ${name} ================`);
    console.log('top-level keys   :', Object.keys(o).join(', '));
    console.log('layer1 keys      :', o.layer1 ? Object.keys(o.layer1).join(', ') : '(tak ada)');
    const sl0 = o.layer1 && o.layer1.shortlist && o.layer1.shortlist[0];
    console.log('layer1.shortlist[0]:', JSON.stringify(sl0));
    console.log('layer2 keys      :', o.layer2 ? Object.keys(o.layer2).join(', ') : '(tak ada)');
    const op = o.layer2 && o.layer2.operability;
    console.log('operability keys :', op ? Object.keys(op).join(', ') : '(tak ada)');
    const res0 = op && op.results && op.results[0];
    console.log('results[0] keys  :', res0 ? Object.keys(res0).join(', ') : '(tak ada)');
    const sim0 = res0 && res0.sim;
    console.log('results[0].sim keys:', sim0 ? Object.keys(sim0).join(', ') : '(tak ada)');
    console.log('results[0].sim.toLayer3:', sim0 ? JSON.stringify(sim0.toLayer3) : '(tak ada)');
    console.log('layer3 keys      :', o.layer3 ? Object.keys(o.layer3).join(', ') : '(tak ada)');
  }
}

console.log('\n================ RINGKASAN BIAYA (semua result.json) ================');
console.log(`combos dgn result.json: ${withResult} | tanpa result.json: ${noResult}`);
const keys = Object.keys(acc).sort();
if (!keys.length) console.log('TIDAK ADA satupun key cost/lcos/usd di seluruh result.json.');
for (const k of keys) console.log(`  ${k}  →  nonNull=${acc[k].nonNull}  null=${acc[k].nullCnt}  contoh=${acc[k].sample}`);
