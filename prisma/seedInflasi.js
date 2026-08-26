// One-time seed for the Inflasi table's initial historical data (2016-2025).
// Run once with: node prisma/seedInflasi.js
// Safe to re-run — uses skipDuplicates so existing years are left untouched.
// To correct a rate after this runs, use the CRUD API (PUT /api/inflasi/:id)
// instead of re-running this script.
const { PrismaClient } = require('@prisma/client');
const prisma = new PrismaClient();

const DATA = [
  { year: 2025, rate: 1.91 },
  { year: 2024, rate: 2.30 },
  { year: 2023, rate: 3.69 },
  { year: 2022, rate: 4.21 },
  { year: 2021, rate: 1.56 },
  { year: 2020, rate: 2.04 },
  { year: 2019, rate: 3.03 },
  { year: 2018, rate: 3.20 },
  { year: 2017, rate: 3.81 },
  { year: 2016, rate: 3.53 },
];

async function main() {
  const result = await prisma.inflasi.createMany({ data: DATA, skipDuplicates: true });
  console.log(`Seeded ${result.count} inflasi row(s) (existing years were skipped).`);
}

main()
  .catch((e) => {
    console.error(e);
    process.exit(1);
  })
  .finally(() => prisma.$disconnect());
