'use strict';
/**
 * Simpan hasil lengkap Layer 1–2/3 (respons /supplychain/layers/2|3|all) ke file agar dapat dimuat ulang setelah refresh
 * halaman, "Load RunKey", atau restart server. Tabel SupplyChainRun hanya menyimpan run engine (cuaca Layer 1).
 *
 * data/layer_results/<runId>.json.gz + index.json { [runKey engine]: runId }. Maks MAX_FILES hasil terbaru.
 */
const fs = require('fs');
const path = require('path');
const zlib = require('zlib');
const { promisify } = require('util');

const gzip = promisify(zlib.gzip), gunzip = promisify(zlib.gunzip);
const DEFAULT_DIR = path.join(__dirname, '..', '..', 'data', 'layer_results');
const MAX_FILES = 30;
const VALID = /^[A-Za-z0-9_-]{1,128}$/;

function createStore(dir = DEFAULT_DIR, maxFiles = MAX_FILES) {
  const fileOf = (id) => path.join(dir, `${id}.json.gz`);
  const indexFile = path.join(dir, 'index.json');
  const readIndex = () => { try { return JSON.parse(fs.readFileSync(indexFile, 'utf8')); } catch { return {}; } };

  async function save(result) {
    if (!VALID.test(result?.runId || '')) throw new Error('runId tidak valid');
    const json = JSON.stringify({ ...result, savedAt: new Date().toISOString() });
    const buf = await gzip(json);
    fs.mkdirSync(dir, { recursive: true });
    const tmp = `${fileOf(result.runId)}.tmp`;
    await fs.promises.writeFile(tmp, buf);
    fs.renameSync(tmp, fileOf(result.runId)); // atomik: pembaca tidak pernah melihat file setengah jadi

    // Bagian indeks sinkron agar dua job yang selesai bersamaan tidak saling menimpa
    const files = fs.readdirSync(dir).filter((f) => f.endsWith('.json.gz'))
      .map((f) => ({ f, t: fs.statSync(path.join(dir, f)).mtimeMs })).sort((a, b) => b.t - a.t);
    const evicted = files.slice(maxFiles).map(({ f }) => f.replace(/\.json\.gz$/, ''));
    for (const id of evicted) fs.unlinkSync(fileOf(id));
    const kept = new Set(files.slice(0, maxFiles).map(({ f }) => f.replace(/\.json\.gz$/, '')));
    const index = readIndex();
    for (const key of [result.layer1?.view?.runKey, result.layer2?.engine?.view?.runKey]) if (key) index[key] = result.runId;
    fs.writeFileSync(indexFile, JSON.stringify(Object.fromEntries(Object.entries(index).filter(([, id]) => kept.has(id)))));
    return evicted; // pemanggil menghapus rute 3 jam milik run ini dari database
  }

  /** @param {string} key runId layer atau runKey engine; null bila tidak ada */
  async function load(key) {
    if (!VALID.test(key || '')) return null;
    const index = readIndex();
    const id = Object.hasOwn(index, key) ? index[key] : key;
    let buf;
    try { buf = await fs.promises.readFile(fileOf(id)); } catch (e) { if (e.code === 'ENOENT') return null; throw e; }
    return JSON.parse((await gunzip(buf)).toString('utf8'));
  }
  return { save, load };
}

module.exports = { ...createStore(), createStore };
