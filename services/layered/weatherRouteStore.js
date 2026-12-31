'use strict';
/**
 * Rute Layer 2 per 3 jam di tabel SpatialRouteCache (tanpa perubahan skema; kolom waypoints = JSON).
 *
 *  1. Pelayaran (engineUsed 'layer2-3h'): satu baris per kapal × arah leg untuk satu run Layer 2.
 *     routeKey  L2|<runId>|<nominal|stress>|<kapal>|<asal>|<tujuan>
 *     waypoints { kind, startDate, fields, voyages: [{ u, s, endH, nm, nominalNm, rerouted, path?, points }] }
 *     `points` = posisi & cuaca kapal tiap slot 3 jam (urutan kolom di `fields`); `path` = rute hindar cuaca bila ada.
 *  2. Rute hindar cuaca A* (engineUsed 'layer2-wx'): geometri [[lat, lon], ...] untuk satu slot keberangkatan 3 jam,
 *     dipakai ulang oleh kapal/run lain dengan draft, kecepatan, batas Hs dan sumber cuaca yang sama.
 *
 * Pembaca Layer 1 wajib memakai LAYER1_ONLY agar rute ini tidak dianggap rute nominal.
 */
const VOYAGE = 'layer2-3h';
const DETOUR = 'layer2-wx';
const LAYER1_ONLY = Object.freeze({ engineUsed: { notIn: [VOYAGE, DETOUR] } });
const FIELDS = ['tH', 'lat', 'lon', 'sNm', 'hs', 'windKt', 'speedKt', 'zone', 'mode', 'src', 'heldH'];

const voyageKey = (runId, scenario, vessel, from, to) => ['L2', runId, scenario, vessel, from, to].join('|');
const sailSegments = (playback) => (playback?.vessels || []).flatMap((u, ui) => (u.segments || [])
  .map((seg, si) => ({ seg, ui, si })).filter(({ seg }) => seg.type === 'SAIL' && Array.isArray(seg.track)));

/** Simpan semua pelayaran satu kapal. @returns {Promise<number>} jumlah pelayaran tersimpan */
async function saveVoyages(prisma, { runId, scenario = 'nominal', vessel, draft, startDate, playback }) {
  const byLeg = new Map();
  for (const { seg, ui, si } of sailSegments(playback)) {
    const key = voyageKey(runId, scenario, vessel, seg.from, seg.to);
    if (!byLeg.has(key)) byLeg.set(key, { from: seg.from, to: seg.to, nm: seg.nominalNm, voyages: [] });
    byLeg.get(key).voyages.push({
      u: ui, s: si, startH: seg.startH, endH: seg.endH, nm: seg.nm, nominalNm: seg.nominalNm, rerouted: !!seg.weatherRerouted,
      ...(Array.isArray(seg.sailedWaypoints) ? { path: seg.sailedWaypoints } : {}),
      points: seg.track.map((p) => FIELDS.map((f) => p[f] ?? null)),
    });
  }
  const rows = [...byLeg].map(([routeKey, g]) => ({
    routeKey, origin: g.from, destination: g.to, vesselName: vessel, draft: Number(draft) || null, engineUsed: VOYAGE,
    distanceNm: Number(g.nm) || 0, waypoints: { kind: 'L2_3H', startDate, fields: FIELDS, voyages: g.voyages },
  }));
  for (const row of rows) await prisma.spatialRouteCache.upsert({ where: { routeKey: row.routeKey }, update: row, create: row });
  return rows.reduce((s, r) => s + r.waypoints.voyages.length, 0);
}

/** Salinan playback tanpa deret 3 jam (deretnya ada di database). */
function withoutTracks(playback) {
  if (!playback) return playback;
  return {
    ...playback,
    vessels: (playback.vessels || []).map((u) => ({ ...u, segments: (u.segments || []).map(({ track, sailedWaypoints, ...seg }) => seg) })),
  };
}

/** Pasang kembali deret 3 jam dari database ke playback yang sudah dilepas deretnya. */
async function attachVoyages(prisma, { runId, scenario = 'nominal', vessel, playback }) {
  if (!playback) return playback;
  const rows = await prisma.spatialRouteCache.findMany({
    where: { engineUsed: VOYAGE, vesselName: vessel, routeKey: { startsWith: voyageKey(runId, scenario, vessel, '', '').slice(0, -1) } },
  });
  const out = { ...playback, vessels: (playback.vessels || []).map((u) => ({ ...u, segments: [...(u.segments || [])] })) };
  for (const { waypoints: w } of rows) {
    for (const v of w?.voyages || []) {
      const segs = out.vessels[v.u]?.segments;
      if (!segs?.[v.s]) continue;
      const track = v.points.map((p) => Object.fromEntries(w.fields.map((f, i) => [f, p[i]]).filter(([, x]) => x != null)));
      segs[v.s] = { ...segs[v.s], track, ...(v.path ? { sailedWaypoints: v.path } : {}) };
    }
  }
  return out;
}

const removeRuns = (prisma, runIds) => (runIds.length
  ? prisma.spatialRouteCache.deleteMany({ where: { engineUsed: VOYAGE, OR: runIds.map((id) => ({ routeKey: { startsWith: `L2|${id}|` } })) } })
  : Promise.resolve({ count: 0 }));

/** Kunci rute hindar cuaca untuk satu slot keberangkatan 3 jam. */
const detourKey = ({ from, to, draft, speedKt, bathyEngine, bottomTypeInner, bottomTypeOuter, hsAvoid, hsWarn, slotIso, source }) =>
  ['L2WX', from, to, `d=${Number(draft).toFixed(2)}`, `v=${Number(speedKt).toFixed(1)}`, bathyEngine || 'gebco',
    `${bottomTypeInner || 'mud'}/${bottomTypeOuter || 'mud'}`, `hs=${Number(hsAvoid).toFixed(2)}/${Number(hsWarn).toFixed(2)}`, slotIso, source].join('|');

async function loadDetour(prisma, key) {
  const r = await prisma.spatialRouteCache.findUnique({ where: { routeKey: key } });
  if (!r || !Array.isArray(r.waypoints) || r.waypoints.length < 2) return null;
  return { waypoints: r.waypoints, nm: r.distanceNm };
}

async function saveDetour(prisma, key, { from, to, vessel, draft, nm, waypoints, minDepth, maxDepth, safeDepth }) {
  const row = {
    routeKey: key, origin: from, destination: to, vesselName: vessel, draft: Number(draft), engineUsed: DETOUR, distanceNm: nm, waypoints,
    ...(Number.isFinite(minDepth) ? { minDepth } : {}), ...(Number.isFinite(maxDepth) ? { maxDepth } : {}), ...(Number.isFinite(safeDepth) ? { safeDepth } : {}),
  };
  await prisma.spatialRouteCache.upsert({ where: { routeKey: key }, update: row, create: row });
}

module.exports = { VOYAGE, DETOUR, LAYER1_ONLY, saveVoyages, withoutTracks, attachVoyages, removeRuns, detourKey, loadDetour, saveDetour };
