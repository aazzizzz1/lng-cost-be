/**
 * portOperationService.js
 * 
 * Standar Perhitungan Durasi Operasi Pelabuhan (Berth, Unberth, Pre-Cargo, Cargo Transfer, Post-Cargo)
 * Berdasarkan Database Excel Rekomendasi:
 * "Final_Rekomendasi_Aktivitas_Durasi_RC1_RC4_3_Final01.xlsx" (Sheet 00_SCENARIO_12 (2) & 01_ACTIVITY_BASIS)
 * 
 * Klasifikasi Ukuran Kapal:
 * - Kecil    : < 30,000 m3
 * - Menengah : 30,000 - 100,000 m3
 * - Besar    : > 100,000 m3
 * 
 * Aturan Pembatasan Laju Pompa (Q_ship & Q_eff) per Catatan Database:
 * - Kecil    : Mengikuti actual transferRateM3H pompa kapal (tanpa dipaksa proxy 850)
 * - Menengah : Pompa kapal dibatasi maksimum 5,000 m3/h jika pompa terpasang > 5,000 m3/h
 * - Besar    : Pompa kapal dibatasi maksimum 10,000 m3/h jika pompa terpasang > 10,000 m3/h
 * 
 * Rincian 8 Aktivitas Operasi Pelabuhan:
 * 1. Approach & Turning (Approach & manuver olah gerak kapal masuk kolam pelabuhan)
 * 2. Mooring to All Fast (Penyandaran & penalian hingga kapal aman / all fast)
 * 3. Connect Arms / Hoses (Pemasangan loading arm / STS cryogenic hoses)
 * 4. Line Cooldown & Cold ESD (Pendinginan pipa cryogenic & tes safety ESD)
 * 5. Cargo Transfer:
 *    - Ramp-up (Akselerasi pemompaan awal hingga laju penuh)
 *    - Bulk Plateau Pumping (Pemompaan kargo utama pada laju efektif Q_eff)
 *    - Ramp-down (Deselerasi pemompaan tahap akhir & pengeringan tangki)
 * 6. Line Warming & Inert Purging (Pemanasan jalur pipa kargo & purging gas inert N2)
 * 7. Disconnect Arms / Hoses (Pelepasan lengan bongkar / selang STS & inspeksi)
 * 8. Unmooring & Departure (Lepas tali tambat & manuver kapal keluar pelabuhan)
 */

const { getLngEnergyFactors } = require('../utils/lngEnergyHelper');

// Matriks Durasi Non-Cargo & Ramp Overhead per Ukuran Kapal dan Tipe RC (Jam)
const PORT_DURATION_MATRIX = {
  kecil: {
    // < 30,000 m3
    RC1: {
      approach_turning_hours: 0.75,
      mooring_hours: 0.75,
      connect_hours: 0.50,
      cooldown_hours: 1.00,
      ramp_up_hours: 0.50,
      ramp_down_hours: 0.50,
      line_purge_hours: 2.00,
      disconnect_hours: 0.50,
      unmooring_depart_hours: 0.75,
      non_cargo_hours: 6.25,
      ramp_overhead_hours: 0.50, // 0.5 * (0.5 + 0.5)
    },
    RC2: {
      approach_turning_hours: 1.00,
      mooring_hours: 1.00,
      connect_hours: 0.50,
      cooldown_hours: 1.00,
      ramp_up_hours: 0.50,
      ramp_down_hours: 0.50,
      line_purge_hours: 2.00,
      disconnect_hours: 0.50,
      unmooring_depart_hours: 1.00,
      non_cargo_hours: 7.00,
      ramp_overhead_hours: 0.50,
    },
    RC3: {
      approach_turning_hours: 1.00,
      mooring_hours: 1.00,
      connect_hours: 0.50,
      cooldown_hours: 1.00,
      ramp_up_hours: 0.50,
      ramp_down_hours: 0.50,
      line_purge_hours: 2.00,
      disconnect_hours: 0.50,
      unmooring_depart_hours: 1.00,
      non_cargo_hours: 7.00,
      ramp_overhead_hours: 0.50,
    },
    RC4: {
      approach_turning_hours: 1.00,
      mooring_hours: 1.00,
      connect_hours: 0.50,
      cooldown_hours: 1.00,
      ramp_up_hours: 0.50,
      ramp_down_hours: 0.50,
      line_purge_hours: 2.00,
      disconnect_hours: 0.50,
      unmooring_depart_hours: 1.00,
      non_cargo_hours: 7.00,
      ramp_overhead_hours: 0.50,
    },
  },
  menengah: {
    // 30,000 - 100,000 m3
    RC1: {
      approach_turning_hours: 1.00,
      mooring_hours: 1.00,
      connect_hours: 1.00,
      cooldown_hours: 1.50,
      ramp_up_hours: 0.75,
      ramp_down_hours: 0.75,
      line_purge_hours: 3.00,
      disconnect_hours: 1.00,
      unmooring_depart_hours: 1.00,
      non_cargo_hours: 9.50,
      ramp_overhead_hours: 0.75, // 0.5 * (0.75 + 0.75)
    },
    RC2: {
      approach_turning_hours: 1.25,
      mooring_hours: 1.25,
      connect_hours: 1.00,
      cooldown_hours: 1.50,
      ramp_up_hours: 0.75,
      ramp_down_hours: 0.75,
      line_purge_hours: 3.00,
      disconnect_hours: 1.00,
      unmooring_depart_hours: 1.25,
      non_cargo_hours: 10.25,
      ramp_overhead_hours: 0.75,
    },
    RC3: {
      approach_turning_hours: 1.25,
      mooring_hours: 1.25,
      connect_hours: 1.00,
      cooldown_hours: 1.50,
      ramp_up_hours: 0.75,
      ramp_down_hours: 0.75,
      line_purge_hours: 3.00,
      disconnect_hours: 1.00,
      unmooring_depart_hours: 1.25,
      non_cargo_hours: 10.25,
      ramp_overhead_hours: 0.75,
    },
    RC4: {
      approach_turning_hours: 1.25,
      mooring_hours: 1.25,
      connect_hours: 1.00,
      cooldown_hours: 1.50,
      ramp_up_hours: 0.75,
      ramp_down_hours: 0.75,
      line_purge_hours: 3.00,
      disconnect_hours: 1.00,
      unmooring_depart_hours: 1.25,
      non_cargo_hours: 10.25,
      ramp_overhead_hours: 0.75,
    },
  },
  besar: {
    // > 100,000 m3
    RC1: {
      approach_turning_hours: 1.00,
      mooring_hours: 1.00,
      connect_hours: 1.00,
      cooldown_hours: 2.00,
      ramp_up_hours: 1.00,
      ramp_down_hours: 1.00,
      line_purge_hours: 5.00,
      disconnect_hours: 1.00,
      unmooring_depart_hours: 1.00,
      non_cargo_hours: 12.00,
      ramp_overhead_hours: 1.00, // 0.5 * (1.0 + 1.0)
    },
    RC2: {
      approach_turning_hours: 1.50,
      mooring_hours: 1.25,
      connect_hours: 1.00,
      cooldown_hours: 2.00,
      ramp_up_hours: 1.00,
      ramp_down_hours: 1.00,
      line_purge_hours: 5.00,
      disconnect_hours: 1.00,
      unmooring_depart_hours: 1.50,
      non_cargo_hours: 13.25,
      ramp_overhead_hours: 1.00,
    },
    RC3: {
      approach_turning_hours: 1.50,
      mooring_hours: 1.25,
      connect_hours: 1.00,
      cooldown_hours: 2.00,
      ramp_up_hours: 1.00,
      ramp_down_hours: 1.00,
      line_purge_hours: 5.00,
      disconnect_hours: 1.00,
      unmooring_depart_hours: 1.50,
      non_cargo_hours: 13.25,
      ramp_overhead_hours: 1.00,
    },
    RC4: {
      approach_turning_hours: 1.50,
      mooring_hours: 1.25,
      connect_hours: 1.00,
      cooldown_hours: 2.00,
      ramp_up_hours: 1.00,
      ramp_down_hours: 1.00,
      line_purge_hours: 5.00,
      disconnect_hours: 1.00,
      unmooring_depart_hours: 1.50,
      non_cargo_hours: 13.25,
      ramp_overhead_hours: 1.00,
    },
  },
};

/**
 * Klasifikasi ukuran kapal LNGC berdasarkan kapasitas tangki kargo (m3)
 */
function getVesselSizeClass(capacityM3) {
  const cap = Number(capacityM3) || 0;
  if (cap < 30000) return 'kecil';
  if (cap <= 100000) return 'menengah';
  return 'besar';
}

/**
 * Normalisasi string tipe RC ke 'RC1' | 'RC2' | 'RC3' | 'RC4'
 */
function normalizeRcKey(rcType) {
  if (!rcType) return 'RC1';
  const clean = String(rcType).toUpperCase().replace(/[^A-Z0-9]/g, '');
  if (clean.includes('RC2')) return 'RC2';
  if (clean.includes('RC3')) return 'RC3';
  if (clean.includes('RC4')) return 'RC4';
  return 'RC1';
}

/**
 * Evaluasi laju pompa kargo kapal (Q_ship) sesuai catatan spesifik di database Excel:
 * - Kecil (< 30k)    : Gunakan nilai actual transferRateM3H kapal (tidak dipaksa proxy 850)
 * - Menengah (30-100k): Capping maksimum 5,000 m3/h jika pompa > 5,000 m3/h
 * - Besar (> 100k)   : Capping maksimum 10,000 m3/h jika pompa > 10,000 m3/h
 */
function getCappedVesselPumpRate(vessel) {
  const cap = Number(vessel?.capacityM3) || 0;
  const rawRate = Number(vessel?.transferRateM3H) || (cap > 0 ? Math.max(200, cap / 10) : 1000);
  const sizeClass = getVesselSizeClass(cap);

  if (sizeClass === 'kecil') {
    return rawRate;
  } else if (sizeClass === 'menengah') {
    return Math.min(rawRate, 5000);
  } else {
    return Math.min(rawRate, 10000);
  }
}

/**
 * Mengambil parameter durasi non-cargo dan ramp overhead untuk kombinasi ukuran kapal & RC
 */
function getActivityDurations(sizeClass, rcKey) {
  const sc = PORT_DURATION_MATRIX[sizeClass] || PORT_DURATION_MATRIX.kecil;
  const rc = sc[rcKey] || sc.RC1;
  return { ...rc };
}

/**
 * Menghitung rincian durasi 8 aktivitas untuk satu kali port call
 * 
 * @param {Object} params
 * @param {string} params.portName - Nama pelabuhan/lokasi
 * @param {string} params.portRole - 'TERMINAL' | 'DEMAND' | 'HUB_STS_UNLOAD' | 'HUB_STS_LOAD'
 * @param {string} params.action - 'Muat (Loading)' | 'Bongkar (Unloading)'
 * @param {string} params.rcType - 'RC1' | 'RC2' | 'RC3' | 'RC4'
 * @param {Object} params.vessel - Objek spesifikasi kapal
 * @param {number} params.transferVolumeM3 - Volume kargo yang dimuat/dibongkar (m3)
 * @param {number} [params.shorePumpRate] - Laju alir fasilitas darat/shore/FSRU/FSU jika ada
 * @param {number} [params.riskFactor=0] - Faktor risiko durasi (misal impact P2_II.2 / P2_II.5)
 */
function calculatePortCallDuration({
  portName,
  portRole = 'DEMAND',
  action = 'Bongkar (Unloading)',
  rcType = 'RC1',
  vessel,
  transferVolumeM3 = 0,
  shorePumpRate = null,
  riskFactor = 0,
}) {
  const vesselCap = Number(vessel?.capacityM3) || 0;
  const sizeClass = getVesselSizeClass(vesselCap);
  const rcKey = normalizeRcKey(rcType);
  const baseDurations = getActivityDurations(sizeClass, rcKey);

  // Evaluasi Laju Pompa Kapal & Laju Efektif Q_eff
  const qShip = getCappedVesselPumpRate(vessel);
  const qShore = (shorePumpRate != null && Number(shorePumpRate) > 0) ? Number(shorePumpRate) : qShip;
  const qEff = Math.min(qShip, qShore);

  const vol = Math.max(0, Number(transferVolumeM3) || 0);

  // Perhitungan Durasi Pemompaan Kargo Sesuai Formula Excel:
  // T_cargo = (V / Q_eff) + 0.5 * (t_rampup + t_rampdown)
  // Plateau (bulk) pumping = max(0, (V / Q_eff) - 0.5 * (t_rampup + t_rampdown))
  const tRampUp = baseDurations.ramp_up_hours;
  const tRampDown = baseDurations.ramp_down_hours;
  const rampOverhead = 0.5 * (tRampUp + tRampDown);

  let bulkPumpingHours = 0;
  let totalCargoHours = 0;

  if (vol > 0 && qEff > 0) {
    const rawPumpingHours = vol / qEff;
    bulkPumpingHours = Math.max(0, rawPumpingHours - rampOverhead);
    totalCargoHours = bulkPumpingHours + tRampUp + tRampDown;
  }

  // Faktor Risiko Tambahan Durasi (bila ada skenario risiko)
  const rfMultiplier = 1 + Math.max(0, Number(riskFactor) || 0);

  const approachHours = parseFloat((baseDurations.approach_turning_hours * rfMultiplier).toFixed(3));
  const mooringHours = parseFloat((baseDurations.mooring_hours * rfMultiplier).toFixed(3));
  const connectHours = parseFloat((baseDurations.connect_hours * rfMultiplier).toFixed(3));
  const cooldownHours = parseFloat((baseDurations.cooldown_hours * rfMultiplier).toFixed(3));
  const linePurgeHours = parseFloat((baseDurations.line_purge_hours * rfMultiplier).toFixed(3));
  const disconnectHours = parseFloat((baseDurations.disconnect_hours * rfMultiplier).toFixed(3));
  const departureHours = parseFloat((baseDurations.unmooring_depart_hours * rfMultiplier).toFixed(3));

  const nonCargoHours = parseFloat((
    approachHours +
    mooringHours +
    connectHours +
    cooldownHours +
    linePurgeHours +
    disconnectHours +
    departureHours
  ).toFixed(3));

  // Cargo hours dengan risk multiplier pada proses transfer
  const finalCargoHours = parseFloat((totalCargoHours * rfMultiplier).toFixed(3));
  const finalBulkHours = parseFloat((bulkPumpingHours * rfMultiplier).toFixed(3));
  const finalRampUp = parseFloat((tRampUp * rfMultiplier).toFixed(3));
  const finalRampDown = parseFloat((tRampDown * rfMultiplier).toFixed(3));

  const totalPortStayHours = parseFloat((nonCargoHours + finalCargoHours).toFixed(3));

  return {
    portName,
    portRole,
    action,
    rcType: rcKey,
    vesselSizeClass: sizeClass,
    vesselCapacityM3: vesselCap,
    volumeTransferredM3: parseFloat(vol.toFixed(2)),
    qShipM3H: Math.round(qShip),
    qShoreM3H: Math.round(qShore),
    qEffM3H: Math.round(qEff),
    bottleneck: qShip <= qShore ? `Pompa Kapal (${vessel?.name || 'LNGC'})` : `Fasilitas Shore/Jetty (${portName})`,
    
    // Rincian 8 Aktivitas:
    approach_turning_hours: approachHours,
    mooring_hours: mooringHours,
    connect_hours: connectHours,
    cooldown_hours: cooldownHours,
    ramp_up_hours: finalRampUp,
    bulk_pumping_hours: finalBulkHours,
    ramp_down_hours: finalRampDown,
    cargo_transfer_hours: finalCargoHours,
    line_purge_hours: linePurgeHours,
    disconnect_hours: disconnectHours,
    unmooring_depart_hours: departureHours,

    // Rekapitulasi:
    non_cargo_hours: nonCargoHours,
    total_port_stay_hours: totalPortStayHours,
    total_port_stay_minutes: Math.round(totalPortStayHours * 60),
    riskFactorApplied: riskFactor,
  };
}

/**
 * Menyelesaikan kalkulasi penjadwalan siklus RTD, alokasi muatan per spoke, dan rincian port operations
 * Mendukung 3 Metode Operasi: Point-to-Point (P2P), Milk-Run, dan Hub-and-Spoke.
 * 
 * Formula Solusi Terpadu:
 * T_total = (T_sailing + T_fixed_noncargo + Delta_t_ramp) / (1 - K)
 * RTD = T_total / 24
 * 
 * @param {Object} input
 */
function solveVoyageScheduleAndPortOperations({
  route,
  terminal,
  vessel,
  demandBBTUD,
  isP2P = false,
  sailingTime = 0,
  legs = [],
  params = {},
  terminalPumpRate = null,
  destPumpRateMap = {},
  rcTypeMap = {},
  defaultRcType = 'RC1',
  riskDB = null,
  getRiskImpact = null,
}) {
  const vesselCap = Number(vessel?.capacityM3) || 0;
  const dynMmbtuPerM3 = Number(params?.mmbtuPerM3) > 0
    ? Number(params.mmbtuPerM3)
    : getLngEnergyFactors(terminal || 'Badak NGL Bontang', params?.lngPropsMap).mmbtuPerM3;
  const sizeClass = getVesselSizeClass(vesselCap);
  const qShip = getCappedVesselPumpRate(vessel);

  // Tentukan Laju Pompa Efektif Terminal (Loading Port selalu RC1)
  const qShoreTerminal = (terminalPumpRate != null && Number(terminalPumpRate) > 0) ? Number(terminalPumpRate) : qShip;
  const qEffLoading = Math.min(qShip, qShoreTerminal);

  // Evaluasi Parameter Durasi Terminal (RC1)
  const termBaseDurations = getActivityDurations(sizeClass, 'RC1');
  const termFixedNonCargo = termBaseDurations.non_cargo_hours;
  const termRampOverhead = termBaseDurations.ramp_overhead_hours;

  // Evaluasi Risk Factors bila ada (Selaras Excel Kalibrasi Simulasi Plus Risk [U5]/[U6]: Muat = II.2 P2, Bongkar = II.5 P2)
  const riskLoadFactor = (getRiskImpact && riskDB) ? (getRiskImpact(riskDB, 'P2_Durasi', 'II.2') || 0) : 0;
  const riskUnloadFactor = (getRiskImpact && riskDB) ? (getRiskImpact(riskDB, 'P2_Durasi', 'II.5') || 0) : 0;

  const portCallsBreakdown = [];

  let totalLoadingTime = 0;
  let totalTimeHour = 0;
  let RTD = 0;

  if (isP2P) {
    // -------------------------------------------------------------
    // POINT-TO-POINT (P2P) METHOD:
    // Kapal melayani spoke secara shuttle bergantian: Terminal -> Spoke 1 -> Terminal -> Spoke 2 ...
    // Tiap spoke memiliki outLeg dan retLeg, serta 2 port calls (1 terminal load + 1 spoke unload).
    // -------------------------------------------------------------
    let sumBaseSailH = 0;
    route.forEach((loc) => {
      const outLeg = legs.find(l => !l.isBallast && (l.dest === loc || (l.origin === terminal && l.dest === loc)));
      const retLeg = legs.find(l => l.isBallast && (l.origin === loc || (l.dest === terminal && l.origin === loc)));
      sumBaseSailH += ((outLeg?.hours || 0) + (retLeg?.hours || 0));
    });
    // Bila sailingTime diberikan (misal membawa faktor risiko cuaca Holtrop & Mennen), gunakan sailingTime berisiko:
    const totalTripSailH = (Number(sailingTime) > 0) ? Number(sailingTime) : sumBaseSailH;
    const sailScale = (sumBaseSailH > 0 && totalTripSailH > 0) ? (totalTripSailH / sumBaseSailH) : 1;

    let sumFixedNonCargoAndRamp = 0;
    let K_cycle = 0;

    route.forEach((loc) => {
      const demLocM3Day = ((demandBBTUD[loc] || 0) / dynMmbtuPerM3) * 1000;
      const qDest = destPumpRateMap[loc] || qShip;
      const qEffUnload = Math.min(qShip, qDest);

      const spokeRcKey = normalizeRcKey(rcTypeMap[loc] || defaultRcType);
      const spokeBaseDurations = getActivityDurations(sizeClass, spokeRcKey);

      // Terminal Loading Port Call fixed hours untuk trip ini:
      const tFixedTerm = (termFixedNonCargo + termRampOverhead) * (1 + riskLoadFactor);
      // Spoke Unloading Port Call fixed hours:
      const tFixedSpoke = (spokeBaseDurations.non_cargo_hours + spokeBaseDurations.ramp_overhead_hours) * (1 + riskUnloadFactor);

      sumFixedNonCargoAndRamp += (tFixedTerm + tFixedSpoke);

      // Faktor pemompaan per jam rotasi:
      const effLoadRisk = qEffLoading / (1 + riskLoadFactor);
      const effUnloadRisk = qEffUnload / (1 + riskUnloadFactor);
      K_cycle += (demLocM3Day / 24.0) * ((1.0 / effLoadRisk) + (1.0 / effUnloadRisk));
    });

    totalTimeHour = K_cycle < 0.95 ? ((totalTripSailH + sumFixedNonCargoAndRamp) / (1.0 - K_cycle)) : (totalTripSailH + sumFixedNonCargoAndRamp + 1.0);
    RTD = totalTimeHour / 24.0;

    // Hitung rincian per port call dan pasang ke legs
    let sumTotalPortHours = 0;
    let totalCargoTransportedM3 = 0;

    route.forEach((loc) => {
      const demLocM3Day = ((demandBBTUD[loc] || 0) / dynMmbtuPerM3) * 1000;
      const cargoM3_k = demLocM3Day * RTD;
      totalCargoTransportedM3 += cargoM3_k;

      const qDest = destPumpRateMap[loc] || qShip;
      const spokeRcKey = normalizeRcKey(rcTypeMap[loc] || defaultRcType);

      // Port Call 1: Unloading di Spoke Destination
      const unloadCall = calculatePortCallDuration({
        portName: loc,
        portRole: 'DEMAND',
        action: 'Bongkar (Unloading)',
        rcType: spokeRcKey,
        vessel,
        transferVolumeM3: cargoM3_k,
        shorePumpRate: qDest,
        riskFactor: riskUnloadFactor,
      });
      portCallsBreakdown.push(unloadCall);

      // Port Call 2: Loading di Terminal Asal untuk spoke ini
      const loadCall = calculatePortCallDuration({
        portName: terminal,
        portRole: 'TERMINAL',
        action: 'Muat (Loading)',
        rcType: 'RC1',
        vessel,
        transferVolumeM3: cargoM3_k,
        shorePumpRate: qShoreTerminal,
        riskFactor: riskLoadFactor,
      });
      portCallsBreakdown.push(loadCall);

      const outLeg = legs.find(l => !l.isBallast && (l.dest === loc || (l.origin === terminal && l.dest === loc)));
      const retLeg = legs.find(l => l.isBallast && (l.origin === loc || (l.dest === terminal && l.origin === loc)));
      const tripSailH = ((outLeg?.hours || 0) + (retLeg?.hours || 0)) * sailScale;
      const tripHours_k = tripSailH + unloadCall.total_port_stay_hours + loadCall.total_port_stay_hours;

      if (outLeg) {
        outLeg.portHours = parseFloat(unloadCall.total_port_stay_hours.toFixed(3));
        outLeg.portMinutes = unloadCall.total_port_stay_minutes;
        outLeg.cargoM3 = parseFloat(cargoM3_k.toFixed(2));
        outLeg.portAction = 'Bongkar (Unloading)';
        outLeg.pumpRate = unloadCall.qEffM3H;
        outLeg.tripHours = parseFloat(tripHours_k.toFixed(2));
        outLeg.portOperations = unloadCall;
      }
      if (retLeg) {
        retLeg.portHours = parseFloat(loadCall.total_port_stay_hours.toFixed(3));
        retLeg.portMinutes = loadCall.total_port_stay_minutes;
        retLeg.cargoM3 = parseFloat(cargoM3_k.toFixed(2));
        retLeg.portAction = 'Muat (Loading)';
        retLeg.pumpRate = loadCall.qEffM3H;
        retLeg.tripHours = parseFloat(tripHours_k.toFixed(2));
        retLeg.portOperations = loadCall;
      }

      sumTotalPortHours += (unloadCall.total_port_stay_hours + loadCall.total_port_stay_hours);
    });

    totalLoadingTime = sumTotalPortHours;

  } else {
    // -------------------------------------------------------------
    // MILK-RUN METHOD:
    // 1 kapal berlayar melayani satu putaran berurutan: Terminal -> Stop 1 -> Stop 2 ... -> Terminal
    // 1 Port Call Loading di Terminal + N Port Calls Unloading di masing-masing Demand Stop
    // -------------------------------------------------------------
    let sumFixedNonCargoAndRamp = (termFixedNonCargo + termRampOverhead) * (1 + riskLoadFactor);
    let sumDemandK = 0;
    let totalDemandM3Day = 0;

    route.forEach((loc) => {
      const demLocM3Day = ((demandBBTUD[loc] || 0) / dynMmbtuPerM3) * 1000;
      totalDemandM3Day += demLocM3Day;

      const qDest = destPumpRateMap[loc] || qShip;
      const qEffUnload = Math.min(qShip, qDest);

      const spokeRcKey = normalizeRcKey(rcTypeMap[loc] || defaultRcType);
      const spokeBaseDurations = getActivityDurations(sizeClass, spokeRcKey);

      const tFixedSpoke = (spokeBaseDurations.non_cargo_hours + spokeBaseDurations.ramp_overhead_hours) * (1 + riskUnloadFactor);
      sumFixedNonCargoAndRamp += tFixedSpoke;

      const effLoadRisk = qEffLoading / (1 + riskLoadFactor);
      const effUnloadRisk = qEffUnload / (1 + riskUnloadFactor);
      sumDemandK += (demLocM3Day / 24.0) * ((1.0 / effLoadRisk) + (1.0 / effUnloadRisk));
    });

    totalTimeHour = sumDemandK < 0.95 ? ((sailingTime + sumFixedNonCargoAndRamp) / (1.0 - sumDemandK)) : (sailingTime + sumFixedNonCargoAndRamp + 1.0);
    RTD = totalTimeHour / 24.0;

    const totalCargoM3 = totalDemandM3Day * RTD;

    // 1. Port Call Loading di Terminal
    const termLoadCall = calculatePortCallDuration({
      portName: terminal,
      portRole: 'TERMINAL',
      action: 'Muat (Loading)',
      rcType: 'RC1',
      vessel,
      transferVolumeM3: totalCargoM3,
      shorePumpRate: qShoreTerminal,
      riskFactor: riskLoadFactor,
    });
    portCallsBreakdown.push(termLoadCall);

    let sumTotalPortHours = termLoadCall.total_port_stay_hours;

    // 2. Port Call Unloading di tiap Spoke
    legs.forEach((leg) => {
      if (leg.dest !== terminal) {
        const demLocM3Day = ((demandBBTUD[leg.dest] || 0) / dynMmbtuPerM3) * 1000;
        const cargoM3_loc = demLocM3Day * RTD;
        const qDest = destPumpRateMap[leg.dest] || qShip;
        const spokeRcKey = normalizeRcKey(rcTypeMap[leg.dest] || defaultRcType);

        const unloadCall = calculatePortCallDuration({
          portName: leg.dest,
          portRole: 'DEMAND',
          action: 'Bongkar (Unloading)',
          rcType: spokeRcKey,
          vessel,
          transferVolumeM3: cargoM3_loc,
          shorePumpRate: qDest,
          riskFactor: riskUnloadFactor,
        });
        portCallsBreakdown.push(unloadCall);

        leg.portHours = parseFloat(unloadCall.total_port_stay_hours.toFixed(3));
        leg.portMinutes = unloadCall.total_port_stay_minutes;
        leg.cargoM3 = parseFloat(cargoM3_loc.toFixed(2));
        leg.portAction = 'Bongkar (Unloading)';
        leg.pumpRate = unloadCall.qEffM3H;
        leg.portOperations = unloadCall;

        sumTotalPortHours += unloadCall.total_port_stay_hours;
      } else {
        // Leg kepulangan menuju terminal
        leg.portHours = parseFloat(termLoadCall.total_port_stay_hours.toFixed(3));
        leg.portMinutes = termLoadCall.total_port_stay_minutes;
        leg.cargoM3 = 0;
        leg.portAction = 'Kepulangan (Ballast) / Sandar Terminal Asal';
        leg.pumpRate = termLoadCall.qEffM3H;
        leg.portOperations = termLoadCall;
      }
    });

    totalLoadingTime = sumTotalPortHours;
  }

  // Ringkasan Port Stay untuk UI & Laporan
  const portStaySummary = {
    totalPortStayHours: parseFloat(totalLoadingTime.toFixed(3)),
    totalPortStayDays: parseFloat((totalLoadingTime / 24.0).toFixed(3)),
    sailingHours: parseFloat(sailingTime.toFixed(3)),
    sailingDays: parseFloat((sailingTime / 24.0).toFixed(3)),
    totalRotationHours: parseFloat(totalTimeHour.toFixed(3)),
    rtdDays: parseFloat(RTD.toFixed(3)),
    numPortCalls: portCallsBreakdown.length,
    vesselSizeClass: sizeClass,
    cappedVesselPumpRateM3H: Math.round(qShip),
    portCalls: portCallsBreakdown,
  };

  return {
    totalLoadingTime: parseFloat(totalLoadingTime.toFixed(3)),
    totalTimeHour: parseFloat(totalTimeHour.toFixed(3)),
    RTD: parseFloat(RTD.toFixed(3)),
    portCallsBreakdown,
    portStaySummary,
  };
}

module.exports = {
  PORT_DURATION_MATRIX,
  getVesselSizeClass,
  normalizeRcKey,
  getCappedVesselPumpRate,
  getActivityDurations,
  calculatePortCallDuration,
  solveVoyageScheduleAndPortOperations,
};

