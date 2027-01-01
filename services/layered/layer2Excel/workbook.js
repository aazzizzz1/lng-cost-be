'use strict';
/**
 * Workbook "Layer 2 — perhitungan Excel" untuk satu kapal hasil simulasi Layer 2.
 *
 * Seluruh simulasi horizon dihitung dengan RUMUS Excel (bukan nilai tempel): dispatch & perawatan, port call TOM Rev.03.1
 * (state machine), leg VWRM Rev.06 (state machine), BOG, inventori tangki, service level, fill rate, availability kapal.
 * Sheet Hasil_Kode berisi keluaran engine kode untuk input & cuaca yang sama (konfigurasi validasi) dan sheet Pembanding
 * menghitung selisih Excel − kode per KPI, per port call dan per leg. Lihat validationRun.js untuk konfigurasi validasi.
 *
 * Diverifikasi identik dengan engine kode (195/195 butir) pada 9 skenario: AUTO, SHELTER, WAIT, MANEUVER, stop cargo /
 * controlled disconnect FIX_D, K = 1 (SBS_S/RC2), K = 3 (MS6/RC4/SBS_L, kapal menengah), S4 + REVIEW_ONLY + RULES, stockout.
 */
const { Workbook, colName: CL } = require('./xlsxWriter');

const ST = {
  N: {}, B: { b: true }, H: { b: true, color: 'FFFFFF', fill: '1F4E78', border: true, wrap: true, h: 'center', v: 'center' },
  IN: { color: '0000FF', fill: 'FFFF99', border: true }, T: { b: true, sz: 14 }, S: { i: true, color: '555555', sz: 9 }, SEC: { b: true, fill: 'DDEBF7' },
  KEY: { color: '808080', sz: 9 }, LINK: { color: '008000' }, RED: { b: true, sz: 11, color: 'C00000' }, BOX: { border: true }, HD: { b: true, sz: 11, color: '1F4E78' },
};
const sty = (base, fmt) => (fmt ? { ...base, fmt } : base);
const POINT_LABEL = ['L0', 'L1', 'L2', 'L3', 'S01', 'S12', 'S23', 'SR'];

/**
 * @param {object} a
 *   input    : objek kunci Input (lihat snapshot.js) · weather: [[16 angka] per slot]
 *   codeRows : baris Hasil_Kode (validationRun.toRows) · app: ringkasan hasil aplikasi (opsional) · meta: { runId, vessel, createdAt, notes[] }
 *   refs     : konstanta kode (snapshot.codeConstants()) · nSim: baris trace (opsional)
 */
function buildWorkbook({ input, weather, codeRows, sim, app, meta = {}, refs, nSim }) {
  const wb = new Workbook();
  if (input.vw_rr == null) input = { ...input, ...require('../tom/exceedResponses').toInput({ exceedAction: input.vw_action }) }; // snapshot lama
  // Basis energi per-terminal (GIIGNL, sama dengan engine Layer 1); m³ LNG/BBTUD = 1000 / mmbtuPerM3. Fallback 24,04 (snapshot lama).
  const M3_PER_BBTUD = Number(input.lng_mmbtu_per_m3) > 0 ? 1000 / Number(input.lng_mmbtu_per_m3) : 1000 / 24.04;
  const H = Number(input.horizon_days) * 24 || 4368;
  const NSIM = nSim || Math.max(3000, Math.ceil(H * 2.2) + 600);
  const NG = Math.max(weather.length + 8, Math.ceil((Number(input.horizon_days) + 40) * 8));
  const NCALL = Math.max(60, Math.ceil(H / 24) + 20);
  const name = (n, r) => wb.name(n, r);
  const hdr = (ws, r, c, text, w) => { ws.set(r, c, text, ST.H); if (w) ws.width(c, w); };

  // ════════════════ Petunjuk (diisi di akhir) ════════════════
  const ws0 = wb.sheet('Petunjuk');

  // ════════════════ Input ════════════════
  const wi = wb.sheet('Input');
  wi.width(1, 20).width(2, 46).width(3, 16).width(4, 16).width(5, 16).width(6, 16).width(7, 70);
  wi.set(1, 1, 'INPUT SIMULASI LAYER 2', ST.T);
  wi.set(2, 1, `Diisi otomatis dari run ${meta.runId || '-'} (kapal ${meta.vessel || '-'}). Ubah hanya sel kuning berhuruf biru → semua sheet dihitung ulang. Kolom A = kunci yang dibaca skrip validasi.`, ST.S);
  let r = 4;
  const lists = { yn: '"1,0"', mode: '"AUTO,RULES"', sc: '"S0,S1,S2,S3,S4"', basis: '"LPP,CAPACITY"', wa: '"AVOID,REVIEW_ONLY"', prof: '"FIX_D,SBS_S,SBS_L,SBS_L_R"', rc: '"RC1,RC2,RC3,RC4"', lvl: '"MS0,MS1,MS2,MS3,MS4,MS5,MS6"', p: '"P1,P2,P3,P4,P5,P6"' };
  const sec = (t) => { r += 1; wi.set(r, 1, t, ST.SEC); for (let k = 2; k <= 7; k++) wi.set(r, k, null, ST.SEC); r += 1; };
  const inrow = (key, label, unit = '', note = '', fmt = null, dv = null) => {
    let v = input[key];
    if (key === 'start_date') v = new Date(`${String(v).slice(0, 10)}T00:00:00Z`);
    wi.set(r, 1, key, ST.KEY).set(r, 2, label).set(r, 3, v ?? null, sty(ST.IN, fmt)).set(r, 4, unit, ST.S).set(r, 7, note, ST.S);
    if (dv) wi.validation(`C${r}`, 'list', lists[dv]);
    name(`i_${key}`, `Input!$C$${r}`); r += 1;
  };
  const invec = (key, label, unit = '', note = '', fmt = null, dv = null) => {
    const vals = input[key] || [];
    wi.set(r, 1, key, ST.KEY).set(r, 2, label);
    for (let k = 0; k < 4; k++) wi.set(r, 3 + k, vals[k] ?? null, sty(ST.IN, fmt));
    wi.set(r, 7, (unit ? `${unit} · ` : '') + note, ST.S);
    if (dv) wi.validation(`C${r}:F${r}`, 'list', lists[dv]);
    name(`i_${key}`, `Input!$C$${r}:$F$${r}`); r += 1;
  };
  sec('1. Horizon & target');
  inrow('start_date', 'Tanggal mulai horizon (UTC 00:00)', 'tanggal', 'Slot cuaca 0 = tanggal ini 00:00 UTC', 'yyyy-mm-dd');
  inrow('horizon_days', 'Panjang horizon', 'hari', 'Lihat Sim!G1: harus "SELESAI"');
  inrow('sl_target', 'Target service level', 'fraksi', 'Lolos L2 bila service level setiap lokasi ≥ target', '0.0%');
  sec('2. Kapal (1 unit; armada N kapal dibandingkan per unit)');
  inrow('v_name', 'Nama kapal');
  inrow('v_cap', 'Kapasitas kargo', 'm³');
  inrow('v_speed', 'Kecepatan dinas V0', 'knot');
  inrow('v_rate', 'Laju pompa kargo kapal', 'm³/jam', 'kecil < 30k m³: apa adanya; menengah ≤ 5000; besar ≤ 10000');
  inrow('v_bor', 'Boil-off rate (BOR)', '%/hari');
  inrow('v_lpp', 'LPP', 'm', 'Penentu profil VWRM P1–P6 (basis LPP); kosong → basis kapasitas');
  inrow('v_limits_mode', 'Mode batas per kapal (VesselWeatherLimit)', '', 'AUTO = pakai batas transit kapal; RULES = aturan P1–P6 + TOM', null, 'mode');
  inrow('v_transit_hs', 'Batas transit kapal Hs (VWRM)', 'm', 'Kosong bila kapal tidak punya baris VesselWeatherLimit');
  inrow('v_transit_wind', 'Batas transit kapal angin (VWRM)', 'knot');
  inrow('v_vwrm_profile', 'Profil VWRM baris per kapal', '', 'Kolom vwrmProfile VesselWeatherLimit', null, 'p');
  sec('3. Parameter Layer 1 (tidak boleh dilanggar Layer 2)');
  inrow('fill_pct', 'filling_pct (isi maks tangki & muatan)', 'fraksi', '', '0.0%');
  inrow('unpump_pct', 'unpumpable_pct (heel)', 'fraksi', '', '0.0%');
  inrow('maint_days', 'maintenance_days per horizon', 'hari', 'Perawatan sekali mulai 10 November (atau 0,86·horizon)');
  sec('4. VWRM Rev.06 (laut)');
  inrow('vw_scenario', 'Skenario batas', '', 'S0 tanpa batas · S1 Hs umum 2,5/3,0 · S2 baseline · S3 −0,5 m · S4 +0,5 m', null, 'sc');
  inrow('vw_basis', 'Basis profil', '', 'LPP (koreksi K1) atau CAPACITY', null, 'basis');
  inrow('vw_wind_avoid', 'Angin memicu AVOID?', '', 'REVIEW_ONLY = angin hanya Z2', null, 'wa');
  inrow('vw_rr', 'Respons Z3 diizinkan: reroute', '1/0', 'Urutan pilihan: reroute → tunda berangkat → shelter → manuver → contingency', null, 'yn');
  inrow('vw_wt', 'Respons Z3 diizinkan: tunda berangkat', '1/0', '0 = berangkat sesuai jadwal walau semua rute Z3', null, 'yn');
  inrow('vw_sh', 'Respons Z3 diizinkan: shelter', '1/0', '', null, 'yn');
  inrow('vw_mn', 'Respons Z3 diizinkan: manuver', '1/0', 'Dipakai bila shelter tidak diizinkan, atau cuaca masih Z3 setelah keluar shelter', null, 'yn');
  inrow('vw_maneuver', 'Faktor kecepatan manuver', 'fraksi V0');
  sec('5. TOM Rev.03.1 (pelabuhan)');
  inrow('tom_restart_stab', 'Restart stabilization', 'jam');
  inrow('tom_clearance', 'Restart clearance', 'jam');
  inrow('tom_maxwait', 'Batas tunggu (abort)', 'jam');
  inrow('tom_maxstop', 'Lama stop sebelum disconnect', 'jam');
  inrow('tom_lead', 'Forecast lead (window terlihat)', 'jam', 'Perkecil (mis. 1–2) untuk menguji stop cargo saat transfer');
  sec('6. Cuaca (sheet Cuaca_3jam)');
  inrow('wx_hs_scale', 'Faktor skala Hs (sensitivitas)', '×');
  inrow('wx_wind_scale', 'Faktor skala angin', '×');
  sec('7. Lokasi — C = terminal muat L0, D..F = lokasi penerima L1..L3 (milk-run L0→L1→…→LK→L0)');
  inrow('n_sites', 'Jumlah lokasi penerima aktif K', '1–3');
  wi.validation(`C${r - 1}`, 'whole', '1', '3');
  ['L0 Terminal', 'L1', 'L2', 'L3'].forEach((h, k) => wi.set(r, 3 + k, h, { b: true, h: 'center' }));
  r += 1;
  invec('loc_name', 'Nama');
  invec('loc_lat', 'Lintang', '°');
  invec('loc_lon', 'Bujur', '°');
  invec('loc_demand_bbtud', 'Demand', 'BBTUD', 'm³/hari = BBTUD × k_BBTUD (GIIGNL per-terminal; terminal diabaikan)');
  invec('loc_tank_m3', 'Kapasitas tangki penerima', 'm³');
  invec('loc_init_pct', 'Isi awal tangki', 'fraksi', 'Dibatasi filling_pct', '0.0%');
  invec('loc_profile', 'Profil TOM', '', 'Hasil resolusi profil pada run', null, 'prof');
  invec('loc_rc', 'Tipe RC', '', 'Durasi aktivitas; RC4 = offshore (Hs lokal = offshore)', null, 'rc');
  invec('loc_level', 'Kelas perlindungan site', '', 'Faktor Hs offshore→lokal', null, 'lvl');
  invec('loc_current', 'Arus site', 'm/s');
  invec('loc_qshore', 'Laju pompa darat (kosong = ikut kapal)', 'm³/jam');
  sec('8. Jarak leg (NM) — rute engine A* pada run');
  ['L0→L1', 'L1→L2', 'L2→L3', 'LK→L0 (pulang)'].forEach((h, k) => wi.set(r, 3 + k, h, { b: true, h: 'center' }));
  r += 1;
  invec('leg_nm', 'Jarak', 'NM', 'Leg tidak aktif diabaikan');
  wi.freeze(4, 3);

  // ════════════════ Ref (konstanta kode saat run) ════════════════
  const wr = wb.sheet('Ref');
  wr.set(1, 1, 'TABEL REFERENSI — salinan konstanta engine kode saat file dibuat (boleh diubah untuk sensitivitas; kode tidak ikut berubah)', ST.T);
  [26, 11, 11, 11, 11, 11, 11, 11, 11, 11, 11, 11, 11, 40].forEach((w, k) => wr.width(k + 1, w));
  let rr = 3;
  const reftable = (title, headers, rows, nm, keyNm, src = '') => {
    wr.set(rr, 1, title, ST.B).set(rr, 14, src, ST.S); rr += 1;
    headers.forEach((h, k) => hdr(wr, rr, 1 + k, h));
    rr += 1; const top = rr;
    for (const row of rows) { row.forEach((v, k) => wr.set(rr, 1 + k, v, k > 0 ? ST.IN : ST.BOX)); rr += 1; }
    const bot = rr - 1;
    if (nm) name(nm, `Ref!$B$${top}:$${CL(headers.length)}$${bot}`);
    if (keyNm) name(keyNm, `Ref!$A$${top}:$A$${bot}`);
    rr += 1; return top;
  };
  reftable('VWRM Rev.06 profil P1–P6 (vwrmPolicy.PROFILES)', ['Profil', 'Hs waspada', 'Hs hindari', 'Angin waspada kn', 'Angin hindari kn'], refs.vwrmProfiles, 'r_VWP', 'r_VWPK', 'Memo VWRM Rev.06 §2.1 (Grade D)');
  reftable('Pita LPP → profil (koreksi K1)', ['LPP batas bawah m', 'Profil'], refs.lppBands, 'r_LPPP', 'r_LPPB', 'MATCH tipe 1 pada batas bawah');
  reftable('Pita kapasitas → profil (Rev.06 §3)', ['Kapasitas batas bawah m³', 'Profil'], refs.capBands, 'r_CAPP', 'r_CAPB');
  reftable('Kelas ukuran (layer2Defaults + DETOUR_EXTRA)', ['Kelas', 'Transit shelter j', 'Tinggal min shelter j', 'Faktor Hs rute terlindung', 'Faktor jarak rute terlindung'], refs.classes, 'r_CLS', 'r_CLSK', 'kecil < 30.000 m³ · menengah ≤ 100.000 · besar');
  reftable('Durasi aktivitas port call (portOperationService)', ['Kelas|RC', 'Approach', 'Mooring', 'Connect', 'Cooldown', 'Ramp-up', 'Ramp-down', 'Purge', 'Disconnect', 'Unmooring', 'Non-cargo', 'Ramp overhead'], refs.durations, 'r_DUR', 'r_DURK', 'jam');
  reftable('Batas TOM efektif (tomLimits.getLimitSet; kosong = parameter tidak ada). START lolos bila ≤ batas (visibilitas: lolos bila ≥ batas); STOP/DEPARTURE aksi bila ≥ batas', ['Profil|Set', 'Hs m', 'Tp s', 'Angin m/s', 'Arus m/s', 'Visibilitas m'], refs.tomLimits, 'r_TOM', 'r_TOMK', 'Visibilitas (PILOT/BERTHING) dari curah hujan grid; kosong = selalu lolos. PILOT diukur di PBS (Hs offshore)');
  reftable('Faktor Hs offshore → lokal berth (LOCAL_HS_FACTOR)', ['Kelas site', 'Faktor'], refs.localFactors, 'r_FAC', 'r_FACK');
  const kTop = reftable('Konstanta kode', ['Konstanta', 'Nilai'], [
    ['restrictSpeedFactor Z2', 0.85], ['contingencySpeedFactor Z4', 0.6], ['stepH VWRM & TOM', 0.5], ['maxDelayDepartureH', 168], ['shelter maks (21 hari)', 504],
    ['FIX_D angin PREPARE_TO_STOP (m/s)', refs.fixdWind[0]], ['FIX_D angin STOP (m/s)', refs.fixdWind[1]], ['FIX_D angin DISCONNECT (m/s)', refs.fixdWind[2]], ['knot → m/s', 0.514444], ['BBTUD → m³/hari', M3_PER_BBTUD], ['BIG (tanpa batas)', 1e6]]);
  ['RSF', 'CSF', 'STEP', 'MAXDELAY', 'SHMAX', 'WS1', 'WS2', 'WS3', 'KN', 'BBTUD', 'BIG'].forEach((k, i) => name(`k_${k}`, `Ref!$B$${kTop + i}`));

  // ════════════════ Param ════════════════
  const wp = wb.sheet('Param');
  wp.set(1, 1, 'PARAMETER TURUNAN (rumus dari Input + Ref — sama dengan yang dihitung kode)', ST.T);
  wp.width(1, 16).width(2, 50).width(3, 14).width(4, 14).width(5, 14).width(6, 14).width(7, 70);
  let pr = 3;
  ['Nama', 'Keterangan', 'Nilai / L0', 'L1', 'L2', 'L3', 'Rumus / sumber kode'].forEach((h, k) => hdr(wp, pr, 1 + k, h));
  pr += 1;
  const P = (nm, label, f, note = '', fmt = null) => { wp.set(pr, 1, nm, ST.KEY).set(pr, 2, label).set(pr, 3, { f }, sty(ST.BOX, fmt)).set(pr, 7, note, ST.S); name(`p_${nm}`, `Param!$C$${pr}`); pr += 1; };
  const PV = (nm, label, tmpl, note = '', fmt = null) => {
    wp.set(pr, 1, nm, ST.KEY).set(pr, 2, label);
    for (let c = 0; c < 4; c++) wp.set(pr, 3 + c, { f: tmpl(c, c + 1, 'CDEF'[c]) }, sty(ST.BOX, fmt));
    wp.set(pr, 7, note, ST.S); name(`p_${nm}`, `Param!$C$${pr}:$F$${pr}`); pr += 1; return pr - 1;
  };
  const Psec = (t) => { wp.set(pr, 1, t, ST.SEC); for (let k = 2; k <= 7; k++) wp.set(pr, k, null, ST.SEC); pr += 1; };
  Psec('Horizon & kapal');
  P('START', 'Tanggal mulai', 'INT(i_start_date)', 'Slot 0 = 00:00 UTC tanggal ini', 'yyyy-mm-dd');
  P('H', 'Horizon (jam)', 'i_horizon_days*24', 'resolveHorizon → days × 24');
  P('K', 'Jumlah lokasi penerima K', 'MAX(1,MIN(3,ROUND(i_n_sites,0)))');
  P('V0', 'Kecepatan dinas V0 (kn)', 'i_v_speed');
  P('CAP', 'Kapasitas (m³)', 'i_v_cap');
  P('SC', 'Kelas ukuran', 'IF(p_CAP<30000,"kecil",IF(p_CAP<=100000,"menengah","besar"))', 'sizeClass()');
  P('QSHIP', 'Laju pompa kapal efektif Q_ship (m³/j)', 'IF(p_SC="kecil",IF(i_v_rate>0,i_v_rate,MAX(200,p_CAP/10)),IF(p_SC="menengah",MIN(IF(i_v_rate>0,i_v_rate,MAX(200,p_CAP/10)),5000),MIN(IF(i_v_rate>0,i_v_rate,MAX(200,p_CAP/10)),10000)))', 'getCappedVesselPumpRate()');
  P('LOADM3', 'Muatan per trip (m³)', 'p_CAP*i_fill_pct', 'capacity × filling_pct');
  P('HEELON', 'Heel di kapal (m³)', 'p_CAP*i_unpump_pct', 'capacity × unpumpable_pct');
  P('BORD', 'BOR per hari (fraksi)', 'IF(i_v_bor>0,i_v_bor,0.15)/100');
  P('MAINTH', 'Durasi perawatan (jam)', 'i_maint_days*24');
  P('MAINTAT', 'Perawatan dimulai saat t ≥ (jam)', 'IF(AND(DATE(YEAR(p_START),11,10)>=p_START,(DATE(YEAR(p_START),11,10)-p_START)*24<=p_H),(DATE(YEAR(p_START),11,10)-p_START)*24,0.86*p_H)', '10 November (M11W2) bila di dalam horizon, selain itu 0,86 × H');
  P('NS', 'Jumlah slot cuaca tersedia', `COUNT(Cuaca_3jam!$C$6:$C$${5 + NG})`, 'Sampel di luar data memakai slot terakhir');
  Psec('VWRM Rev.06 — batas efektif (limitsFor → vwrmLimitsForVessel)');
  P('LPP', 'LPP (m)', 'IF(i_v_lpp>0,i_v_lpp,0)');
  P('PROF', 'Profil aturan P1–P6', 'IF(AND(i_vw_basis="LPP",p_LPP>0),INDEX(r_LPPP,MATCH(p_LPP,r_LPPB,1),1),INDEX(r_CAPP,MATCH(p_CAP,r_CAPB,1),1))', 'profileFor()');
  P('VEH', 'Pakai batas per kapal? (1/0)', 'IF(AND(i_v_limits_mode="AUTO",ISNUMBER(i_v_transit_hs)),1,0)', 'vesselLimits AUTO & baris VesselWeatherLimit ada');
  P('PROFV', 'Profil dasar yang dipakai', 'IF(p_VEH=1,IF(LEN(i_v_vwrm_profile)>0,i_v_vwrm_profile,"P6"),p_PROF)');
  P('SCEN', 'Skenario', 'i_vw_scenario');
  P('BW', 'Hs waspada dasar profil', 'INDEX(r_VWP,MATCH(p_PROFV,r_VWPK,0),1)');
  P('BA', 'Hs hindari dasar profil', 'INDEX(r_VWP,MATCH(p_PROFV,r_VWPK,0),2)');
  P('SW', 'Hs waspada skenario', 'ROUND(IF(p_SCEN="S1",2.5,IF(p_SCEN="S3",MAX(0.5,p_BW-0.5),IF(p_SCEN="S4",MAX(0.5,p_BW+0.5),p_BW))),2)', 'limitsFor(): S3/S4 ±0,5 (min 0,5)');
  P('SA', 'Hs hindari skenario', 'ROUND(IF(p_SCEN="S1",3,IF(p_SCEN="S3",MAX(p_SW+0.25,p_BA-0.5),IF(p_SCEN="S4",MAX(p_SW+0.25,p_BA+0.5),p_BA))),2)');
  P('BWW', 'Angin waspada dasar (kn)', 'INDEX(r_VWP,MATCH(p_PROFV,r_VWPK,0),3)');
  P('BWA', 'Angin hindari dasar (kn)', 'IF(i_vw_wind_avoid="REVIEW_ONLY",k_BIG,INDEX(r_VWP,MATCH(p_PROFV,r_VWPK,0),4))');
  P('VA', 'Hs hindari per kapal', 'ROUND(MAX(0.5,i_v_transit_hs+(p_SA-p_BA)),2)', 'transitHs + selisih skenario terhadap S2');
  P('VWA', 'Angin hindari per kapal (kn)', 'IF(i_vw_wind_avoid="REVIEW_ONLY",k_BIG,IF(ISNUMBER(i_v_transit_wind),ROUND(i_v_transit_wind,2),p_BWA))');
  P('HSW', 'Hs WASPADA efektif (Z2)', 'IF(p_SCEN="S0",k_BIG,IF(p_VEH=1,ROUND(MIN(p_SW,p_VA),2),p_SW))', 'S0 = tanpa batas', '0.00');
  P('HSA', 'Hs HINDARI efektif (Z3)', 'IF(p_SCEN="S0",k_BIG,IF(p_VEH=1,p_VA,p_SA))', '', '0.00');
  P('WW', 'Angin WASPADA efektif (kn)', 'IF(p_SCEN="S0",k_BIG,IF(p_VEH=1,ROUND(MIN(p_BWW,IF(p_VWA<k_BIG,p_VWA,p_BWW)),2),p_BWW))', '', '0.0');
  P('WA', 'Angin HINDARI efektif (kn)', 'IF(p_SCEN="S0",k_BIG,IF(p_VEH=1,p_VWA,p_BWA))', 'k_BIG = tidak memicu', '0.0');
  for (const [nm, key, label] of [['ALLOWRR', 'vw_rr', 'Reroute'], ['ALLOWWT', 'vw_wt', 'Tunda berangkat'], ['ALLOWSH', 'vw_sh', 'Shelter'], ['ALLOWMN', 'vw_mn', 'Manuver']]) P(nm, `${label} diizinkan (1/0)`, `IF(i_${key}=1,1,0)`);
  P('DEPCHK', 'Cek forecast sebelum berangkat (1/0)', 'IF(OR(p_ALLOWRR=1,p_ALLOWWT=1),1,0)', 'Tanpa reroute & tunda: berangkat sesuai jadwal');
  P('MF', 'Faktor kecepatan manuver', 'i_vw_maneuver');
  P('RSF', 'Faktor kecepatan Z2', 'k_RSF'); P('CSF', 'Faktor kecepatan Z4', 'k_CSF');
  P('DHF', 'Faktor Hs rute terlindung', 'INDEX(r_CLS,MATCH(p_SC,r_CLSK,0),3)');
  P('DDF', 'Faktor jarak rute terlindung', 'INDEX(r_CLS,MATCH(p_SC,r_CLSK,0),4)');
  P('SHTR', 'Transit ke/dari shelter (j)', 'INDEX(r_CLS,MATCH(p_SC,r_CLSK,0),1)');
  P('SHSTAY', 'Lama tinggal min shelter (j)', 'INDEX(r_CLS,MATCH(p_SC,r_CLSK,0),2)');
  P('SHMAX', 'Batas tinggal shelter (j)', 'k_SHMAX'); P('MAXDELAY', 'Batas tunda berangkat (j)', 'k_MAXDELAY');
  P('HSS', 'Skala Hs', 'i_wx_hs_scale'); P('WSS', 'Skala angin', 'i_wx_wind_scale');
  Psec('TOM — opsi');
  P('MAXWAIT', 'Batas tunggu (j)', 'i_tom_maxwait'); P('MAXSTOP', 'Stop sebelum disconnect (j)', 'i_tom_maxstop'); P('LEAD', 'Forecast lead (j)', 'i_tom_lead');
  P('RSH', 'Stabilization (j)', 'i_tom_restart_stab'); P('CLR', 'Clearance (j)', 'i_tom_clearance');
  P('CAPHS', 'Cap Hs per kapal PILOT/BERTHING (m)', 'IF(p_VEH=1,i_v_transit_hs,k_BIG)', 'tomCapsForVessel(): hanya set PILOT & BERTHING_START');
  P('CAPW', 'Cap angin per kapal (m/s)', 'IF(AND(p_VEH=1,ISNUMBER(i_v_transit_wind)),ROUND(i_v_transit_wind*k_KN,3),k_BIG)');
  Psec('Per lokasi (C = L0 terminal, D..F = L1..L3)');
  PV('IDX', 'Indeks lokasi', (c) => `${c}`);
  PV('ACTIVE', 'Aktif (1/0)', (c) => `IF(${c}<=p_K,1,0)`);
  PV('LOCNAME', 'Nama', (c, n) => `INDEX(i_loc_name,1,${n})`);
  PV('PROFL', 'Profil TOM', (c, n) => `INDEX(i_loc_profile,1,${n})`);
  const rcRow = PV('RC', 'RC', (c, n) => `IF(ISNUMBER(SEARCH("4",INDEX(i_loc_rc,1,${n}))),"RC4",IF(ISNUMBER(SEARCH("3",INDEX(i_loc_rc,1,${n}))),"RC3",IF(ISNUMBER(SEARCH("2",INDEX(i_loc_rc,1,${n}))),"RC2","RC1")))`, 'normalizeRcKey()');
  PV('FAC', 'Faktor Hs lokal berth', (c, n, L) => `IF(${L}$${rcRow}="RC4",1,INDEX(r_FAC,MATCH(INDEX(i_loc_level,1,${n}),r_FACK,0),1))`, 'RC4 (T8 offshore) = 1,0');
  PV('CUR', 'Arus (m/s)', (c, n) => `IF(ISNUMBER(INDEX(i_loc_current,1,${n})),INDEX(i_loc_current,1,${n}),0.3)`);
  PV('QEFF', 'Q_eff = max(50; min(Q_ship; Q_shore)) (m³/j)', (c, n) => `MAX(50,MIN(p_QSHIP,IF(INDEX(i_loc_qshore,1,${n})>0,INDEX(i_loc_qshore,1,${n}),p_QSHIP)))`);
  const DURK = ['APP', 'MOOR', 'CONN', 'COOL', 'RUP', 'RDN', 'PURGE', 'DISC', 'UNM', 'NONC', 'RAMPOV'];
  const DURL = ['Approach & turning', 'Mooring', 'Connect', 'Cooldown', 'Ramp-up', 'Ramp-down', 'Line purge', 'Disconnect', 'Unmooring & depart', 'Non-cargo', 'Ramp overhead'];
  DURK.forEach((dk, k) => PV(dk, `Durasi ${DURL[k]} (j)`, (c, n, L) => `INDEX(r_DUR,MATCH(p_SC&"|"&${L}$${rcRow},r_DURK,0),${k + 1})`));
  PV('BSEQ', 'Berth seq = approach + mooring', (c, n) => `INDEX(p_APP,1,${n})+INDEX(p_MOOR,1,${n})`);
  PV('CSEQ', 'Conn seq = connect + cooldown + ramp-up', (c, n) => `INDEX(p_CONN,1,${n})+INDEX(p_COOL,1,${n})+INDEX(p_RUP,1,${n})`);
  PV('SHUT', 'Shutdown = ramp-down + purge + disconnect + unmooring + 1', (c, n) => `INDEX(p_RDN,1,${n})+INDEX(p_PURGE,1,${n})+INDEX(p_DISC,1,${n})+INDEX(p_UNM,1,${n})+1`, 'margin 1 j (asumsi kode)');
  const SETS = [['PIL', 'PILOT'], ['BS', 'BERTHING_START'], ['CS', 'CONNECTION_START'], ['ST', 'CARGO_CESSATION'], ['DP', 'DEPARTURE']];
  const PARS = [['HS', 1, 'Hs'], ['TP', 2, 'Tp'], ['W', 3, 'angin m/s'], ['C', 4, 'arus'], ['VIS', 5, 'visibilitas m']];
  for (const [sk, sname] of SETS) for (const [pk, col, plab] of PARS) {
    PV(`T_${sk}_${pk}`, `Batas ${sname} ${plab}`, (c, n) => {
      const base = `INDEX(r_TOM,MATCH(INDEX(p_PROFL,1,${n})&"|${sname}",r_TOMK,0),${col})`;
      if (pk === 'VIS') return `IF(ISNUMBER(${base}),${base},0)`; // tanpa batas visibilitas → 0 (vis ≥ 0 selalu lolos)
      if ((sk === 'PIL' || sk === 'BS') && pk === 'HS') return `IF(ISNUMBER(${base}),IF(${base}<=p_CAPHS,${base},p_CAPHS),k_BIG)`;
      if ((sk === 'PIL' || sk === 'BS') && pk === 'W') return `IF(ISNUMBER(${base}),IF(${base}<=p_CAPW,${base},p_CAPW),k_BIG)`;
      return `IF(ISNUMBER(${base}),${base},k_BIG)`;
    });
  }
  PV('ISFIXD', 'Profil FIX_D (aksi angin bertahap)', (c, n) => `IF(INDEX(p_PROFL,1,${n})="FIX_D",1,0)`);
  PV('DH', 'Demand (m³/jam)', (c, n) => `IF(AND(${c}>=1,${c}<=p_K),INDEX(i_loc_demand_bbtud,1,${n})*k_BBTUD/24,0)`, 'BBTUD × k_BBTUD / 24');
  PV('MAXM3', 'Isi maks tangki = tangki × filling_pct', (c, n) => `INDEX(i_loc_tank_m3,1,${n})*i_fill_pct`);
  PV('HEEL', 'Heel tangki = tangki × unpumpable_pct', (c, n) => `INDEX(i_loc_tank_m3,1,${n})*i_unpump_pct`);
  PV('INV0', 'Inventori awal = min(tangki × isi awal; isi maks)', (c, n) => `MIN(INDEX(i_loc_tank_m3,1,${n})*IF(ISNUMBER(INDEX(i_loc_init_pct,1,${n})),INDEX(i_loc_init_pct,1,${n}),i_fill_pct),INDEX(p_MAXM3,1,${n}))`);
  PV('LEGNM', 'Jarak leg yang berangkat dari lokasi ini (NM)', (c, n) => `IF(${c}<p_K,INDEX(i_leg_nm,1,${n}),IF(${c}=p_K,INDEX(i_leg_nm,1,4),0))`, 'p<K: Lp→Lp+1 · p=K: pulang');
  PV('SEADIST', 'Jarak leg titik laut S01/S12/S23/SR (NM)', (c, n) => `INDEX(i_leg_nm,1,${n})`);
  PV('MDEP', 'Slot lookahead berangkat = INT(min(48; jarak/V0)/3)', (c, n) => `INT(MIN(48,INDEX(p_SEADIST,1,${n})/p_V0)/3)`, 'aheadWorst(t,0,V0,transitH)');
  Psec('Siklus & dispatch');
  P('NOMCYC', 'Siklus nominal (j)', 'SUM(p_LEGNM)/p_V0+(p_K+1)*12+p_LOADM3/p_QSHIP*2', 'nominalCycleH');
  P('LEADH', 'Lead dispatch = 0,4 × siklus (j)', 'p_NOMCYC*0.4');
  P('ROOMREQ', 'Ruang tangki minimum untuk berangkat (m³)', 'IF(p_K>=1,0.8*MIN(p_LOADM3-p_HEELON,SUMPRODUCT(p_ACTIVE,(p_IDX>=1)*1,p_MAXM3-p_HEEL)),0)', '0,8 × min(deliverable; Σ(isi maks − heel))');
  PV('REORD', 'Titik pesan ulang (jam stok)', (c, n) => `IF(AND(${c}>=1,${c}<=p_K),12+p_LOADM3/p_QSHIP+SUMPRODUCT((p_IDX<${c})*p_LEGNM)/p_V0+${c}*12+MAX(12,0.1*p_NOMCYC),0)`, 'muat + layar + 12 j per kunjungan sampai lokasi ini + cadangan max(12 j; 10% siklus)');
  wp.freeze(4, 3);

  // ════════════════ Cuaca_3jam ════════════════
  const wc = wb.sheet('Cuaca_3jam');
  wc.set(1, 1, 'DERET CUACA PER SLOT 3 JAM (UTC) — Hs offshore m, angin knot, arus m/s, curah hujan mm/3jam', ST.T);
  wc.set(2, 1, meta.weatherNote || 'L0..L3 = sel grid di lokasi (Hs, angin, arus, hujan); S01/S12/S23/SR = titik laut representatif tiap leg (Hs, angin). Baris berurutan tanpa lubang mulai slot 0.', ST.S);
  wc.set(3, 1, 'Arus & curah hujan = grid Copernicus (kolom current/precip); 0 = kolom grid kosong → workbook pakai arus input statis & visibilitas 10.000 m. Cuaca laut satu titik per leg.', ST.S);
  hdr(wc, 5, 1, 'Slot', 7); hdr(wc, 5, 2, 'Waktu UTC', 17);
  const ptNames = meta.pointNames || POINT_LABEL;
  // L0..L3 (k<4) = 4 kolom; titik laut S01..SR = 2 kolom. Offset kolom awal tiap titik: lokasi 3+4k, laut 19+2(k-4).
  const colOf = (k) => (k < 4 ? 3 + 4 * k : 19 + 2 * (k - 4));
  POINT_LABEL.forEach((p, k) => {
    const c0 = colOf(k), nCol = k < 4 ? 4 : 2;
    hdr(wc, 4, c0, `${p}${ptNames[k] && ptNames[k] !== p ? ` · ${ptNames[k]}` : ''}`); for (let j = 1; j < nCol; j++) wc.set(4, c0 + j, null, ST.H); wc.merge(`${CL(c0)}4:${CL(c0 + nCol - 1)}4`);
    hdr(wc, 5, c0, 'Hs m', 8); hdr(wc, 5, c0 + 1, 'Angin kn', 8);
    if (k < 4) { hdr(wc, 5, c0 + 2, 'Arus m/s', 8); hdr(wc, 5, c0 + 3, 'Hujan mm', 8); }
  });
  wc.height(4, 30);
  weather.forEach((row, i) => {
    const rw = 6 + i;
    wc.set(rw, 1, i).set(rw, 2, { f: `p_START+A${rw}*3/24` }, { fmt: 'yyyy-mm-dd hh:mm' });
    row.forEach((v, k) => wc.set(rw, 3 + k, Number.isFinite(v) ? +Number(v).toFixed(3) : 0, { color: '0000FF' }));
  });
  name('w_CU', `Cuaca_3jam!$C$6:$Z$${5 + NG}`);
  wc.freeze(6, 3);

  // ════════════════ Grid (gate TOM & zona VWRM per slot) ════════════════
  const wg = wb.sheet('Grid');
  const gspec = [];
  // Lokasi L0..L3 = 4 kolom (Hs, angin, arus, hujan) mulai kolom 4c+1; titik laut mulai kolom 16+2c+1.
  const locHs = (c) => `INDEX(w_CU,ROW()-1,${4 * c + 1})*p_HSS`, locW = (c) => `INDEX(w_CU,ROW()-1,${4 * c + 2})*p_WSS`;
  const locCur = (c) => `INDEX(w_CU,ROW()-1,${4 * c + 3})`, locPre = (c) => `INDEX(w_CU,ROW()-1,${4 * c + 4})`;
  const T = (sk, pk, c) => `INDEX(p_T_${sk}_${pk},1,${c + 1})`;
  // cur = arus grid per slot (fallback arus input statis bila kolom grid 0/kosong). vis = visibilitas dari curah hujan
  // (mm/jam = hujan/3; vis = 10.000/(1+0,8·mm/jam), lantai 500 m) → hujan 0 ⇒ 10.000 m (selalu lolos, = proxy lama).
  const env = (c) => ({ hsB: `ROUND(${locHs(c)}*INDEX(p_FAC,1,${c + 1}),3)`, hsP: `ROUND(${locHs(c)},3)`, tp: `ROUND(MAX(3,5*SQRT(${locHs(c)})),2)`, wm: `${locW(c)}*k_KN`, cur: `IF(${locCur(c)}>0,${locCur(c)},INDEX(p_CUR,1,${c + 1}))`, vis: `ROUND(MAX(500,10000/(1+0.8*(${locPre(c)}/3))),0)` });
  for (let c = 0; c < 4; c++) { const e = env(c); gspec.push([`PIL${c}`, `Pilot OK L${c}`, `IF(AND(${e.hsP}<=${T('PIL', 'HS', c)},${e.tp}<=${T('PIL', 'TP', c)},${e.wm}<=${T('PIL', 'W', c)},${e.cur}<=${T('PIL', 'C', c)},${e.vis}>=${T('PIL', 'VIS', c)}),1,0)`]); }
  for (const [k, sk, lab] of [['BS', 'BS', 'Berthing start OK'], ['CS', 'CS', 'Connection start OK']]) for (let c = 0; c < 4; c++) { const e = env(c); const visCond = sk === 'BS' ? `,${e.vis}>=${T(sk, 'VIS', c)}` : ''; gspec.push([`${k}${c}`, `${lab} L${c}`, `IF(AND(${e.hsB}<=${T(sk, 'HS', c)},${e.tp}<=${T(sk, 'TP', c)},${e.wm}<=${T(sk, 'W', c)},${e.cur}<=${T(sk, 'C', c)}${visCond}),1,0)`]); }
  for (const [k, sk, lab] of [['ST', 'ST', 'Stop cargo (breach)'], ['DP', 'DP', 'Departure breach']]) for (let c = 0; c < 4; c++) { const e = env(c); gspec.push([`${k}${c}`, `${lab} L${c}`, `IF(OR(${e.hsB}>=${T(sk, 'HS', c)},${e.tp}>=${T(sk, 'TP', c)},${e.wm}>=${T(sk, 'W', c)},${e.cur}>=${T(sk, 'C', c)}),1,0)`]); }
  for (let c = 0; c < 4; c++) { const wm = env(c).wm; gspec.push([`WS${c}`, `FIX_D tahap angin L${c}`, `IF(INDEX(p_ISFIXD,1,${c + 1})=0,0,IF(${wm}>=k_WS3,3,IF(${wm}>=k_WS2,2,IF(${wm}>=k_WS1,1,0))))`]); }
  for (const nk of ['NST', 'NBS', 'NCS']) for (let c = 0; c < 4; c++) gspec.push([`${nk}${c}`, `Slot breach berikut ${nk.slice(1)} L${c}`, null]);
  const seaHs = (c, f = '') => `INDEX(w_CU,ROW()-1,${16 + 2 * c + 1})*p_HSS${f}`, seaW = (c) => `INDEX(w_CU,ROW()-1,${16 + 2 * c + 2})*p_WSS`;
  for (let c = 0; c < 4; c++) gspec.push([`RN${c}`, `Zona laut ${POINT_LABEL[4 + c]}`, `IF(OR(${seaHs(c)}>=p_HSA,${seaW(c)}>=p_WA),3,IF(OR(${seaHs(c)}>=p_HSW,${seaW(c)}>=p_WW),2,0))`]);
  for (let c = 0; c < 4; c++) gspec.push([`RR${c}`, `Zona laut terlindung ${POINT_LABEL[4 + c]}`, `IF(OR(${seaHs(c, '*p_DHF')}>=p_HSA,${seaW(c)}>=p_WA),3,IF(OR(${seaHs(c, '*p_DHF')}>=p_HSW,${seaW(c)}>=p_WW),2,0))`]);
  for (const nk of ['W12N', 'W12R', 'WDN', 'WDR']) for (let c = 0; c < 4; c++) gspec.push([`${nk}${c}`, `${nk.startsWith('W12') ? 'Zona terburuk 12 j' : 'Zona terburuk transit'} ${nk.endsWith('R') ? 'terlindung ' : ''}${POINT_LABEL[4 + c]}`, null]);
  const GI = {}; gspec.forEach(([k], j) => { GI[k] = 3 + j; });
  hdr(wg, 1, 1, 'Slot', 7); hdr(wg, 1, 2, 'Waktu UTC', 16);
  for (const [k, h] of gspec) hdr(wg, 1, GI[k], h, 9);
  wg.height(1, 54);
  const last = NG + 1; // baris slot terakhir; baris last+1 = sentinel (tidak ada breach berikutnya)
  const gcols = [{ c: 1, f: () => 'ROW()-2' }, { c: 2, f: (rw) => `p_START+A${rw}*3/24`, style: { fmt: 'yyyy-mm-dd hh:mm' } }];
  for (const [k, , t] of gspec) {
    const kk = k.slice(0, -1), c4 = Number(k.slice(-1)), col = CL(GI[k]);
    let f;
    if (t) f = () => t;
    else if (['NST', 'NBS', 'NCS'].includes(kk)) {
      const src = CL(GI[{ NST: 'ST', NBS: 'BS', NCS: 'CS' }[kk] + c4]);
      f = (rw) => `IF(${src}${rw}=${kk === 'NST' ? 1 : 0},A${rw},${col}${rw + 1})`;
    } else if (kk === 'W12N' || kk === 'W12R') { const src = CL(GI[(kk === 'W12N' ? 'RN' : 'RR') + c4]); f = (rw) => `MAX(${src}${rw}:${src}${rw + 4})`; }
    else { const src = CL(GI[(kk === 'WDN' ? 'RN' : 'RR') + c4]); f = (rw) => `MAX(${src}${rw}:INDEX(${src}:${src},MIN(${last},ROW()+INDEX(p_MDEP,1,${c4 + 1}))))`; }
    gcols.push({ c: GI[k], f });
  }
  wg.block(2, last, gcols);
  for (const kk of ['NST', 'NBS', 'NCS']) for (let c = 0; c < 4; c++) wg.set(last + 1, GI[`${kk}${c}`], 1e6, ST.S);
  wg.set(last + 1, 2, 'sentinel', ST.S);
  for (const key of ['PIL', 'BS', 'CS', 'ST', 'DP', 'WS', 'NST', 'NBS', 'NCS', 'RN', 'RR', 'W12N', 'W12R', 'WDN', 'WDR']) name(`G_${key}`, `Grid!$${CL(GI[`${key}0`])}$2:$${CL(GI[`${key}3`])}$${last}`);
  wg.freeze(2, 3);

  // ════════════════ Sim (trace iterasi engine) ════════════════
  const wsim = wb.sheet('Sim');
  const S = [];
  const col = (k, h, f, w = 9, fmt = null) => S.push({ k, h, f, w, fmt });
  const pv = (v) => `INDEX(p_${v},1,{P^}+1)`;
  col('ST', 'State', '{NX^}', 7);
  col('T0', 't awal (j)', '{T1^}', 10, '0.000');
  col('TGL', 'Waktu UTC', 'p_START+{T0}/24', 15, 'yyyy-mm-dd hh:mm');
  col('SL', 'Slot', 'MIN(p_NS-1,INT({T0}/3))', 6);
  col('SEA', 'Titik laut', 'IF({LFROM^}<p_K,{LFROM^},3)', 5);
  col('HSR', 'Hs laut', 'INDEX(w_CU,{SL}+1,16+2*{SEA}+1)*p_HSS', 7, '0.00');
  col('WSR', 'Angin laut kn', 'INDEX(w_CU,{SL}+1,16+2*{SEA}+2)*p_WSS', 7, '0.0');
  col('RRNOW', 'Reroute di laut', 'IF(AND({ST}="VS",{LRR^}=0,p_ALLOWRR=1,{LDIST^}-{LS^}>20),IF(AND(INDEX(G_W12N,{SL}+1,{SEA}+1)=3,INDEX(G_W12R,{SL}+1,{SEA}+1)<3),1,0),0)', 6);
  col('HSE', 'Hs efektif', 'IF(OR({LRR^}=1,{RRNOW}=1),{HSR}*p_DHF,{HSR})', 7, '0.00');
  col('ZR', 'Zona (Hs,angin)', 'IF(OR({HSE}>=p_HSA,{WSR}>=p_WA),3,IF(OR({HSE}>=p_HSW,{WSR}>=p_WW),2,0))', 6);
  col('VB', 'V speed-loss kn', 'p_V0*(1-MIN(0.6,0.02*{HSE}^2+0.0004*{WSR}^2))', 7, '0.00');
  col('ZN', 'Zona langkah', 'IF({ST}="VS",IF({ZR}=3,IF(p_ALLOWSH=1,3,IF(p_ALLOWMN=1,5,4)),IF({ZR}=2,2,IF(1-{VB}/p_V0>0.02,1,0))),IF({ST}="VR",IF({ZR}=3,IF(p_ALLOWMN=1,5,4),IF({ZR}=2,2,IF(1-{VB}/p_V0>0.02,1,0))),""))', 6);
  col('VSP', 'V langkah kn', 'IF({ZN}=5,MIN({VB},p_MF*p_V0),IF({ZN}=2,MIN({VB},p_RSF*p_V0),IF({ZN}=4,MIN({VB},p_CSF*p_V0),{VB})))', 7, '0.00');
  col('QE', 'Q_eff', pv('QEFF'), 7);
  col('FPIL', 'Pilot OK', 'INDEX(G_PIL,{SL}+1,{P^}+1)', 5);
  col('FCS', 'Conn start OK', 'INDEX(G_CS,{SL}+1,{P^}+1)', 5);
  col('FSTP', 'Stop breach', 'INDEX(G_ST,{SL}+1,{P^}+1)', 5);
  col('FDEP', 'Dep breach', 'INDEX(G_DP,{SL}+1,{P^}+1)', 5);
  col('FWS', 'FIX_D tahap angin', 'INDEX(G_WS,{SL}+1,{P^}+1)', 5);
  col('SSTP', 's breach stop (j)', 'MAX(0,ROUNDUP(3*INDEX(G_NST,{SL}+1,{P^}+1)-{T0},0))', 7);
  col('SBS', 's gagal berth (j)', 'MAX(0,ROUNDUP(3*INDEX(G_NBS,{SL}+1,{P^}+1)-{T0},0))', 7);
  col('SCS', 's gagal conn (j)', 'MAX(0,ROUNDUP(3*INDEX(G_NCS,{SL}+1,{P^}+1)-{T0},0))', 7);
  col('HX', 'min(sisa/Q;12)+shutdown', `MIN({CREM^}/{QE},12)+${pv('SHUT')}`, 7, '0.00');
  col('S1', 's breach ≥1 (transfer)', 'MAX(1,ROUNDUP(3*INDEX(G_NST,MIN(p_NS-1,INT(({T0}+1)/3))+1,{P^}+1)-{T0},0))', 7);
  col('SB', 'Stabil sejak', 'IF({ST}="CS",IF(AND({FCS}=1,{FSTP}=0),IF({CSB^}<0,{T0},{CSB^}),-1),{CSB^})', 8, '0.00');
  const invT = (k) => `MAX(MIN(INDEX(p_HEEL,1,${k + 1}),{IV${k}^}),{IV${k}^}-INDEX(p_DH,1,${k + 1})*(MIN({T0},p_H)-{IT${k}^}))`;
  const room = [1, 2, 3].map((k) => `IF(${k}<=p_K,MAX(0,INDEX(p_MAXM3,1,${k + 1})-(${invT(k)}-INDEX(p_DH,1,${k + 1})*p_LEADH)),0)`).join('+');
  col('ROOM', 'Ruang tangki (dispatch)', `IF({ST}="DSP",${room},"")`, 9, '#,##0');
  const urgent = [1, 2, 3].map((k) => `AND(${k}<=p_K,${invT(k)}-INDEX(p_HEEL,1,${k + 1})<INDEX(p_DH,1,${k + 1})*INDEX(p_REORD,1,${k + 1}))`).join(',');
  col('URG', 'Stok di bawah titik pesan ulang', `IF({ST}="DSP",IF(OR(${urgent}),1,0),0)`, 6);
  const dsp = 'IF({T0}>=p_H,"END",IF(AND({DW^}=0,{MDONE^}=0,{T0}>=p_MAINTAT),"MAINT",IF(OR({DW^}>=1440,{ROOM}>=p_ROOMREQ,{URG}=1),"DSP_GO","DSP_WAIT")))';
  const ca = `IF({T0}-{CARR^}>p_MAXWAIT,"CA_ABORT",IF(AND({FPIL}=1,{SSTP}>MIN(${pv('BSEQ')}+${pv('CSEQ')}+{HX},p_LEAD),{SBS}>${pv('BSEQ')}+${pv('CSEQ')}),"CA_GO","CA_WAIT"))`;
  const af = `IF({CREM^}<=0.000001,"SD",IF({T0}-{CALG^}>p_MAXWAIT,"ABORT",IF({FDEP}=1,"AF_CONT",IF(AND({SSTP}>MIN(${pv('CSEQ')}+{HX},p_LEAD),{SCS}>${pv('CSEQ')}),"AF_GO","AF_WAIT"))))`;
  const xf = `IF({CREM^}<=0.000001,"SD",IF({T0}-{CALG^}>p_MAXWAIT,"ABORT",IF({FWS}>=3,"XF_CD",IF({FWS}=2,"XF_STOP",IF({FWS}=1,"XF_CONT",IF({FSTP}=1,"XF_STOP",IF(AND({S1}<=MIN(ROUNDUP({CREM^}/{QE}+${pv('SHUT')},0),p_LEAD),{S1}<=${pv('SHUT')}),"XF_STOP","XF_CONT")))))))`;
  const cs = `IF({CREM^}<=0.000001,"SD",IF({T0}-{CALG^}>p_MAXWAIT,"ABORT",IF({FWS}>=3,"CS_DISC",IF({FSTP}=1,IF({T0}-{CSS^}>=p_MAXSTOP,"CS_DISC","CS_WAIT"),IF(AND({FCS}=1,{SB}>=0,{T0}-{SB}>=p_RSH+p_CLR,{SSTP}>MIN({HX},p_LEAD),{SCS}>${pv('RUP')}),"CS_RESTART","CS_WAIT")))))`;
  const dw = 'IF(OR({FDEP}=0,{T0}-{CDS^}>p_MAXWAIT),"DW_GO","DW_WAIT")';
  const vd = 'IF(INDEX(G_WDN,{SL}+1,{SEA}+1)<3,"VD_GO",IF(AND(p_ALLOWRR=1,INDEX(G_WDR,{SL}+1,{SEA}+1)<3),"VD_RR",IF(OR(p_ALLOWWT=0,{LDLY^}>=p_MAXDELAY),"VD_GO","VD_WAIT")))';
  const vs = 'IF({ZN}=3,"VS_SH",IF({RRNOW}=1,"VS_RR","VS"))';
  const vw = 'IF({LHELD^}>=p_SHMAX,"VW_EXIT",IF(AND({LHELD^}>=p_SHSTAY,IF(AND({HSE}<p_HSW,{WSR}<p_WW),{LSTAB^}+0.5,0)>=3),"VW_EXIT","VW_WAIT"))';
  const le = 'IF({LTO^}=0,"LE_TERM",IF({T0}>=p_H,"LE_END","LE_SITE"))';
  col('DEC', 'Keputusan', `IF({ST}="END","END",IF({ST}="DSP",${dsp},IF({ST}="CA",${ca},IF({ST}="AF",${af},IF({ST}="XF",${xf},IF({ST}="CS",${cs},IF({ST}="DW",${dw},IF({ST}="CE",IF({CK^}=0,"CE_L","CE_U"),IF({ST}="VD",${vd},IF({ST}="VS",${vs},IF({ST}="VW",${vw},IF({ST}="VR","VR",IF({ST}="LE",${le},"ERR")))))))))))))`, 10);
  col('FULL', 'Sisa − vol ramp-down', `MAX(0,{CREM^}-0.5*{QE}*${pv('RDN')})`, 8, '0.0');
  col('XV', 'Vol pompa langkah', 'IF({DEC}="XF_CONT",MIN({FULL},{QE}*0.5),0)', 8, '0.0');
  col('LDIST', 'Jarak leg (NM)', `IF(LEFT({DEC},3)="CE_",${pv('LEGNM')},IF({DEC}="VD_RR",{LDIST^}+{LDIST^}*(p_DDF-1),IF({RRNOW}=1,{LDIST^}+({LDIST^}-{LS^})*(p_DDF-1),{LDIST^})))`, 8, '0.0');
  col('DS', 'Jarak langkah', 'IF(OR({DEC}="VS",{DEC}="VS_RR",{DEC}="VR"),MIN({LDIST}-{LS^},{VSP}*0.5),0)', 7, '0.000');
  const DECS = ['END', 'MAINT', 'DSP_GO', 'DSP_WAIT', 'CA_WAIT', 'CA_GO', 'CA_ABORT', 'AF_WAIT', 'AF_CONT', 'AF_GO', 'SD', 'ABORT', 'XF_CONT', 'XF_STOP', 'XF_CD',
    'CS_WAIT', 'CS_RESTART', 'CS_DISC', 'DW_WAIT', 'DW_GO', 'CE_L', 'CE_U', 'VD_GO', 'VD_RR', 'VD_WAIT', 'VS', 'VS_RR', 'VR', 'VS_SH', 'VW_WAIT', 'VW_EXIT', 'LE_TERM', 'LE_END', 'LE_SITE'];
  col('DM', 'Kode keputusan', `MATCH({DEC},{${DECS.map((d) => `"${d}"`).join(',')}},0)`, 5);
  const CH = (items) => `IF({DM}<=17,CHOOSE({DM},${items.slice(0, 17).join(',')}),CHOOSE({DM}-17,${items.slice(17).join(',')}))`; // LibreOffice: CHOOSE ≤ 30 argumen
  const T1map = { END: '{T0}', MAINT: '{T0}+p_MAINTH', DSP_GO: '{T0}', DSP_WAIT: '{T0}+6', CA_WAIT: '{T0}+0.5', CA_GO: `{T0}+${pv('BSEQ')}`, CA_ABORT: '{T0}',
    AF_WAIT: '{T0}+0.5', AF_CONT: '{T0}+0.5', AF_GO: `{T0}+${pv('CSEQ')}`,
    SD: `IF(AND({CCON^}=1,{CAB^}=0),{T0}+${pv('RDN')}+${pv('PURGE')}+${pv('DISC')},{T0})`, ABORT: `IF({CCON^}=1,{T0}+${pv('PURGE')}+${pv('DISC')},{T0})`,
    XF_CONT: '{T0}+{XV}/{QE}', XF_STOP: `{T0}+${pv('RDN')}`, XF_CD: `{T0}+${pv('RDN')}+${pv('PURGE')}+${pv('DISC')}`,
    CS_WAIT: '{T0}+0.5', CS_RESTART: `{T0}+${pv('RUP')}`, CS_DISC: `{T0}+${pv('PURGE')}+${pv('DISC')}`, DW_WAIT: '{T0}+0.5', DW_GO: `{T0}+${pv('UNM')}`,
    CE_L: '{T0}', CE_U: '{T0}', VD_GO: '{T0}', VD_RR: '{T0}', VD_WAIT: '{T0}+3', VS: '{T0}+{DS}/{VSP}', VS_RR: '{T0}+{DS}/{VSP}', VR: '{T0}+{DS}/{VSP}',
    VS_SH: '{T0}+p_SHTR', VW_WAIT: '{T0}+0.5', VW_EXIT: '{T0}+p_SHTR', LE_TERM: '{T0}', LE_END: '{T0}', LE_SITE: '{T0}' };
  col('T1', 't akhir (j)', CH(DECS.map((d) => T1map[d])), 10, '0.000');
  const NXend = 'IF({LS}>={LDIST}-0.000001,"LE","VS")', NXce = 'IF({T1}>=p_H,"END",IF(p_DEPCHK=1,"VD","VS"))';
  const NXmap = { END: '"END"', MAINT: '"DSP"', DSP_GO: '"CA"', DSP_WAIT: '"DSP"', CA_WAIT: '"CA"', CA_GO: '"AF"', CA_ABORT: '"CE"', AF_WAIT: '"AF"', AF_CONT: '"AF"', AF_GO: '"XF"',
    SD: '"DW"', ABORT: 'IF({CCON^}=1,"DW","CE")', XF_CONT: '"XF"', XF_STOP: '"CS"', XF_CD: '"AF"', CS_WAIT: '"CS"', CS_RESTART: '"XF"', CS_DISC: '"AF"',
    DW_WAIT: '"DW"', DW_GO: '"CE"', CE_L: NXce, CE_U: NXce, VD_GO: '"VS"', VD_RR: '"VS"', VD_WAIT: '"VD"', VS: NXend, VS_RR: NXend, VR: NXend,
    VS_SH: '"VW"', VW_WAIT: '"VW"', VW_EXIT: '"VR"', LE_TERM: '"DSP"', LE_END: '"END"', LE_SITE: '"CA"' };
  col('LS', 'Posisi s (NM)', 'IF(LEFT({DEC},3)="CE_",0,{LS^}+{DS})', 8, '0.0');
  col('NX', 'State berikut', CH(DECS.map((d) => NXmap[d])), 7);
  col('P', 'Lokasi', 'IF({DEC}="DSP_GO",0,IF({DEC}="LE_SITE",{LTO^},IF({DEC}="LE_TERM",0,{P^})))', 5);
  col('CBOG', 'Kargo setelah BOG', 'MAX(0,{CARGO^}-p_CAP*p_BORD*(({T0}-{LSTART^})/24))', 9, '#,##0.0');
  const kk = '{LTO^}';
  const invk = `MAX(MIN(INDEX(p_HEEL,1,${kk}+1),CHOOSE(MAX(1,${kk}),{IV1^},{IV2^},{IV3^})),CHOOSE(MAX(1,${kk}),{IV1^},{IV2^},{IV3^})-INDEX(p_DH,1,${kk}+1)*(MIN({T1},p_H)-CHOOSE(MAX(1,${kk}),{IT1^},{IT2^},{IT3^})))`;
  const deliv = 'MAX(0,{CBOG}-p_HEELON)';
  const share = `IF(${kk}=p_K,${deliv},${deliv}*INDEX(p_DH,1,${kk}+1)/SUMPRODUCT((p_IDX>=${kk})*(p_IDX<=p_K)*p_DH))`;
  const roomu = `MAX(0,INDEX(p_MAXM3,1,${kk}+1)-${invk}+INDEX(p_DH,1,${kk}+1)*12)`;
  col('UVOL', 'Volume bongkar rencana', `IF({DEC}="LE_SITE",MIN(${share},${roomu}),0)`, 9, '#,##0.0');
  col('CPLAN', 'Volume rencana call', 'IF({DEC}="DSP_GO",MAX(0,p_LOADM3-{CARGO^}),IF({DEC}="LE_SITE",{UVOL},{CPLAN^}))', 9, '#,##0.0');
  col('CREM', 'Sisa volume', `IF(OR({DEC}="DSP_GO",{DEC}="LE_SITE"),{CPLAN},IF({DEC}="AF_GO",{CREM^}-MIN({CREM^},0.5*{QE}*${pv('RUP')}),IF({DEC}="XF_CONT",IF({FULL}-{XV}<=0.000001,0,{CREM^}-{XV}),IF(OR({DEC}="XF_STOP",{DEC}="XF_CD"),{CREM^}-MIN({CREM^},0.5*{QE}*${pv('RDN')}),{CREM^}))))`, 9, '#,##0.0');
  col('CXF', 'Volume tertransfer', `IF(OR({DEC}="DSP_GO",{DEC}="LE_SITE"),0,IF({DEC}="AF_GO",{CXF^}+MIN({CREM^},0.5*{QE}*${pv('RUP')}),IF({DEC}="XF_CONT",IF({FULL}-{XV}<=0.000001,{CXF^}+{CREM^},{CXF^}+{XV}),IF(OR({DEC}="XF_STOP",{DEC}="XF_CD"),{CXF^}+MIN({CREM^},0.5*{QE}*${pv('RDN')}),{CXF^}))))`, 9, '#,##0.0');
  col('TDEL', 'Waktu serah inventori', 'IF({DEC}="CE_U",MIN(p_H,MAX({CARR^},{T1}-2)),0)', 8, '0.00');
  const pk = '{P^}';
  col('INVAT', 'Inventori saat serah', `IF({DEC}="CE_U",MAX(MIN(INDEX(p_HEEL,1,${pk}+1),CHOOSE(MAX(1,${pk}),{IV1^},{IV2^},{IV3^})),CHOOSE(MAX(1,${pk}),{IV1^},{IV2^},{IV3^})-INDEX(p_DH,1,${pk}+1)*({TDEL}-CHOOSE(MAX(1,${pk}),{IT1^},{IT2^},{IT3^}))),0)`, 9, '#,##0.0');
  col('GOT', 'Diterima tangki', `IF({DEC}="CE_U",MIN(MAX(0,INDEX(p_MAXM3,1,${pk}+1)-{INVAT}),{CXF^}),0)`, 9, '#,##0.0');
  col('CARGO', 'Kargo di kapal', 'IF({DEC}="CE_L",p_LOADM3,IF({DEC}="CE_U",{CARGO^}-{GOT},IF(LEFT({DEC},3)="LE_",{CBOG},{CARGO^})))', 9, '#,##0.0');
  col('TRIP', 'Trip', 'IF({DEC}="CE_L",{TRIP^}+1,{TRIP^})', 5);
  col('MDONE', 'Perawatan selesai', 'IF({DEC}="MAINT",1,{MDONE^})', 5);
  col('DW', 'Tunggu dispatch (j)', 'IF({DEC}="DSP_WAIT",{DW^}+6,IF(OR({DEC}="DSP_GO",{DEC}="LE_TERM"),0,{DW^}))', 6);
  col('CID', 'Call #', 'IF(OR({DEC}="DSP_GO",{DEC}="LE_SITE"),{CID^}+1,{CID^})', 5);
  col('CK', 'Jenis (0 muat/1 bongkar)', 'IF({DEC}="DSP_GO",0,IF({DEC}="LE_SITE",1,{CK^}))', 5);
  col('CARR', 'Tiba (j)', 'IF({DEC}="DSP_GO",{T0},IF({DEC}="LE_SITE",{T1},{CARR^}))', 9, '0.00');
  col('CCON', 'Pernah connect', 'IF(OR({DEC}="DSP_GO",{DEC}="LE_SITE"),0,IF({DEC}="AF_GO",1,{CCON^}))', 5);
  col('CAB', 'Aborted', 'IF(OR({DEC}="DSP_GO",{DEC}="LE_SITE"),0,IF(OR({DEC}="CA_ABORT",{DEC}="ABORT"),1,{CAB^}))', 5);
  col('CALG', 'Alongside sejak', 'IF({DEC}="CA_GO",{T1},{CALG^})', 9, '0.00');
  col('CSS', 'Stop sejak', `IF(OR({DEC}="XF_STOP",{DEC}="XF_CD"),{T0}+${pv('RDN')},{CSS^})`, 9, '0.00');
  col('CSB', 'Stabil sejak (akhir)', 'IF(OR({DEC}="XF_STOP",{DEC}="XF_CD"),-1,{SB})', 8, '0.00');
  col('CDS', 'Mulai tunggu berangkat', 'IF(OR({DEC}="SD",{DEC}="ABORT"),{T1},{CDS^})', 9, '0.00');
  col('LID', 'Leg #', 'IF(AND(LEFT({DEC},3)="CE_",{T1}<p_H),{LID^}+1,{LID^})', 5);
  col('LFROM', 'Dari', 'IF(LEFT({DEC},3)="CE_",{P^},{LFROM^})', 5);
  col('LTO', 'Ke', 'IF(LEFT({DEC},3)="CE_",IF({P^}<p_K,{P^}+1,0),{LTO^})', 5);
  col('LRR', 'Rute terlindung', 'IF(LEFT({DEC},3)="CE_",0,IF(OR({DEC}="VD_RR",{RRNOW}=1),1,{LRR^}))', 5);
  col('LDLY', 'Tunda berangkat (j)', 'IF(LEFT({DEC},3)="CE_",0,IF({DEC}="VD_WAIT",{LDLY^}+3,{LDLY^}))', 6);
  col('LSTART', 'Mulai leg (j)', 'IF(LEFT({DEC},3)="CE_",{T1},{LSTART^})', 9, '0.00');
  col('LHELD', 'Lama shelter (j)', 'IF({DEC}="VS_SH",p_SHTR,IF({DEC}="VW_WAIT",{LHELD^}+0.5,IF({DEC}="VW_EXIT",{LHELD^}+p_SHTR,{LHELD^})))', 6);
  col('LSTAB', 'Tenang beruntun (j)', 'IF({DEC}="VS_SH",0,IF({DEC}="VW_WAIT",IF(AND({HSE}<p_HSW,{WSR}<p_WW),{LSTAB^}+0.5,0),{LSTAB^}))', 6);
  for (const k of [1, 2, 3]) {
    const hit = `AND({DEC}="CE_U",{P^}=${k})`;
    col(`IV${k}`, `Inventori L${k} (titik)`, `IF(${hit},{INVAT}+{GOT},{IV${k}^})`, 9, '#,##0');
    col(`IT${k}`, `Waktu titik L${k}`, `IF(${hit},{TDEL},{IT${k}^})`, 8, '0.00');
    col(`ISO${k}`, `Tidak terlayani L${k} kumulatif (j)`, `IF(${hit},{ISO${k}^}+IF(INDEX(p_DH,1,${k + 1})>0,MAX(0,({TDEL}-{IT${k}^})-MAX(0,{IV${k}^}-INDEX(p_HEEL,1,${k + 1}))/INDEX(p_DH,1,${k + 1})),0),{ISO${k}^})`, 8, '0.00');
    col(`IDL${k}`, `Diterima L${k} kumulatif`, `IF(${hit},{IDL${k}^}+{GOT},{IDL${k}^})`, 9, '#,##0');
  }
  col('DT', 'Durasi baris (j)', '{T1}-{T0}', 8, '0.000');
  const CAT = { MAINT: 'Perawatan', DSP_WAIT: 'Idle dispatch', CA_WAIT: 'Tunggu sandar', CA_GO: 'Approach+mooring', AF_WAIT: 'Tunggu connect', AF_CONT: 'Tunggu connect',
    AF_GO: 'Connect+cooldown+ramp', SD: 'Shutdown', ABORT: 'Disconnect abort', XF_CONT: 'Transfer', XF_STOP: 'Stop cargo', XF_CD: 'Stop cargo', CS_WAIT: 'Cargo berhenti',
    CS_RESTART: 'Restart', CS_DISC: 'Disconnect cuaca', DW_WAIT: 'Tunggu berangkat', DW_GO: 'Unmooring', VD_WAIT: 'Tunda berangkat', VS: 'Berlayar', VS_RR: 'Berlayar', VR: 'Berlayar',
    VS_SH: 'Shelter', VW_WAIT: 'Shelter', VW_EXIT: 'Shelter' };
  col('CAT', 'Kategori waktu', CH(DECS.map((d) => `"${CAT[d] || ''}"`)), 14);
  col('RC', 'Call baris', 'IF(OR({ST}="CA",{ST}="AF",{ST}="XF",{ST}="CS",{ST}="DW",{ST}="CE"),{CID^},"")', 5);
  col('RL', 'Leg baris', 'IF(OR({ST}="VD",{ST}="VS",{ST}="VW",{ST}="VR",{ST}="LE"),{LID^},"")', 5);
  col('HSM', 'Hs dicatat (maks)', 'IF({ST}="VS",IF({LRR^}=1,{HSR}*p_DHF,{HSR}),"")', 7, '0.00');
  col('WDM', 'Angin dicatat (maks)', 'IF({ST}="VS",{WSR},"")', 7, '0.0');

  const SI = {}; S.forEach((x, i) => { SI[x.k] = i + 1; });
  const render = (f, rw) => f.replace(/\{([A-Z0-9]+)(\^?)\}/g, (m, k, up) => { if (!SI[k]) throw new Error(`kolom Sim tidak dikenal: ${k}`); return `${CL(SI[k])}${up ? rw - 1 : rw}`; });
  const HR = 3, first = HR + 1, lastS = first + NSIM - 1;
  wsim.set(1, 1, 'TRACE SIMULASI LAYER 2 — satu baris = satu iterasi loop engine (langkah 0,5 j atau lompatan durasi tetap). Jangan diubah; bila status belum SELESAI salin baris terakhir ke bawah.', ST.B);
  S.forEach((x) => hdr(wsim, HR, SI[x.k], x.h, x.w));
  wsim.height(HR, 48);
  const init = { ST: 'INIT', T0: 0, DEC: 'INIT', T1: 0, NX: 'DSP', P: 0, CARGO: 0, TRIP: 0, MDONE: { f: 'IF(p_MAINTH<=0,1,0)' }, DW: 0, CID: 0, CK: 0, CARR: 0, CPLAN: 0, CREM: 0, CXF: 0,
    CCON: 0, CAB: 0, CALG: 0, CSS: 0, CSB: -1, CDS: 0, LID: 0, LFROM: 0, LTO: 0, LDIST: 0, LS: 0, LRR: 0, LDLY: 0, LSTART: 0, LHELD: 0, LSTAB: 0 };
  for (const k of [1, 2, 3]) { init[`IV${k}`] = { f: `INDEX(p_INV0,1,${k + 1})` }; init[`IT${k}`] = 0; init[`ISO${k}`] = 0; init[`IDL${k}`] = 0; }
  for (const [k, v] of Object.entries(init)) wsim.set(first, SI[k], v);
  wsim.block(first + 1, lastS, S.map((x) => ({ c: SI[x.k], f: (rw) => render(x.f, rw), style: x.fmt ? { fmt: x.fmt } : null })));
  for (const k of Object.keys(SI)) name(`s_${k}`, `Sim!$${CL(SI[k])}$${first}:$${CL(SI[k])}$${lastS}`);
  wsim.freeze(first, SI.SL);
  wsim.set(1, 6, null).set(2, 1, 'Status:', ST.B);
  wsim.set(2, 2, { f: `IF(INDEX(s_ST,${NSIM})="END","SELESAI — horizon tercapai di baris "&(MATCH("END",s_ST,0)+${first - 1}),"BARIS KURANG — salin baris terakhir ke bawah sampai status SELESAI")` }, ST.RED);
  const STATUS_CELL = 'Sim!B2';

  // ════════════════ TOM_Kunjungan ════════════════
  const wt = wb.sheet('TOM_Kunjungan');
  wt.set(1, 1, 'TOM per kunjungan (port call) — dirangkum dari sheet Sim', ST.T);
  ['#', 'Lokasi', 'Peran', 'Tiba (j)', 'Berangkat (j)', 'Tiba UTC', 'Lama di lokasi (j)', 'Nominal (j)', 'Tunda cuaca (j)', 'Tunggu sandar (j)', 'Tunggu connect (j)', 'Cargo berhenti (j)', 'Tunggu berangkat (j)',
    'Volume rencana (m³)', 'Volume tertransfer (m³)', 'Diterima tangki (m³)', 'Stop', 'Restart', 'Aborted', 'Status'].forEach((h, k) => hdr(wt, 3, 1 + k, h, k ? 12 : 5));
  wt.width(2, 18);
  const tFmt = (k) => ([3, 4, 6, 7, 8, 9, 10, 11, 12].includes(k) ? '0.00' : k === 5 ? 'yyyy-mm-dd hh:mm' : [13, 14, 15].includes(k) ? '#,##0.0' : null);
  const tomCols = [
    () => 'ROW()-3',
    (rw) => `IF(COUNTIFS(s_RC,$A${rw},s_ST,"CE")>0,INDEX(p_LOCNAME,1,SUMIFS(s_P,s_RC,$A${rw},s_ST,"CE")+1),"")`,
    (rw) => `IF($B${rw}="","",IF(SUMIFS(s_CK,s_RC,$A${rw},s_ST,"CE")=0,"MUAT","BONGKAR"))`,
    (rw) => `IF($B${rw}="","",SUMIFS(s_CARR,s_RC,$A${rw},s_ST,"CE"))`,
    (rw) => `IF($B${rw}="","",SUMIFS(s_T1,s_RC,$A${rw},s_ST,"CE"))`,
    (rw) => `IF($B${rw}="","",p_START+D${rw}/24)`,
    (rw) => `IF($B${rw}="","",ROUND(E${rw}-D${rw},2))`,
    (rw) => `IF($B${rw}="","",ROUND(INDEX(p_NONC,1,SUMIFS(s_P,s_RC,$A${rw},s_ST,"CE")+1)+INDEX(p_RAMPOV,1,SUMIFS(s_P,s_RC,$A${rw},s_ST,"CE")+1)+N${rw}/INDEX(p_QEFF,1,SUMIFS(s_P,s_RC,$A${rw},s_ST,"CE")+1),2))`,
    (rw) => `IF($B${rw}="","",ROUND(MAX(0,G${rw}-H${rw}),2))`,
    (rw) => `IF($B${rw}="","",SUMIFS(s_DT,s_RC,$A${rw},s_CAT,"Tunggu sandar"))`,
    (rw) => `IF($B${rw}="","",SUMIFS(s_DT,s_RC,$A${rw},s_CAT,"Tunggu connect"))`,
    (rw) => `IF($B${rw}="","",SUMIFS(s_DT,s_RC,$A${rw},s_CAT,"Cargo berhenti"))`,
    (rw) => `IF($B${rw}="","",SUMIFS(s_DT,s_RC,$A${rw},s_CAT,"Tunggu berangkat"))`,
    (rw) => `IF($B${rw}="","",SUMIFS(s_CPLAN,s_RC,$A${rw},s_ST,"CE"))`,
    (rw) => `IF($B${rw}="","",ROUND(SUMIFS(s_CXF,s_RC,$A${rw},s_ST,"CE"),1))`,
    (rw) => `IF($B${rw}="","",SUMIFS(s_GOT,s_RC,$A${rw},s_ST,"CE"))`,
    (rw) => `IF($B${rw}="","",COUNTIFS(s_RC,$A${rw},s_DEC,"XF_STOP")+COUNTIFS(s_RC,$A${rw},s_DEC,"XF_CD"))`,
    (rw) => `IF($B${rw}="","",COUNTIFS(s_RC,$A${rw},s_DEC,"CS_RESTART"))`,
    (rw) => `IF($B${rw}="","",SUMIFS(s_CAB,s_RC,$A${rw},s_ST,"CE"))`,
    (rw) => `IF($B${rw}="","",IF(S${rw}=1,"GAGAL",IF(OR(I${rw}>0.5,Q${rw}>0),"TERTUNDA","BERHASIL")))`,
  ];
  wt.block(4, 3 + NCALL, tomCols.map((f, k) => ({ c: k + 1, f, style: tFmt(k) ? { fmt: tFmt(k) } : null })));
  wt.freeze(4, 3);

  // ════════════════ VWRM_Leg ════════════════
  const wl = wb.sheet('VWRM_Leg');
  wl.set(1, 1, 'VWRM per leg — dirangkum dari sheet Sim', ST.T);
  ['#', 'Dari', 'Ke', 'Mulai (j)', 'Tiba (j)', 'Mulai UTC', 'Durasi (j)', 'Nominal (j)', 'Tambahan (j)', 'Jarak dilayari (NM)', 'Reroute (NM)', 'Tunda berangkat (j)', 'Shelter (j)', 'Shelter (kali)',
    'Dibatasi Z2 (j)', 'Manuver (j)', 'Contingency (j)', 'Hs maks (m)', 'Angin maks (kn)', 'Status'].forEach((h, k) => hdr(wl, 3, 1 + k, h, k ? 12 : 5));
  wl.width(2, 18).width(3, 18);
  const lFmt = (k) => ([3, 4, 6, 7, 8, 11, 12, 14, 15, 16, 17].includes(k) ? '0.00' : [9, 10].includes(k) ? '#,##0.0' : k === 5 ? 'yyyy-mm-dd hh:mm' : k === 18 ? '0.0' : null);
  const FR = (rw) => `SUMIFS(s_LFROM,s_RL,$A${rw},s_ST,"LE")`;
  const legCols = [
    () => 'ROW()-3',
    (rw) => `IF(COUNTIFS(s_RL,$A${rw},s_ST,"LE")>0,INDEX(p_LOCNAME,1,${FR(rw)}+1),"")`,
    (rw) => `IF($B${rw}="","",INDEX(p_LOCNAME,1,SUMIFS(s_LTO,s_RL,$A${rw},s_ST,"LE")+1))`,
    (rw) => `IF($B${rw}="","",SUMIFS(s_LSTART,s_RL,$A${rw},s_ST,"LE"))`,
    (rw) => `IF($B${rw}="","",SUMIFS(s_T1,s_RL,$A${rw},s_ST,"LE"))`,
    (rw) => `IF($B${rw}="","",p_START+D${rw}/24)`,
    (rw) => `IF($B${rw}="","",ROUND(E${rw}-D${rw},2))`,
    (rw) => `IF($B${rw}="","",ROUND(INDEX(p_LEGNM,1,${FR(rw)}+1)/p_V0,2))`,
    (rw) => `IF($B${rw}="","",ROUND(MAX(0,E${rw}-D${rw}-INDEX(p_LEGNM,1,${FR(rw)}+1)/p_V0),2))`,
    (rw) => `IF($B${rw}="","",SUMIFS(s_LDIST,s_RL,$A${rw},s_ST,"LE"))`,
    (rw) => `IF($B${rw}="","",J${rw}-INDEX(p_LEGNM,1,${FR(rw)}+1))`,
    (rw) => `IF($B${rw}="","",SUMIFS(s_DT,s_RL,$A${rw},s_CAT,"Tunda berangkat"))`,
    (rw) => `IF($B${rw}="","",SUMIFS(s_DT,s_RL,$A${rw},s_CAT,"Shelter"))`,
    (rw) => `IF($B${rw}="","",COUNTIFS(s_RL,$A${rw},s_DEC,"VS_SH"))`,
    (rw) => `IF($B${rw}="","",SUMIFS(s_DT,s_RL,$A${rw},s_CAT,"Berlayar",s_ZN,2))`,
    (rw) => `IF($B${rw}="","",SUMIFS(s_DT,s_RL,$A${rw},s_CAT,"Berlayar",s_ZN,5))`,
    (rw) => `IF($B${rw}="","",SUMIFS(s_DT,s_RL,$A${rw},s_CAT,"Berlayar",s_ZN,4))`,
    (rw) => `IF($B${rw}="","",_xlfn.MAXIFS(s_HSM,s_RL,$A${rw}))`,
    (rw) => `IF($B${rw}="","",_xlfn.MAXIFS(s_WDM,s_RL,$A${rw}))`,
    (rw) => `IF($B${rw}="","",IF(ROUND(Q${rw},2)>0,"DISRUPSI",IF(OR(N${rw}>0,K${rw}>0.001,L${rw}>0,COUNTIFS(s_RL,$A${rw},s_ZN,5)>0),"RESPON CUACA",IF(ROUND(O${rw},2)>0,"DIBATASI","NORMAL"))))`,
  ];
  wl.block(4, 3 + NCALL, legCols.map((f, k) => ({ c: k + 1, f, style: lFmt(k) ? { fmt: lFmt(k) } : null })));
  wl.freeze(4, 4);

  // ════════════════ KPI ════════════════
  const wk = wb.sheet('KPI');
  wk.set(1, 1, 'HASIL LAYER 2 (Excel) — dihitung ulang otomatis dari Input & Cuaca', ST.T);
  wk.width(1, 26).width(2, 44).width(3, 16).width(4, 70).width(7, 24).width(8, 12);
  ['Kunci', 'Indikator', 'Nilai', 'Rumus'].forEach((h, k) => hdr(wk, 3, 1 + k, h));
  const KROWS = []; let kr = 4;
  const lastv = (k) => `INDEX(s_${k},${NSIM})`;
  // Nilai cache sel KPI = keluaran engine kode (Hasil_Kode, input & cuaca sama). File unduhan dibuka Excel dalam Protected View
  // yang TIDAK menghitung rumus: tanpa cache semua sel rumus tampil kosong. Setelah Enable Editing, Excel menimpanya dengan hasil rumus.
  const codeKpi = new Map((codeRows || []).slice(1).filter((row) => row[0] !== '' && row[0] != null).map((row) => [String(row[0]), typeof row[1] === 'number' ? row[1] : Number.isFinite(Number(row[1])) && row[1] !== '' ? Number(row[1]) : row[1]]));
  wk.set(2, 1, 'Sebelum "Enable Editing": angka kolom Nilai = hasil engine kode (cache). Setelah Enable Editing, Excel menghitung ulang semuanya dengan rumus.', { ...ST.S, color: 'C00000' });
  const K = (key, label, f, note = '', fmt = null) => { wk.set(kr, 1, key, ST.KEY).set(kr, 2, label).set(kr, 3, { f, v: codeKpi.get(key) }, sty({ b: true, border: true }, fmt)).set(kr, 4, note, ST.S); name(`o_${key}`, `KPI!$C$${kr}`); KROWS.push([key, label]); kr += 1; };
  const Ksec = (t) => { wk.set(kr, 1, t, ST.SEC); for (let k = 2; k <= 4; k++) wk.set(kr, k, null, ST.SEC); kr += 1; };
  for (const k of [1, 2, 3]) {
    const tail = `IF(INDEX(p_DH,1,${k + 1})>0,MAX(0,(p_H-${lastv(`IT${k}`)})-MAX(0,${lastv(`IV${k}`)}-INDEX(p_HEEL,1,${k + 1}))/INDEX(p_DH,1,${k + 1})),0)`;
    wk.set(3 + k, 7, `Tidak terlayani L${k} (j)`, ST.S).set(3 + k, 8, { f: `${lastv(`ISO${k}`)}+${tail}` }, { fmt: '0.00' });
    name(`x_SO${k}`, `KPI!$H$${3 + k}`);
  }
  Ksec('Ringkasan');
  K('service_level', 'Service level (lokasi terendah)', `MIN(${[1, 2, 3].map((k) => `IF(${k}<=p_K,1-x_SO${k}/p_H,1)`).join(',')})`, 'energi terlayani ÷ demand per lokasi = 1 − jam tidak terlayani / jam horizon, termasuk masa sebelum kargo pertama', '0.00%');
  K('pass', 'Lolos Layer 2?', 'IF(AND(o_service_level>=i_sl_target,o_tom_aborted=0,COUNTIFS(s_DEC,"LE_*",s_CBOG,"<=0")=0),"LOLOS","GAGAL")', 'service level setiap lokasi ≥ target, tidak ada port call batal, dan tangki kapal tidak habis menguap');
  K('fill_rate', 'Fill rate', '1-(INDEX(p_DH,1,2)*x_SO1+IF(p_K>=2,INDEX(p_DH,1,3)*x_SO2,0)+IF(p_K>=3,INDEX(p_DH,1,4)*x_SO3,0))/(p_H*SUM(p_DH))', 'konsumsi / demand', '0.00%');
  K('vessel_availability', 'Availability kapal', '1-(o_budget_tomwait_h+o_budget_vwrmstop_h+o_budget_maint_h)/p_H', '1 − (tunggu/stop TOM + shelter/tunda VWRM + perawatan) / jam horizon', '0.00%');
  K('trips', 'Trip (muat)', 'COUNTIFS(s_DEC,"CE_L")');
  K('nominal_cycle_h', 'Siklus nominal (j)', 'ROUND(p_NOMCYC,1)');
  Ksec('Anggaran waktu kapal (jam)');
  K('budget_sailing_h', 'Berlayar (termasuk speed loss, Z2, reroute)', 'SUMIFS(s_DT,s_CAT,"Berlayar")', '', '0.00');
  K('budget_port_h', 'Di pelabuhan', 'SUMIFS(s_DT,s_RC,">0")', 'semua baris port call', '0.00');
  K('budget_tomwait_h', 'Tunggu/stop TOM', 'SUMIFS(s_DT,s_CAT,"Tunggu sandar")+SUMIFS(s_DT,s_CAT,"Tunggu connect")+SUMIFS(s_DT,s_CAT,"Cargo berhenti")+SUMIFS(s_DT,s_CAT,"Tunggu berangkat")', '', '0.00');
  K('budget_vwrmstop_h', 'Shelter + tunda berangkat VWRM', 'SUMIFS(s_DT,s_CAT,"Shelter")+SUMIFS(s_DT,s_CAT,"Tunda berangkat")', '', '0.00');
  K('budget_maint_h', 'Perawatan', 'SUMIFS(s_DT,s_CAT,"Perawatan")', '', '0.00');
  K('budget_idle_h', 'Idle dispatch (tunggu ruang tangki)', 'SUMIFS(s_DT,s_CAT,"Idle dispatch")', '', '0.00');
  K('weather_downtime_h', 'Downtime cuaca', 'o_budget_tomwait_h+o_budget_vwrmstop_h', '', '0.0');
  K('weather_slow_h', 'Tambahan waktu layar (bukan downtime)', `SUM(VWRM_Leg!$I$4:$I$${3 + NCALL})-o_budget_vwrmstop_h`, 'Σ tambahan leg − shelter − tunda', '0.0');
  Ksec('VWRM');
  K('vwrm_legs', 'Jumlah leg', 'COUNTIFS(s_ST,"LE")');
  K('vwrm_shelters', 'Shelter (kali)', 'COUNTIFS(s_DEC,"VS_SH")');
  K('vwrm_shelter_h', 'Shelter (j)', 'SUMIFS(s_DT,s_CAT,"Shelter")', '', '0.00');
  K('vwrm_reroutes', 'Reroute (kali)', 'COUNTIFS(s_DEC,"VD_RR")+SUM(s_RRNOW)');
  K('vwrm_reroute_nm', 'Tambahan jarak reroute (NM)', `SUM(VWRM_Leg!$K$4:$K$${3 + NCALL})`, '', '0.00');
  K('vwrm_delaydep_h', 'Tunda berangkat (j)', 'SUMIFS(s_DT,s_CAT,"Tunda berangkat")', '', '0.00');
  K('vwrm_restricted_h', 'Dibatasi Z2 (j)', 'SUMIFS(s_DT,s_CAT,"Berlayar",s_ZN,2)', '', '0.00');
  K('vwrm_maneuver_h', 'Manuver (j)', 'SUMIFS(s_DT,s_CAT,"Berlayar",s_ZN,5)', '', '0.00');
  K('vwrm_contingency_h', 'Contingency Z4 (j)', 'SUMIFS(s_DT,s_CAT,"Berlayar",s_ZN,4)', '', '0.00');
  K('vwrm_max_hs', 'Hs maks dilalui (m)', '_xlfn.MAXIFS(s_HSM,s_ST,"VS")', '', '0.00');
  K('vwrm_hs_warn', 'Batas Hs waspada', 'p_HSW', '', '0.00'); K('vwrm_hs_avoid', 'Batas Hs hindari', 'p_HSA', '', '0.00');
  K('vwrm_wind_warn', 'Batas angin waspada (kn)', 'p_WW', '', '0.0'); K('vwrm_wind_avoid', 'Batas angin hindari (kn)', 'IF(p_WA>=k_BIG,"",p_WA)', '', '0.0');
  Ksec('TOM');
  K('tom_calls', 'Port call', 'COUNTIFS(s_ST,"CE")');
  K('tom_waitberth_h', 'Tunggu sandar (j)', 'SUMIFS(s_DT,s_CAT,"Tunggu sandar")', '', '0.00');
  K('tom_waitconnect_h', 'Tunggu connect (j)', 'SUMIFS(s_DT,s_CAT,"Tunggu connect")', '', '0.00');
  K('tom_stops', 'Stop cargo (kali)', 'COUNTIFS(s_DEC,"XF_STOP")+COUNTIFS(s_DEC,"XF_CD")');
  K('tom_stopped_h', 'Cargo berhenti (j)', 'SUMIFS(s_DT,s_CAT,"Cargo berhenti")', '', '0.00');
  K('tom_restarts', 'Restart', 'COUNTIFS(s_DEC,"CS_RESTART")');
  K('tom_depwait_h', 'Tunggu berangkat (j)', 'SUMIFS(s_DT,s_CAT,"Tunggu berangkat")', '', '0.00');
  K('tom_aborted', 'Call aborted', 'COUNTIFS(s_DEC,"CA_ABORT")+COUNTIFS(s_DEC,"ABORT")');
  Ksec('Per lokasi penerima');
  for (const k of [1, 2, 3]) {
    K(`site${k}_service_level`, `Service level L${k}`, `IF(${k}<=p_K,ROUND(1-x_SO${k}/p_H,4),"")`, '', '0.00%');
    K(`site${k}_unserved_h`, `Tidak terlayani L${k} (j)`, `IF(${k}<=p_K,x_SO${k},"")`, '', '0.00');
    K(`site${k}_delivered_m3`, `Diterima L${k} (m³)`, `IF(${k}<=p_K,${lastv(`IDL${k}`)},"")`, '', '#,##0');
    K(`site${k}_calls`, `Bongkar L${k} (kali)`, `IF(${k}<=p_K,COUNTIFS(s_DEC,"CE_U",s_P,${k}),"")`);
  }
  // ── Hasil engine P0-P1 (ikut topologi asli; nilai dari Hasil_Kode, belum ada rumus tandingan non-milk-run) ──
  // KE = baris nilai engine murni (dari Hasil_Kode). TIDAK masuk KROWS: belum ada rumus tandingan di Sim,
  // jadi tidak diikutkan pada parity Pembanding (menghindari #NAME? pada named range o_<key> yang tak dibuat).
  const KE = (key, label, note = '', fmt = null) => {
    const v = codeKpi.get(key);
    if (v === undefined || v === '' || v == null) return;
    wk.set(kr, 1, key, ST.KEY).set(kr, 2, label)
      .set(kr, 3, { f: `IFERROR(INDEX(h_KPIV,MATCH("${key}",h_KPIK,0)),"")`, v }, sty({ b: true, border: true }, fmt))
      .set(kr, 4, note, ST.S);
    kr += 1;
  };
  Ksec('Hasil engine P0-P1 (ikut topologi; nilai = Hasil_Kode)');
  KE('topology', 'Topologi dijalankan', 'milk-run / point-to-point / hub-spoke');
  KE('hub_spoke_modeled', 'Hub-spoke dimodelkan fisik', 'YA = mother→hub→feeder');
  KE('pass_reasons', 'Alasan tidak lolos', 'kosong = lolos');
  KE('energy_service_level', 'Energy service level (eq.4)', 'energi tersalur / permintaan', '0.00%');
  KE('supply_availability', 'Supply availability Aᵢ (eq.ketersediaan)', '', '0.00%');
  KE('trip_reliability', 'Trip reliability (eq.5)', 'trip berhasil / trip direncanakan', '0.00%');
  KE('planned_trips', 'Trip direncanakan'); KE('disrupted_trips', 'Trip terganggu');
  KE('max_stockout_h', 'Stockout maksimum (j)', '', '0.0'); KE('recovery_h', 'Durasi pemulihan (j)', '', '0.0');
  Ksec('Neraca energi (m³) — konservasi massa');
  KE('eb_loaded_m3', 'Dimuat', '', '#,##0'); KE('eb_delivered_m3', 'Tersalur ke tangki', '', '#,##0');
  KE('eb_consumed_m3', 'Dikonsumsi lokasi', '', '#,##0'); KE('eb_bor_storage_m3', 'BOR tangki storage', '', '#,##0');
  KE('eb_bog_vessel_m3', 'BOG kapal', '', '#,##0'); KE('eb_init_inv_m3', 'Inventori awal', '', '#,##0');
  KE('eb_end_inv_m3', 'Inventori akhir', '', '#,##0'); KE('eb_cargo_onboard_end_m3', 'Kargo di kapal akhir', '', '#,##0');
  KE('eb_site_residual_m3', 'Residual neraca lokasi', '≈ 0 bila konservatif', '#,##0.0'); KE('eb_vessel_residual_m3', 'Residual neraca kapal', '≈ 0 bila konservatif', '#,##0.0');
  KE('eb_system_residual_m3', 'Residual neraca sistem (hub-spoke)', '≈ 0 bila konservatif', '#,##0.0');
  KE('eb_hub_mother_in_m3', 'Hub: masuk dari mother', '', '#,##0'); KE('eb_hub_feeder_out_m3', 'Hub: keluar ke feeder', '', '#,##0');
  Ksec('Validasi VWRM');
  KE('vwrm_service_speed_kt', 'Kecepatan dinas (kn)', '', '0.00'); KE('vwrm_realized_speed_kt', 'Kecepatan realisasi (kn)', '', '0.00');
  KE('vwrm_speed_loss_pct', 'Speed loss (%)', '', '0.00'); KE('vwrm_sailed_nm', 'Jarak dilayari total (NM)', '', '#,##0');
  KE('vwrm_nominal_nm', 'Jarak nominal total (NM)', '', '#,##0'); KE('vwrm_detour_nm', 'Detour total (NM)', '', '#,##0');
  Ksec('Resilience (nominal vs stress)');
  KE('resilience_index', 'Indeks resilience', '', '0.000'); KE('resilience_loss', 'Kehilangan resilience', '', '0.000');
  KE('resilience_recovery_h', 'Pemulihan (j)', '', '0.0'); KE('resilience_delta_ens_m3', 'Δ energi tak terlayani (m³)', '', '#,##0');
  if (codeKpi.has('hub_name') || codeKpi.has('hub_storage_m3')) {
    Ksec('Hub (hanya topologi hub-spoke)');
    KE('hub_name', 'Lokasi hub'); KE('hub_storage_m3', 'Kapasitas storage hub (m³)', '', '#,##0');
    KE('hub_init_inv_m3', 'Inventori hub awal (m³)', '', '#,##0'); KE('hub_end_inv_m3', 'Inventori hub akhir (m³)', '', '#,##0');
    KE('hub_min_inv_m3', 'Inventori hub minimum (m³)', '', '#,##0'); KE('hub_stockout_h', 'Stockout hub (j)', '', '0.0');
    KE('hub_mother_in_m3', 'Masuk dari mother (m³)', '', '#,##0'); KE('hub_feeder_out_m3', 'Keluar ke feeder (m³)', '', '#,##0');
    KE('hub_local_consumed_m3', 'Konsumsi lokal hub (m³)', '', '#,##0');
    KE('hub_mother_count', 'Jumlah mother'); KE('hub_feeder_count', 'Jumlah feeder');
    KE('hub_feeder_vessel', 'Kapal feeder'); KE('hub_feeder_cap_m3', 'Kapasitas feeder (m³)', '', '#,##0');
  }
  wk.freeze(4, 1);

  // ════════════════ Hasil_Kode ════════════════
  const wh = wb.sheet('Hasil_Kode');
  (codeRows || []).forEach((row, i) => row.forEach((v, j) => {
    if (v === '' || v == null) return;
    const n = typeof v === 'number' ? v : (/^-?\d+(\.\d+)?(e-?\d+)?$/i.test(String(v)) ? Number(v) : v);
    wh.set(1 + i, 1 + j, n, i === 0 ? ST.B : null);
  }));
  name('h_KPIK', 'Hasil_Kode!$A$2:$A$200'); name('h_KPIV', 'Hasil_Kode!$B$2:$B$200');

  // ════════════════ Pembanding ════════════════
  const wv = wb.sheet('Pembanding');
  wv.set(1, 1, 'PEMBANDING EXCEL vs KODE ENGINE', ST.T);
  wv.set(2, 1, 'Hasil_Kode = keluaran engine kode (konfigurasi validasi) untuk input & cuaca yang sama saat file dibuat. Bila Input/Cuaca diubah, jalankan backend: node scripts/layer2ExcelValidate.js "<file>" lalu tempel <file>_hasil_kode.tsv ke Hasil_Kode!A1. Toleransi: waktu ±0,02 j, volume ±1 m³, fraksi ±0,0002.', { ...ST.S, wrap: true });
  wv.merge('A2:H2'); wv.height(2, 42);
  [26, 40, 15, 15, 13, 11, 12, 12, 12, 12, 10].forEach((w, k) => wv.width(k + 1, w));
  wv.set(4, 1, 'Ringkasan', ST.B);
  wv.set(5, 1, 'Butir dibandingkan').set(6, 1, 'Butir SAMA').set(7, 1, 'Butir BEDA').set(8, 1, 'Kesimpulan');
  ['Kunci', 'Indikator', 'Excel', 'Kode', 'Selisih', 'Toleransi', 'Status'].forEach((h, k) => hdr(wv, 10, 1 + k, h));
  let vr = 11;
  const tol = (key) => (key.endsWith('service_level') || key === 'fill_rate' || key.includes('availability') ? 0.0002 : key.endsWith('m3') || key.endsWith('_nm') ? 1
    : ['vwrm_hs_warn', 'vwrm_hs_avoid', 'vwrm_wind_warn', 'vwrm_wind_avoid', 'vwrm_max_hs', 'nominal_cycle_h'].includes(key) ? 0.01
      : ['trips', 'vwrm_legs', 'vwrm_shelters', 'vwrm_reroutes', 'tom_calls', 'tom_stops', 'tom_restarts', 'tom_aborted'].includes(key) || key.endsWith('_calls') ? 0 : 0.1);
  for (const [key, label] of KROWS) {
    if (key === 'pass') continue;
    wv.set(vr, 1, key, ST.KEY).set(vr, 2, label).set(vr, 3, { f: `o_${key}` }, { color: '008000', fmt: '0.0000' })
      .set(vr, 4, { f: `IFERROR(INDEX(h_KPIV,MATCH(A${vr},h_KPIK,0)),"")` }, { color: '008000', fmt: '0.0000' })
      .set(vr, 5, { f: `IF(AND(ISNUMBER(C${vr}),ISNUMBER(D${vr})),C${vr}-D${vr},"")` }, { fmt: '0.0000' }).set(vr, 6, key === 'budget_port_h' ? { f: 'MAX(0.1,0.005*o_tom_calls)' } : tol(key), { color: '0000FF' }) // kode menjumlahkan durasi call yang dibulatkan 0,01 j
      .set(vr, 7, { f: `IF(AND(C${vr}="",D${vr}=""),"—",IF(D${vr}="","(kode kosong)",IF(ISNUMBER(E${vr}),IF(ABS(E${vr})<=F${vr}+1E-9,"SAMA","BEDA"),IF(C${vr}=D${vr},"SAMA","BEDA"))))` }, ST.B);
    vr += 1;
  }
  const kpiEnd = vr - 1;
  vr += 1; wv.set(vr, 1, 'Per port call (TOM)', ST.B); vr += 1;
  ['#', 'Lokasi Excel', 'Tiba Excel', 'Tiba kode', 'Berangkat Excel', 'Berangkat kode', 'Volume Excel', 'Volume kode', 'Status Excel', 'Status kode', 'Hasil'].forEach((h, k) => hdr(wv, vr, 1 + k, h));
  vr += 1; const callTop = vr, callBot = vr + NCALL - 1;
  const hk = (rw, off) => rw - off; // baris Hasil_Kode = n + 1
  wv.block(callTop, callBot, [
    { c: 1, f: () => `ROW()-${callTop - 1}` },
    { c: 2, f: (rw) => `TOM_Kunjungan!B${rw - callTop + 4}`, style: { color: '008000' } },
    { c: 3, f: (rw) => `TOM_Kunjungan!D${rw - callTop + 4}`, style: { color: '008000', fmt: '0.00' } },
    { c: 4, f: (rw) => `IF(Hasil_Kode!G${hk(rw, callTop - 2)}="","",Hasil_Kode!G${hk(rw, callTop - 2)})`, style: { color: '008000', fmt: '0.00' } },
    { c: 5, f: (rw) => `TOM_Kunjungan!E${rw - callTop + 4}`, style: { color: '008000', fmt: '0.00' } },
    { c: 6, f: (rw) => `IF(Hasil_Kode!H${hk(rw, callTop - 2)}="","",Hasil_Kode!H${hk(rw, callTop - 2)})`, style: { color: '008000', fmt: '0.00' } },
    { c: 7, f: (rw) => `IF(TOM_Kunjungan!O${rw - callTop + 4}="","",ROUND(TOM_Kunjungan!O${rw - callTop + 4},0))`, style: { color: '008000' } },
    { c: 8, f: (rw) => `IF(Hasil_Kode!L${hk(rw, callTop - 2)}="","",Hasil_Kode!L${hk(rw, callTop - 2)})`, style: { color: '008000' } },
    { c: 9, f: (rw) => `TOM_Kunjungan!T${rw - callTop + 4}`, style: { color: '008000' } },
    { c: 10, f: (rw) => `IF(Hasil_Kode!P${hk(rw, callTop - 2)}="","",Hasil_Kode!P${hk(rw, callTop - 2)})`, style: { color: '008000' } },
    { c: 11, f: (rw) => `IF(AND(C${rw}="",D${rw}=""),"",IF(OR(C${rw}="",D${rw}=""),"BEDA",IF(AND(ABS(C${rw}-D${rw})<=0.02,ABS(E${rw}-F${rw})<=0.02,ABS(G${rw}-H${rw})<=1,I${rw}=J${rw}),"SAMA","BEDA")))` },
  ]);
  vr = callBot + 2; wv.set(vr, 1, 'Per leg (VWRM)', ST.B); vr += 1;
  ['#', 'Dari Excel', 'Mulai Excel', 'Mulai kode', 'Tiba Excel', 'Tiba kode', 'Dibatasi Excel', 'Dibatasi kode', 'Status Excel', 'Status kode', 'Hasil'].forEach((h, k) => hdr(wv, vr, 1 + k, h));
  vr += 1; const legTop = vr, legBot = vr + NCALL - 1;
  wv.block(legTop, legBot, [
    { c: 1, f: () => `ROW()-${legTop - 1}` },
    { c: 2, f: (rw) => `VWRM_Leg!B${rw - legTop + 4}`, style: { color: '008000' } },
    { c: 3, f: (rw) => `VWRM_Leg!D${rw - legTop + 4}`, style: { color: '008000', fmt: '0.00' } },
    { c: 4, f: (rw) => `IF(Hasil_Kode!U${hk(rw, legTop - 2)}="","",Hasil_Kode!U${hk(rw, legTop - 2)})`, style: { color: '008000', fmt: '0.00' } },
    { c: 5, f: (rw) => `VWRM_Leg!E${rw - legTop + 4}`, style: { color: '008000', fmt: '0.00' } },
    { c: 6, f: (rw) => `IF(Hasil_Kode!V${hk(rw, legTop - 2)}="","",Hasil_Kode!V${hk(rw, legTop - 2)})`, style: { color: '008000', fmt: '0.00' } },
    { c: 7, f: (rw) => `VWRM_Leg!O${rw - legTop + 4}`, style: { color: '008000', fmt: '0.00' } },
    { c: 8, f: (rw) => `IF(Hasil_Kode!AD${hk(rw, legTop - 2)}="","",Hasil_Kode!AD${hk(rw, legTop - 2)})`, style: { color: '008000', fmt: '0.00' } },
    { c: 9, f: (rw) => `VWRM_Leg!T${rw - legTop + 4}`, style: { color: '008000' } },
    { c: 10, f: (rw) => `IF(Hasil_Kode!AF${hk(rw, legTop - 2)}="","",Hasil_Kode!AF${hk(rw, legTop - 2)})`, style: { color: '008000' } },
    { c: 11, f: (rw) => `IF(AND(C${rw}="",D${rw}=""),"",IF(OR(C${rw}="",D${rw}=""),"BEDA",IF(AND(ABS(C${rw}-D${rw})<=0.02,ABS(E${rw}-F${rw})<=0.02,ABS(G${rw}-H${rw})<=0.1,I${rw}=J${rw}),"SAMA","BEDA")))` },
  ]);
  const cnt = (rng, t) => `COUNTIF(${rng},"${t}")`;
  const R1 = `G11:G${kpiEnd}`, R2 = `K${callTop}:K${callBot}`, R3 = `K${legTop}:K${legBot}`;
  wv.set(5, 3, { f: [R1, R2, R3].map((x) => `${cnt(x, 'SAMA')}+${cnt(x, 'BEDA')}`).join('+') }, ST.B);
  wv.set(6, 3, { f: [R1, R2, R3].map((x) => cnt(x, 'SAMA')).join('+') }, ST.B);
  wv.set(7, 3, { f: 'C5-C6' }, ST.B);
  wv.set(8, 3, { f: 'IF(C5=0,"Hasil_Kode belum diisi",IF(C7=0,"VALID — Excel dan kode identik dalam toleransi","PERIKSA — ada butir berbeda (lihat kolom Status/Hasil)"))' }, ST.RED);
  const dOK = wb.styles.dxf('E2EFDA'), dBad = wb.styles.dxf('FCE4D6');
  for (const rg of [R1, R2, R3]) { wv.condEquals(rg, 'SAMA', dOK); wv.condEquals(rg, 'BEDA', dBad); }
  wv.freeze(11, 1);

  // ════════════════ Hasil_Aplikasi (run asli di aplikasi) ════════════════
  if (app) {
    const wa = wb.sheet('Hasil_Aplikasi');
    wa.set(1, 1, 'HASIL RUN DI APLIKASI (konfigurasi penuh) — referensi', ST.T);
    wa.set(2, 1, 'Run aplikasi memakai cuaca per sel grid sepanjang rute A*, TOM mode & OCIMF sesuai input, model speed loss weatherService dan armada N kapal. Workbook ini memvalidasi rumus inti dengan konfigurasi validasi (lihat Petunjuk), sehingga angka bisa sedikit berbeda dari tabel ini.', { ...ST.S, wrap: true });
    wa.merge('A2:D2'); wa.height(2, 54); wa.width(1, 34).width(2, 22).width(3, 60);
    ['Indikator', 'Nilai', 'Catatan'].forEach((h, k) => hdr(wa, 4, 1 + k, h));
    let ar = 5;
    for (const [k, v, note] of app) { wa.set(ar, 1, k).set(ar, 2, v ?? '', typeof v === 'number' && Math.abs(v) <= 1 && /level|rate|availability/i.test(k) ? { fmt: '0.00%' } : null).set(ar, 3, note || '', ST.S); ar += 1; }
  }

  // ════════════════ Hub_Inventori (hanya topologi hub-spoke) — inventori hub per hari dari engine ════════════════
  const topo = String(input.topology || '').toLowerCase();
  if (topo.includes('hub') && sim && sim.hub && Array.isArray(sim.hub.daily) && sim.hub.daily.length) {
    const hh = sim.hub;
    const whub = wb.sheet('Hub_Inventori');
    whub.set(1, 1, `INVENTORI HUB PER HARI — ${hh.name || 'Hub'} (engine hub-spoke fisik mother→hub→feeder)`, ST.T);
    whub.set(2, 1, `Storage ${Math.round(hh.storageM3 || 0).toLocaleString('id-ID')} m³ · heel ${Math.round(hh.heelM3Floor ?? hh.heelM3 ?? 0).toLocaleString('id-ID')} m³ · masuk dari mother ${Math.round(hh.motherDeliveredM3 || 0).toLocaleString('id-ID')} m³ · keluar ke feeder ${Math.round(hh.feederLoadedM3 || 0).toLocaleString('id-ID')} m³ · mother ${hh.motherCount}/feeder ${hh.feederCount} (${hh.feederVessel || '-'}).`, { ...ST.S, wrap: true });
    whub.set(3, 1, 'Nilai = keluaran engine (bukan rumus): inventori hub menyangga satelit saat pasokan mother terganggu. Rekonstruksi rumus hidup event-level feeder/hub + parity ada di sheet Feeder_Event.', { ...ST.S, color: 'C00000', wrap: true });
    whub.merge('A2:F2'); whub.merge('A3:F3'); whub.height(2, 30); whub.height(3, 28);
    ['Hari', 'Tanggal', 'Inventori akhir (m³)', 'Inventori minimum (m³)', 'Stockout (j)', 'Kapasitas (m³)'].forEach((h, k) => hdr(whub, 5, 1 + k, h, k === 1 ? 16 : 18));
    const cap = Math.round(hh.maxM3 || hh.storageM3 || 0);
    hh.daily.forEach((d, i) => {
      const rw = 6 + i;
      whub.set(rw, 1, d.day).set(rw, 2, { f: `p_START+${d.day}` }, { fmt: 'yyyy-mm-dd' })
        .set(rw, 3, Math.round(d.endM3), { color: '0000FF', fmt: '#,##0' })
        .set(rw, 4, Math.round(d.minM3), { fmt: '#,##0' })
        .set(rw, 5, +Number(d.stockoutH || 0).toFixed(2), { fmt: '0.00' })
        .set(rw, 6, cap, ST.S);
    });
    const lastRw = 5 + hh.daily.length;
    whub.set(lastRw + 2, 1, 'Inventori hub akhir (engine)', ST.B).set(lastRw + 2, 3, Math.round(hh.endInventoryM3 || 0), { ...ST.B, fmt: '#,##0' });
    whub.set(lastRw + 3, 1, 'Inventori hub minimum (engine)', ST.B).set(lastRw + 3, 3, Math.round(hh.minInventoryM3 || 0), { ...ST.B, fmt: '#,##0' });
    whub.freeze(6, 3);
  }

  // ════════════════ Hub_Spoke_Rumus (model rumus-hidup agregat, hanya hub-spoke) ════════════════
  if (topo.includes('hub') && sim && sim.hub) {
    const H = sim.hub;
    const days = Math.min(400, Math.max(1, Math.round(input.horizon_days || 30)));
    const K = Math.max(1, Math.min(3, Math.round(input.n_sites || 1)));
    const la = input.loc_lat || [], lo = input.loc_lon || [], nmName = input.loc_name || [];
    const nmBtw = (a, b) => 60 * Math.hypot((la[b] - la[a]) || 0, ((lo[b] - lo[a]) || 0) * Math.cos((la[a] || 0) * Math.PI / 180)) * 1.15;
    let hubIdx = nmName.findIndex((x, i) => i >= 1 && i <= K && x === H.name); if (hubIdx < 1) hubIdx = 1;
    const motherNm = Math.max(1, Math.round(nmBtw(0, hubIdx)));
    let feederNm = 0; for (let i = 1; i <= K; i++) if (i !== hubIdx) feederNm = Math.max(feederNm, nmBtw(hubIdx, i)); feederNm = Math.max(1, Math.round(feederNm) || motherNm);
    const demandDown = Math.round((sim.kpi?.demandEnergyM3 || 0) / days)
      || Math.max(1, Math.round((input.loc_demand_bbtud || []).slice(1, K + 1).reduce((a, b) => a + (+b || 0), 0) * M3_PER_BBTUD));
    const storage = Math.round(H.storageM3 || 0), heel = Math.round(H.heelM3Floor ?? storage * 0.05), init = Math.round(H.initialInventoryM3 ?? storage * 0.9);
    const pump = Math.round(input.v_rate || 1000), speed = +(input.v_speed || 14);
    const bor = +(input.storage_bor_pct_day ?? 0.04), fill = +(input.fill_pct || 0.98);

    const whr = wb.sheet('Hub_Spoke_Rumus');
    whr.set(1, 1, `MODEL RUMUS HUB-SPOKE (agregat harian) — ${H.name}`, ST.T);
    whr.set(2, 1, 'Model rumus-hidup: mother mengisi hub (Terminal⇄Hub), feeder mendistribusi hub⇄satelit, inventori hub sebagai buffer. Ubah sel kuning → seluruh tabel & hasil di bawah dihitung ulang otomatis.', { ...ST.S, wrap: true });
    whr.set(3, 1, 'Resolusi AGREGAT (laju harian), BUKAN event per 0,5 jam seperti sheet Sim. Downtime cuaca feeder belum per-event, sehingga service level di sini cenderung lebih optimis daripada engine. Hasil resmi tetap di sheet Hasil_Kode / Hub_Inventori.', { ...ST.S, color: 'C00000', wrap: true });
    whr.merge('A2:H2'); whr.merge('A3:H3'); whr.height(2, 30); whr.height(3, 30);
    whr.width(1, 22).width(2, 34).width(3, 16).width(4, 14);
    let r = 5;
    const sec = (t) => { whr.set(r, 1, t, ST.SEC); for (let k = 2; k <= 4; k++) whr.set(r, k, null, ST.SEC); r++; };
    const hIN = (nm, label, val, unit, fmt) => { whr.set(r, 1, nm, ST.KEY).set(r, 2, label).set(r, 3, val, sty(ST.IN, fmt)).set(r, 4, unit, ST.S); name(nm, `Hub_Spoke_Rumus!$C$${r}`); r++; };
    const hF = (nm, label, f, unit, fmt) => { whr.set(r, 1, nm, ST.KEY).set(r, 2, label).set(r, 3, { f }, sty(ST.BOX, fmt)).set(r, 4, unit, ST.S); name(nm, `Hub_Spoke_Rumus!$C$${r}`); r++; };
    sec('PARAMETER (ubah sel kuning)');
    hIN('hr_hub_storage', 'Kapasitas storage hub', storage, 'm³', '#,##0');
    hIN('hr_hub_heel', 'Heel hub (tak terpompa)', heel, 'm³', '#,##0');
    hIN('hr_hub_init', 'Inventori hub awal', init, 'm³', '#,##0');
    hIN('hr_demand_down', 'Demand hilir total (satelit+hub)', demandDown, 'm³/hari', '#,##0');
    hIN('hr_mother_cap', 'Muatan mother per trip', Math.round((input.v_cap || 0) * fill), 'm³', '#,##0');
    hIN('hr_mother_n', 'Jumlah mother', H.motherCount || 1, 'unit', '0');
    hIN('hr_mother_nm', 'Jarak Terminal→Hub', motherNm, 'NM', '#,##0');
    hIN('hr_mother_speed', 'Kecepatan mother', speed, 'kn', '0.0');
    hIN('hr_feeder_cap', 'Muatan feeder per trip', Math.round((H.feederCapacityM3 || 0) * fill), 'm³', '#,##0');
    hIN('hr_feeder_n', 'Jumlah feeder', H.feederCount || 1, 'unit', '0');
    hIN('hr_feeder_nm', 'Jarak Hub→Satelit (terjauh)', feederNm, 'NM', '#,##0');
    hIN('hr_feeder_speed', 'Kecepatan feeder', speed, 'kn', '0.0');
    hIN('hr_pump_rate', 'Laju transfer Q', pump, 'm³/jam', '#,##0');
    hIN('hr_port_allow_h', 'Alokasi waktu pelabuhan/siklus', 24, 'jam', '0');
    hIN('hr_bor_pct_day', 'BOR tangki hub', bor, '%/hari', '0.000');
    r++;
    sec('TURUNAN (otomatis)');
    hF('hr_mother_cycle_h', 'Siklus mother', 'hr_mother_nm*2/hr_mother_speed+hr_port_allow_h+hr_mother_cap/hr_pump_rate*2', 'jam', '0.0');
    hF('hr_feeder_cycle_h', 'Siklus feeder', 'hr_feeder_nm*2/hr_feeder_speed+hr_port_allow_h+hr_feeder_cap/hr_pump_rate*2', 'jam', '0.0');
    hF('hr_mother_rate', 'Kapasitas pasok mother', 'hr_mother_cap*hr_mother_n/(hr_mother_cycle_h/24)', 'm³/hari', '#,##0');
    hF('hr_feeder_rate', 'Kapasitas distribusi feeder', 'hr_feeder_cap*hr_feeder_n/(hr_feeder_cycle_h/24)', 'm³/hari', '#,##0');
    r++;
    sec('LEDGER INVENTORI HUB PER HARI (rumus)');
    ['Hari', 'Tanggal', 'Mother masuk (m³)', 'Feeder keluar (m³)', 'BOR (m³)', 'Inventori hub (m³)', 'Demand (m³)', 'Tak terlayani (m³)'].forEach((h, k) => hdr(whr, r, 1 + k, h, 15));
    r++;
    const first = r;
    for (let d = 0; d < days; d++) {
      const rw = first + d;
      const pv = rw === first ? 'hr_hub_init' : `F${rw - 1}`;
      whr.set(rw, 1, d + 1)
        .set(rw, 2, { f: `p_START+${d + 1}` }, { fmt: 'yyyy-mm-dd' })
        .set(rw, 3, { f: `MIN(hr_mother_rate,MAX(0,hr_hub_storage-${pv}))` }, { fmt: '#,##0' })
        .set(rw, 4, { f: `MIN(hr_demand_down,hr_feeder_rate,MAX(0,${pv}+C${rw}-hr_hub_heel))` }, { fmt: '#,##0' })
        .set(rw, 5, { f: `${pv}*hr_bor_pct_day/100` }, { fmt: '#,##0' })
        .set(rw, 6, { f: `MAX(MIN(hr_hub_heel,${pv}),${pv}+C${rw}-D${rw}-E${rw})` }, { fmt: '#,##0' })
        .set(rw, 7, { f: 'hr_demand_down' }, { fmt: '#,##0' })
        .set(rw, 8, { f: `MAX(0,G${rw}-D${rw})` }, { fmt: '#,##0' });
    }
    const ledBot = first + days - 1;
    r = ledBot + 2;
    sec('HASIL (rumus) vs ENGINE');
    const cmp = (label, f, engineVal, fmt, tol) => {
      whr.set(r, 1, label, ST.B).set(r, 2, 'rumus', ST.S).set(r, 3, { f }, sty({ b: true, border: true }, fmt))
        .set(r, 4, 'engine', ST.S).set(r, 5, engineVal, sty({ border: true }, fmt))
        .set(r, 6, { f: `IF(ABS(C${r}-E${r})<=${tol},"≈ COCOK","BEDA (agregat vs event)")` }, ST.B);
      r++;
    };
    cmp('Service level', `1-SUM(H${first}:H${ledBot})/SUM(G${first}:G${ledBot})`, +(sim.kpi?.energyServiceLevel ?? sim.serviceLevel ?? 0), '0.00%', 0.05);
    cmp('Inventori hub akhir', `F${ledBot}`, Math.round(H.endInventoryM3 || 0), '#,##0', Math.max(500, storage * 0.1));
    cmp('Inventori hub minimum', `MIN(F${first}:F${ledBot})`, Math.round(H.minInventoryM3 || 0), '#,##0', Math.max(500, storage * 0.1));
    whr.freeze(first, 3);
  }

  // ════════════════ Feeder_Event (hub-spoke) — ledger event-level per satelit & hub, rumus hidup + parity vs engine ════════════════
  if (topo.includes('hub') && sim && (Array.isArray(sim.sites) || sim.hub)) {
    const daysCap = Math.min(400, Math.max(1, Math.round(input.horizon_days || 30)));
    const Hh = (Number(input.horizon_days) || daysCap) * 24;
    // Node = satelit (feeder-in) lalu hub (mother-in + / feeder-out −). Masing-masing: param + ledger + parity.
    const spokes = (sim.sites || []).filter((s) => s.role === 'spoke' || (!s.role && s.name !== sim.hub?.name));
    const hubNode = sim.hub ? {
      name: `${sim.hub.name} (hub)`, init: sim.hub.initialInventoryM3, heel: sim.hub.heelM3Floor ?? sim.hub.heelM3, cap: sim.hub.maxM3,
      dem: sim.hub.demandM3h || 0, bor: sim.hub.borDayFrac || 0, events: sim.hub.events || [], daily: sim.hub.daily || [], isHub: true,
    } : null;
    const nodes = [
      ...spokes.map((s) => ({ name: s.name, init: s.initialInventoryM3, heel: s.heelM3, cap: s.maxM3, dem: s.demandM3h || 0, bor: s.borDayFrac || 0, events: s.events || [], daily: s.daily || [], avail: s.availability, isHub: false })),
      ...(hubNode ? [hubNode] : []),
    ].filter((nd) => Array.isArray(nd.events));
    if (nodes.length) {
      const wf = wb.sheet('Feeder_Event');
      wf.set(1, 1, 'LEDGER EVENT-LEVEL FEEDER/HUB (rumus hidup) + PARITY vs ENGINE', ST.T);
      wf.set(2, 1, 'Inventori tiap satelit & hub direkonstruksi dengan rumus dari event feeder engine (muat/bongkar pada waktu persisnya). Baris HARI d = checkpoint harian yang dibandingkan dengan engine (Hub_Inventori/Hasil_Kode). Ubah sel kuning → ledger & parity dihitung ulang.', { ...ST.S, wrap: true });
      wf.set(3, 1, 'Pendekatan: demand & BOR dirata-rata per selang antar-event (engine memakai sub-langkah ≤0,5 jam), jadi selisih kecil wajar → parity pakai toleransi. Hasil resmi tetap engine.', { ...ST.S, color: 'C00000', wrap: true });
      wf.merge('A2:L2'); wf.merge('A3:L3'); wf.height(2, 30); wf.height(3, 28);
      wf.width(1, 22).width(2, 9).width(3, 12);
      let r = 5; let gi = 0;
      for (const nd of nodes) {
        gi += 1; const P = `fev${gi}`;
        const heel = Math.round(nd.heel || 0), cap = Math.round(nd.cap || 0), init = Math.round(Math.min(nd.init ?? cap, cap));
        const dem = +(nd.dem || 0).toFixed(3), borPct = +((nd.bor || 0) * 100).toFixed(4);
        const tol = Math.max(500, Math.round(cap * 0.05), Math.round(dem * 24));
        wf.set(r, 1, `── ${nd.name}${nd.isHub ? '' : ' (satelit)'} ──`, ST.SEC); for (let k = 2; k <= 12; k++) wf.set(r, k, null, ST.SEC); r++;
        const pIN = (suffix, label, val, unit, fmt) => { const nm = `${P}_${suffix}`; wf.set(r, 1, label, ST.S).set(r, 2, val, sty(ST.IN, fmt)).set(r, 3, unit, ST.S); name(nm, `Feeder_Event!$B$${r}`); r++; return nm; };
        pIN('init', 'Inventori awal', init, 'm³', '#,##0');
        pIN('heel', 'Heel (tak terpompa)', heel, 'm³', '#,##0');
        pIN('cap', 'Isi maks tangki', cap, 'm³', '#,##0');
        pIN('dem', 'Demand lokal', dem, 'm³/jam', '#,##0.000');
        pIN('bor', 'BOR tangki', borPct, '%/hari', '0.0000');
        pIN('tol', 'Toleransi parity', tol, 'm³', '#,##0');
        r++;
        // Timeline = event feeder (tH, m³ bertanda) ∪ batas hari (checkpoint). Urut naik; event sebelum checkpoint bila tH sama.
        const dayEnd = new Map(); for (const d of nd.daily) dayEnd.set(d.day, d.endM3);
        const rows = [];
        for (const e of nd.events) { const tH = Math.min(Hh, +e.tH); if (tH > 0) rows.push({ tH, m3: +e.m3, type: e.m3 >= 0 ? (nd.isHub ? 'mother-in' : 'feeder-in') : 'feeder-out', order: 0 }); }
        for (let d = 1; d <= daysCap && d * 24 <= Hh + 1e-6; d++) rows.push({ tH: d * 24, m3: 0, type: `HARI ${d}`, order: 1, day: d, eng: dayEnd.get(d) });
        rows.sort((a, b) => (a.tH - b.tH) || (a.order - b.order));
        ['Keterangan', 'Jam (H+)', 'Tipe', 'Masuk/keluar m³', 'Δt jam', 'Demand keluar m³', 'Tak terlayani m³', 'BOR m³', 'Inventori m³ (rumus)', 'Engine inv (hari) m³', 'Selisih m³', 'Parity'].forEach((h, k) => hdr(wf, r, 1 + k, h, k === 0 ? 20 : 13));
        r++;
        const first = r;
        rows.forEach((row, i) => {
          const rw = first + i; const prevInv = i === 0 ? `${P}_init` : `I${rw - 1}`; const dt = i === 0 ? `B${rw}` : `B${rw}-B${rw - 1}`;
          wf.set(rw, 1, row.day ? `Hari ${row.day}` : (row.type || 'event'))
            .set(rw, 2, +row.tH.toFixed(2), { fmt: '#,##0.0' })
            .set(rw, 3, row.type, ST.S)
            .set(rw, 4, row.order === 0 ? +row.m3.toFixed(1) : null, { color: '0000FF', fmt: '#,##0' })
            .set(rw, 5, { f: dt }, { fmt: '#,##0.0' })
            .set(rw, 6, { f: `MIN(MAX(0,${prevInv}-${P}_heel),${P}_dem*E${rw})` }, { fmt: '#,##0' })
            .set(rw, 7, { f: `MAX(0,${P}_dem*E${rw}-MAX(0,${prevInv}-${P}_heel))` }, { fmt: '#,##0' })
            .set(rw, 8, { f: `MIN(MAX(0,(${prevInv}-F${rw})-${P}_heel),(${prevInv}-F${rw})*${P}_bor/100*E${rw}/24)` }, { fmt: '#,##0' })
            .set(rw, 9, { f: `MAX(MIN(${P}_heel,${prevInv}),MIN(${P}_cap,(${prevInv}-F${rw}-H${rw})+N(D${rw})))` }, { fmt: '#,##0' });
          if (row.order === 1 && Number.isFinite(row.eng)) {
            wf.set(rw, 10, Math.round(row.eng), { color: '0000FF', fmt: '#,##0' })
              .set(rw, 11, { f: `I${rw}-J${rw}` }, { fmt: '#,##0' })
              .set(rw, 12, { f: `IF(ABS(K${rw})<=${P}_tol,"≈ COCOK","BEDA")` }, ST.S);
          }
        });
        const last = first + rows.length - 1;
        r = last + 2;
        wf.set(r, 1, 'Service level (rumus)', ST.B).set(r, 2, { f: `IF(${P}_dem*B${last}>0,1-SUM(G${first}:G${last})/(${P}_dem*B${last}),1)` }, sty({ b: true, border: true }, '0.00%'))
          .set(r, 4, 'engine', ST.S).set(r, 5, Number.isFinite(nd.avail) ? nd.avail : null, sty({ border: true }, '0.00%'));
        r++;
        wf.set(r, 1, 'Inventori akhir (rumus)', ST.B).set(r, 2, { f: `I${last}` }, sty({ b: true, border: true }, '#,##0'))
          .set(r, 4, 'checkpoint BEDA', ST.S).set(r, 5, { f: `COUNTIF(L${first}:L${last},"BEDA")` }, sty({ border: true }, '0'))
          .set(r, 7, 'maks |selisih| m³', ST.S).set(r, 8, { f: `MAX(MAX(K${first}:K${last}),-MIN(K${first}:K${last}))` }, sty({ border: true }, '#,##0'));
        r += 2;
      }
      wf.freeze(5, 2);
    }
  }

  // ════════════════ Petunjuk ════════════════
  ws0.width(1, 4).width(2, 130).height(1, 36);
  const lines = [
    ['w', 'Bila sheet tampak kosong: klik "Enable Editing" (bar kuning di atas). File unduhan dibuka dalam Protected View yang tidak menghitung rumus; perhitungan ulang lalu butuh ±20–40 detik.'],
    ['t', 'Layer 2 — perhitungan versi Excel (rumus) untuk satu kapal hasil simulasi'],
    ['s', `Run ${meta.runId || '-'} · kapal ${meta.vessel || '-'} · dibuat ${meta.createdAt || new Date().toISOString()} · horizon ${input.horizon_days} hari mulai ${String(input.start_date).slice(0, 10)}`],
    ['n', 'Seluruh simulasi horizon Layer 2 dihitung dengan rumus: dispatch & perawatan, port call TOM Rev.03.1 (state machine), leg VWRM Rev.06 (state machine), BOG, inventori tangki, service level, fill rate dan availability kapal. Ubah input → semua sheet dihitung ulang.'],
    ['h', 'Urutan sheet'],
    ['n', 'Input (ubah sel kuning) → Ref (konstanta kode) → Param (batas & durasi efektif) → Cuaca_3jam (deret 3 jam) → Grid (gate TOM & zona VWRM per slot) → Sim (trace iterasi engine) → TOM_Kunjungan, VWRM_Leg → KPI → Hasil_Kode (engine kode) → Pembanding (Excel vs kode). Hub-spoke: Hub_Inventori (engine), Hub_Spoke_Rumus (rumus agregat), Feeder_Event (rumus event-level feeder/hub + parity).'],
    ['n', 'Cek Sim!B2 = "SELESAI". Bila "BARIS KURANG" (horizon diperpanjang / banyak cuaca buruk), salin baris terakhir Sim ke bawah secukupnya.'],
    ['h', 'Konfigurasi validasi (sama di Excel dan Hasil_Kode)'],
    ['n', '• 1 unit kapal, milk-run L0 → L1 … LK → L0 (K = 1..3). Armada N kapal di aplikasi dibandingkan per unit.'],
    ['n', `• Cuaca slot 3 jam = INT(t/3). Port: sel grid lokasi. Laut: satu titik per leg = ${meta.seaRule || 'nilai representatif rute'} (tidak bergantung posisi kapal).`],
    ['n', '• TOM-1: gate lingkungan per set batas (PILOT di PBS, BERTHING_START, CONNECTION_START, CARGO_CESSATION, DEPARTURE) + aksi angin bertahap FIX_D + forecast window. TOM-2 (respons fisik), OCIMF dan directional gate tidak diaktifkan.'],
    ['n', '• Hs lokal = ROUND(Hs offshore × faktor site; 3); Tp proxy = ROUND(max(3; 5·√Hs offshore); 2); arus = grid Copernicus per slot (fallback arus input site bila kolom grid 0); visibilitas = ROUND(MAX(500; 10.000/(1+0,8·hujan/3)); 0) dari curah hujan grid (hujan 0 → 10.000 m, selalu lolos).'],
    ['n', '• Gate visibilitas (PILOT & BERTHING_START) lolos bila visibilitas ≥ batas TOM; profil tanpa batas visibilitas → batas 0 (selalu lolos). Arus & hujan grid = kolom current/precip WeatherGridFrame.'],
    ['n', '• Model kecepatan: V = V0 · (1 − min(0,6; 0,02·Hs² + 0,0004·U²)); Z2 → min(V; 0,85·V0); Z4 → min(V; 0,6·V0); manuver → min(V; faktor·V0).'],
    ...(meta.notes || []).map((t) => ['n', `• ${t}`]),
    ['h', 'Logika per iterasi (sheet Sim, kolom Keputusan)'],
    ['n', 'DSP — dispatch di terminal: perawatan sekali mulai 10 November (atau 0,86·H bila tanggal itu di luar horizon); berangkat bila ruang tangki (proyeksi lead 0,4·siklus) ≥ 0,8·min(muatan bersih; Σ ruang) atau stok salah satu lokasi di bawah titik pesan ulang, jika tidak tunggu 6 j.'],
    ['n', 'CA — tiba & tunggu sandar (0,5 j): GO bila pilot OK di PBS dan forecast window [t; t+min(h; lead)] tanpa breach stop cargo serta berthing start OK selama berth + connect.'],
    ['n', 'AF — all fast: tunggu connect (departure breach = contingency); GO bila window connect + transfer + shutdown OK → connect + cooldown + ramp-up (½ laju).'],
    ['n', 'XF — transfer per 0,5 j: FIX_D angin ≥ 32 kn disconnect, ≥ 30 kn stop, 28–30 kn lanjut (prepare); breach stop → stop; breach dalam shutdown berikutnya → planned early stop.'],
    ['n', 'CS — cargo berhenti: restart setelah stabil ≥ stabilization + clearance & window OK; stop ≥ 6 j dengan breach → disconnect.'],
    ['n', 'DW — tunggu window lepas tambat → unmooring → CE (rangkum call; inventori diserahkan pada max(tiba; berangkat − 2 j)).'],
    ['n', 'VD — cek forecast berangkat (bila reroute atau tunda diizinkan): zona terburuk sepanjang transit; Z3 → rute terlindung (Hs × faktor, jarak × faktor) atau tunda 3 j (maks 168 j).'],
    ['n', 'VS — berlayar per 0,5 j: forecast Z3 12 j di depan → reroute; Z3 di posisi → shelter, atau manuver/contingency bila shelter tidak diizinkan; VW = tinggal di shelter sampai tenang ≥ 3 j; VR = langkah pertama setelah shelter. LE = akhir leg (BOG).'],
    ['n', 'Zona langkah: 0 Z0 · 1 Z1 (speed loss > 2 %) · 2 Z2 dibatasi · 3 masuk shelter · 4 Z4 contingency · 5 manuver.'],
    ['h', 'Perangkat lunak'],
    ['n', '• Excel 2019 / Microsoft 365 (memakai MAXIFS). Rumus berantai ribuan baris: perhitungan ulang butuh beberapa detik; bila berat, Formulas → Calculation Options → Manual lalu F9.'],
    ['n', '• LibreOffice: matikan Tools → Options → LibreOffice Calc → Calculate → "Enable multi-threaded calculation" (bug Err:522 pada rantai rumus panjang), lalu Data → Calculate → Recalculate Hard.'],
    ['h', 'Warna'],
    ['n', 'Biru di latar kuning = input · hitam = rumus · hijau = tautan antar-sheet.'],
  ];
  let r0 = 1;
  for (const [kind, text] of lines) { ws0.set(r0, 2, text, kind === 'w' ? { b: true, sz: 12, color: 'FFFFFF', fill: 'C00000', wrap: true, v: 'center' } : kind === 't' ? ST.T : kind === 'h' ? ST.HD : kind === 's' ? ST.S : { wrap: true, v: 'top' }); r0 += 1; }
  r0 += 1;
  ws0.set(r0, 2, 'Status simulasi Excel:', ST.B); ws0.set(r0 + 1, 2, { f: STATUS_CELL }, ST.RED); ws0.set(r0 + 2, 2, { f: 'Pembanding!C8' }, ST.RED);
  ws0.set(r0 + 3, 2, { f: '"Service level Excel "&ROUND(o_service_level*100,2)&"% · availability kapal "&ROUND(o_vessel_availability*100,2)&"% · "&o_trips&" trip"' }, ST.B);

  return { buffer: wb.toBuffer(), nSim: NSIM, nGrid: NG };
}

module.exports = { buildWorkbook, POINT_LABEL };
