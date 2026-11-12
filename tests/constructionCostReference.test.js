const test = require('node:test');
const assert = require('node:assert/strict');

const dbPath = require.resolve('../config/db');
const rows = [
  { id: 1, projectId: 1, referenceProjectName: null, project: { name: 'Source', kategori: 'Auto-generated' } },
  { id: 2, projectId: 2, referenceProjectName: 'Original source', project: { name: 'Estimate', kategori: 'Manual' } },
  { id: 3, projectId: 3, referenceProjectName: null, project: { name: 'Estimate', kategori: 'Manual' } },
  { id: 4, projectId: 4, referenceProjectId: 4, referenceProjectName: 'Old name', project: { name: 'Renamed source', kategori: 'Auto-generated' } },
  { id: 5, projectId: 5, referenceProjectId: 1, referenceProjectName: 'Different source', project: { name: 'Owner', kategori: 'Auto-generated' } },
  { id: 6, projectId: 6, referenceProjectId: 1, referenceProjectName: null, referenceProject: { name: 'Linked source' }, project: { name: 'Estimate', kategori: 'Manual' } },
];
let query;
require.cache[dbPath] = {
  id: dbPath,
  filename: dbPath,
  loaded: true,
  exports: { constructionCost: { findMany: async (args) => { query = args; return rows; } } },
};
const controller = require('../controllers/constructionCost.controller');

for (const handler of ['getAllConstructionCosts', 'getFilteredConstructionCosts']) {
  test(`${handler} returns source names without misidentifying estimates`, async () => {
    let response;
    const res = {
      status() { return this; },
      json(body) { response = body; return this; },
    };
    await controller[handler]({ query: { projectId: '1' } }, res);
    assert.deepEqual(response.data.map((row) => row.referenceProjectName), [
      'Source', 'Original source', null, 'Renamed source', 'Different source', 'Linked source',
    ]);
    assert.equal(query.include.project, true);
    if (handler === 'getFilteredConstructionCosts') assert.equal(query.where.projectId, 1);
  });
}
