'use strict';
// Smoke test for the 3-layer mode on top of the legacy engine: node scripts/smokeSupplyLayers.js [1|2|3]
const { runLayers } = require('../services/supplychainLayers');
const assert = require('node:assert/strict');
const prisma = require('../config/db');

(async () => {
  const upTo = Number(process.argv[2]) || 1;
  const body = {
    terminal: 'Badak NGL Bontang', locations: ['PLTMG Alor', 'MPP Jeranjang (Lombok Peaker)'], method: 'milk-run', numVessels: 1, base_year: 2022,
    layer2FuelUsdPerTon: 777,
    demand: { 'PLTMG Alor': 2, 'MPP Jeranjang (Lombok Peaker)': 1.5 },
    params: { harga_bbm: 543, harga_lng: 350, scf_lng: 0.13, scf_mgo: 0.18, loading_hour: 12, maintenance_days: 10, unpumpable_pct: 0.05, bog_pct: 0.0015, filling_pct: 0.98, gross_storage_pct: 1.1, analysis_year: 2024, inflation_rate: 0.05, Penyaluran: 20, heating_value: 1050 },
  };
  const topologyArg = process.argv.find((arg) => arg.startsWith('--topology='));
  if (topologyArg) body.topologyMode = topologyArg.slice('--topology='.length);
  const t = Date.now();
  await assert.rejects(runLayers(2, { runId: 'missing-layered-run-for-smoke-test' }), (error) => error.statusCode === 409);
  let r;
  if (process.argv.includes('--sequential') && upTo >= 2) {
    const first = await runLayers(1, body);
    const second = await runLayers(2, { runId: first.runId });
    assert.deepEqual(second.layersExecuted, [2]);
    r = upTo >= 3 ? await runLayers(3, { runId: first.runId }) : second;
    if (upTo >= 3) assert.deepEqual(r.layersExecuted, [3]);
    assert.deepEqual(r.layer1.layeredHybrid, first.layer1.layeredHybrid);
  } else r = await runLayers(upTo, body);
  const l = r.layer1;
  console.log('ms', Date.now() - t, 'layers', r.layersExecuted);
  console.log('hybrid', JSON.stringify(l.criticalPoints.cp1_scenario.hybrid));
  console.log(l.criticalPoints.cp1_scenario.scenarios.map((s) => [s.sc, s.topology, s.error || `${s.top[0].vessel} ${s.top[0].costUsdMmbtu.toFixed(3)}`].join('|')));
  console.log('shortlist', l.shortlist.map((s) => s.vessel), 'matrix', l.matrix.length, 'flips', JSON.stringify(l.criticalPoints.cp3_receiving.rcFlips));
  console.log(l.matrix.filter((m) => m.sc === 'SC0' && m.feasible).slice(0, 8).map((m) => `${m.level} ${m.rc} ${m.costUsdMmbtu.toFixed(3)}`));
  if (!body.topologyMode || body.topologyMode === 'hybrid') assert.ok(l.layeredHybrid?.shortlist.length, 'Hybrid Layer 1 shortlist is required');
  let vessels = [];
  if (r.layer2) {
    console.log('L2 engine', r.layer2.engine.scenario, r.layer2.engine.ranking.slice(0, 3).map((x) => `${x.vessel} ${x.costUsdMmbtu.toFixed(3)} ${x.speedKnot}`), 'tom keys', Object.keys(r.layer2.tomInventory));
    const legs = r.layer2.tomInventory.candidates.flatMap((c) => c.clusters.flatMap((cl) => cl.legs));
    const segments = legs.flatMap((leg) => leg.segments);
    vessels = await prisma.vessel.findMany({ where: { name: { in: [...new Set(legs.map((l) => l.vessel))] } }, include: { operatingParam: true } });
    assert.equal(r.layer2.tomInventory.operationalReadiness.status, 'UNKNOWN');
    for (const candidate of r.layer2.tomInventory.candidates) {
      if (l.layeredHybrid) {
        const passed = r.layer2.engine.passedVessels;
        if (passed?.length) {
          assert.ok(passed.includes(candidate.primaryVessel), 'Layer 2 candidate must pass the Layer 1 engine re-run');
          continue;
        }
        const source = l.layeredHybrid.shortlist.find((item) => item.primaryVessel === candidate.primaryVessel);
        assert.ok(source, 'Layer 2 candidate must come from Layer 1 hybrid shortlist');
        const legsOf = (clusters) => clusters.flatMap((cluster) => cluster.legs.map((leg) => ({ vessel: leg.vessel, from: leg.from, to: leg.to })));
        assert.deepEqual(legsOf(candidate.clusters), legsOf(source.clusters));
      } else {
        assert.equal(r.layer2.tomInventory.method.topologyMode, body.topologyMode);
        const expectedMode = body.topologyMode === 'hub-spoke' ? 'hub-and-spoke' : body.topologyMode;
        assert.ok(candidate.clusters.every((cluster) => cluster.mode === expectedMode), `expected ${expectedMode} only`);
        assert.equal(candidate.clusters.length, body.topologyMode === 'point-to-point' ? body.locations.length : 1);
      }
    }
    assert.ok(segments.length, 'Layer 2 must return route segments');
    const inventories = r.layer2.tomInventory.candidates[0].clusters.flatMap((cluster) => cluster.inventory);
    assert.ok(inventories.length, 'Layer 2 must return inventory results');
    for (const inventory of inventories) {
      assert.equal(inventory.dailySeries.length, 365);
      assert.equal(Math.round(inventory.dailySeries.reduce((sum, day) => sum + day.acceptedM3, 0)), inventory.deliveredM3);
    }
    for (const candidate of r.layer2.tomInventory.candidates.slice(1)) {
      assert.ok(candidate.clusters.flatMap((cluster) => cluster.inventory).every((inventory) => !inventory.dailySeries));
    }
    for (const leg of legs) {
      const fuel = leg.fuelBreakdown;
      assert.ok(fuel && fuel.source === 'Vessel');
      const vessel = vessels.find((v) => v.name === leg.vessel);
      assert.ok(vessel);
      assert.equal(leg.operatingData?.vesselName ?? null, vessel.operatingParam?.vesselName ?? null);
      assert.equal(leg.operatingData?.sourceRow ?? null, vessel.operatingParam?.sourceRow ?? null);
      assert.equal(leg.operatingData?.maxTransferM3h ?? null, vessel.operatingParam?.maxTransferM3h ?? null);
      assert.equal(leg.operatingData?.ttwGhgGco2ePerMj ?? null, vessel.operatingParam?.ttwGhgGco2ePerMj ?? null);
      assert.equal(fuel.laden.rateTonPerDay, vessel.voyageTonPerDay);
      assert.equal(fuel.ballast.rateTonPerDay, vessel.ballastTonPerDay);
      assert.equal(fuel.berth.rateTonPerDay, vessel.berthTonPerDay);
      assert.equal(fuel.priceUsdPerTon, body.layer2FuelUsdPerTon);
      const annualFuel = fuel.laden.tonPerYear + fuel.ballast.tonPerYear + fuel.berth.tonPerYear;
      assert.ok(Math.abs(annualFuel - leg.fuelT) < 1e-7 * Math.max(1, leg.fuelT));
      assert.ok(Math.abs(annualFuel * fuel.priceUsdPerTon - leg.fuelUsd) < 1e-7 * Math.max(1, leg.fuelUsd));
      if (leg.segments.some((s) => s.fallback)) assert.equal(leg.weatherRisk.level, 'UNKNOWN');
      for (const s of leg.segments) {
        if (s.fallback) assert.ok(s.fallbackReason && !s.depthScreening);
        else {
          assert.ok(s.startConnector && s.endConnector && Number.isFinite(s.depthScreening?.minimumDepthM));
          assert.ok(s.depthScreening.marginM >= -1e-9);
        }
      }
    }
    console.log('L2 route screening segments', segments.length, 'fallback', segments.filter((s) => s.fallback).length, 'unchecked connectors', segments.filter((s) => !s.fallback && (!s.startConnector.withinNavigableGridCell || !s.endConnector.withinNavigableGridCell)).length);
  }
  const wp = (v) => { const row = v && ((v.tables || {}).milkRun || (v.tables || {}).system || (v.tables || {}).hubSpoke || [])[0]; return row ? Object.keys(row).filter((k) => /waypoints$/.test(k)).map((k) => `${k}:${row[k].length}`) : null; };
  console.log('L1 view', l.viewError || wp(l.view), 'berth/report keys', l.view && Object.keys(l.view.report || {}));
  if (r.layer2) console.log('L2 view', wp(r.layer2.engine.view));
  if (r.layer3) {
    assert.equal(r.layer3.operationalReadiness.status, 'UNKNOWN');
    const winnerL2 = r.layer2.tomInventory.candidates.find((candidate) => candidate.primaryVessel === r.layer3.selected.primaryVessel);
    assert.ok(winnerL2);
    for (let i = 0; i < r.layer3.selected.clusters.length; i++) {
      for (let j = 0; j < r.layer3.selected.clusters[i].inventory.length; j++) {
        const selected = r.layer3.selected.clusters[i].inventory[j];
        const source = winnerL2.clusters[i].inventory[j];
        assert.equal(selected.dailySeries.length, 365);
        assert.equal(Math.round(selected.dailySeries.reduce((sum, day) => sum + day.acceptedM3, 0)), source.deliveredM3);
        if (source.dailySeries) assert.deepEqual(selected.dailySeries, source.dailySeries);
      }
    }
    const fuel = r.layer3.selected.clusters.flatMap((c) => c.legs).reduce((sum, leg) => sum + leg.fuelT, 0);
    const sc2 = r.layer3.comparison.find((c) => c.label.startsWith('SC2 '));
    assert.ok(sc2);
    assert.equal(sc2.fuelT, Math.round(fuel));
    assert.ok(Math.abs(sc2.fuelUsd - fuel * body.layer2FuelUsdPerTon) < 1e-7 * Math.max(1, sc2.fuelUsd));
    assert.ok(Number.isFinite(sc2.emissions.shipCo2T));
    assert.equal(sc2.emissions.status, 'UNKNOWN');
    assert.equal(sc2.emissions.totalCo2eTYr, null);
    assert.equal(sc2.emissions.intensityGco2ePerMj, null);
    assert.equal(sc2.emissions.screeningSubtotalTco2eYr,
      sc2.emissions.shipCo2T + sc2.emissions.regasCo2eT + sc2.emissions.embodiedCo2eTYr);
    assert.equal(sc2.emissions.shipLegs.length, r.layer3.selected.clusters.flatMap((c) => c.legs).length);
    assert.ok(Math.abs(sc2.emissions.shipLegs.reduce((sum, leg) => sum + leg.shipCo2eT, 0) - sc2.emissions.shipCo2T) < 1e-7 * Math.max(1, sc2.emissions.shipCo2T));
    for (const leg of sc2.emissions.shipLegs) {
      const source = vessels.find((v) => v.name === leg.vessel)?.operatingParam;
      if (leg.factorSource === 'CATALOG_TTW_ASSUMED_LCV') assert.equal(leg.ttwGhgGco2ePerMj, source?.ttwGhgGco2ePerMj);
      else assert.ok(leg.fallbackReason);
    }
    console.log('L3 keys', Object.keys(r.layer3));
  }
  process.exit(0);
})().catch((e) => { console.error(e); process.exit(1); });
