"""
05_build_charts_and_dashboard.py
Menghasilkan Lapisan 5 (Audit Poin 5-8 Lengkap + 6 Diagram Fase Bergaya Termodinamika + Kamus Ramah User + Live Progress Bar):
  - 17 Seri Grafik Publikasi PNG 300 DPI di output/charts_png_<version>/:
    * 01A: Diagram Fase Termodinamika — Demand (BBTUD / MMSCFD) vs Rasio Sebaran R_D
    * 01B: Diagram Fase Termodinamika — Demand (BBTUD / MMSCFD) vs Jarak Sumber (NM)
    * 01C & 01D: Quantitative Matrix Map Multidimensi 4-Panel (SL & CRF 10%)
    * 02A: Diagram Fase Termodinamika — Demand (BBTUD / MMSCFD) vs Jumlah Lokasi Tujuan (N)
    * 02B: Diagram Fase Termodinamika — Demand (BBTUD / MMSCFD) vs Ketahanan Tangki / Autonomy A_i (hari)
    * 03 : Kurva Cross-Over 6 Kelas Resmi + Annualized Cost (layout sejajar)
    * 04 : Kurva Transisi Armada (tick integer 1, 2, 3...)
    * 04B: Diagram Fase Termodinamika — Jumlah Kapal Optimum (1V vs 2V vs 3V vs 4+V) untuk Rekomendasi Engine
    * 05 : Breakdown Annualized CAPEX vs OPEX
    * 06 : Pergeseran Batas Fase per Blok
    * 07 : Tornado Sensitivity Chart (margin otomatis bebas tabrakan teks)
    * 08 : Sensitivitas 32 Risiko Layer 1 (Holtrop OFF)
    * 09 : Pareto Keandalan M11W2 (Cost vs Service Level)
    * 10 : Validasi Blind Holdout Papua & Audit Gap A06
    * 11A: Evaluasi Receiving Configuration RC-S1..S4 vs RC-S0 & Storage Autonomy A_i
    * 11B: Diagram Fase Termodinamika Receiving Infrastructure (RC-1 vs RC-2 vs RC-3 vs RC-4)
  - Dashboard HTML Eksekutif All-in-One (~2-3 MB, offline-ready, bisa langsung kirim via WA/email):
    * Tab 1: 6 Peta Fase Termodinamika (klik zoom) + Grafik Interaktif SVG (hover tooltip)
    * Tab 2: Galeri Lengkap 17 Grafik Publikasi 300 DPI
    * Tab 3: Tabel Detail Lengkap (Rincian Lokasi & Demand BBTUD/MMSCFD, Nama Kapal, RTD, Storage, CAPEX/OPEX, RC1-RC4, Qualitative Map + tooltip header ⓘ)
    * Tab 4: Kamus Istilah & Cara Baca
"""
import argparse
import base64
import io
import json
import os
import sys
import time
import numpy as np
import pandas as pd
import matplotlib
matplotlib.use("Agg")

# Konsol Windows non-UTF8 (cp1252) bisa gagal mencetak emoji (✅) di ringkasan akhir → UnicodeEncodeError
# membuat skrip exit≠0 walau dashboard SUDAH jadi, lalu launcher salah lapor "gagal". Paksa stdout/stderr UTF-8.
for _stream in (sys.stdout, sys.stderr):
    try:
        _stream.reconfigure(encoding="utf-8")
    except Exception:
        pass
import matplotlib.pyplot as plt
from matplotlib.colors import to_rgb
from matplotlib.patches import Patch
from matplotlib.lines import Line2D
from matplotlib.ticker import MaxNLocator
from scipy.interpolate import griddata
from scipy.ndimage import distance_transform_edt

try:
    from PIL import Image
    HAS_PIL = True
except Exception:
    HAS_PIL = False

ROOT_DIR = os.environ.get("SENS_ROOT") or os.path.dirname(os.path.abspath(__file__))
DATA_DIR = os.path.join(ROOT_DIR, "data")
OUT_DIR = os.path.join(ROOT_DIR, "output")

BONTANG_GHV = 1133.4189  # BTU/scf -> MMSCFD = BBTUD * 1000 / 1133.4189

CLASS_ORDER = ["P2P-D", "MR-S", "MR-M", "HYB_P2P_MR", "H&S"]
CLASS_LABELS = {
    "P2P-D": "Point-to-Point\n(P2P-D)",
    "MR-S": "Milk-Run\n(1 Kapal / MR-S)",
    "MR-M": "Milk-Run\n(Multi-Kapal / MR-M)",
    "HYB_P2P_MR": "Hybrid Fisik\n(P2P + MR)",
    "H&S": "Hub & Spoke\n(H&S)",
    "INFEASIBLE": "Infeasible",
}
CLASS_COLORS = {
    "P2P-D": "#2563EB",
    "MR-S": "#059669",
    "MR-M": "#0D9488",
    "HYB_P2P_MR": "#EA580C",
    "H&S": "#7C3AED",
    "INFEASIBLE": "#94A3B8",
}
CLASS_COST_COL = {
    "P2P-D": "Cost_P2P_D",
    "MR-S": "Cost_MR_S",
    "MR-M": "Cost_MR_M",
    "HYB_P2P_MR": "Cost_HYB_P2P_MR",
    "H&S": "Cost_HS",
}
CLASS_LEGEND = {
    "P2P-D": "P2P-D (Point-to-Point Dedicated)",
    "MR-S": "MR-S (Milk-Run 1 Kapal)",
    "MR-M": "MR-M (Milk-Run Multi-Kapal)",
    "HYB_P2P_MR": "HYB (Hybrid P2P+MR via MR >=2V)",
    "H&S": "H&S (Hub & Spoke)",
}
SHORT_TAG = {
    "P2P-D": "P2P-D",
    "MR-S": "MR-S",
    "MR-M": "MR-M",
    "HYB_P2P_MR": "HYB",
    "H&S": "H&S",
}

RC_ORDER = ["RC-1", "RC-2", "RC-3", "RC-4"]
RC_LABELS = {
    "RC-1": "RC-1\nOnshore Darat",
    "RC-2": "RC-2\nFSU Terapung",
    "RC-3": "RC-3\nFSRU + Trestle",
    "RC-4": "RC-4\nFSRU + Subsea Pipe",
}
RC_COLORS = {
    "RC-1": "#2563EB",
    "RC-2": "#0D9488",
    "RC-3": "#EA580C",
    "RC-4": "#7C3AED",
}
RC_COST_COL = {
    "RC-1": "Cost_RC_S1_AllOnshore",
    "RC-2": "Cost_RC_S2_AllFSU",
    "RC-3": "Cost_RC_S3_AllFSRU_Trestle",
    "RC-4": "Cost_RC_S4_AllFSRU_Pipeline",
}
RC_LEGEND = {
    "RC-1": "RC-1 (Tangki Onshore Darat)",
    "RC-2": "RC-2 (FSU Terapung)",
    "RC-3": "RC-3 (FSRU + Trestle)",
    "RC-4": "RC-4 (FSRU + Pipa Bawah Laut)",
}

FLEET_ORDER = ["1V", "2V", "3V", "4+V"]
FLEET_LABELS = {
    "1V": "1 Kapal\n(Single Vessel / 1V)",
    "2V": "2 Kapal\n(Dual Vessel / 2V)",
    "3V": "3 Kapal\n(Triple Vessel / 3V)",
    "4+V": "4+ Kapal\n(Multi-Fleet / 4+V)",
}
FLEET_COLORS = {
    "1V": "#059669",
    "2V": "#2563EB",
    "3V": "#EA580C",
    "4+V": "#7C3AED",
}
FLEET_COST_COL = {
    "1V": "Cost_Fleet_1V",
    "2V": "Cost_Fleet_2V",
    "3V": "Cost_Fleet_3V",
    "4+V": "Cost_Fleet_4PlusV",
}
FLEET_LEGEND = {
    "1V": "1V (1 Kapal Fisik)",
    "2V": "2V (2 Kapal Fisik)",
    "3V": "3V (3 Kapal Fisik)",
    "4+V": "4+V (4+ Kapal Fisik)",
}


def fleet_bucket(v):
    try:
        n = int(float(v))
    except Exception:
        return "1V"
    if n <= 1:
        return "1V"
    if n == 2:
        return "2V"
    if n == 3:
        return "3V"
    return "4+V"


def print_chart_bar(done, total, label, elapsed_s=None):
    width = 24
    pct = (done / max(1, total)) * 100.0
    filled = int(round((done / max(1, total)) * width))
    bar = "#" * filled + "-" * (width - filled)
    t_txt = f" ({elapsed_s:.1f}s)" if elapsed_s is not None else ""
    print(f"[{bar}] {pct:5.1f}% ({done:2d}/{total:2d}) | {label}{t_txt}", flush=True)

TERM_DIST_NM = {
    "Badak NGL Bontang": 550.0,
    "Donggi Senoro LNG": 480.0,
    "Tangguh LNG": 950.0,
    "Arun LNG": 1850.0,
}


def save_fig(fig, path):
    fig.tight_layout()
    fig.savefig(path, dpi=300, bbox_inches="tight")
    plt.close(fig)


def add_dual_mmscfd_axis(ax):
    """Add clean secondary top X-axis showing equivalent MMSCFD @ Bontang GHV 1133.42 BTU/scf."""
    sec = ax.secondary_xaxis(
        "top",
        functions=(lambda b: b * 1000.0 / BONTANG_GHV, lambda m: m * BONTANG_GHV / 1000.0),
    )
    sec.set_xlabel("Ekivalen Volume Gas (MMSCFD @ GHV Bontang 1.133,4 BTU/scf)", fontsize=9, color="#334155", labelpad=6)
    sec.tick_params(labelsize=8.5, colors="#334155")
    return sec


def _interpolate_cost_surface(pts_xy, vals, grid_xy, x_span, y_span):
    """Smooth bounded Shepard IDW (p=2.6) on normalized coordinates: exact at data points, smooth phase curves, ZERO unbounded extrapolation overshoot."""
    df_tmp = pd.DataFrame({"x": pts_xy[:, 0], "y": pts_xy[:, 1], "v": vals})
    df_tmp = df_tmp.groupby(["x", "y"], as_index=False)["v"].min()
    ux = df_tmp["x"].values
    uy = df_tmp["y"].values
    uv = df_tmp["v"].values
    if len(uv) == 0:
        return np.full(len(grid_xy), np.inf)
    if len(uv) == 1:
        dx = (grid_xy[:, 0] - ux[0]) / max(x_span, 1e-6)
        dy = (grid_xy[:, 1] - uy[0]) / max(y_span, 1e-6)
        dist = np.sqrt(dx * dx + dy * dy)
        return uv[0] * (1.0 + 1.8 * dist)

    nx = (ux - ux.min()) / max(x_span, 1e-6)
    ny = (uy - uy.min()) / max(y_span, 1e-6)
    gx = (grid_xy[:, 0] - ux.min()) / max(x_span, 1e-6)
    gy = (grid_xy[:, 1] - uy.min()) / max(y_span, 1e-6)
    pts_norm = np.column_stack([nx, ny])
    grid_norm = np.column_stack([gx, gy])

    diff = grid_norm[:, None, :] - pts_norm[None, :, :]
    d2 = np.sum(diff * diff, axis=2) + 1e-5
    w = 1.0 / np.power(d2, 1.3)  # p = 2.6 smooth convex combination (always bounded within [min(uv), max(uv)])
    return (w @ uv) / np.sum(w, axis=1)


def plot_thermodynamic_phase_diagram(
    df_in, out_path, y_col, y_label, title_main,
    class_order=None, class_labels=None, class_colors=None, class_cost_col=None,
    winner_col="Rank1_Class", cost_ref_col="Rank1_Cost_SL", coexist_pct=5.0,
    class_legend=None, prefer_kasta1=True
):
    class_order = class_order or CLASS_ORDER
    class_labels = class_labels or CLASS_LABELS
    class_colors = class_colors or CLASS_COLORS
    class_cost_col = class_cost_col or CLASS_COST_COL
    class_legend = class_legend or CLASS_LEGEND

    df = df_in.dropna(subset=[cost_ref_col, "Total_BBTUD"]).copy()
    if y_col == "Dist_NM":
        df["Dist_NM"] = df.get("DemandWeighted_Dist_NM", pd.Series(dtype=float)).fillna(
            df["Terminal"].map(TERM_DIST_NM).fillna(600.0)
        )
    df = df.dropna(subset=[y_col]).copy()
    kasta_note = ""
    if prefer_kasta1 and len(df) > 20 and "Kasta" in df.columns:
        k1 = df[df["Kasta"].astype(str).str.contains("Kasta 1", na=False)]
        if len(k1) >= 10:
            df = k1.copy()
            kasta_note = f" | Kasta 1 Sumbu Fase (n={len(df)})"

    fig, ax = plt.subplots(figsize=(11.5, 7.8))
    fig.patch.set_facecolor("white")

    x_vals = df["Total_BBTUD"].astype(float).values
    y_vals = df[y_col].astype(float).values
    x_unique = len(np.unique(np.round(x_vals, 2)))
    y_unique = len(np.unique(np.round(y_vals, 3)))

    if len(df) < 3 or x_unique < 2 or y_unique < 2:
        ax.set_facecolor("#F8FAFC")
        for cls, sub in df.groupby(winner_col):
            ax.scatter(sub["Total_BBTUD"], sub[y_col], s=160, c=class_colors.get(cls, "#475569"),
                       edgecolors="#0F172A", linewidth=1.3, label=f"{cls} (n={len(sub)})", zorder=5)
            for _, r in sub.iterrows():
                ax.annotate(f"{r['Scenario_ID']}\n${r[cost_ref_col]:.2f}",
                            (r["Total_BBTUD"], r[y_col]), textcoords="offset points", xytext=(0, 12),
                            ha="center", fontsize=8.5, fontweight="bold", color="#0F172A")
        _note_by_y = {
            "RD_MST_Ratio":
                "Sumbu R_D (rasio sebaran jaringan MST) masih ~1 nilai di batch ini.\n"
                "Jalankan skenario ber-subnet (npm run bench:l1:fast) agar R_D menyebar & wilayah fase terbentuk.",
            "Dist_NM":
                "Sumbu jarak masih ~1 nilai karena batch ini hanya memakai SATU sumber pasokan.\n"
                "Jalankan multi-sumber (npm run bench:l1:all) agar jarak bervariasi.",
            "Storage_Autonomy_Days":
                "Sumbu ketahanan tangki (autonomy) belum divariasikan engine pada batch ini.\n"
                "Perlu sweep autonomy di benchmarkOne/engine agar terisi (bukan sekadar menambah run).",
        }
        _note = _note_by_y.get(
            y_col,
            f"Sumbu '{y_label}' masih <2 nilai unik di batch ini, jadi wilayah fase 2D belum bisa dibentuk.\n"
            "Tambah variasi pada dimensi tersebut (lihat dashboard §22) agar terisi.",
        )
        ax.text(0.5, 0.16,
                "CATATAN: " + _note,
                transform=ax.transAxes, ha="center", va="center", fontsize=9.5, color="#78350F",
                bbox=dict(boxstyle="round,pad=0.6", facecolor="#FEF3C7", edgecolor="#D97706", linewidth=1.4))
        add_dual_mmscfd_axis(ax)
        ax.set_title(title_main, fontsize=12, fontweight="bold", pad=28)
        ax.set_xlabel("Total Demand Energi (BBTUD)", fontsize=10.5, fontweight="bold")
        ax.set_ylabel(y_label, fontsize=10.5, fontweight="bold")
        ax.grid(True, linestyle=":", alpha=0.5)
        ax.legend(loc="upper right", frameon=True)
        save_fig(fig, out_path)
        return

    x_min_d, x_max_d = float(x_vals.min()), float(x_vals.max())
    y_min_d, y_max_d = float(y_vals.min()), float(y_vals.max())
    x_span = max(x_max_d - x_min_d, 10.0)
    y_span = max(y_max_d - y_min_d, 0.15)
    x_lo = max(0.0, x_min_d - 0.12 * x_span)
    x_hi = x_max_d + 0.12 * x_span
    y_lo = max(0.0, y_min_d - 0.14 * y_span)
    y_hi = y_max_d + 0.14 * y_span

    nx_g, ny_g = 240, 240
    gx = np.linspace(x_lo, x_hi, nx_g)
    gy = np.linspace(y_lo, y_hi, ny_g)
    GX, GY = np.meshgrid(gx, gy)
    grid_xy = np.column_stack([GX.ravel(), GY.ravel()])

    active_classes = []
    surfaces = []
    for cls in class_order:
        col = class_cost_col[cls]
        if col not in df.columns:
            continue
        sub = df.dropna(subset=[col])
        if not len(sub):
            continue
        if cls == "HYB_P2P_MR" and not (df[winner_col] == "HYB_P2P_MR").any():
            continue
        pts = sub[["Total_BBTUD", y_col]].astype(float).values
        vals = sub[col].astype(float).values
        surf = _interpolate_cost_surface(pts, vals, grid_xy, x_span, y_span).reshape(ny_g, nx_g)
        active_classes.append(cls)
        surfaces.append(surf)

    stack = np.stack(surfaces, axis=0)
    order = np.argsort(stack, axis=0)
    win_idx = order[0]
    c1 = np.take_along_axis(stack, order[0:1], axis=0)[0]
    c2 = np.take_along_axis(stack, order[1:2], axis=0)[0] if len(active_classes) >= 2 else c1 * 2.0
    c3 = np.take_along_axis(stack, order[2:3], axis=0)[0] if len(active_classes) >= 3 else c1 * 3.0
    gap12_pct = np.where(c1 > 0, (c2 - c1) / c1 * 100.0, 99.0)

    c_lo, c_hi = float(np.percentile(c1, 5)), float(np.percentile(c1, 95))
    c_norm = np.clip((c1 - c_lo) / max(c_hi - c_lo, 0.2), 0.0, 1.0)
    rgb_img = np.ones((ny_g, nx_g, 3), dtype=float)
    legend_rgb = {}
    for k, cls in enumerate(active_classes):
        base_rgb = np.array(to_rgb(class_colors.get(cls, "#64748B")))
        mask = (win_idx == k)
        shade = 0.14 + 0.30 * c_norm[mask, None]
        rgb_img[mask] = base_rgb * (1.0 - shade) + np.array([1.0, 1.0, 1.0]) * shade
        if mask.any():
            legend_rgb[cls] = tuple(np.clip(rgb_img[mask].mean(axis=0), 0.0, 1.0))
        else:
            legend_rgb[cls] = tuple(np.clip(base_rgb * 0.72 + 0.28, 0.0, 1.0))

    ax.imshow(rgb_img, origin="lower", extent=[x_lo, x_hi, y_lo, y_hi], aspect="auto", interpolation="bilinear", zorder=1)

    for k in range(len(active_classes)):
        if (win_idx == k).any() and (win_idx != k).any():
            ax.contour(GX, GY, (win_idx == k).astype(float), levels=[0.5],
                       colors="#0F172A", linewidths=2.4, zorder=4)

    if len(active_classes) >= 2 and (gap12_pct <= coexist_pct).any():
        with matplotlib.rc_context({"hatch.color": "#991B1B", "hatch.linewidth": 0.65}):
            ax.contourf(GX, GY, gap12_pct, levels=[0.0, coexist_pct], colors="none", hatches=["///"], zorder=3)
        ax.contour(GX, GY, gap12_pct, levels=[coexist_pct], colors="#991B1B", linewidths=1.15, linestyles="--", alpha=0.9, zorder=4)

    if np.isfinite(c1).any() and (c_hi - c_lo) > 0.08:
        iso_levels = np.linspace(round(c_lo, 2), round(c_hi, 2), 6)
        cs = ax.contour(GX, GY, c1, levels=iso_levels, colors="#1E293B", linewidths=0.8, linestyles=":", alpha=0.72, zorder=3)
        ax.clabel(cs, inline=True, fontsize=7.8, fmt="$%.2f")

    if len(active_classes) >= 3:
        in_hull = (GX >= x_min_d) & (GX <= x_max_d) & (GY >= y_min_d) & (GY <= y_max_d)
        spread3 = np.where(in_hull, (c3 - c1) / np.maximum(c1, 0.1) * 100.0, 999.0)
        min_idx = np.unravel_index(np.argmin(spread3), spread3.shape)
        if spread3[min_idx] <= 12.0:
            tp_x, tp_y = GX[min_idx], GY[min_idx]
            ax.scatter([tp_x], [tp_y], s=140, facecolors="white", edgecolors="#0F172A", linewidth=2.4, zorder=8)
            # Smart offset away from edges & nearby data points
            fx = (tp_x - x_lo) / max(x_hi - x_lo, 1e-6)
            fy = (tp_y - y_lo) / max(y_hi - y_lo, 1e-6)
            dx_pt = -15 if fx > 0.65 else 12
            ha_tp = "right" if fx > 0.65 else "left"
            dy_pt = 16 if fy < 0.25 else (-22 if fy > 0.78 else 14)
            ax.annotate(f"triple / multi-phase point\n(gap 3-skema {spread3[min_idx]:.1f}%)",
                        (tp_x, tp_y), textcoords="offset points", xytext=(dx_pt, dy_pt), ha=ha_tp,
                        fontsize=8.1, fontweight="bold", color="#0F172A",
                        arrowprops=dict(arrowstyle="-", color="#0F172A", lw=0.9),
                        bbox=dict(boxstyle="round,pad=0.25", facecolor="white", alpha=0.92, edgecolor="#0F172A"), zorder=9)

    # Pole of Inaccessibility (distance_transform_edt): place class title boxes in the deepest open interior
    # away from phase borders, top-right Legend box, and observed data points!
    legend_mask = (GX >= x_lo + 0.60 * (x_hi - x_lo)) & (GY >= y_lo + 0.64 * (y_hi - y_lo))
    obs_nx = (x_vals - x_lo) / max(x_hi - x_lo, 1e-6)
    obs_ny = (y_vals - y_lo) / max(y_hi - y_lo, 1e-6)
    gnx = (GX - x_lo) / max(x_hi - x_lo, 1e-6)
    gny = (GY - y_lo) / max(y_hi - y_lo, 1e-6)
    min_pt_dist = np.full(GX.shape, np.inf)
    for ox_i, oy_i in zip(obs_nx, obs_ny):
        min_pt_dist = np.minimum(min_pt_dist, np.hypot(gnx - ox_i, gny - oy_i))
    edge_pad = (gnx >= 0.08) & (gnx <= 0.92) & (gny >= 0.10) & (gny <= 0.90)

    for k, cls in enumerate(active_classes):
        mask = (win_idx == k)
        if mask.sum() < (nx_g * ny_g * 0.03):
            continue
        safe_mask = mask & (~legend_mask) & edge_pad
        use_mask = safe_mask if safe_mask.sum() >= (nx_g * ny_g * 0.015) else (mask & (~legend_mask))
        if not use_mask.any():
            use_mask = mask
        # Compute Euclidean distance transform to boundary of use_mask AND penalize proximity to data points
        edt = distance_transform_edt(use_mask)
        score = edt * np.clip(min_pt_dist / 0.14, 0.25, 1.4)
        iy, ix = np.unravel_index(np.argmax(score), score.shape)
        lx = x_lo + (ix / (nx_g - 1)) * (x_hi - x_lo)
        ly = y_lo + (iy / (ny_g - 1)) * (y_hi - y_lo)
        ax.text(lx, ly, class_labels.get(cls, cls), ha="center", va="center",
                fontsize=11.0, fontweight="bold", color="#0F172A",
                bbox=dict(boxstyle="round,pad=0.35", facecolor="white", alpha=0.88, edgecolor=class_colors.get(cls, "#0F172A"), linewidth=1.6),
                zorder=6)

    is_dense = len(df) > 20
    pt_size = 32 if is_dense else 85
    coex_ring = 80 if is_dense else 200
    annotate_ids = set(df["Scenario_ID"])
    if is_dense:
        # On V1 (243) / V2 (442), annotate only up to 6 key anchor points to prevent text clutter
        picks = [
            df["Total_BBTUD"].idxmin(), df["Total_BBTUD"].idxmax(),
            df[cost_ref_col].idxmin(), df[cost_ref_col].idxmax(),
            df[y_col].idxmin(), df[y_col].idxmax(),
        ]
        annotate_ids = set(df.loc[list(dict.fromkeys(picks)), "Scenario_ID"])

    for _, r in df.iterrows():
        cls = r[winner_col]
        is_coex = "COEXISTENCE" in str(r.get("Zona_Coexistence", ""))
        px, py = float(r["Total_BBTUD"]), float(r[y_col])
        ax.scatter([px], [py], s=pt_size, c=class_colors.get(cls, "#0F172A"),
                   edgecolors="#FFFFFF", linewidth=0.9 if is_dense else 1.4, alpha=0.88 if is_dense else 1.0, zorder=7)
        if is_coex:
            ax.scatter([px], [py], s=coex_ring, facecolors="none", edgecolors="#DC2626", linewidth=1.3 if is_dense else 2.0, zorder=7)
        if r["Scenario_ID"] in annotate_ids:
            fx = (px - x_lo) / max(x_hi - x_lo, 1e-6)
            fy = (py - y_lo) / max(y_hi - y_lo, 1e-6)
            ox = -8 if fx > 0.76 else 7
            ha_pt = "right" if fx > 0.76 else "left"
            oy = -14 if fy > 0.88 else 7
            tag = SHORT_TAG.get(cls, cls)
            ax.annotate(f"{r['Scenario_ID']} [{tag}] (${r[cost_ref_col]:.2f})",
                        (px, py), textcoords="offset points", xytext=(ox, oy), ha=ha_pt,
                        fontsize=7.4, fontweight="bold", color="#0F172A",
                        bbox=dict(boxstyle="round,pad=0.16", facecolor="white", alpha=0.86, edgecolor="none"), zorder=8)

    rect = plt.Rectangle((x_min_d, y_min_d), x_max_d - x_min_d, y_max_d - y_min_d,
                         fill=False, edgecolor="#475569", linestyle="-.", linewidth=1.1, zorder=5)
    ax.add_patch(rect)

    for sp in ("top", "right", "bottom", "left"):
        ax.spines[sp].set_linewidth(2.0)
        ax.spines[sp].set_color("#0F172A")

    ax.set_xlim(x_lo, x_hi)
    ax.set_ylim(y_lo, y_hi)
    if y_col == "Jml_Node":
        ax.yaxis.set_major_locator(MaxNLocator(integer=True))
    add_dual_mmscfd_axis(ax)
    ax.set_xlabel("Total Demand Energi (BBTUD)", fontsize=10.5, fontweight="bold", labelpad=8)
    ax.set_ylabel(y_label, fontsize=10.5, fontweight="bold", labelpad=8)
    ax.set_title(
        f"{title_main}\n[Batas hitam = Delta Cost 0 | Arsir merah = Coexistence <= {coexist_pct:.0f}% | Kotak = Domain Aktual{kasta_note}]",
        fontsize=10.8, fontweight="bold", pad=26,
    )

    visible_classes = [c for k, c in enumerate(active_classes) if (win_idx == k).any() or (df[winner_col] == c).any()]
    legend_handles = [
        Patch(facecolor=legend_rgb.get(c, class_colors[c]), edgecolor="#0F172A", label=class_legend.get(c, c))
        for c in (visible_classes or active_classes)
    ]
    legend_handles.append(Line2D([0], [0], color="#0F172A", lw=2.4, label="Batas Fase (Delta C = 0)"))
    legend_handles.append(Patch(facecolor="#FFFFFF", edgecolor="#991B1B", hatch="///", linestyle="--", label=f"Zona Coexistence (<= {coexist_pct:.0f}%)"))
    legend_handles.append(Line2D([0], [0], color="#1E293B", lw=0.9, ls=":", label="Kontur USD/MMBTU"))
    with matplotlib.rc_context({"hatch.color": "#991B1B", "hatch.linewidth": 0.65}):
        ax.legend(handles=legend_handles, loc="upper right", fontsize=7.6, frameon=True, framealpha=0.95)
    save_fig(fig, out_path)


def assign_dispersion_panel(row):
    sub = f"{row.get('Sub_Eksperimen', '')} {row.get('Profil_Demand', '')}".lower()
    if "anchor" in sub or "uniform" in sub:
        return "4. Demand Terkonsentrasi (Anchor)"
    if "dispersed" in sub:
        return "3. Dispersi Dispersed"
    if "intermediate" in sub:
        return "2. Dispersi Intermediate"
    return "1. Dispersi Compact / Baseline"


def plot_phase_diagram_multidim(win_df, out_path, cost_col="Rank1_Cost_SL", title_suffix="Garis Lurus"):
    df = win_df.dropna(subset=[cost_col]).copy()
    df["Dist_NM"] = df.get("DemandWeighted_Dist_NM", pd.Series(dtype=float)).fillna(
        df["Terminal"].map(TERM_DIST_NM).fillna(600.0)
    )
    df["Panel"] = df.apply(assign_dispersion_panel, axis=1)
    panels = [
        "1. Dispersi Compact / Baseline",
        "2. Dispersi Intermediate",
        "3. Dispersi Dispersed",
        "4. Demand Terkonsentrasi (Anchor)",
    ]
    fig, axes = plt.subplots(2, 2, figsize=(14, 10))
    for ax, pname in zip(axes.flat, panels):
        sub_p = df[df["Panel"] == pname]
        ax.set_facecolor("#F8FAFC")
        ax.set_title(f"{pname} (n={len(sub_p)})", fontsize=10.5, fontweight="bold")
        if not len(sub_p):
            ax.text(0.5, 0.5, "INSUFFICIENT EVIDENCE\n(Belum ada titik simulasi pada panel ini)",
                    ha="center", va="center", fontsize=9.5, color="#64748B", style="italic",
                    transform=ax.transAxes, bbox=dict(boxstyle="round", facecolor="#FEF3C7", edgecolor="#F59E0B"))
            ax.set_xlabel("Total Demand (BBTUD)", fontsize=8.5)
            ax.set_ylabel("Demand-Weighted Distance (NM)", fontsize=8.5)
            continue

        d_min, d_max = sub_p["Dist_NM"].min(), sub_p["Dist_NM"].max()
        ax.axhspan(0, max(50, d_min - 80), color="#E2E8F0", alpha=0.45, hatch="///", label="Extrapolation / Insufficient Evidence")
        ax.axhspan(d_max + 80, d_max + 350, color="#E2E8F0", alpha=0.45, hatch="///")

        if len(sub_p) >= 4 and sub_p["Total_BBTUD"].nunique() >= 2 and sub_p["Dist_NM"].nunique() >= 2:
            xi = np.linspace(sub_p["Total_BBTUD"].min(), sub_p["Total_BBTUD"].max(), 50)
            yi = np.linspace(d_min, d_max, 50)
            XI, YI = np.meshgrid(xi, yi)
            ZI = griddata((sub_p["Total_BBTUD"], sub_p["Dist_NM"]), sub_p[cost_col], (XI, YI), method="linear")
            if ZI is not None and np.isfinite(ZI).any():
                cs = ax.contour(XI, YI, ZI, levels=5, colors="#334155", linewidths=0.85, linestyles="--", alpha=0.75)
                ax.clabel(cs, inline=True, fontsize=7.5, fmt="$%.2f")

        x_pmin, x_pmax = float(sub_p["Total_BBTUD"].min()), float(sub_p["Total_BBTUD"].max())
        x_pspan = max(x_pmax - x_pmin, 10.0)
        ax.set_xlim(max(0.0, x_pmin - 0.14 * x_pspan), x_pmax + 0.16 * x_pspan)
        for cls, grp in sub_p.groupby("Rank1_Class"):
            ax.scatter(grp["Total_BBTUD"], grp["Dist_NM"], c=CLASS_COLORS.get(cls, "#475569"),
                       s=95, edgecolors="white", linewidth=1.1, label=f"{cls} ({len(grp)})", zorder=4)
            for _, r in grp.head(12).iterrows():
                is_right = float(r["Total_BBTUD"]) >= (x_pmin + 0.80 * x_pspan)
                ax.annotate(f"{r['Scenario_ID']}\n${r[cost_col]:.2f}", (r["Total_BBTUD"], r["Dist_NM"]),
                            textcoords="offset points", xytext=(-7 if is_right else 6, 8),
                            ha="right" if is_right else "left", fontsize=7.2, fontweight="bold", color="#0F172A",
                            bbox=dict(boxstyle="round,pad=0.12", facecolor="white", alpha=0.78, edgecolor="none"))

        coex = sub_p[sub_p["Zona_Coexistence"].str.contains("COEXISTENCE", na=False)]
        if len(coex):
            ax.scatter(coex["Total_BBTUD"], coex["Dist_NM"], facecolors="none", edgecolors="#DC2626",
                       s=210, linewidth=1.8, label="Zona Coexistence (<=5%)", zorder=5)

        ax.set_xlabel("Total Demand (BBTUD)", fontsize=8.5, fontweight="bold")
        ax.set_ylabel("Demand-Weighted Distance (NM)", fontsize=8.5, fontweight="bold")
        ax.grid(True, linestyle=":", alpha=0.5)
        ax.legend(loc="best", fontsize=7.2, frameon=True)

    fig.suptitle(f"Quantitative Matrix Map Multidimensi 4-Panel ({title_suffix}) + Kontur Logistics Cost (USD/MMBTU)\n"
                 f"[Area arsir = Interpolasi/Extrapolation | P2P-S & HYB H&S+Direct = NOT EVALUATED]",
                 fontsize=12, fontweight="bold", y=1.01)
    save_fig(fig, out_path)


def plot_crossover(win_df, out_path):
    """Grafik 03 (ADAPTIVE V1/V2): Clean full curves on small batch; demand-binned min envelope + 12 representative bars on V1/V2."""
    df = win_df.dropna(subset=["Rank1_Cost_SL"]).sort_values("Total_BBTUD").reset_index(drop=True)
    is_dense = len(df) > 20
    fig, (ax1, ax2) = plt.subplots(2, 1, figsize=(11.5, 8.6), sharex=False)
    for col, lbl, clr in [
        ("Cost_P2P_D", "Dedicated P2P (P2P-D)", CLASS_COLORS["P2P-D"]),
        ("Cost_MR_S", "Single-Vessel MR (MR-S)", CLASS_COLORS["MR-S"]),
        ("Cost_MR_M", "Multi-Vessel Pure MR (MR-M)", CLASS_COLORS["MR-M"]),
        ("Cost_HYB_P2P_MR", "Hybrid Fisik (P2P+MR)", CLASS_COLORS["HYB_P2P_MR"]),
        ("Cost_HS", "Hub & Spoke (H&S)", CLASS_COLORS["H&S"]),
    ]:
        if col not in df.columns:
            continue
        sub = df.dropna(subset=[col]).copy()
        if not len(sub):
            continue
        if is_dense:
            sub["_bin"] = pd.qcut(sub["Total_BBTUD"], q=min(12, sub["Total_BBTUD"].nunique()), duplicates="drop")
            agg = sub.groupby("_bin", observed=True).agg(x=("Total_BBTUD", "median"), y=(col, "min")).dropna().sort_values("x")
            ax1.plot(agg["x"], agg["y"], marker="o", markersize=6.5, linewidth=2.2, color=clr, label=f"{lbl} (min/bin)")
        else:
            ax1.plot(sub["Total_BBTUD"], sub[col], marker="o", markersize=7.5, linewidth=2.2, color=clr, label=lbl)

    ylo1, yhi1 = ax1.get_ylim()
    yspan1 = max(yhi1 - ylo1, 0.5)
    ax1.set_ylim(max(0.0, ylo1 - 0.16 * yspan1), yhi1 + 0.08 * yspan1)
    xlo1, xhi1 = ax1.get_xlim()
    if not is_dense:
        for _, r in df.iterrows():
            px = float(r["Total_BBTUD"])
            is_right = (px - xlo1) / max(xhi1 - xlo1, 1e-6) > 0.88
            ax1.annotate(f"{r['Scenario_ID']}\n${r['Rank1_Cost_SL']:.2f}", (px, r["Rank1_Cost_SL"]),
                         textcoords="offset points", xytext=(-6 if is_right else 0, -20),
                         ha="right" if is_right else "center", fontsize=7.5, fontweight="bold", color="#0F172A",
                         bbox=dict(boxstyle="round,pad=0.1", facecolor="white", alpha=0.78, edgecolor="none"))
    add_dual_mmscfd_axis(ax1)
    ax1.set_xlabel("Total Demand Energi (BBTUD)", fontweight="bold")
    ax1.set_ylabel("Logistics Cost (USD/MMBTU)", fontweight="bold")
    ax1.set_title("Kurva Cross-Over 6 Kelas Resmi: P2P-D vs MR-S vs MR-M vs HYB(P2P+MR) vs H&S\n(P2P-S & HYB H&S+Direct = NOT EVALUATED)", fontsize=11.5, fontweight="bold", pad=26)
    ax1.grid(True, linestyle=":", alpha=0.5)
    ax1.legend(fontsize=8.5, frameon=True)

    # Bottom bar chart: cap at 12 evenly-spaced representative scenarios on V1/V2 so bars remain clean & legible
    if len(df) > 12:
        idx_rep = np.unique(np.linspace(0, len(df) - 1, 12).round().astype(int))
        df_bar = df.iloc[idx_rep].reset_index(drop=True)
        bar_xlabel = f"12 Skenario Representatif dari {len(df)} Kondisi (Urut Total Demand BBTUD)"
    else:
        df_bar = df
        bar_xlabel = "Skenario (Urut Total Demand BBTUD)"
    x_pos = np.arange(len(df_bar))
    bars = ax2.bar(x_pos, df_bar["Rank1_Annualized_MUSD"].fillna(0), width=0.55,
                   color=[CLASS_COLORS.get(c, "#64748B") for c in df_bar["Rank1_Class"]], alpha=0.88, edgecolor="#0F172A")
    for b, (_, r) in zip(bars, df_bar.iterrows()):
        h = b.get_height()
        ax2.text(b.get_x() + b.get_width() / 2, h + 0.6, f"${h:.1f}M\n({r['Rank1_Class']})",
                 ha="center", va="bottom", fontsize=7.5 if len(df_bar) > 8 else 8, fontweight="bold")
    ax2.set_xticks(x_pos)
    ax2.set_xticklabels([f"{r['Scenario_ID']}\n({r['Total_BBTUD']:.0f} BBTUD)" for _, r in df_bar.iterrows()],
                        rotation=22 if len(df_bar) > 7 else 0, fontsize=8)
    ax2.set_ylabel("Annualized Total Cost (Juta USD/thn)", fontweight="bold")
    ax2.set_xlabel(bar_xlabel, fontweight="bold")
    ax2.set_ylim(0, max(10, df_bar["Rank1_Annualized_MUSD"].fillna(0).max() * 1.24))
    ax2.grid(True, axis="y", linestyle=":", alpha=0.5)
    save_fig(fig, out_path)


def plot_fleet_curve(all_df, out_path):
    """Grafik 04 (ADAPTIVE V1/V2): Integer X-ticks; individual curves on small batch, median+IQR U-curve on V1/V2."""
    ok = all_df[(all_df["status"] == "OK") & (all_df["methodInput"].isin(["milk-run", "hub-spoke"]))]
    fig, ax = plt.subplots(figsize=(10.5, 6))
    x_ticks = set()
    multi_groups = [(sid, meth, grp.sort_values("numVesselsInput"))
                    for (sid, meth), grp in ok.groupby(["scenarioId", "methodInput"]) if len(grp) >= 2]
    if len(multi_groups) <= 10:
        for sid, meth, grp in multi_groups:
            xs = grp["numVesselsInput"].astype(int).tolist()
            x_ticks.update(xs)
            ax.plot(xs, grp["logisticsCostSL"], marker="o", markersize=8, linewidth=2.2, label=f"{sid} ({meth})")
            for _, r in grp.iterrows():
                ax.annotate(f"${r['logisticsCostSL']:.2f}", (int(r["numVesselsInput"]), r["logisticsCostSL"]),
                            textcoords="offset points", xytext=(0, 8), ha="center", fontsize=8.5, fontweight="bold")
    else:
        for meth, clr, lbl in [("milk-run", "#EA580C", "Milk-Run (Median + P25-P75)"), ("hub-spoke", "#2563EB", "Hub & Spoke Feeder (Median + P25-P75)")]:
            sub = ok[ok["methodInput"] == meth]
            if not len(sub):
                continue
            agg = sub.groupby("numVesselsInput")["logisticsCostSL"].agg(
                med="median", p25=lambda s: s.quantile(0.25), p75=lambda s: s.quantile(0.75), cnt="count"
            ).reset_index()
            agg = agg[agg["cnt"] >= 2]
            if not len(agg):
                continue
            xs = agg["numVesselsInput"].astype(int).tolist()
            x_ticks.update(xs)
            ax.plot(xs, agg["med"], marker="o", markersize=8, linewidth=2.5, color=clr, label=lbl)
            ax.fill_between(xs, agg["p25"], agg["p75"], color=clr, alpha=0.16)
            for _, r in agg.iterrows():
                ax.annotate(f"${r['med']:.2f}", (int(r["numVesselsInput"]), r["med"]),
                            textcoords="offset points", xytext=(0, 9), ha="center", fontsize=8.5, fontweight="bold", color=clr)
    if x_ticks:
        ax.set_xticks(sorted(x_ticks))
        ax.set_xticklabels([f"{k} Kapal/Feeder" for k in sorted(x_ticks)], fontsize=9.5)
    ax.set_title("Kurva Transisi Jumlah Kapal / Feeder vs Logistics Cost (USD/MMBTU)", fontsize=12, fontweight="bold")
    ax.set_xlabel("Jumlah Kapal (Milk-Run) / Feeder (Hub & Spoke)", fontweight="bold")
    ax.set_ylabel("Logistics Cost (USD/MMBTU)", fontweight="bold")
    ax.grid(True, linestyle=":", alpha=0.5)
    ax.legend(fontsize=8.5, ncol=2 if len(multi_groups) <= 10 else 1)
    save_fig(fig, out_path)


def plot_capex_opex_breakdown(win_df, out_path):
    df = win_df.dropna(subset=["Rank1_CAPEX_MUSD", "Rank1_OPEX_MUSD"]).head(15)
    fig, ax = plt.subplots(figsize=(11, 6))
    x = np.arange(len(df))
    capex_ann = df["Rank1_CAPEX_MUSD"].fillna(0) / 20.0
    opex_ann = df["Rank1_OPEX_MUSD"].fillna(0)
    ax.bar(x, capex_ann, width=0.55, label="CAPEX Teramortisasi (Juta USD/thn)", color="#1D4ED8")
    ax.bar(x, opex_ann, width=0.55, bottom=capex_ann, label="OPEX Tahunan (Juta USD/thn)", color="#059669")
    for xi, (ca, op) in enumerate(zip(capex_ann, opex_ann)):
        ax.text(xi, ca + op + 0.6, f"${ca+op:.1f}M", ha="center", fontsize=8.5, fontweight="bold")
    ax.set_xticks(x)
    ax.set_xticklabels([f"{r['Scenario_ID']}\n({r['Rank1_Class']})" for _, r in df.iterrows()], rotation=25, ha="right", fontsize=8.5)
    ax.set_ylabel("Biaya Tahunan (Juta USD / tahun)", fontweight="bold")
    ax.set_title("Komposisi Annualized CAPEX vs OPEX Pemenang per Skenario", fontsize=12, fontweight="bold")
    ax.set_ylim(0, max(10, (capex_ann + opex_ann).max() * 1.18))
    ax.grid(True, axis="y", linestyle=":", alpha=0.5)
    ax.legend()
    save_fig(fig, out_path)


def plot_boundary_shift(win_df, bdf, out_path):
    fig, ax = plt.subplots(figsize=(10.5, 5.8))
    if len(bdf) and "Scenario_Winner" in bdf.columns:
        grp = bdf.groupby(["Blok", "Scenario_Winner"]).size().unstack(fill_value=0)
        bw = 0.35 if len(grp) <= 2 else 0.55
        grp.plot(kind="bar", stacked=True, width=bw, ax=ax, color=[CLASS_COLORS.get(c, "#64748B") for c in grp.columns], alpha=0.88, edgecolor="#0F172A")
        ax.set_ylabel("Jumlah Kondisi yang Berubah Pemenang", fontweight="bold")
    else:
        grp = win_df.groupby(["Blok", "Rank1_Class"]).size().unstack(fill_value=0)
        if len(grp):
            bw = 0.35 if len(grp) <= 2 else 0.55
            grp.plot(kind="bar", stacked=True, width=bw, ax=ax, color=[CLASS_COLORS.get(c, "#64748B") for c in grp.columns], alpha=0.88, edgecolor="#0F172A")
        ax.set_ylabel("Distribusi Pemenang per Blok Eksperimen", fontweight="bold")
    if len(grp) == 1:
        ax.set_xlim(-0.85, 0.85)
    ax.yaxis.set_major_locator(MaxNLocator(integer=True))
    ax.set_title("Pergeseran Batas Fase & Distribusi Pemenang per Blok Sensitivitas", fontsize=11.5, fontweight="bold")
    ax.set_xlabel("Blok Eksperimen", fontweight="bold")
    ax.tick_params(axis="x", rotation=12, labelsize=8.8)
    ax.grid(True, axis="y", linestyle=":", alpha=0.5)
    ax.legend(title="Pemenang #1", fontsize=8.5)
    save_fig(fig, out_path)


def plot_tornado(tdf, out_path):
    """Grafik 07 (POLISHED): Clean labels, explicit Baseline subtitle, auto margins."""
    df = tdf.head(20).iloc[::-1] if len(tdf) else pd.DataFrame()
    fig, ax = plt.subplots(figsize=(12, 6.8))
    base_sub = ""
    if len(df):
        b_id = df["Baseline_ID"].iloc[0] if "Baseline_ID" in df.columns else ""
        b_cost = df["Baseline_Cost_SL"].iloc[0] if "Baseline_Cost_SL" in df.columns else None
        if b_id and pd.notna(b_cost):
            base_sub = f"\n[Baseline Rujukan: {b_id} = ${float(b_cost):.3f}/MMBTU]"
        colors = ["#DC2626" if v > 0 else "#059669" for v in df["Delta_USD_MMBTU"]]
        labels = []
        for _, r in df.iterrows():
            raw = str(r["Parameter_Skenario"])
            short = raw if len(raw) <= 44 else (raw[:41].rstrip() + "...")
            labels.append(f"{r['Scenario_ID']}: {short}")
        ax.barh(labels, df["Delta_USD_MMBTU"], color=colors, alpha=0.88, edgecolor="#0F172A", linewidth=0.6)
        ax.axvline(0, color="#0F172A", linewidth=1.4)
        vmin = min(float(df["Delta_USD_MMBTU"].min()), -0.1)
        vmax = max(float(df["Delta_USD_MMBTU"].max()), 0.1)
        span = max(vmax - vmin, 0.2)
        ax.set_xlim(vmin - 0.34 * span, vmax + 0.34 * span)
        pad = 0.02 * span
        for idx, (_, r) in enumerate(df.iterrows()):
            v = float(r["Delta_USD_MMBTU"])
            ax.text(v + (pad if v >= 0 else -pad), idx, f"{v:+.3f} ({r['Delta_Pct']:+.1f}%)",
                    va="center", ha="left" if v >= 0 else "right", fontsize=8.2, fontweight="bold", color="#0F172A")
    ax.set_title(f"Tornado Sensitivity Chart — Efek Parameter Input terhadap Delta Logistics Cost (USD/MMBTU){base_sub}", fontsize=11.2, fontweight="bold")
    ax.set_xlabel("Delta Logistics Cost vs Baseline (USD/MMBTU)", fontweight="bold")
    ax.grid(True, axis="x", linestyle=":", alpha=0.5)
    save_fig(fig, out_path)


def plot_risk_32(win_df, out_path):
    rdf = win_df[win_df["Risk_Mode"].notna()].copy()
    grp = rdf.groupby("Risk_Mode", as_index=False)["Rank1_Cost_SL"].mean().sort_values("Rank1_Cost_SL")
    fig, ax = plt.subplots(figsize=(10, 5.5))
    x_pos = np.arange(len(grp))
    bw = 0.36 if len(grp) <= 2 else 0.5
    ax.bar(x_pos, grp["Rank1_Cost_SL"], width=bw, color="#7C3AED", alpha=0.85, edgecolor="#0F172A")
    for xi, (_, r) in enumerate(grp.iterrows()):
        ax.text(xi, r["Rank1_Cost_SL"] + 0.04, f"${r['Rank1_Cost_SL']:.3f}", ha="center", fontsize=9.5, fontweight="bold")
    ax.set_xticks(x_pos)
    ax.set_xticklabels(grp["Risk_Mode"], rotation=15 if len(grp) > 2 else 0, fontsize=9.5)
    if len(grp) == 1:
        ax.set_xlim(-0.85, 0.85)
    ax.set_title("Sensitivitas 32 Risiko Layer 1 (Holtrop OFF): Risk OFF vs R22 vs Kelompok / All 32 Risks", fontsize=11.5, fontweight="bold")
    ax.set_ylabel("Rata-Rata Logistics Cost Termurah (USD/MMBTU)", fontweight="bold")
    ax.set_ylim(0, max(1.0, grp["Rank1_Cost_SL"].max() * 1.22) if len(grp) else 1.0)
    ax.grid(True, axis="y", linestyle=":", alpha=0.5)
    save_fig(fig, out_path)


def plot_pareto_m11w2(win_df, out_path):
    df = win_df.dropna(subset=["Rank1_Cost_SL", "Rank1_SL_Pct"])
    is_dense = len(df) > 20
    fig, ax = plt.subplots(figsize=(10, 6))
    for mr, sub in df.groupby("Maint_Relief"):
        ax.scatter(sub["Rank1_Cost_SL"], sub["Rank1_SL_Pct"], s=52 if is_dense else 120, label=f"{mr} (n={len(sub)})", alpha=0.82 if is_dense else 0.9, edgecolors="#0F172A", linewidth=0.7)
        if not is_dense:
            for _, r in sub.iterrows():
                ax.annotate(r["Scenario_ID"], (r["Rank1_Cost_SL"], r["Rank1_SL_Pct"]),
                            textcoords="offset points", xytext=(5, 4), fontsize=8)
    if is_dense and len(df):
        for idx in dict.fromkeys([df["Rank1_Cost_SL"].idxmin(), df["Rank1_SL_Pct"].idxmin(), df[df["Rank1_SL_Pct"] >= 99.99]["Rank1_Cost_SL"].idxmin() if (df["Rank1_SL_Pct"] >= 99.99).any() else df["Rank1_SL_Pct"].idxmax()]):
            r = df.loc[idx]
            ax.annotate(f"{r['Scenario_ID']} (${r['Rank1_Cost_SL']:.2f})", (r["Rank1_Cost_SL"], r["Rank1_SL_Pct"]),
                        textcoords="offset points", xytext=(6, -10), fontsize=7.8, fontweight="bold",
                        bbox=dict(boxstyle="round,pad=0.15", facecolor="white", alpha=0.85, edgecolor="#94A3B8"))
    ax.set_title("Pareto Keandalan M11W2: Logistics Cost (USD/MMBTU) vs Service Level (%)", fontsize=12, fontweight="bold")
    ax.set_xlabel("Logistics Cost Garis Lurus (USD/MMBTU)", fontweight="bold")
    ax.set_ylabel("Service Level Volume (%)", fontweight="bold")
    ax.set_ylim(min(94, df["Rank1_SL_Pct"].min() - 2) if len(df) else 85, 101.5)
    ax.grid(True, linestyle=":", alpha=0.5)
    ax.legend(fontsize=8.2)
    save_fig(fig, out_path)


def plot_papua_and_a06(win_df, a06_path, out_path):
    fig, (ax1, ax2) = plt.subplots(1, 2, figsize=(12.5, 5.6))
    pap = win_df[win_df["Region"] == "Papua Utara"].dropna(subset=["Rank1_Cost_SL"]).sort_values("Total_BBTUD")
    if len(pap):
        pap_show = pap.iloc[np.unique(np.linspace(0, len(pap) - 1, 15).round().astype(int))] if len(pap) > 15 else pap
        ax1.bar(pap_show["Scenario_ID"], pap_show["Rank1_Cost_SL"], color=[CLASS_COLORS.get(c, "#64748B") for c in pap_show["Rank1_Class"]], edgecolor="#0F172A", linewidth=0.6)
        ax1.tick_params(axis="x", rotation=40, labelsize=7.5)
    else:
        ax1.text(0.5, 0.5, "Belum ada skenario Papua\npada batch smoke ini\n(Terisi otomatis di V1/V2)",
                 ha="center", va="center", transform=ax1.transAxes, color="#64748B",
                 bbox=dict(boxstyle="round", facecolor="#F1F5F9", edgecolor="#CBD5E1"))
    ax1.set_title(f"Validasi Blind Holdout Papua Utara (4 Node, n={len(pap)})", fontweight="bold")
    ax1.set_ylabel("Logistics Cost (USD/MMBTU)", fontweight="bold")
    ax1.grid(True, axis="y", linestyle=":", alpha=0.5)

    if os.path.exists(a06_path):
        a06 = pd.DataFrame(json.load(open(a06_path, "r", encoding="utf-8")))
        if len(a06):
            x_a = np.arange(len(a06))
            ax2.bar(x_a, a06["optimalityGapPct"].fillna(0), width=0.35, color="#0F766E", edgecolor="#0F172A")
            for xi, (_, r) in enumerate(a06.iterrows()):
                g = r["optimalityGapPct"]
                if pd.notna(g):
                    ax2.text(xi, g + 0.05, f"{g:.3f}%", ha="center", fontsize=9.5, fontweight="bold", color="#0F766E")
            ax2.set_xticks(x_a)
            ax2.set_xticklabels(a06["scenarioId"], fontsize=9.5)
            if len(a06) == 1:
                ax2.set_xlim(-0.85, 0.85)
            max_g = float(a06["optimalityGapPct"].fillna(0).max())
            ax2.set_ylim(0, max(1.0, max_g * 1.35))
            if max_g <= 0.001:
                r0 = a06.iloc[0]
                ax2.text(
                    0.5, 0.55,
                    f"EXACT MATCH (Gap 0.000%)\nExact USD {float(r0.get('exactBestUsdPerMmbtu', 0)):.4f} vs Beam USD {float(r0.get('beamBestUsdPerMmbtu', 0)):.4f}/MMBTU\n({len(a06)} kasus diuji, 100% optimal global)",
                    transform=ax2.transAxes, ha="center", va="center", fontsize=9.0, fontweight="bold", color="#065F46",
                    bbox=dict(boxstyle="round,pad=0.55", facecolor="#ECFDF5", edgecolor="#059669", linewidth=1.5),
                )
    ax2.set_title("Audit A06: Optimality Gap Beam Search vs Exact Solver (%)", fontweight="bold")
    ax2.set_ylabel("Optimality Gap (%)", fontweight="bold")
    ax2.grid(True, axis="y", linestyle=":", alpha=0.5)
    save_fig(fig, out_path)


def plot_rc1_rc4_and_autonomy(win_df, rc_df, out_path):
    fig, (ax1, ax2) = plt.subplots(1, 2, figsize=(13, 5.8))
    if len(rc_df):
        cols = [
            ("Cost_RC_S1_AllOnshore", "RC-S1\n(Onshore)", "#2563EB"),
            ("Cost_RC_S2_AllFSU", "RC-S2\n(FSU)", "#0D9488"),
            ("Cost_RC_S3_AllFSRU_Trestle", "RC-S3\n(FSRU+Trestle)", "#EA580C"),
            ("Cost_RC_S4_AllFSRU_Pipeline", "RC-S4\n(FSRU+Pipe)", "#7C3AED"),
            ("Cost_RC_S0_EndogenousMixed", "RC-S0\n(Endogenous)", "#059669"),
        ]
        means = [rc_df[c].dropna().mean() if c in rc_df.columns else np.nan for c, _, _ in cols]
        lbls = [l for _, l, _ in cols]
        clrs = [cl for _, _, cl in cols]
        if all(pd.isna(m) for m in means):
            ax1.text(0.5, 0.5,
                     "Biaya kebijakan Receiving (RC-S1..S4 & RC-S0) belum ter-emit\n"
                     "dari engine pada batch ini, jadi perbandingan belum dapat ditampilkan.\n"
                     "Perlu engine L2 meng-emit pol_costs per kebijakan (bukan sekadar menambah run).",
                     transform=ax1.transAxes, ha="center", va="center", fontsize=9.5, color="#78350F",
                     bbox=dict(boxstyle="round,pad=0.6", facecolor="#FEF3C7", edgecolor="#D97706", linewidth=1.4))
        else:
            ax1.bar(lbls, [m if pd.notna(m) else 0 for m in means], color=clrs, alpha=0.88, edgecolor="#0F172A")
            for l, m in zip(lbls, means):
                if pd.notna(m):
                    ax1.text(l, m + 0.04, f"${m:.3f}", ha="center", fontsize=9, fontweight="bold")
            ax1.set_ylim(0, max(1.0, max((m for m in means if pd.notna(m)), default=0.0) * 1.18))
    ax1.set_title("Poin 5: Perbandingan Kebijakan Receiving RC-S1..S4 vs RC-S0", fontweight="bold")
    ax1.set_ylabel("Rata-Rata System Logistics Cost (USD/MMBTU)", fontweight="bold")
    ax1.grid(True, axis="y", linestyle=":", alpha=0.5)

    aut = win_df.dropna(subset=["Storage_Autonomy_Days", "Autonomy_To_RTD_Ratio"])
    if len(aut):
        x_amin, x_amax = float(aut["Storage_Autonomy_Days"].min()), float(aut["Storage_Autonomy_Days"].max())
        x_aspan = max(x_amax - x_amin, 0.5)
        ax2.set_xlim(max(0.0, x_amin - 0.14 * x_aspan), x_amax + 0.16 * x_aspan)
        for cls, sub in aut.groupby("Rank1_Class"):
            ax2.scatter(sub["Storage_Autonomy_Days"], sub["Autonomy_To_RTD_Ratio"],
                        c=CLASS_COLORS.get(cls, "#475569"), s=115, edgecolors="#0F172A", label=cls, zorder=4)
            for _, r in sub.head(12).iterrows():
                is_right = float(r["Storage_Autonomy_Days"]) >= (x_amin + 0.80 * x_aspan)
                ax2.annotate(r["Scenario_ID"], (r["Storage_Autonomy_Days"], r["Autonomy_To_RTD_Ratio"]),
                             textcoords="offset points", xytext=(-7 if is_right else 6, -12 if r["Autonomy_To_RTD_Ratio"] >= 1.18 else 5),
                             ha="right" if is_right else "left", fontsize=8, fontweight="bold")
        ax2.axhline(1.2, color="#DC2626", linestyle="--", linewidth=1.5, label="Batas Aman 1.2x RTD")
        ax2.legend(fontsize=8.5)
    ax2.set_title("Poin 7.1: Ketahanan Tangki (Autonomy A_i) vs Rasio (A_i / RTD)", fontweight="bold")
    ax2.set_xlabel("Ketahanan Tangki / Working Storage Autonomy A_i (hari)", fontweight="bold")
    ax2.set_ylabel("Rasio Autonomy / Siklus RTD", fontweight="bold")
    ax2.grid(True, linestyle=":", alpha=0.5)
    save_fig(fig, out_path)


def plot_tornado_ceteris_paribus(cp_df, out_path):
    """Grafik 07B: Tornado Efek Murni Per-Faktor (Ceteris-Paribus, membandingkan pasangan input identik)."""
    fig, ax = plt.subplots(figsize=(12, 6.6))
    measured = cp_df[cp_df["Status_Data"] == "TERUKUR_MURNI"].dropna(subset=["Delta_Mean_USD"]).copy() if len(cp_df) else pd.DataFrame()
    pending = cp_df[cp_df["Status_Data"] != "TERUKUR_MURNI"] if len(cp_df) else pd.DataFrame()
    if len(measured):
        measured = measured.sort_values("Abs_Impact_USD", ascending=True)
        labels = [f"{r['Faktor_Input']}\n({r['Jml_Pasangan_Identik']} pasangan)" for _, r in measured.iterrows()]
        vals = measured["Delta_Mean_USD"].astype(float).values
        colors = ["#DC2626" if v > 0 else "#059669" for v in vals]
        ax.barh(labels, vals, color=colors, alpha=0.88, edgecolor="#0F172A", linewidth=0.7, height=0.58)
        ax.axvline(0, color="#0F172A", linewidth=1.4)
        vmin = min(float(vals.min()), -0.1)
        vmax = max(float(vals.max()), 0.1)
        span = max(vmax - vmin, 0.25)
        ax.set_xlim(vmin - 0.36 * span, vmax + 0.38 * span)
        pad = 0.02 * span
        for idx, (_, r) in enumerate(measured.iterrows()):
            v = float(r["Delta_Mean_USD"])
            p = float(r["Delta_Pct"])
            fl = int(r["Flip_Pemenang_Count"])
            fl_txt = f" | {fl}x flip" if fl > 0 else ""
            ax.text(v + (pad if v >= 0 else -pad), idx, f"{v:+.3f} ({p:+.1f}%){fl_txt}",
                    va="center", ha="left" if v >= 0 else "right", fontsize=8.3, fontweight="bold", color="#0F172A")
        if len(pending):
            p_names = ", ".join(pending["Faktor_Input"].astype(str).tolist()[:6])
            ax.text(0.5, -0.15, f"Faktor tambahan otomatis terukur penuh saat V1/V2 dijalankan: {p_names}",
                    transform=ax.transAxes, ha="center", va="top", fontsize=8.2, style="italic", color="#475569")
    else:
        ax.text(0.5, 0.5, "Pasangan Ceteris-Paribus penuh terisi otomatis pada batch V1/V2",
                transform=ax.transAxes, ha="center", va="center", fontsize=10, color="#64748B",
                bbox=dict(boxstyle="round", facecolor="#F1F5F9", edgecolor="#CBD5E1"))
    ax.set_title("Tornado Efek Murni Per-Faktor (Ceteris-Paribus) terhadap Logistics Cost (USD/MMBTU)\n[Membandingkan pasangan skenario dengan seluruh input lain IDENTIK]", fontsize=11.2, fontweight="bold")
    ax.set_xlabel("Rata-Rata Delta Logistics Cost Murni (USD/MMBTU)", fontweight="bold")
    ax.grid(True, axis="x", linestyle=":", alpha=0.5)
    save_fig(fig, out_path)


def encode_web_preview(path, max_w=1250):
    """Compress embedded dashboard image cleanly (~5x smaller HTML, razor-sharp on screen; 300 DPI PNG untouched on disk)."""
    if HAS_PIL:
        with Image.open(path) as im:
            im = im.convert("RGB")
            if im.width > max_w:
                new_h = int(im.height * (max_w / im.width))
                im = im.resize((max_w, new_h), Image.LANCZOS)
            buf = io.BytesIO()
            im.save(buf, format="JPEG", quality=86, optimize=True)
            return "data:image/jpeg;base64," + base64.b64encode(buf.getvalue()).decode("ascii")
    with open(path, "rb") as f:
        return "data:image/png;base64," + base64.b64encode(f.read()).decode("ascii")


def build_html_dashboard(win_df, rc_df, qdf, kamus_df, charts_catalog, version_tag, out_html, re_meta=None, exec_df=None, funnel_summary=None):
    funnel_summary = funnel_summary if isinstance(funnel_summary, dict) else {"available": False}
    l1l2_file = f"Laporan_Layer1_vs_Layer2_{version_tag}.html"  # ditulis sensitivitasDashboard.js di folder output yang sama
    if not os.path.exists(os.path.join(os.path.dirname(out_html), l1l2_file)):
        l1l2_file = None
    records = win_df.replace({np.nan: None}).to_dict(orient="records")
    rc_records = rc_df.replace({np.nan: None}).to_dict(orient="records") if len(rc_df) else []
    q_records = qdf.replace({np.nan: None}).to_dict(orient="records") if len(qdf) else []
    k_records = kamus_df.replace({np.nan: None}).to_dict(orient="records") if len(kamus_df) else []
    exec_records = exec_df.replace({np.nan: None}).to_dict(orient="records") if (exec_df is not None and len(exec_df)) else []
    re_meta = re_meta or {}
    re_save_pct = re_meta.get("runtimeSavingsEstimate", {}).get("estimatedRuntimeSavingsPct", 75.0)
    models_dict = re_meta.get("models", {}) if isinstance(re_meta.get("models"), dict) else re_meta
    re_models_ready = sum(
        1 for k in ("model_scheme", "model_fleet_size", "model_vessel_band", "model_rc")
        if isinstance(models_dict.get(k), dict) and (
            models_dict[k].get("root") is not None or bool(models_dict[k].get("classes"))
        )
    )

    embedded_charts = []
    for cid, title, desc, fpath in charts_catalog:
        if os.path.exists(fpath):
            embedded_charts.append({
                "id": cid,
                "title": title,
                "desc": desc,
                "fname": os.path.basename(fpath),
                "src": encode_web_preview(fpath),
            })

    html = f"""<!DOCTYPE html>
<html lang="id">
<head>
<meta charset="UTF-8" />
<title>Dashboard Sensitivitas ENERGIS Layer 1 ({version_tag.upper()}) — All-in-One</title>
<style>
  * {{ box-sizing: border-box; }}
  body {{ font-family: 'Segoe UI', system-ui, -apple-system, sans-serif; margin: 0; background: #f1f5f9; color: #0f172a; }}
  header {{ background: linear-gradient(135deg, #0f294a 0%, #1e3a5f 100%); color: #fff; padding: 20px 28px; box-shadow: 0 2px 8px rgba(0,0,0,.15); }}
  header h1 {{ margin: 0; font-size: 20px; }}
  header p {{ margin: 5px 0 0; opacity: .9; font-size: 12.5px; }}
  .tabs {{ display: flex; gap: 6px; background: #fff; padding: 10px 28px 0; border-bottom: 1px solid #cbd5e1; position: sticky; top: 0; z-index: 20; flex-wrap: wrap; }}
  .tab-btn {{ padding: 10px 16px; border: none; background: transparent; cursor: pointer; font-weight: 600; font-size: 13px; color: #475569; border-bottom: 3px solid transparent; transition: .15s; }}
  .tab-btn:hover {{ color: #0f172a; }}
  .tab-btn.active {{ color: #1d4ed8; border-bottom-color: #1d4ed8; }}
  .wrap {{ max-width: 1560px; margin: 18px auto; padding: 0 22px 44px; }}
  .panel {{ display: none; }}
  .panel.active {{ display: block; }}
  .kpis {{ display: grid; grid-template-columns: repeat(6, 1fr); gap: 12px; margin-bottom: 18px; }}
  .card {{ background: #fff; border: 1px solid #e2e8f0; border-radius: 10px; padding: 14px 16px; box-shadow: 0 1px 3px rgba(0,0,0,.05); }}
  .kpi-val {{ font-size: 22px; font-weight: 700; color: #0f294a; margin-top: 2px; }}
  .kpi-lbl {{ font-size: 11px; color: #64748b; text-transform: uppercase; letter-spacing: .04em; font-weight: 600; }}
  .grid-2 {{ display: grid; grid-template-columns: repeat(2, 1fr); gap: 16px; margin-bottom: 18px; }}
  .chart-card {{ background: #fff; border: 1px solid #e2e8f0; border-radius: 12px; padding: 14px 16px; box-shadow: 0 1px 4px rgba(0,0,0,.05); }}
  .chart-card h3 {{ margin: 0 0 4px; font-size: 14.5px; color: #0f294a; }}
  .chart-card p {{ margin: 0 0 10px; font-size: 12px; color: #64748b; }}
  .chart-img {{ width: 100%; border-radius: 8px; border: 1px solid #e2e8f0; cursor: zoom-in; transition: transform .15s; }}
  .chart-img:hover {{ transform: scale(1.008); box-shadow: 0 4px 14px rgba(0,0,0,.1); }}
  .filters {{ display: flex; gap: 10px; flex-wrap: wrap; margin-bottom: 14px; }}
  select, input {{ padding: 8px 11px; border: 1px solid #cbd5e1; border-radius: 7px; font-size: 13px; background: #fff; }}
  table {{ width: 100%; border-collapse: collapse; font-size: 11.8px; background: #fff; }}
  th, td {{ border-bottom: 1px solid #e2e8f0; padding: 8px 9px; text-align: left; vertical-align: top; }}
  th {{ background: #1e293b; color: #fff; position: sticky; top: 0; font-size: 11.2px; white-space: nowrap; }}
  th.has-tip {{ cursor: help; }}
  .info-i {{ display: inline-block; width: 14px; height: 14px; line-height: 14px; text-align: center; border-radius: 50%; background: #475569; color: #fff; font-size: 9.5px; margin-left: 3px; }}
  tr:hover {{ background: #f8fafc; }}
  .badge {{ display: inline-block; padding: 2px 7px; border-radius: 999px; color: #fff; font-weight: 600; font-size: 10.5px; white-space: nowrap; }}
  .P2P-D {{ background: #2563eb; }} .MR-S {{ background: #059669; }} .MR-M {{ background: #0d9488; }}
  .HYB_P2P_MR {{ background: #ea580c; }} .HS {{ background: #7c3aed; }} .INFEASIBLE {{ background: #94a3b8; }}
  .tbl-box {{ max-height: 540px; overflow: auto; border: 1px solid #cbd5e1; border-radius: 9px; margin-bottom: 18px; }}
  .loc-detail {{ font-size: 11px; color: #334155; max-width: 260px; line-height: 1.35; }}
  .svg-wrap {{ position: relative; width: 100%; }}
  #tooltip {{ position: fixed; pointer-events: none; background: rgba(15,23,42,.96); color: #fff; padding: 9px 12px; border-radius: 8px; font-size: 12px; line-height: 1.45; display: none; z-index: 999; max-width: 340px; box-shadow: 0 6px 18px rgba(0,0,0,.25); }}
  #lightbox {{ position: fixed; inset: 0; background: rgba(15,23,42,.88); display: none; align-items: center; justify-content: center; z-index: 1000; padding: 24px; cursor: zoom-out; }}
  #lightbox img {{ max-width: 96%; max-height: 94%; border-radius: 8px; background: #fff; padding: 8px; }}
  .section-title {{ font-size: 15px; font-weight: 700; color: #0f294a; margin: 18px 0 10px; }}
  .banner-note {{ background: #eff6ff; border: 1px solid #bfdbfe; color: #1e3a8a; padding: 10px 14px; border-radius: 8px; font-size: 12.5px; margin-bottom: 14px; }}
  .re-grid {{ display: grid; grid-template-columns: 1.05fr 1fr; gap: 16px; margin-bottom: 18px; }}
  .re-field {{ display: flex; flex-direction: column; gap: 4px; margin-bottom: 10px; font-size: 12.5px; }}
  .re-field label {{ font-weight: 600; color: #334155; }}
  .re-row {{ display: grid; grid-template-columns: 1fr 1fr; gap: 10px; }}
  .re-out-box {{ background: linear-gradient(135deg, #f8fafc 0%, #eff6ff 100%); border: 1.5px solid #93c5fd; border-radius: 12px; padding: 16px; }}
  .re-pill {{ display: inline-block; padding: 5px 12px; border-radius: 999px; font-weight: 700; font-size: 14px; color: #fff; background: #1d4ed8; }}
  .re-meta-grid {{ display: grid; grid-template-columns: repeat(2, 1fr); gap: 10px; margin-top: 12px; }}
  .re-mini {{ background: #fff; border: 1px solid #e2e8f0; border-radius: 8px; padding: 10px 12px; }}
  @media (max-width: 1024px) {{ .grid-2, .re-grid {{ grid-template-columns: 1fr; }} .kpis {{ grid-template-columns: repeat(2, 1fr); }} }}
</style>
</head>
<body>
<header>
  <h1>ENERGIS Supply Chain Layer 1 (Rev.9.2.1) — Dashboard Analisis Sensitivitas ({version_tag.upper()})</h1>
  <p>6 Peta Fase Termodinamika (Skema, Jarak, Node, Tangki, Jumlah Kapal &amp; RC1-RC4) | 6 Kelas Resmi | Rekomendasi Engine ({re_models_ready}/4 Model Node.js Siap, Hemat Runtime ~{re_save_pct:.1f}%)</p>
</header>
<div class="tabs">
  <button class="tab-btn active" onclick="openTab('tabOverview', this)">1. 6 Peta Fase Termodinamika &amp; Grafik Interaktif</button>
  <button class="tab-btn" onclick="openTab('tabGallery', this)">2. Galeri Lengkap ({len(embedded_charts)} Grafik 300 DPI)</button>
  <button class="tab-btn" onclick="openTab('tabTables', this)">3. Tabel Detail (Lokasi, Kapal, RC1-RC4, Qualitative Map)</button>
  <button class="tab-btn" onclick="openTab('tabKamus', this)">4. Kamus Istilah ({len(k_records)} Istilah)</button>
  <button class="tab-btn" onclick="openTab('tabReSim', this)">5. Simulasi Rekomendasi Engine &amp; Ringkasan Eksekutif</button>
  <button class="tab-btn" onclick="openTab('tabFunnel', this)">6. Funnel L1&rarr;L2 (Lolos / Gagal &amp; Alasan)</button>
  {'''<button class="tab-btn" onclick="openTab('tabL1L2', this)">7. Layer 1 vs Layer 2 &amp; Winner Matrix</button>''' if l1l2_file else ''}
</div>
<div class="wrap">
  <div class="kpis" id="kpis"></div>
  <div class="banner-note" id="scopeBanner" style="background:#fef3c7;border-color:#fcd34d;color:#78350f;"></div>

  <!-- TAB 1: 6 THERMODYNAMIC PHASE DIAGRAMS + INTERACTIVE SVG -->
  <div id="tabOverview" class="panel active">
    <div class="banner-note">
      <b>Tips:</b> Klik gambar grafik mana pun untuk <b>zoom layar penuh</b>. Arahkan kursor (<i>hover</i>) pada grafik interaktif atau ikon <b>&#9432;</b> di judul tabel untuk penjelasan &amp; detail BBTUD/MMSCFD.
      | <b>Rekomendasi Engine:</b> File <code>recommendation_model_{version_tag}.json</code> telah mengekspor <b>{re_models_ready}/4 pohon keputusan executable Node.js</b> (Skema, Jumlah Kapal 1V..4+V, Band Kapasitas, &amp; RC) dengan estimasi penghematan runtime <b>~{re_save_pct:.1f}%</b> saat diintegrasikan ke Code Layer 1.
    </div>
    <div class="grid-2" id="heroPhaseGrid"></div>
    <div class="grid-2">
      <div class="chart-card">
        <h3>Grafik Interaktif: Kurva Biaya (USD/MMBTU) per Kelas</h3>
        <p>Hover titik untuk melihat lokasi tujuan, BBTUD &amp; MMSCFD, kapal terpilih, RC optimum, &amp; service level.</p>
        <div class="svg-wrap" id="svgCrossOver"></div>
      </div>
      <div class="chart-card">
        <h3>Grafik Interaktif: Perbandingan Receiving Terminal RC-S1..S4 vs RC-S0</h3>
        <p>Hover batang untuk melihat rata-rata biaya sistem per kebijakan terminal penerima (Onshore, FSU, FSRU).</p>
        <div class="svg-wrap" id="svgRcBar"></div>
      </div>
    </div>
  </div>

  <!-- TAB 2: FULL GALLERY -->
  <div id="tabGallery" class="panel">
    <div class="grid-2" id="galleryGrid"></div>
  </div>

  <!-- TAB 7: LAYER 1 VS LAYER 2 (report.html dari benchmarkReport.js, file di folder yang sama) -->
  {f'<div id="tabL1L2" class="panel"><iframe src="{l1l2_file}" title="Layer 1 vs Layer 2" loading="lazy" style="width:100%;height:88vh;border:1px solid #cbd5e1;border-radius:8px;"></iframe></div>' if l1l2_file else ''}

  <!-- TAB 6: FUNNEL L1->L2 (LOLOS / GAGAL & ALASAN) -->
  <div id="tabFunnel" class="panel">
    <div class="banner-note">
      <b>Funnel L1&rarr;L2 (broad pool):</b> setiap kondisi menguji <b>SEMUA kapal kandidat</b> dari shortlist Layer 1 di Layer 2 (bukan hanya pemenang #1). Status lolos/gagal di bawah bersifat <b>otoritatif dari engine</b> (<code>horizonSimulator.passReasons</code>), bukan tebakan dashboard.
    </div>
    <div class="kpis" id="funnelKpis" style="grid-template-columns: repeat(4, 1fr);"></div>
    <div class="chart-card" style="margin-bottom:16px;">
      <h3>Komposisi Hasil Simulasi Kapal-Kombinasi</h3>
      <p>Proporsi kapal-kombinasi yang lolos L2 vs gagal, dipecah per alasan kegagalan.</p>
      <div id="funnelBar"></div>
    </div>
    <div class="chart-card">
      <h3>Rincian Alasan Gagal L2</h3>
      <p>Mengapa sebuah kapal-kombinasi gugur: service level, operabilitas maritim/cuaca, kecocokan fisik, atau error.</p>
      <div class="tbl-box">
        <table>
          <thead><tr><th>Alasan</th><th>Jumlah</th><th>% dari Total</th><th>% dari Gagal</th><th>Konteks</th></tr></thead>
          <tbody id="funnelReasonBody"></tbody>
        </table>
      </div>
    </div>
  </div>

  <!-- TAB 3: DETAILED TABLES -->
  <div id="tabTables" class="panel">
    <div class="filters">
      <select id="fRegion"><option value="">Semua Region</option></select>
      <select id="fTerm"><option value="">Semua Terminal</option></select>
      <select id="fWinner"><option value="">Semua Pemenang</option></select>
      <select id="fRc"><option value="">Semua Kebijakan RC</option></select>
      <input id="fSearch" placeholder="Cari Scenario_ID / Lokasi / Nama Kapal..." style="min-width:270px;" />
    </div>
    <div class="section-title">A. Winner Matrix Lengkap (Rincian Lokasi Tujuan, Demand BBTUD &amp; MMSCFD, Kapal, Biaya, &amp; Zona Fase)</div>
    <div class="tbl-box">
      <table>
        <thead>
          <tr>
            <th>ID</th>
            <th>Terminal Sumber</th>
            <th class="has-tip" onmousemove="showTip(event, 'Daftar lengkap lokasi pembangkit/pelabuhan tujuan beserta demand masing-masing dalam BBTUD dan MMSCFD.')" onmouseout="hideTip()">Rincian Lokasi Tujuan &amp; Demand <span class="info-i">i</span></th>
            <th class="has-tip" onmousemove="showTip(event, 'Total kebutuhan energi (BBTUD) dan volume gas ekivalennya (MMSCFD) sesuai GHV terminal sumber.')" onmouseout="hideTip()">Total Demand <span class="info-i">i</span></th>
            <th class="has-tip" onmousemove="showTip(event, 'Rasio Sebaran Jaringan (R_D = MST / Jarak Sumber). Nilai kecil (~0.20) = pembangkit berdekatan (cocok Milk-Run); nilai besar (~0.80) = menyebar jauh (P2P / H&amp;S mulai unggul).')" onmouseout="hideTip()">Sebaran (R_D) <span class="info-i">i</span></th>
            <th class="has-tip" onmousemove="showTip(event, 'Pola distribusi termurah (P2P-D, MR-S, MR-M, HYB_P2P_MR, H&amp;S) beserta nama kapal terpilih &amp; siklus pulang-pergi (RTD hari).')" onmouseout="hideTip()">Pemenang #1 &amp; Kapal <span class="info-i">i</span></th>
            <th class="has-tip" onmousemove="showTip(event, 'Biaya Logistik Garis Lurus (USD/MMBTU, ranking utama) dan Memo CRF 10% (USD/MMBTU).')" onmouseout="hideTip()">Biaya SL / CRF <span class="info-i">i</span></th>
            <th class="has-tip" onmousemove="showTip(event, 'Total investasi CAPEX dan biaya operasi tahunan OPEX (Juta USD).')" onmouseout="hideTip()">CAPEX / OPEX <span class="info-i">i</span></th>
            <th class="has-tip" onmousemove="showTip(event, 'Receiving Configuration optimum: RC-1 Onshore, RC-2 FSU, RC-3 FSRU+Trestle, RC-4 FSRU+Pipeline.')" onmouseout="hideTip()">RC Optimum <span class="info-i">i</span></th>
            <th class="has-tip" onmousemove="showTip(event, 'Total kapasitas tangki darat (m3) dan Ketahanan Tangki / Working Storage Autonomy (hari) dari penuh 98% ke heel 5%.')" onmouseout="hideTip()">Tangki &amp; Ketahanan <span class="info-i">i</span></th>
            <th class="has-tip" onmousemove="showTip(event, 'SL Energi = % energi demand terlayani — INI dasar kelulusan LOLOS (harus >= target). Avail = Ketersediaan min-lokasi (1 - jam stockout/jam); bisa jauh lebih rendah bila satu lokasi sering kehabisan stok (mis. satelit hub-spoke). Avail rendah ditandai merah &#9888;.')" onmouseout="hideTip()">SL Energi / Avail <span class="info-i">i</span></th>
            <th class="has-tip" onmousemove="showTip(event, 'Pola alternatif #2 termurah &amp; selisih biayanya (%) dibanding Pemenang #1.')" onmouseout="hideTip()">Runner-Up &amp; Gap <span class="info-i">i</span></th>
            <th class="has-tip" onmousemove="showTip(event, 'Audit Poin 6: Memisahkan Hybrid Fisik (kombinasi >=2 pola dipakai nyata), Hybrid Pemenang (lebih murah dari semua pola murni), dan Zona Coexistence (selisih #2 vs #1 <= 5%).')" onmouseout="hideTip()">Status Hybrid &amp; Coexistence <span class="info-i">i</span></th>
          </tr>
        </thead>
        <tbody id="tbody"></tbody>
      </table>
    </div>

    <div class="section-title">B. Evaluasi Receiving Infrastructure RC1-RC4 (Audit Poin 5)</div>
    <div class="tbl-box">
      <table>
        <thead>
          <tr>
            <th>ID</th><th>Blok</th><th>Total BBTUD</th><th>Pemenang</th><th>RC-S1 Onshore</th><th>RC-S2 FSU</th>
            <th>RC-S3 FSRU+Trestle</th><th>RC-S4 FSRU+Pipe</th><th>RC-S0 Endogenous</th><th>RC Terpilih</th><th>Hemat S0 vs S1</th>
          </tr>
        </thead>
        <tbody id="tbodyRc"></tbody>
      </table>
    </div>

    <div class="section-title">C. Qualitative Matrix Map — Aturan Keputusan Terkalibrasi (Audit Poin 7.2)</div>
    <div class="tbl-box">
      <table>
        <thead>
          <tr>
            <th>No</th><th>Kondisi Jaringan / Lapangan</th><th>Mekanisme Ekonomi &amp; Teknis</th><th>Kandidat Pola / RC</th>
            <th>Batas Kuantitatif (Hasil Simulasi)</th><th>Keyakinan (%)</th><th>Jml Skenario</th><th>Pengecualian</th>
          </tr>
        </thead>
        <tbody id="tbodyQual"></tbody>
      </table>
    </div>
  </div>

  <!-- TAB 4: KAMUS VARIABEL -->
  <div id="tabKamus" class="panel">
    <div class="section-title">Kamus Lengkap Istilah, Variabel, Peta Fase &amp; Cara Membaca Output Sensitivitas Layer 1</div>
    <div class="filters">
      <select id="fKamusKat"><option value="">Semua Kategori</option></select>
      <input id="fKamusSearch" placeholder="Cari istilah (mis. Delta Cost, Coexistence, Triple Point, R_D, RC-1, A06, RTD)..." style="min-width:360px;" />
      <span id="kamusCount" style="align-self:center;font-size:12.5px;color:#475569;font-weight:600;"></span>
    </div>
    <div class="tbl-box" style="max-height:none;">
      <table>
        <thead>
          <tr><th style="width:17%">Kategori</th><th style="width:23%">Istilah / Nama Kolom</th><th style="width:34%">Arti dalam Bahasa Indonesia</th><th style="width:26%">Contoh / Cara Membaca</th></tr>
        </thead>
        <tbody id="tbodyKamus"></tbody>
      </table>
    </div>
  </div>

  <!-- TAB 5: LIVE REKOMENDASI ENGINE SIMULATOR + EXECUTIVE ANSWERS -->
  <div id="tabReSim" class="panel">
    <div class="banner-note">
      <b>Simulasi Langsung Otak Tombol "Rekomendasi Engine" (Code Layer 1):</b> Penguji ini mengeksekusi <b>4 pohon keputusan JSON yang sama persis</b> dengan yang akan dipasang di backend Node.js (<code>recommendation_model_{version_tag}.json</code>). Ubah input di kiri untuk melihat rekomendasi skema, jumlah kapal, ukuran kapal, &amp; receiving terminal secara instan (&lt; 1 ms)!
    </div>
    <div class="re-grid">
      <div class="card">
        <div class="section-title" style="margin-top:0;">Input Skenario Uji (Live)</div>
        <div class="re-row">
          <div class="re-field"><label>Total Demand Energi (BBTUD)</label><input id="reBbtud" type="number" step="1" min="5" max="400" value="60" oninput="runReSim()" /></div>
          <div class="re-field"><label>Ekivalen Volume Gas (MMSCFD)</label><input id="reMmscfd" type="text" readonly style="background:#f8fafc;color:#475569;" /></div>
        </div>
        <div class="re-row">
          <div class="re-field"><label>Jumlah Lokasi Tujuan (N Node)</label><input id="reNodes" type="number" step="1" min="2" max="12" value="4" oninput="runReSim()" /></div>
          <div class="re-field"><label>Jarak Laut dari Sumber (NM)</label><input id="reDist" type="number" step="10" min="100" max="2200" value="550" oninput="runReSim()" /></div>
        </div>
        <div class="re-row">
          <div class="re-field"><label>Rasio Sebaran R_D (MST / Jarak)</label><input id="reRd" type="number" step="0.05" min="0.05" max="1.5" value="0.50" oninput="runReSim()" /></div>
          <div class="re-field"><label>Rasio Ketahanan Tangki (A_i / RTD)</label><input id="reAut" type="number" step="0.1" min="0.4" max="3.0" value="1.10" oninput="runReSim()" /></div>
        </div>
        <div class="re-row">
          <div class="re-field"><label>Batimetri Dasar Laut</label><select id="reBathy" onchange="runReSim()"><option value="0">BATNAS</option><option value="1">GEBCO</option></select></div>
          <div class="re-field"><label>Karakteristik Dasar Laut</label><select id="reRock" onchange="runReSim()"><option value="0">Mud / Sand-Clay</option><option value="1">Rock / Coral</option></select></div>
        </div>
        <div class="re-row">
          <div class="re-field"><label>Site Condition (Cuaca Pantai)</label><select id="reSiteOff" onchange="runReSim()"><option value="0">ON (Auto Metocean)</option><option value="1">OFF (Hs Manual)</option></select></div>
          <div class="re-field"><label>32 Risiko Layer 1 (Holtrop OFF)</label><select id="reRiskOn" onchange="runReSim()"><option value="0">Risk OFF</option><option value="1">Risk ON (R22 / 32 Risks)</option></select></div>
        </div>
        <div class="re-field"><label>Mode Perawatan Dry-Dock M11W2</label><select id="reDeficit" onchange="runReSim()"><option value="0">Relief Vessel (Spot Charter 1.5x-2.5x)</option><option value="1">Deficit (Tanpa Kapal Pengganti)</option></select></div>
      </div>
      <div class="re-out-box" id="reOutput"></div>
    </div>

    <div class="section-title">Ringkasan Jawaban Eksekutif — Siap Presentasi Manajemen (PPT)</div>
    <div class="tbl-box" style="max-height:none;">
      <table>
        <thead>
          <tr><th style="width:5%">No</th><th style="width:34%">Pertanyaan Kunci Manajemen</th><th style="width:61%">Jawaban Empiris Hasil Simulasi ({version_tag.upper()})</th></tr>
        </thead>
        <tbody id="tbodyExec"></tbody>
      </table>
    </div>
  </div>
</div>

<div id="tooltip"></div>
<div id="lightbox" onclick="this.style.display='none'"><img id="lbImg" src="" /></div>

<script>
const DATA = {json.dumps(records, ensure_ascii=False)};
const RC_DATA = {json.dumps(rc_records, ensure_ascii=False)};
const Q_DATA = {json.dumps(q_records, ensure_ascii=False)};
const KAMUS = {json.dumps(k_records, ensure_ascii=False)};
const EXEC_DATA = {json.dumps(exec_records, ensure_ascii=False)};
const RE_MODEL = {json.dumps(re_meta, ensure_ascii=False)};
const CHARTS = {json.dumps(embedded_charts, ensure_ascii=False)};
const FUNNEL = {json.dumps(funnel_summary, ensure_ascii=False)};
const RE_SAVE_PCT = {json.dumps(round(float(re_save_pct), 1))};
const COLORS = {{ 'P2P-D': '#2563eb', 'MR-S': '#059669', 'MR-M': '#0d9488', 'HYB_P2P_MR': '#ea580c', 'H&S': '#7c3aed', 'INFEASIBLE': '#94a3b8' }};

function openTab(id, btn) {{
  document.querySelectorAll('.panel').forEach(p => p.classList.remove('active'));
  document.querySelectorAll('.tab-btn').forEach(b => b.classList.remove('active'));
  document.getElementById(id).classList.add('active');
  btn.classList.add('active');
}}
function zoomImg(src) {{
  document.getElementById('lbImg').src = src;
  document.getElementById('lightbox').style.display = 'flex';
}}
const tip = document.getElementById('tooltip');
function showTip(e, html) {{
  tip.innerHTML = html; tip.style.display = 'block';
  tip.style.left = Math.min(window.innerWidth - 360, e.clientX + 14) + 'px';
  tip.style.top = Math.min(window.innerHeight - 200, e.clientY + 14) + 'px';
}}
function hideTip() {{ tip.style.display = 'none'; }}

function fillSelect(id, field) {{
  const sel = document.getElementById(id);
  [...new Set(DATA.map(d => d[field]).filter(Boolean))].sort().forEach(v => {{
    const o = document.createElement('option'); o.value = v; o.textContent = v; sel.appendChild(o);
  }});
}}
fillSelect('fRegion','Region'); fillSelect('fTerm','Terminal'); fillSelect('fWinner','Rank1_Class'); fillSelect('fRc','RC_Policy');
function fmt(v, d=4) {{ return (v === null || v === undefined || Number.isNaN(Number(v))) ? '-' : Number(v).toFixed(d); }}
function badge(c) {{
  const cls = (c === 'H&S') ? 'HS' : (c || 'INFEASIBLE');
  return `<span class="badge ${{cls}}">${{c || '-'}}</span>`;
}}

function renderHeroPhases() {{
  const heroIds = new Set(['01A', '01B', '02A', '02B', '04B', '11B']);
  const heroes = CHARTS.filter(c => heroIds.has(c.id));
  document.getElementById('heroPhaseGrid').innerHTML = heroes.map(c => `
    <div class="chart-card">
      <h3>${{c.title}}</h3>
      <p>${{c.desc}}</p>
      <img class="chart-img" src="${{c.src}}" onclick="zoomImg(this.src)" alt="${{c.title}}" />
    </div>
  `).join('');
}}

function renderInteractiveCharts() {{
  const sorted = [...DATA].filter(d => d.Rank1_Cost_SL != null).sort((a,b) => a.Total_BBTUD - b.Total_BBTUD);
  const W = 620, H = 325, padL = 56, padR = 24, padT = 34, padB = 54;
  const series = [
    {{ key: 'Cost_P2P_D', name: 'P2P-D', color: COLORS['P2P-D'] }},
    {{ key: 'Cost_MR_S', name: 'MR-S', color: COLORS['MR-S'] }},
    {{ key: 'Cost_MR_M', name: 'MR-M', color: COLORS['MR-M'] }},
    {{ key: 'Cost_HYB_P2P_MR', name: 'HYB_P2P_MR', color: COLORS['HYB_P2P_MR'] }},
    {{ key: 'Cost_HS', name: 'H&S', color: COLORS['H&S'] }},
  ];
  let allY = [];
  sorted.forEach(r => series.forEach(s => {{ if (r[s.key] != null) allY.push(Number(r[s.key])); }}));
  const minX = Math.min(...sorted.map(d => d.Total_BBTUD), 0);
  const maxX = Math.max(...sorted.map(d => d.Total_BBTUD), 10);
  const minY = Math.max(0, Math.min(...allY, 1) * 0.85);
  const maxY = Math.max(...allY, 3) * 1.1;
  const sx = x => padL + ((x - minX) / Math.max(1e-6, maxX - minX)) * (W - padL - padR);
  const sy = y => H - padB - ((y - minY) / Math.max(1e-6, maxY - minY)) * (H - padT - padB);

  let svg = `<svg viewBox="0 0 ${{W}} ${{H}}" style="width:100%;height:auto;background:#f8fafc;border-radius:8px;border:1px solid #e2e8f0;">`;
  // Top inline legend
  let lx = padL;
  series.forEach(s => {{
    svg += `<circle cx="${{lx+5}}" cy="14" r="4.5" fill="${{s.color}}"/>`;
    svg += `<text x="${{lx+14}}" y="18" font-size="10" font-weight="600" fill="#334155">${{s.name}}</text>`;
    lx += (s.name.length * 6.5) + 30;
  }});
  for (let i = 0; i <= 4; i++) {{
    const yv = minY + (i / 4) * (maxY - minY);
    const yp = sy(yv);
    svg += `<line x1="${{padL}}" y1="${{yp}}" x2="${{W-padR}}" y2="${{yp}}" stroke="#cbd5e1" stroke-dasharray="3,3"/>`;
    svg += `<text x="${{padL-6}}" y="${{yp+4}}" text-anchor="end" font-size="10" fill="#475569">$${{yv.toFixed(2)}}</text>`;
  }}
  for (let i = 0; i <= 4; i++) {{
    const xv = minX + (i / 4) * (maxX - minX);
    const xp = sx(xv);
    svg += `<line x1="${{xp}}" y1="${{padT}}" x2="${{xp}}" y2="${{H-padB}}" stroke="#e2e8f0" stroke-dasharray="2,3"/>`;
    svg += `<text x="${{xp}}" y="${{H-padB+15}}" text-anchor="middle" font-size="10" fill="#475569">${{xv.toFixed(0)}}</text>`;
  }}
  const isDenseSvg = sorted.length > 30;
  series.forEach(s => {{
    const pts = sorted.filter(r => r[s.key] != null);
    if (!isDenseSvg && pts.length >= 2) {{
      const d = pts.map((r,i) => `${{i===0?'M':'L'}}${{sx(r.Total_BBTUD).toFixed(1)}},${{sy(r[s.key]).toFixed(1)}}`).join(' ');
      svg += `<path d="${{d}}" fill="none" stroke="${{s.color}}" stroke-width="2.4"/>`;
    }}
    pts.forEach(r => {{
      const cx = sx(r.Total_BBTUD).toFixed(1), cy = sy(r[s.key]).toFixed(1);
      const info = `<b>${{r.Scenario_ID}} — ${{s.name}}</b><br/>Lokasi (${{r.Jml_Node}}): ${{r.Rincian_Lokasi_dan_Demand || '-'}}<br/>Total: ${{fmt(r.Total_BBTUD,2)}} BBTUD (${{fmt(r.Total_MMSCFD,2)}} MMSCFD)<br/>Cost SL: <b>$${{fmt(r[s.key],4)}}/MMBTU</b><br/>Pemenang #1: ${{r.Rank1_Class}} ($${{fmt(r.Rank1_Cost_SL,4)}})<br/>Kapal: ${{r.Rank1_Vessels || '-'}}`;
      svg += `<circle cx="${{cx}}" cy="${{cy}}" r="${{isDenseSvg ? 3.8 : 5.5}}" fill="${{s.color}}" stroke="#fff" stroke-width="${{isDenseSvg ? 0.8 : 1.5}}" opacity="${{isDenseSvg ? 0.85 : 1}}" style="cursor:pointer" data-tip="${{info.replace(/"/g, '&quot;')}}" onmousemove="showTip(event, this.getAttribute('data-tip'))" onmouseout="hideTip()"/>`;
    }});
  }});
  svg += `<text x="${{W/2}}" y="${{H-10}}" text-anchor="middle" font-size="11" font-weight="bold" fill="#0f172a">Total Demand Energi (BBTUD)</text>`;
  svg += `</svg>`;
  document.getElementById('svgCrossOver').innerHTML = svg;

  const rcCols = [
    {{ k: 'Cost_RC_S1_AllOnshore', lbl: 'RC-S1 Onshore', c: '#2563eb' }},
    {{ k: 'Cost_RC_S2_AllFSU', lbl: 'RC-S2 FSU', c: '#0d9488' }},
    {{ k: 'Cost_RC_S3_AllFSRU_Trestle', lbl: 'RC-S3 FSRU+Tr', c: '#ea580c' }},
    {{ k: 'Cost_RC_S4_AllFSRU_Pipeline', lbl: 'RC-S4 FSRU+Pipe', c: '#7c3aed' }},
    {{ k: 'Cost_RC_S0_EndogenousMixed', lbl: 'RC-S0 Endog.', c: '#059669' }},
  ];
  const rcVals = rcCols.map(c => {{
    const arr = RC_DATA.map(r => r[c.k]).filter(v => v != null);
    return {{ ...c, avg: arr.length ? arr.reduce((a,b)=>a+b,0)/arr.length : 0, n: arr.length }};
  }});
  const rcMax = Math.max(...rcVals.map(v => v.avg), 1) * 1.18;
  let rsvg = `<svg viewBox="0 0 ${{W}} ${{H}}" style="width:100%;height:auto;background:#f8fafc;border-radius:8px;border:1px solid #e2e8f0;">`;
  const bw = 72, gap = (W - padL - padR - bw * rcVals.length) / (rcVals.length + 1);
  rcVals.forEach((v, idx) => {{
    const bx = padL + gap + idx * (bw + gap);
    const bh = (v.avg / rcMax) * (H - padT - padB);
    const by = H - padB - bh;
    const info = `<b>${{v.lbl}}</b><br/>Rata-rata System Cost: <b>$${{v.avg.toFixed(4)}}/MMBTU</b><br/>Jumlah kondisi: ${{v.n}}`;
    rsvg += `<rect x="${{bx}}" y="${{by}}" width="${{bw}}" height="${{bh}}" rx="5" fill="${{v.c}}" opacity="0.9" style="cursor:pointer" data-tip="${{info.replace(/"/g, '&quot;')}}" onmousemove="showTip(event, this.getAttribute('data-tip'))" onmouseout="hideTip()"/>`;
    rsvg += `<text x="${{bx+bw/2}}" y="${{by-6}}" text-anchor="middle" font-size="11" font-weight="bold" fill="#0f172a">$${{v.avg.toFixed(3)}}</text>`;
    rsvg += `<text x="${{bx+bw/2}}" y="${{H-padB+16}}" text-anchor="middle" font-size="10" fill="#334155">${{v.lbl}}</text>`;
  }});
  rsvg += `<text x="${{W/2}}" y="${{H-6}}" text-anchor="middle" font-size="11" font-weight="bold" fill="#0f172a">Kebijakan Receiving Infrastructure (Audit Poin 5)</text>`;
  rsvg += `</svg>`;
  document.getElementById('svgRcBar').innerHTML = rsvg;
}}

function renderGallery() {{
  document.getElementById('galleryGrid').innerHTML = CHARTS.map(c => `
    <div class="chart-card">
      <h3>${{c.title}}</h3>
      <p>${{c.desc}} — <small>${{c.fname}}</small></p>
      <img class="chart-img" src="${{c.src}}" onclick="zoomImg(this.src)" alt="${{c.title}}" />
    </div>
  `).join('');
}}

function renderTables() {{
  const reg = fRegion.value, trm = fTerm.value, win = fWinner.value, rcp = fRc.value, q = fSearch.value.toLowerCase();
  const rows = DATA.filter(d =>
    (!reg || d.Region === reg) && (!trm || d.Terminal === trm) && (!win || d.Rank1_Class === win) && (!rcp || d.RC_Policy === rcp) &&
    (!q || String(d.Scenario_ID).toLowerCase().includes(q) || String(d.Sub_Eksperimen || '').toLowerCase().includes(q) ||
     String(d.Rincian_Lokasi_dan_Demand || '').toLowerCase().includes(q) || String(d.Rank1_Vessels || '').toLowerCase().includes(q))
  );
  const costs = rows.map(r => r.Rank1_Cost_SL).filter(v => v != null);
  const avgC = costs.length ? (costs.reduce((a,b)=>a+b,0)/costs.length).toFixed(4) : '-';
  const coexN = rows.filter(r => String(r.Zona_Coexistence||'').includes('COEXISTENCE')).length;
  const hybW = rows.filter(r => r.Hybrid_Pemenang === 'Ya').length;
  document.getElementById('kpis').innerHTML = `
    <div class="card"><div class="kpi-lbl">Kondisi Simulasi</div><div class="kpi-val">${{rows.length}}</div></div>
    <div class="card"><div class="kpi-lbl">Rata-Rata Biaya SL</div><div class="kpi-val">$${{avgC}}/MMBTU</div></div>
    <div class="card"><div class="kpi-lbl">Zona Coexistence (&le;5%)</div><div class="kpi-val">${{coexN}}</div></div>
    <div class="card"><div class="kpi-lbl">Hybrid Fisik Pemenang</div><div class="kpi-val">${{hybW}}</div></div>
    <div class="card"><div class="kpi-lbl">Grafik 300 DPI Tersedia</div><div class="kpi-val">${{CHARTS.length}}</div></div>
    <div class="card"><div class="kpi-lbl">Hemat Runtime RE</div><div class="kpi-val">~${{RE_SAVE_PCT}}%</div></div>
  `;
  document.getElementById('tbody').innerHTML = rows.map(r => `
    <tr>
      <td><b>${{r.Scenario_ID}}</b><br/><small style="color:#64748b">${{r.Region}}</small></td>
      <td>${{r.Terminal}}<br/><small style="color:#64748b">${{fmt(r.DemandWeighted_Dist_NM,0)}} NM</small></td>
      <td><div class="loc-detail"><b>${{r.Jml_Node}} Lokasi:</b> ${{r.Rincian_Lokasi_dan_Demand || r.Profil_Demand}}</div></td>
      <td><b>${{fmt(r.Total_BBTUD,2)}} BBTUD</b><br/><small style="color:#475569">${{fmt(r.Total_MMSCFD,2)}} MMSCFD</small></td>
      <td><b>${{fmt(r.RD_MST_Ratio,3)}}</b><br/><small style="color:#64748b">MST ${{fmt(r.MST_NM,0)}} NM</small></td>
      <td>${{badge(r.Rank1_Class)}} <small>${{r.Rank1_Method_Vessels || ''}}</small><br/><small style="color:#334155">${{r.Rank1_Vessels || '-'}}${{r.Rank1_Hub ? ' | Hub: ' + r.Rank1_Hub : ''}}</small><br/><small style="color:#64748b">RTD ${{fmt(r.Rank1_RTD_Hari,2)}} hari</small></td>
      <td><b>$${{fmt(r.Rank1_Cost_SL,4)}}</b><br/><small style="color:#475569">CRF $${{fmt(r.Rank1_Cost_CRF,4)}}</small></td>
      <td>CAPEX <b>$${{fmt(r.Rank1_CAPEX_MUSD,1)}}M</b><br/>OPEX $${{fmt(r.Rank1_OPEX_MUSD,1)}}M/thn</td>
      <td><b>${{r.RC_Selected || 'RC-1'}}</b><br/><small style="color:#64748b">${{r.RC_Policy || 'RC-S0'}}</small></td>
      <td><b>${{fmt(r.Rank1_Storage_M3,0)}} m&sup3;</b><br/><small style="color:#475569">${{fmt(r.Storage_Autonomy_Days,1)}} hari (${{fmt(r.Autonomy_To_RTD_Ratio,2)}}x RTD)</small></td>
      <td><b style="color:${{(r.Rank1_SL_Pct != null && r.Rank1_SL_Target_Pct != null && r.Rank1_SL_Pct + 0.05 < r.Rank1_SL_Target_Pct) ? '#b45309' : '#059669'}}">${{fmt(r.Rank1_SL_Pct,1)}}%</b> <small style="color:#64748b">energi</small><br/><small style="color:${{(r.Rank1_Availability_Pct != null && r.Rank1_Availability_Pct < 50) ? '#b91c1c' : '#475569'}}">avail ${{fmt(r.Rank1_Availability_Pct,0)}}%${{(r.Rank1_Availability_Pct != null && r.Rank1_Availability_Pct < 50) ? ' &#9888;' : ''}}</small></td>
      <td>${{badge(r.Rank2_Class)}}<br/><small>+$${{fmt(r.Delta_R2_vs_R1_USD,3)}} (${{r.Gap_R2_vs_R1_Pct != null ? fmt(r.Gap_R2_vs_R1_Pct,2)+'%' : '-'}})</small></td>
      <td><small>Hybrid Fisik: <b>${{r.Hybrid_Fisik}}</b> | Menang: <b>${{r.Hybrid_Pemenang}}</b><br/>${{r.Zona_Coexistence || ''}}</small></td>
    </tr>
  `).join('');

  document.getElementById('tbodyRc').innerHTML = RC_DATA.map(r => `
    <tr>
      <td><b>${{r.Scenario_ID}}</b></td><td>${{r.Blok}}</td><td>${{fmt(r.Total_BBTUD,2)}}</td><td>${{badge(r.Winner_Class)}}</td>
      <td>$${{fmt(r.Cost_RC_S1_AllOnshore,4)}}</td><td>$${{fmt(r.Cost_RC_S2_AllFSU,4)}}</td>
      <td>$${{fmt(r.Cost_RC_S3_AllFSRU_Trestle,4)}}</td><td>$${{fmt(r.Cost_RC_S4_AllFSRU_Pipeline,4)}}</td>
      <td><b>$${{fmt(r.Cost_RC_S0_EndogenousMixed,4)}}</b></td><td>${{r.RC_Optimal_S0}}</td>
      <td>$${{fmt(r.Saving_S0_vs_S1_USD_MMBTU,4)}}</td>
    </tr>
  `).join('');

  document.getElementById('tbodyQual').innerHTML = Q_DATA.map(r => `
    <tr>
      <td><b>${{r.No}}</b></td><td>${{r.Kondisi}}</td><td>${{r.Mekanisme}}</td><td><b>${{r.Kandidat_Pola_RC}}</b></td>
      <td>${{r.Batas_Kuantitatif || '-'}}</td><td>${{r.Tingkat_Keyakinan_Pct != null ? r.Tingkat_Keyakinan_Pct + '%' : '-'}}</td>
      <td>${{r.Jml_Skenario_Pendukung}}</td><td><small>${{r.Pengecualian || ''}}</small></td>
    </tr>
  `).join('');
}}

function linkify(txt) {{
  return String(txt || '').replace(new RegExp('(https?://[^ \\t\\r\\n|<]+)', 'g'), '<a href="$1" target="_blank" rel="noopener" style="color:#1d4ed8;text-decoration:underline;">$1</a>');
}}

function renderKamus() {{
  const kat = document.getElementById('fKamusKat').value;
  const q = document.getElementById('fKamusSearch').value.toLowerCase();
  const rows = KAMUS.filter(r =>
    (!kat || (r.Kategori || '') === kat) &&
    (!q || String(r['Istilah / Kolom'] || '').toLowerCase().includes(q) ||
     String(r['Arti Bahasa Indonesia'] || '').toLowerCase().includes(q) ||
     String(r['Contoh / Cara Baca'] || '').toLowerCase().includes(q) ||
     String(r['Kategori'] || '').toLowerCase().includes(q))
  );
  document.getElementById('kamusCount').textContent = `Menampilkan ${{rows.length}} dari ${{KAMUS.length}} istilah & referensi`;
  document.getElementById('tbodyKamus').innerHTML = rows.map(r => `
    <tr>
      <td><span class="badge" style="background:#334155">${{r['Kategori'] || 'Umum'}}</span></td>
      <td><b>${{r['Istilah / Kolom']}}</b></td>
      <td>${{r['Arti Bahasa Indonesia']}}</td>
      <td><small>${{linkify(r['Contoh / Cara Baca'])}}</small></td>
    </tr>
  `).join('');
}}

(function initKamusFilter() {{
  const sel = document.getElementById('fKamusKat');
  [...new Set(KAMUS.map(r => r.Kategori).filter(Boolean))].forEach(v => {{
    const o = document.createElement('option'); o.value = v; o.textContent = v; sel.appendChild(o);
  }});
  sel.addEventListener('change', renderKamus);
  document.getElementById('fKamusSearch').addEventListener('input', renderKamus);
}})();

function evalDecisionTree(modelObj, feats) {{
  if (!modelObj || !modelObj.root) return {{ prediction: '-', confidence: 0, probabilities: {{}} }};
  let node = modelObj.root;
  while (node && !node.leaf) {{
    const val = Number(feats[node.feature] ?? 0);
    node = (val <= Number(node.threshold)) ? node.left : node.right;
  }}
  return node || {{ prediction: '-', confidence: 0, probabilities: {{}} }};
}}

function runReSim() {{
  const bbtud = Number(document.getElementById('reBbtud').value || 0);
  document.getElementById('reMmscfd').value = (bbtud * 1000 / 1133.4189).toFixed(2) + ' MMSCFD';
  const feats = {{
    feat_demand_bbtud: bbtud,
    feat_num_nodes: Number(document.getElementById('reNodes').value || 2),
    feat_dist_nm: Number(document.getElementById('reDist').value || 550),
    feat_rd_mst_ratio: Number(document.getElementById('reRd').value || 0.3),
    feat_autonomy_rtd_ratio: Number(document.getElementById('reAut').value || 1.1),
    feat_is_gebco: Number(document.getElementById('reBathy').value || 0),
    feat_is_rock: Number(document.getElementById('reRock').value || 0),
    feat_is_site_off: Number(document.getElementById('reSiteOff').value || 0),
    feat_is_risk_on: Number(document.getElementById('reRiskOn').value || 0),
    feat_is_deficit: Number(document.getElementById('reDeficit').value || 0),
  }};
  const M = (RE_MODEL && RE_MODEL.models) ? RE_MODEL.models : {{}};
  const rScheme = evalDecisionTree(M.model_scheme, feats);
  const rFleet = evalDecisionTree(M.model_fleet_size, feats);
  const rBand = evalDecisionTree(M.model_vessel_band, feats);
  const rRc = evalDecisionTree(M.model_rc, feats);
  const probs = Object.entries(rScheme.probabilities || {{}}).sort((a,b) => b[1] - a[1]);
  const top2 = probs.length >= 2 && probs[1][1] > 0 ? `${{probs[1][0]}} (${{(probs[1][1]*100).toFixed(0)}}%)` : 'Dominan Tunggal';
  const isCoex = (rScheme.confidence || 0) < 0.75;
  const execStrategy = isCoex
    ? `<b>Zona Transisi / Coexistence:</b> Engine Layer 1 akan menjalankan <b>Top-2 kandidat</b> (${{rScheme.prediction}} &amp; runner-up) pada armada <b>${{rFleet.prediction}}</b> — memangkas waktu hitung ~60-70%.`
    : `<b>Zona Murni (Confidence ${{(Number(rScheme.confidence||0)*100).toFixed(0)}}%):</b> Engine Layer 1 langsung menjalankan <b>1 kandidat utama</b> (${{rScheme.prediction}}, armada <b>${{rFleet.prediction}}</b>) — estimasi hemat waktu <b>~${{RE_SAVE_PCT}}%</b>!`;
  const clr = COLORS[rScheme.prediction] || '#1d4ed8';
  document.getElementById('reOutput').innerHTML = `
    <div style="font-size:12px;color:#475569;text-transform:uppercase;font-weight:700;letter-spacing:.04em;">Hasil Rekomendasi Instan (&lt; 1 ms)</div>
    <div style="margin:10px 0 6px;display:flex;align-items:center;gap:10px;flex-wrap:wrap;">
      <span class="re-pill" style="background:${{clr}}">${{rScheme.prediction}}</span>
      <span style="font-size:13px;color:#0f294a;font-weight:600;">Confidence: ${{(Number(rScheme.confidence||0)*100).toFixed(1)}}% | Runner-Up: ${{top2}}</span>
    </div>
    <div class="re-meta-grid">
      <div class="re-mini"><div class="kpi-lbl">Jumlah Kapal Optimum</div><div style="font-size:18px;font-weight:700;color:#0f294a;margin-top:2px;">${{rFleet.prediction}}</div></div>
      <div class="re-mini"><div class="kpi-lbl">Band Kapasitas Kapal</div><div style="font-size:16px;font-weight:700;color:#0f294a;margin-top:2px;">${{rBand.prediction}}</div></div>
      <div class="re-mini"><div class="kpi-lbl">Receiving Terminal (RC)</div><div style="font-size:18px;font-weight:700;color:#0f294a;margin-top:2px;">${{rRc.prediction}}</div></div>
      <div class="re-mini"><div class="kpi-lbl">Estimasi Hemat Runtime</div><div style="font-size:18px;font-weight:700;color:#059669;margin-top:2px;">~${{RE_SAVE_PCT}}%</div></div>
    </div>
    <div style="margin-top:12px;padding:10px 12px;background:#fff;border-radius:8px;border:1px solid #cbd5e1;font-size:12.5px;line-height:1.45;">
      ${{execStrategy}}<br/>
      <small style="color:#64748b;">Catatan: Dilatih dari ${{RE_MODEL.trainSamplesNusra || 0}} kondisi Nusa Tenggara (otomatis makin tajam &amp; tervalidasi blind holdout Papua saat V1/V2 selesai di PC Atasan).</small>
    </div>
  `;
}}

function renderExecAnswers() {{
  document.getElementById('tbodyExec').innerHTML = EXEC_DATA.map(r => `
    <tr><td><b>${{r.No}}</b></td><td><b>${{r.Pertanyaan_Kunci_Manajemen}}</b></td><td>${{r.Jawaban_Empiris_Simulasi}}</td></tr>
  `).join('');
}}

function renderScopeBanner() {{
  const el = document.getElementById('scopeBanner');
  if (!el) return;
  const rows = DATA || [];
  const uniq = (arr) => Array.from(new Set(arr.filter(v => v != null && v !== '')));
  const terminals = uniq(rows.map(r => r.Terminal));
  const rcSel = uniq(rows.map(r => r.RC_Selected));
  const fleets = uniq(rows.map(r => r.Rank1_NumVessels));
  const nodeCounts = rows.map(r => Number(r.Jml_Node) || 0);
  const single = nodeCounts.filter(n => n <= 1).length;
  const multi = nodeCounts.filter(n => n >= 2).length;
  let slT = (FUNNEL && FUNNEL.slTargetPct != null) ? FUNNEL.slTargetPct : null;
  if (slT == null) {{ const r = rows.find(r => r.Rank1_SL_Target_Pct != null); slT = r ? r.Rank1_SL_Target_Pct : null; }}
  const warn = [];
  if (terminals.length < 2) warn.push(`hanya <b>1 sumber</b> (${{terminals[0] || '-'}}) &rarr; panel antar-terminal & klaim "P2P menang" tidak berlaku lintas sumber`);
  if (rcSel.length < 2) warn.push(`tipe receiving terminal <b>tidak divariasikan</b> (semua ${{rcSel[0] || 'RC-1'}}) &rarr; klaim "RC menang" trivial`);
  if (fleets.length < 2) warn.push(`armada <b>tidak divariasikan</b> (uji ${{fleets[0] != null ? fleets[0] : 1}} kapal) &rarr; "jumlah kapal optimum" trivial`);
  if (single > 0 && multi === 0) warn.push(`<b>SEMUA</b> skenario 1-lokasi &rarr; P2P satu-satunya pilihan (bukan "kemenangan")`);
  else if (single > 0 && multi > 0) warn.push(`${{single}} skenario 1-lokasi (P2P otomatis menang) + ${{multi}} multi-lokasi`);
  el.innerHTML =
    `<b>&#9888; Batasan batch ini (baca sebelum menyimpulkan di tingkat C-level):</b> ` +
    `Target Service Level run = <b>${{slT != null ? fmt(slT, 0) + '%' : 'lihat data'}}</b> (default aplikasi 92%). ` +
    `Yang divariasikan di batch ini: demand & tahun cuaca. ` +
    (warn.length ? `Catatan: ${{warn.join('; ')}}. ` : '') +
    `Kolom SL = <b>SL Energi</b> (dasar kelulusan LOLOS); "avail" = ketersediaan min-lokasi (bisa rendah bila satu lokasi kelaparan walau energi lolos). "Downtime cuaca" = jam KAPAL, <b>bukan</b> blackout pembangkit.`;
}}

function renderFunnel() {{
  const wrap = document.getElementById('funnelKpis');
  if (!FUNNEL || !FUNNEL.available) {{
    wrap.style.gridTemplateColumns = '1fr';
    wrap.innerHTML = `<div class="card" style="border-left:4px solid #d97706;"><div class="kpi-lbl">Ringkasan Funnel</div><div style="font-size:13px;color:#78350f;margin-top:6px;line-height:1.5;">Data funnel belum tersedia untuk paket ini.<br/><small style="color:#64748b;">${{(FUNNEL && FUNNEL.reason) || 'Jalankan sweep yang menulis funnel_&lt;ver&gt;.jsonl, lalu regenerasi dashboard.'}}</small></div></div>`;
    document.getElementById('funnelBar').innerHTML = '';
    document.getElementById('funnelReasonBody').innerHTML = '<tr><td colspan="5" style="text-align:center;color:#64748b;padding:16px;">Belum ada data funnel.</td></tr>';
    return;
  }}
  const f = FUNNEL;
  const vTxt = (f.distinctVesselsPass != null && f.distinctVessels != null)
    ? `${{f.distinctVesselsPass}} / ${{f.distinctVessels}}` : '&mdash;';
  wrap.innerHTML = `
    <div class="card"><div class="kpi-lbl">Total Simulasi (Kapal&times;Kondisi)</div><div class="kpi-val">${{f.totalSimulated.toLocaleString('id-ID')}}</div></div>
    <div class="card" style="border-left:4px solid #059669;"><div class="kpi-lbl">Lolos L2</div><div class="kpi-val" style="color:#059669;">${{f.pass.toLocaleString('id-ID')}} <span style="font-size:14px;color:#64748b;">(${{f.passPct}}%)</span></div></div>
    <div class="card" style="border-left:4px solid #d97706;"><div class="kpi-lbl">Gagal L2</div><div class="kpi-val" style="color:#b45309;">${{f.fail.toLocaleString('id-ID')}} <span style="font-size:14px;color:#64748b;">(${{f.failPct}}%)</span></div></div>
    <div class="card"><div class="kpi-lbl">Kapal Unik Lolos / Diuji</div><div class="kpi-val">${{vTxt}}</div></div>
  `;
  const segs = [{{ label: 'Lolos L2', n: f.pass, color: '#059669' }}].concat((f.reasons || []).map(r => ({{ label: r.label, n: r.n, color: r.color }})));
  const tot = f.totalSimulated || 1;
  const barInner = segs.filter(s => s.n > 0).map(s => {{
    const pct = (100 * s.n / tot);
    return `<div title="${{s.label}}: ${{s.n}} (${{pct.toFixed(1)}}%)" style="width:${{pct}}%;background:${{s.color}};color:#fff;font-size:11px;font-weight:700;display:flex;align-items:center;justify-content:center;white-space:nowrap;overflow:hidden;">${{pct >= 7 ? pct.toFixed(0) + '%' : ''}}</div>`;
  }}).join('');
  const legend = segs.filter(s => s.n > 0).map(s => `<span style="display:inline-flex;align-items:center;gap:6px;margin-right:16px;font-size:12px;"><span style="width:12px;height:12px;border-radius:3px;background:${{s.color}};display:inline-block;"></span>${{s.label}} (${{s.n.toLocaleString('id-ID')}})</span>`).join('');
  document.getElementById('funnelBar').innerHTML =
    `<div style="display:flex;height:34px;border-radius:7px;overflow:hidden;border:1px solid #cbd5e1;">${{barInner}}</div>` +
    `<div style="margin-top:10px;">${{legend}}</div>`;
  const w = f.weather || {{}};
  const ctxFor = (code) => {{
    if (code === 'L2_FAIL_SL') return `Rata-rata SL saat gagal: ${{f.meanSlPctFailSL != null ? f.meanSlPctFailSL + '%' : '&mdash;'}} (target ${{f.slTargetPct != null ? f.slTargetPct + '%' : '&mdash;'}})`;
    if (code === 'L2_FAIL_TOM') return `Reroute cuaca &asymp; ${{w.meanRerouteNm_failTom != null ? w.meanRerouteNm_failTom + ' NM' : '&mdash;'}}, shelter &asymp; ${{w.meanShelterH_failTom != null ? w.meanShelterH_failTom + ' jam' : '&mdash;'}}`;
    if (code === 'L2_FAIL_COMPAT') return 'Kapal tidak cocok dengan jetty/FSRU terpilih';
    if (code === 'L2_FAIL_TANK') return 'LNG di tangki kapal habis menguap sampai 0%';
    if (code === 'L2_ERROR') return 'Kegagalan teknis simulasi (bukan hasil bisnis)';
    return '';
  }};
  const body = (f.reasons || []);
  document.getElementById('funnelReasonBody').innerHTML = body.length ? body.map(r => `
    <tr>
      <td><span style="display:inline-block;width:10px;height:10px;border-radius:50%;background:${{r.color}};margin-right:7px;"></span><b>${{r.label}}</b></td>
      <td>${{r.n.toLocaleString('id-ID')}}</td>
      <td>${{r.pctOfTotal}}%</td>
      <td>${{r.pctOfFail}}%</td>
      <td style="color:#475569;font-size:12px;">${{ctxFor(r.code)}}</td>
    </tr>`).join('')
    : '<tr><td colspan="5" style="text-align:center;color:#059669;padding:16px;">Tidak ada kegagalan &mdash; semua kapal-kombinasi lolos L2.</td></tr>';
}}

['fRegion','fTerm','fWinner','fRc'].forEach(id => document.getElementById(id).addEventListener('change', renderTables));
document.getElementById('fSearch').addEventListener('input', renderTables);
renderHeroPhases();
renderInteractiveCharts();
renderGallery();
renderTables();
renderKamus();
renderExecAnswers();
renderScopeBanner();
renderFunnel();
runReSim();
</script>
</body>
</html>"""
    with open(out_html, "w", encoding="utf-8") as f:
        f.write(html)


def main():
    ap = argparse.ArgumentParser()
    ap.add_argument("--version", default="smoke", help="smoke | v1 | v2")
    args = ap.parse_args()

    charts_dir = os.path.join(OUT_DIR, f"charts_png_{args.version}")
    os.makedirs(charts_dir, exist_ok=True)

    all_df = pd.read_csv(os.path.join(OUT_DIR, f"Master_All_Runs_{args.version}.csv"))
    win_path = os.path.join(OUT_DIR, f"Winner_Matrix_dan_Zona_Combine_{args.version}.xlsx")
    win_df = pd.read_excel(win_path, sheet_name="Winner_Matrix")
    try:
        rc_df = pd.read_excel(win_path, sheet_name="Evaluasi_RC1_RC4")
    except Exception:
        rc_df = pd.DataFrame()
    try:
        kamus_df = pd.read_excel(win_path, sheet_name="Kamus_Variabel")
    except Exception:
        kamus_df = pd.DataFrame()
    torn_path = os.path.join(OUT_DIR, f"Sensitivitas_Tornado_dan_BoundaryShift_{args.version}.xlsx")
    tdf = pd.read_excel(torn_path, sheet_name="Tornado_Sensitivitas")
    try:
        cp_df = pd.read_excel(torn_path, sheet_name="Tornado_Efek_Murni_Per_Faktor")
    except Exception:
        cp_df = pd.DataFrame()
    try:
        bdf = pd.read_excel(torn_path, sheet_name="Pergeseran_Pemenang_Boundary")
    except Exception:
        bdf = pd.DataFrame()
    try:
        qdf = pd.read_excel(torn_path, sheet_name="Qualitative_Matrix_Map")
    except Exception:
        qdf = pd.DataFrame()
    re_xlsx_path = os.path.join(OUT_DIR, f"Validasi_Papua_dan_Model_RE_{args.version}.xlsx")
    try:
        exec_df = pd.read_excel(re_xlsx_path, sheet_name="Ringkasan_Jawaban_Eksekutif")
    except Exception:
        exec_df = pd.DataFrame()
    a06_path = os.path.join(DATA_DIR, "a06_exact_benchmark.json")
    re_json_path = os.path.join(OUT_DIR, f"recommendation_model_{args.version}.json")
    re_meta = {}
    if os.path.exists(re_json_path):
        try:
            with open(re_json_path, "r", encoding="utf-8") as f:
                re_meta = json.load(f)
        except Exception:
            re_meta = {}

    funnel_summary_path = os.path.join(OUT_DIR, f"funnel_summary_{args.version}.json")
    funnel_summary = {"available": False}
    if os.path.exists(funnel_summary_path):
        try:
            with open(funnel_summary_path, "r", encoding="utf-8") as f:
                funnel_summary = json.load(f)
        except Exception:
            funnel_summary = {"available": False}

    p01a = os.path.join(charts_dir, "01A_Diagram_Fase_Termodinamika_Demand_vs_RD.png")
    p01b = os.path.join(charts_dir, "01B_Diagram_Fase_Termodinamika_Demand_vs_Jarak.png")
    p01c = os.path.join(charts_dir, "01C_Diagram_Fase_Multidim_4Panel_SL.png")
    p01d = os.path.join(charts_dir, "01D_Diagram_Fase_Multidim_4Panel_CRF.png")
    p02a = os.path.join(charts_dir, "02A_Diagram_Fase_Termodinamika_Demand_vs_Node.png")
    p02b = os.path.join(charts_dir, "02B_Diagram_Fase_Termodinamika_Demand_vs_Autonomy.png")
    p03 = os.path.join(charts_dir, "03_Kurva_CrossOver_6Kelas.png")
    p04 = os.path.join(charts_dir, "04_Kurva_Transisi_Armada.png")
    p04b = os.path.join(charts_dir, "04B_Diagram_Fase_Jumlah_Kapal_Optimum.png")
    p05 = os.path.join(charts_dir, "05_Breakdown_CAPEX_OPEX.png")
    p06 = os.path.join(charts_dir, "06_Pergeseran_Batas_Fase.png")
    p07 = os.path.join(charts_dir, "07_Tornado_Sensitivitas_USD_MMBTU.png")
    p07b = os.path.join(charts_dir, "07B_Tornado_Efek_Murni_Per_Faktor.png")
    p08 = os.path.join(charts_dir, "08_Sensitivitas_32_Risiko.png")
    p09 = os.path.join(charts_dir, "09_Pareto_Keandalan_M11W2.png")
    p10 = os.path.join(charts_dir, "10_Validasi_Papua_dan_Gap_A06.png")
    p11a = os.path.join(charts_dir, "11A_Evaluasi_RC1_RC4_dan_Autonomy.png")
    p11b = os.path.join(charts_dir, "11B_Diagram_Fase_Termodinamika_RC1_RC4.png")

    # Prepare fleet phase dataframe (1V / 2V / 3V / 4+V)
    fleet_df = win_df.copy()
    if "Rank1_NumVessels" in fleet_df.columns:
        fleet_df["Fleet_Win_Tag"] = fleet_df["Rank1_NumVessels"].apply(fleet_bucket)
    else:
        fleet_df["Fleet_Win_Tag"] = "1V"
    for fc in FLEET_COST_COL.values():
        if fc not in fleet_df.columns:
            fleet_df[fc] = np.nan

    rc_merged = pd.DataFrame()
    if len(rc_df):
        rc_merged = rc_df.merge(
            win_df[["Scenario_ID", "RD_MST_Ratio", "DemandWeighted_Dist_NM", "Terminal", "Zona_Coexistence"]],
            on="Scenario_ID", how="left", suffixes=("", "_w")
        )
        rc_merged["RC_Win_Single"] = rc_merged["RC_Optimal_S0"].apply(lambda x: x if x in RC_ORDER else "RC-1")

    t_start_all = time.time()
    print("=" * 78, flush=True)
    print(f"VISUALISASI & DASHBOARD INTERAKTIF LAYER 1 ({args.version.upper()}) — 19 LANGKAH", flush=True)
    print("=" * 78, flush=True)

    tasks = [
        ("01A Peta Fase: Demand vs R_D", lambda: plot_thermodynamic_phase_diagram(
            win_df, p01a, "RD_MST_Ratio",
            "Rasio Sebaran Jaringan R_D = MST / Jarak Sumber",
            "Peta Fase 1 (Termodinamika): Demand vs Rasio Sebaran R_D"
        )),
        ("01B Peta Fase: Demand vs Jarak (NM)", lambda: plot_thermodynamic_phase_diagram(
            win_df, p01b, "Dist_NM",
            "Jarak Laut Rata-Rata dari Terminal Sumber (NM)",
            "Peta Fase 2 (Termodinamika): Demand vs Jarak Sumber (NM)"
        )),
        ("02A Peta Fase: Demand vs Jml Node", lambda: plot_thermodynamic_phase_diagram(
            win_df, p02a, "Jml_Node",
            "Jumlah Lokasi Tujuan / Pembangkit (N Node)",
            "Peta Fase 3 (Termodinamika): Demand vs Jumlah Lokasi Tujuan (N)"
        )),
        ("02B Peta Fase: Demand vs Autonomy", lambda: plot_thermodynamic_phase_diagram(
            win_df, p02b, "Storage_Autonomy_Days",
            "Ketahanan Tangki Darat / Working Storage Autonomy A_i (hari)",
            "Peta Fase 4 (Termodinamika): Demand vs Ketahanan Tangki (Autonomy A_i)"
        )),
        ("04B Peta Fase: Jumlah Kapal Optimum (1V..4+V)", lambda: plot_thermodynamic_phase_diagram(
            fleet_df, p04b, "RD_MST_Ratio",
            "Rasio Sebaran Jaringan R_D = MST / Jarak Sumber",
            "Peta Fase 5 (Termodinamika — Rekomendasi Engine): Jumlah Kapal Optimum (1V / 2V / 3V / 4+V)",
            class_order=FLEET_ORDER, class_labels=FLEET_LABELS, class_colors=FLEET_COLORS, class_cost_col=FLEET_COST_COL,
            winner_col="Fleet_Win_Tag", cost_ref_col="Rank1_Cost_SL", class_legend=FLEET_LEGEND, prefer_kasta1=True,
        )),
        ("11B Peta Fase: Receiving RC-1..RC-4", lambda: (
            plot_thermodynamic_phase_diagram(
                rc_merged, p11b, "RD_MST_Ratio",
                "Rasio Sebaran Jaringan R_D = MST / Jarak Sumber",
                "Peta Fase 6 (Termodinamika — Poin 5): Receiving Infrastructure RC-1 vs RC-2 vs RC-3 vs RC-4",
                class_order=RC_ORDER, class_labels=RC_LABELS, class_colors=RC_COLORS, class_cost_col=RC_COST_COL,
                winner_col="RC_Win_Single", cost_ref_col="Cost_RC_S0_EndogenousMixed", class_legend=RC_LEGEND, prefer_kasta1=False,
            ) if len(rc_merged) else None
        )),
        ("01C Matrix Map 4-Panel (SL)", lambda: plot_phase_diagram_multidim(win_df, p01c, "Rank1_Cost_SL", "Garis Lurus")),
        ("01D Matrix Map 4-Panel (CRF 10%)", lambda: plot_phase_diagram_multidim(win_df, p01d, "Rank1_Cost_CRF", "Memo CRF 10%")),
        ("03 Kurva Cross-Over 6 Kelas", lambda: plot_crossover(win_df, p03)),
        ("04 Kurva Transisi Armada", lambda: plot_fleet_curve(all_df, p04)),
        ("05 Breakdown CAPEX vs OPEX", lambda: plot_capex_opex_breakdown(win_df, p05)),
        ("06 Pergeseran Batas Fase", lambda: plot_boundary_shift(win_df, bdf, p06)),
        ("07 Tornado Sensitivitas Skenario", lambda: plot_tornado(tdf, p07)),
        ("07B Tornado Efek Murni Per-Faktor (Ceteris-Paribus)", lambda: plot_tornado_ceteris_paribus(cp_df, p07b)),
        ("08 Sensitivitas 32 Risiko", lambda: plot_risk_32(win_df, p08)),
        ("09 Pareto Keandalan M11W2", lambda: plot_pareto_m11w2(win_df, p09)),
        ("10 Validasi Papua & Gap A06", lambda: plot_papua_and_a06(win_df, a06_path, p10)),
        ("11A Evaluasi RC1-RC4 & Autonomy", lambda: plot_rc1_rc4_and_autonomy(win_df, rc_df, p11a)),
    ]

    total_steps = len(tasks) + 1
    for idx, (label, fn) in enumerate(tasks, start=1):
        t0 = time.time()
        fn()
        print_chart_bar(idx, total_steps, f"Render {label}", time.time() - t0)

    charts_catalog = [
        ("01A", "Peta Fase 1 (Termodinamika): Demand vs Rasio Sebaran R_D", "Wilayah warna bergradasi, batas fase Delta C = 0, pita Coexistence & Triple Point (BBTUD & MMSCFD)", p01a),
        ("01B", "Peta Fase 2 (Termodinamika): Demand vs Jarak Sumber (NM)", "Wilayah fase lintas jarak terminal sumber + kontur USD/MMBTU (BBTUD & MMSCFD)", p01b),
        ("02A", "Peta Fase 3 (Termodinamika): Demand vs Jumlah Lokasi (N)", "Transisi pola distribusi terhadap pertambahan jumlah lokasi pembangkit tujuan", p02a),
        ("02B", "Peta Fase 4 (Termodinamika): Demand vs Ketahanan Tangki (Autonomy)", "Pengaruh ketahanan tangki darat (hari) terhadap skema distribusi optimum", p02b),
        ("04B", "Peta Fase 5 (Termodinamika — RE): Jumlah Kapal Optimum (1V..4+V)", "Zona berapa kapal paling ekonomis (1, 2, 3, atau 4+ kapal) untuk memangkas ruang pencarian Rekomendasi Engine", p04b),
        ("11B", "Peta Fase 6 (Termodinamika): Receiving Terminal RC-1..RC-4", "Peta wilayah kapan Onshore (RC-1) vs FSU (RC-2) vs FSRU (RC-3/RC-4) paling ekonomis", p11b),
        ("01C", "01C. Quantitative Matrix Map Multidimensi 4-Panel (SL)", "Panel terkondisi Compact / Intermediate / Dispersed / Anchor (Garis Lurus)", p01c),
        ("01D", "01D. Quantitative Matrix Map Multidimensi 4-Panel (CRF 10%)", "Panel terkondisi 4-panel berbasis Memo CRF 10%", p01d),
        ("03", "03. Kurva Cross-Over 6 Kelas Resmi & Annualized Cost", "Titik persilangan biaya langsung P2P-D / MR-S / MR-M / HYB / H&S (BBTUD & MMSCFD)", p03),
        ("04", "04. Kurva Transisi Armada (1..5 Kapal / Feeder)", "Non-linearitas biaya terhadap jumlah kapal MR & feeder H&S (sumbu X integer)", p04),
        ("05", "05. Breakdown Annualized CAPEX vs OPEX", "Komposisi biaya tahunan pemenang per skenario", p05),
        ("06", "06. Pergeseran Batas Fase per Blok", "Distribusi & pergeseran pemenang antar blok eksperimen", p06),
        ("07", "07. Tornado Sensitivity Chart per Skenario (-> USD/MMBTU)", "Ranking perubahan Logistics Cost tiap skenario terhadap Baseline", p07),
        ("07B", "07B. Tornado Efek Murni Per-Faktor (Ceteris-Paribus)", "Isolasi dampak murni tiap parameter input (pasangan skenario identik)", p07b),
        ("08", "08. Sensitivitas 32 Risiko Layer 1 (Holtrop OFF)", "Premi biaya USD/MMBTU dari Risk OFF, R22, Kelompok & All 32 Risks", p08),
        ("09", "09. Pareto Keandalan M11W2 (Cost vs Service Level)", "Trade-off biaya terhadap Service Level & blackout dry-dock", p09),
        ("10", "10. Validasi Blind Holdout Papua & Audit Gap A06", "Out-of-sample Papua Utara + gap Beam Search vs Exact Solver", p10),
        ("11A", "11A. Evaluasi RC-S1..S4 vs RC-S0 & Ketahanan Tangki", "Perbandingan biaya receiving infrastructure & batas aman 1,2x RTD", p11a),
    ]

    out_html = os.path.join(OUT_DIR, f"Dashboard_Sensitivitas_Interaktif_{args.version}.html")
    t_html = time.time()
    build_html_dashboard(win_df, rc_df, qdf, kamus_df, charts_catalog, args.version, out_html, re_meta=re_meta, exec_df=exec_df, funnel_summary=funnel_summary)
    print_chart_bar(total_steps, total_steps, "Kompilasi HTML Dashboard All-in-One (6 Tab + Live RE Tester + Funnel L1-L2)", time.time() - t_html)

    pngs = sorted(os.listdir(charts_dir))
    html_mb = os.path.getsize(out_html) / (1024 * 1024)
    print("-" * 78, flush=True)
    print(f"✅ Generated {len(pngs)} PNG charts (300 DPI) in {charts_dir}", flush=True)
    print(f"✅ Generated All-in-One Executive HTML Dashboard ({html_mb:.2f} MB): {out_html} (total {time.time()-t_start_all:.1f}s)", flush=True)


if __name__ == "__main__":
    main()
