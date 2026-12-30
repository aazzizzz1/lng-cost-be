"""
Convert pgAdmin 4 CSV exports from PC Bapak (which use escapechar="'")
into clean, JSON-validated NDJSON files for fast Prisma bulk insert.
"""
import csv
import json
import os
import sys

csv.field_size_limit(100 * 1024 * 1024)

ROOT_DIR = os.environ.get("SENS_ROOT") or os.path.dirname(os.path.dirname(os.path.abspath(__file__)))
DATA_DIR = os.path.join(ROOT_DIR, "data")
os.makedirs(DATA_DIR, exist_ok=True)


def load_env():
    env = {}
    env_path = os.path.join(ROOT_DIR, ".env")
    if os.path.exists(env_path):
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


def parse_json_safe(val, default=None):
    if val is None or str(val).strip() == "":
        return default
    return json.loads(val)


def parse_float_safe(val, default=0.0):
    if val is None or str(val).strip() == "":
        return default
    return float(val)


def parse_bool_safe(val, default=False):
    if val is None or str(val).strip() == "":
        return default
    return str(val).strip().lower() in ("true", "t", "1", "yes")


def convert_spatial(csv_path, out_ndjson):
    if not csv_path or not os.path.exists(csv_path):
        print(f"[WARN] EXTRA_SPATIAL_CACHE_CSV tidak ditemukan: {csv_path}")
        return 0
    ok = 0
    bad = 0
    with open(csv_path, "r", encoding="utf-8", newline="") as fin, open(out_ndjson, "w", encoding="utf-8") as fout:
        reader = csv.DictReader(fin, quotechar='"', escapechar="'")
        for row in reader:
            try:
                rec = {
                    "routeKey": row["routeKey"].strip(),
                    "origin": row["origin"].strip(),
                    "destination": row["destination"].strip(),
                    "vesselName": (row.get("vesselName") or "").strip() or None,
                    "draft": parse_float_safe(row.get("draft"), None),
                    "waypoints": parse_json_safe(row.get("waypoints"), []),
                    "distanceNm": parse_float_safe(row.get("distanceNm"), 0.0),
                    "minDepth": parse_float_safe(row.get("minDepth"), 0.0),
                    "maxDepth": parse_float_safe(row.get("maxDepth"), 0.0),
                    "berthOrigin": parse_json_safe(row.get("berthOrigin"), None),
                    "berthDest": parse_json_safe(row.get("berthDest"), None),
                    "engineUsed": (row.get("engineUsed") or "batnas").strip(),
                    "safeDepth": parse_float_safe(row.get("safeDepth"), -10.0),
                    "weatherZones": parse_json_safe(row.get("weatherZones"), None),
                }
                fout.write(json.dumps(rec, ensure_ascii=False) + "\n")
                ok += 1
            except Exception as e:
                bad += 1
                if bad <= 3:
                    print(f"[WARN] Skip spatial row error: {e}")
    print(f"       • Parse SpatialRouteCache PC Bapak: {ok} valid, {bad} skipped.")
    return ok


def convert_jetty(csv_path, out_ndjson):
    if not csv_path or not os.path.exists(csv_path):
        print(f"[WARN] EXTRA_JETTY_CACHE_CSV tidak ditemukan: {csv_path}")
        return 0
    ok = 0
    bad = 0
    with open(csv_path, "r", encoding="utf-8", newline="") as fin, open(out_ndjson, "w", encoding="utf-8") as fout:
        reader = csv.DictReader(fin, quotechar='"', escapechar="'")
        for row in reader:
            try:
                rec = {
                    "cacheKey": row["cacheKey"].strip(),
                    "locationName": row["locationName"].strip(),
                    "vesselName": (row.get("vesselName") or "").strip() or None,
                    "draft": parse_float_safe(row.get("draft"), None),
                    "weatherZones": parse_json_safe(row.get("weatherZones"), None),
                    "origLat": parse_float_safe(row.get("origLat"), 0.0),
                    "origLon": parse_float_safe(row.get("origLon"), 0.0),
                    "shoreLat": parse_float_safe(row.get("shoreLat"), 0.0),
                    "shoreLon": parse_float_safe(row.get("shoreLon"), 0.0),
                    "berthLat": parse_float_safe(row.get("berthLat"), 0.0),
                    "berthLon": parse_float_safe(row.get("berthLon"), 0.0),
                    "landKm": parse_float_safe(row.get("landKm"), 0.0),
                    "jettyM": parse_float_safe(row.get("jettyM"), 0.0),
                    "berthDepth": parse_float_safe(row.get("berthDepth"), 0.0),
                    "safeDepth": parse_float_safe(row.get("safeDepth"), -11.35),
                    "status": (row.get("status") or "").strip(),
                    "engineUsed": (row.get("engineUsed") or "batnas").strip(),
                    "accessReduced": parse_bool_safe(row.get("accessReduced"), False),
                    "maxJettyExceeded": parse_bool_safe(row.get("maxJettyExceeded"), False),
                }
                fout.write(json.dumps(rec, ensure_ascii=False) + "\n")
                ok += 1
            except Exception as e:
                bad += 1
                if bad <= 3:
                    print(f"[WARN] Skip jetty row error: {e}")
    print(f"       • Parse JettyBerthReport PC Bapak : {ok} valid, {bad} skipped.")
    return ok


if __name__ == "__main__":
    env = load_env()
    s_csv = env.get("EXTRA_SPATIAL_CACHE_CSV", "")
    j_csv = env.get("EXTRA_JETTY_CACHE_CSV", "")
    convert_spatial(s_csv, os.path.join(DATA_DIR, "_tmp_spatial_pc.ndjson"))
    convert_jetty(j_csv, os.path.join(DATA_DIR, "_tmp_jetty_pc.ndjson"))
