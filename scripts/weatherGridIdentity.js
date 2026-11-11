'use strict';

function assertGridCompatible(grid, existingCells, frameCount) {
  if (!Number.isInteger(grid.cells) || grid.cells <= 0 ||
      !Array.isArray(grid.lat) || !Array.isArray(grid.lon) ||
      grid.lat.length !== grid.cells || grid.lon.length !== grid.cells ||
      grid.lat.some((value) => !Number.isFinite(value)) ||
      grid.lon.some((value) => !Number.isFinite(value))) {
    throw new Error('Invalid grid.json: cells and coordinate arrays must agree and contain finite numbers.');
  }
  if (existingCells.length === 0) {
    if (frameCount > 0) {
      throw new Error('Grid frames exist without cell coordinates; refusing import.');
    }
    return;
  }
  if (existingCells.length !== grid.cells || existingCells.some((cell, index) =>
    cell.idx !== index ||
    Math.abs(cell.latitude - grid.lat[index]) > 1e-6 ||
    Math.abs(cell.longitude - grid.lon[index]) > 1e-6)) {
    throw new Error('Grid coordinates differ from the existing database. Importing only part of a new grid would corrupt existing frames; use a separate database until a complete migration is ready.');
  }
}

module.exports = { assertGridCompatible };
