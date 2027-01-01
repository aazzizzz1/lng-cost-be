'use strict';
/**
 * Buku waktu tidak produktif kapal: setiap kejadian menunggu dicatat satu per satu (kapal, lokasi, mulai, selesai, penyebab,
 * LNG yang menguap, BBM yang terpakai), lalu dikelompokkan:
 *   WEATHER     idle cuaca       — menunggu karena ombak/angin/jarak pandang melewati batas (padanan "waiting on weather")
 *   OPERATIONAL idle operasional — menunggu karena tangki penuh, antre dermaga, atau stok hub
 * Jam dipotong pada akhir horizon, sehingga seluruh bagian waktu armada berjumlah 100%.
 */
const { resolveVesselEngineInfo, getMdoBackupFactor } = require('../../marineFuelEngineService');

const EVENTS = {
  WAIT_BERTH: ['WEATHER', 'Menunggu cuaca untuk sandar'],
  WAIT_CONNECT: ['WEATHER', 'Sudah sandar, menunggu cuaca untuk menyambung selang'],
  CARGO_STOPPED: ['WEATHER', 'Transfer LNG dihentikan karena cuaca'],
  WAIT_DEPARTURE: ['WEATHER', 'Selesai transfer, menunggu cuaca untuk lepas sandar'],
  DELAY_DEPARTURE: ['WEATHER', 'Berangkat ditunda karena cuaca di rute'],
  SHELTER: ['WEATHER', 'Berlindung dari cuaca di tengah rute'],
  BERTH_QUEUE: ['OPERATIONAL', 'Antre dermaga (dipakai kapal lain)'],
  TANK_FULL: ['OPERATIONAL', 'Menunggu ruang tangki di lokasi penerima'],
  HUB_FULL: ['OPERATIONAL', 'Menunggu ruang tangki hub'],
  HUB_EMPTY: ['OPERATIONAL', 'Menunggu pasokan LNG di hub'],
  DATA_HOLD: ['OPERATIONAL', 'Ditahan: kecocokan kapal–terminal atau data belum tersedia'],
  STAGGER: ['OPERATIONAL', 'Menunggu giliran mulai bertugas (jadwal bergilir)'],
};
const GROUP_LABEL = { WEATHER: 'Idle cuaca', OPERATIONAL: 'Idle operasional' };
const AT_SEA = new Set(['DELAY_DEPARTURE', 'SHELTER']); // terjadi di dalam segmen pelayaran

const PARAM = { hs: 'ombak', hsM: 'ombak', hs_local: 'ombak', windMs: 'angin', windKt: 'angin', wind: 'angin', currentMs: 'arus', current: 'arus', visibilityM: 'jarak pandang', visibility: 'jarak pandang', tp: 'periode ombak', precipMm: 'hujan' };
const UNIT = { ombak: ' m', angin: ' m/s', arus: ' m/s', 'jarak pandang': ' m', 'periode ombak': ' s', hujan: ' mm' };
/** "WAIT: hs 0.61 vs 0.6; hs 0.61 vs 0.6" → "ombak 0.61 m, batas 0.6 m". */
function causeText(note) {
  if (!note) return null;
  const body = String(note).replace(/^[A-Z_]+:\s*/, '').replace(/^(Hindari|Waspada):\s*/, '').replace(/\s—\s.*$/, '');
  const parts = body.split('; ').map((x) => x.replace(/^(\w+) ([\d.]+) vs ([\d.]+)$/, (all, p, v, lim) => { const k = PARAM[p]; return k ? `${k} ${v}${UNIT[k]}, batas ${lim}${UNIT[k]}` : all; }));
  return [...new Set(parts)].join('; ') || null;
}

/** Konsumsi mesin kapal saat diam (ton/hari) dan jenis bahan bakarnya, dari data kapal yang sama dengan Layer 1. */
function fuelSpecOf(spec) {
  const rate = Number(spec?.berthTonPerDay ?? spec?.fuelConsPort);
  const e = resolveVesselEngineInfo(spec);
  return { berthTonPerDay: rate > 0 ? rate : null, engineType: e.engineTypeV2, burnsLng: !e.isNonLng, mdoFactor: e.isNonLng ? 1 : getMdoBackupFactor(e.engineTypeV2) };
}

/** Catat satu kejadian. `t1` di luar horizon dipotong; kejadian tanpa durasi diabaikan. */
function recordIdle(v, H, { code, t0, t1, site, cause = null, hsMaxM = null, bogM3 = 0 }) {
  const end = Math.min(t1, H);
  if (!(end > t0)) return;
  (v.idleLog ||= []).push({ unit: v.name, group: EVENTS[code][0], code, site, startH: t0, endH: end, hours: end - t0, cause: causeText(cause), hsMaxM, cargoM3: v.cargo, bogM3 });
}

const r1 = (x) => +x.toFixed(1), r2 = (x) => +x.toFixed(2);

/** Ringkasan armada: pembagian waktu, jam per jenis kejadian, per lokasi, dan daftar kejadiannya. */
function buildIdleReport(vessels, H) {
  const split = { sailing: 0, berth: 0, weatherIdle: 0, operationalIdle: 0, maintenance: 0, other: 0 };
  const bog = { sailing: 0, berth: 0, weatherIdle: 0, operationalIdle: 0 };
  const fuel = {}, events = [], byEvent = new Map(), bySite = new Map();
  for (const v of vessels) {
    const spec = (fuel[v.name] = fuelSpecOf(v.spec));
    const seg = {};
    for (const s of v.segments) { const h = Math.min(s.endH, H) - Math.min(s.startH, H); if (h > 0) seg[s.type] = (seg[s.type] || 0) + h; }
    let sea = 0, port = 0, weather = 0, ops = 0, idleBog = 0;
    for (const e of v.idleLog || []) {
      const fuelTon = spec.berthTonPerDay == null || e.code === 'STAGGER' ? null : (spec.berthTonPerDay * e.hours) / 24;
      if (e.group === 'WEATHER') { weather += e.hours; bog.weatherIdle += e.bogM3; } else { ops += e.hours; bog.operationalIdle += e.bogM3; }
      idleBog += e.bogM3;
      if (AT_SEA.has(e.code)) sea += e.hours; else if (['WAIT_BERTH', 'WAIT_CONNECT', 'CARGO_STOPPED', 'WAIT_DEPARTURE', 'DATA_HOLD'].includes(e.code)) port += e.hours;
      events.push({ ...e, label: EVENTS[e.code][1], fuelTon });
      const k = byEvent.get(e.code) || byEvent.set(e.code, { code: e.code, group: e.group, label: EVENTS[e.code][1], count: 0, hours: 0, maxH: 0, bogM3: 0 }).get(e.code);
      k.count++; k.hours += e.hours; k.maxH = Math.max(k.maxH, e.hours); k.bogM3 += e.bogM3;
      const st = bySite.get(e.site) || bySite.set(e.site, { site: e.site, weatherH: 0, operationalH: 0, bogM3: 0 }).get(e.site);
      st[e.group === 'WEATHER' ? 'weatherH' : 'operationalH'] += e.hours; st.bogM3 += e.bogM3;
    }
    const sailing = (seg.SAIL || 0) - sea, berth = (seg.PORT || 0) - port, maintenance = seg.MAINTENANCE || 0;
    split.sailing += sailing; split.berth += berth; split.weatherIdle += weather; split.operationalIdle += ops; split.maintenance += maintenance;
    split.other += H - sailing - berth - weather - ops - maintenance;
    bog.berth += v.bogBerthM3 || 0;
    bog.sailing += v.bogLossM3 - idleBog - (v.bogBerthM3 || 0);
  }
  const fleetH = H * vessels.length;
  const pct = Object.fromEntries(Object.entries(split).map(([k, h]) => [k, r2((100 * h) / fleetH)]));
  return {
    fleetHours: fleetH,
    hours: Object.fromEntries(Object.entries(split).map(([k, h]) => [k, r1(h)])), pct, utilizationPct: r2((100 * (split.sailing + split.berth)) / fleetH),
    bogM3: Object.fromEntries(Object.entries(bog).map(([k, m3]) => [k, r1(m3)])),
    byEvent: [...byEvent.values()].sort((a, b) => b.hours - a.hours).map((k) => ({ ...k, hours: r1(k.hours), maxH: r1(k.maxH), bogM3: r1(k.bogM3) })),
    bySite: [...bySite.values()].sort((a, b) => b.weatherH + b.operationalH - a.weatherH - a.operationalH).map((k) => ({ ...k, weatherH: r1(k.weatherH), operationalH: r1(k.operationalH), bogM3: r1(k.bogM3) })),
    fuel,
    events: events.sort((a, b) => a.startH - b.startH).map((e, i) => ({ n: i + 1, ...e, startH: r2(e.startH), endH: r2(e.endH), hours: r2(e.hours), cargoM3: Math.round(e.cargoM3), bogM3: r2(e.bogM3), fuelTon: e.fuelTon == null ? null : +e.fuelTon.toFixed(3) })),
  };
}

module.exports = { EVENTS, GROUP_LABEL, recordIdle, buildIdleReport, causeText, fuelSpecOf };
