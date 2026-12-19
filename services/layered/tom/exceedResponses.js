'use strict';
/**
 * Respons kapal bila Hs ATAU angin ≥ batas hindari VWRM (Z3). Pengguna mencentang respons yang DIIZINKAN
 * (vwrmOptions.exceedActions); engine memilih yang pertama layak menurut urutan ini:
 *   belum berangkat : REROUTE (rute terlindung) → WAIT (tunda berangkat) → berangkat sesuai jadwal
 *   di laut         : REROUTE (forecast 12 j) → SHELTER → MANEUVER → contingency (tidak ada respons yang layak/diizinkan)
 * exceedAction (satu nilai, format lama) tetap didukung dan dipetakan ke kumpulan respons yang setara.
 */
const RESPONSES = ['REROUTE', 'WAIT', 'SHELTER', 'MANEUVER'];
const PRESETS = {
  AUTO: ['REROUTE', 'WAIT', 'SHELTER'], REROUTE: ['REROUTE', 'WAIT', 'SHELTER'], SHELTER: ['SHELTER'], WAIT: ['WAIT', 'SHELTER'], MANEUVER: ['MANEUVER'],
};
const TEXT = { REROUTE: 'reroute', WAIT: 'tunda berangkat', SHELTER: 'shelter', MANEUVER: 'manuver' };

const isValidList = (v) => Array.isArray(v) && v.length > 0 && v.every((x) => RESPONSES.includes(x));
/** Urutan baku & tanpa duplikat, supaya kunci cache tidak bergantung pada urutan centang. */
const canonical = (v) => RESPONSES.filter((x) => v.includes(x));

/** @param policy { exceedActions?: string[], exceedAction?: string } */
function responsesFor(policy) {
  const custom = Array.isArray(policy?.exceedActions);
  const list = custom ? canonical(policy.exceedActions) : PRESETS[policy?.exceedAction] || PRESETS.AUTO;
  const has = (x) => list.includes(x);
  return {
    list, reroute: has('REROUTE'), wait: has('WAIT'), shelter: has('SHELTER'), maneuver: has('MANEUVER'),
    // Rute terlindung diterima walau lebih lama: pilihan lama REROUTE, atau reroute tanpa shelter sebagai pembanding
    preferReroute: custom ? has('REROUTE') && !has('SHELTER') : policy?.exceedAction === 'REROUTE',
  };
}
const describe = (list) => `Respons yang diizinkan: ${list.map((x) => TEXT[x]).join(' → ')}; bila tidak ada yang layak → contingency (kecepatan dibatasi)`;

/** Kolom Input workbook Excel (1/0) ⇄ kebijakan engine. */
const toInput = (policy) => { const r = responsesFor(policy); return { vw_rr: +r.reroute, vw_wt: +r.wait, vw_sh: +r.shelter, vw_mn: +r.maneuver }; };
function fromInput(inp) {
  if (inp.vw_rr == null) return { exceedAction: String(inp.vw_action || 'AUTO').toUpperCase() }; // workbook/snapshot lama
  const on = (k) => Number(inp[k]) === 1;
  return { exceedActions: RESPONSES.filter((_, i) => on(['vw_rr', 'vw_wt', 'vw_sh', 'vw_mn'][i])) };
}

module.exports = { RESPONSES, isValidList, canonical, responsesFor, describe, toInput, fromInput };
