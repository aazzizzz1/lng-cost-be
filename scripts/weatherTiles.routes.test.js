'use strict';

const { test } = require('node:test');
const assert = require('node:assert/strict');
const express = require('express');

const servicePath = require.resolve('../services/weatherGridService');
const rendered = [];
require.cache[servicePath] = {
  id: servicePath,
  filename: servicePath,
  loaded: true,
  exports: {
    LAYERS: ['wave', 'wind'],
    renderTile: async (...args) => {
      rendered.push(args);
      return { png: Buffer.from('tile') };
    },
  },
};
const router = require('../routes/weatherTiles.routes');

test('tile routes accept map zooms and reject invalid coordinates', async (t) => {
  const app = express();
  app.use('/api/weather-tiles', router);
  const server = app.listen(0, '127.0.0.1');
  await new Promise((resolve) => server.once('listening', resolve));
  t.after(() => new Promise((resolve, reject) => server.close((error) => error ? reject(error) : resolve())));
  const base = `http://127.0.0.1:${server.address().port}/api/weather-tiles`;
  const ts = '2026-05-21T21:00:00Z';

  for (const [layer, z, x, y] of [
    ['wave', 12, 3114, 1818],
    ['wave', 13, 6228, 3636],
    ['wind', 13, 6228, 3636],
    ['wave', 19, 398592, 232704],
    ['wind', 19, 398592, 232704],
  ]) {
    const response = await fetch(`${base}/${layer}/${ts}/${z}/${x}/${y}.png`);
    assert.equal(response.status, 200);
    assert.match(response.headers.get('content-type'), /^image\/png/);
    assert.deepEqual(rendered.at(-1), [layer, ts, z, x, y]);
  }

  for (const path of [
    `wave/${ts}/20/0/0.png`,
    `wave/${ts}/13/8192/0.png`,
    `wave/${ts}/13/0/-1.png`,
    `wave/2026-05-21T22:00:00Z/13/0/0.png`,
    `invalid/${ts}/13/0/0.png`,
  ]) {
    assert.equal((await fetch(`${base}/${path}`)).status, 400, path);
  }

  const preview = await (await fetch(`${base}/preview`)).text();
  assert.match(preview, /maxZoom:19,maxNativeZoom:12/);
});
