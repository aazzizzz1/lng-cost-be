'use strict';
/**
 * Operasi armada yang dipakai bersama oleh simulator horizon Layer 2 (milk-run / point-to-point dan hub-spoke):
 * geometri leg, antrean berth, kunjungan pelabuhan (TOM), pelayaran (VWRM) termasuk rute penghindar cuaca, dan agregat detailnya.
 * Satu implementasi → ketiga topologi menghadapi aturan cuaca yang sama persis, sehingga perbandingannya adil.
 */
const { simulatePortCall } = require('./tomPortCallSimulator');
const { simulateLeg, nmBetween } = require('./vwrmEngine');
const { recordSail, recordTransfer, recordHold } = require('./cargoLedger');
const { recordIdle, EVENTS } = require('./idleLedger');

const PORT_WAITS = new Set(['WAIT_BERTH', 'WAIT_CONNECT', 'CARGO_STOPPED', 'WAIT_DEPARTURE']);

/** @param {object} a { cfg, terminal, nodes (lokasi penerima/hub), zeroDev } */
function createFleetOps({ cfg, terminal, nodes, zeroDev = false }) {
  const tomOpt = cfg.tomOptions || {};
  const wx = cfg.weather;
  const H = cfg.horizonDays * 24;
  // BOG memakai BOR yang sama sepanjang siklus, seperti Layer 1: berlayar bermuatan, berlayar kosong, muat, bongkar, antre, menunggu.
  // Faktor ini hanya untuk kapal yang diam di pelabuhan. 0 = hanya saat berlayar (paritas workbook Excel dan uji zero-deviation).
  const portBorFactor = zeroDev ? 0 : Math.min(1, Math.max(0, Number(cfg.params?.port_bor_factor ?? 1)));

  // Tangki kapal yang menguap sampai 0%: kapal gagal (evaluatePass). Satu kejadian tiap kali tangki habis.
  const tankEmpty = [];
  /** Kurangi muatan sebesar BOG pada [t0, t1], sampai tangki kosong. `what` = { code, label, site } kegiatan kapal saat itu. */
  const boilOff = (v, t0, t1, factor, what) => {
    const perH = (v.cap * v.borDay * factor) / 24;
    const m3 = Math.min(v.cargo, perH * Math.max(0, t1 - t0));
    if (!(m3 > 0)) return 0;
    v.cargo -= m3; v.bogLossM3 += m3;
    const tH = t0 + m3 / perH;
    if (v.cargo <= 1e-9) {
      v.cargo = 0;
      if (tH <= H) {
        tankEmpty.push({ unit: v.name, tH: +tH.toFixed(2), ...what });
        pushEvt({ tH: +tH.toFixed(2), vessel: v.name, layer: 'FLEET', site: what.site, summary: `Tangki kapal habis menguap (0%) saat: ${what.label}` });
      }
    }
    return m3;
  };
  /** BOG selama kapal diam pada [t0, t1], dipotong di akhir horizon. */
  const holdBog = (v, t0, t1, what, weather = false) => {
    const end = Math.min(t1, H);
    const m3 = end > t0 ? boilOff(v, t0, end, portBorFactor, what) : 0;
    if (!(m3 > 0)) return 0;
    if (cfg.recordTrack !== false) recordHold(v, t0, end, m3, weather);
    return m3;
  };
  /** Kejadian menunggu di luar kunjungan pelabuhan (tangki penuh, stok hub, antre dermaga, jadwal bergilir). */
  const idle = (v, code, t0, t1, site, cause) => recordIdle(v, H, { code, t0, t1, site, cause, bogM3: code === 'STAGGER' ? 0 : holdBog(v, t0, t1, { code, label: EVENTS[code][1], site }) });
  /** Susut dan kejadian menunggu untuk fase-fase satu kunjungan, termasuk saat LNG dipindahkan. */
  const holdPhases = (v, phases, pc, site) => {
    for (const m of phases) {
      const waiting = PORT_WAITS.has(m.code);
      const m3 = holdBog(v, m.startH, m.endH, { code: m.code, label: waiting ? EVENTS[m.code][1] : m.label, site }, waiting);
      if (!waiting) { v.bogBerthM3 = (v.bogBerthM3 || 0) + m3; continue; }
      const hs = (pc.envSeries || []).filter((e) => e.tH + 3 > m.startH && e.tH < m.endH && e.hs != null).map((e) => e.hs);
      const note = m.note || (m.code === 'CARGO_STOPPED' ? [...pc.milestones].reverse().find((x) => x.code === 'CARGO_STOP' && x.startH <= m.startH)?.note : null);
      recordIdle(v, H, { code: /^(UNKNOWN_HOLD|HOLD_NOT)|tidak compatible/.test(note || '') ? 'DATA_HOLD' : m.code, t0: m.startH, t1: m.endH, site, cause: note, hsMaxM: hs.length ? Math.max(...hs) : null, bogM3: m3 });
    }
  };

  const legKey = (a, b) => `${a}|${b}`;
  const nodeByName = new Map([[terminal.name, terminal], ...nodes.map((s) => [s.name, s])]);
  const posOf = (name) => { const s = nodeByName.get(name); return [s.lat, s.lon]; };
  const legOf = (a, b) => {
    const fromPos = posOf(a), toPos = posOf(b);
    let L = cfg.legs?.[legKey(a, b)];
    // L2-04: rute A* simetris — bila arah ini belum dihitung engine, pakai geometri arah BALIK (dibalik urutannya),
    // agar P2P (Terminal→S→Terminal) dan milk-run memakai basis jarak yang SAMA (jangan haversine utk satu arah, A* utk arah lain).
    let reversed = false;
    if (!(L && Array.isArray(L.waypoints) && L.waypoints.length > 1)) {
      const Lr = cfg.legs?.[legKey(b, a)];
      if (Lr && Array.isArray(Lr.waypoints) && Lr.waypoints.length > 1) { L = { nm: Lr.nm, waypoints: [...Lr.waypoints].reverse() }; reversed = true; }
      else if (!L && Number.isFinite(Lr?.nm)) L = { nm: Lr.nm };
    }
    if (L && Array.isArray(L.waypoints) && L.waypoints.length > 1) return { from: a, to: b, nm: L.nm, waypoints: L.waypoints, fromPos, toPos, source: reversed ? 'engine-A*(balik)' : 'engine-A*' };
    return { from: a, to: b, nm: (L?.nm) || nmBetween(fromPos, toPos) * 1.15, waypoints: [fromPos, toPos], fromPos, toPos, source: L?.nm ? 'engine-nm' : 'haversine×1.15' };
  };
  // Geometri rute per leg untuk playback (rute Layer 1/2 yang sama dengan yang dilayari VWRM), maks 600 titik per leg
  const playbackRoutes = {};
  const keepRoute = (leg) => {
    const k = legKey(leg.from, leg.to);
    if (playbackRoutes[k]) return;
    const w = leg.waypoints, step = Math.max(1, Math.ceil(w.length / 600));
    playbackRoutes[k] = { nm: +Number(leg.nm).toFixed(1), source: leg.source, waypoints: w.filter((_, i) => i % step === 0 || i === w.length - 1).map(([la, lo]) => [+Number(la).toFixed(4), +Number(lo).toFixed(4)]) };
  };

  const agg = { tom: { ocimf: { evaluatedH: 0, screenH: 0, alertH: 0, exceedH: 0, beamRiskH: 0, stops: 0, worst: null }, calls: 0, waitBerthH: 0, waitConnectH: 0, stoppedH: 0, stops: 0, restarts: 0, plannedEarlyStops: 0, aborted: 0, unknownHoldH: 0, contingencyH: 0, departureWaitH: 0, disconnectsUnderWeather: 0, assumedSteps: 0, steps: 0 }, vwrm: { legs: 0, shelterH: 0, shelters: 0, restrictedH: 0, rerouteNm: 0, reroutes: 0, delayDepartureH: 0, weatherExtraH: 0, maxHs: 0, maxWindKt: 0, contingencyH: 0, unknownH: 0, sailedNm: 0, nominalNm: 0, zoneH: {}, policy: null } };
  const keyEvents = [];
  // Detail per kunjungan (TOM) & per leg (VWRM) untuk UI & log Layer 2 — tidak ikut dipangkas seperti playback
  const tomCalls = [], vwrmLegs = [];
  const MAX_DETAIL = 600;
  const pushEvt = (e) => { if (keyEvents.length < 800) keyEvents.push(e); };
  const abortsByReason = {};

  // ── L2-06: kapasitas berth & antrean per lokasi ──
  // Jumlah berth = cfg.berthsByLoc[nama] / terminal.berths / site.berths (bawaan 1 = satu jetty SSLNG).
  // Operasi simultan dibatasi jumlah berth; kapal menunggu bila semua berth terisi (interval occupancy tercatat).
  const berthBusy = {};
  const berthsAt = (name) => {
    if (name === terminal.name) return Math.max(1, Number(cfg.terminal?.berths) || Number(cfg.berthsByLoc?.[name]) || 1);
    const s = nodeByName.get(name);
    return Math.max(1, Number(s?.berths) || Number(cfg.berthsByLoc?.[name]) || 1);
  };
  const berthFreeAt = (name, earliest) => {
    const K = berthsAt(name);
    const busy = (berthBusy[name] || []).filter((iv) => iv[1] > earliest + 1e-9);
    if (busy.length < K) return earliest;
    const cand = [earliest, ...busy.map((iv) => iv[1])].sort((x, y) => x - y);
    for (const tc of cand) { if (busy.filter((iv) => iv[0] <= tc + 1e-9 && iv[1] > tc + 1e-9).length < K) return tc; }
    return cand[cand.length - 1];
  };

  /**
   * Satu kunjungan pelabuhan (TOM). `node` = terminal atau lokasi (hub-spoke: feeder memuat di hub), `prof` = profil TOM kapal di node itu.
   */
  const portCall = (v, node, role, volume, qShore, prof) => {
    const atTerminal = node === terminal;
    const locName = node.name, lat = node.lat, lon = node.lon;
    // L2-06: tahan kapal di anchorage sampai ada berth bebas (antrean), lalu catat occupancy berth.
    // zeroDeviation: L1 tak memodelkan kontensi berth → lewati antrean (berth dianggap selalu tersedia).
    const freeAt = zeroDev ? v.t : berthFreeAt(locName, v.t);
    if (freeAt > v.t + 1e-9) {
      const qH = freeAt - v.t;
      v.segments.push({ type: 'QUEUE', role, site: locName, lat, lon, startH: +v.t.toFixed(2), endH: +freeAt.toFixed(2), note: 'Menunggu berth (antrean kapal)' });
      v.budget.berthQueueH = (v.budget.berthQueueH || 0) + qH; v.budget.idleH += qH;
      idle(v, 'BERTH_QUEUE', v.t, freeAt, locName);
      v.t = freeAt;
    }
    const pc = simulatePortCall({
      vessel: v.spec, profile: prof, arrivalH: v.t, volumeM3: volume, qEffM3h: Math.min(v.qShip, qShore || v.qShip), action: role === 'LOAD' ? 'LOAD' : 'UNLOAD',
      site: atTerminal
        ? { level: terminal.siteLevel || 'MS2', currentMs: terminal.siteCurrentMs, headingDeg: terminal.headingDeg, fetchKm: terminal.fetchKm }
        : { level: node.siteLevel, currentMs: node.siteCurrentMs, headingDeg: node.headingDeg, fetchKm: node.fetchKm },
      // samplePort (opsional): penyedia cuaca per lokasi (mis. validasi Excel) — bawaan sampel grid di koordinat lokasi
      weather: (tH, loc) => { const w = wx.samplePort ? wx.samplePort(tH, locName) : wx.sample(tH, lat, lon); return w ? { hs: w.wave, windKt: w.windKt, windDirDeg: w.windDirDeg, waveDirDeg: w.waveDirDeg, currentDirDeg: w.currentDirDeg, source: w.source } : null; },
      options: tomOpt,
    });
    // BOG selama kunjungan. Bongkar: semua fase sampai transfer selesai mengurangi LNG yang bisa dibongkar. Muat: sejak transfer mulai
    // dihitung setelah kargo masuk (afterTransfer).
    const phases = pc.milestones.filter((m) => m.endH > m.startH);
    const moves = pc.milestones.filter((m) => m.code === 'CARGO_TRANSFER');
    const cut = !moves.length ? Infinity : role === 'LOAD' ? moves[0].startH : moves[moves.length - 1].endH;
    holdPhases(v, phases.filter((m) => m.startH < cut), pc, locName);
    pc.phasesAfter = phases.filter((m) => m.startH >= cut);
    if (role === 'UNLOAD') {
      const avail = Math.max(0, v.cargo - v.heelOnboard), full = pc.transferredRawM3 ?? pc.transferredM3 ?? 0;
      if (full > avail + 1e-9) {
        const f = avail / full;
        pc.transferredRawM3 = full * f; pc.transferredM3 = (pc.transferredM3 || 0) * f;
        for (const m of moves) if (m.volumeM3) m.volumeM3 = Math.round(m.volumeM3 * f);
      }
    }
    const a = agg.tom; a.calls++;
    for (const k of ['waitBerthH', 'waitConnectH', 'stoppedH', 'stops', 'restarts', 'plannedEarlyStops', 'unknownHoldH', 'contingencyH', 'departureWaitH', 'disconnectsUnderWeather', 'assumedSteps', 'steps']) a[k] += pc.stats[k] || 0;
    if (pc.ocimf) {
      const tgt = atTerminal ? (agg.ocimfTerminal ||= { evaluatedH: 0, screenH: 0, alertH: 0, exceedH: 0, beamRiskH: 0, worst: null }) : (node.ocimf ||= { evaluatedH: 0, screenH: 0, alertH: 0, exceedH: 0, beamRiskH: 0, worst: null });
      for (const k of ['evaluatedH', 'screenH', 'alertH', 'exceedH', 'beamRiskH']) { tgt[k] += pc.ocimf[k]; a.ocimf[k] += pc.ocimf[k]; }
      a.ocimf.stops += pc.stats.ocimfStops || 0;
      for (const w of [tgt, a.ocimf]) if (pc.ocimf.worst && (!w.worst || pc.ocimf.worst.ratio > w.worst.ratio)) w.worst = { ...pc.ocimf.worst, tH: pc.ocimf.worst.tH, site: locName };
      tgt.mode = pc.ocimf.mode; tgt.headingKnown = pc.ocimf.headingKnown;
    }
    if (pc.aborted) { a.aborted++; abortsByReason[pc.abortReason] = (abortsByReason[pc.abortReason] || 0) + 1; }
    v.budget.portH += pc.portStayH; v.budget.tomWaitH += pc.stats.waitBerthH + pc.stats.waitConnectH + pc.stats.stoppedH + pc.stats.departureWaitH;
    const tomEvents = pc.events.filter((e) => !['CONTINUE', 'GO', 'GO_CONNECT', 'DEPART', 'START_TRANSFER', 'A01-B02', 'NORMAL_DISCONNECT', 'CALL_COMPLETED'].includes(e.decision));
    v.segments.push({ type: 'PORT', role, site: locName, lat, lon, startH: pc.arrivalH, endH: pc.departAtH, profileId: pc.profileId, profileStatus: pc.profileStatus, volumeM3: Math.round(pc.transferredM3), plannedM3: Math.round(pc.volumePlannedM3), weatherDelayH: pc.weatherDelayH, aborted: pc.aborted, events: tomEvents.slice(0, 30), milestones: pc.milestones });
    if (tomCalls.length < MAX_DETAIL) tomCalls.push({
      n: tomCalls.length + 1, unit: v.name, role, site: locName, profileId: pc.profileId,
      arrivalH: pc.arrivalH, departAtH: pc.departAtH, portStayH: pc.portStayH, nominalH: pc.nominalPortStayH, weatherDelayH: pc.weatherDelayH,
      volumeM3: Math.round(pc.transferredM3), plannedM3: Math.round(pc.volumePlannedM3), stops: pc.stats.stops, restarts: pc.stats.restarts,
      status: pc.aborted ? 'GAGAL' : (pc.weatherDelayH > 0.5 || pc.stats.stops) ? 'TERTUNDA' : 'BERHASIL', abortReason: pc.abortReason, milestones: pc.milestones, envSeries: pc.envSeries,
    });
    if (pc.weatherDelayH > 1 || pc.aborted || pc.stats.stops) pushEvt({ tH: pc.arrivalH, vessel: v.name, layer: 'TOM', site: locName, profile: pc.profileId, summary: `${role === 'LOAD' ? 'Muat' : 'Bongkar'}: tunda cuaca ${pc.weatherDelayH} j, stop ${pc.stats.stops}, restart ${pc.stats.restarts}${pc.aborted ? `, ABORT: ${pc.abortReason}` : ''}`, decisions: tomEvents.slice(0, 6).map((e) => `${e.decision}${e.breaches ? ` (${e.breaches.join(', ')})` : ''}`) });
    if (pc.aborted || (pc.stats.stops > 0) || pc.weatherDelayH > 0.5) v._tripBad = true; // L2-08
    // L2-06: catat interval occupancy berth [tiba, berangkat] agar kapal lain menunggu bila berth penuh.
    (berthBusy[locName] ||= []).push([pc.arrivalH, pc.departAtRawH ?? pc.departAtH]);
    v.t = pc.departAtRawH ?? pc.departAtH; // waktu tanpa pembulatan (pembulatan 0,01 j hanya untuk tampilan)
    return pc;
  };

  /** Tunda berangkat dan shelter di dalam satu pelayaran; BOG leg dibagi menurut jam. */
  const recordSailIdle = (v, leg, res, endT, legBogM3) => {
    const perH = endT > res.startH ? legBogM3 / (endT - res.startH) : 0;
    const noteOf = (mode, t) => [...res.events].reverse().find((e) => e.mode === mode && e.tH <= t + 0.01)?.note;
    const add = (code, t0, t1, site, cause, hsMaxM) => recordIdle(v, H, { code, t0, t1, site, cause, hsMaxM, bogM3: perH * Math.max(0, Math.min(t1, H) - t0) });
    const delay = res.stats.delayDepartureH || 0, sea = `${leg.from} → ${leg.to}`;
    if (delay > 0) add('DELAY_DEPARTURE', res.startH, res.startH + delay, leg.from, noteOf('WAIT_DEPARTURE', res.startH + delay));
    let left = res.stats.shelterH || 0;
    for (const p of res.track || []) if (p.mode === 'SHELTER' && p.heldH > 0) { add('SHELTER', p.tH - p.heldH, p.tH, sea, noteOf('SEEK_SHELTER', p.tH - p.heldH), p.hs ?? null); left -= p.heldH; }
    if (left > 0.5) add('SHELTER', res.startH + delay, res.startH + delay + left, sea, noteOf('SHELTER', endT)); // profil LEGACY tidak mencatat jam tiap shelter
  };

  const sail = async (v, to) => {
    const leg = legOf(v.at, to);
    const legWeather = (tH, lat, lon) => (wx.sampleLeg ? wx.sampleLeg(tH, leg.from, leg.to, lat, lon) : wx.sample(tH, lat, lon));
    // sampleLeg (opsional): cuaca per leg (validasi Excel); speedModel (opsional): model kecepatan eksplisit
    let res = simulateLeg({ vessel: v.spec, leg, startH: v.t, weather: legWeather, limits: cfg.vwrmLimits, options: cfg.vwrmOptions, policy: cfg.vwrmPolicy, speedModel: cfg.speedModel });
    // Opsi C (reroute penghindar-cuaca nyata): bila leg ini memicu reroute DAN tersedia router A* cuaca (cfg.weatherRouteFn),
    // hitung rute batimetri yang benar-benar menghindari sel Hs tinggi, lalu ULANGI leg di atas geometri nyata itu
    // (preRouted: tanpa penalti-jarak proxy). Satu lintasan maju → efek ke waktu/biaya/service level eksak.
    let sailedWaypoints = null;
    if (cfg.weatherRouteFn && res.stats && (res.stats.reroutes || 0) > 0 && Array.isArray(leg.waypoints) && leg.waypoints.length > 1) {
      try {
        const wr = await cfg.weatherRouteFn({ leg, vessel: v.spec, departTH: v.t, policy: res.policy, weather: legWeather });
        if (wr && Array.isArray(wr.waypoints) && wr.waypoints.length > 1 && Number(wr.nm) > 0) {
          const res2 = simulateLeg({ vessel: v.spec, leg: { ...leg, waypoints: wr.waypoints, nm: wr.nm }, startH: v.t, weather: legWeather, limits: cfg.vwrmLimits, options: cfg.vwrmOptions, policy: cfg.vwrmPolicy, speedModel: cfg.speedModel, preRouted: true });
          // Detour nyata = jarak rute A* penghindar-cuaca − jarak rute langsung engine yang sama (baseline weatherAvoid=null,
          // bukan leg.nm precomputed) → apel-ke-apel; hanya dianggap REROUTE bila kapal benar-benar memutar (> MIN_DETOUR_NM).
          const baseNm = Number(wr.baselineNm) > 0 ? Number(wr.baselineNm) : Number(leg.nm || 0);
          const detourNm = +(Number(wr.nm) - baseNm).toFixed(2);
          const MIN_DETOUR_NM = 1; // di bawah ini: A* tak menemukan jalur hindar berarti (sel Hs tinggi tak terhindari / rute sama)
          // Selalu pakai simulasi geometri nyata (res2). Hanya LABEL+hitung reroute bila detour benar-benar terjadi;
          // bila tidak, respons cuaca jujur jatuh ke shelter/dibatasi (bukan "reroute +0 NM" yang menyesatkan).
          if (detourNm > MIN_DETOUR_NM) {
            res2.stats.reroutes = Math.max(1, res2.stats.reroutes || 0);
            res2.stats.rerouteNm = Math.max(0, detourNm);
            res2.weatherRerouted = true;
            sailedWaypoints = wr.waypoints;
          }
          res = res2;
        }
      } catch (e) { /* fallback: pakai hasil reroute proxy (res) bila router gagal/badai mengepung */ }
    }
    const a = agg.vwrm; a.legs++;
    a.shelterH += res.stats.shelterH; a.shelters += res.stats.shelters; a.restrictedH += res.stats.restrictedH; a.rerouteNm += res.stats.rerouteNm; a.reroutes += res.stats.reroutes; a.delayDepartureH += res.stats.delayDepartureH; a.weatherExtraH += res.weatherExtraH; a.maxHs = Math.max(a.maxHs, res.stats.maxHs);
    a.contingencyH += res.stats.contingencyH || 0; a.unknownH += res.stats.unknownH || 0; a.maxWindKt = Math.max(a.maxWindKt, res.stats.maxWindKt || 0);
    a.sailedNm += res.sailedNm || 0; a.nominalNm += res.nm || 0; // L2-13 validasi VWRM: jarak layar realized vs nominal
    if (res.zoneH) for (const [z, h] of Object.entries(res.zoneH)) a.zoneH[z] = (a.zoneH[z] || 0) + h;
    if (res.policy && !a.policy) a.policy = { profile: res.policy.profile, limits: res.policy.limits, scenario: res.policy.scenario, basis: res.policy.basis, windAvoid: res.policy.windAvoid, hsLimitSource: res.policy.hsLimitSource || 'ROL', hsMax: res.policy.hsMax };
    // Waktu tambahan cuaca dipisah: BERHENTI (shelter + tunda berangkat → downtime) vs LAMBAT (speed loss, dibatasi, reroute,
    // manuver, contingency → kapal tetap berlayar; memperpanjang siklus, bukan downtime). weatherExtraH sudah mencakup tunda berangkat.
    const stopH = (res.stats.shelterH || 0) + (res.stats.delayDepartureH || 0);
    v.budget.sailingH += res.durationH - stopH; v.budget.vwrmWeatherH += res.weatherExtraH;
    v.budget.vwrmStopH += stopH; v.budget.vwrmSlowH += Math.max(0, res.weatherExtraH - stopH);
    if (cfg.recordTrack !== false) keepRoute(leg);
    v.segments.push({ type: 'SAIL', from: leg.from, to: leg.to, startH: res.startH, endH: res.endH, nm: res.sailedNm, nominalNm: res.nm, routeSource: sailedWaypoints ? 'engine-A*(cuaca)' : leg.source, laden: v.cargo > v.heelOnboard + 1, track: cfg.recordTrack === false ? undefined : res.track, events: res.events.filter((e) => e.mode !== 'NORMAL'), weatherRerouted: !!sailedWaypoints, sailedWaypoints: (cfg.recordTrack === false || !sailedWaypoints) ? undefined : sailedWaypoints });
    a.maneuverH = (a.maneuverH || 0) + (res.stats.maneuverH || 0); a.maneuvers = (a.maneuvers || 0) + (res.stats.maneuvers || 0);
    if (vwrmLegs.length < MAX_DETAIL) {
      const st = res.stats;
      const status = st.contingencyH > 0 ? 'DISRUPSI' : (st.shelters || st.reroutes || st.delayDepartureH || st.maneuvers) ? 'RESPON CUACA' : st.restrictedH > 0 ? 'DIBATASI' : 'NORMAL';
      vwrmLegs.push({
        n: vwrmLegs.length + 1, unit: v.name, from: leg.from, to: leg.to, laden: v.cargo > v.heelOnboard + 1, routeSource: leg.source,
        startH: res.startH, endH: res.endH, durationH: res.durationH, nominalH: res.nominalH, extraH: res.weatherExtraH, nm: res.nm, sailedNm: res.sailedNm,
        stats: { shelters: st.shelters, shelterH: st.shelterH, reroutes: st.reroutes, rerouteNm: st.rerouteNm, delayDepartureH: st.delayDepartureH, restrictedH: st.restrictedH, maneuvers: st.maneuvers || 0, maneuverH: st.maneuverH || 0, contingencyH: st.contingencyH, unknownH: st.unknownH, maxHs: st.maxHs, maxWindKt: st.maxWindKt },
        status, events: res.events.filter((e) => !['CONTINUE', 'NORMAL'].includes(e.mode)).slice(0, 40), track: res.track,
      });
    }
    if (res.stats.shelters || res.stats.reroutes || res.stats.delayDepartureH || res.stats.contingencyH) pushEvt({ tH: res.startH, vessel: v.name, layer: 'VWRM', site: `${leg.from} → ${leg.to}`, summary: `Shelter ${res.stats.shelters}× (${res.stats.shelterH} j), reroute ${res.stats.reroutes}× (+${res.stats.rerouteNm} NM), tunda berangkat ${res.stats.delayDepartureH} j${res.stats.contingencyH ? `, contingency ${res.stats.contingencyH} j` : ''}`, decisions: res.events.filter((e) => !['NORMAL', 'CONTINUE', 'DEPART'].includes(e.mode)).slice(0, 6).map((e) => `${e.zone ? `${e.zone} ` : ''}${e.mode}: ${e.note || `Hs ${e.hs} m`}`) });
    // BOG selama pelayaran, bermuatan maupun kosong — L2-12: akumulasi kehilangan untuk neraca energi
    const endT = res.endRawH ?? res.endH; // waktu tanpa pembulatan
    const cargoBefore = v.cargo;
    boilOff(v, res.startH, endT, 1, { code: 'SAIL', label: `Berlayar ${cargoBefore > v.heelOnboard + 1 ? 'bermuatan' : 'kosong'} ${leg.from} → ${leg.to}`, site: `${leg.from} → ${leg.to}` });
    if (cfg.recordTrack !== false) recordSail(v, res, cargoBefore, v.cargo, sailedWaypoints ? res.stats.rerouteNm || 0 : 0);
    recordSailIdle(v, leg, res, endT, cargoBefore - v.cargo);
    if ((res.stats.shelters > 0) || ((res.stats.contingencyH || 0) > 0) || ((res.stats.delayDepartureH || 0) > 0)) v._tripBad = true; // L2-08
    v.at = to; v.t = endT;
  };

  /** Dipanggil setelah simulator mengubah v.cargo: catat volume yang berpindah, lalu susut dan tunggu sesudah transfer. */
  const afterTransfer = (v, pc, role, m3, site) => {
    if (cfg.recordTrack !== false) recordTransfer(v, pc, role, m3);
    holdPhases(v, pc.phasesAfter || [], pc, site);
  };

  return { tankEmpty, agg, keyEvents, pushEvt, abortsByReason, tomCalls, vwrmLegs, playbackRoutes, legOf, portCall, sail, idle, afterTransfer };
}

const CALL_H = 12; // perkiraan lama satu kunjungan di luar waktu transfer

/** Jam dari mulai muat sampai kargo diterima di tiap lokasi rute `names` (names[0] = tempat muat). */
function deliveryLeadH(v, names, legOf) {
  const lead = {};
  let t = CALL_H + v.loadM3 / v.qShip;
  for (let i = 1; i < names.length; i++) { t += legOf(names[i - 1], names[i]).nm / (Number(v.spec.speedKnot) || 14) + CALL_H; if (!(names[i] in lead)) lead[names[i]] = t; }
  return lead;
}

/**
 * Titik pesan ulang: true bila stok suatu lokasi akan habis sebelum kargo berikutnya tiba (+ cadangan 10% siklus, minimal 12 jam).
 * Kapal lalu berangkat walau muatan belum penuh, sama dengan jadwal lean Layer 1 (tangki dirancang untuk satu siklus kapal).
 */
function needsDispatch(sites, lead, cycleH) {
  const spare = Math.max(12, 0.1 * (cycleH || 0));
  return sites.some((s) => s.demandM3h > 0 && (s.inv - s.heelM3) / s.demandM3h < (lead[s.name] || 0) + spare);
}

/**
 * Metrik cuaca yang dinormalkan. Jam shelter mentah tidak dapat dibandingkan antartopologi/demand karena jumlah kapal dan
 * jam layarnya berbeda (hub-spoke memakai 2–4 kapal), jadi dilaporkan per jam armada, per kapal dan per jam layar.
 */
function fleetWeatherRates({ agg, budget, fleetH, units, idle }) {
  const pct = (a, b) => (b > 0 ? +((100 * a) / b).toFixed(2) : 0);
  const sea = (budget.sailingH || 0) + (budget.vwrmStopH || 0);
  const downH = (budget.tomWaitH || 0) + (budget.vwrmStopH || 0);
  return {
    units, sailingH: +(budget.sailingH || 0).toFixed(1), sailedNm: Math.round(agg.vwrm.sailedNm),
    shelterHPerShip: +(agg.vwrm.shelterH / Math.max(1, units)).toFixed(1), shelterPctFleet: pct(agg.vwrm.shelterH, fleetH), shelterPctSea: pct(agg.vwrm.shelterH, sea),
    downtimePctFleet: pct(downH, fleetH), portWaitPctFleet: pct(budget.tomWaitH || 0, fleetH), slowPctFleet: pct(budget.vwrmSlowH || 0, fleetH),
    // Utilisasi = jam produktif saja (berlayar + operasi sandar). Menunggu cuaca di pelabuhan dulu ikut terhitung di sini.
    utilizationPct: idle.utilizationPct, idleWeatherPct: idle.pct.weatherIdle, idleOperationalPct: idle.pct.operationalIdle, maintenancePct: idle.pct.maintenance,
  };
}

module.exports = { createFleetOps, fleetWeatherRates, deliveryLeadH, needsDispatch };
