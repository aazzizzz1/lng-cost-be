const prisma = require('../config/db');

// GET /api/inflasi — all years, newest first
exports.getAllInflasi = async (req, res) => {
  try {
    const data = await prisma.inflasi.findMany({ orderBy: { year: 'desc' } });
    res.json({ message: 'Inflasi data retrieved successfully.', data });
  } catch (error) {
    res.status(500).json({ message: 'Failed to fetch inflasi data', error: error.message });
  }
};

// GET /api/inflasi/:id
exports.getInflasiById = async (req, res) => {
  const id = Number(req.params.id);
  if (Number.isNaN(id)) return res.status(400).json({ message: 'Invalid id' });
  try {
    const data = await prisma.inflasi.findUnique({ where: { id } });
    if (!data) return res.status(404).json({ message: 'Inflasi data not found' });
    res.json({ message: 'Inflasi data retrieved successfully.', data });
  } catch (error) {
    res.status(500).json({ message: 'Failed to fetch inflasi data', error: error.message });
  }
};

// POST /api/inflasi  { year, rate }
exports.createInflasi = async (req, res) => {
  try {
    const { year, rate } = req.body;
    if (year === undefined || rate === undefined) {
      return res.status(400).json({ message: 'year and rate are required' });
    }
    if (!Number.isInteger(Number(year))) {
      return res.status(400).json({ message: 'year must be an integer' });
    }
    if (Number.isNaN(Number(rate))) {
      return res.status(400).json({ message: 'rate must be a number' });
    }
    const data = await prisma.inflasi.create({
      data: { year: Number(year), rate: Number(rate) },
    });
    res.status(201).json({ message: 'Inflasi data created successfully.', data });
  } catch (error) {
    if (error.code === 'P2002') {
      return res.status(400).json({ message: `A rate for year ${req.body.year} already exists — use update instead.` });
    }
    res.status(400).json({ message: 'Failed to create inflasi data', error: error.message });
  }
};

// PUT /api/inflasi/:id  { year?, rate? }
exports.updateInflasi = async (req, res) => {
  const id = Number(req.params.id);
  if (Number.isNaN(id)) return res.status(400).json({ message: 'Invalid id' });
  try {
    const { year, rate } = req.body;
    const data = {};
    if (year !== undefined) {
      if (!Number.isInteger(Number(year))) return res.status(400).json({ message: 'year must be an integer' });
      data.year = Number(year);
    }
    if (rate !== undefined) {
      if (Number.isNaN(Number(rate))) return res.status(400).json({ message: 'rate must be a number' });
      data.rate = Number(rate);
    }
    const updated = await prisma.inflasi.update({ where: { id }, data });
    res.json({ message: 'Inflasi data updated successfully.', data: updated });
  } catch (error) {
    if (error.code === 'P2025') return res.status(404).json({ message: 'Inflasi data not found' });
    if (error.code === 'P2002') return res.status(400).json({ message: `A rate for year ${req.body.year} already exists.` });
    res.status(400).json({ message: 'Failed to update inflasi data', error: error.message });
  }
};

// DELETE /api/inflasi/:id
exports.deleteInflasi = async (req, res) => {
  const id = Number(req.params.id);
  if (Number.isNaN(id)) return res.status(400).json({ message: 'Invalid id' });
  try {
    await prisma.inflasi.delete({ where: { id } });
    res.json({ message: 'Inflasi data deleted successfully.' });
  } catch (error) {
    if (error.code === 'P2025') return res.status(404).json({ message: 'Inflasi not found' });
    res.status(400).json({ message: 'Failed to delete inflasi data', error: error.message });
  }
};
