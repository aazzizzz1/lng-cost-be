'use strict';
/**
 * MODE B — CLI inspeksi handoff V2 (results_v2.jsonl). Read-only; tidak menjalankan engine/DB.
 *
 *   node scripts/modeBInspect.js --list                       # ringkasan: jumlah per outputClass + contoh
 *   node scripts/modeBInspect.js --scenario=V2-001            # kontrak L2 kanonik 1 skenario (JSON)
 *   node scripts/modeBInspect.js --run="v2::V2-001::P2P"      # kontrak L2 kanonik 1 run (JSON)
 *   node scripts/modeBInspect.js --pick-acceptance            # pilih 3 skenario Zero-Deviation Acceptance Test (§5)
 *   node scripts/modeBInspect.js --file=path/to/results_v2.jsonl
 */
const H = require('./modeB/handoffLoader');

const args = process.argv.slice(2);
const flag = (n) => args.includes(`--${n}`);
const opt = (n, d) => { const a = args.find((x) => x.startsWith(`--${n}=`)); return a ? a.slice(n.length + 3) : d; };
const FILE = opt('file', H.DEFAULT_PATH);

(async () => {
  if (flag('list') || (!flag('pick-acceptance') && !opt('scenario') && !opt('run'))) {
    const { idx, stats } = await H.buildIndex(FILE, { okOnly: true });
    const byClass = idx.reduce((a, r) => { a[r.outputClass] = (a[r.outputClass] || 0) + 1; return a; }, {});
    const byTerm = idx.reduce((a, r) => { a[r.terminal] = (a[r.terminal] || 0) + 1; return a; }, {});
    const scen = new Set(idx.map((r) => r.scenarioId));
    console.log('=== MODE B · Handoff V2 ===');
    console.log(`File     : ${FILE}`);
    console.log(`Baris    : ${stats.total} total · ${stats.ok} OK`);
    console.log(`Skenario : ${scen.size} unik · ${idx.length} run OK (broad pool kandidat)`);
    console.log('Per outputClass:'); Object.entries(byClass).sort((a, b) => b[1] - a[1]).forEach(([k, v]) => console.log(`   ${k.padEnd(14)} ${v}`));
    console.log('Per terminal:'); Object.entries(byTerm).sort((a, b) => b[1] - a[1]).forEach(([k, v]) => console.log(`   ${k.padEnd(24)} ${v}`));
    console.log('\nContoh 5 run:');
    idx.slice(0, 5).forEach((r) => console.log(`   ${r.runUid.padEnd(26)} ${String(r.outputClass).padEnd(10)} SLe=${r.serviceLevelEnergyPct}% $SL=${r.logisticsCostSL}`));
    console.log('\nLihat 1 kontrak: node scripts/modeBInspect.js --scenario=V2-001');
    return;
  }

  if (flag('pick-acceptance')) {
    // §5: 3 arsitektur — (1) P2P-D/MR-S 1 kapal, (2) MR-M/HYB heterogen, (3) H&S.
    const want = [
      { label: '1. P2P-D / MR-S (1 kapal / homogen)', test: (c) => c.outputClass === 'P2P-D' || c.outputClass === 'MR-S' },
      { label: '2. MR-M / HYB (armada heterogen)', test: (c) => c.outputClass === 'MR-M' || String(c.outputClass).startsWith('HYB') },
      { label: '3. H&S (Mother + Feeder + Hub)', test: (c) => c.outputClass === 'H&S' },
    ];
    const picks = want.map((w) => ({ ...w, hit: null }));
    await H.streamRuns(FILE, (r) => {
      if (r.status !== 'OK') return;
      if (picks.every((p) => p.hit)) return;
      const c = H.parseContract(r);
      for (const p of picks) { if (!p.hit && p.test(c)) p.hit = c; }
    });
    console.log('=== PILIHAN ZERO-DEVIATION ACCEPTANCE TEST (§5) ===');
    for (const p of picks) {
      if (!p.hit) { console.log(`\n${p.label}\n   (tidak ada run OK yang cocok)`); continue; }
      const c = p.hit;
      console.log(`\n${p.label}`);
      console.log(`   runUid=${c.runUid}  terminal=${c.terminal}  nodes=${c.numNodes}`);
      console.log(`   fleetPartitions=${c.fleetPartitions.length}  vessels=${[...new Set(c.fleetPartitions.map((x) => x.vessel))].join(', ')}`);
      console.log(`   hub=${c.selectedHub || '-'}  RC=${c.rcPrimarySelected}→${c.transferMode}  initialFill=${c.initialFillPct}  horizon=${JSON.stringify(c.timeHorizon)}`);
      console.log(`   baseline: SLe=${c.baseline.serviceLevelEnergyPct}%  $SL=${c.baseline.logisticsCostSL}  rtd=${c.baseline.rtdDays}d  targetMmbtu=${c.baseline.targetMmbtu}`);
    }
    return;
  }

  const c = await H.getContract(FILE, { runUid: opt('run', null), scenarioId: opt('scenario', null) });
  if (!c) { console.error('Tidak ditemukan.'); process.exit(1); }
  console.log(JSON.stringify(c, null, 2));
})().catch((e) => { console.error('FATAL', e && e.stack ? e.stack : e); process.exit(1); });
