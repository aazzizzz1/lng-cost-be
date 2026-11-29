'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const { simulateInventory } = require('../services/layered/layer2');
const { selectedInventory } = require('../services/layered/layer3');

const close = (actual, expected) => assert.ok(Math.abs(actual - expected) < 1e-8, `${actual} != ${expected}`);

test('daily series records the simulated stock balance, arrivals, refusal and boil-off', () => {
  const result = simulateInventory({
    stop: { id: 7, name: 'Test terminal' }, tank: 1000, dailyM3: 100,
    cargoM3: 1000, intervalDays: 2, delaysDays: [], rng: () => 0.5, bor: 0.01,
  });
  assert.equal(result.dailySeries.length, 365);
  const [first, second, arrival] = result.dailySeries;
  close(first.openingM3, 600);
  close(first.boilOffM3, 6);
  close(first.closingM3, 494);
  close(second.closingM3, 389.06);
  close(arrival.offeredM3, 1000);
  close(arrival.acceptedM3, 560.94);
  close(arrival.refusedM3, 439.06);
  close(arrival.closingM3, 840.5);
  for (const [index, day] of result.dailySeries.entries()) {
    if (index) close(day.openingM3, result.dailySeries[index - 1].closingM3);
    close(day.offeredM3, day.acceptedM3 + day.refusedM3);
    close(day.openingM3 + day.acceptedM3 - day.boilOffM3 - day.suppliedM3, day.closingM3);
    close(day.suppliedM3 + day.unmetM3, day.demandM3);
  }
  const sum = (field) => result.dailySeries.reduce((total, day) => total + day[field], 0);
  assert.equal(result.deliveredM3, Math.round(sum('acceptedM3')));
  assert.equal(result.refusedM3, Math.round(sum('refusedM3')));
  assert.equal(result.unmetM3, Math.round(sum('unmetM3')));
  assert.equal(result.stockoutDays, result.dailySeries.filter((day) => day.unmetM3 > 1e-9).length);
});

test('daily series exposes unmet demand rather than negative inventory', () => {
  const result = simulateInventory({
    stop: { id: 8, name: 'Shortage terminal' }, tank: 100, dailyM3: 100,
    cargoM3: 1, intervalDays: 400, delaysDays: [], rng: () => 0.5, bor: 0,
  });

  assert.equal(result.dailySeries[0].suppliedM3, 60);
  assert.equal(result.dailySeries[0].unmetM3, 40);
  assert.equal(result.dailySeries[0].closingM3, 0);
  assert.equal(result.stockoutDays, 365);
});

test('selected Layer 3 candidate restores its own exact daily series without exposing other candidates', () => {
  let randomCalls = 0;
  const inventory = simulateInventory({
    stop: { id: 8, name: 'Terminal' }, tank: 1000, dailyM3: 100,
    cargoM3: 150, intervalDays: 2, delaysDays: [-0.5, 0, 1], rng: () => { randomCalls++; return 0.8; }, bor: 0.01,
  });
  const original = inventory.dailySeries;
  const calls = randomCalls;
  delete inventory.dailySeries;
  assert.equal(JSON.stringify(inventory).includes('_restoreDailySeries'), false);
  const restored = selectedInventory([inventory])[0];
  assert.deepEqual(restored.dailySeries, original);
  assert.equal(randomCalls, calls);
  assert.equal(inventory.dailySeries, undefined);
  assert.throws(() => selectedInventory([{ stop: 'missing' }]), /Seri inventori kandidat terpilih tidak tersedia/);
});
