'use strict';
require('dotenv').config();
const prisma = require('../config/db');
const { initializeConfig } = require('../services/layered/configStore');

initializeConfig()
  .then((row) => {
    console.log(`Layered config initialized at version ${row.version}. Existing values were preserved if already present.`);
  })
  .catch((error) => {
    console.error('Failed to initialize layered config:', error);
    process.exitCode = 1;
  })
  .finally(() => prisma.$disconnect());
