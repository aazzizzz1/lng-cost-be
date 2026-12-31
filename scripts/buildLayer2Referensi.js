'use strict';
// Menulis docs/LAYER2_REFERENSI.md dari tabel yang dipakai engine Layer 2. Tidak membaca atau mengubah database.
// Jalankan: node scripts/buildLayer2Referensi.js
const fs = require('fs');
const path = require('path');
const { table51, getLimitSet, PROFILES, PARAM_LABEL, KN } = require('../services/layered/tom/tomLimits');
const { sourceReport } = require('../services/layered/tom/tomSources');
const vwrm = require('../services/layered/tom/vwrmPolicy').catalog();
const { VALIDATION } = require('../services/layered/tom/vesselHsMax');

const cell = (v) => String(v ?? '-').replace(/\|/g, '\\|').replace(/\n/g, ' ');
const num = (v) => (typeof v === 'number' ? String(+v.toFixed(2)).replace('.', ',') : '-');
const table = (head, rows) => [`| ${head.join(' | ')} |`, `|${head.map(() => '---').join('|')}|`, ...rows.map((r) => `| ${r.map(cell).join(' | ')} |`)].join('\n');
const range = (bands, id, unit) => {
  const i = bands.findIndex((b) => b.profile === id);
  const lo = i > 0 ? bands[i - 1].max : 0;
  return bands[i].max == null ? `> ${lo} ${unit}` : `${lo}–${bands[i].max} ${unit}`;
};

const t51 = table51();
const ids = Object.keys(PROFILES);
const mark = (v) => (v?.value == null ? '-' : `${num(v.value)}${v.method === 'PROCEDURAL' ? '' : '*'}`);
const src = sourceReport(getLimitSet);
const val = src.validation;
const STATUS = { SESUAI: 'sesuai', SESUAI_PROXY: 'sesuai (proxy)', BERBEDA: 'BERBEDA', TIDAK_ADA: 'tidak ada' };

const md = `# Layer 2: tabel acuan dan sumber

Dibuat otomatis oleh \`scripts/buildLayer2Referensi.js\` dari batas bawaan di kode. Jangan diedit manual.
Tabel \`TomOperationalLimit\` di database dapat menimpa batas TOM saat run. Alur dan rumus ada di [LAYER2_LOGIKA.md](LAYER2_LOGIKA.md).

## 1. Batas laut terbuka (VWRM Rev.06)

Profil dipilih dari panjang kapal (LPP). Kapasitas hanya dipakai bila basis kapasitas dipilih.

${table(['Profil', 'Kapal', 'LPP', 'Kapasitas', 'Hs waspada (m)', 'Hs hindari (m)', 'Angin waspada (kn)', 'Angin hindari (kn)', 'Acuan'],
    vwrm.profiles.map((p) => [p.id, p.label, range(vwrm.lppBands, p.id, 'm'), range(vwrm.capBands, p.id, 'm³'), num(p.hsWarn), num(p.hsAvoid), num(p.windWarnKt), num(p.windAvoidKt), p.anchor]))}

Semua angka profil adalah Grade D: batas operasi untuk riset, bukan batas aman resmi.

Skenario batas:

${table(['Kode', 'Isi'], vwrm.scenarios.map((s) => [s.id, s.label]))}

Kapal yang punya baris di tabel \`VesselWeatherLimit\` memakai batasnya sendiri: transit = nilai terkecil antara hasil model kapal dan batas VWRM.

## 2. Batas pelabuhan (TOM Rev.03.1, Tabel 5.1)

Satuan: Hs dalam m, Tp dalam s, angin dan arus dalam m/s, visibility dalam m. Tanda \`*\` = bukan angka prosedural dari dokumen (proxy atau asumsi konservatif).

${table(['Fase', 'Parameter', ...ids.map((id) => id.replace(/_/g, '-'))], t51.rows.map((r) => [r.group, r.parameter, ...ids.map((id) => mark(r.values[id]))]))}

Profil:

${table(['Profil', 'Nama', 'Rata-rata angin', 'Sumber'], t51.profiles.map((p) => [p.id.replace(/_/g, '-'), p.name, p.windAveraging, p.source]))}

Tahapan angin FIX-D:

${table(['Tindakan', 'Mulai (kn)', 'Batas (kn)'], t51.fixDWindActions.map((a) => [a.action, num(a.trigger / KN), num(a.limit / KN)]))}

## 3. Angka kode dibandingkan dengan dokumen

${val.summary.total} angka diperiksa: ${val.summary.sesuai} sesuai, ${val.summary.sesuaiProxy} sesuai (proxy), ${val.summary.berbeda} berbeda, ${val.summary.tidakAda} tidak ada.

${table(['Profil', 'Tahap', 'Parameter', 'Kode', 'Dokumen', 'Hasil', 'Rujukan'],
    val.rows.map((r) => [r.profileId.replace(/_/g, '-'), r.limitSet, PARAM_LABEL[r.parameter] || r.parameter, num(r.codeValue), num(r.docValue), STATUS[r.status] || r.status, r.ref?.label]))}

## 4. Dokumen sumber

${table(['Dokumen', 'Revisi', 'Dipakai untuk', 'Pemeriksaan'], src.documents.map((d) => [d.title || d.short, d.revision, d.usedFor, d.verified]))}

Pasal yang dipakai:

${table(['Dokumen', 'Pasal', 'Halaman PDF', 'Isi'], Object.values(src.clauses).map((c) => [c.docShort, c.section, c.pages.join(', ') || '-', c.text]))}

Revisi yang diterapkan:

${table(['Kode', 'Revisi', 'Akibat', 'Rujukan'], src.revisions.map((r) => [r.id, r.title, r.effect, r.ref?.label]))}

## 5. Pemeriksaan memo VWRM Rev.06

${table(['Kode', 'Tingkat', 'Temuan', 'Penanganan di kode', 'Rujukan'], vwrm.findings.map((f) => [f.id, f.severity, f.title, f.fix, (f.refs || []).join('; ')]))}

Tabel "FP minimum crossing" diuji dengan batas kecuraman gelombang DNV-RP-C205 §3.5.4 (Hs maksimum = Sp·g·Tp²/2π, Sp = 1/15 untuk Tp ≤ 8 s sampai 1/25 untuk Tp ≥ 15 s):

${table(['Kapal', 'Hs memo (m)', 'Tp (s)', 'Hs maks fisik (m)', 'λ/L', 'Hasil'], vwrm.fpValidation.map((r) => [r.vessel, num(r.hs), num(r.tp), num(r.hsMaxPhysical), num(r.lambdaOverL), r.verdict]))}

Rumus sederhana Hs maksimum LNGC (workbook):

${table(['Kode', 'Tingkat', 'Temuan', 'Penjelasan'], VALIDATION.map((r) => [r.id, r.severity, r.title, r.text]))}

## 6. Referensi

${vwrm.references.map((r) => `- ${r.id}: ${r.url ? `[${r.title}](${r.url})` : r.title}. ${r.use}`).join('\n')}
`;

const file = path.join(__dirname, '..', 'docs', 'LAYER2_REFERENSI.md');
fs.writeFileSync(file, md, 'utf8');
console.log(`Ditulis: ${file}`);
process.exit(0);
