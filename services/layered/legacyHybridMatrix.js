'use strict';
const { solvePartition, bits } = require('./optimizer');
const { evaluateRC } = require('./terminalModel');
const { demandBbtudOf } = require('./demandUnits');

const invalid = (message) => Object.assign(new Error(message), { statusCode: 400 });
const amount = (raw, label) => {
  if ((typeof raw !== 'number' && typeof raw !== 'string') || (typeof raw === 'string' && !raw.trim())) throw invalid(`${label} wajib diisi`);
  const value = Number(raw);
  if (!Number.isFinite(value) || value < 0) throw invalid(`${label} tidak valid`);
  return value;
};

function validateHybridMatrixInput(input, locations) {
  if (!input || input.enabled !== true) return null;
  if (locations.length < 2 || locations.length > 5) throw invalid('Matriks hybrid gabungan memerlukan 2–5 lokasi');
  if (input.sharedOriginConfirmed !== true) throw invalid('Konfirmasi desain fasilitas asal bersama wajib diisi');
  if (typeof input.source !== 'string' || !input.source.trim() || input.source.length > 1000) throw invalid('Sumber biaya fasilitas bersama wajib diisi');
  if (input.useForLayer2 === true && (!['SC0', 'SC1', 'SC2', 'SC-CUSTOM'].includes(input.sc) ||
      !/^MS[0-6]$/.test(input.level || '') || !/^RC-[1-4]$/.test(input.rc || ''))) {
    throw invalid('Pilih skenario, level MS dan RC untuk handoff matriks ke Layer 2');
  }
  const hubCosts = {};
  for (const name of locations) hubCosts[name] = amount(input.hubAnnualUsd?.[name], `Biaya fasilitas transfer hub ${name}`);
  return {
    capexUsd: amount(input.originCapexUsd, 'CAPEX fasilitas asal bersama'),
    opexUsdYr: amount(input.originOpexUsdYr, 'OPEX fasilitas asal bersama'),
    source: input.source.trim(), hubCosts,
  };
}

async function buildLegacyHybridMatrix({ config, body, scenarios, levels, rcDefs, years, runSubset, siteCosts, vessels, rcEvaluator = evaluateRC }) {
  const names = body.locations, n = names.length, all = (1 << n) - 1;
  const vesselByName = new Map(vessels.map((v) => [v.name, v]));
  const totalEnergy = names.reduce((s, name) => s + demandBbtudOf(body, name), 0) * 1000 * 365;
  const matrix = [], scenarioStats = [];
  for (const scenario of scenarios) {
    const subsets = new Map();
    let runs = 0, missingVesselData = 0;
    const skipped = [];
    for (let mask = 1; mask <= all; mask++) {
      const members = bits(mask, n).map((i) => names[i]);
      const options = [];
      for (const mode of members.length === 1 ? ['milk-run'] : ['milk-run', 'hub-spoke']) {
        const output = await runSubset(scenario.id, mode, members);
        runs++;
        if (output.status !== 200) {
          if (output.status === 422) {
            skipped.push({ locations: members, mode, reason: output.body?.error || output.body?.detail || 'Engine tidak menemukan kandidat' });
            continue;
          }
          throw Object.assign(new Error(`Gagal menghitung subset ${members.join(', ')} (${scenario.id}, ${mode}): ${output.body?.error || `HTTP ${output.status}`}`), { statusCode: output.status });
        }
        for (const row of output.rows) {
          const hub = mode === 'hub-spoke' ? row['Skenario Hub'] : null;
          const main = mode === 'hub-spoke' ? row['M_Nama Kapal'] : row['Nama Kapal'];
          const feeder = mode === 'hub-spoke' ? row['F1_Nama Kapal'] : null;
          const mainV = vesselByName.get(main), feederV = feeder ? vesselByName.get(feeder) : null;
          if (!mainV || !(mainV.draft > 0) || !(mainV.capacityM3 > 0) ||
              (mode === 'hub-spoke' && (!members.includes(hub) || !feederV || !(feederV.draft > 0) || !(feederV.capacityM3 > 0)))) {
            missingVesselData++;
            continue;
          }
          const capex = amount(row['System CAPEX (USD)'] ?? row['Total CAPEX (USD)'], 'CAPEX engine');
          const opex = amount(row['System OPEX (USD/year)'] ?? row['Total OPEX (USD/year)'], 'OPEX engine');
          const receivingCapex = amount(row['Receiving CAPEX (USD)'], 'CAPEX penerima engine');
          const receivingOpex = amount(row['Receiving OPEX (USD/year)'], 'OPEX penerima engine');
          const originCapex = amount(row['Origin CAPEX (USD)'], 'CAPEX asal engine');
          const originOpex = amount(row['Origin OPEX (USD/year)'], 'OPEX asal engine');
          const netCapex = capex - receivingCapex - originCapex, netOpex = opex - receivingOpex - originOpex;
          if (netCapex < -0.01 || netOpex < -0.01) throw new Error('Komponen biaya engine tidak dapat direkonsiliasi');
          options.push({ members, mode: members.length === 1 ? 'point-to-point' : mode, hub, mainV, feederV,
            netCapex, netOpex, netAnnual: netCapex / years + netOpex, hubAnnual: hub ? config.hubCosts[hub] : 0,
            route: row.Rute || row.M_Rute || null,
            mainRouteNodes: mode === 'hub-spoke' ? row.M_routeNodes : row.routeNodes,
            feederRouteNodes: mode === 'hub-spoke' ? row.F1_routeNodes : null });
        }
      }
      subsets.set(mask, options);
    }
    const rcMemo = new Map();
    for (const level of levels) for (const rc of rcDefs) {
      const solution = solvePartition(n, (mask) => {
        let best = null;
        for (const option of subsets.get(mask)) {
          let annual = option.netAnnual + option.hubAnnual, receivingCapex = 0, receivingOpex = 0, feasible = true;
          const details = [];
          for (const name of option.members) {
            const vessel = option.hub && name !== option.hub ? option.feederV : option.mainV;
            const cacheKey = JSON.stringify([name, vessel.name, level.id, rc.id, option.hub === name ? mask : 0]);
            if (!rcMemo.has(cacheKey)) {
              const info = siteCosts.get(name);
              const dailyM3 = option.hub === name ? option.members.reduce((sum, member) => sum + siteCosts.get(member).dailyM3, 0) : info.dailyM3;
              rcMemo.set(cacheKey, rcEvaluator({
                site: { level: level.id, profile: null }, vessel, dailyM3, demandMmscfd: info.mmscfd,
                rc, orfCapexUsd: info.orfDetail.orfMeteringUsd, orfDetail: info.orfDetail,
                analysisYear: body.params?.analysis_year, inflationRate: body.params?.inflation_rate,
              }));
            }
            const terminal = rcMemo.get(cacheKey);
            if (!terminal.feasible) { feasible = false; break; }
            if (![terminal.annualUsd, terminal.capexUsd, terminal.opexUsdYr].every(Number.isFinite)) throw new Error(`Biaya RC tidak valid untuk ${name}`);
            annual += terminal.annualUsd; receivingCapex += terminal.capexUsd; receivingOpex += terminal.opexUsdYr;
            details.push({ location: name, vessel: vessel.name, rc: rc.id, rcName: terminal.name, level: level.id,
              storageM3: terminal.storageM3, requiredLengthM: terminal.requiredLengthM, items: terminal.items,
              fsruAssetName: terminal.fsruAssetName || null, fsuName: terminal.fsuName || null,
              fsruCostMode: terminal.fsruCostMode || null, fsruCostAlternatives: terminal.fsruCostAlternatives || [],
              capexUsd: terminal.capexUsd, opexUsdYr: terminal.opexUsdYr, annualUsd: terminal.annualUsd });
          }
          if (feasible && (!best || annual < best.cost)) best = { cost: annual, option, receivingCapex, receivingOpex, details };
        }
        return best;
      });
      if (!Number.isFinite(solution.cost)) {
        matrix.push({ sc: scenario.id, level: level.id, rc: rc.id, feasible: false });
        continue;
      }
      const originAnnual = config.capexUsd / years + config.opexUsdYr;
      const totalAnnual = solution.cost + originAnnual;
      matrix.push({
        sc: scenario.id, level: level.id, rc: rc.id, feasible: true, topology: 'hybrid',
        totalAnnualUsd: totalAnnual, costUsdMmbtu: totalAnnual / totalEnergy, originAnnualUsd: originAnnual,
        terminalCapexUsd: solution.parts.reduce((sum, p) => sum + p.info.receivingCapex, 0),
        terminalOpexUsdYr: solution.parts.reduce((sum, p) => sum + p.info.receivingOpex, 0),
        clusters: solution.parts.map(({ info }) => ({
          mode: info.option.mode, stops: info.option.members, hub: info.option.hub, mainVessel: info.option.mainV.name,
          feederVessel: info.option.feederV?.name || null, route: info.option.route,
          mainRouteNodes: info.option.mainRouteNodes, feederRouteNodes: info.option.feederRouteNodes,
          engineNetAnnualUsd: info.option.netAnnual, engineNetCapexUsd: info.option.netCapex,
          engineNetOpexUsdYr: info.option.netOpex, hubTransferAnnualUsd: info.option.hubAnnual, receiving: info.details,
        })),
        rcRiskApplied: false, sharedOriginRiskApplied: false,
      });
    }
    scenarioStats.push({ sc: scenario.id, engineRuns: runs, missingVesselData, skipped });
  }
  return { matrix, scenarioStats, source: config.source, originCapexUsd: config.capexUsd, originOpexUsdYr: config.opexUsdYr };
}

function matrixCandidateForLayer2(matrix, selection, scope) {
  if (!matrix || !scope?.terminal || !Array.isArray(scope.stops)) {
    throw Object.assign(new Error('Matriks hybrid atau terminal asal tidak tersedia untuk handoff'), { statusCode: 422 });
  }
  const cell = matrix.matrix.find((m) => m.sc === selection.sc && m.level === selection.level && m.rc === selection.rc);
  if (!cell?.feasible) throw Object.assign(new Error('Sel matriks hybrid yang dipilih tidak ada atau tidak layak'), { statusCode: 422 });
  const byName = new Map(scope.stops.map((stop) => [stop.name, stop]));
  const seen = new Set();
  const toLeg = (nodes, origin, destinations, vessel) => {
    if (!Array.isArray(nodes) || nodes.length !== destinations.length + 2 || nodes[0] !== origin || nodes[nodes.length - 1] !== origin ||
        new Set(nodes.slice(1, -1)).size !== destinations.length || nodes.slice(1, -1).some((name) => !destinations.includes(name))) {
      throw Object.assign(new Error('Urutan rute kandidat matriks tidak lengkap; jalankan ulang Layer 1'), { statusCode: 422 });
    }
    return { from: origin === scope.terminal.name ? scope.terminal.id : byName.get(origin).id,
      to: nodes.slice(1, -1).map((name) => byName.get(name).id), vessel };
  };
  const clusters = cell.clusters.map((cluster) => {
    if (new Set(cluster.stops).size !== cluster.stops.length || cluster.stops.some((name) => !byName.has(name) || seen.has(name))) throw new Error('Partisi matriks mengandung lokasi hilang atau duplikat');
    cluster.stops.forEach((name) => seen.add(name));
    const legs = cluster.hub
      ? [toLeg(cluster.mainRouteNodes, scope.terminal.name, [cluster.hub], cluster.mainVessel),
        toLeg(cluster.feederRouteNodes, cluster.hub, cluster.stops.filter((name) => name !== cluster.hub), cluster.feederVessel)]
      : [toLeg(cluster.mainRouteNodes, scope.terminal.name, cluster.stops, cluster.mainVessel)];
    const terminals = cluster.receiving.map((r) => {
      if (!byName.has(r.location) || !(r.storageM3 > 0)) throw new Error(`Storage RC tidak valid untuk ${r.location}`);
      return { ...r, stop: r.location, stopId: byName.get(r.location).id };
    });
    if (terminals.length !== cluster.stops.length || new Set(terminals.map((t) => t.stop)).size !== cluster.stops.length ||
        terminals.some((t) => !cluster.stops.includes(t.stop))) throw new Error('Terminal kandidat matriks tidak lengkap');
    return {
      mode: cluster.hub ? 'hub-and-spoke' : cluster.mode, stops: cluster.stops, stopIds: cluster.stops.map((name) => byName.get(name).id),
      hub: cluster.hub, vessel: cluster.feederVessel ? `${cluster.mainVessel} -> ${cluster.feederVessel}` : cluster.mainVessel,
      legs, terminals, terminalUsd: terminals.reduce((sum, t) => sum + t.annualUsd, 0),
      engineNetAnnualUsd: cluster.engineNetAnnualUsd, engineNetCapexUsd: cluster.engineNetCapexUsd,
      engineNetOpexUsdYr: cluster.engineNetOpexUsdYr, hubTransferAnnualUsd: cluster.hubTransferAnnualUsd,
    };
  });
  if (seen.size !== scope.stops.length) throw new Error('Partisi matriks tidak mencakup semua tujuan');
  const capex = matrix.originCapexUsd + cell.terminalCapexUsd + cell.clusters.reduce((sum, c) => sum + c.engineNetCapexUsd, 0);
  const opex = matrix.originOpexUsdYr + cell.terminalOpexUsdYr + cell.clusters.reduce((sum, c) => sum + c.engineNetOpexUsdYr + c.hubTransferAnnualUsd, 0);
  return {
    rank: 1, primaryVessel: `Matriks ${cell.sc} / ${cell.level} / ${cell.rc}`, annualUsd: cell.totalAnnualUsd,
    capexUsd: capex, opexUsdYr: opex, lcosUsdPerMmbtu: cell.costUsdMmbtu, clusters,
    matrixSelection: { sc: cell.sc, level: cell.level, rc: cell.rc, originAnnualUsd: cell.originAnnualUsd, source: matrix.source },
  };
}

module.exports = { validateHybridMatrixInput, buildLegacyHybridMatrix, matrixCandidateForLayer2 };
