"""
02_compile_scenarios.py
Membaca langsung Rincian_Skenario_Sensitivitas_Layer1_V1_dan_V2_FINAL.xlsx
dan mengompilasi 1:1 menjadi:
  - config/scenarios_v1.json (223 kondisi / 1.515 runs EKSAK)
  - config/scenarios_v2.json (407 kondisi / 2.767 runs EKSAK)
"""
import json
import math
import os
import re
from datetime import date, timedelta
import openpyxl

ROOT_DIR = os.environ.get("SENS_ROOT") or os.path.dirname(os.path.dirname(os.path.abspath(__file__)))
CONFIG_DIR = os.path.join(ROOT_DIR, "config")
os.makedirs(CONFIG_DIR, exist_ok=True)

TERMINAL_GHV = {
    "Badak NGL Bontang": 1133.4189,
    "Donggi Senoro LNG": 1133.4189,
    "Tangguh LNG": 1041.0921,
    "Arun LNG": 1099.3332,
}

SHORT_TO_FULL = {
    "Jeranjang": "MPP Jeranjang (Lombok Peaker)",
    "Sumbawa": "PLTMG Sumbawa",
    "Bima": "PLTMG Bima",
    "Rangko": "PLTMG Rangko (Flores)",
    "Waingapu": "PLTMG Waingapu",
    "Maumere": "PLTMG Maumere",
    "Kupang": "PLTMG Kupang",
    "Alor": "PLTMG Alor",
    "Jayapura": "PLTMG Jayapura",
    "Manokwari": "PLTMG Manokwari",
    "Nabire": "PLTMG Nabire",
    "Biak": "PLTMG Biak",
}

RISK_SECTIONS = ["II.1", "II.2", "II.3", "II.4", "II.5", "II.6", "II.7", "II.8"]
ALL_32_RISKS = [f"R{i}" for i in range(1, 33)]
RISK_GROUPS = {
    "Grp1": ["R22", "R23", "R24"],
    "Grp2": ["R1", "R7", "R8", "R9"],
    "Grp3": ["R10", "R11", "R12", "R13"],
    "Grp4": [f"R{i}" for i in range(14, 22)],
    "Grp5": [f"R{i}" for i in range(25, 33)],
    "Grp6": ["R2", "R3", "R4", "R5", "R6"],
}


def load_env():
    env = {}
    env_path = os.path.join(ROOT_DIR, ".env")
    with open(env_path, "r", encoding="utf-8") as f:
        for raw in f:
            line = raw.strip()
            if not line or line.startswith("#") or "=" not in line:
                continue
            k, v = line.split("=", 1)
            k, v = k.strip(), v.strip()
            if (v.startswith('"') and v.endswith('"')) or (v.startswith("'") and v.endswith("'")):
                v = v[1:-1]
            env[k] = v
    return env


def parse_demand_detail(detail_str, terminal, target_total_bbtud=None):
    ghv = TERMINAL_GHV[terminal]
    raw_bbtud = {}
    for part in str(detail_str).split(";"):
        part = part.strip()
        if not part or ":" not in part:
            continue
        k, v = part.split(":", 1)
        full_name = SHORT_TO_FULL.get(k.strip(), k.strip())
        raw_bbtud[full_name] = float(v.strip())
    # Enforce full precision matching Total_BBTUD (Audit Point 4D: zero rounding discrepancy)
    raw_sum = sum(raw_bbtud.values())
    scale = (float(target_total_bbtud) / raw_sum) if (target_total_bbtud and raw_sum > 0) else 1.0
    bbtud_map = {}
    mmscfd_map = {}
    for full_name, val in raw_bbtud.items():
        b_exact = round(val * scale, 6)
        bbtud_map[full_name] = b_exact
        mmscfd_map[full_name] = round((b_exact * 1000.0) / ghv, 6)
    return bbtud_map, mmscfd_map


def parse_rc_policy(rc_str):
    s = str(rc_str or "RC-S0").strip()
    m = re.search(r"(RC-S[0-4])", s, re.I)
    code = m.group(1).upper() if m else "RC-S0"
    rc_map = {"RC-S1": "RC1", "RC-S2": "RC2", "RC-S3": "RC3", "RC-S4": "RC4", "RC-S0": None}
    return {
        "code": code,
        "label": s,
        "forcedReferenceCase": rc_map.get(code),
    }


def parse_time_horizon(h_str):
    m = re.search(r"(\d{4}-\d{2}-\d{2})\s*s/d\s*(\d{4}-\d{2}-\d{2})", str(h_str))
    if m:
        return {"startDate": m.group(1), "endDate": m.group(2)}
    return {"startDate": "2028-01-01", "endDate": "2029-01-01"}


def parse_risk(wr_str):
    s = str(wr_str)
    if "Risk OFF" in s:
        return {"enabled": False, "modeLabel": "OFF", "codes": [], "payload": None}
    if "R22 Only" in s:
        codes = ["R22"]
        lbl = "R22_ONLY"
    elif "All 32 Risks" in s:
        codes = list(ALL_32_RISKS)
        lbl = "ALL_32_RISKS"
    else:
        codes = []
        lbl = "CUSTOM"
        for gkey, gcodes in RISK_GROUPS.items():
            if gkey in s:
                codes = list(gcodes)
                lbl = gkey.upper()
                break
    selections = {sec: list(codes) for sec in RISK_SECTIONS}
    return {
        "enabled": True,
        "modeLabel": lbl,
        "codes": codes,
        "payload": {"enabled": True, "selectedCodes": list(codes), "selections": selections},
    }


def parse_site(site_str):
    s = str(site_str)
    if s.strip().startswith("OFF"):
        m = re.search(r"Hs\s*=\s*([0-9.]+)", s)
        hs = float(m.group(1)) if m else 1.5
        return False, hs
    return True, None


def parse_bottom(bot_str):
    parts = [p.strip().lower() for p in str(bot_str).split("/")]
    inner = parts[0] if len(parts) >= 1 and parts[0] else "mud"
    outer = parts[1] if len(parts) >= 2 and parts[1] else inner
    return inner, outer


def parse_init_tank(it_str):
    s = str(it_str)
    if "Startup" in s:
        return "startup", 0
    m = re.search(r"(\d+)\s*%", s)
    return "steady_state", int(m.group(1)) if m else 50


def parse_maint_relief(mr_str):
    s = str(mr_str)
    md = re.search(r"(\d+)\s*hari", s)
    maint_days = int(md.group(1)) if md else 10
    if "Relief Spot" in s:
        ms = re.search(r"Spot\s*([0-9.]+)x", s)
        spot_mult = float(ms.group(1)) if ms else 2.0
        return maint_days, "relief_vessel", spot_mult
    return maint_days, "deficit", 2.0


def parse_ekonomi(ek_str):
    s = str(ek_str)
    # Default baseline ekonomi
    out = {
        "harga_lng": 656.0,
        "harga_bbm": 1198.0,
        "Penyaluran": 20,
        "discount_rate": 0.10,
        "inflation_rate": 0.03,
        "analysis_year": 2028,
        "wrapperExt": None,
    }
    if "Multiplier" in s:
        m = re.search(r"Multiplier\s+(.+?)\s*=\s*(\d+)%", s)
        if m:
            lbl = m.group(1).strip().lower()
            mult = float(m.group(2)) / 100.0
            if "charter" in lbl:
                kind = "charter"
            elif "storage" in lbl:
                kind = "storage"
            elif "fsru" in lbl:
                kind = "fsru"
            else:
                kind = "marine"
            out["wrapperExt"] = {"kind": kind, "multiplier": mult, "label": m.group(1).strip()}
        return out
    mlng = re.search(r"LNG\s*\$([0-9.]+)", s)
    mmdo = re.search(r"MDO\s*\$([0-9.]+)", s)
    mthn = re.search(r"(\d+)\s*thn", s)
    mwacc = re.search(r"WACC\s*([0-9.]+)%", s)
    minf = re.search(r"Inf\s*([0-9.]+)%", s)
    myr = re.search(r"Yr\s*(\d{4})", s)
    if mlng: out["harga_lng"] = float(mlng.group(1))
    if mmdo: out["harga_bbm"] = float(mmdo.group(1))
    if mthn: out["Penyaluran"] = int(mthn.group(1))
    if mwacc: out["discount_rate"] = round(float(mwacc.group(1)) / 100.0, 6)
    if minf: out["inflation_rate"] = round(float(minf.group(1)) / 100.0, 6)
    if myr: out["analysis_year"] = int(myr.group(1))
    return out


def parse_ops(ops_str):
    s = str(ops_str)
    mbor = re.search(r"BOR\s*([0-9.]+)\s*%", s)
    mload = re.search(r"Load\s*(\d+)h", s)
    bor_pct = round(float(mbor.group(1)) / 100.0, 6) if mbor else 0.0015
    bor_mult = round(bor_pct / 0.0015, 4) if bor_pct > 0 else 1.0
    load_h = int(mload.group(1)) if mload else 12
    forced_lng = "ForcedLNG OFF" not in s
    return bor_pct, bor_mult, load_h, forced_lng


def parse_struktur(sl_str):
    out = {
        "trestleFunction": "auto",
        "pileType": "auto",
        "pipeDiameterOffshore": "auto",
        "pipeDiameterOnshore": "auto",
        "maxJettyM": 0,
    }
    if not sl_str:
        return out
    s = str(sl_str)
    mt = re.search(r"Trestle:([^\s|]+)", s)
    mp = re.search(r"Pile:([^\s|]+)", s)
    mpoff = re.search(r"PipeOff:(\d+)in", s)
    mpon = re.search(r"PipeOn:(\d+)in", s)
    mmj = re.search(r"MaxJetty:(\d+)m", s)
    if mt: out["trestleFunction"] = mt.group(1).strip()
    if mp: out["pileType"] = mp.group(1).strip()
    if mpoff: out["pipeDiameterOffshore"] = int(mpoff.group(1))
    if mpon: out["pipeDiameterOnshore"] = int(mpon.group(1))
    if mmj: out["maxJettyM"] = int(mmj.group(1))
    return out


def parse_vessel_pool_max_m3(pool_str):
    s = str(pool_str).replace(".", "").replace(",", "")
    m = re.search(r"<=\s*(\d+)", s)
    return int(m.group(1)) if m else None


def parse_temporal_spec(temp_str):
    s = str(temp_str)
    if "FLAT_SYNTHETIC" in s:
        return {"mode": "FLAT", "resolution": "none", "peakRatio": 1.0, "staggered": False}
    res = "3hourly" if "3HOURLY" in s else "daily"
    mp = re.search(r"([0-9.]+)x", s)
    peak_ratio = float(mp.group(1)) if mp else 1.25
    staggered = "Staggered" in s
    return {"mode": "UPLOADED", "resolution": res, "peakRatio": peak_ratio, "staggered": staggered}


def parse_run_specs(method_str, num_nodes):
    """
    Parse exact explicit run specs from 'Metode_Input_UI (3 Pilihan — Eksplisit)':
      - P2P(1)
      - MR[1](1) or MR[1,2,3](3) or MR[1,2,3,4,5](5)
      - H&S[1F](1) or H&S[1F,2F,3F](3) or H&S[1F,2F,3F,4F](4)
      - ExactSolver(1)
    """
    s = str(method_str)
    specs = []
    if "P2P(1)" in s:
        specs.append({"method": "point-to-point", "numVessels": int(num_nodes), "tag": "P2P"})
    m_mr = re.search(r"MR\[([0-9,]+)\]", s)
    if m_mr:
        for k in [int(x) for x in m_mr.group(1).split(",")]:
            specs.append({"method": "milk-run", "numVessels": k, "tag": f"MR_{k}V"})
    m_hs = re.search(r"H&S\[([0-9F,]+)\]", s)
    if m_hs:
        for tok in m_hs.group(1).split(","):
            f = int(tok.replace("F", ""))
            specs.append({"method": "hub-spoke", "numVessels": f, "tag": f"HS_{f}F"})
    if "ExactSolver(1)" in s:
        specs.append({"method": "exact-benchmark-a06", "numVessels": int(num_nodes), "tag": "EXACT_A06"})
    return specs


def compile_sheet(ws, version_tag, is_v2=False):
    headers = [ws.cell(4, c).value for c in range(1, ws.max_column + 1)]
    col_idx = {h: i + 1 for i, h in enumerate(headers)}
    scenarios = []
    total_runs = 0
    for r in range(5, ws.max_row + 1):
        sid = ws.cell(r, col_idx["Scenario_ID"]).value
        if not sid:
            continue
        terminal = ws.cell(r, col_idx["Terminal_Sumber"]).value.strip()
        locs = [x.strip() for x in str(ws.cell(r, col_idx["Daftar_Lokasi_Aktif (Exact DB)"]).value).split(",") if x.strip()]
        num_nodes = int(ws.cell(r, col_idx["Jml_Node"]).value)
        total_bbtud_val = float(ws.cell(r, col_idx["Total_BBTUD"]).value)
        bbtud_map, mmscfd_map = parse_demand_detail(
            ws.cell(r, col_idx["Rincian_Demand_Per_Lokasi (BBTUD)"]).value,
            terminal,
            target_total_bbtud=total_bbtud_val,
        )
        horizon = parse_time_horizon(ws.cell(r, col_idx["Time_Horizon"]).value)
        temp_spec = parse_temporal_spec(ws.cell(r, col_idx["Profil_Temporal_Beban"]).value)
        method_str = ws.cell(r, col_idx["Metode_Input_UI (3 Pilihan — Eksplisit)"]).value
        exact_runs_excel = int(ws.cell(r, col_idx["Jumlah_Engine_Runs (Eksak)"]).value)
        run_specs = parse_run_specs(method_str, num_nodes)
        assert len(run_specs) == exact_runs_excel, f"{sid}: parsed {len(run_specs)} runs != Excel {exact_runs_excel}"
        total_runs += len(run_specs)

        fleet_same = "true" in str(ws.cell(r, col_idx["Armada_Kembar_vs_Heterogen"]).value).lower()
        share_oru = "true" in str(ws.cell(r, col_idx["Share_Terminal_ORU"]).value).lower()
        pool_max_m3 = parse_vessel_pool_max_m3(ws.cell(r, col_idx["Pool_Kapal_LNGC"]).value)
        bathy = str(ws.cell(r, col_idx["Bathy_Engine"]).value).strip().lower()
        bot_in, bot_out = parse_bottom(ws.cell(r, col_idx["Dasar_Laut (Inner/Outer)"]).value)
        site_on, outer_hs = parse_site(ws.cell(r, col_idx["Site_Condition & OuterHs"]).value)
        risk_cfg = parse_risk(ws.cell(r, col_idx["Holtrop (L2) & 32 Risiko (L1)"]).value)
        init_mode, init_pct = parse_init_tank(ws.cell(r, col_idx["Initial_Tank_Mode"]).value)
        maint_days, relief_mode, spot_mult = parse_maint_relief(ws.cell(r, col_idx["Maint_Days & Relief_Mode"]).value)
        ek = parse_ekonomi(ws.cell(r, col_idx["Parameter_Ekonomi"]).value)
        bor_pct, bor_mult, load_h, forced_lng = parse_ops(ws.cell(r, col_idx["Operasional_BOR_Load_Fuel"]).value)
        sl = parse_struktur(ws.cell(r, col_idx["Struktur_Laut_Override"]).value if is_v2 else None)
        tipe_input = str(ws.cell(r, col_idx["Tipe_Input_Layer1"]).value).strip() if is_v2 else "NATIVE_UI_L1"
        rc_col = col_idx.get("Kebijakan_RC (RC1-RC4)")
        rc_policy = parse_rc_policy(ws.cell(r, rc_col).value if rc_col else "RC-S0 (Engine Auto RC1-RC4)")

        scenarios.append({
            "versionTag": version_tag,
            "scenarioId": sid,
            "blok": ws.cell(r, col_idx["Blok"]).value,
            "subEksperimen": ws.cell(r, col_idx["Sub_Eksperimen"]).value,
            "kasta": ws.cell(r, col_idx["Kasta_Diagram_Fase"]).value,
            "region": ws.cell(r, col_idx["Region"]).value,
            "terminal": terminal,
            "numNodes": num_nodes,
            "locations": locs,
            "profilDemandId": ws.cell(r, col_idx["Profil_Demand_ID"]).value,
            "totalBbtud": total_bbtud_val,
            "totalMmscfd": float(ws.cell(r, col_idx["Total_MMSCFD (GHV Terminal)"]).value),
            "demandBbtud": bbtud_map,
            "demandMmscfd": mmscfd_map,
            "temporal": temp_spec,
            "timeHorizon": horizon,
            "exactRuns": exact_runs_excel,
            "runSpecs": run_specs,
            "rcPolicy": rc_policy,
            "borMultiplier": bor_mult,
            "vesselConfig": {
                "enforceSameVessel": fleet_same,
                "shareTerminalORU": share_oru,
            },
            "vesselPoolMaxM3": pool_max_m3,
            "bathyEngine": bathy,
            "bottomTypeInner": bot_in,
            "bottomTypeOuter": bot_out,
            "siteWeatherEnabled": site_on,
            "outerChannelHs": outer_hs,
            "weatherEnabled": False,  # STRICTLY OFF (Layer 2)
            "risk": risk_cfg,
            "initialInventoryMode": init_mode,
            "initialTankPct": init_pct,
            "maintenanceDays": maint_days,
            "maintenanceReplacementMode": relief_mode,
            "spotCharterMultiplier": spot_mult,
            "params": {
                "harga_lng": ek["harga_lng"],
                "harga_bbm": ek["harga_bbm"],
                "harga_lng_unit": "USD_PER_TON",
                "Penyaluran": ek["Penyaluran"],
                "discount_rate": ek["discount_rate"],
                "inflation_rate": ek["inflation_rate"],
                "analysis_year": ek["analysis_year"],
                "scf_lng": 0.13,
                "scf_mgo": 0.18,
                "loading_hour": load_h,
                "maintenance_days": maint_days,
                "maintenance_replacement_mode": relief_mode,
                "spot_charter_multiplier": spot_mult,
                "initial_inventory_mode": init_mode,
                "initial_tank_pct": init_pct,
                "unpumpable_pct": 0.05,
                "filling_pct": 0.98,
                "gross_storage_pct": 1.0753,
                "bog_pct": bor_pct,
                "allow_forced_lng": forced_lng,
            },
            "baseYear": 2022,
            "strukturLaut": sl,
            "tipeInputLayer1": tipe_input,
            "wrapperExt": ek["wrapperExt"],
            "diffBase": ws.cell(r, col_idx["Variabel_Diubah_vs_Baseline"]).value,
            "tujuan": ws.cell(r, col_idx["Tujuan_Analisis & Target_Diagram"]).value,
        })
    return scenarios, total_runs


def print_bar(step, total, label):
    w = 20
    filled = int(round((step / total) * w))
    bar = "#" * filled + "-" * (w - filled)
    print(f"[{bar}] {step/total*100:5.1f}% ({step}/{total}) | {label}", flush=True)


def main():
    env = load_env()
    xl_path = env["SCENARIO_EXCEL_PATH"]
    print("=" * 72, flush=True)
    print("ENERGIS SENSITIVITAS LAYER 1 — KOMPILASI SKENARIO EXCEL -> JSON", flush=True)
    print("=" * 72, flush=True)
    print_bar(1, 4, f"Membaca Excel FINAL: {os.path.basename(xl_path)}...")
    wb = openpyxl.load_workbook(xl_path, data_only=True)

    print_bar(2, 4, "Mengompilasi Sheet 03_Versi_1_Terkontrol (V1)...")
    v1_sc, v1_runs = compile_sheet(wb["03_Versi_1_Terkontrol"], "v1", is_v2=False)

    print_bar(3, 4, "Mengompilasi Sheet 04_Versi_2_Komprehensif (V2)...")
    v2_sc, v2_runs = compile_sheet(wb["04_Versi_2_Komprehensif"], "v2", is_v2=True)

    out_v1 = os.path.join(CONFIG_DIR, "scenarios_v1.json")
    out_v2 = os.path.join(CONFIG_DIR, "scenarios_v2.json")
    with open(out_v1, "w", encoding="utf-8") as f:
        json.dump({"version": "v1", "count": len(v1_sc), "exactRuns": v1_runs, "scenarios": v1_sc}, f, indent=2, ensure_ascii=False)
    with open(out_v2, "w", encoding="utf-8") as f:
        json.dump({"version": "v2", "count": len(v2_sc), "exactRuns": v2_runs, "scenarios": v2_sc}, f, indent=2, ensure_ascii=False)

    print_bar(4, 4, f"SELESAI! V1={len(v1_sc)} ({v1_runs} runs) | V2={len(v2_sc)} ({v2_runs} runs)")
    print(f"✅ Compiled V1: {len(v1_sc)} kondisi | {v1_runs} runs EKSAK -> {out_v1}")
    print(f"✅ Compiled V2: {len(v2_sc)} kondisi | {v2_runs} runs EKSAK -> {out_v2}")


if __name__ == "__main__":
    main()
