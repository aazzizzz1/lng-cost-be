'use strict';
/**
 * Serah-terima desain Layer 1 → Layer 2.
 *
 * Satu baris hasil engine Layer 1 memuat rancangan lengkap: urutan kunjungan milk-run, pembagian lokasi per kapal, hub + mother +
 * feeder, geometri leg, dan storage per lokasi yang biayanya dihitung. Layer 2 menguji rancangan ITU terhadap cuaca, bukan rancangan
 * bawaan lain (mis. feeder 35% kapasitas mother, atau tangki minimum 10.000 m³ dari konfigurasi terminal).
 */
const cleanName = (n) => String(n ?? '').replace(/^\s*\d+x\s+/i, '').replace(/^\s*\[K\d+\]\s*/i, '').replace(/\s*\((?:Armada Kembar|M|F\d+)\)\s*$/i, '').trim();

/** Urutan lokasi yang dikunjungi dari titik `start`, menurut leg rute engine. */
function visitOrder(routeLegs, start) {
  const seen = [];
  for (const l of routeLegs || []) for (const n of [l?.origin, l?.dest]) if (n && n !== start && !seen.includes(n)) seen.push(n);
  return seen;
}

const storageOf = (row, prefix = '') => {
  const m = row[`${prefix}storage_per_location`] || row[`${prefix}storage_per_loc`] || {};
  return Object.fromEntries(Object.entries(m).filter(([, v]) => Number(v) > 0).map(([k, v]) => [k, Math.round(Number(v))]));
};

/** Leg "asal|tujuan" → { nm, waypoints } dari seluruh kapal pada baris ini (arah balik diturunkan). */
function legsOf(row) {
  const legs = {};
  for (const [key, list] of Object.entries(row)) {
    if (!/^(?:(?:M|F\d+|V\d+)_)?routeLegs$/.test(key) || !Array.isArray(list)) continue;
    for (const l of list) {
      if (!l?.origin || !l?.dest || !Number.isFinite(l.dist)) continue;
      const w = Array.isArray(l.waypoints) && l.waypoints.length > 1 ? l.waypoints : null;
      const put = (k, wp) => { if (!legs[k] || (!legs[k].waypoints && wp)) legs[k] = { nm: l.dist, ...(wp ? { waypoints: wp } : {}) }; };
      put(`${l.origin}|${l.dest}`, w); put(`${l.dest}|${l.origin}`, w ? [...w].reverse() : null);
    }
  }
  return legs;
}

/** Kinerja rancangan menurut simulasi tangki Layer 1 (tanpa cuaca 3 jam) — pembanding langsung untuk hasil Layer 2. */
function l1Performance(row) {
  const num = (v) => (v == null || !Number.isFinite(Number(v)) ? null : +Number(v).toFixed(2));
  const sites = (row.nodeServiceLevels || []).filter((x) => x.serviceLevelEnergyPct != null).map((x) => Number(x.serviceLevelEnergyPct)).filter(Number.isFinite);
  return { serviceLevelPct: num(row.service_level_energy_pct), minSitePct: sites.length ? num(Math.min(...sites)) : null, rtdDays: num(row.RTD ?? row['RTD (days)'] ?? row.portStaySummary?.rtdDays), utilizationPct: num(row.Utilitasi_Factor_LNGC) };
}

/**
 * @returns {object|null} { topology, l1: kinerja Layer 1, storageM3ByLoc, order?, partitions?: [{vessel, stops}], hub?: {location, mother, storageM3, feeders: [{vessel, spokes}]} }
 *   `legs` tidak enumerable (geometri rute besar, tidak ikut respons JSON).
 */
function designOf(row, topology, terminal) {
  if (!row) return null;
  const d = { topology, l1: l1Performance(row), storageM3ByLoc: storageOf(row) };
  if (topology === 'hub-spoke' && row['M_Nama Kapal']) {
    const hub = row['Skenario Hub'] || row.Hub;
    const feeders = [];
    for (let i = 1; row[`F${i}_Nama Kapal`]; i++) {
      const spokes = visitOrder(row[`F${i}_routeLegs`], hub);
      feeders.push({ vessel: cleanName(row[`F${i}_Nama Kapal`]), spokes: spokes.length ? spokes : String(row[`F${i}_Spokes`] || '').split(', ').filter(Boolean) });
      Object.assign(d.storageM3ByLoc, storageOf(row, `F${i}_`));
    }
    const storageM3 = Number(row.selected_storage) || Number(row['selected_storage Total']) || d.storageM3ByLoc[hub] || 0;
    if (storageM3 > 0) d.storageM3ByLoc[hub] = Math.round(storageM3);
    d.hub = { location: hub, mother: cleanName(row['M_Nama Kapal']), storageM3: Math.round(storageM3), feeders };
  } else if (row['V1_Nama Kapal']) {
    d.partitions = [];
    for (let i = 1; row[`V${i}_Nama Kapal`]; i++) {
      const stops = visitOrder(row[`V${i}_routeLegs`], terminal);
      d.partitions.push({ vessel: cleanName(row[`V${i}_Nama Kapal`]), stops: stops.length ? stops : String(row[`V${i}_Spokes`] || '').split(', ').filter(Boolean) });
    }
    d.order = [...new Set(d.partitions.flatMap((p) => p.stops))];
  } else d.order = visitOrder(row.routeLegs, terminal);
  Object.defineProperty(d, 'legs', { value: legsOf(row), enumerable: false });
  return d;
}

/** Nama kandidat Layer 2 = armada yang benar-benar dirancang: mother (hub-spoke), kapal tunggal/kembar, atau "A + B" bila campuran. */
function candidateName(design, fallback) {
  if (design?.hub?.mother) return design.hub.mother;
  if (design?.partitions?.length) return [...new Set(design.partitions.map((p) => p.vessel))].join(' + ');
  return cleanName(fallback);
}

/**
 * Nama kandidat bila Layer 1 diminta menyimpan lebih dari 20 rancangan: hub-spoke dibedakan menurut hub dan feeder, bukan hanya mother.
 * Tanpa " + " dan " -> " karena keduanya dipakai sebagai pemisah armada.
 */
function designName(design, fallback) {
  const name = candidateName(design, fallback);
  if (!design?.hub?.location) return name;
  return `${name} | hub ${design.hub.location} | feeder ${design.hub.feeders.map((f) => f.vessel).join(' & ')}`;
}

/** Semua nama kapal yang dipakai satu rancangan (untuk memuat spesifikasi & batas cuaca dari database). */
const vesselsOf = (design) => [...new Set([design?.hub?.mother, ...(design?.hub?.feeders || []).map((f) => f.vessel), ...(design?.partitions || []).map((p) => p.vessel)].filter(Boolean))];

module.exports = { designOf, candidateName, designName, vesselsOf, visitOrder };
