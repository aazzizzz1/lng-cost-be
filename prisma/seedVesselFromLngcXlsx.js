/* eslint-disable no-console */
/**
 * Seed: lengkapi tabel Vessel dengan data LNGC tervalidasi (tertanam di file ini, tanpa Excel).
 *
 * Sumber data: LNGC_Final_10.xlsx sheet "LNGC" (39 kapal, nomor baris di field `row`), disalin apa adanya.
 * Kolom propulsion memakai teks yang sama dengan prisma/seedData/layer1/data_lngc_2022.json.
 *
 * - Hanya mengisi kolom yang masih NULL (nilai yang sudah ada, termasuk hasil seedLayer1.js, tidak ditimpa).
 * - Baris lama yang namanya beda tulisan / alias (mis. "Shinju Maru", "CORAL ENERGICE", "HAI YANG SHI YOU 301")
 *   dicocokkan lewat normalisasi nama + VESSEL_ALIASES.
 * - Baris Vessel yang tidak ada di data ini (mis. WSD59 3K, CGAS PANTHER) tidak punya sumber data: dilaporkan dan
 *   dinonaktifkan dari optimasi layered (eligibleForOptimization = FALSE), tidak dihapus. --keep-unmatched untuk melewati.
 * - Depth hanya diisi dengan --with-depth: seedLayer1.js sengaja membiarkan depth NULL agar default
 *   Holtrop & Mennen Layer 1 sama dengan hasil referensi.
 * - Setelah mengisi, Hs maks dihitung ulang otomatis (sama dengan seedVesselHsMax.js); --skip-hsmax untuk melewati.
 *
 * Urutan: seedLayer1.js -> seedLngSupplychain.js -> seedVesselFromLngcXlsx.js
 *
 * Run:   node prisma/seedVesselFromLngcXlsx.js --dry
 *        node prisma/seedVesselFromLngcXlsx.js [--with-depth] [--keep-unmatched] [--skip-hsmax]
 */
const DRY_ARG = process.argv.includes('--dry');
const WITH_DEPTH_ARG = process.argv.includes('--with-depth');
const KEEP_UNMATCHED_ARG = process.argv.includes('--keep-unmatched');
const SKIP_HSMAX_ARG = process.argv.includes('--skip-hsmax');

// LNGC_Final_10.xlsx — sheet LNGC (kolom: C Capacity, D Built, K Engine Type IMO, N BOR, P GT, Q DWT, R LOA, S LPP,
// T Beam, U Depth, V Draft, Y Max Transfer Rate, AB CAPEX Legacy, AK Gas Consumption Revised, AN Fuel Type).
const LNGC = [
  { name: "Oizmendi", capacityM3: 600, builtYear: 2009, engineTypeIMO: "Non-LNG", borPctDay: 0.6, gt: 2036, dwt: 3000, loa: 79.99, lpp: 78.68, breadth: 15, depth: null, draft: 4.2, transferRateM3H: 90, capexUSD: 21343056.43655117, gasConsumption: 6.3368, fuelType: "MDO", propulsion: "Diesel Engine (ME Direct Drive)", row: 3 },
  { name: "Shinju Maru No. 2", capacityM3: 2536, builtYear: 2008, engineTypeIMO: "Non-LNG", borPctDay: 0.37617925304516275, gt: 2930, dwt: 1781, loa: 86.29, lpp: 80.3, breadth: 15.1, depth: null, draft: 4.198, transferRateM3H: 360, capexUSD: 33139077.76, gasConsumption: 7.4984, fuelType: "MDO", propulsion: "Diesel Engine (ME Direct Drive)", row: 4 },
  { name: "KAGUYA", capacityM3: 3539.56, builtYear: 2020, engineTypeIMO: "Otto-MS", borPctDay: 0.3366108909249879, gt: 4044, dwt: 2431, loa: 81.7, lpp: 76.2, breadth: 18, depth: null, draft: 4.8, transferRateM3H: 500, capexUSD: 39253755.0117357, gasConsumption: 8.1002, fuelType: "LNG", propulsion: "Diesel-Electric (ME -> Motor Listrik)", row: 5 },
  { name: "Coralius", capacityM3: 5800, builtYear: 2017, engineTypeIMO: "Otto-MS", borPctDay: 0.28551916069659816, gt: 5921, dwt: 3077, loa: 99.6, lpp: 90.44, breadth: 17.84, depth: 12.6, draft: 5.7, transferRateM3H: 840, capexUSD: 53026584.78465754, gasConsumption: 9.4568, fuelType: "LNG", propulsion: "Dual-Fuel Engine (ME Direct Drive)", row: 6 },
  { name: "Cardissa", capacityM3: 6500, builtYear: 2017, engineTypeIMO: "Otto-MS", borPctDay: 0.2748780981222537, gt: 9816, dwt: 5320, loa: 119.9, lpp: null, breadth: 19.4, depth: null, draft: 5.8, transferRateM3H: 1100, capexUSD: 57291675.13921031, gasConsumption: 9.8768, fuelType: "LNG", propulsion: "Diesel-Electric (ME -> Motor Listrik)", row: 7 },
  { name: "Avenir Accolade", capacityM3: 7500, builtYear: 2021, engineTypeIMO: "Otto-MS", borPctDay: 0.26207413942088964, gt: 7817, dwt: 4356, loa: 123.48, lpp: 118.345, breadth: 18.6, depth: null, draft: 5.65, transferRateM3H: 1070, capexUSD: 63384661.36, gasConsumption: null, fuelType: "LNG", propulsion: "Dual-Fuel Engine (ME Direct Drive)", row: 8 },
  { name: "Avenir Advantage", capacityM3: 7500, builtYear: 2020, engineTypeIMO: "Otto-MS", borPctDay: 0.26207413942088964, gt: 7817, dwt: 4364, loa: 123.44, lpp: null, breadth: 18.6, depth: null, draft: 5.65, transferRateM3H: 1070, capexUSD: 63384661.36, gasConsumption: null, fuelType: "LNG", propulsion: "Dual-Fuel Engine (ME Direct Drive)", row: 9 },
  { name: "Coral Methane", capacityM3: 7500, builtYear: 2009, engineTypeIMO: "Otto-MS", borPctDay: 0.26207413942088964, gt: 7907, dwt: 5953, loa: 117.8, lpp: 111.2, breadth: 18.6, depth: null, draft: 7.15, transferRateM3H: 1000, capexUSD: 63384661.36, gasConsumption: 8.4, fuelType: "LNG", propulsion: "Diesel-Electric (ME -> Motor Listrik)", row: 10 },
  { name: "XIN AO PU TUO HAO", capacityM3: 8500, builtYear: 2022, engineTypeIMO: "Otto-MS", borPctDay: 0.25136508166112903, gt: 9432, dwt: 6252, loa: 119.3, lpp: 116.1, breadth: 19.8, depth: null, draft: 5.9, transferRateM3H: 1210, capexUSD: 69433778.08, gasConsumption: 14.9432, fuelType: "LNG", propulsion: "Dual-Fuel Engine (ME Direct Drive)", row: 11 },
  { name: "HONG PENG", capacityM3: 9534, builtYear: 2023, engineTypeIMO: "Otto-SS", borPctDay: 0.24192803999373702, gt: 9823, dwt: 7534.79, loa: 119.6, lpp: 117, breadth: 19.8, depth: null, draft: 7.6, transferRateM3H: 900, capexUSD: 75688564.76848, gasConsumption: 11.6972, fuelType: "LNG", propulsion: "Dual-Fuel Engine (ME Direct Drive)", row: 12 },
  { name: "Norgas Innovation", capacityM3: 10000, builtYear: 2010, engineTypeIMO: "Non-LNG", borPctDay: 0.23811015779522993, gt: 10105, dwt: 10600, loa: 137.1, lpp: 127.16, breadth: 19.82, depth: null, draft: 8.3, transferRateM3H: 1430, capexUSD: 78507453.16, gasConsumption: 12.2768, fuelType: "MDO", propulsion: "Diesel Engine (ME Direct Drive)", row: 13 },
  { name: "Brassavola", capacityM3: 12000, builtYear: 2023, engineTypeIMO: "Otto-MS", borPctDay: 0.185, gt: 12123, dwt: 6200, loa: 112.2, lpp: 105.3, breadth: 22, depth: 17.33, draft: 7.2, transferRateM3H: 2000, capexUSD: 90476462.74571428, gasConsumption: null, fuelType: "LNG", propulsion: "Diesel-Electric (ME -> Motor Listrik)", row: 14 },
  { name: "HUAI HE NENG YUAN QI HANG", capacityM3: 14000, builtYear: 2024, engineTypeIMO: "Otto-MS", borPctDay: 0.21284751179555758, gt: 13514, dwt: 8877, loa: 130, lpp: 126, breadth: 23.6, depth: null, draft: 6.2, transferRateM3H: 2000, capexUSD: 102445472.33142857, gasConsumption: 14.2868, fuelType: "LNG", propulsion: "Diesel-Electric (ME -> Motor Listrik)", row: 15 },
  { name: "Coral Energy", capacityM3: 15600, builtYear: 2013, engineTypeIMO: "Otto-MS", borPctDay: 0.2053066689416123, gt: 13501, dwt: 7176, loa: 155, lpp: 146.67, breadth: 22.7, depth: null, draft: 8.2, transferRateM3H: 1620, capexUSD: 112020680, gasConsumption: 15.3368, fuelType: "LNG", propulsion: "Dual-Fuel Engine (ME Direct Drive)", row: 16 },
  { name: "Coral Energice", capacityM3: 18000, builtYear: 2018, engineTypeIMO: "Otto-MS", borPctDay: 0.1957433820584432, gt: 16100, dwt: 12225, loa: 164, lpp: 155, breadth: 24.5, depth: null, draft: 7.6, transferRateM3H: 1800, capexUSD: 126197658.15126051, gasConsumption: 16.7768, fuelType: "LNG", propulsion: "Dual-Fuel Engine (ME Direct Drive)", row: 17 },
  { name: "AMAN SENDAI", capacityM3: 18928, builtYear: 1997, engineTypeIMO: "Steam Turbine", borPctDay: 0.1924906683384414, gt: 16336, dwt: 9999, loa: 130, lpp: 124, breadth: 25.7, depth: null, draft: 6.786, transferRateM3H: 1890, capexUSD: 131679423.03641456, gasConsumption: 17.3336, fuelType: "LNG", propulsion: "Steam Turbine", row: 18 },
  { name: "SUN ARROWS", capacityM3: 19531, builtYear: 2007, engineTypeIMO: "Steam Turbine", borPctDay: 0.19048893899245808, gt: 20620, dwt: 11142, loa: 151, lpp: 140, breadth: 28, depth: null, draft: 7.629, transferRateM3H: 1950, capexUSD: 135241388.79691875, gasConsumption: 17.6954, fuelType: "LNG", propulsion: "Steam Turbine", row: 19 },
  { name: "Avenir Achievement", capacityM3: 20000, builtYear: 2022, engineTypeIMO: "Otto-SS", borPctDay: 0.18898815748423098, gt: 18664, dwt: 12500, loa: 159.9, lpp: null, breadth: 24, depth: null, draft: 8.1, transferRateM3H: 2000, capexUSD: 138011806.61064425, gasConsumption: null, fuelType: "LNG", propulsion: "Dual-Fuel Engine (ME Direct Drive)", row: 20 },
  { name: "Surya Satsuma", capacityM3: 23097, builtYear: 2000, engineTypeIMO: "Steam Turbine", borPctDay: 0.18013277162953228, gt: 20017, dwt: 12493, loa: 151.03, lpp: 143.5, breadth: 28, depth: null, draft: 7.06, transferRateM3H: 2310, capexUSD: 156306015.5, gasConsumption: 19.835, fuelType: "LNG", propulsion: "Steam Turbine", row: 21 },
  { name: "CNTIC VPower Global", capacityM3: 28689, builtYear: 2020, engineTypeIMO: "Otto-MS", borPctDay: 0.16757380048206177, gt: 23516, dwt: 15995, loa: 177, lpp: 166, breadth: 27.6, depth: null, draft: 8, transferRateM3H: 2870, capexUSD: 157783128.36845192, gasConsumption: 23.1068, fuelType: "LNG", propulsion: "Dual-Fuel Engine (ME Direct Drive)", row: 22 },
  { name: "Coral Encanto", capacityM3: 30000, builtYear: 2019, engineTypeIMO: "Otto-MS", borPctDay: 0.16509636244473133, gt: 26166, dwt: 18637, loa: 181.3, lpp: 172, breadth: 28, depth: 19, draft: 8, transferRateM3H: 3000, capexUSD: 158129425.75231108, gasConsumption: null, fuelType: "LNG", propulsion: "Dual-Fuel Engine (ME Direct Drive)", row: 23 },
  { name: "Coral Evolution", capacityM3: 29400, builtYear: 2024, engineTypeIMO: "Otto-SS", borPctDay: 0.16621191224646872, gt: 25334, dwt: 18397, loa: 169.9, lpp: 163.9, breadth: 28, depth: null, draft: 8.3, transferRateM3H: 2940, capexUSD: 157970937.2471124, gasConsumption: null, fuelType: "LNG", propulsion: "Dual-Fuel Engine (ME Direct Drive)", row: 24 },
  { name: "Coral Nordic", capacityM3: 30000, builtYear: 2022, engineTypeIMO: "Otto-MS", borPctDay: 0.16509636244473133, gt: 26234, dwt: 17233, loa: 176.8, lpp: 172.6, breadth: 28.8, depth: null, draft: 8.2, transferRateM3H: 3000, capexUSD: 65000000, gasConsumption: null, fuelType: "LNG", propulsion: "Dual-Fuel Engine (ME Direct Drive)", row: 25 },
  { name: "Ravenna Knutsen", capacityM3: 30117, builtYear: 2021, engineTypeIMO: "Otto-SS", borPctDay: 0.16488229351206296, gt: 26698, dwt: 18277, loa: 180.04, lpp: 171.2, breadth: 28.41, depth: null, draft: 8.42, transferRateM3H: 3010, capexUSD: 76700000, gasConsumption: null, fuelType: "LNG", propulsion: "Dual-Fuel Engine (ME Direct Drive)", row: 26 },
  { name: "Hai Yang Shi You 301", capacityM3: 31043, builtYear: 2015, engineTypeIMO: "Otto-MS", borPctDay: 0.1632262592887425, gt: 25883, dwt: 16400, loa: 184.7, lpp: 175, breadth: 28.1, depth: null, draft: 7.6, transferRateM3H: 1650, capexUSD: 158404931.60384816, gasConsumption: 24.6026, fuelType: "LNG", propulsion: "Diesel-Electric (ME -> Motor Listrik)", row: 27 },
  { name: "Saga Dawn / LNG Jia Xing", capacityM3: 46444.2, builtYear: 2019, engineTypeIMO: "Otto-MS", borPctDay: 0.15, gt: 32158, dwt: 31712, loa: 195.28, lpp: 184.8, breadth: 30, depth: null, draft: 9, transferRateM3H: 4640, capexUSD: 162473120.21429196, gasConsumption: null, fuelType: "LNG", propulsion: "Dual-Fuel Engine (ME Direct Drive)", row: 28 },
  { name: "Dapeng Princess", capacityM3: 79916, builtYear: 2023, engineTypeIMO: "Otto-SS", borPctDay: 0.1, gt: 61636, dwt: 45462, loa: 239.4, lpp: 234.5, breadth: 36.6, depth: null, draft: 8.5, transferRateM3H: 7990, capexUSD: 140000000, gasConsumption: null, fuelType: "LNG", propulsion: "Dual-Fuel Engine (ME Direct Drive)", row: 29 },
  { name: "Prima Concord", capacityM3: 138266.6, builtYear: 2004, engineTypeIMO: "Steam Turbine", borPctDay: 0.15, gt: 93410, dwt: 73989.6, loa: 278.85, lpp: 266, breadth: 42.6, depth: null, draft: 11.97, transferRateM3H: 13600, capexUSD: 186727778.41388774, gasConsumption: null, fuelType: "LNG", propulsion: "Steam Turbine", row: 30 },
  { name: "SC Serenity", capacityM3: 140648, builtYear: 2003, engineTypeIMO: "Steam Turbine", borPctDay: 0.15, gt: 94934, dwt: 74894, loa: 279.8, lpp: 268.8, breadth: 43.4, depth: null, draft: 11.77, transferRateM3H: 12000, capexUSD: 187356819.29102138, gasConsumption: null, fuelType: "LNG", propulsion: "Steam Turbine", row: 31 },
  { name: "Golden Isaia", capacityM3: 145000, builtYear: 2007, engineTypeIMO: "Steam Turbine", borPctDay: 0.15, gt: 95753, dwt: 78997, loa: 283.06, lpp: null, breadth: 43.4, depth: null, draft: 12.4, transferRateM3H: 12080, capexUSD: 188506389.24872932, gasConsumption: null, fuelType: "LNG", propulsion: "Steam Turbine", row: 32 },
  { name: "Danaputri 1", capacityM3: 145000, builtYear: 2006, engineTypeIMO: "Steam Turbine", borPctDay: 0.15, gt: 95753, dwt: 78984, loa: 283.06, lpp: 270, breadth: 43.4, depth: null, draft: 11.4, transferRateM3H: 12080, capexUSD: 188506389.24872932, gasConsumption: null, fuelType: "LNG", propulsion: "Steam Turbine", row: 33 },
  { name: "LNG Noble", capacityM3: 149775.1, builtYear: 2007, engineTypeIMO: "Steam Turbine", borPctDay: 0.15, gt: 100256, dwt: 77969, loa: 288.18, lpp: 275, breadth: 44.2, depth: null, draft: 11.72, transferRateM3H: 12480, capexUSD: 189767720.0173532, gasConsumption: null, fuelType: "LNG", propulsion: "Steam Turbine", row: 34 },
  { name: "Marvel Pelican", capacityM3: 156192, builtYear: 2019, engineTypeIMO: "Otto-MS", borPctDay: 0.08, gt: 128917, dwt: 83636, loa: 299.9, lpp: 286, breadth: 48.9, depth: null, draft: 11.829, transferRateM3H: 13020, capexUSD: 191462728.16570246, gasConsumption: null, fuelType: "LNG", propulsion: "Diesel-Electric (ME -> Motor Listrik)", row: 35 },
  { name: "Diamond Gas Sakura", capacityM3: 165502, builtYear: 2019, engineTypeIMO: "STaGE", borPctDay: 0.08, gt: 144828, dwt: 87494, loa: 293.5, lpp: null, breadth: 48.94, depth: null, draft: 11.05, transferRateM3H: 13790, capexUSD: 193921941.47136903, gasConsumption: null, fuelType: "LNG", propulsion: "Hybrid STaGE (Turbin Uap + Motor Listrik ME)", row: 36 },
  { name: "GasLog Georgetown", capacityM3: 174000, builtYear: 2020, engineTypeIMO: "Otto-SS", borPctDay: 0.07, gt: 115636, dwt: 88184, loa: 293.16, lpp: null, breadth: 45.8, depth: null, draft: 11.5, transferRateM3H: 14500, capexUSD: 196166667, gasConsumption: null, fuelType: "LNG", propulsion: "Dual-Fuel Engine (ME Direct Drive)", row: 37 },
  { name: "Greenergy Ocean", capacityM3: 174000, builtYear: 2024, engineTypeIMO: "Otto-SS", borPctDay: 0.085, gt: 115148, dwt: 93875.6, loa: 299, lpp: 291, breadth: 46.4, depth: null, draft: 11.5, transferRateM3H: 14500, capexUSD: 196166667, gasConsumption: null, fuelType: "LNG", propulsion: "Dual-Fuel Engine (ME Direct Drive)", row: 38 },
  { name: "Clean Resolution", capacityM3: 200000, builtYear: 2023, engineTypeIMO: "Otto-SS", borPctDay: 0.07, gt: 128653, dwt: 107573, loa: 299.8, lpp: 294.6, breadth: 48.9, depth: null, draft: 12.5, transferRateM3H: 16670, capexUSD: 203034502.22527716, gasConsumption: null, fuelType: "LNG", propulsion: "Dual-Fuel Engine (ME Direct Drive)", row: 39 },
  { name: "Al Safliya (Q-Flex)", capacityM3: 210000, builtYear: 2007, engineTypeIMO: "Non-LNG", borPctDay: 0.14, gt: 137535, dwt: 109502, loa: 315, lpp: null, breadth: 50, depth: null, draft: 12.5, transferRateM3H: 17500, capexUSD: 205675977.31192222, gasConsumption: null, fuelType: "HFO", propulsion: "Diesel Engine (ME Direct Drive)", row: 40 },
  { name: "Mozah / Q-Max – Chita reference", capacityM3: 260000, builtYear: 2008, engineTypeIMO: "Non-LNG", borPctDay: 0.135, gt: 163922, dwt: 124690, loa: 345.33, lpp: 332, breadth: 53.8, depth: null, draft: 11.89, transferRateM3H: 14000, capexUSD: 218883352.74514753, gasConsumption: null, fuelType: "HFO", propulsion: "Diesel Engine (ME Direct Drive)", row: 41 },
];

// Nama baris lama -> nama di data (yang beda huruf besar/kecil/spasi/tanda baca sudah cocok otomatis).
const VESSEL_ALIASES = { 'Shinju Maru': 'Shinju Maru No. 2', Norgas: 'Norgas Innovation' };
const norm = (s) => String(s || '').toLowerCase().replace(/[^a-z0-9]/g, '');
const round2 = (x) => Math.round(x * 100) / 100;

// Kolom Vessel yang boleh diisi bila NULL. Kolom wajib (capacityM3, speedKnot, rent, fuel/day) tidak pernah NULL.
const FILLABLE = ['loa', 'lpp', 'breadth', 'draft', 'gt', 'dwt', 'borPctDay', 'builtYear', 'transferRateM3H',
  'engineTypeIMO', 'fuelType', 'gasConsumption', 'capexUSD', 'propulsion'];

// Sama dengan seedLayer1.js: LPP kosong -> LOA × 0,95
const valueOf = (src, k) => (k === 'lpp' && src.lpp == null && src.loa != null ? round2(src.loa * 0.95) : src[k]);

// Dipanggil juga dari seedLayer1.js (fillVessels(prisma)) sehingga `node prisma/seedLayer1.js` langsung melengkapi Vessel.
async function fillVessels(prisma, opts = {}) {
  const DRY = opts.dry ?? DRY_ARG;
  const WITH_DEPTH = opts.withDepth ?? WITH_DEPTH_ARG;
  const KEEP_UNMATCHED = opts.keepUnmatched ?? KEEP_UNMATCHED_ARG;
  const SKIP_HSMAX = opts.skipHsMax ?? SKIP_HSMAX_ARG;
  {
    console.log(`Data LNGC tertanam: ${LNGC.length} kapal${DRY ? '  [DRY RUN]' : ''}`);
    const byNorm = new Map(LNGC.map((v) => [norm(v.name), v]));
    const vessels = await prisma.vessel.findMany({ orderBy: { id: 'asc' } });
    let filledRows = 0; let filledCells = 0; const unmatched = []; const retired = [];

    for (const v of vessels) {
      const src = byNorm.get(norm(VESSEL_ALIASES[v.name] || v.name));
      if (!src) { unmatched.push(v); continue; }
      const data = {};
      for (const k of FILLABLE) { const x = valueOf(src, k); if (v[k] == null && x != null) data[k] = x; }
      if (WITH_DEPTH && v.depth == null && src.depth != null) data.depth = src.depth;
      if (!Object.keys(data).length) continue;
      filledRows++; filledCells += Object.keys(data).length;
      const tag = src.name !== v.name ? ` (dari "${src.name}", baris ${src.row})` : ` (baris ${src.row})`;
      console.log(`${DRY ? '[dry] ' : ''}✓ ${v.name}${tag}: ${Object.entries(data).map(([k, x]) => `${k}=${x}`).join(', ')}`);
      if (!DRY) await prisma.vessel.update({ where: { id: v.id }, data });
    }

    if (unmatched.length) {
      console.log(`\nTidak ada di data LNGC (${unmatched.length}) — tidak ada sumber data, kolom tetap NULL:`);
      for (const v of unmatched) {
        const act = !KEEP_UNMATCHED && v.eligibleForOptimization;
        console.log(`  - ${v.name}${act ? ' -> eligibleForOptimization = FALSE' : (v.eligibleForOptimization ? '' : ' (sudah nonaktif)')}`);
        if (act) { retired.push(v.name); if (!DRY) await prisma.vessel.update({ where: { id: v.id }, data: { eligibleForOptimization: false } }); }
      }
    }

    console.log(`\n${filledRows} baris / ${filledCells} sel ${DRY ? 'akan diisi' : 'diisi'}; ${retired.length} baris ${DRY ? 'akan dinonaktifkan' : 'dinonaktifkan'}.`);
    if (!WITH_DEPTH) console.log(`Depth tidak diisi (tambahkan --with-depth). Data hanya punya depth untuk ${LNGC.filter((x) => x.depth != null).length} dari ${LNGC.length} kapal.`);
    console.log('GM tidak ada di data sumber -> Vessel.gm tetap NULL (isi manual dari T&S booklet).');

    // Hs maks (rumus sederhana Grade D) untuk kapal yang dimensinya baru lengkap; MANUAL / VESSEL_STUDY tidak disentuh.
    if (!SKIP_HSMAX) {
      const { vesselHsMax } = require('../services/layered/tom/vesselHsMax');
      const rows = DRY ? [] : await prisma.vessel.findMany();
      let n = 0;
      for (const v of rows) {
        if (v.hsMaxSource && v.hsMaxSource !== 'FORMULA_XLSX_GRADE_D') continue;
        const r = vesselHsMax({ ...v, hsMaxM: null });
        if (!r) continue;
        if (v.hsMaxM !== r.hsMaxM || v.rollPeriodS !== r.rollPeriodS || v.hsMaxSource !== 'FORMULA_XLSX_GRADE_D') {
          await prisma.vessel.update({ where: { id: v.id }, data: { hsMaxM: r.hsMaxM, rollPeriodS: r.rollPeriodS, hsMaxSource: 'FORMULA_XLSX_GRADE_D' } });
          n++;
        }
      }
      if (!DRY) console.log(`Hs maks diperbarui untuk ${n} kapal.`);
    }

    if (!DRY && (filledRows || retired.length)) {
      await prisma.$executeRawUnsafe(
        `UPDATE "SupplyChainDataVersion" SET "version" = "version" + 1, "seededAt" = NOW(), "note" = 'Vessel dilengkapi dari data LNGC_Final_10' WHERE "id" = 1`,
      );
    }
  }
}

async function main() {
  const { PrismaClient } = require('@prisma/client');
  const prisma = new PrismaClient();
  try { await fillVessels(prisma); } finally { await prisma.$disconnect(); }
}

if (require.main === module) main().catch((e) => { console.error(e.message || e); process.exit(1); });
module.exports = { LNGC, VESSEL_ALIASES, norm, fillVessels };
