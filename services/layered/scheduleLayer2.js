'use strict';
const prisma = require('../../config/db');
const { validateInput, calculateScheduleInventory } = require('./portCallInventory');

const invalid = (message) => Object.assign(new Error(message), { statusCode: 400 });

async function evaluateScheduleLayer2(input, userId, layer2, db = prisma) {
  if (!Number.isSafeInteger(userId) || userId <= 0) throw invalid('Identitas pengguna tidak valid');
  if (input.sameAssetConfirmed !== true) throw invalid('Konfirmasi bahwa seluruh rencana menunjuk aset inventori yang sama wajib diisi');
  const config = validateInput({ ...input, tankM3: 1, initialM3: 0, demandM3Day: 0 });
  const initial = Number(input.initialM3);
  if ((typeof input.initialM3 !== 'string' && typeof input.initialM3 !== 'number') ||
      (typeof input.initialM3 === 'string' && !input.initialM3.trim()) || !Number.isFinite(initial) || initial < 0) {
    throw invalid('Stok awal tidak valid');
  }
  const plans = await db.portCallPlan.findMany({
    where: { userId, locationId: config.locationId, id: { in: config.planIds } },
    include: { vessel: { select: { name: true } }, stages: { orderBy: { sequence: 'asc' } } },
  });
  if (plans.length !== config.planIds.length) throw invalid('Rencana tidak ditemukan untuk pengguna dan lokasi yang dipilih');
  const candidates = layer2?.candidates;
  if (!Array.isArray(candidates) || !candidates.length) throw invalid('Kandidat Layer 2 tidak tersedia');
  // Target service level yang dipakai Layer 2 (input pengguna, bawaan 90 %) — sama untuk seluruh kandidat run ini.
  const serviceLevelTarget = Number.isFinite(candidates[0]?.serviceLevelTarget) ? candidates[0].serviceLevelTarget : 0.9;
  const tomAt = (cluster) => {
    const rows = (cluster.tom || []).filter((t) => t.stopId === config.locationId);
    if (!rows.length) return null;
    return rows.map((t) => ({
      vessel: t.vessel, tomVersion: t.tomVersion || 'legacy-NMT', profileId: t.tomProfile?.profileId ?? null, profileStatus: t.tomProfile?.status ?? null,
      compatibility: t.tomProfile?.compatibility ?? null, opAll: t.opAll, waitDaysPerCall: t.waitDaysPerCall, blocked: !!t.blocked, blockedReason: t.blockedReason || null,
    }));
  };
  const results = candidates.map((candidate) => {
    const clusters = candidate.clusters.filter((c) => c.inventory.some((i) => i.stopId === config.locationId));
    if (clusters.length !== 1) return { primaryVessel: candidate.primaryVessel, layer2Rank: candidate.rank, status: 'UNMATCHED', reason: 'Lokasi tidak berada tepat satu kali pada kandidat' };
    const cluster = clusters[0];
    const tom = tomAt(cluster);
    if (tom && tom.some((t) => t.blocked)) {
      return { primaryVessel: candidate.primaryVessel, layer2Rank: candidate.rank, status: 'REJECTED', tom, serviceLevelTarget,
        reason: `Port call TOM tertahan di lokasi ini: ${tom.filter((t) => t.blocked).map((t) => `${t.vessel} (${t.blockedReason})`).join('; ')}` };
    }
    const inventory = cluster.inventory.find((i) => i.stopId === config.locationId);
    if (!Number.isFinite(inventory.capacityExactM3) || inventory.capacityExactM3 <= 0 ||
        !Number.isFinite(inventory.dailyDemandM3) || inventory.dailyDemandM3 <= 0) {
      throw Object.assign(new Error('Data kapasitas dan demand Layer 2 tidak tersedia; jalankan kembali Layer 2'), { statusCode: 409 });
    }
    const vesselsAtStop = new Set(cluster.legs.filter((leg) => leg.to.includes(config.locationId)).map((leg) => leg.vessel));
    if (plans.some((plan) => !plan.vessel || !vesselsAtStop.has(plan.vessel.name))) {
      return { primaryVessel: candidate.primaryVessel, layer2Rank: candidate.rank, status: 'UNMATCHED', reason: 'Kapal rencana tidak cocok dengan leg kandidat pada lokasi ini' };
    }
    const candidateVessels = new Set(candidate.clusters.flatMap((c) => c.legs.map((leg) => leg.vessel.trim().toLowerCase())));
    if (plans.some((plan) => plan.transferType === 'STS' && candidateVessels.has((plan.counterpartName || '').trim().toLowerCase()))) {
      return { primaryVessel: candidate.primaryVessel, layer2Rank: candidate.rank, status: 'UNMATCHED', reason: 'Counterpart STS adalah kapal kandidat; neraca mother–feeder dua sisi belum tersedia' };
    }
    if (initial > inventory.capacityExactM3) {
      return { primaryVessel: candidate.primaryVessel, layer2Rank: candidate.rank, status: 'REJECTED', reason: 'Stok awal melampaui kapasitas tangki kandidat' };
    }
    try {
      const schedule = calculateScheduleInventory({ ...config, tankM3: inventory.capacityExactM3, initialM3: initial, demandM3Day: inventory.dailyDemandM3 }, plans);
      const serviceLevel = schedule.demandM3 > 0 ? schedule.suppliedM3 / schedule.demandM3 : null;
      return { primaryVessel: candidate.primaryVessel, layer2Rank: candidate.rank, status: 'EVALUATED',
        annualUsdBaseline: candidate.annualUsd, serviceLevel, serviceLevelTarget,
        meetsTarget: serviceLevel == null ? null : serviceLevel >= serviceLevelTarget,
        tom, scheduleInventory: schedule };
    } catch (error) {
      if (error.statusCode !== 400) throw error;
      return { primaryVessel: candidate.primaryVessel, layer2Rank: candidate.rank, status: 'REJECTED', reason: error.message };
    }
  });
  results.sort((a, b) => {
    if (a.status === 'EVALUATED' && b.status !== 'EVALUATED') return -1;
    if (b.status === 'EVALUATED' && a.status !== 'EVALUATED') return 1;
    return (b.serviceLevel ?? -1) - (a.serviceLevel ?? -1) || a.layer2Rank - b.layer2Rank;
  });
  return {
    status: 'UNKNOWN', locationId: config.locationId, serviceLevelTarget, candidates: results,
    method: `Seleksi screening berdasarkan service level inventori jadwal pada satu lokasi (target ${(serviceLevelTarget * 100).toFixed(0)}%), dengan peringkat Layer 2 sebagai tie-break; kandidat dengan port call TOM Rev.03.1 tertahan di lokasi ini ditolak; biaya tahunan tidak dihitung ulang.`,
    limitations: [
      'Nama kapal katalog dan klaim aset tidak membuktikan identitas unit atau counterpart STS.',
      'Perjalanan antar pelabuhan, cuaca, UKC, sumber daya, neraca kapal dan STS dua sisi belum diverifikasi.',
      'Horizon jadwal tidak diulang atau diekstrapolasi; lokasi lain dan biaya tetap menggunakan model Layer 2.',
      'Status TOM per lokasi berasal dari simulasi Layer 2 pada deret forecast (profil Rev.03.1), bukan penilaian cuaca pada waktu jadwal yang dipilih; gunakan screening TOM per fase pada rencana untuk kondisi aktual.',
    ],
  };
}

module.exports = { evaluateScheduleLayer2 };
