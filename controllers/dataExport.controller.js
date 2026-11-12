const XLSX = require('xlsx');
const prisma = require('../config/db');

const datasets = {
  'unit-prices': {
    sheetName: 'CAPEX Reference',
    headers: [
      'Work code', 'Item', 'Specification', 'Qty', 'Satuan', 'Cost',
      'Total Cost', 'Group 1', 'Group 1.1', 'AACE Class', 'Low', 'High',
      'Year', 'Infrastructure', 'Volume', 'Satuan Volume', 'Project',
      'Location', 'Type',
    ],
    query: (project) => prisma.unitPrice.findMany({
      where: project ? {
        OR: [
          { proyek: { equals: project, mode: 'insensitive' } },
          { project: { name: { equals: project, mode: 'insensitive' } } },
        ],
      } : undefined,
      orderBy: { id: 'asc' },
    }),
    values: (row) => [
      row.workcode, row.uraian, row.specification, row.qty, row.satuan,
      row.hargaSatuan, row.totalHarga, row.kelompok, row.kelompokDetail,
      row.aaceClass, row.accuracyLow, row.accuracyHigh, row.tahun,
      row.infrastruktur, row.volume, row.satuanVolume, row.proyek,
      row.lokasi, row.tipe,
    ],
  },
  calculator: {
    sheetName: 'CAPEX Calculator',
    headers: [
      'Infrastructure', 'Volume', 'Unit', 'Total Cost', 'Year', 'Location',
      'Low', 'High', 'information', 'Kategori',
    ],
    query: (project) => prisma.calculatorTotalCost.findMany({
      where: project ? { kategori: { equals: project, mode: 'insensitive' } } : undefined,
      orderBy: { id: 'asc' },
    }),
    values: (row) => [
      row.infrastructure, row.volume, row.unit, row.totalCost, row.year,
      row.location, row.low, row.high, row.information, row.kategori,
    ],
  },
  opex: {
    sheetName: 'OPEX',
    headers: [
      'Infrastructure', 'Type', 'Kategori OPEX', 'Item', 'Deskripsi',
      'Harga Opex', 'Volume', 'Satuan Volume', 'Tahun', 'Lokasi', 'Project',
    ],
    query: (project) => prisma.opex.findMany({
      where: project ? { project: { equals: project, mode: 'insensitive' } } : undefined,
      orderBy: { id: 'asc' },
    }),
    values: (row) => [
      row.infrastructure, row.type, row.kategoriOpex, row.item, row.deskripsi,
      row.hargaOpex, row.volume, row.satuanVolume, row.tahun, row.lokasi,
      row.project,
    ],
  },
};

const makeWorksheet = (dataset, rows) => XLSX.utils.aoa_to_sheet([
  dataset.headers,
  ...rows.map(dataset.values),
]);

const writeWorkbook = (sheets) => {
  const workbook = XLSX.utils.book_new();
  sheets.forEach(({ dataset, rows }) => {
    XLSX.utils.book_append_sheet(workbook, makeWorksheet(dataset, rows), dataset.sheetName);
  });
  return XLSX.write(workbook, { bookType: 'xlsx', type: 'buffer' });
};

const filenamePart = (value) => value
  .normalize('NFKD')
  .replace(/[\u0300-\u036f]/g, '')
  .replace(/[^a-zA-Z0-9_-]+/g, '_')
  .replace(/^_+|_+$/g, '')
  .slice(0, 80);

const sendWorkbook = (res, buffer, filename) => {
  res.set({
    'Content-Type': 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet',
    'Content-Disposition': `attachment; filename="${filename}"`,
    'Access-Control-Expose-Headers': 'Content-Disposition',
  });
  res.send(buffer);
};

exports.getProjects = async (_req, res) => {
  try {
    const [projects, unitPriceProjects, calculatorProjects, opexProjects] = await Promise.all([
      prisma.project.findMany({ select: { name: true } }),
      prisma.unitPrice.findMany({ select: { proyek: true }, distinct: ['proyek'] }),
      prisma.calculatorTotalCost.findMany({ select: { kategori: true }, distinct: ['kategori'] }),
      prisma.opex.findMany({ select: { project: true }, distinct: ['project'] }),
    ]);

    const names = new Map();
    [...projects.map((row) => row.name),
      ...unitPriceProjects.map((row) => row.proyek),
      ...calculatorProjects.map((row) => row.kategori),
      ...opexProjects.map((row) => row.project)]
      .filter((name) => typeof name === 'string' && name.trim())
      .forEach((name) => {
        const normalized = name.trim();
        names.set(normalized.toLowerCase(), normalized);
      });

    res.json({ data: [...names.values()].sort((a, b) => a.localeCompare(b)) });
  } catch (error) {
    console.error('Get data export project options error:', error);
    res.status(500).json({ message: 'Failed to load project options' });
  }
};

exports.downloadDataset = async (req, res) => {
  try {
    const { datasetKey } = req.params;
    const dataset = datasets[datasetKey];
    if (!dataset) return res.status(404).json({ message: 'Unknown dataset' });

    const hasProject = Object.prototype.hasOwnProperty.call(req.query, 'project');
    if (hasProject && (typeof req.query.project !== 'string' || !req.query.project.trim())) {
      return res.status(400).json({ message: 'Project must be a non-empty name' });
    }
    const project = hasProject ? req.query.project.trim() : '';
    const rows = await dataset.query(project || undefined);
    const workbook = writeWorkbook([{ dataset, rows }]);
    const filename = project
      ? `${datasetKey}_${filenamePart(project)}.xlsx`
      : `${datasetKey}_database.xlsx`;

    sendWorkbook(res, workbook, filename);
  } catch (error) {
    console.error('Download dataset error:', error);
    res.status(500).json({ message: 'Failed to export dataset' });
  }
};

exports.downloadAll = async (_req, res) => {
  try {
    const entries = await Promise.all(
      Object.entries(datasets).map(async ([, dataset]) => ({
        dataset,
        rows: await dataset.query(),
      }))
    );
    sendWorkbook(res, writeWorkbook(entries), 'master_data_database.xlsx');
  } catch (error) {
    console.error('Download full database error:', error);
    res.status(500).json({ message: 'Failed to export the database' });
  }
};
