/* Klien report sensitivitas Layer 1 → Layer 2 (disisipkan apa adanya oleh benchmarkReport.js). */
'use strict';
const RAW = JSON.parse(document.getElementById('data').textContent);
const FUN = RAW.rows.map((a) => Object.fromEntries(RAW.cols.map((c, i) => [c, RAW.dict[c] && a[i] != null ? RAW.dict[c][a[i]] : a[i]])));
// Jam tertahan cuaca per kapal per tahun = tunggu di pelabuhan + berhenti/berlindung di laut
const yearH = (y) => (y % 4 === 0 ? 8784 : 8760);
for (const r of FUN) r.holdH = r.downtimePctFleet == null ? null : (r.downtimePctFleet / 100) * yearH(+r.year);
const KPI = RAW.kpi;
const $ = (id) => document.getElementById(id);
const esc = (s) => String(s == null ? '' : s).replace(/[&<>"]/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;' }[c]));
const uniq = (a) => [...new Set(a)];
const ok = (v) => v != null && Number.isFinite(+v);
const fmt = (v, d = 1) => (ok(v) ? (+v).toLocaleString('id-ID', { minimumFractionDigits: d, maximumFractionDigits: d }) : '–');
const median = (a) => { const s = a.filter(ok).map(Number).sort((x, y) => x - y); return s.length ? (s[(s.length - 1) >> 1] + s[s.length >> 1]) / 2 : null; };
const groupBy = (a, f) => { const m = new Map(); for (const x of a) { const k = f(x); (m.get(k) || m.set(k, []).get(k)).push(x); } return m; };
const cmp = (a, b) => (a == null) - (b == null) || (typeof a === 'string' || typeof b === 'string' ? String(a).localeCompare(String(b), 'id', { numeric: true }) : a - b);

const TOPO = { 'point-to-point': ['Point-to-point', 'var(--s1)'], 'milk-run': ['Milk-run', 'var(--s2)'], 'hub-spoke': ['Hub-spoke', 'var(--s3)'], hybrid: ['Hybrid', 'var(--s4)'] };
const TOPO_ORDER = Object.keys(TOPO);
const topoName = (t) => (TOPO[t] || [t])[0], topoColor = (t) => (TOPO[t] || [0, 'var(--ink2)'])[1];
const STATUS = {
  L2_PASS: ['Lolos', '✓', 'var(--good)'], L2_FAIL_SL: ['Service level kurang', '▲', 'var(--warn)'], L2_FAIL_TOM: ['Bongkar/muat batal', '⚓', 'var(--serious)'],
  L2_FAIL_COMPAT: ['Tidak cocok dermaga', '⊘', '#8f3a10'], L2_FAIL_TANK: ['Tangki kapal habis', '○', '#8f3a10'], L2_NO_SL: ['Service level tidak tersedia', '–', 'var(--ink2)'], L2_ERROR: ['Galat', '✕', 'var(--crit)'],
};
const statusCell = (k) => { const s = STATUS[k] || [k, '?', 'var(--ink2)']; return `<span class="st"><i style="color:${s[2]}">${s[1]}</i>${esc(s[0])}</span>`; };

/* ---------- penyaring global ---------- */
const targets = uniq(FUN.map((r) => r.serviceLevelTargetPct).filter(ok));
const F = { terminalName: '', scopeLabel: '', topology: '', demandPct: '', year: '', thr: targets[0] ?? 80, basis: 'median', arena: 'all' };
const options = (vals, all) => (all ? `<option value="">${all}</option>` : '') + vals.map(([v, l]) => `<option value="${esc(v)}">${esc(l)}</option>`).join('');
const valuesOf = (k) => uniq(FUN.map((r) => r[k])).sort(cmp);
const FILTERS = [
  ['terminalName', 'Sumber', options(valuesOf('terminalName').map((v) => [v, v]), 'Semua')],
  ['scopeLabel', 'Jaringan', options(valuesOf('scopeLabel').map((v) => [v, v]), 'Semua')],
  ['topology', 'Topologi', options(TOPO_ORDER.filter((t) => FUN.some((r) => r.topology === t)).map((v) => [v, topoName(v)]), 'Semua')],
  ['demandPct', 'Demand', options(valuesOf('demandPct').map((v) => [v, `${v}%`]), 'Semua')],
  ['year', 'Tahun cuaca', options(valuesOf('year').map((v) => [v, v]), 'Semua')],
  ['thr', 'Target service level', options(uniq([...targets, 75, 80, 85, 90, 95, 97]).sort((a, b) => a - b).map((v) => [v, `${v}%${targets.includes(v) ? ' (target run)' : ''}`]))],
  ['basis', 'Nilai tiap skenario', options([['median', 'Median semua kandidat'], ['l1', 'Kapal termurah Layer 1'], ['l2', 'Pemenang Layer 2 (atau SL tertinggi)']])],
  ['arena', 'Persaingan pemenang', options([['all', 'Lintas topologi'], ['topo', 'Per topologi']])],
];
$('filters').innerHTML = FILTERS.map(([k, l, o]) => `<label>${l}<select data-k="${k}">${o}</select></label>`).join('');
for (const s of $('filters').querySelectorAll('select')) { s.value = F[s.dataset.k]; s.onchange = () => { F[s.dataset.k] = s.value; draw(); }; }

const statusOf = (r) => (['L2_FAIL_TOM', 'L2_FAIL_COMPAT', 'L2_FAIL_TANK', 'L2_NO_SL', 'L2_ERROR'].includes(r.funnelStatus) ? r.funnelStatus : ok(r.serviceLevelPct) && r.serviceLevelPct >= +F.thr ? 'L2_PASS' : 'L2_FAIL_SL');
function slice() {
  const keys = ['terminalName', 'scopeLabel', 'topology', 'demandPct', 'year'].filter((k) => F[k] !== '');
  return FUN.filter((r) => keys.every((k) => String(r[k]) === F[k])).map((r) => ({ ...r, st: statusOf(r), l1Drop: ok(r.l1ServiceLevelPct) && ok(r.serviceLevelPct) ? r.l1ServiceLevelPct - r.serviceLevelPct : null }));
}
/** Peringkat L1 (biaya) dan L2 (lolos dulu, lalu biaya; gagal menurut SL) di dalam satu arena persaingan. */
function rankArenas(rows) {
  const arenas = [...groupBy(rows, (r) => r.scenarioId + (F.arena === 'topo' ? `|${r.topology}` : '')).values()];
  for (const a of arenas) {
    [...a].sort((x, y) => cmp(x.l1CostUsdMmbtu, y.l1CostUsdMmbtu)).forEach((r, i) => { r.r1 = i + 1; });
    [...a].sort((x, y) => (y.st === 'L2_PASS') - (x.st === 'L2_PASS') || (x.st === 'L2_PASS' ? cmp(x.l2CostUsdMmbtu, y.l2CostUsdMmbtu) : (y.serviceLevelPct ?? -1) - (x.serviceLevelPct ?? -1))).forEach((r, i) => { r.r2 = i + 1; });
  }
  return arenas;
}
/** Satu nilai per skenario × topologi menurut pilihan "Nilai tiap skenario". */
function valueOf(rows, key) {
  if (!rows.length) return null;
  if (F.basis === 'median') return median(rows.map((r) => r[key]));
  const pick = F.basis === 'l1' ? [...rows].sort((a, b) => cmp(a.l1CostUsdMmbtu, b.l1CostUsdMmbtu))[0]
    : [...rows].sort((x, y) => (y.st === 'L2_PASS') - (x.st === 'L2_PASS') || (x.st === 'L2_PASS' ? cmp(x.l2CostUsdMmbtu, y.l2CostUsdMmbtu) : (y.serviceLevelPct ?? -1) - (x.serviceLevelPct ?? -1)))[0];
  return ok(pick[key]) ? +pick[key] : null;
}
const cellsOf = (rows) => [...groupBy(rows, (r) => `${r.scenarioId}|${r.topology}`).values()];
/** Rata-rata tengah lintas skenario pada satu tingkat demand. */
const curve = (rows, key) => [...groupBy(rows, (r) => r.demandPct)].map(([x, a]) => ({ x: +x, y: median(cellsOf(a).map((c) => valueOf(c, key))) })).filter((p) => ok(p.y)).sort((a, b) => a.x - b.x);

/* ---------- tooltip ---------- */
const tip = $('tip');
const showTip = (e, html) => { tip.innerHTML = html; tip.style.display = 'block'; const w = tip.offsetWidth, h = tip.offsetHeight; tip.style.left = `${Math.min(innerWidth - w - 8, e.clientX + 14)}px`; tip.style.top = `${Math.max(8, Math.min(innerHeight - h - 8, e.clientY - h - 10))}px`; };
const hideTip = () => { tip.style.display = 'none'; };
document.addEventListener('pointermove', (e) => { const c = e.target.closest?.('[data-tip]'); if (c) showTip(e, c.dataset.tip); else if (!e.target.closest?.('svg[data-chart]')) hideTip(); });
document.addEventListener('focusin', (e) => { const c = e.target.closest?.('[data-tip]'); if (c) { const b = c.getBoundingClientRect(); showTip({ clientX: b.left, clientY: b.top }, c.dataset.tip); } });

/* ---------- grafik garis ---------- */
const CHARTS = new Map(); let chartId = 0;
function niceTicks(lo, hi, n = 4) { const raw = (hi - lo) / n || 1, p = 10 ** Math.floor(Math.log10(raw)), step = [1, 2, 2.5, 5, 10].map((m) => m * p).find((s) => s >= raw) || raw; const out = []; for (let v = Math.floor(lo / step) * step; v < hi + step * 0.999; v += step) out.push(+v.toFixed(6)); return out; }
function lineChart(series, { unit = '', d = 1, max, ref, W = 420, H = 230, labels = false } = {}) {
  series = series.filter((s) => s.pts.length); if (!series.length) return '<p class="note">Belum ada data untuk pilihan ini.</p>';
  const m = { l: 44, r: labels ? 96 : 14, t: 10, b: 34 }, all = series.flatMap((s) => s.pts), xs = uniq(all.map((p) => p.x)).sort((a, b) => a - b);
  let lo = Math.min(...all.map((p) => p.y), ref ? ref.v : Infinity), hi = Math.max(...all.map((p) => p.y), ref ? ref.v : -Infinity);
  if (lo > 0 && lo < hi * 0.5) lo = 0; const tk = niceTicks(lo, hi).filter((v) => max == null || v <= max); lo = tk[0]; hi = Math.max(tk[tk.length - 1], max != null ? Math.min(hi, max) : -Infinity);
  const x0 = Math.min(0, xs[0]), x1 = Math.max(xs[xs.length - 1], xs[0] + 1), X = (v) => m.l + ((v - x0) / (x1 - x0)) * (W - m.l - m.r), Y = (v) => H - m.b - ((v - lo) / (hi - lo || 1)) * (H - m.t - m.b);
  const xt = niceTicks(x0, x1, 4).filter((v) => v <= x1); const id = ++chartId; CHARTS.set(id, { series, xs, X, W, H, m, unit, d, ref });
  const ends = labels ? series.map((s) => ({ s, y: Y(s.pts[s.pts.length - 1].y) })).sort((a, b) => a.y - b.y) : []; const spaced = ends.every((e, i) => !i || e.y - ends[i - 1].y > 12);
  return `<svg data-chart="${id}" viewBox="0 0 ${W} ${H}" role="img" aria-label="${esc(series.map((s) => s.name).join(', '))}">
    ${tk.map((v) => `<line x1="${m.l}" x2="${W - m.r}" y1="${Y(v)}" y2="${Y(v)}" stroke="var(--grid)"/><text x="${m.l - 6}" y="${Y(v) + 4}" text-anchor="end">${fmt(v, v % 1 ? 1 : 0)}</text>`).join('')}
    <line x1="${m.l}" x2="${W - m.r}" y1="${H - m.b}" y2="${H - m.b}" stroke="var(--axis)"/>
    ${xt.map((v) => `<text x="${X(v)}" y="${H - m.b + 15}" text-anchor="middle">${v}%</text>`).join('')}<text x="${(m.l + W - m.r) / 2}" y="${H - 4}" text-anchor="middle">Demand terhadap RUPTL</text>
    ${ref ? `<line x1="${m.l}" x2="${W - m.r}" y1="${Y(ref.v)}" y2="${Y(ref.v)}" stroke="var(--ink2)" stroke-width="1.5" stroke-dasharray="6 4"/><text x="${W - m.r}" y="${Y(ref.v) - 5}" text-anchor="end">${esc(ref.name)} ${fmt(ref.v, 0)}${unit}</text>` : ''}
    ${series.map((s) => `<path d="${s.pts.map((p, i) => `${i ? 'L' : 'M'}${X(p.x).toFixed(1)} ${Y(p.y).toFixed(1)}`).join('')}" fill="none" stroke="${s.color}" stroke-width="2" stroke-linejoin="round" stroke-linecap="round"/>${s.pts.length < 9 ? s.pts.map((p) => `<circle cx="${X(p.x)}" cy="${Y(p.y)}" r="4" fill="${s.color}" stroke="var(--surface)" stroke-width="2"/>`).join('') : ''}`).join('')}
    ${spaced ? ends.map((e) => `<text x="${W - m.r + 8}" y="${e.y + 4}">${esc(e.s.name)}</text>`).join('') : ''}<line class="cross" y1="${m.t}" y2="${H - m.b}" stroke="var(--axis)" visibility="hidden"/></svg>`;
}
document.addEventListener('pointermove', (e) => {
  const svg = e.target.closest?.('svg[data-chart]'); if (!svg) return; const c = CHARTS.get(+svg.dataset.chart), b = svg.getBoundingClientRect(), px = ((e.clientX - b.left) / b.width) * c.W;
  const x = c.xs.reduce((a, v) => (Math.abs(c.X(v) - px) < Math.abs(c.X(a) - px) ? v : a)); const l = svg.querySelector('.cross'); l.setAttribute('x1', c.X(x)); l.setAttribute('x2', c.X(x)); l.setAttribute('visibility', 'visible');
  svg.onpointerleave = () => { l.setAttribute('visibility', 'hidden'); hideTip(); };
  showTip(e, `<span>Demand ${x}%</span><br>${c.series.map((s) => { const p = s.pts.find((q) => q.x === x); return `<i style="background:${s.color}"></i><b>${p ? fmt(p.y, c.d) + c.unit : '–'}</b> <span>${esc(s.name)}</span>`; }).join('<br>')}${c.ref ? `<br><span>${esc(c.ref.name)} ${fmt(c.ref.v, 0)}${c.unit}</span>` : ''}`);
});
const legend = (items, cls = 'ln') => `<div class="legend">${items.map(([n, c]) => `<span><i class="${cls}" style="background:${c}"></i>${esc(n)}</span>`).join('')}</div>`;
const seriesTable = (blocks) => `<details><summary>Lihat angka sebagai tabel</summary><div class="scroll"><table><thead><tr><th class="t">Topologi</th><th class="t">Ukuran</th>${blocks.xs.map((x) => `<th>${x}%</th>`).join('')}</tr></thead><tbody>${blocks.rows.map((r) => `<tr><td class="t">${esc(r[0])}</td><td class="t">${esc(r[1])}</td>${blocks.xs.map((x) => `<td>${fmt(r[2].find((p) => p.x === x)?.y, blocks.d ?? 1)}</td>`).join('')}</tr>`).join('')}</tbody></table></div></details>`;

/* ---------- tabel yang bisa disortir & dikelompokkan ---------- */
const GRID = {};
/** cols: [kunci, judul, {t:teks, f:format(v,r), d:desimal}] · groups: [[kunci, judul]] · summary(rows) → teks baris kelompok */
function grid(id, cols, rows, { sort, desc = false, groups = [], group = '', summary, csv } = {}) {
  const st = GRID[id] ||= { sort, desc, group, limit: 300 }; const host = $(id); const col = (k) => cols.find((c) => c[0] === k);
  const paint = () => {
    const sorted = [...rows].sort((a, b) => { const x = a[st.sort], y = b[st.sort]; return x == null || y == null ? cmp(x, y) : (st.desc ? -1 : 1) * cmp(x, y); });
    const cell = (r) => cols.map(([k, , o = {}]) => `<td class="${o.t ? 't' : ''}${o.w ? ' wrap' : ''}">${o.f ? o.f(r[k], r) : o.t ? esc(r[k] ?? '–') : fmt(r[k], o.d ?? 1)}</td>`).join('');
    const line = (r) => `<tr>${cell(r)}</tr>`; let body = '', shown = 0; const gs = st.group ? [...groupBy(sorted, (r) => r[st.group])].sort((a, b) => cmp(a[0], b[0])) : [[null, sorted]];
    for (const [g, a] of gs) { if (st.group) body += `<tr class="g"><td colspan="${cols.length}">${esc(groups.find((x) => x[0] === st.group)[1])}: ${esc(st.group === 'topology' ? topoName(g) : g ?? '–')} — ${a.length} baris${summary ? ` · ${summary(a)}` : ''}</td></tr>`; const take = a.slice(0, Math.max(0, st.limit - shown)); shown += take.length; body += take.map(line).join(''); }
    host.innerHTML = `<div class="tools">${groups.length ? `<label>Kelompokkan menurut<select class="gs">${options(groups, 'Tanpa kelompok')}</select></label>` : ''}<label>Urutkan menurut<select class="ss">${options(cols.map((c) => [c[0], c[1]]))}</select></label><button class="btn dir">${st.desc ? 'Terbesar dulu' : 'Terkecil dulu'}</button>${csv ? '<button class="btn csv">Unduh CSV</button>' : ''}<span class="note">${rows.length} baris${shown < rows.length ? `, ditampilkan ${shown}` : ''}</span></div>
      <div class="scroll"><table><thead><tr>${cols.map(([k, l, o = {}]) => `<th class="s ${o.t ? 't' : ''}" data-k="${k}" tabindex="0" aria-sort="${st.sort === k ? (st.desc ? 'descending' : 'ascending') : 'none'}">${esc(l)}${st.sort === k ? (st.desc ? ' ↓' : ' ↑') : ''}</th>`).join('')}</tr></thead><tbody>${body || `<tr><td class="t" colspan="${cols.length}">Tidak ada baris untuk pilihan ini.</td></tr>`}</tbody></table></div>${shown < rows.length ? '<button class="btn more" style="margin-top:8px">Tampilkan lebih banyak</button>' : ''}`;
    const setSort = (k) => { if (st.sort === k) st.desc = !st.desc; else { st.sort = k; st.desc = !col(k)?.[2]?.t; } paint(); };
    host.querySelectorAll('th.s').forEach((h) => { h.onclick = () => setSort(h.dataset.k); h.onkeydown = (e) => { if (e.key === 'Enter') setSort(h.dataset.k); }; });
    const gsel = host.querySelector('.gs'); if (gsel) { gsel.value = st.group; gsel.onchange = () => { st.group = gsel.value; paint(); }; }
    const ssel = host.querySelector('.ss'); ssel.value = st.sort; ssel.onchange = () => { st.sort = ssel.value; paint(); }; host.querySelector('.dir').onclick = () => { st.desc = !st.desc; paint(); };
    const more = host.querySelector('.more'); if (more) more.onclick = () => { st.limit += 1000; paint(); };
    if (csv) host.querySelector('.csv').onclick = () => { const q = (v) => (v == null ? '' : `"${String(v).replace(/"/g, '""')}"`); const a = document.createElement('a'); a.href = URL.createObjectURL(new Blob([`\ufeff${[cols.map((c) => c[0]).join(','), ...sorted.map((r) => cols.map((c) => q(r[c[0]])).join(','))].join('\n')}`], { type: 'text/csv' })); a.download = csv; a.click(); };
  };
  paint();
}
const GROUPS = [['demandPct', 'Demand (%)'], ['scopeLabel', 'Jaringan'], ['topology', 'Topologi'], ['year', 'Tahun cuaca'], ['terminalName', 'Sumber']];

/* ---------- uji hipotesis ---------- */
function spearman(p) { if (p.length < 4) return null; const rk = (v) => { const s = [...v].sort((a, b) => a - b); return v.map((x) => (s.indexOf(x) + s.lastIndexOf(x)) / 2); }; const a = rk(p.map((q) => q[0])), b = rk(p.map((q) => q[1])), m = (a.length - 1) / 2; let n = 0, u = 0, v = 0; a.forEach((x, i) => { n += (x - m) * (b[i] - m); u += (x - m) ** 2; v += (b[i] - m) ** 2; }); return u && v ? n / Math.sqrt(u * v) : 0; }
const verdict = (yes, n) => (n < 3 ? ['?', 'Data belum cukup', 'var(--ink2)'] : yes / n >= 0.65 ? ['✓', 'Didukung data', 'var(--good)'] : yes / n <= 0.35 ? ['✕', 'Tidak didukung data', 'var(--crit)'] : ['▲', 'Campuran', 'var(--warn)']);
function pairHubMilk(rows, key) {
  const out = []; for (const a of groupBy(rows, (r) => r.scenarioId).values()) { const h = median(a.filter((r) => r.topology === 'hub-spoke').map((r) => r[key])), m = median(a.filter((r) => r.topology === 'milk-run').map((r) => r[key])); if (ok(h) && ok(m)) out.push({ demandPct: a[0].demandPct, numNodes: a[0].numNodes, h, m }); } return out;
}
function trend(rows, key, topos) {
  let yes = 0, n = 0; const med = []; for (const a of groupBy(rows.filter((r) => topos.includes(r.topology)), (r) => [r.terminalName, r.scopeLabel, r.topology, r.year].join('|')).values()) { const c = [...groupBy(a, (r) => +r.demandPct)].map(([x, b]) => [x, median(b.map((r) => r[key]))]).filter((p) => ok(p[1])); const s = spearman(c); if (s != null) { n++; med.push(s); if (s < -0.2) yes++; } } return { yes, n, rho: median(med) };
}
function hypotheses(rows) {
  const p = pairHubMilk(rows, 'weatherSlDropPct'), py = p.filter((x) => x.h < x.m).length, tl = trend(rows, 'weatherSlDropPct', TOPO_ORDER), ts = trend(rows, 'shelterHPerShip', ['milk-run', 'hub-spoke']), th = trend(rows, 'holdH', ['milk-run', 'hub-spoke']);
  return { p, list: [
    ['Hub-spoke lebih tahan cuaca daripada milk-run', verdict(py, p.length), p.length ? `Penurunan SL karena cuaca hub-spoke lebih kecil pada ${py} dari ${p.length} skenario. Median hub-spoke ${fmt(median(p.map((x) => x.h)))} poin, milk-run ${fmt(median(p.map((x) => x.m)))} poin.` : 'Butuh skenario yang memuat kedua topologi.'],
    ['Demand besar lebih tahan terhadap penurunan SL', verdict(tl.yes, tl.n), tl.n ? `Penurunan SL mengecil saat demand naik pada ${tl.yes} dari ${tl.n} deret (korelasi peringkat median ${fmt(tl.rho, 2)}).` : 'Butuh sedikitnya 4 tingkat demand per deret.'],
    ['Jam shelter per kapal turun dari demand kecil ke besar', verdict(ts.yes, ts.n), ts.n ? `Menurun pada ${ts.yes} dari ${ts.n} deret milk-run dan hub-spoke (korelasi peringkat median ${fmt(ts.rho, 2)}).` : 'Butuh sedikitnya 4 tingkat demand per deret.'],
    ['Jam tertahan cuaca per kapal (pelabuhan + laut) turun dari demand kecil ke besar', verdict(th.yes, th.n), th.n ? `Menurun pada ${th.yes} dari ${th.n} deret milk-run dan hub-spoke (korelasi peringkat median ${fmt(th.rho, 2)}).` : 'Butuh sedikitnya 4 tingkat demand per deret.'],
  ] };
}

/* ---------- tab ---------- */
const tile = (l, v, d = '') => `<div class="tile"><div class="l">${l}</div><div class="v">${v}</div><div class="d">${d}</div></div>`;
const share = (a, b) => (b ? `${fmt((100 * a) / b, 0)}%` : '–');
const topos = (rows) => TOPO_ORDER.filter((t) => rows.some((r) => r.topology === t));
const TABS = {
  Ringkasan(rows, el) {
    const ar = rankArenas(rows), pass = rows.filter((r) => r.st === 'L2_PASS').length, some = ar.filter((a) => a.some((r) => r.st === 'L2_PASS')).length;
    const changed = ar.filter((a) => { const w = a.find((r) => r.r2 === 1); return w.st === 'L2_PASS' && w.r1 !== 1; }).length, H = hypotheses(rows);
    const cnt = [...groupBy(rows, (r) => r.st)].sort((a, b) => Object.keys(STATUS).indexOf(a[0]) - Object.keys(STATUS).indexOf(b[0]));
    el.innerHTML = `<div class="tiles">${tile('Kandidat diuji', fmt(rows.length, 0), `${ar.length} persaingan, ${KPI.total} kombinasi (${KPI.problem} galat)`)}${tile('Kandidat lolos Layer 2', fmt(pass, 0), `${share(pass, rows.length)} pada target ${F.thr}%`)}${tile('Persaingan dengan kapal lolos', `${some} / ${ar.length}`, 'sedikitnya satu kandidat lolos')}${tile('Pemenang berubah', fmt(changed, 0), `${share(changed, some)} dari yang punya pemenang`)}</div>
    <div class="card"><h2>Hasil per topologi</h2><div class="scroll"><table><thead><tr><th class="t">Topologi</th><th>Kandidat</th><th>Lolos</th><th>SL Layer 1</th><th>SL laut tenang</th><th>SL cuaca nyata</th><th>Turun karena cuaca</th><th>Tertahan cuaca/kapal (jam)</th><th>di antaranya shelter (jam)</th><th>Kapal terpakai</th></tr></thead><tbody>${topos(rows).map((t) => { const a = rows.filter((r) => r.topology === t), m = (k) => median(a.map((r) => r[k])); return `<tr><td class="t">${topoName(t)}</td><td>${a.length}</td><td>${share(a.filter((r) => r.st === 'L2_PASS').length, a.length)}</td><td>${fmt(m('l1ServiceLevelPct'))}%</td><td>${fmt(m('calmServiceLevelPct'))}%</td><td>${fmt(m('serviceLevelPct'))}%</td><td>${fmt(m('weatherSlDropPct'))} poin</td><td>${fmt(m('holdH'), 0)}</td><td>${fmt(m('shelterHPerShip'), 0)}</td><td>${fmt(m('utilizationPct'), 0)}%</td></tr>`; }).join('')}</tbody></table></div><p class="note">Median semua kandidat. SL = service level lokasi terendah. Selisih Layer 1 ke laut tenang berasal dari jadwal dan stok nyata; selisih laut tenang ke cuaca nyata murni dari cuaca.</p></div>
    <div class="card"><h2>Uji hipotesis</h2><div class="scroll"><table><thead><tr><th class="t">Hipotesis</th><th class="t">Hasil</th><th class="t">Dasar</th></tr></thead><tbody>${H.list.map(([a, v, d]) => `<tr><td class="t">${a}</td><td class="t"><span class="st"><i style="color:${v[2]}">${v[0]}</i>${v[1]}</span></td><td class="wrap">${d}</td></tr>`).join('')}</tbody></table></div>
    ${H.p.length ? `<details open><summary>Penurunan SL karena cuaca menurut demand: hub-spoke dibanding milk-run</summary><div class="scroll"><table><thead><tr><th>Demand</th><th>Skenario</th><th>Hub-spoke (poin)</th><th>Milk-run (poin)</th><th>Hub-spoke lebih tahan</th></tr></thead><tbody>${[...groupBy(H.p, (x) => x.demandPct)].sort((a, b) => a[0] - b[0]).map(([d, a]) => `<tr><td>${d}%</td><td>${a.length}</td><td>${fmt(median(a.map((x) => x.h)))}</td><td>${fmt(median(a.map((x) => x.m)))}</td><td>${a.filter((x) => x.h < x.m).length} / ${a.length}</td></tr>`).join('')}</tbody></table></div></details>` : ''}</div>
    <div class="card"><h2>Status semua kandidat</h2><div class="scroll"><table><thead><tr><th class="t">Status</th><th>Kandidat</th><th>Porsi</th></tr></thead><tbody>${cnt.map(([k, a]) => `<tr><td class="t">${statusCell(k)}</td><td>${a.length}</td><td>${share(a.length, rows.length)}</td></tr>`).join('')}</tbody></table></div></div>`;
  },
  'Layer 1 vs Layer 2'(rows, el) {
    const T = topos(rows), S = [['l1ServiceLevelPct', 'Layer 1', 'var(--s1)'], ['calmServiceLevelPct', 'Layer 2 laut tenang', 'var(--s3)'], ['serviceLevelPct', 'Layer 2 cuaca nyata', 'var(--s2)']], C = [['l1CostUsdMmbtu', 'Layer 1', 'var(--s1)'], ['l2CostUsdMmbtu', 'Layer 2', 'var(--s2)']];
    const xs = valuesOf('demandPct').map(Number).filter((x) => rows.some((r) => +r.demandPct === x)); const make = (def, o) => T.map((t) => { const a = rows.filter((r) => r.topology === t); return `<div><h3>${topoName(t)}</h3>${lineChart(def.map(([k, name, color]) => ({ name, color, pts: curve(a, k) })), o)}</div>`; }).join('');
    const table = (def, d) => seriesTable({ xs, d, rows: T.flatMap((t) => def.map(([k, n]) => [topoName(t), n, curve(rows.filter((r) => r.topology === t), k)])) });
    const byTopo = (k) => T.map((t) => ({ name: topoName(t), color: topoColor(t), pts: curve(rows.filter((r) => r.topology === t), k) })); const tl = legend(T.map((t) => [topoName(t), topoColor(t)]));
    el.innerHTML = `<div class="card"><h2>Service level: rencana Layer 1 dan hasil Layer 2</h2><p class="note">Service level lokasi terendah (%).</p>${legend(S.map((s) => [s[1], s[2]]))}<div class="multi">${make(S, { unit: '%', max: 100, ref: { v: +F.thr, name: 'Target' } })}</div>${table(S)}</div>
    <div class="multi"><div class="card"><h2>Penurunan service level karena cuaca</h2><p class="note">Laut tenang dikurangi cuaca nyata (poin %).</p>${tl}${lineChart(byTopo('weatherSlDropPct'), { unit: ' poin', W: 560, H: 280, labels: true })}${seriesTable({ xs, rows: T.map((t) => [topoName(t), 'Turun (poin)', curve(rows.filter((r) => r.topology === t), 'weatherSlDropPct')]) })}</div>
    <div class="card"><h2>Jam tertahan cuaca per kapal per tahun</h2><p class="note">Menunggu di pelabuhan ditambah berhenti atau berlindung di laut.</p>${tl}${lineChart(byTopo('holdH'), { unit: ' jam', d: 0, W: 560, H: 280, labels: true })}${seriesTable({ xs, d: 0, rows: T.map((t) => [topoName(t), 'Tertahan/kapal (jam)', curve(rows.filter((r) => r.topology === t), 'holdH')]) })}</div>
    <div class="card"><h2>Jam shelter per kapal per tahun</h2><p class="note">Dibagi jumlah kapal, sehingga topologi dengan armada berbeda sebanding.</p>${tl}${lineChart(byTopo('shelterHPerShip'), { unit: ' jam', d: 0, W: 560, H: 280, labels: true })}${seriesTable({ xs, d: 0, rows: T.map((t) => [topoName(t), 'Shelter/kapal (jam)', curve(rows.filter((r) => r.topology === t), 'shelterHPerShip')]) })}</div></div>
    <div class="card"><h2>Biaya logistik: Layer 1 dan Layer 2</h2><p class="note">USD/MMBtu. Biaya Layer 2 memakai energi yang benar-benar terkirim.</p>${legend(C.map((s) => [s[1], s[2]]))}<div class="multi">${make(C, { d: 2 })}</div>${table(C, 2)}</div>`;
  },
  'Winner Matrix'(rows, el) {
    const ar = rankArenas(rows), max = Math.max(1, ...ar.map((a) => a.length)); const bucket = (r) => (r <= 3 ? `Top ${r}` : r <= 5 ? 'Top 4–5' : r <= 10 ? 'Top 6–10' : 'Di bawah 10'); const order = ['Top 1', 'Top 2', 'Top 3', 'Top 4–5', 'Top 6–10', 'Di bawah 10'];
    const fate = order.map((b) => { const a = rows.filter((r) => bucket(r.r1) === b); return { b, n: a.length, ships: uniq(a.map((r) => r.vessel)).length, pass: a.filter((r) => r.st === 'L2_PASS').length, win: a.filter((r) => r.r2 === 1 && r.st === 'L2_PASS').length, second: a.filter((r) => r.r2 === 2 && r.st === 'L2_PASS').length }; }).filter((x) => x.n);
    const ships = [...groupBy(rows, (r) => `${r.topology}|${r.vessel}`).values()].map((a) => { const c = (f) => a.filter(f).length, p = (r) => r.st === 'L2_PASS'; return { vessel: a[0].vessel, topology: a[0].topology, capacityM3: a[0].capacityM3, n: a.length, a1: c((r) => r.r1 === 1), a2: c((r) => r.r1 === 2), b1: c((r) => r.r2 === 1 && p(r)), b2: c((r) => r.r2 === 2 && p(r)), pass: c(p), fail: a.length - c(p), rate: (100 * c(p)) / a.length, sl: median(a.map((r) => r.serviceLevelPct)) }; });
    const win = ar.map((a) => { const by1 = (n) => a.find((r) => r.r1 === n), by2 = (n) => { const r = a.find((x) => x.r2 === n); return r?.st === 'L2_PASS' ? r : null; }, w1 = by1(1), w2 = by2(1), s2 = by2(2), z = a[0]; return {
      terminalName: z.terminalName, scopeLabel: z.scopeLabel, topology: w2?.topology || w1.topology, demandPct: z.demandPct, year: z.year, pool: a.length, passN: a.filter((r) => r.st === 'L2_PASS').length, l1v: w1.vessel, l1t: topoName(w1.topology), l1c: w1.l1CostUsdMmbtu, l1st: w1.st, l1b: by1(2)?.vessel, l1bst: by1(2)?.st,
      l2v: w2?.vessel, l2t: w2 && topoName(w2.topology), l2c: w2?.l2CostUsdMmbtu, l2s: w2?.serviceLevelPct, l2r: w2?.r1, l2b: s2?.vessel, note: !w2 ? 'Tidak ada yang lolos' : w2.r1 === 1 ? 'Tetap' : 'Berubah' }; });
    const c = (k) => win.filter((w) => w.note === k).length;
    el.innerHTML = `<div class="tiles">${tile('Pemenang tetap', c('Tetap'), share(c('Tetap'), win.length))}${tile('Pemenang berubah', c('Berubah'), share(c('Berubah'), win.length))}${tile('Tidak ada yang lolos', c('Tidak ada yang lolos'), share(c('Tidak ada yang lolos'), win.length))}</div>
    <div class="card"><h2>Nasib peringkat Layer 1 di Layer 2</h2><p class="note">Berapa kandidat di tiap peringkat biaya Layer 1 yang lolos, tidak lolos, dan akhirnya menjadi top 1 atau top 2 Layer 2.</p>${legend([['Lolos', 'var(--good)'], ['Tidak lolos', 'var(--warn)']], 'bx')}<div class="scroll"><table><thead><tr><th class="t">Peringkat Layer 1</th><th>Kandidat</th><th>Kapal berbeda</th><th>✓ Lolos</th><th>▲ Tidak lolos</th><th class="t">Porsi</th><th>Jadi top 1 Layer 2</th><th>Jadi top 2 Layer 2</th></tr></thead><tbody>${fate.map((x) => `<tr><td class="t">${x.b}</td><td>${x.n}</td><td>${x.ships}</td><td>${x.pass}</td><td>${x.n - x.pass}</td><td class="t"><div class="bar" data-tip="${x.b}: ${x.pass} lolos, ${x.n - x.pass} tidak lolos (${share(x.pass, x.n)} lolos)" tabindex="0"><i style="flex:${x.pass};background:var(--good)"></i><i style="flex:${x.n - x.pass};background:var(--warn)"></i></div></td><td>${x.win}</td><td>${x.second}</td></tr>`).join('')}</tbody></table></div><p class="note">Satu persaingan berisi paling banyak ${max} kandidat.</p></div>
    <div class="card"><h2>Rekap per kapal</h2><p class="note">Berapa kali kapal menjadi top 1 dan top 2, serta berapa kali lolos.</p><div id="gShips"></div></div><div class="card"><h2>Pemenang Layer 1 dan pemenang Layer 2 per skenario</h2><div id="gWin"></div></div>`;
    const topoF = { t: 1, f: (v) => esc(topoName(v)) }, i0 = { d: 0 };
    grid('gShips', [['vessel', 'Kapal', { t: 1 }], ['topology', 'Topologi', topoF], ['capacityM3', 'Kapasitas (m³)', i0], ['n', 'Diuji', i0], ['a1', 'Top 1 L1', i0], ['a2', 'Top 2 L1', i0], ['b1', 'Top 1 L2', i0], ['b2', 'Top 2 L2', i0], ['pass', 'Lolos', i0], ['fail', 'Tidak lolos', i0], ['rate', '% lolos', i0], ['sl', 'Median SL (%)']], ships, { sort: 'b1', desc: true, groups: [['topology', 'Topologi']] });
    const mark = (v, st) => `${st ? `<span class="st"><i style="color:${STATUS[st][2]}" title="${esc(STATUS[st][0])}">${STATUS[st][1]}</i></span>` : ''}${esc(v ?? '–')}`;
    grid('gWin', [['terminalName', 'Sumber', { t: 1 }], ['scopeLabel', 'Jaringan', { t: 1 }], ['demandPct', 'Demand (%)', i0], ['year', 'Tahun', { t: 1 }], ['pool', 'Kandidat', i0], ['passN', 'Lolos', i0], ['l1v', 'Top 1 Layer 1', { t: 1, f: (v, r) => mark(v, r.l1st) }], ['l1t', 'Topologi L1', { t: 1 }], ['l1c', '$/MMBtu L1', { d: 2 }], ['l1b', 'Top 2 Layer 1', { t: 1, f: (v, r) => mark(v, r.l1bst) }], ['l2v', 'Top 1 Layer 2', { t: 1 }], ['l2t', 'Topologi L2', { t: 1 }], ['l2c', '$/MMBtu L2', { d: 2 }], ['l2s', 'SL L2 (%)'], ['l2r', 'Peringkat L1 pemenang L2', i0], ['l2b', 'Top 2 Layer 2', { t: 1 }], ['note', 'Hasil', { t: 1 }]], win,
      { sort: 'demandPct', groups: [['note', 'Hasil'], ...GROUPS], group: 'scopeLabel', csv: 'winner_matrix.csv', summary: (a) => `${a.filter((w) => w.note === 'Berubah').length} berubah, ${a.filter((w) => w.note === 'Tetap').length} tetap, ${a.filter((w) => w.passN === 0).length} tanpa kapal lolos` });
  },
  'Funnel per skenario'(rows, el) {
    const ar = rankArenas(rows).flatMap((a) => [...groupBy(a, (r) => r.topology).values()]); const g = ar.map((a) => { const z = a[0], n = (k) => a.filter((r) => r.st === k).length, m = (k) => median(a.map((r) => r[k])); return { terminalName: z.terminalName, scopeLabel: z.scopeLabel, topology: z.topology, demandPct: z.demandPct, year: z.year, pool: a.length, pass: n('L2_PASS'), rate: (100 * n('L2_PASS')) / a.length, sl1: m('l1ServiceLevelPct'), calm: m('calmServiceLevelPct'), sl: m('serviceLevelPct'), drop: m('weatherSlDropPct'), weak: a.map((r) => r.weakestSite).sort((x, y, c = (v) => a.filter((r) => r.weakestSite === v).length) => c(y) - c(x))[0], mix: Object.keys(STATUS).map((k) => [k, n(k)]).filter((x) => x[1]) }; });
    el.innerHTML = `<div class="card"><h2>Penyaringan Layer 1 ke Layer 2</h2>${legend(Object.values(STATUS).map((s) => [`${s[1]} ${s[0]}`, s[2]]), 'bx')}<div id="gFun"></div></div>`;
    grid('gFun', [['terminalName', 'Sumber', { t: 1 }], ['scopeLabel', 'Jaringan', { t: 1 }], ['topology', 'Topologi', { t: 1, f: (v) => esc(topoName(v)) }], ['demandPct', 'Demand (%)', { d: 0 }], ['year', 'Tahun', { t: 1 }], ['pool', 'Kandidat', { d: 0 }], ['pass', 'Lolos', { d: 0 }], ['rate', '% lolos', { d: 0 }], ['mix', 'Komposisi', { t: 1, f: (v) => `<div class="bar" tabindex="0" data-tip="${v.map(([k, n]) => `${esc(STATUS[k][0])}: <b>${n}</b>`).join('<br>')}">${v.map(([k, n]) => `<i style="flex:${n};background:${STATUS[k][2]}"></i>`).join('')}</div>` }], ['sl1', 'SL L1 (%)'], ['calm', 'SL tenang (%)'], ['sl', 'SL cuaca (%)'], ['drop', 'Turun karena cuaca (poin)'], ['weak', 'Lokasi terlemah', { t: 1 }]], g,
      { sort: 'demandPct', groups: GROUPS, group: 'topology', summary: (a) => `${share(a.reduce((x, r) => x + r.pass, 0), a.reduce((x, r) => x + r.pool, 0))} kandidat lolos, median turun ${fmt(median(a.map((r) => r.drop)))} poin` });
  },
  'Peta demand'(rows, el) {
    const M = { sl: ['Service level cuaca nyata (%)', 'serviceLevelPct', 'thr'], calm: ['Service level laut tenang (%)', 'calmServiceLevelPct', 'thr'], drop: ['Penurunan SL karena cuaca (poin)', 'weatherSlDropPct'], l1drop: ['Penurunan SL Layer 1 ke Layer 2 (poin)', 'l1Drop'], pass: ['Kandidat lolos (%)', null, 'thr0'], hold: ['Jam tertahan cuaca per kapal', 'holdH', '', 0], shs: ['Jam shelter per kapal', 'shelterHPerShip', '', 0], shp: ['Shelter, % waktu di laut', 'shelterPctSea'], sh: ['Jam shelter seluruh armada', 'shelterH', '', 0], dt: ['Downtime cuaca, % jam armada', 'downtimePctFleet'], ut: ['Pemakaian kapal (%)', 'utilizationPct', '', 0], rr: ['Jumlah reroute', 'reroutes', '', 0], hs: ['Hs maksimum di rute (m)', 'maxHs'] };
    const st = GRID.heat ||= { m: 'sl', o: 'topology' }; const [label, key, mode, dec = mode === 'thr0' ? 0 : 1] = M[st.m]; const xs = valuesOf('demandPct').map(Number).filter((x) => rows.some((r) => +r.demandPct === x));
    const v = (a) => (st.m === 'pass' ? (100 * a.filter((r) => r.st === 'L2_PASS').length) / a.length : valueOf(a, key));
    const dims = { topology: 'Topologi', scopeLabel: 'Jaringan', year: 'Tahun', terminalName: 'Sumber' }, ord = [st.o, ...Object.keys(dims).filter((k) => k !== st.o)];
    const L = [...groupBy(rows, (r) => ord.map((k) => r[k]).join('|')).values()].map((a) => ({ z: a[0], c: new Map([...groupBy(a, (r) => +r.demandPct)].map(([x, b]) => [x, v(b)])) })).sort((a, b) => ord.reduce((s, k) => s || cmp(k === 'topology' ? TOPO_ORDER.indexOf(a.z[k]) : a.z[k], k === 'topology' ? TOPO_ORDER.indexOf(b.z[k]) : b.z[k]), 0));
    const hi = Math.max(1e-9, ...L.flatMap((l) => [...l.c.values()].filter(ok))), BL = ['#cce3fd', '#9dc8f7', '#6aabf1', '#338ced', '#2370cd', '#1757ac', '#0e3d7e'], DIV = [[10, '#1b64be', '#fff'], [0, '#9dc8f7', '#0b0b0b'], [-5, '#fbdada', '#0b0b0b'], [-15, '#f19a9a', '#0b0b0b'], [-1e9, '#c92f30', '#fff']];
    const color = (x) => { if (mode === 'thr') { const d = DIV.find((q) => x - F.thr >= q[0]); return [d[1], d[2]]; } const i = Math.min(6, Math.max(0, Math.round((x / hi) * 6))); return [BL[i], i > 3 ? '#fff' : '#0b0b0b']; };
    const leg = mode === 'thr' ? legend([['≥ target +10', DIV[0][1]], ['memenuhi target', DIV[1][1]], ['kurang ≤5 poin', DIV[2][1]], ['kurang ≤15 poin', DIV[3][1]], ['kurang >15 poin', DIV[4][1]]], 'bx') : legend([['0', BL[0]], [fmt(hi / 2, dec), BL[3]], [fmt(hi, dec), BL[6]]], 'bx');
    el.innerHTML = `<div class="card"><h2>${label}</h2><div class="tools"><label>Ukuran<select id="hm">${options(Object.entries(M).map(([k, x]) => [k, x[0]]))}</select></label><label>Urutkan baris menurut<select id="ho">${options(Object.entries(dims))}</select></label></div>${leg}<div class="scroll"><table><thead><tr>${ord.map((k) => `<th class="t">${dims[k]}</th>`).join('')}${xs.map((x) => `<th style="text-align:center">${x}%</th>`).join('')}</tr></thead><tbody>${L.map((l) => `<tr>${ord.map((k) => `<td class="t">${esc(k === 'topology' ? topoName(l.z[k]) : l.z[k])}</td>`).join('')}${xs.map((x) => { const y = l.c.get(x); if (!ok(y)) return '<td class="h">–</td>'; const [bg, fg] = color(y); return `<td class="h" style="background:${bg};color:${fg}" data-tip="<b>${fmt(y, dec)}</b> <span>${esc(label)}</span><br>${esc(topoName(l.z.topology))}, ${esc(l.z.scopeLabel)}, ${esc(l.z.year)}, demand ${x}%">${fmt(y, dec)}</td>`; }).join('')}</tr>`).join('')}</tbody></table></div><p class="note">Kolom = demand terhadap RUPTL. Nilai mengikuti pilihan "Nilai tiap skenario" di atas.</p></div>`;
    $('hm').value = st.m; $('ho').value = st.o; $('hm').onchange = (e) => { st.m = e.target.value; draw(); }; $('ho').onchange = (e) => { st.o = e.target.value; draw(); };
  },
  'Data mentah'(rows, el) {
    rankArenas(rows); el.innerHTML = '<div class="card"><h2>Semua kandidat</h2><div id="gRaw"></div></div>'; const t = { t: 1 }, i0 = { d: 0 };
    grid('gRaw', [['terminalName', 'Sumber', t], ['scopeLabel', 'Jaringan', t], ['topology', 'Topologi', { t: 1, f: (v) => esc(topoName(v)) }], ['demandPct', 'Demand (%)', i0], ['demandBbtud', 'BBTUD'], ['year', 'Tahun', t], ['vessel', 'Kapal', t], ['capacityM3', 'Kapasitas (m³)', i0], ['units', 'Unit', i0], ['hub', 'Hub', t], ['feeders', 'Feeder', t], ['tankCoverDays', 'Stok tangki (hari)'], ['r1', 'Peringkat L1', i0], ['r2', 'Peringkat L2', i0], ['st', 'Status', { t: 1, f: statusCell }], ['l1ServiceLevelPct', 'SL L1'], ['calmServiceLevelPct', 'SL tenang'], ['serviceLevelPct', 'SL cuaca'], ['weatherSlDropPct', 'Turun cuaca'], ['weakestSite', 'Lokasi terlemah', t], ['utilizationPct', 'Pemakaian (%)', i0], ['holdH', 'Tertahan cuaca/kapal (jam)', i0], ['shelterHPerShip', 'Shelter/kapal (jam)', i0], ['downtimePctFleet', 'Downtime cuaca (%)'], ['reroutes', 'Reroute', i0], ['maxHs', 'Hs maks (m)'], ['l1CostUsdMmbtu', '$/MMBtu L1', { d: 2 }], ['l2CostUsdMmbtu', '$/MMBtu L2', { d: 2 }]], rows, { sort: 'demandPct', groups: [['vessel', 'Kapal'], ['st', 'Status'], ...GROUPS], csv: 'kandidat_layer2.csv' });
  },
};
let tab = Object.keys(TABS)[0];
$('nav').innerHTML = Object.keys(TABS).map((k) => `<button data-t="${k}">${k}</button>`).join('');
$('nav').onclick = (e) => { const b = e.target.closest('button'); if (b) { tab = b.dataset.t; draw(); } };
$('theme').onclick = () => { const r = document.documentElement, dark = r.dataset.theme ? r.dataset.theme === 'dark' : matchMedia('(prefers-color-scheme:dark)').matches; r.dataset.theme = dark ? 'light' : 'dark'; };
function draw() {
  CHARTS.clear(); hideTip(); $('nav').querySelectorAll('button').forEach((b) => b.classList.toggle('on', b.dataset.t === tab)); const el = $('view');
  if (!FUN.length) { el.innerHTML = '<div class="card"><h2>Belum ada hasil</h2><p>Jalankan <code>npm run bench:l1:sweep</code>, lalu <code>npm run bench:l1:report</code>.</p></div>'; return; }
  const rows = slice(); if (!rows.length) { el.innerHTML = '<div class="card"><h2>Tidak ada data untuk kombinasi penyaring ini</h2><p>Longgarkan salah satu penyaring di atas.</p></div>'; return; }
  TABS[tab](rows, el);
}
draw();
