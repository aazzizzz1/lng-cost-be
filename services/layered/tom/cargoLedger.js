'use strict';
/**
 * Muatan LNGC sepanjang horizon: mencatat kejadian muatan kapal (muat, bongkar, BOG per pelayaran) lalu menyusunnya
 * menjadi deret per 3 jam untuk grafik "Muatan LNGC (m³)".
 *
 * Hanya MEREKAM angka yang sudah dihitung simulator; tidak mengubah muatan, jadwal, atau hasil Layer 2.
 * Mengikuti model simulator: BOG dihitung saat kapal bermuatan, baik berlayar maupun diam (antre, sandar, menunggu). Tidak dihitung
 * selama LNG dipindahkan (uap dikembalikan ke darat), saat isi tinggal heel, dan saat dry-dock.
 */
const SLOT_H = 3;

/** Kode aktivitas per slot (satu huruf agar respons ringkas). Label & warnanya ada di FE (layer2/cargoSeries.js). */
const CODES = 'NREMSCWALUPQID'; // N normal, R dibatasi, E reroute, M manuver, S shelter, C contingency, W tunda berangkat, A menunggu cuaca di pelabuhan, L muat, U bongkar, P sandar, Q antre berth, I menunggu, D dry-dock
const PORT_WEATHER = new Set(['WAIT_BERTH', 'WAIT_CONNECT', 'CARGO_STOPPED', 'WAIT_DEPARTURE']);
const MODE_CODE = { RESTRICTED: 'R', REROUTE: 'E', MANEUVER: 'M', SHELTER: 'S' };

/**
 * Satu pelayaran. Dipanggil setelah simulator mengurangi BOG.
 * BOG cuaca = BOG sebenarnya − BOG bila leg ini ditempuh pada waktu nominal (tanpa speed loss, reroute, shelter, tunda berangkat).
 * @param {number} detourNm jarak memutar yang sudah ikut di res.nm (rute A* penghindar cuaca); 0 bila tidak ada
 */
function recordSail(v, res, before, after, detourNm = 0) {
  const ratePerH = (v.cap * v.borDay) / 24;
  const bogM3 = before - after;
  const speedKt = res.nominalH > 0 ? res.nm / res.nominalH : 0;
  const nominalH = Math.max(0, res.nominalH - (speedKt > 0 ? detourNm / speedKt : 0));
  const calmM3 = Math.min(bogM3, ratePerH * nominalH);
  (v.cargoLog ||= []).push({
    type: 'SAIL', t0: res.startH, t1: res.endRawH ?? res.endH, delayH: res.stats?.delayDepartureH || 0, track: res.track || [], rerouted: detourNm > 0,
    bogM3, bogWeatherM3: bogM3 - calmM3, bogEndH: res.startH + (ratePerH > 0 ? bogM3 / ratePerH : 0),
  });
}

/** BOG saat kapal diam pada [t0, t1]: antre, sandar, atau menunggu. `weather` = menunggu karena cuaca. */
function recordHold(v, t0, t1, bogM3, weather) {
  (v.cargoLog ||= []).push({ type: 'HOLD', t0, t1, bogM3, weather });
}

/** Muat (role LOAD) atau bongkar (UNLOAD) sebesar m3 yang benar-benar berpindah; waktunya dari milestone transfer TOM. */
function recordTransfer(v, pc, role, m3) {
  if (!(m3 > 0)) return;
  const spans = (pc.milestones || []).filter((x) => x.code === 'CARGO_TRANSFER' && x.endH > x.startH).map((x) => [x.startH, x.endH]);
  (v.cargoLog ||= []).push({ type: role, m3, spans: spans.length ? spans : [[pc.arrivalH, pc.departAtRawH ?? pc.departAtH]] });
}

/** Panggil fn(slot, jam) untuk tiap slot yang dilewati [t0, t1], dipotong pada akhir horizon. */
function eachSlot(t0, t1, H, fn) {
  const end = Math.min(t1, H);
  for (let i = Math.max(0, Math.floor(t0 / SLOT_H)); i * SLOT_H < end; i++) {
    const h = Math.min(end, (i + 1) * SLOT_H) - Math.max(t0, i * SLOT_H);
    if (h > 0) fn(i, h);
  }
}

function unitSeries(v, H) {
  const n = Math.ceil(H / SLOT_H);
  const load = new Float64Array(n), unload = new Float64Array(n), bog = new Float64Array(n);
  const hs = new Array(n).fill(null);
  const hours = Array.from({ length: n }, () => ({}));
  const mark = (t0, t1, code) => eachSlot(t0, t1, H, (i, h) => { hours[i][code] = (hours[i][code] || 0) + h; });
  let bogWeather = 0;

  for (const e of v.cargoLog || []) {
    if (e.type === 'SAIL') {
      const dur = e.bogEndH - e.t0;
      if (e.bogM3 > 0 && dur > 0) {
        let inside = 0;
        eachSlot(e.t0, e.bogEndH, H, (i, h) => { const m3 = e.bogM3 * (h / dur); bog[i] += m3; inside += m3; });
        bogWeather += e.bogWeatherM3 * (inside / e.bogM3);
      }
      let t = e.t0;
      if (e.delayH > 0) { mark(t, t + e.delayH, 'W'); t += e.delayH; }
      const pts = e.track;
      for (let k = 0; k < pts.length; k++) {
        const p = pts[k];
        if (p.mode === 'SHELTER') { const from = Math.max(t, p.heldH > 0 ? p.tH - p.heldH : t); mark(t, from, 'N'); mark(from, p.tH, 'S'); t = Math.max(t, p.tH); }
        else {
          // titik track = awal slot; berlaku sampai titik berikutnya (shelter memotong mundur sebesar heldH)
          const nx = pts[k + 1];
          const until = Math.min(e.t1, nx ? (nx.mode === 'SHELTER' && nx.heldH > 0 ? nx.tH - nx.heldH : nx.tH) : e.t1);
          const code = p.zone === 'Z4' ? 'C' : MODE_CODE[p.mode] || (e.rerouted ? 'E' : 'N');
          if (until > t) { mark(t, until, code); t = until; }
        }
        const s = Math.floor(p.tH / SLOT_H);
        if (s < n && p.hs != null) hs[s] = Math.max(hs[s] ?? 0, +Number(p.hs).toFixed(1));
      }
      if (e.t1 > t) mark(t, e.t1, 'N');
    } else if (e.type === 'HOLD') {
      eachSlot(e.t0, e.t1, H, (i, h) => { const m3 = (e.bogM3 * h) / (e.t1 - e.t0); bog[i] += m3; if (e.weather) bogWeather += m3; });
    } else {
      // Volume sudah dibatasi sampai akhir horizon oleh simulator → bagi rata sepanjang jam transfer di dalam horizon
      const arr = e.type === 'LOAD' ? load : unload;
      const total = e.spans.reduce((a, [x, y]) => a + Math.max(0, Math.min(y, H) - x), 0);
      if (total > 0) for (const [x, y] of e.spans) { eachSlot(x, y, H, (i, h) => { arr[i] += e.m3 * (h / total); }); mark(x, y, e.type === 'LOAD' ? 'L' : 'U'); }
      else arr[Math.min(n - 1, Math.max(0, Math.floor(e.spans[0][0] / SLOT_H)))] += e.m3;
    }
  }
  const SEG = { QUEUE: 'Q', IDLE: 'I', MAINTENANCE: 'D' };
  for (const s of v.segments || []) {
    if (SEG[s.type]) mark(s.startH, s.endH, SEG[s.type]);
    if (s.type === 'PORT') {
      // jam sandar di luar transfer (tunggu cuaca, connect, dokumen, lepas)
      let t = s.startH;
      for (const x of (s.milestones || []).filter((y) => y.code === 'CARGO_TRANSFER')) { if (x.startH > t) mark(t, x.startH, 'P'); t = Math.max(t, x.endH); }
      if (s.endH > t) mark(t, s.endH, 'P');
    }
  }

  for (const e of v.idleLog || []) if (PORT_WEATHER.has(e.code)) eachSlot(e.startH, e.endH, H, (i, h) => { hours[i].A = (hours[i].A || 0) + h; hours[i].P = Math.max(0, (hours[i].P || 0) - h); });

  const level = new Array(n);
  let cur = 0, state = '';
  for (let i = 0; i < n; i++) {
    cur += load[i] - unload[i] - bog[i];
    level[i] = Math.round(cur);
    const top = Object.entries(hours[i]).sort((a, b) => b[1] - a[1])[0];
    state += top ? top[0] : '-';
  }
  const sum = (a) => a.reduce((x, y) => x + y, 0);
  const totBog = sum(bog);
  return {
    unit: v.name, kind: v.kind || null, capacityM3: Math.round(v.cap), maxM3: Math.round(v.loadM3), heelM3: Math.round(v.heelOnboard), borPctDay: +(v.borDay * 100).toFixed(4),
    level, bog: Array.from(bog, (x) => +x.toFixed(2)), hs, state,
    totals: { loadedM3: Math.round(sum(load)), unloadedM3: Math.round(sum(unload)), bogM3: +totBog.toFixed(1), bogWeatherM3: +bogWeather.toFixed(1), endM3: Math.round(cur) },
  };
}

/** Deret muatan semua kapal (mother, feeder, atau tiap unit armada). level = isi pada AKHIR slot; bog = susut selama slot. */
function buildCargoSeries(vessels, H) {
  return { stepH: SLOT_H, units: vessels.map((v) => unitSeries(v, H)) };
}

module.exports = { recordSail, recordTransfer, recordHold, buildCargoSeries, SLOT_H, CODES };
