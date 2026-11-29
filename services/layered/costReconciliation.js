'use strict';

function reconcileReceivingCost({ totalCapex, totalOpex, receivingCapex, receivingOpex, years, newReceivingAnnual }) {
  const values = { totalCapex, totalOpex, receivingCapex, receivingOpex, years, newReceivingAnnual };
  for (const [name, value] of Object.entries(values)) {
    if (!Number.isFinite(value) || value < 0 || (name === 'years' && value === 0)) throw new Error(`Invalid cost reconciliation input: ${name}`);
  }
  if (receivingCapex > totalCapex + 1e-6 || receivingOpex > totalOpex + 1e-6) {
    throw new Error('Receiving costs exceed engine totals; cannot reconcile');
  }
  const engineReceivingAnnual = receivingCapex / years + receivingOpex;
  const engineNetAnnual = (totalCapex - receivingCapex) / years + totalOpex - receivingOpex;
  return { engineReceivingAnnual, engineNetAnnual, totalAnnual: engineNetAnnual + newReceivingAnnual };
}

module.exports = { reconcileReceivingCost };
