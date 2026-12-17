'use strict';
// Menyimpan ringkasan simulasi Layer 2 (VWRM / TOM / shelter / reroute) ke tabel "Layer2SimulationTelemetry".
// Bersifat best-effort: kegagalan DB tidak boleh menggagalkan hasil perhitungan.
const prisma = require('../../config/db');

const r2 = (x) => (Number.isFinite(x) ? +x.toFixed(2) : 0);

function buildTelemetry({ runKey, layer2, topologyMode, routingAlgorithm }) {
  const top = layer2?.candidates?.[0];
  if (!top?.outputs) return null;
  const o = top.outputs;
  const legs = top.clusters.flatMap((c) => c.legs);
  const tom = top.clusters.flatMap((c) => c.tom);
  return {
    runKey,
    primaryVessel: top.primaryVessel,
    topologyMode: topologyMode || layer2.method?.topologyMode || 'hybrid',
    routingAlgorithm: routingAlgorithm || 'permutation',
    actualSailingHoursYr: r2(o.actualSailingHoursYr),
    weatherDelayHoursYr: r2(o.weatherDelayHoursYr),
    shelterHoldHoursYr: r2(o.shelterHoldHoursYr),
    rerouteDetourNmYr: r2(o.rerouteDetourNmYr),
    berthWaitHoursYr: r2(o.berthWaitHoursYr),
    suspendHoursYr: r2(o.suspendHoursYr),
    disconnectAbortHoursYr: r2(o.disconnectAbortHoursYr),
    serviceLevelMin: o.serviceLevelMin,
    deliveryReliability: o.serviceLevelAvg,
    feasible: !!top.feasible,
    payload: {
      outputs: { ...o, toLayer3: undefined },
      weatherReroute: layer2.weatherReroute || null,
      legs: legs.map((l) => ({
        vessel: l.vessel, from: l.from, to: l.to, sizeClass: l.vwrm?.sizeClass || null, shelterHoldHours: l.shelterHoldHours, restrictedNm: l.restrictedNm,
        fuelWeatherFactor: l.fuelWeatherFactor, reroute: l.reroute, portOps: l.portOps, events: l.weatherEvents,
      })),
      tom: tom.map((t) => ({
        stop: t.stop, vessel: t.vessel, sizeClass: t.sizeClass, transferMode: t.transferMode, opN: t.opN, opM: t.opM, opT: t.opT, opAll: t.opAll, portCall: t.portCall,
        // TOM Rev.03.1
        tomVersion: t.tomVersion || 'legacy-NMT', tomMode: t.tomMode || null, lngcClass: t.lngcClass || null, tomProfile: t.tomProfile || null,
        blocked: !!t.blocked, blockedReason: t.blockedReason || null, cessationFrameShare: t.cessationFrameShare ?? null, assumedDataShare: t.assumedDataShare ?? null,
      })),
      serviceLevelTarget: o.serviceLevelTarget ?? null, horizonDays: o.horizonDays ?? null,
    },
  };
}

async function persistLayer2Telemetry(args, db = prisma) {
  const data = buildTelemetry(args);
  if (!data || !db.layer2SimulationTelemetry?.upsert) return null;
  try {
    await db.layer2SimulationTelemetry.upsert({ where: { runKey: data.runKey }, create: data, update: data });
    return data.runKey;
  } catch (error) {
    console.warn('[Layer 2] Telemetri tidak tersimpan:', error.message);
    return null;
  }
}

module.exports = { buildTelemetry, persistLayer2Telemetry };
