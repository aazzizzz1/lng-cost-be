'use strict';
/**
 * Tabel komparasi Layer 1 → Layer 2: kandidat yang lolos screening Layer 1 (biaya nominal, tanpa cuaca) dibandingkan dengan
 * hasil Layer 2 (engine + cuaca 3-jam, VWRM, TOM Rev.03.1, inventori sepanjang horizon). Setiap kegagalan diberi
 * KODE, PENJELASAN (kenapa) dan REKOMENDASI (bagaimana memperbaikinya).
 */

const { reconcileLayer2Cost } = require('./layer2Cost');
const { LNG_M3_PER_BBTUD_DAY } = require('./horizonSimulator');
// Fallback basis energi (dipakai hanya bila pemanggil tak memberi basis per-terminal): 1 m³ LNG ≡ ~24,04 MMBtu.
const MMBTU_PER_M3_FALLBACK = 1000 / LNG_M3_PER_BBTUD_DAY;
const pct = (v) => (v == null ? 'tidak tersedia' : `${(v * 100).toFixed(1)}%`);

/** L2-09: bila sim tidak lulus (keputusan tunggal) tapi diagnose tidak memuat FAIL (mis. compatibility HOLD), sintesis alasan FAIL untuk tampilan. */
function passReasonFailure(s) {
  const r = (s.passReasons || [])[0];
  const map = {
    SERVICE_LEVEL_BELOW_TARGET: { code: 'L2-SERVICE-LEVEL', layer: 'Inventori', why: `Service level lokasi terendah ${pct(s.serviceLevel)} di bawah target.` },
    SERVICE_LEVEL_UNAVAILABLE: { code: 'L2-SERVICE-LEVEL', layer: 'Inventori', why: 'Service level tidak tersedia: tidak ada lokasi dengan demand di simulasi ini.' },
    COMPATIBILITY_HOLD: { code: 'L2-TOM-COMPATIBILITY', layer: 'TOM (profil)', why: 'Compatibility kapal–terminal UNKNOWN dengan kebijakan HOLD → port call ditahan.' },
    PORT_CALL_ABORTED: { code: 'L2-TOM-ABORT', layer: 'TOM (port)', why: `Ada ${s.tom?.aborted || 0} port call aborted (compatibility/window cuaca).` },
    VESSEL_TANK_EMPTY: { code: 'L2-VESSEL-TANK-EMPTY', layer: 'Muatan kapal (BOG)', why: 'Tangki kapal habis menguap sampai 0%.' },
  };
  const m = map[r];
  return m ? { ...m, severity: 'FAIL' } : null;
}

function diagnose(sim, { engineDropped, engineReason, engineStatus, engineScenario, engineMethod, l1, target }) {
  const f = [];
  const H = sim.horizon.hours;
  // L2-01: Hub-and-Spoke yang belum dimodelkan fisik (dijalankan sebagai milk-run) tidak sah untuk menguji resilience H&S.
  if (sim.hubSpokeModeled === false) f.push({ code: 'L2-TOPOLOGY-HS', layer: 'Topologi (H&S)', severity: 'WARN', why: 'Hub-and-Spoke belum dimodelkan secara fisik — run ini memakai mekanisme milk-run (mother vessel tunggal); transshipment & inventori hub tidak dimodelkan, sehingga hasil tidak sah untuk menguji hipotesis resilience H&S (H2).', how: 'Definisikan kontrak hub (lokasi, storage hub, spec & jumlah feeder) agar simulator mother→hub→feeder dijalankan.' });
  if (engineStatus === 'NOT_LISTED') f.push({ code: 'L2-ENGINE-NOT-LISTED', layer: 'Engine cuaca 3 jam', severity: 'WARN', why: `Kapal tidak muncul di tabel re-run engine dengan cuaca 3 jam (re-run hanya memakai skenario ${engineScenario || 'utama'} · ${engineMethod || '-'}; kandidat ini berasal dari ${l1?.sc || '-'} · ${l1?.topology || '-'}). Engine tidak memberi alasan penolakan, jadi kapal tidak dianggap gagal.`, how: 'Untuk kepastian, jalankan Layer 2 dengan skenario/topologi kandidat ini sebagai skenario utama (input skenario) atau batasi armada ke kapal ini.' });
  if (engineStatus === 'NOT_TESTED') f.push({ code: 'L2-ENGINE-NOT-TESTED', layer: 'Engine cuaca 3 jam', severity: 'WARN', why: `Engine cuaca 3 jam tidak menguji kapal ini (${engineReason || 'kuota kapal layak engine sudah terpenuhi'}). Ini bukan penolakan; kelayakan diputuskan oleh simulasi horizon VWRM + TOM + inventori di bawah.`, how: 'Bila perlu kepastian draft/UKC dari engine, batasi armada ke kapal ini lalu jalankan ulang.' });
  if (engineDropped) f.push({ code: 'L2-ENGINE-WEATHER', layer: 'Engine cuaca 3 jam', severity: 'FAIL', why: engineReason || 'Kapal tidak lolos run ulang engine Layer 1 dengan jendela cuaca 3 jam (draft/UKC, speed loss atau jetty).', how: 'Periksa draft vs kedalaman berth/rute (UKC), pilih kapal dengan draft lebih kecil atau ubah RC/lokasi berth.' });
  // Kapal gagal bila ada satu lokasi saja yang service level-nya di bawah target (sama dengan evaluatePass).
  const below = sim.sites.filter((s) => s.serviceLevel != null && s.serviceLevel < target).sort((a, b) => a.serviceLevel - b.serviceLevel);
  if (below.length) {
    const worst = below[0];
    const comH = worst.preCommissioningH || 0;
    const extraTank = Math.ceil((worst.maxStockoutRunH / 24) * worst.demandM3Day * 1.1);
    const total = sim.kpi?.energyServiceLevel;
    const how = [
      ...(extraTank > 0 ? [`Tambah buffer tangki ≈ ${extraTank.toLocaleString('id-ID')} m³ di ${worst.name}, tambah 1 kapal / kapal lebih besar, atau turunkan target service level bila dapat diterima.`] : []),
      ...(comH > 0 ? ['Untuk menilai operasi normal tanpa masa startup, pilih kondisi awal tangki Steady-State di Layer 1.'] : []),
    ];
    f.push({ code: 'L2-SERVICE-LEVEL', layer: 'Inventori', severity: 'FAIL', why: `${below.length} dari ${sim.sites.length} lokasi di bawah target ${pct(target)}: ${below.map((s) => `${s.name} ${pct(s.serviceLevel)}`).join(', ')}. ${worst.name}: stockout ${worst.stockoutDays} hari (terpanjang ${worst.maxStockoutRunH} jam beruntun)${comH > 0 ? `, tangki mulai kosong dan kargo pertama tiba setelah ${Math.round(comH)} jam` : ''}.${total != null ? ` Total semua lokasi ${pct(total)}.` : ''}`, how: how.join(' ') });
  }
  const empty = sim.tankEmpty || [];
  if (empty.length) f.push({ code: 'L2-VESSEL-TANK-EMPTY', layer: 'Muatan kapal (BOG)', severity: 'FAIL', why: `Tangki kapal habis menguap sampai 0% sebanyak ${empty.length}×. Pertama: ${empty[0].unit}, hari ke-${Math.floor(empty[0].tH / 24) + 1}, saat ${empty[0].label} (${empty[0].site}).`, how: 'Perpendek waktu tunggu atau jarak, pakai kapal dengan laju penguapan (BOR) lebih rendah, atau sisakan LNG lebih banyak di kapal setelah bongkar.' });
  const shelterPct = sim.vwrm.shelterH / (H * sim.fleetSize);
  const vp = sim.vwrm.policy;
  const limTxt = vp?.limits ? `profil ${vp.profile.profileId} (${vp.basis === 'LPP' ? `LPP ${vp.profile.lpp} m` : `kapasitas ${Math.round(vp.profile.capacityM3).toLocaleString('id-ID')} m³`}, avoid Hs ${vp.limits.hsAvoid} m${vp.limits.windAvoidKt != null ? ` / ${vp.limits.windAvoidKt} kn` : ''}, skenario ${vp.limits.scenario})` : `kelas ${sim.sizeClass}`;
  if (sim.vwrm.contingencyH > 0) f.push({ code: 'L2-VWRM-CONTINGENCY', layer: 'VWRM (laut)', severity: 'WARN', why: `${sim.vwrm.contingencyH} jam berlayar dalam zona Z4 CONTINGENCY — kondisi ≥ batas avoid ${limTxt} tanpa alternatif rute/shelter yang layak.`, how: 'Tambahkan shelter/anchorage yang disetujui di rute, jadwalkan ulang di luar musim puncak, atau gunakan kapal dengan profil lebih tinggi.' });
  const wxd = sim.weather?.stats?.bySource;
  if (wxd) {
    const tot = Object.values(wxd).reduce((a, b) => a + b, 0) || 1;
    const clim = (wxd.climatology || 0) / tot;
    if (clim > 0.5) f.push({ code: 'L2-WX-CLIMATOLOGY', layer: 'Data cuaca', severity: 'INFO', why: `${(clim * 100).toFixed(0)}% sampel cuaca memakai klimatologi sintetis, bukan deret 3 jam Copernicus.`, how: 'Periksa ketersediaan WeatherGridFrame/WeatherGridCell di database (impor pipeline Copernicus) atau pilih sumber cuaca AUTO.' });
  }
  if (sim.vwrm.shelters > 0) f.push({ code: 'L2-VWRM-SHELTER', layer: 'VWRM (laut)', severity: shelterPct > 0.05 ? 'WARN' : 'INFO', why: `${sim.vwrm.shelters}× shelter (${sim.vwrm.shelterH} jam, ${pct(shelterPct)} waktu armada) karena Hs/angin melewati batas ${limTxt}.`, how: sim.sizeClass === 'besar' ? 'Geser jadwal (weather window) atau tambah stok penyangga.' : 'Kapal kelas lebih besar punya batas seakeeping lebih tinggi; atau gunakan rute pesisir terlindung.' });
  if (sim.vwrm.reroutes > 0) f.push({ code: 'L2-VWRM-REROUTE', layer: 'VWRM (laut)', severity: 'INFO', why: `${sim.vwrm.reroutes}× reroute, tambahan ${sim.vwrm.rerouteNm} NM.`, how: 'Masukkan jarak detour ke biaya BBM; pertimbangkan rute A* alternatif terlindung secara permanen.' });
  if (sim.vwrm.delayDepartureH > 0) f.push({ code: 'L2-VWRM-DELAY', layer: 'VWRM (laut)', severity: 'INFO', why: vp ? `Keberangkatan ditunda ${sim.vwrm.delayDepartureH} jam (WAIT_DEPARTURE): rute langsung dan rute terlindung sama-sama Z3 untuk ${limTxt}.` : `Keberangkatan ditunda ${sim.vwrm.delayDepartureH} jam karena storm abort di awal leg.`, how: 'Tambah stok penyangga untuk menutup durasi badai.' });
  const tomWait = sim.tom.waitBerthH + sim.tom.waitConnectH + sim.tom.departureWaitH;
  if (tomWait > 0.02 * H) f.push({ code: 'L2-TOM-WAIT', layer: 'TOM (port)', severity: 'WARN', why: `Menunggu window berthing/connection ${tomWait.toFixed(0)} jam — batas START profil ${[...new Set(sim.sites.map((s) => s.profileId))].join('/')} terlampaui (Hs lokal/Tp/angin/arus).`, how: 'Lokasi lebih terlindung (MS lebih rendah / breakwater), RC dengan profil SBS-L (start Hs 1,5 m) atau jetty dengan orientasi lebih baik.' });
  if (sim.tom.stops > 0) f.push({ code: 'L2-TOM-CARGO-STOP', layer: 'TOM (port)', severity: sim.tom.aborted ? 'FAIL' : 'WARN', why: `${sim.tom.stops}× cargo stop (cessation OR-logic / planned early stop ${sim.tom.plannedEarlyStops}×), ${sim.tom.restarts}× restart, ${sim.tom.disconnectsUnderWeather}× disconnect karena cuaca.`, how: 'Naikkan laju transfer (Q_eff) agar window lebih pendek, atau evaluasi TOM-2 (mooring analysis) untuk batas aktual pasangan kapal–terminal.' });
  if (sim.tom.aborted > 0) f.push({ code: 'L2-TOM-ABORT', layer: 'TOM (port)', severity: 'FAIL', why: `${sim.tom.aborted} port call aborted: ${Object.keys(sim.abortsByReason).join('; ')}.`, how: 'Periksa compatibility kapal–terminal dan window cuaca lokasi; pertimbangkan RC lain.' });
  const unk = sim.sites.filter((s) => s.compatibility !== 'PASS');
  if (unk.length) f.push({ code: 'L2-TOM-COMPATIBILITY', layer: 'TOM (profil)', severity: 'WARN', why: `Profil TOM belum terverifikasi di ${unk.map((s) => `${s.name} (${s.lngcClass}, ${s.profileStatus})`).join(', ')} — profil konservatif dipakai sebagai sensitivitas.`, how: 'Lakukan compatibility study (manifold laden/ballast, MLA/hose envelope) untuk menetapkan SBS-L vs SBS-L-R / pair-specific.' });
  const outDom = sim.sites.filter((s) => s.domainCheck?.inside === false);
  if (outDom.length) f.push({ code: 'L2-TOM-DOMAIN', layer: 'TOM (dokumen acuan)', severity: 'WARN', why: `Kapal di luar domain terminal acuan di ${outDom.map((s) => `${s.name} (${s.profileId}: ${s.domainCheck.items.filter((i) => i.ok === false).map((i) => `${i.label} ${Number(i.value).toLocaleString('id-ID')} vs ${i.range}`).join(', ')}; ${s.domainCheck.ref?.label || ''})`).join('; ')}. Batas TOM dipakai sebagai extrapolation.`, how: 'Lakukan compatibility study pasangan kapal–terminal (Toscana SSLNG §3.6 hlm.23: deviasi batas disepakati lewat Compatibility Study) atau pilih kapal di dalam rentang acuan.' });
  const oc = sim.tom.ocimf;
  if (oc && (oc.exceedH > 0 || oc.beamRiskH > 0)) {
    const stopMode = oc.stops > 0;
    f.push({ code: 'L2-TOM-OCIMF', layer: 'TOM-2 (OCIMF STS)', severity: stopMode ? 'WARN' : 'INFO', why: oc.exceedH > 0 ? `Hs lokal melewati ambang OCIMF (arah × Tp) selama ${oc.exceedH} jam saat alongside${stopMode ? `; ${oc.stops}× cargo stop karena mode STOP` : ''}. Terburuk: Hs ${oc.worst?.hs} m vs ambang ${oc.worst?.thresholdHs} m (Tp ${oc.worst?.tp} s, arah ${oc.worst?.relDirDeg}°) di ${oc.worst?.site}.` : `Arah haluan tertambat tidak diisi: ${oc.beamRiskH} jam Hs di atas ambang OCIMF untuk gelombang dari samping (risiko bila kapal menerima beam sea).`, how: 'Isi arah haluan berth (berthHeadingByLoc) agar arah relatif dihitung; lakukan mooring analysis dinamis site-specific (OCIMF 2022 §2.2 hlm.10) atau atur orientasi tambat agar gelombang dari haluan/buritan.' });
  }
  if (sim.tom.assumedDataPct > 50) f.push({ code: 'L2-DATA-PROXY', layer: 'Data', severity: 'INFO', why: `${sim.tom.assumedDataPct.toFixed(0)}% evaluasi TOM memakai proxy Tp/current/visibility (data Copernicus hanya Hs & angin).`, how: 'Tambahkan data Tp, arus permukaan dan visibility lokal (stasiun/model) untuk mengganti proxy.' });
  return f;
}

/** Ringkasan kerugian untuk tabel: USD sepanjang horizon dan USD per MMBtu terlayani. Blackout tidak ikut costUsdMmbtuActual. */
function lossSummary(losses, costUsdMmbtu, servedMmbtu) {
  if (!losses) return {};
  const perMmbtu = (usd) => (servedMmbtu > 0 ? +(usd / servedMmbtu).toFixed(4) : null);
  const b = losses.blackout, i = losses.idle;
  const each = (f) => Object.fromEntries(['low', 'moderate', 'high'].map((k) => [k, f(b.usd[k])]));
  return {
    idleLoss: i ? { weatherUsd: i.weather.usd, operationalUsd: i.operational.usd, weatherH: i.weather.hours, operationalH: i.operational.hours, usdMmbtu: perMmbtu(i.weather.usd + i.operational.usd), fuelDataMissing: i.fuelDataMissing } : null,
    blackoutLoss: { siteHours: b.siteHours, longestH: b.longestH, unservedMmbtu: b.unservedMmbtu, usd: b.usd, usdMmbtu: each(perMmbtu) },
    costWithBlackoutUsdMmbtu: each((usd) => (costUsdMmbtu != null && servedMmbtu > 0 ? +(costUsdMmbtu + usd / servedMmbtu).toFixed(4) : null)),
  };
}

/**
 * @param {Array} candidates  [{ vessel, l1: {rank, costUsdMmbtu, sc, topology, primary}, sim, engineDropped, engineReason }]
 */
function buildComparison(candidates, target, costRates = {}, mmbtuPerM3 = MMBTU_PER_M3_FALLBACK) {
  const mmbtu = Number(mmbtuPerM3) > 0 ? Number(mmbtuPerM3) : MMBTU_PER_M3_FALLBACK;
  return candidates.map((c) => {
    const s = c.sim;
    const failures = s ? diagnose(s, { engineDropped: c.engineDropped, engineReason: c.engineReason, engineStatus: c.engineStatus, engineScenario: c.engineScenario, engineMethod: c.engineMethod, l1: c.l1, target }) : [{ code: 'L2-SIM-ERROR', layer: 'Simulasi', severity: 'FAIL', why: c.error || 'Simulasi gagal', how: 'Periksa data kapal/lokasi.' }];
    // L2-09: verdikt operasional memakai keputusan TUNGGAL sim.pass (evaluatePass) + drop engine cuaca L1,
    // sehingga aplikasi, Excel (sim.pass) dan tabel komparasi tidak pernah berbeda status.
    const opFail = s ? !s.pass : true;
    const hardFail = opFail || !!c.engineDropped;
    const warn = failures.some((f) => f.severity === 'WARN');
    const main = failures.find((f) => f.severity === 'FAIL') || (hardFail && s && !s.pass ? passReasonFailure(s) : null) || failures.find((f) => f.severity === 'WARN') || null;
    const fill = s?.fillRate || 0;
    return {
      vessel: c.vessel,
      l1: { rank: c.l1.rank, status: 'LOLOS L1', costUsdMmbtu: c.l1.costUsdMmbtu, sc: c.l1.sc, topology: c.l1.topology, primary: !!c.l1.primary },
      l2: s ? {
        status: hardFail ? 'GAGAL L2' : 'LOLOS L2', verdict: hardFail ? 'GAGAL' : warn ? 'LOLOS_CATATAN' : 'LOLOS',
        mainReason: main ? { code: main.code, severity: main.severity, layer: main.layer, why: main.why } : null,
        engineStatus: c.engineStatus || 'NOT_RUN', serviceLevel: s.serviceLevel, fillRate: s.fillRate, vesselAvailability: s.vesselAvailability, utilizationPct: s.weatherRates?.utilizationPct ?? null,
        // KPI proposal (L2-07/08): service level energi (pers. 4), ketersediaan pasokan (A_i), trip reliability (pers. 5)
        energyServiceLevel: s.kpi?.energyServiceLevel ?? s.fillRate, supplyAvailability: s.kpi?.supplyAvailability ?? s.serviceLevel, tripReliability: s.kpi?.tripReliability ?? null,
        stockoutDays: +s.sites.reduce((a, x) => a + x.stockoutDays, 0).toFixed(2), trips: s.trips, sizeClass: s.sizeClass,
        tomProfiles: [...new Set(s.sites.map((x) => `${x.profileId}${x.compatibility !== 'PASS' ? '*' : ''}`))].join(', '),
        tomWaitH: +(s.tom.waitBerthH + s.tom.waitConnectH + s.tom.departureWaitH).toFixed(1), cargoStops: s.tom.stops, aborts: s.tom.aborted,
        shelterH: s.vwrm.shelterH, reroutes: s.vwrm.reroutes, rerouteNm: s.vwrm.rerouteNm, weatherDowntimeH: s.weatherDowntimeH,
        vwrmProfile: s.vwrm.policy?.profile ? `${s.vwrm.policy.profile.profileId}${s.vwrm.policy.profile.changedFromRev06 ? '*' : ''}` : s.sizeClass,
        waitDepartureH: s.vwrm.delayDepartureH, contingencyH: s.vwrm.contingencyH || 0,
        copernicusPct: (() => { const b = s.weather?.stats?.bySource; if (!b) return null; const tot = Object.values(b).reduce((x, y) => x + y, 0) || 1; return +(Object.entries(b).filter(([k]) => k.startsWith('copernicus')).reduce((x, [, v]) => x + v, 0) / tot).toFixed(3); })(),
        hubBuffer: c.hubBuffer || null, // tangki tambahan di hub; biayanya sudah masuk biaya Layer 2 di bawah
        // L2-16: rekonsiliasi biaya aktual (komponen + skor disrupsi). Indikatif tetap dipertahankan untuk kontinuitas.
        // L2-16 fix: kirim energi tersalurkan (MMBtu, dari volume konsumsi sepanjang horizon) agar komponen biaya $
        // (fuel/port/shortage) benar-benar masuk ke costUsdMmbtuActual bila tarif diisi; tanpa tarif, actual = base (no-op).
        ...(() => { const energyServedMMBtu = (Number(s.energyBalanceM3?.consumed) || 0) * mmbtu; const cst = reconcileLayer2Cost({ costL1UsdMmbtu: c.l1.costUsdMmbtu + (c.hubBuffer?.usdMmbtu || 0), fillRate: fill, energyServedMMBtu, sim: s, rates: costRates }); return { costUsdMmbtuIndicative: cst.costUsdMmbtuBase, costUsdMmbtuActual: cst.costUsdMmbtuActual, costBasis: cst.basis, costComponents: cst.components, disruptionScore: cst.disruptionScore, ...lossSummary(s.losses, cst.costUsdMmbtuActual, energyServedMMBtu) }; })(),
        // L2-15: resilience/recovery (dalam run + perbandingan nominal vs stress bila dijalankan)
        resilience: (() => { const bs = s.kpi, st = c.stress?.kpi; const base = { maxStockoutHours: s.resilience?.maxStockoutHours ?? bs.maxStockoutHours, recoveryHours: s.resilience?.recoveryHours ?? bs.recoveryHours }; if (!st) return base; return { ...base, stressServiceLevel: st.energyServiceLevel, resilienceLoss: +(bs.energyServiceLevel - st.energyServiceLevel).toFixed(4), resilienceIndex: bs.energyServiceLevel > 0 ? +(st.energyServiceLevel / bs.energyServiceLevel).toFixed(4) : null, deltaUnservedEnergyM3: Math.round((st.unservedEnergyM3 || 0) - (bs.unservedEnergyM3 || 0)), stressRecoveryHours: c.stress.resilience?.recoveryHours ?? null }; })(),
      } : { status: 'GAGAL L2', verdict: 'GAGAL', mainReason: failures[0] ? { code: failures[0].code, severity: 'FAIL', layer: failures[0].layer, why: failures[0].why } : null },
      failures,
      transition: hardFail ? `L1 ✓ → L2 ✗ (${failures.filter((f) => f.severity === 'FAIL').map((f) => f.code).join(', ')})` : 'L1 ✓ → L2 ✓',
    };
  });
}

/**
 * Peringkat resmi Layer 2 (l2.rank): kandidat lolos dulu, diurutkan biaya aktual lalu skor disrupsi; kandidat gagal di bawahnya,
 * diurutkan service level lokasi terendah. Peringkat ini boleh berbeda dari l1.rank. Mengisi l2.rank dan mengembalikan urutannya.
 */
function rankLayer2(comparison) {
  const passed = (r) => r.l2.status === 'LOLOS L2';
  const cost = (r) => r.l2.costUsdMmbtuActual ?? r.l2.costUsdMmbtuIndicative ?? Number.MAX_VALUE;
  const sl = (r) => r.l2.serviceLevel ?? -1;
  const ranked = [...comparison].sort((a, b) => (passed(b) - passed(a))
    || (passed(a) ? cost(a) - cost(b) || (a.l2.disruptionScore ?? 0) - (b.l2.disruptionScore ?? 0) : sl(b) - sl(a))
    || (a.l1.rank ?? 0) - (b.l1.rank ?? 0));
  ranked.forEach((r, i) => { r.l2.rank = i + 1; });
  // Pembanding: urutan kandidat lolos bila kerugian blackout (moderat) ikut dihitung. Tidak mengubah peringkat resmi.
  const total = (r) => r.l2.costWithBlackoutUsdMmbtu?.moderate ?? cost(r);
  ranked.filter(passed).sort((a, b) => total(a) - total(b) || a.l2.rank - b.l2.rank).forEach((r, i) => { r.l2.rankWithBlackout = i + 1; });
  return ranked;
}

module.exports = { buildComparison, rankLayer2, diagnose };
