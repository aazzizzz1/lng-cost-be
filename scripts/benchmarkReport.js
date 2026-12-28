'use strict';
/**
 * DASHBOARD SENSITIVITAS LAYER 1 → LAYER 2 (7 tab, mandiri/offline, interaktif).
 * Dibangun dari output benchmarkSweep.js:
 *   - logs/benchmark/combos/<key>/kpi.json     → ringkasan per kombinasi (pemenang terpilih)
 *   - logs/benchmark/combos/<key>/funnel.jsonl → BROAD POOL per kapal kandidat (Rule 1/2/3 handoff)
 *
 * Menerapkan 3 aturan funnel handoff: (1) semua kandidat OK diuji L2, (2) yang gugur TETAP disimpan
 * dengan status tegas (L2_PASS/L2_FAIL_SL/L2_FAIL_TOM/L2_FAIL_COMPAT/L2_ERROR), (3) kunci join
 * runUid/scenarioId/versionTag/outputClass dipertahankan.
 *
 * Tab: Ringkasan · Funnel L1→L2 · Winner Matrix · Analisis SL · Phase Diagram · Cuaca & Respons · Tabel mentah.
 * Warna mengikuti palet tervalidasi data-viz (status + sekuensial biru/oranye); nilai selalu tampil di sel
 * (bukan warna saja), ada legend, tabel view, dan mode gelap.
 *
 * Pemakaian: node scripts/benchmarkReport.js                  (tulis report.html + docs/Dashboard_Sensitivitas_Interaktif_v2.html)
 *            node scripts/benchmarkReport.js --out=path        (folder sumber hasil sweep)
 *            node scripts/benchmarkReport.js --no-docs         (jangan timpa file docs; hanya report.html)
 *            node scripts/benchmarkReport.js --docs=path.html  (lokasi file dashboard docs khusus)
 * PDF: jika `puppeteer` terpasang (npm i -D puppeteer), dibuat report.pdf; jika tidak, cukup HTML (Ctrl+P → PDF).
 */
const fs = require('fs');
const path = require('path');

const args = process.argv.slice(2);
const flag = (n) => args.includes(`--${n}`);
const opt = (n, d) => { const a = args.find((x) => x.startsWith(`--${n}=`)); return a ? a.slice(n.length + 3) : d; };
const OUT = path.resolve(opt('out', path.join(__dirname, '..', 'logs', 'benchmark')));
const COMBOS_DIR = path.join(OUT, 'combos');
const DOCS_PATH = path.resolve(opt('docs', path.join(__dirname, '..', 'docs', 'Dashboard_Sensitivitas_Interaktif_v2.html')));
const WRITE_DOCS = !flag('no-docs');

function loadKpi() {
  const rows = [];
  if (!fs.existsSync(COMBOS_DIR)) return rows;
  for (const key of fs.readdirSync(COMBOS_DIR)) {
    const f = path.join(COMBOS_DIR, key, 'kpi.json');
    if (fs.existsSync(f)) { try { rows.push(JSON.parse(fs.readFileSync(f, 'utf8'))); } catch (_) { /* */ } }
  }
  return rows;
}
function loadFunnel() {
  const rows = [];
  // Prefer funnel.jsonl agregat bila ada; jika tidak, pindai per-kombinasi.
  const agg = path.join(OUT, 'funnel.jsonl');
  const files = fs.existsSync(agg) ? [agg]
    : (fs.existsSync(COMBOS_DIR) ? fs.readdirSync(COMBOS_DIR).map((k) => path.join(COMBOS_DIR, k, 'funnel.jsonl')).filter((f) => fs.existsSync(f)) : []);
  for (const f of files) {
    for (const line of fs.readFileSync(f, 'utf8').split('\n')) {
      const s = line.trim(); if (!s) continue;
      try { rows.push(JSON.parse(s)); } catch (_) { /* */ }
    }
  }
  return rows;
}

function build(kpi, funnel) {
  const DATA = JSON.stringify({ kpi, funnel, generatedAt: new Date().toISOString() })
    .replace(/</g, '\\u003c').replace(/-->/g, '--\\u003e'); // aman disisipkan di <script>

  return `<!DOCTYPE html><html lang="id" data-theme="auto"><head>
<meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1">
<title>Sensitivitas Layer 1 → Layer 2 · LNG Supply Chain</title>
<style>
  :root{
    --bg:#f9f9f9; --surface:#ffffff; --ink:#191919; --ink2:#666666; --grid:#e7e7e7; --axis:#c2c2c2;
    --ring:rgba(11,11,11,.10); --accent:#257de0;
    --good:#0aac23; --warn:#fbb315; --serious:#f18a59; --crit:#dc3c3d;
    --s1:#257de0; --s2:#f47230; --s3:#00b894; --s4:#f2a600;
    --seq1:#cce3fd; --seq2:#9dc8f7; --seq3:#519ced; --seq4:#257de0; --seq5:#1757ac; --seq6:#0e3d7e;
    --oseq1:#ffe0cc; --oseq2:#ffc29a; --oseq3:#fb9a5f; --oseq4:#f47230; --oseq5:#c6531a; --oseq6:#8f3a10;
  }
  html[data-theme="dark"]{
    --bg:#0b0b0b; --surface:#191919; --ink:#efefef; --ink2:#9c9c9c; --grid:#303030; --axis:#474747;
    --ring:rgba(255,255,255,.10); --accent:#338ced; --s1:#338ced; --s2:#e76624; --s3:#00a888; --s4:#d28e05;
  }
  @media (prefers-color-scheme:dark){ html[data-theme="auto"]{
    --bg:#0b0b0b; --surface:#191919; --ink:#efefef; --ink2:#9c9c9c; --grid:#303030; --axis:#474747;
    --ring:rgba(255,255,255,.10); --accent:#338ced; --s1:#338ced; --s2:#e76624; --s3:#00a888; --s4:#d28e05; } }
  *{box-sizing:border-box}
  body{font-family:system-ui,-apple-system,"Segoe UI",Roboto,sans-serif;margin:0;background:var(--bg);color:var(--ink);font-size:13px}
  header{background:linear-gradient(90deg,#0f766e,#0ea5e9);color:#fff;padding:16px 24px;display:flex;justify-content:space-between;align-items:center;flex-wrap:wrap;gap:10px}
  header h1{margin:0;font-size:18px}header p{margin:2px 0 0;opacity:.92;font-size:12px}
  .theme-btn{background:rgba(255,255,255,.18);color:#fff;border:1px solid rgba(255,255,255,.35);border-radius:8px;padding:6px 12px;cursor:pointer;font-size:12px}
  nav{display:flex;gap:4px;padding:0 16px;background:var(--surface);border-bottom:1px solid var(--grid);overflow-x:auto;position:sticky;top:0;z-index:10}
  nav button{background:none;border:none;border-bottom:3px solid transparent;color:var(--ink2);padding:12px 14px;cursor:pointer;font-size:13px;white-space:nowrap;font-weight:600}
  nav button.active{color:var(--accent);border-bottom-color:var(--accent)}
  nav button:hover{color:var(--ink)}
  .wrap{padding:18px 24px;max-width:1500px;margin:0 auto}
  section.tab{display:none}section.tab.active{display:block}
  h2{font-size:15px;margin:4px 0 10px}h3{font-size:13px;margin:18px 0 8px;color:var(--ink2);text-transform:uppercase;letter-spacing:.04em}
  .tiles{display:grid;grid-template-columns:repeat(auto-fit,minmax(150px,1fr));gap:12px;margin-bottom:8px}
  .tile{background:var(--surface);border:1px solid var(--ring);border-left:4px solid var(--accent);border-radius:12px;padding:12px 14px}
  .tile .l{font-size:10px;text-transform:uppercase;letter-spacing:.05em;color:var(--ink2)}
  .tile .v{font-size:26px;font-weight:700;line-height:1.1}
  .tile .s{font-size:11px;color:var(--ink2);margin-top:2px}
  .card{background:var(--surface);border:1px solid var(--ring);border-radius:12px;padding:16px;margin:14px 0}
  table{border-collapse:collapse;width:100%;font-size:12px}
  th,td{border:1px solid var(--grid);padding:5px 7px;text-align:center}
  thead th{position:sticky;top:46px;background:var(--surface);z-index:2;color:var(--ink2);font-weight:600}
  td.lbl,th.lbl{text-align:left;white-space:nowrap;font-weight:600}
  td.cell{font-weight:700;color:#fff;font-variant-numeric:tabular-nums}
  td.cell.lite{color:#0b0b0b}
  td.empty{color:var(--ink2);background:transparent;font-weight:400}
  .scroll{overflow:auto;max-height:72vh;border:1px solid var(--grid);border-radius:10px}
  .legend{display:flex;gap:14px;align-items:center;flex-wrap:wrap;font-size:11px;color:var(--ink2);margin:8px 0}
  .legend span{display:inline-flex;align-items:center;gap:5px}.sw{width:14px;height:12px;border-radius:3px;display:inline-block;border:1px solid var(--ring)}
  .bar{height:26px;border-radius:5px;display:flex;overflow:hidden;background:var(--grid)}
  .bar>i{display:block;height:100%}
  .pill{display:inline-block;padding:2px 8px;border-radius:999px;font-size:10px;font-weight:700}
  .filters{display:flex;gap:10px;flex-wrap:wrap;margin:6px 0 10px;align-items:center}
  .filters label{font-size:11px;color:var(--ink2)}
  select,input[type=search]{padding:5px 8px;border-radius:8px;border:1px solid var(--axis);background:var(--surface);color:var(--ink);font-size:12px}
  .btn{padding:6px 12px;border-radius:8px;border:1px solid var(--axis);background:var(--surface);color:var(--ink);cursor:pointer;font-size:12px;font-weight:600}
  .upset{outline:2px solid var(--crit);outline-offset:-2px}
  .muted{color:var(--ink2)}
  .empty-state{text-align:center;padding:60px 20px;color:var(--ink2)}
  code{background:var(--bg);padding:1px 5px;border-radius:4px;font-size:11px}
  .note{font-size:11px;color:var(--ink2);margin-top:6px}
</style></head><body>
<header>
  <div><h1>Sensitivitas Layer 1 → Layer 2 · LNG Supply Chain</h1>
  <p id="subtitle">Broad candidate pool (Rule 1/2/3 handoff) · Sumber × Tujuan × Topologi × Demand bertingkat × Tahun cuaca terburuk</p></div>
  <button class="theme-btn" id="themeBtn">◐ Tema</button>
</header>
<nav id="nav"></nav>
<div class="wrap">
  <section class="tab active" data-tab="ringkasan"><h2>Ringkasan funnel</h2><div id="t-ringkasan"></div></section>
  <section class="tab" data-tab="funnel"><h2>Funnel L1 → L2 (per skenario)</h2><div id="t-funnel"></div></section>
  <section class="tab" data-tab="winner"><h2>Winner Matrix — pemenang L1 vs pemenang L2</h2><div id="t-winner"></div></section>
  <section class="tab" data-tab="sl"><h2>Analisis Service Level (%) vs tingkat demand</h2><div id="t-sl"></div></section>
  <section class="tab" data-tab="phase"><h2>Phase Diagram — zona lolos (demand × topologi)</h2><div id="t-phase"></div></section>
  <section class="tab" data-tab="cuaca"><h2>Cuaca & Respons operasional</h2><div id="t-cuaca"></div></section>
  <section class="tab" data-tab="tabel"><h2>Tabel mentah (broad pool funnel)</h2><div id="t-tabel"></div></section>
</div>
<script id="data" type="application/json">${DATA}</script>
<script>
const RAW = JSON.parse(document.getElementById('data').textContent);
const KPI = RAW.kpi || [], FUN = RAW.funnel || [];
const $ = (id) => document.getElementById(id);
const esc = (s) => String(s==null?'':s).replace(/[&<>"]/g,(c)=>({'&':'&amp;','<':'&lt;','>':'&gt;','"':'&quot;'}[c]));
const n = (v) => (v==null||isNaN(+v))?null:+v;
const f1 = (v) => v==null?'–':(+v).toFixed(1);
const uniq = (a) => [...new Set(a)];
const sortNum = (a,b)=>a-b;

// ---- warna ----
const STATUS = { L2_PASS:{c:'#0aac23',t:'#fff',ic:'✓',lbl:'Lolos L2'},
  L2_FAIL_SL:{c:'#fbb315',t:'#0b0b0b',ic:'▲',lbl:'Gagal SL'},
  L2_FAIL_TOM:{c:'#f18a59',t:'#0b0b0b',ic:'⚓',lbl:'Gagal TOM/port'},
  L2_FAIL_COMPAT:{c:'#8f3a10',t:'#fff',ic:'⟂',lbl:'Gagal kompatibilitas'},
  L2_ERROR:{c:'#dc3c3d',t:'#fff',ic:'✗',lbl:'Error run'},
  L2_UNKNOWN:{c:'#9c9c9c',t:'#fff',ic:'?',lbl:'Tak diketahui'} };
// SL heatmap: diverging relatif target (di bawah target = hangat/merah, ≥target = hijau). Nilai selalu tampil di sel.
function slColor(sl,target){ if(sl==null) return null; const t=target||90;
  if(sl>=t) return {c:'#0aac23',lite:false}; if(sl>=t-5) return {c:'#008a17',lite:false};
  if(sl>=t-15) return {c:'#fbb315',lite:true}; if(sl>=t-30) return {c:'#f18a59',lite:true}; return {c:'#dc3c3d',lite:false}; }
// sekuensial biru (pass-rate / magnitude 0..1)
const BLUE=['#cce3fd','#9dc8f7','#519ced','#257de0','#1757ac','#0e3d7e'];
const ORANGE=['#ffe0cc','#ffc29a','#fb9a5f','#f47230','#c6531a','#8f3a10'];
function ramp(arr,x){ if(x==null) return null; const i=Math.min(arr.length-1,Math.max(0,Math.round(x*(arr.length-1)))); return arr[i]; }
const liteBlue = (hex)=>['#cce3fd','#9dc8f7'].includes(hex);
const liteOr = (hex)=>['#ffe0cc','#ffc29a','#fb9a5f'].includes(hex);

// ---- nav/tabs ----
const TABS=[['ringkasan','Ringkasan'],['funnel','Funnel L1→L2'],['winner','Winner Matrix'],['sl','Analisis SL'],['phase','Phase Diagram'],['cuaca','Cuaca & Respons'],['tabel','Tabel mentah']];
$('nav').innerHTML = TABS.map(([k,l],i)=>\`<button data-k="\${k}" class="\${i===0?'active':''}">\${l}</button>\`).join('');
$('nav').onclick = (e)=>{ const b=e.target.closest('button'); if(!b) return; const k=b.dataset.k;
  document.querySelectorAll('nav button').forEach(x=>x.classList.toggle('active',x===b));
  document.querySelectorAll('section.tab').forEach(s=>s.classList.toggle('active',s.dataset.tab===k)); };
// tema
const root=document.documentElement;
$('themeBtn').onclick=()=>{ const cur=root.getAttribute('data-theme'); root.setAttribute('data-theme', cur==='dark'?'light':(cur==='light'?'auto':'dark')); };

if(!FUN.length && !KPI.length){
  document.querySelectorAll('.wrap > section > div').forEach(d=>d.innerHTML='<div class="empty-state"><h2>Belum ada hasil sweep.</h2><p>Jalankan <code>node scripts/benchmarkSweep.js</code> dulu, lalu bangun ulang dashboard ini dengan <code>node scripts/benchmarkReport.js</code>.</p></div>');
}else{ renderAll(); }

function renderAll(){ ringkasan(); funnelTab(); winnerTab(); slTab(); phaseTab(); cuacaTab(); tabelTab(); }

// ====== RINGKASAN ======
function ringkasan(){
  const scen = uniq(FUN.map(r=>r.scenarioId));
  const pass = FUN.filter(r=>r.funnelStatus==='L2_PASS').length;
  const counts = FUN.reduce((a,r)=>{a[r.funnelStatus]=(a[r.funnelStatus]||0)+1;return a;},{});
  const scenPass = uniq(FUN.filter(r=>r.funnelStatus==='L2_PASS').map(r=>r.scenarioId)).length;
  const okRuns = KPI.filter(r=>r.status==='OK').length;
  const errRuns = KPI.filter(r=>r.status && r.status!=='OK').length;
  const order=['L2_PASS','L2_FAIL_SL','L2_FAIL_TOM','L2_FAIL_COMPAT','L2_ERROR','L2_UNKNOWN'];
  const barSeg = order.filter(k=>counts[k]).map(k=>{const s=STATUS[k];return \`<i style="width:\${(counts[k]/FUN.length*100).toFixed(2)}%;background:\${s.c}" title="\${s.lbl}: \${counts[k]}"></i>\`;}).join('');
  const leg = order.filter(k=>counts[k]).map(k=>{const s=STATUS[k];return \`<span><span class="sw" style="background:\${s.c}"></span>\${s.ic} \${s.lbl} — <b>\${counts[k]}</b></span>\`;}).join('');
  $('t-ringkasan').innerHTML = \`
  <div class="tiles">
    <div class="tile"><div class="l">Kombinasi dijalankan</div><div class="v">\${KPI.length}</div><div class="s">\${okRuns} OK · \${errRuns} error</div></div>
    <div class="tile"><div class="l">Skenario (scenarioId)</div><div class="v">\${scen.length}</div></div>
    <div class="tile"><div class="l">Kandidat broad pool</div><div class="v">\${FUN.length}</div><div class="s">kapal × topologi diuji L2</div></div>
    <div class="tile" style="border-left-color:var(--good)"><div class="l">Kandidat lolos L2</div><div class="v">\${pass}</div><div class="s">\${(FUN.length?pass/FUN.length*100:0).toFixed(1)}% dari pool</div></div>
    <div class="tile" style="border-left-color:var(--good)"><div class="l">Skenario dgn ≥1 lolos</div><div class="v">\${scenPass}</div><div class="s">dari \${scen.length} skenario</div></div>
  </div>
  <div class="card"><h3>Penyusutan funnel (seluruh kandidat)</h3>
    <div class="bar">\${barSeg}</div>
    <div class="legend" style="margin-top:10px">\${leg}</div>
    <div class="note">Status funnel bersumber otoritatif dari engine horizonSimulator (<code>pass</code> / <code>passReasons</code>), bukan tebakan. Kandidat yang gugur tetap disimpan (Rule 2).</div>
  </div>\`;
}

// ====== FUNNEL per skenario ======
function funnelTab(){
  const byScen=new Map();
  for(const r of FUN){ if(!byScen.has(r.scenarioId)) byScen.set(r.scenarioId,[]); byScen.get(r.scenarioId).push(r); }
  const rows=[...byScen.entries()].map(([sid,arr])=>{
    const pool=arr.length, pass=arr.filter(r=>r.funnelStatus==='L2_PASS').length;
    const a0=arr[0]||{};
    return {sid,pool,pass,arr,src:a0.terminalName,scope:a0.scopeLabel,demand:a0.demandPct,year:a0.year};
  }).sort((a,b)=> (a.pass/a.pool)-(b.pass/b.pool) || b.pool-a.pool);
  const order=['L2_PASS','L2_FAIL_SL','L2_FAIL_TOM','L2_FAIL_COMPAT','L2_ERROR'];
  const body=rows.map(g=>{
    const cc=g.arr.reduce((a,r)=>{a[r.funnelStatus]=(a[r.funnelStatus]||0)+1;return a;},{});
    const seg=order.filter(k=>cc[k]).map(k=>{const s=STATUS[k];return \`<i style="width:\${(cc[k]/g.pool*100)}%;background:\${s.c}" title="\${s.lbl}: \${cc[k]}"></i>\`;}).join('');
    return \`<tr><td class="lbl">\${esc(g.src)}</td><td class="lbl">\${esc(g.scope)}</td><td>\${g.demand}%</td><td>\${g.year}</td>
      <td>\${g.pool}</td><td style="font-weight:700;color:\${g.pass?'var(--good)':'var(--crit)'}">\${g.pass}</td>
      <td style="min-width:160px"><div class="bar">\${seg}</div></td></tr>\`;
  }).join('');
  $('t-funnel').innerHTML = \`
  <div class="legend">\${order.map(k=>{const s=STATUS[k];return \`<span><span class="sw" style="background:\${s.c}"></span>\${s.lbl}</span>\`;}).join('')}</div>
  <div class="scroll"><table><thead><tr><th class="lbl">Sumber</th><th class="lbl">Tujuan/Wilayah</th><th>Demand</th><th>Tahun</th><th>Pool</th><th>Lolos</th><th>Komposisi status</th></tr></thead><tbody>\${body}</tbody></table></div>
  <div class="note">Satu baris = satu skenario (sumber × tujuan/wilayah × demand × tahun). "Pool" = semua kapal kandidat yang diuji L2 (Rule 1).</div>\`;
}

// ====== WINNER MATRIX ======
function winnerTab(){
  const byScen=new Map();
  for(const r of FUN){ if(!byScen.has(r.scenarioId)) byScen.set(r.scenarioId,[]); byScen.get(r.scenarioId).push(r); }
  let upsets=0;
  const rows=[...byScen.values()].map(arr=>{
    const a0=arr[0]||{};
    const l1 = arr.filter(r=>r.l1CostUsdMmbtu!=null).sort((a,b)=>a.l1CostUsdMmbtu-b.l1CostUsdMmbtu)[0]
            || arr.filter(r=>r.l1Rank!=null).sort((a,b)=>a.l1Rank-b.l1Rank)[0] || a0;
    const passed = arr.filter(r=>r.funnelStatus==='L2_PASS');
    const l2 = passed.filter(r=>r.l2CostUsdMmbtu!=null).sort((a,b)=>a.l2CostUsdMmbtu-b.l2CostUsdMmbtu)[0] || passed[0] || null;
    const upset = l2 && l1 && (l2.vessel!==l1.vessel || l2.outputClass!==l1.outputClass);
    if(upset) upsets++;
    return {a0,l1,l2,upset};
  }).sort((a,b)=> (b.upset?1:0)-(a.upset?1:0));
  const body=rows.map(g=>\`<tr class="\${g.upset?'upset':''}">
    <td class="lbl">\${esc(g.a0.terminalName)}</td><td class="lbl">\${esc(g.a0.scopeLabel)}</td><td>\${g.a0.demandPct}%</td><td>\${g.a0.year}</td>
    <td class="lbl">\${esc(g.l1?.vessel)||'–'}</td><td>\${f1(g.l1?.l1CostUsdMmbtu)}</td>
    <td class="lbl">\${g.l2?esc(g.l2.vessel):'<span class="muted">tak ada lolos</span>'}</td>
    <td><span class="pill" style="background:\${g.l2?'var(--s3)':'var(--grid)'};color:#fff">\${g.l2?esc(g.l2.outputClass):'–'}</span></td>
    <td>\${f1(g.l2?.l2CostUsdMmbtu)}</td><td>\${g.l2?f1(g.l2.serviceLevelPct)+'%':'–'}</td>
    <td>\${g.upset?'<span class="pill" style="background:var(--crit);color:#fff">UPSET</span>':'<span class="muted">sama</span>'}</td></tr>\`).join('');
  $('t-winner').innerHTML = \`
  <div class="tiles" style="margin-bottom:10px">
    <div class="tile"><div class="l">Skenario</div><div class="v">\${rows.length}</div></div>
    <div class="tile" style="border-left-color:var(--crit)"><div class="l">UPSET (pemenang L1 ≠ L2)</div><div class="v">\${upsets}</div><div class="s">\${(rows.length?upsets/rows.length*100:0).toFixed(0)}% skenario</div></div>
  </div>
  <div class="scroll"><table><thead><tr><th class="lbl">Sumber</th><th class="lbl">Tujuan/Wilayah</th><th>Demand</th><th>Tahun</th>
    <th class="lbl">Pemenang L1</th><th>$/MMBtu L1</th><th class="lbl">Pemenang L2</th><th>Kelas</th><th>$/MMBtu L2</th><th>SL</th><th>Catatan</th></tr></thead><tbody>\${body}</tbody></table></div>
  <div class="note"><b>UPSET</b> = kapal/topologi termurah di Layer 1 BUKAN pemenang setelah Layer 2 (speed-loss/TOM/SL). Inilah alasan broad pool wajib (Aturan 1 handoff).</div>\`;
}

// ====== heatmap generik: baris (src×scope×topo×year) × kolom demand ======
function pivotHeat(metricFn, colorFn, fmtFn){
  const demands = uniq(FUN.map(r=>r.demandPct)).sort(sortNum);
  const key=(r)=>[r.terminalName,r.scopeLabel,r.topology,r.year].join(' ∥ ');
  const groups=new Map();
  for(const r of FUN){ const k=key(r); if(!groups.has(k)) groups.set(k,{src:r.terminalName,scope:r.scopeLabel,topo:r.topology,year:r.year,byD:new Map()}); groups.get(k).byD.get(r.demandPct)||groups.get(k).byD.set(r.demandPct,[]); groups.get(k).byD.get(r.demandPct).push(r); }
  const srcs=uniq(FUN.map(r=>r.terminalName)), topos=uniq(FUN.map(r=>r.topology));
  const head=demands.map(d=>\`<th>\${d}%</th>\`).join('');
  const bodyRows=[...groups.values()].sort((a,b)=>(a.src+a.scope+a.topo+a.year).localeCompare(b.src+b.scope+b.topo+b.year)).map(g=>{
    const cells=demands.map(d=>{ const arr=g.byD.get(d); if(!arr) return '<td class="empty">–</td>';
      const m=metricFn(arr); if(m==null) return '<td class="empty">·</td>';
      const col=colorFn(m,arr); const lite=col&&col.lite;
      return \`<td class="cell\${lite?' lite':''}" style="background:\${col.c}" title="\${esc(col.tip||'')}">\${fmtFn(m)}</td>\`; }).join('');
    return \`<tr data-src="\${esc(g.src)}" data-topo="\${esc(g.topo)}"><td class="lbl">\${esc(g.src)}</td><td class="lbl">\${esc(g.scope)}</td><td><span class="pill" style="background:var(--s1);color:#fff">\${esc(g.topo)}</span></td><td>\${g.year}</td>\${cells}</tr>\`;
  }).join('');
  return {demands,srcs,topos,head,bodyRows};
}
function filterBar(srcs,topos,idp){ return \`<div class="filters">
  <label>Sumber <select id="\${idp}Src"><option value="">semua</option>\${srcs.map(s=>\`<option>\${esc(s)}</option>\`).join('')}</select></label>
  <label>Topologi <select id="\${idp}Topo"><option value="">semua</option>\${topos.map(t=>\`<option>\${esc(t)}</option>\`).join('')}</select></label></div>\`; }
function wireFilter(idp){ const s=$(idp+'Src'),t=$(idp+'Topo'),tbl=$(idp+'Tbl'); if(!s||!t||!tbl) return;
  const ap=()=>{tbl.querySelectorAll('tbody tr').forEach(r=>{r.style.display=((!s.value||r.dataset.src===s.value)&&(!t.value||r.dataset.topo===t.value))?'':'none';});};
  s.onchange=ap;t.onchange=ap; }

// ====== ANALISIS SL ======
function slTab(){
  const metric=(arr)=>{ const sel=arr.find(r=>r.selected)||arr.filter(r=>r.funnelStatus==='L2_PASS').sort((a,b)=>(b.serviceLevelPct||0)-(a.serviceLevelPct||0))[0]||arr[0]; return sel?sel.serviceLevelPct:null; };
  const color=(m,arr)=>{ const sel=arr.find(r=>r.selected)||arr[0]||{}; const c=slColor(m,sel.serviceLevelTargetPct)||{c:'#9c9c9c'};
    return {c:c.c,lite:c.lite,tip:\`SL \${f1(m)}% · target \${f1(sel.serviceLevelTargetPct)}% · kapal \${esc(sel.vessel||'-')} · \${STATUS[sel.funnelStatus]?.lbl||''}\`}; };
  const P=pivotHeat(metric,color,(m)=>f1(m));
  $('t-sl').innerHTML = \`\${filterBar(P.srcs,P.topos,'sl')}
  <div class="legend">
    <span><span class="sw" style="background:#0aac23"></span>≥ target</span>
    <span><span class="sw" style="background:#008a17"></span>−5%</span>
    <span><span class="sw" style="background:#fbb315"></span>−15%</span>
    <span><span class="sw" style="background:#f18a59"></span>−30%</span>
    <span><span class="sw" style="background:#dc3c3d"></span>jauh di bawah</span></div>
  <div class="scroll"><table id="slTbl"><thead><tr><th class="lbl">Sumber</th><th class="lbl">Tujuan/Wilayah</th><th>Topologi</th><th>Tahun</th>\${P.head}</tr></thead><tbody>\${P.bodyRows}</tbody></table></div>
  <div class="note">Nilai sel = Service Level (%) kapal terpilih. Warna relatif target per skenario; angka selalu tampil (bukan warna saja).</div>\`;
  wireFilter('sl');
}

// ====== PHASE DIAGRAM (pass-rate pool) ======
function phaseTab(){
  const metric=(arr)=>arr.length?arr.filter(r=>r.funnelStatus==='L2_PASS').length/arr.length:null;
  const color=(m)=>{ const c=ramp(BLUE,m); return {c, lite:liteBlue(c), tip:\`Pass-rate \${(m*100).toFixed(0)}% (\${(m).toFixed(2)})\`}; };
  const P=pivotHeat(metric,color,(m)=>Math.round(m*100)+'%');
  $('t-phase').innerHTML = \`\${filterBar(P.srcs,P.topos,'ph')}
  <div class="legend"><span>Pass-rate pool kandidat:</span>\${BLUE.map((c,i)=>\`<span><span class="sw" style="background:\${c}"></span>\${Math.round(i/(BLUE.length-1)*100)}%</span>\`).join('')}</div>
  <div class="scroll"><table id="phTbl"><thead><tr><th class="lbl">Sumber</th><th class="lbl">Tujuan/Wilayah</th><th>Topologi</th><th>Tahun</th>\${P.head}</tr></thead><tbody>\${P.bodyRows}</tbody></table></div>
  <div class="note">Fraksi kapal kandidat yang lolos L2 pada tiap tingkat demand — memperlihatkan "zona aman" vs "zona runtuh" tiap topologi.</div>\`;
  wireFilter('ph');
}

// ====== CUACA & RESPONS ======
function cuacaTab(){
  const sel=document.createElement('div');
  const draw=(mode)=>{
    const metric=(arr)=>{ const s=arr.find(r=>r.selected)||arr.filter(r=>r.funnelStatus==='L2_PASS')[0]||arr[0]; if(!s) return null;
      return mode==='shelter'? s.shelterH : mode==='reroute'? s.reroutes : s.weatherDowntimeH; };
    const all=[]; for(const r of FUN){ const v=mode==='shelter'?r.shelterH:mode==='reroute'?r.reroutes:r.weatherDowntimeH; if(v!=null) all.push(v); }
    const max=Math.max(1,...all);
    const color=(m)=>{ const c=ramp(ORANGE,max?m/max:0); return {c,lite:liteOr(c),tip:\`\${mode}: \${f1(m)}\`}; };
    const P=pivotHeat(metric,color,(m)=>f1(m));
    $('cuacaBody').innerHTML = \`\${filterBar(P.srcs,P.topos,'cx')}
      <div class="legend"><span>Intensitas (0 → maks \${f1(max)}):</span>\${ORANGE.map((c,i)=>\`<span><span class="sw" style="background:\${c}"></span></span>\`).join('')}</div>
      <div class="scroll"><table id="cxTbl"><thead><tr><th class="lbl">Sumber</th><th class="lbl">Tujuan/Wilayah</th><th>Topologi</th><th>Tahun</th>\${P.head}</tr></thead><tbody>\${P.bodyRows}</tbody></table></div>\`;
    wireFilter('cx');
  };
  $('t-cuaca').innerHTML = \`<div class="filters">
    <label>Metrik <select id="cxMode"><option value="shelter">Jam shelter / tahun</option><option value="reroute">Jumlah reroute</option><option value="downtime">Jam weather downtime</option></select></label></div>
    <div id="cuacaBody"></div>
    <div class="note">Respons cuaca kapal terpilih per tingkat demand & topologi (VWRM reroute/shelter + weather downtime).</div>\`;
  $('cxMode').onchange=(e)=>draw(e.target.value); draw('shelter');
}

// ====== TABEL MENTAH ======
function tabelTab(){
  const cols=['scenarioId','terminalName','scopeLabel','topology','outputClass','demandPct','year','vessel','l1Rank','l1CostUsdMmbtu','funnelStatus','serviceLevelPct','serviceLevelTargetPct','fillRatePct','vesselAvailPct','reroutes','shelterH','waitBerthH','l2CostUsdMmbtu','selected'];
  const srcs=uniq(FUN.map(r=>r.terminalName)), topos=uniq(FUN.map(r=>r.topology)), stats=uniq(FUN.map(r=>r.funnelStatus));
  $('t-tabel').innerHTML = \`<div class="filters">
    <label>Sumber <select id="tbSrc"><option value="">semua</option>\${srcs.map(s=>\`<option>\${esc(s)}</option>\`).join('')}</select></label>
    <label>Topologi <select id="tbTopo"><option value="">semua</option>\${topos.map(t=>\`<option>\${esc(t)}</option>\`).join('')}</select></label>
    <label>Status <select id="tbStat"><option value="">semua</option>\${stats.map(s=>\`<option>\${esc(s)}</option>\`).join('')}</select></label>
    <input type="search" id="tbQ" placeholder="cari kapal / scenarioId…">
    <button class="btn" id="tbCsv">⬇ Export CSV (terfilter)</button>
    <span class="muted" id="tbCount"></span></div>
    <div class="scroll"><table id="tbTbl"><thead><tr>\${cols.map(c=>\`<th class="lbl">\${c}</th>\`).join('')}</tr></thead><tbody></tbody></table></div>\`;
  const tb=$('tbTbl').querySelector('tbody');
  const render=()=>{
    const s=$('tbSrc').value,t=$('tbTopo').value,st=$('tbStat').value,q=$('tbQ').value.toLowerCase();
    const rows=FUN.filter(r=>(!s||r.terminalName===s)&&(!t||r.topology===t)&&(!st||r.funnelStatus===st)&&(!q||(r.vessel+' '+r.scenarioId).toLowerCase().includes(q)));
    tb.innerHTML=rows.slice(0,3000).map(r=>\`<tr>\${cols.map(c=>{ let v=r[c];
      if(c==='funnelStatus'){const z=STATUS[v]||{};return \`<td><span class="pill" style="background:\${z.c};color:\${z.t}">\${z.ic||''} \${esc(v)}</span></td>\`;}
      if(c==='selected') return \`<td>\${v?'★':''}</td>\`;
      if(['l1CostUsdMmbtu','serviceLevelPct','serviceLevelTargetPct','fillRatePct','vesselAvailPct','shelterH','waitBerthH','l2CostUsdMmbtu'].includes(c)) v=f1(v);
      return \`<td class="\${['scenarioId','terminalName','scopeLabel','vessel'].includes(c)?'lbl':''}">\${esc(v)}</td>\`; }).join('')}</tr>\`).join('');
    $('tbCount').textContent=\`\${rows.length} baris\${rows.length>3000?' (tampil 3000)':''}\`;
    $('tbCsv').onclick=()=>{ const head=cols.join(','); const body=rows.map(r=>cols.map(c=>{const v=r[c];return v==null?'':'"'+String(v).replace(/"/g,'""')+'"';}).join(',')).join('\\n');
      const blob=new Blob([head+'\\n'+body],{type:'text/csv'}); const a=document.createElement('a'); a.href=URL.createObjectURL(blob); a.download='funnel_terfilter.csv'; a.click(); };
  };
  ['tbSrc','tbTopo','tbStat'].forEach(id=>$(id).onchange=render); $('tbQ').oninput=render; render();
}
</script></body></html>`;
}

(async () => {
  const kpi = loadKpi();
  const funnel = loadFunnel();
  const html = build(kpi, funnel);
  fs.mkdirSync(OUT, { recursive: true });
  const htmlPath = path.join(OUT, 'report.html');
  fs.writeFileSync(htmlPath, html);
  console.log(`HTML : ${htmlPath}  (${kpi.length} kombinasi, ${funnel.length} kandidat funnel)`);
  if (WRITE_DOCS) {
    try { fs.mkdirSync(path.dirname(DOCS_PATH), { recursive: true }); fs.writeFileSync(DOCS_PATH, html); console.log(`Docs : ${DOCS_PATH}  (dashboard Energis — menimpa salinan contoh)`); }
    catch (e) { console.error('Gagal tulis docs:', e.message); }
  }
  if (!kpi.length && !funnel.length) console.log('Catatan: belum ada hasil sweep — dashboard dibuat dalam keadaan kosong (shell bisa dibuka).');

  let puppeteer = null;
  try { puppeteer = require('puppeteer'); } catch (_) { /* opsional */ }
  if (puppeteer && (kpi.length || funnel.length)) {
    const browser = await puppeteer.launch({ headless: 'new' });
    const page = await browser.newPage();
    await page.setContent(html, { waitUntil: 'networkidle0' });
    const pdfPath = path.join(OUT, 'report.pdf');
    await page.pdf({ path: pdfPath, format: 'A2', landscape: true, printBackground: true, margin: { top: '12mm', bottom: '12mm', left: '10mm', right: '10mm' } });
    await browser.close();
    console.log('PDF  :', pdfPath);
  } else if (!puppeteer) {
    console.log('PDF  : dilewati (paket "puppeteer" belum terpasang). Untuk PDF otomatis: npm i -D puppeteer. Atau buka report.html → Ctrl+P → Save as PDF.');
  }
})().catch((e) => { console.error('FATAL', e && e.stack ? e.stack : e); process.exit(1); });
