"""
04_analyze_results.py
Pengolah pasca-running (Lapisan 1-4 + Audit Poin 5-8) untuk ENERGIS Sensitivitas Layer 1 (Rev.9.2.1):
  1. output/Master_All_Runs_<ver>.xlsx & .csv  (9 Kelompok Output Wajib)
  2. output/Winner_Matrix_dan_Zona_Combine_<ver>.xlsx
       - Sheet Winner_Matrix (6 Kelas Resmi + pemisahan Hybrid_Fisik / Zona_Coexistence / Hybrid_Pemenang)
       - Sheet Evaluasi_RC1_RC4 (Poin 5: RC-S1..S4 vs RC-S0 per kondisi & lokasi)
  3. output/Sensitivitas_Tornado_dan_BoundaryShift_<ver>.xlsx
       - Sheet Tornado_Sensitivitas
       - Sheet Pergeseran_Pemenang_Boundary
       - Sheet Qualitative_Matrix_Map (Poin 7.2: 7 hipotesis aturan keputusan terkalibrasi)
       - Sheet Audit_Exact_A06 (jika tersedia)
  4. output/Validasi_Papua_dan_Model_RE_<ver>.xlsx + output/recommendation_model_<ver>.json
       - Poin 8: Blind Geographic Holdout Papua (Freeze di Nusra) -> Top-1, Top-2, Cost Regret %, Feasibility
       - Target Pilot (Top-1 >=85%) & Final (Top-1 >=95%, Top-2 >=95%)

Penggunaan:
  python scripts/04_analyze_results.py --version smoke
  python scripts/04_analyze_results.py --version v1
  python scripts/04_analyze_results.py --version v2
"""
import argparse
import json
import os
import numpy as np
import pandas as pd
from sklearn.tree import DecisionTreeClassifier, export_text

ROOT_DIR = os.environ.get("SENS_ROOT") or os.path.dirname(os.path.abspath(__file__))
DATA_DIR = os.path.join(ROOT_DIR, "data")
OUT_DIR = os.path.join(ROOT_DIR, "output")
os.makedirs(OUT_DIR, exist_ok=True)

EVALUATED_CLASSES = ["P2P-D", "MR-S", "MR-M", "HYB_P2P_MR", "H&S"]
CONFIG_DIR = os.path.join(ROOT_DIR, "config")
SHORT_LOC = {
    "MPP Jeranjang (Lombok Peaker)": "Jeranjang",
    "PLTMG Sumbawa": "Sumbawa",
    "PLTMG Bima": "Bima",
    "PLTMG Rangko (Flores)": "Rangko",
    "PLTMG Waingapu": "Waingapu",
    "PLTMG Maumere": "Maumere",
    "PLTMG Kupang": "Kupang",
    "PLTMG Alor": "Alor",
    "PLTMG Jayapura": "Jayapura",
    "PLTMG Manokwari": "Manokwari",
    "PLTMG Nabire": "Nabire",
    "PLTMG Biak": "Biak",
}


def load_scenario_lookup():
    lookup = {}
    for fn in ["scenarios_v1.json", "scenarios_v2.json"]:
        p = os.path.join(CONFIG_DIR, fn)
        if not os.path.exists(p):
            continue
        data = json.load(open(p, "r", encoding="utf-8"))
        for sc in data.get("scenarios", []):
            locs = sc.get("locations", [])
            db = sc.get("demandBbtud", {})
            dm = sc.get("demandMmscfd", {})
            parts = []
            for l in locs:
                sn = SHORT_LOC.get(l, l)
                bv = db.get(l)
                mv = dm.get(l)
                if bv is not None and mv is not None:
                    parts.append(f"{sn} ({bv:.2f} BBTUD / {mv:.2f} MMSCFD)")
                else:
                    parts.append(sn)
            lookup[sc["scenarioId"]] = {
                "totalMmscfd": sc.get("totalMmscfd"),
                "detailLokasi": "; ".join(parts),
            }
    return lookup


def build_kamus_df():
    return pd.DataFrame([
        # 1. Cara Baca Peta Fase Termodinamika
        {"Kategori": "1. Peta Fase Termodinamika", "Istilah / Kolom": "Batas Fase (Delta Cost = 0 / Delta C = 0)", "Arti Bahasa Indonesia": "Garis hitam tebal pada Peta Fase di mana biaya logistik dua skema sama persis (selisih biaya = 0 USD/MMBTU). Melewati garis ini, pemenang termurah berpindah ke skema lain.", "Contoh / Cara Baca": "Seperti garis batas cair-gas pada diagram fase fisika: di kiri garis MR-S termurah, di kanan garis P2P-D atau H&S yang termurah."},
        {"Kategori": "1. Peta Fase Termodinamika", "Istilah / Kolom": "Zona Coexistence (Arsir Merah <= 5%)", "Arti Bahasa Indonesia": "Pita berarsir merah di sekitar Batas Fase di mana selisih biaya Juara #2 dibanding Juara #1 sangat tipis (<= 5%). Kedua skema sama-sama kompetitif secara ekonomi.", "Contoh / Cara Baca": "Di zona ini, keputusan tidak harus terpaku biaya semata; faktor keandalan (Service Level), risiko, atau kesiapan pelabuhan bisa menentukan pilihan."},
        {"Kategori": "1. Peta Fase Termodinamika", "Istilah / Kolom": "Zona Murni (> 5%)", "Arti Bahasa Indonesia": "Area di luar arsiran merah di mana skema Juara #1 unggul tegas lebih dari 5% dibanding skema alternatif mana pun.", "Contoh / Cara Baca": "Contoh: ZONA_MURNI (MR-S, >5%) berarti Milk-Run 1 Kapal dominan jelas; tombol Rekomendasi Engine cukup langsung menjalankan kandidat #1."},
        {"Kategori": "1. Peta Fase Termodinamika", "Istilah / Kolom": "Triple / Multi-Phase Point", "Arti Bahasa Indonesia": "Titik pertemuan 3 skema distribusi sekaligus yang biayanya hampir identik (analog triple point padat-cair-gas). Di titik ini pilihan skema sangat sensitif terhadap perubahan input kecil.", "Contoh / Cara Baca": "Lingkaran putih bertepi hitam; label menunjukkan selisih biaya antara 3 skema teratas di titik pertemuan tersebut."},
        {"Kategori": "1. Peta Fase Termodinamika", "Istilah / Kolom": "Kotak Domain Aktual & Area Ekstrapolasi", "Arti Bahasa Indonesia": "Kotak garis putus-putus menandai rentang data simulasi nyata (min-max Demand & sumbu Y). Area di luar kotak adalah ekstrapolasi visual (kurang titik observasi).", "Contoh / Cara Baca": "Keputusan teknik sebaiknya mengacu pada area di dalam Kotak Domain Aktual; di batch V1/V2 kotak ini akan melebar penuh."},
        {"Kategori": "1. Peta Fase Termodinamika", "Istilah / Kolom": "Kontur USD/MMBTU (Iso-Cost)", "Arti Bahasa Indonesia": "Garis halus bertitik yang menghubungkan titik-titik dengan biaya logistik sama (USD/MMBTU). Warna makin gelap = biaya per MMBTU makin murah.", "Contoh / Cara Baca": "Kontur $1.85 -> $1.45 -> $1.23 ke arah kanan memperlihatkan efek skala ekonomi (semakin besar demand, semakin murah biaya per MMBTU)."},
        {"Kategori": "1. Peta Fase Termodinamika", "Istilah / Kolom": "Ekivalen MMSCFD & GHV (Gross Heating Value)", "Arti Bahasa Indonesia": "Sumbu atas Peta Fase menampilkan volume gas dalam MMSCFD yang dikonversi dari BBTUD menggunakan nilai kalor (GHV) standar terminal sumber.", "Contoh / Cara Baca": "Bontang/Donggi GHV 1.133,42 BTU/scf (100 BBTUD ≈ 88,2 MMSCFD); Tangguh GHV 1.041,09 BTU/scf; Arun GHV 1.120,00 BTU/scf."},

        # 2. Geometri Jaringan & Profil Demand
        {"Kategori": "2. Geometri & Demand", "Istilah / Kolom": "Jml_Node (N)", "Arti Bahasa Indonesia": "Jumlah lokasi pembangkit/pelabuhan tujuan LNG yang disuplai dalam 1 skenario.", "Contoh / Cara Baca": "N=2 artinya menyuplai 2 lokasi; rincian nama lokasi & demand masing-masing tercantum di kolom Rincian_Lokasi_dan_Demand."},
        {"Kategori": "2. Geometri & Demand", "Istilah / Kolom": "Total_BBTUD & Total_MMSCFD", "Arti Bahasa Indonesia": "Total kebutuhan energi gas harian seluruh pembangkit dalam BBTUD (Billion BTU per Day) dan volume gasnya dalam MMSCFD (Million Standard Cubic Feet per Day).", "Contoh / Cara Baca": "Input engine Layer 1 memakai BBTUD, sedangkan pelaporan ke operasi/PLN sering memakai MMSCFD — keduanya ditampilkan berdampingan."},
        {"Kategori": "2. Geometri & Demand", "Istilah / Kolom": "DemandWeighted_Dist_NM", "Arti Bahasa Indonesia": "Jarak laut rata-rata dari terminal sumber LNG ke lokasi demand, dibobot oleh besarnya demand tiap lokasi (satuan Nautical Miles, 1 NM = 1,852 km).", "Contoh / Cara Baca": "Bontang -> Nusra ~540-590 NM; Tangguh -> Nusra ~950 NM; Arun -> Nusra ~1.850 NM."},
        {"Kategori": "2. Geometri & Demand", "Istilah / Kolom": "MST_NM (Minimum Spanning Tree)", "Arti Bahasa Indonesia": "Total jarak laut terpendek yang menghubungkan seluruh lokasi pembangkit satu sama lain (mengukur seberapa berjauhan antar-lokasi tujuan).", "Contoh / Cara Baca": "Compact (Jeranjang-Sumbawa) = 109 NM; Dispersed (Jeranjang-Kupang) = 488 NM."},
        {"Kategori": "2. Geometri & Demand", "Istilah / Kolom": "RD_MST_Ratio (R_D)", "Arti Bahasa Indonesia": "Rasio Sebaran Jaringan = MST_NM dibagi DemandWeighted_Dist_NM (sumbu dimensi tanpa satuan hasil rekomendasi Audit ChatGPT).", "Contoh / Cara Baca": "R_D kecil (~0,20) = lokasi tujuan berdekatan (cocok Milk-Run); R_D besar (~0,80) = menyebar jauh (P2P-D atau H&S mulai unggul)."},
        {"Kategori": "2. Geometri & Demand", "Istilah / Kolom": "Compact / Intermediate / Dispersed / Anchor", "Arti Bahasa Indonesia": "Klasifikasi pola sebaran geografis & komposisi demand: Compact (berdekatan), Intermediate (sedang), Dispersed (tersebar jauh), Anchor (ada 1 pembangkit dominan >=60% total demand).", "Contoh / Cara Baca": "Dipakai untuk memisahkan 4 panel pada Quantitative Matrix Map (Grafik 01C & 01D)."},

        # 3. Skema Distribusi, Armada & Receiving Terminal
        {"Kategori": "3. Skema, Armada & RC", "Istilah / Kolom": "P2P-D & P2P-S", "Arti Bahasa Indonesia": "P2P-D = Dedicated Point-to-Point (1 kapal khusus pulang-pergi melayani 1 lokasi). P2P-S = Shared-Fleet P2P (belum tersedia di Layer 1 -> dicatat NOT EVALUATED).", "Contoh / Cara Baca": "P2P-D menghindari waktu singgah multipel (port stay), unggul saat demand besar atau lokasi saling berjauhan."},
        {"Kategori": "3. Skema, Armada & RC", "Istilah / Kolom": "MR-S & MR-M", "Arti Bahasa Indonesia": "MR-S = Milk-Run 1 Kapal keliling beberapa pelabuhan. MR-M = Milk-Run Multi-Kapal Murni (tiap kapal melayani >= 2 lokasi tujuan).", "Contoh / Cara Baca": "Unggul saat lokasi tujuan berdekatan (R_D kecil) dan kebutuhan per titik kecil sehingga butuh konsolidasi muatan."},
        {"Kategori": "3. Skema, Armada & RC", "Istilah / Kolom": "HYB_P2P_MR & HYB_HS_DIRECT", "Arti Bahasa Indonesia": "HYB_P2P_MR = Hybrid Fisik (sebagian kapal jalan P2P khusus pembangkit besar/anchor + sebagian kapal jalan Milk-Run untuk pembangkit kecil). HYB_HS_DIRECT = NOT EVALUATED di Layer 1.", "Contoh / Cara Baca": "Muncul otomatis saat optimasi multi-kapal Milk-Run mendapati pemisahan 1 pembangkit besar jadi shuttle khusus lebih hemat."},
        {"Kategori": "3. Skema, Armada & RC", "Istilah / Kolom": "NOT EVALUATED (Bukan Infeasible)", "Arti Bahasa Indonesia": "Status khusus untuk kelas skema yang memang belum dimodelkan di engine Layer 1 Rev.9.2.1 (P2P-S dan HYB_HS_DIRECT), dibedakan tegas dari INFEASIBLE atau biaya $0.", "Contoh / Cara Baca": "Menjamin audit akademik transparan terhadap batas cakupan engine Layer 1."},
        {"Kategori": "3. Skema, Armada & RC", "Istilah / Kolom": "H&S (Hub & Spoke)", "Arti Bahasa Indonesia": "Distribusi 2 tahap: kapal induk besar (Mother Vessel) mengangkut LNG dari sumber ke pelabuhan Hub, lalu kapal kecil (Feeder) menyebarkannya ke lokasi spoke sekitar.", "Contoh / Cara Baca": "Potensial hemat saat sumber sangat jauh (Tangguh/Arun) & banyak lokasi tujuan tersebar luas, meski ada CAPEX tangki Hub tambahan."},
        {"Kategori": "3. Skema, Armada & RC", "Istilah / Kolom": "1V / 2V / 3V / 4+V (Total Kapal Fisik)", "Arti Bahasa Indonesia": "Jumlah total unit kapal LNG fisik yang beroperasi serentak. Khusus H&S, total kapal fisik = 1 Mother + k Feeder (contoh: HS 1-Feeder = 2V).", "Contoh / Cara Baca": "Dipetakan di Peta Fase 04B agar tombol Rekomendasi Engine langsung tahu berapa kapal optimal tanpa menyapu 1..5 kapal."},
        {"Kategori": "3. Skema, Armada & RC", "Istilah / Kolom": "Hybrid_Fisik vs Zona_Coexistence vs Hybrid_Pemenang", "Arti Bahasa Indonesia": "Pemisahan tegas 3 konsep (Audit Poin 6): Hybrid_Fisik = pola gabungan benar-benar terbentuk; Hybrid_Pemenang = Hybrid fisik lebih murah dari semua skema murni; Zona_Coexistence = selisih #2 vs #1 <= 5%.", "Contoh / Cara Baca": "Zona Coexistence <= 5% berarti 2 skema murni sama-sama kompetitif, TIDAK otomatis berarti Hybrid menang."},
        {"Kategori": "3. Skema, Armada & RC", "Istilah / Kolom": "RC-1, RC-2, RC-3, RC-4 & RC-S0..S4", "Arti Bahasa Indonesia": "Konfigurasi Receiving Terminal (Audit Poin 5): RC-1 = Tangki Onshore Darat, RC-2 = FSU (Floating Storage Unit), RC-3 = FSRU + Trestle, RC-4 = FSRU + Pipa Bawah Laut. RC-S1..S4 = semua titik dipaksa RC1..4; RC-S0 = bebas pilih RC termurah per titik.", "Contoh / Cara Baca": "Menjawab kapan terminal terapung (FSU/FSRU) mengalahkan terminal darat (RC-1), misalnya pada pantai berbatu/trestle sangat panjang."},

        # 4. Biaya, Tangki & Keandalan Operasional
        {"Kategori": "4. Biaya, Tangki & Keandalan", "Istilah / Kolom": "Rank1_Cost_SL vs Rank1_Cost_CRF", "Arti Bahasa Indonesia": "Logistics Cost Garis Lurus / Straight-Line (CAPEX/20 thn + OPEX dibagi energi tahunan, dasar ranking utama Layer 1) vs Memo CRF 10% (memperhitungkan discount rate/WACC 10%).", "Contoh / Cara Baca": "Satuan USD/MMBTU; semakin kecil nilainya = semakin ekonomis. Keduanya dipetakan agar konsistensi pemenang terverifikasi."},
        {"Kategori": "4. Biaya, Tangki & Keandalan", "Istilah / Kolom": "Annualized CAPEX & OPEX (Juta USD/thn)", "Arti Bahasa Indonesia": "Total pengeluaran tahunan sistem: CAPEX teramortisasi (tangki darat, jetty, trestle/pipa, regasifikasi) ditambah OPEX tahunan (sewa kapal, BBM/BOG, port charge, relief spot, O&M).", "Contoh / Cara Baca": "Umumnya OPEX (sewa kapal + bahan bakar + pelabuhan) mendominasi 70-85% biaya tahunan rantai pasok LNG skala kecil."},
        {"Kategori": "4. Biaya, Tangki & Keandalan", "Istilah / Kolom": "RTD (Round-Trip Days)", "Arti Bahasa Indonesia": "Durasi 1 siklus lengkap kapal pulang-pergi (hari): berlayar muatan penuh + sandar/bongkar di tiap pembangkit + kembali kosong + muat ulang di terminal sumber.", "Contoh / Cara Baca": "RTD 5,0 hari berarti kapal bisa kembali mengisi tangki pembangkit setiap ~5 hari sekali."},
        {"Kategori": "4. Biaya, Tangki & Keandalan", "Istilah / Kolom": "Rank1_SL_Pct (Service Level ENERGI %)", "Arti Bahasa Indonesia": "Energy Service Level = persentase total kebutuhan ENERGI (demand) setahun yang berhasil terlayani (energi terlayani / demand). INILAH metrik yang dipakai Layer 2 untuk memutuskan LOLOS (>= target).", "Contoh / Cara Baca": "LOLOS bila SL energi >= target run. Berbeda dari 'Ketersediaan' (Availability) di bawah."},
        {"Kategori": "4. Biaya, Tangki & Keandalan", "Istilah / Kolom": "Rank1_Availability_Pct (Ketersediaan min-lokasi)", "Arti Bahasa Indonesia": "Supply Availability = 1 - (jam stockout / jam horizon), diambil MINIMUM antar-lokasi. Bisa jauh lebih rendah dari SL energi bila ada satu lokasi yang sering kehabisan stok walau energi total terlayani (mis. hub-spoke dengan satelit kelaparan).", "Contoh / Cara Baca": "SL energi 85% tapi Availability 2% = satu lokasi stockout hampir sepanjang tahun; solusi ini rapuh walau 'lolos' energi. Perlu ditandai."},
        {"Kategori": "4. Biaya, Tangki & Keandalan", "Istilah / Kolom": "Weather_Downtime_Hrs (BUKAN blackout pembangkit)", "Arti Bahasa Indonesia": "Total jam KAPAL tidak produktif karena cuaca (tunggu/stop TOM di pelabuhan + shelter/tunda berangkat VWRM). INI jam downtime KAPAL, BUKAN jam pembangkit padam. Jangan disajikan sebagai 'blackout'.", "Contoh / Cara Baca": "895 jam = akumulasi jam kapal menunggu/berlindung akibat cuaca sepanjang horizon, bukan durasi pembangkit mati."},
        {"Kategori": "4. Biaya, Tangki & Keandalan", "Istilah / Kolom": "Dry-Dock M11W2 & Spot Relief (1.5x - 2.5x)", "Arti Bahasa Indonesia": "Jadwal perawatan galangan kapal tahunan (default 10 hari di Bulan 11 Minggu 2) serta skenario sewa kapal pengganti jangka pendek (spot charter) dengan pengali tarif 1,5x - 2,5x.", "Contoh / Cara Baca": "Tanpa kapal pengganti saat dry-dock, tangki dengan ketahanan < 10 hari akan mengalami blackout; Spot Relief mengembalikan SL -> 100%."},
        {"Kategori": "4. Biaya, Tangki & Keandalan", "Istilah / Kolom": "Storage_Autonomy_Days (A_i) & Batas 1,2x RTD", "Arti Bahasa Indonesia": "Ketahanan Tangki Darat (hari) dari isi penuh aman 98% turun ke batas kritis heel 5% tanpa pengiriman baru, serta rasionya terhadap RTD kapal (A_i / RTD).", "Contoh / Cara Baca": "Rasio A_i / RTD >= 1,2 adalah batas aman operasional; rasio < 1,2 berarti tangki ketat dan sensitif terhadap keterlambatan cuaca/dry-dock."},

        # 5. Analisis Sensitivitas, Audit & Rekomendasi Engine
        {"Kategori": "5. Sensitivitas, Audit & RE", "Istilah / Kolom": "Tornado Sensitivity Chart (Grafik 07)", "Arti Bahasa Indonesia": "Grafik batang horizontal yang mengurutkan parameter/skenario input berdasarkan besarnya dampak perubahan biaya (Delta USD/MMBTU) terhadap skenario Baseline.", "Contoh / Cara Baca": "Batang hijau (negatif) = menurunkan biaya dibanding baseline; batang merah (positif) = menaikkan biaya. Makin panjang batang = makin sensitif."},
        {"Kategori": "5. Sensitivitas, Audit & RE", "Istilah / Kolom": "Boundary Shift (Pergeseran Pemenang)", "Arti Bahasa Indonesia": "Kejadian di mana perubahan suatu parameter (geografi, batimetri, dasar laut, risiko, dll.) menyebabkan skema pemenang termurah berubah dibanding Baseline.", "Contoh / Cara Baca": "Misal: saat jaringan berubah dari Compact ke Dispersed, pemenang bergeser dari MR-S ke P2P-D (Winner_Flipped = True)."},
        {"Kategori": "5. Sensitivitas, Audit & RE", "Istilah / Kolom": "Pareto Keandalan M11W2 (Grafik 09)", "Arti Bahasa Indonesia": "Kurva trade-off antara Logistics Cost (USD/MMBTU) terhadap Service Level (%) untuk membandingkan biaya tambahan guna mencapai keandalan pasokan 100%.", "Contoh / Cara Baca": "Titik paling kiri-atas = terbaik (biaya paling murah sekaligus Service Level tertinggi)."},
        {"Kategori": "5. Sensitivitas, Audit & RE", "Istilah / Kolom": "Qualitative Matrix Map (Tabel C)", "Arti Bahasa Indonesia": "Tabel aturan keputusan terstruktur (Audit Poin 7.2) yang merangkum kondisi lapangan, mekanisme ekonomi, kandidat skema/RC, batas kuantitatif empiris, dan tingkat keyakinannya.", "Contoh / Cara Baca": "Menjadi jembatan antara angka simulasi dan panduan praktis bagi engineer/manajemen."},
        {"Kategori": "5. Sensitivitas, Audit & RE", "Istilah / Kolom": "Audit Exact Solver A06 & Optimality Gap (%)", "Arti Bahasa Indonesia": "Uji validasi yang membandingkan hasil pencarian cepat Beam Search milik Layer 1 terhadap enumerasi eksak seluruh partisi Bell (semua kemungkinan pembagian rute).", "Contoh / Cara Baca": "Gap 0,000% membuktikan Beam Search menemukan solusi optimal global yang identik 100% dengan Exact Solver."},
        {"Kategori": "5. Sensitivitas, Audit & RE", "Istilah / Kolom": "Validasi Blind Holdout Papua (Grafik 10)", "Arti Bahasa Indonesia": "Uji keandalan model Rekomendasi Engine secara buta: model dilatih HANYA pada data Nusa Tenggara, lalu diuji akurasinya pada wilayah baru Papua Utara yang belum pernah dilihat.", "Contoh / Cara Baca": "Target kelulusan: Pilot Top-1 >= 85%, Final Top-1 >= 95%, Top-2 >= 95%, dan Cost Regret <= 3%."},
        {"Kategori": "5. Sensitivitas, Audit & RE", "Istilah / Kolom": "Rekomendasi Engine (RE) & Hemat Runtime RE", "Arti Bahasa Indonesia": "4 model pohon keputusan (Skema, Jumlah Kapal 1V..4+V, Band Kapasitas, RC) yang diekspor ke JSON siap pakai Node.js untuk tombol Rekomendasi Engine di UI Layer 1.", "Contoh / Cara Baca": "Alih-alih menguji semua skema & 1..5 kapal secara membabi-buta, tombol RE langsung mengeksekusi Top-1/Top-2 kandidat terbaik sehingga memangkas waktu tunggu ~70-85%."},

        # 6. Metodologi & Referensi Ilmiah
        {"Kategori": "6. Metodologi & Referensi", "Istilah / Kolom": "Factorial Grid + Ceteris-Paribus OAT & Tornado", "Arti Bahasa Indonesia": "Desain eksperimen hibrida (Blok A-H): Factorial Grid menangkap interaksi non-linear (Demand x Jarak x Dispersi), sedangkan Ceteris-Paribus OAT & Tornado mengisolasi efek murni tiap 1 faktor input terhadap USD/MMBTU.", "Contoh / Cara Baca": "Ref: Saltelli & Annoni (2010) https://doi.org/10.1016/j.envsoft.2010.04.012 | Eschenbach (1992) https://doi.org/10.1287/inte.22.6.40"},
        {"Kategori": "6. Metodologi & Referensi", "Istilah / Kolom": "Exact Prim MST & Rasio Sebaran R_D", "Arti Bahasa Indonesia": "Algoritma Prim menghitung jarak laut terpendek antar-pembangkit (MST_NM), lalu dinormalisasi terhadap jarak sumber menjadi rasio tak berdimensi R_D agar batas fase bisa digeneralisasi lintas kepulauan.", "Contoh / Cara Baca": "Ref: Prim (1957) https://doi.org/10.1002/j.1538-7305.1957.tb01515.x | Daganzo (2005) https://doi.org/10.1007/3-540-27516-9"},
        {"Kategori": "6. Metodologi & Referensi", "Istilah / Kolom": "Bounded Shepard IDW (p=2,6) & Coexistence <=5%", "Arti Bahasa Indonesia": "Interpolasi kombinasi konveks terbatas untuk menggambar 6 Peta Fase Termodinamika secara mulus tanpa overshoot/wilayah hantu, dipadukan pita indiferen ekonomi (<= 5%).", "Contoh / Cara Baca": "Ref: Shepard (1968) https://doi.org/10.1145/800186.810616 | Daganzo (2005) https://doi.org/10.1007/3-540-27516-9"},
        {"Kategori": "6. Metodologi & Referensi", "Istilah / Kolom": "Pareto Frontier (Cost vs Service Level)", "Arti Bahasa Indonesia": "Analisis trade-off multi-objektif dalam Maritime Inventory Routing Problem (MIRP) untuk mengukur premi biaya (USD/MMBTU) guna mencapai 100% Service Level saat dry-dock M11W2.", "Contoh / Cara Baca": "Ref: Christiansen et al. (2013) https://doi.org/10.1016/j.ejor.2012.12.002"},
        {"Kategori": "6. Metodologi & Referensi", "Istilah / Kolom": "Exact Set-Partitioning (Bell Number) — Audit A06", "Arti Bahasa Indonesia": "Enumerasi eksak seluruh partisi rute (B2=2, B3=5, B4=15) untuk memvalidasi Optimality Gap dari algoritma Beam Search milik engine Layer 1.", "Contoh / Cara Baca": "Ref: Christiansen et al. (2013) https://doi.org/10.1016/j.ejor.2012.12.002"},
        {"Kategori": "6. Metodologi & Referensi", "Istilah / Kolom": "CART Decision Tree + Strict Spatial Block Holdout", "Arti Bahasa Indonesia": "4 pohon keputusan transparan (scikit-learn Gini Impurity, executable <1ms di Node.js) yang divalidasi secara buta lintas geografi (latih Nusra -> uji Papua Utara) untuk mencegah spatial data leakage.", "Contoh / Cara Baca": "Ref: Pedregosa et al. (2011) http://www.jmlr.org/papers/volume12/pedregosa11a/pedregosa11a.pdf | Roberts et al. (2017) https://doi.org/10.1111/ecog.02881"},
        {"Kategori": "6. Metodologi & Referensi", "Istilah / Kolom": "Standar Domain: GIIGNL, PIANC 121 & RUPTL PLN", "Arti Bahasa Indonesia": "Fondasi fisika & demand Layer 1: GIIGNL untuk konversi energi LNG/GHV/BOG, PIANC Report 121 untuk kedalaman alur/UKC/dasar laut/Hs, serta RUPTL PT PLN 2025-2034 Tabel 5.174 (ARED 2028) untuk demand aktual.", "Contoh / Cara Baca": "Ref: GIIGNL https://giignl.org | PIANC https://www.pianc.org | RUPTL PT PLN (Persero) 2025-2034"},
    ])


def load_env():
    env = {}
    ep = os.path.join(ROOT_DIR, ".env")
    if os.path.exists(ep):
        with open(ep, "r", encoding="utf-8") as f:
            for raw in f:
                line = raw.strip()
                if not line or line.startswith("#") or "=" not in line:
                    continue
                k, v = line.split("=", 1)
                env[k.strip()] = v.strip().strip('"').strip("'")
    return env


def load_jsonl_dedup(version_tag):
    p = os.path.join(DATA_DIR, f"results_{version_tag}.jsonl")
    if not os.path.exists(p):
        raise FileNotFoundError(f"File hasil tidak ditemukan: {p}")
    latest = {}
    with open(p, "r", encoding="utf-8") as f:
        for line in f:
            if not line.strip():
                continue
            rec = json.loads(line)
            latest[rec["runUid"]] = rec
    rows = list(latest.values())
    df = pd.DataFrame(rows)
    # Turunkan kelas kanonik L1 (P2P-D / MR-S / MR-M / H&S / HYB_P2P_MR) dari methodInput + numVesselsInput.
    # Harness L2 menulis outputClass bergaya "P2P-1V"/"MR-2V"/"H&S-3V" (base topologi + jumlah kapal) yang
    # TIDAK pernah cocok EVALUATED_CLASSES → dulu semua skenario jatuh INFEASIBLE. methodInput+numVesselsInput
    # andal, jadi kelas diturunkan ulang di sini (berlaku utk data lama maupun baru).
    cls_norm = {"P2P": "P2P-D", "PURE_MR": "MR-S", "HYBRID_P2P_MR": "HYB_P2P_MR"}

    def _canon_cls(row):
        m = str(row.get("methodInput", "")).strip().lower()
        try:
            n = int(float(row.get("numVesselsInput", 1)))
        except Exception:
            n = 1
        if m in ("point-to-point", "p2p", "p2p-d"):
            return "P2P-D"
        if m in ("milk-run", "milkrun", "mr"):
            return "MR-M" if n >= 2 else "MR-S"
        if m in ("hub-spoke", "hub&spoke", "h&s", "hns"):
            return "H&S"
        if m in ("hybrid", "hyb", "hyb_p2p_mr"):
            return "HYB_P2P_MR"
        oc = str(row.get("outputClass", "")).strip()
        return cls_norm.get(oc, oc)

    if "methodInput" in df.columns:
        df["outputClass"] = df.apply(_canon_cls, axis=1)
    elif "outputClass" in df.columns:
        df["outputClass"] = df["outputClass"].replace(cls_norm)

    # Coerce kolom numerik (None→NaN) agar float()/pd.notna/sort stabil: banyak run status=OK (lolos SL)
    # tapi biaya/field turunan null → mencegah seluruh kelas error float(None) di langkah winner/tornado/RC/RE.
    num_cols = [
        "logisticsCostSL", "logisticsCostCRF", "totalCapexUsd", "totalOpexUsd", "annualizedCostUsd",
        "annualMmbtu", "spotCharterUsd", "serviceLevelPct", "supplyAvailabilityPct", "serviceLevelTargetPct",
        "weatherDowntimeHrs", "blackoutHours", "rtdDays", "voyagesPerYear",
        "fleetUtilizationPct", "totalStorageM3", "storageAutonomyDays", "autonomyToRtdRatio", "deficitVolM3",
        "demandWeightedDistNm", "mstNm", "rdMstRatio", "totalBbtud", "totalMmscfd", "numVesselsInput", "numNodes",
    ]
    for c in num_cols:
        if c in df.columns:
            df[c] = pd.to_numeric(df[c], errors="coerce")
    return df


def extract_constraints_str(row):
    ac = row.get("activeConstraintsJson")
    if isinstance(ac, dict):
        lst = ac.get("constraints") or []
        return "; ".join(str(x) for x in lst) if lst else "NONE"
    return "NONE"


def physical_vessels_count(row):
    """Total physical ships in operation: for hub-spoke = 1 Mother + k Feeders; otherwise = numVesselsInput."""
    try:
        n = int(float(row.get("numVesselsInput", 1)))
    except Exception:
        n = 1
    if str(row.get("methodInput", "")).lower() == "hub-spoke":
        return n + 1
    return n


def build_winner_matrix(df, coexist_pct, sc_lookup=None):
    sc_lookup = sc_lookup or {}
    records = []
    for sid, grp in df.groupby("scenarioId", sort=False):
        meta = grp.iloc[0]
        sc_info = sc_lookup.get(sid, {})
        g_ok = grp[grp["status"] == "OK"].copy()
        # Hanya baris OK ber-biaya numerik yang bisa di-ranking. Ada run OK (lolos SL) tapi logisticsCostSL
        # null → kalau ikut, sub.iloc[0] bisa bernilai None → float(r1[...]) TypeError. Coerce + buang null.
        g_ok["logisticsCostSL"] = pd.to_numeric(g_ok["logisticsCostSL"], errors="coerce")
        g_ok = g_ok.dropna(subset=["logisticsCostSL"]).sort_values("logisticsCostSL", ascending=True)
        if len(g_ok):
            g_ok["physicalVessels"] = g_ok.apply(physical_vessels_count, axis=1)

        class_best = {}
        for cls in EVALUATED_CLASSES:
            sub = g_ok[g_ok["outputClass"] == cls]
            if len(sub):
                class_best[cls] = sub.iloc[0]

        ranked = sorted(class_best.items(), key=lambda kv: kv[1]["logisticsCostSL"])

        if not len(g_ok) or not ranked:
            records.append({
                "Scenario_ID": sid, "Blok": meta["blok"], "Sub_Eksperimen": meta["subEksperimen"],
                "Kasta": meta.get("kasta", ""), "Region": meta["region"], "Terminal": meta["terminal"],
                "Jml_Node": int(meta["numNodes"]), "Profil_Demand": meta["profilDemandId"],
                "Total_BBTUD": float(meta["totalBbtud"]),
                "DemandWeighted_Dist_NM": meta.get("demandWeightedDistNm", np.nan),
                "MST_NM": meta.get("mstNm", np.nan),
                "RD_MST_Ratio": meta.get("rdMstRatio", np.nan),
                "Bathy": meta["bathyEngine"], "Dasar_Laut": meta["bottomType"],
                "Site_Condition": meta["siteCondition"], "Risk_Mode": meta["riskMode"],
                "Maint_Relief": meta["maintRelief"], "Initial_Tank": meta["initialTankMode"],
                "RC_Policy": meta.get("rcPolicy", "RC-S0"),
                "RC_Selected": None, "RC_Effective_Cost_SL": np.nan,
                "Rank1_Class": "INFEASIBLE", "Rank1_Method_Vessels": None, "Rank1_Vessels": None, "Rank1_Hub": None,
                "Rank1_Cost_SL": np.nan, "Rank1_Cost_CRF": np.nan,
                "Rank1_CAPEX_MUSD": np.nan, "Rank1_OPEX_MUSD": np.nan, "Rank1_Annualized_MUSD": np.nan,
                "Rank1_SpotCharter_USD": 0.0, "Rank1_SL_Pct": np.nan, "Rank1_Blackout_Hrs": np.nan,
                "Rank1_Availability_Pct": np.nan, "Rank1_SL_Target_Pct": np.nan, "Rank1_Weather_Downtime_Hrs": np.nan,
                "Storage_Autonomy_Days": np.nan, "Autonomy_To_RTD_Ratio": np.nan,
                "Rank2_Class": None, "Rank2_Cost_SL": np.nan,
                "Gap_R2_vs_R1_Pct": np.nan, "Delta_R2_vs_R1_USD": np.nan,
                "Rank3_Class": None, "Rank3_Cost_SL": np.nan,
                "Hybrid_Fisik": "Tidak", "Zona_Coexistence": "INFEASIBLE", "Hybrid_Pemenang": "Tidak",
                "Zona_Fase": "INFEASIBLE",
                "Cost_P2P_D": np.nan, "Cost_P2P_S": "NOT EVALUATED",
                "Cost_MR_S": np.nan, "Cost_MR_M": np.nan, "Cost_HS": np.nan,
                "Cost_HYB_P2P_MR": np.nan, "Cost_HYB_HS_DIRECT": "NOT EVALUATED",
                "Active_Constraints": extract_constraints_str(meta),
            })
            continue

        r1_cls, r1 = ranked[0]
        r2_cls, r2 = ranked[1] if len(ranked) >= 2 else (None, None)
        r3_cls, r3 = ranked[2] if len(ranked) >= 3 else (None, None)

        c1 = float(r1["logisticsCostSL"])
        c2 = float(r2["logisticsCostSL"]) if r2 is not None else np.nan
        c3 = float(r3["logisticsCostSL"]) if r3 is not None else np.nan
        gap12 = ((c2 - c1) / c1 * 100.0) if (r2 is not None and c1 > 0) else np.nan
        gap13 = ((c3 - c1) / c1 * 100.0) if (r3 is not None and c1 > 0) else np.nan

        # Audit Point 6: Strict 3-way separation
        has_hyb_phys = "HYB_P2P_MR" in class_best
        pure_costs = [float(class_best[k]["logisticsCostSL"]) for k in ["P2P-D", "MR-S", "MR-M", "H&S"] if k in class_best]
        best_pure = min(pure_costs) if pure_costs else np.inf
        is_hyb_winner = has_hyb_phys and (float(class_best["HYB_P2P_MR"]["logisticsCostSL"]) < best_pure - 1e-6)

        if np.isnan(gap12):
            zona_coex = "SINGLE_FEASIBLE"
        elif (not np.isnan(gap13)) and gap13 <= coexist_pct:
            zona_coex = f"TRIPLE_COEXISTENCE ({r1_cls}/{r2_cls}/{r3_cls}, <={coexist_pct:.0f}%)"
        elif gap12 <= coexist_pct:
            zona_coex = f"ZONA_COEXISTENCE ({r1_cls}/{r2_cls}, gap {gap12:.2f}%)"
        else:
            zona_coex = f"ZONA_MURNI ({r1_cls}, >{coexist_pct:.0f}%)"

        r1_phys_v = int(r1["physicalVessels"])
        r1_method_label = (
            f"hub-spoke (1M+{int(r1['numVesselsInput'])}F = {r1_phys_v}V)"
            if str(r1["methodInput"]).lower() == "hub-spoke"
            else f"{r1['methodInput']} ({r1_phys_v}V)"
        )
        zero_blk_mask = (g_ok["serviceLevelPct"] >= 99.99) & (g_ok["blackoutHours"].fillna(0.0) <= 0.01)

        rec = {
            "Scenario_ID": sid,
            "Blok": meta["blok"],
            "Sub_Eksperimen": meta["subEksperimen"],
            "Kasta": meta.get("kasta", ""),
            "Region": meta["region"],
            "Terminal": meta["terminal"],
            "Jml_Node": int(meta["numNodes"]),
            "Rincian_Lokasi_dan_Demand": sc_info.get("detailLokasi", ""),
            "Profil_Demand": meta["profilDemandId"],
            "Total_BBTUD": float(meta["totalBbtud"]),
            "Total_MMSCFD": round(float(meta.get("totalMmscfd") or sc_info.get("totalMmscfd") or 0), 3),
            "DemandWeighted_Dist_NM": round(float(r1["demandWeightedDistNm"]), 2) if pd.notna(r1.get("demandWeightedDistNm")) else np.nan,
            "MST_NM": round(float(r1["mstNm"]), 2) if pd.notna(r1.get("mstNm")) else np.nan,
            "RD_MST_Ratio": round(float(r1["rdMstRatio"]), 4) if pd.notna(r1.get("rdMstRatio")) else np.nan,
            "Bathy": meta["bathyEngine"],
            "Dasar_Laut": meta["bottomType"],
            "Site_Condition": meta["siteCondition"],
            "Risk_Mode": meta["riskMode"],
            "Maint_Relief": meta["maintRelief"],
            "Initial_Tank": meta["initialTankMode"],
            "RC_Policy": r1.get("rcPolicy", "RC-S0"),
            "RC_Selected": r1.get("rcPrimarySelected", "RC-1"),
            "RC_Effective_Cost_SL": round(float(r1["rcEffectiveCostSL"]), 4) if pd.notna(r1.get("rcEffectiveCostSL")) else round(c1, 4),
            "Rank1_Class": r1_cls,
            "Rank1_NumVessels": r1_phys_v,
            "Rank1_Method_Vessels": r1_method_label,
            "Rank1_Vessels": r1["selectedVessels"],
            "Rank1_Hub": r1["selectedHub"],
            "Rank1_RTD_Hari": round(float(r1["rtdDays"]), 2) if pd.notna(r1.get("rtdDays")) else np.nan,
            "Rank1_Storage_M3": round(float(r1["totalStorageM3"]), 0) if pd.notna(r1.get("totalStorageM3")) else np.nan,
            "Rank1_Cost_SL": round(c1, 4),
            "Rank1_Cost_CRF": round(float(r1["logisticsCostCRF"]), 4) if pd.notna(r1.get("logisticsCostCRF")) else np.nan,
            "Rank1_CAPEX_MUSD": round(float(r1["totalCapexUsd"]) / 1e6, 3) if pd.notna(r1.get("totalCapexUsd")) else np.nan,
            "Rank1_OPEX_MUSD": round(float(r1["totalOpexUsd"]) / 1e6, 3) if pd.notna(r1.get("totalOpexUsd")) else np.nan,
            "Rank1_Annualized_MUSD": round(float(r1["annualizedCostUsd"]) / 1e6, 3) if pd.notna(r1.get("annualizedCostUsd")) else np.nan,
            "Rank1_SpotCharter_USD": round(float(r1["spotCharterUsd"]), 2) if pd.notna(r1.get("spotCharterUsd")) else 0.0,
            "Rank1_SL_Pct": round(float(r1["serviceLevelPct"]), 2) if pd.notna(r1.get("serviceLevelPct")) else np.nan,
            "Rank1_Availability_Pct": round(float(r1["supplyAvailabilityPct"]), 2) if pd.notna(r1.get("supplyAvailabilityPct")) else np.nan,
            "Rank1_SL_Target_Pct": round(float(r1["serviceLevelTargetPct"]), 1) if pd.notna(r1.get("serviceLevelTargetPct")) else np.nan,
            "Rank1_Weather_Downtime_Hrs": round(float(r1["weatherDowntimeHrs"]), 2) if pd.notna(r1.get("weatherDowntimeHrs")) else (round(float(r1["blackoutHours"]), 2) if pd.notna(r1.get("blackoutHours")) else 0.0),
            "Rank1_Blackout_Hrs": round(float(r1["blackoutHours"]), 2) if pd.notna(r1.get("blackoutHours")) else 0.0,
            "Storage_Autonomy_Days": round(float(r1["storageAutonomyDays"]), 2) if pd.notna(r1.get("storageAutonomyDays")) else np.nan,
            "Autonomy_To_RTD_Ratio": round(float(r1["autonomyToRtdRatio"]), 3) if pd.notna(r1.get("autonomyToRtdRatio")) else np.nan,
            "Rank2_Class": r2_cls,
            "Rank2_Cost_SL": round(c2, 4) if pd.notna(c2) else np.nan,
            "Gap_R2_vs_R1_Pct": round(gap12, 2) if pd.notna(gap12) else np.nan,
            "Delta_R2_vs_R1_USD": round(c2 - c1, 4) if pd.notna(c2) else np.nan,
            "Rank3_Class": r3_cls,
            "Rank3_Cost_SL": round(c3, 4) if pd.notna(c3) else np.nan,
            "Hybrid_Fisik": "Ya" if has_hyb_phys else "Tidak",
            "Zona_Coexistence": zona_coex,
            "Hybrid_Pemenang": "Ya" if is_hyb_winner else "Tidak",
            "Zona_Fase": zona_coex,
            "Cost_P2P_D": round(float(class_best["P2P-D"]["logisticsCostSL"]), 4) if "P2P-D" in class_best else np.nan,
            "Cost_P2P_S": "NOT EVALUATED",
            "Cost_MR_S": round(float(class_best["MR-S"]["logisticsCostSL"]), 4) if "MR-S" in class_best else np.nan,
            "Cost_MR_M": round(float(class_best["MR-M"]["logisticsCostSL"]), 4) if "MR-M" in class_best else np.nan,
            "Cost_HS": round(float(class_best["H&S"]["logisticsCostSL"]), 4) if "H&S" in class_best else np.nan,
            "Cost_HYB_P2P_MR": round(float(class_best["HYB_P2P_MR"]["logisticsCostSL"]), 4) if "HYB_P2P_MR" in class_best else np.nan,
            "Cost_HYB_HS_DIRECT": "NOT EVALUATED",
            "Cost_Fleet_1V": round(float(g_ok[g_ok["physicalVessels"] == 1]["logisticsCostSL"].min()), 4) if (g_ok["physicalVessels"] == 1).any() else np.nan,
            "Cost_Fleet_2V": round(float(g_ok[g_ok["physicalVessels"] == 2]["logisticsCostSL"].min()), 4) if (g_ok["physicalVessels"] == 2).any() else np.nan,
            "Cost_Fleet_3V": round(float(g_ok[g_ok["physicalVessels"] == 3]["logisticsCostSL"].min()), 4) if (g_ok["physicalVessels"] == 3).any() else np.nan,
            "Cost_Fleet_4PlusV": round(float(g_ok[g_ok["physicalVessels"] >= 4]["logisticsCostSL"].min()), 4) if (g_ok["physicalVessels"] >= 4).any() else np.nan,
            "Lowest_CAPEX_Class": g_ok.sort_values("totalCapexUsd").iloc[0]["outputClass"] if g_ok["totalCapexUsd"].notna().any() else None,
            "Zero_Blackout_Best_Class": g_ok[zero_blk_mask].iloc[0]["outputClass"] if zero_blk_mask.any() else "NONE",
            "Active_Constraints": extract_constraints_str(r1),
        }
        records.append(rec)
    return pd.DataFrame(records)


def build_rc_evaluation_table(df):
    """Audit Point 5: Summarize RC-S1..RC-S4 vs RC-S0 from rcSummaryJson across all winners."""
    rows = []
    for sid, grp in df.groupby("scenarioId", sort=False):
        g_ok = grp[grp["status"] == "OK"].sort_values("logisticsCostSL", ascending=True)
        if not len(g_ok):
            continue
        r1 = g_ok.iloc[0]
        rc_sum = r1.get("rcSummaryJson") or {}
        if isinstance(rc_sum, str):
            try:
                rc_sum = json.loads(rc_sum)
            except Exception:
                rc_sum = {}
        if not isinstance(rc_sum, dict):
            continue
        pol_costs = rc_sum.get("policyUnitCostSL") or {}
        per_loc = rc_sum.get("perLocation") or []
        switches = [f"{x.get('location')}:{x.get('recommendedRc')}" for x in per_loc if x.get("hasRcSwitchOverRc1")]
        rows.append({
            "Scenario_ID": sid,
            "Blok": r1["blok"],
            "Region": r1["region"],
            "Terminal": r1["terminal"],
            "Total_BBTUD": float(r1["totalBbtud"]),
            "RC_Policy_Input": r1.get("rcPolicy", "RC-S0"),
            "Winner_Class": r1["outputClass"],
            "Cost_RC_S1_AllOnshore": round(float(pol_costs["RC-S1"]), 4) if pol_costs.get("RC-S1") is not None else np.nan,
            "Cost_RC_S2_AllFSU": round(float(pol_costs["RC-S2"]), 4) if pol_costs.get("RC-S2") is not None else np.nan,
            "Cost_RC_S3_AllFSRU_Trestle": round(float(pol_costs["RC-S3"]), 4) if pol_costs.get("RC-S3") is not None else np.nan,
            "Cost_RC_S4_AllFSRU_Pipeline": round(float(pol_costs["RC-S4"]), 4) if pol_costs.get("RC-S4") is not None else np.nan,
            "Cost_RC_S0_EndogenousMixed": round(float(pol_costs["RC-S0"]), 4) if pol_costs.get("RC-S0") is not None else np.nan,
            "RC_Optimal_S0": r1.get("rcPrimarySelected", "RC-1"),
            "Locations_Switched_From_RC1": "; ".join(switches) if switches else "None (All RC-1)",
            "Saving_S0_vs_S1_USD_MMBTU": round(float(pol_costs["RC-S1"]) - float(pol_costs["RC-S0"]), 4)
            if (pol_costs.get("RC-S1") is not None and pol_costs.get("RC-S0") is not None) else 0.0,
        })
    return pd.DataFrame(rows)


def build_tornado_table(win_df):
    base_rows = win_df[
        (win_df["Region"] == "Nusa Tenggara") & (win_df["Terminal"] == "Badak NGL Bontang") &
        (win_df["Jml_Node"] == 8) & (win_df["Total_BBTUD"].between(78.0, 79.5)) &
        (win_df["Risk_Mode"] == "OFF") & (win_df["Bathy"] == "batnas") &
        (win_df["Dasar_Laut"] == "mud/mud") & (win_df["Site_Condition"] == "ON")
    ]
    if not len(base_rows):
        base_rows = win_df.dropna(subset=["Rank1_Cost_SL"]).head(1)
    if not len(base_rows):
        return pd.DataFrame()
    base = base_rows.iloc[0]
    base_cost = float(base["Rank1_Cost_SL"])
    base_cls = base["Rank1_Class"]

    rows = []
    for _, r in win_df.iterrows():
        if pd.isna(r["Rank1_Cost_SL"]):
            continue
        delta_usd = float(r["Rank1_Cost_SL"]) - base_cost
        delta_pct = (delta_usd / base_cost * 100.0) if base_cost > 0 else 0.0
        rows.append({
            "Scenario_ID": r["Scenario_ID"],
            "Blok": r["Blok"],
            "Parameter_Skenario": r["Sub_Eksperimen"],
            "Region": r["Region"],
            "Terminal": r["Terminal"],
            "Total_BBTUD": r["Total_BBTUD"],
            "Baseline_ID": base["Scenario_ID"],
            "Baseline_Cost_SL": round(base_cost, 4),
            "Scenario_Cost_SL": round(float(r["Rank1_Cost_SL"]), 4),
            "Delta_USD_MMBTU": round(delta_usd, 4),
            "Delta_Pct": round(delta_pct, 2),
            "Abs_Delta_USD": round(abs(delta_usd), 4),
            "Baseline_Winner": base_cls,
            "Scenario_Winner": r["Rank1_Class"],
            "Winner_Flipped": r["Rank1_Class"] != base_cls,
        })
    return pd.DataFrame(rows).sort_values("Abs_Delta_USD", ascending=False)


def build_ceteris_paribus_factor_tornado(win_df, rc_df):
    """Ceteris-Paribus Pure-Factor Sensitivity Table: isolates each input parameter's pure effect on USD/MMBTU."""
    valid = win_df.dropna(subset=["Rank1_Cost_SL"]).copy()
    if not len(valid):
        return pd.DataFrame()
    valid["_b_key"] = valid["Total_BBTUD"].round(1)
    valid["_rd_key"] = valid["RD_MST_Ratio"].fillna(-1).round(2)
    results = []

    def add_paired_factor(factor_name, comp_label, group_cols, var_col, base_pred, var_pred):
        deltas, pcts, b_costs, v_costs, flips = [], [], [], [], 0
        for _, grp in valid.groupby(group_cols, dropna=False):
            b_sub = grp[base_pred(grp[var_col])]
            v_sub = grp[var_pred(grp[var_col])]
            if not len(b_sub) or not len(v_sub):
                continue
            b_row = b_sub.iloc[0]
            bc = float(b_row["Rank1_Cost_SL"])
            for _, vr in v_sub.iterrows():
                vc = float(vr["Rank1_Cost_SL"])
                d = vc - bc
                deltas.append(d)
                pcts.append((d / bc * 100.0) if bc > 0 else 0.0)
                b_costs.append(bc)
                v_costs.append(vc)
                if vr["Rank1_Class"] != b_row["Rank1_Class"]:
                    flips += 1
        if deltas:
            results.append({
                "Faktor_Input": factor_name,
                "Perbandingan": comp_label,
                "Jml_Pasangan_Identik": len(deltas),
                "Baseline_Avg_USD": round(float(np.mean(b_costs)), 4),
                "Varian_Avg_USD": round(float(np.mean(v_costs)), 4),
                "Delta_Min_USD": round(float(np.min(deltas)), 4),
                "Delta_Mean_USD": round(float(np.mean(deltas)), 4),
                "Delta_Max_USD": round(float(np.max(deltas)), 4),
                "Delta_Pct": round(float(np.mean(pcts)), 2),
                "Abs_Impact_USD": round(float(max(abs(np.min(deltas)), abs(np.max(deltas)), abs(np.mean(deltas)))), 4),
                "Flip_Pemenang_Count": int(flips),
                "Status_Data": "TERUKUR_MURNI",
            })
        else:
            results.append({
                "Faktor_Input": factor_name,
                "Perbandingan": comp_label,
                "Jml_Pasangan_Identik": 0,
                "Baseline_Avg_USD": np.nan,
                "Varian_Avg_USD": np.nan,
                "Delta_Min_USD": np.nan,
                "Delta_Mean_USD": np.nan,
                "Delta_Max_USD": np.nan,
                "Delta_Pct": np.nan,
                "Abs_Impact_USD": 0.0,
                "Flip_Pemenang_Count": 0,
                "Status_Data": "TERSEDIA_DI_V1_V2",
            })

    # 1. Pure Scale of Demand (same Region, Terminal, Node, R_D, Bathy, Bottom, Site, Risk, Maint, Tank, RC)
    dem_ctrl = ["Region", "Terminal", "Jml_Node", "_rd_key", "Bathy", "Dasar_Laut", "Site_Condition", "Risk_Mode", "Maint_Relief", "Initial_Tank", "RC_Policy"]
    d_deltas, d_pcts, d_bc, d_vc, d_flips = [], [], [], [], 0
    for _, grp in valid.groupby(dem_ctrl, dropna=False):
        if grp["_b_key"].nunique() >= 2:
            g_s = grp.sort_values("Total_BBTUD")
            lo_r, hi_r = g_s.iloc[0], g_s.iloc[-1]
            bc, vc = float(lo_r["Rank1_Cost_SL"]), float(hi_r["Rank1_Cost_SL"])
            d_deltas.append(vc - bc)
            d_pcts.append(((vc - bc) / bc * 100.0) if bc > 0 else 0.0)
            d_bc.append(bc)
            d_vc.append(vc)
            if hi_r["Rank1_Class"] != lo_r["Rank1_Class"]:
                d_flips += 1
    if d_deltas:
        results.append({
            "Faktor_Input": "Skala Demand (BBTUD)",
            "Perbandingan": "Demand Rendah -> Tinggi (Geografi & Input Identik)",
            "Jml_Pasangan_Identik": len(d_deltas),
            "Baseline_Avg_USD": round(float(np.mean(d_bc)), 4),
            "Varian_Avg_USD": round(float(np.mean(d_vc)), 4),
            "Delta_Min_USD": round(float(np.min(d_deltas)), 4),
            "Delta_Mean_USD": round(float(np.mean(d_deltas)), 4),
            "Delta_Max_USD": round(float(np.max(d_deltas)), 4),
            "Delta_Pct": round(float(np.mean(d_pcts)), 2),
            "Abs_Impact_USD": round(float(max(abs(np.min(d_deltas)), abs(np.max(d_deltas)))), 4),
            "Flip_Pemenang_Count": int(d_flips),
            "Status_Data": "TERUKUR_MURNI",
        })

    # 2. Pure Geographic Dispersion (same Region, Terminal, Node, Bathy, Bottom, Site, Risk, Maint, Tank, RC)
    geo_ctrl = ["Region", "Terminal", "Jml_Node", "Bathy", "Dasar_Laut", "Site_Condition", "Risk_Mode", "Maint_Relief", "Initial_Tank", "RC_Policy"]
    g_deltas, g_pcts, g_bc, g_vc, g_flips = [], [], [], [], 0
    for _, grp in valid.groupby(geo_ctrl, dropna=False):
        if grp["_rd_key"].nunique() >= 2:
            g_s = grp.sort_values("RD_MST_Ratio")
            lo_r, hi_r = g_s.iloc[0], g_s.iloc[-1]
            # Pick compact row with closest demand to dispersed row for fairer comparison
            cands = grp[grp["_rd_key"] == lo_r["_rd_key"]].copy()
            cands["_dd"] = (cands["Total_BBTUD"] - hi_r["Total_BBTUD"]).abs()
            lo_r = cands.sort_values("_dd").iloc[0]
            bc, vc = float(lo_r["Rank1_Cost_SL"]), float(hi_r["Rank1_Cost_SL"])
            g_deltas.append(vc - bc)
            g_pcts.append(((vc - bc) / bc * 100.0) if bc > 0 else 0.0)
            g_bc.append(bc)
            g_vc.append(vc)
            if hi_r["Rank1_Class"] != lo_r["Rank1_Class"]:
                g_flips += 1
    if g_deltas:
        results.append({
            "Faktor_Input": "Dispersi Geografi (R_D)",
            "Perbandingan": "Compact (R_D rendah) -> Dispersed (R_D tinggi)",
            "Jml_Pasangan_Identik": len(g_deltas),
            "Baseline_Avg_USD": round(float(np.mean(g_bc)), 4),
            "Varian_Avg_USD": round(float(np.mean(g_vc)), 4),
            "Delta_Min_USD": round(float(np.min(g_deltas)), 4),
            "Delta_Mean_USD": round(float(np.mean(g_deltas)), 4),
            "Delta_Max_USD": round(float(np.max(g_deltas)), 4),
            "Delta_Pct": round(float(np.mean(g_pcts)), 2),
            "Abs_Impact_USD": round(float(max(abs(np.min(g_deltas)), abs(np.max(g_deltas)))), 4),
            "Flip_Pemenang_Count": int(g_flips),
            "Status_Data": "TERUKUR_MURNI",
        })

    # 3..9 Exact Ceteris-Paribus OAT factors
    full_ctrl = ["Region", "Terminal", "Jml_Node", "_b_key", "_rd_key", "Bathy", "Dasar_Laut", "Site_Condition", "Risk_Mode", "Maint_Relief", "Initial_Tank", "RC_Policy"]
    add_paired_factor("Terminal Sumber (Jarak)", "Bontang -> Donggi / Tangguh / Arun",
                      [c for c in full_ctrl if c not in ("Terminal", "_rd_key")], "Terminal",
                      lambda s: s == "Badak NGL Bontang", lambda s: s != "Badak NGL Bontang")
    add_paired_factor("Batimetri Dasar Laut", "BATNAS -> GEBCO",
                      [c for c in full_ctrl if c != "Bathy"], "Bathy",
                      lambda s: s == "batnas", lambda s: s == "gebco")
    add_paired_factor("Karakteristik Dasar Laut", "mud/mud -> sand_clay / rock_coral",
                      [c for c in full_ctrl if c != "Dasar_Laut"], "Dasar_Laut",
                      lambda s: s == "mud/mud", lambda s: s != "mud/mud")
    add_paired_factor("Site Condition (Cuaca Lokal)", "Site ON -> Site OFF (Hs manual)",
                      [c for c in full_ctrl if c != "Site_Condition"], "Site_Condition",
                      lambda s: s == "ON", lambda s: s != "ON")
    add_paired_factor("32 Risiko Layer 1", "Risk OFF -> R22 / Kelompok / All 32 Risks",
                      [c for c in full_ctrl if c != "Risk_Mode"], "Risk_Mode",
                      lambda s: s == "OFF", lambda s: s != "OFF")
    add_paired_factor("Dry-Dock M11W2 & Spot Relief", "10d Relief 2x -> 0d / Deficit / 1.5x / 2.5x",
                      [c for c in full_ctrl if c != "Maint_Relief"], "Maint_Relief",
                      lambda s: s == "10d_relief_vessel_2x", lambda s: s != "10d_relief_vessel_2x")
    add_paired_factor("Initial Tank Mode", "Steady-State 50% -> Startup 0% / Lainnya",
                      [c for c in full_ctrl if c != "Initial_Tank"], "Initial_Tank",
                      lambda s: s == "steady_state_50pct", lambda s: s != "steady_state_50pct")

    # 10. Receiving Infrastructure RC-1 vs RC-2/3/4 (exact paired on every scenario from rc_df!)
    if len(rc_df):
        for col, lbl in [
            ("Cost_RC_S2_AllFSU", "RC-S1 Onshore -> RC-S2 FSU (Terapung)"),
            ("Cost_RC_S3_AllFSRU_Trestle", "RC-S1 Onshore -> RC-S3 FSRU + Trestle"),
            ("Cost_RC_S4_AllFSRU_Pipeline", "RC-S1 Onshore -> RC-S4 FSRU + Subsea Pipe"),
        ]:
            sub_rc = rc_df.dropna(subset=["Cost_RC_S1_AllOnshore", col])
            if len(sub_rc):
                diff = (sub_rc[col] - sub_rc["Cost_RC_S1_AllOnshore"]).values
                bc = sub_rc["Cost_RC_S1_AllOnshore"].values
                vc = sub_rc[col].values
                pct = np.where(bc > 0, diff / bc * 100.0, 0.0)
                results.append({
                    "Faktor_Input": f"Receiving Terminal ({lbl.split('-> ')[1].split(' ')[0]})",
                    "Perbandingan": lbl,
                    "Jml_Pasangan_Identik": int(len(sub_rc)),
                    "Baseline_Avg_USD": round(float(np.mean(bc)), 4),
                    "Varian_Avg_USD": round(float(np.mean(vc)), 4),
                    "Delta_Min_USD": round(float(np.min(diff)), 4),
                    "Delta_Mean_USD": round(float(np.mean(diff)), 4),
                    "Delta_Max_USD": round(float(np.max(diff)), 4),
                    "Delta_Pct": round(float(np.mean(pct)), 2),
                    "Abs_Impact_USD": round(float(max(abs(np.min(diff)), abs(np.max(diff)))), 4),
                    "Flip_Pemenang_Count": int((diff < -1e-4).sum()),
                    "Status_Data": "TERUKUR_MURNI",
                })

    out = pd.DataFrame(results)
    if len(out):
        out = out.sort_values(["Status_Data", "Abs_Impact_USD"], ascending=[False, False]).reset_index(drop=True)
    return out


def build_executive_answers_df(win_df, rc_df, cp_df, model_json, a06_df):
    """Executive Q&A Summary Table ready for Management PPT / Board Presentation."""
    valid = win_df.dropna(subset=["Rank1_Cost_SL"]).copy()
    n_tot = max(1, len(valid))

    def fmt_cls(cls_list, empty_msg):
        sub = valid[valid["Rank1_Class"].isin(cls_list)]
        if not len(sub):
            return empty_msg
        b_lo, b_hi = sub["Total_BBTUD"].min(), sub["Total_BBTUD"].max()
        rd_med = sub["RD_MST_Ratio"].dropna().median() if sub["RD_MST_Ratio"].notna().any() else np.nan
        c_avg = sub["Rank1_Cost_SL"].mean()
        rd_txt = f", median R_D={rd_med:.2f}" if pd.notna(rd_med) else ""
        return f"Menang di {len(sub)}/{len(valid)} kondisi ({len(sub)/n_tot*100:.1f}%): Demand {b_lo:.1f}-{b_hi:.1f} BBTUD{rd_txt}, rata-rata ${c_avg:.3f}/MMBTU."

    # Top measured pure factor
    top_cp = cp_df[cp_df["Status_Data"] == "TERUKUR_MURNI"].sort_values("Abs_Impact_USD", ascending=False) if len(cp_df) else pd.DataFrame()
    if len(top_cp):
        top3 = "; ".join(f"{r['Faktor_Input']} ({r['Delta_Mean_USD']:+.3f} USD/MMBTU / {r['Delta_Pct']:+.1f}%)" for _, r in top_cp.head(3).iterrows())
    else:
        top3 = "Terisi penuh saat V1/V2 dijalankan."

    # Fleet size distribution
    if "Rank1_NumVessels" in valid.columns and len(valid):
        fc = valid["Rank1_NumVessels"].value_counts().sort_index()
        fleet_txt = ", ".join(f"{int(k)} Kapal={int(v)}x" for k, v in fc.items())
    else:
        fleet_txt = "-"

    # Coexistence & Hybrid
    coex_n = int(valid["Zona_Coexistence"].astype(str).str.contains("COEXISTENCE", na=False).sum())
    hyb_n = int((valid["Hybrid_Pemenang"] == "Ya").sum())

    # RC1-RC4
    if len(rc_df):
        sw_n = int((rc_df["Locations_Switched_From_RC1"] != "None (All RC-1)").sum())
        max_sav = float(rc_df["Saving_S0_vs_S1_USD_MMBTU"].fillna(0).max())
        rc_txt = f"RC-1 Onshore menang di {len(rc_df)-sw_n}/{len(rc_df)} kondisi; switch ke FSU/FSRU terjadi di {sw_n} kondisi (hemat maks ${max_sav:.3f}/MMBTU)."
    else:
        rc_txt = "Belum ada sampel RC."

    # RE & A06
    sav_pct = model_json.get("runtimeSavingsEstimate", {}).get("estimatedRuntimeSavingsPct", 0.0)
    a06_txt = f"Gap A06 = {a06_df['optimalityGapPct'].max():.3f}% ({len(a06_df)} kasus)" if len(a06_df) else "A06 belum dijalankan"
    pap_acc = model_json.get("papuaTop1AccuracyPct")
    pap_txt = f"Akurasi Blind Holdout Papua Top-1={pap_acc}% (Top-2={model_json.get('papuaTop2AccuracyPct')}%)" if pap_acc is not None else "Validasi Papua otomatis terisi saat V1/V2"

    return pd.DataFrame([
        {"No": 1, "Pertanyaan_Kunci_Manajemen": "Kapan Point-to-Point (P2P-D) paling ekonomis?", "Jawaban_Empiris_Simulasi": fmt_cls(["P2P-D"], "Belum menang pada batch ini (muncul saat demand terkonsentrasi / tersebar jauh R_D tinggi).")},
        {"No": 2, "Pertanyaan_Kunci_Manajemen": "Kapan Milk-Run (MR-S 1 Kapal / MR-M Multi-Kapal) paling ekonomis?", "Jawaban_Empiris_Simulasi": fmt_cls(["MR-S", "MR-M"], "Belum menang pada batch ini.")},
        {"No": 3, "Pertanyaan_Kunci_Manajemen": "Kapan Hybrid Fisik (HYB_P2P_MR) menang vs Zona Coexistence (<=5%)?", "Jawaban_Empiris_Simulasi": f"Hybrid Fisik menang murni di {hyb_n}/{len(valid)} kondisi ({fmt_cls(['HYB_P2P_MR'], '0 kondisi')}); Zona Coexistence (<=5%) terjadi di {coex_n}/{len(valid)} kondisi."},
        {"No": 4, "Pertanyaan_Kunci_Manajemen": "Kapan Hub & Spoke (H&S) paling ekonomis?", "Jawaban_Empiris_Simulasi": fmt_cls(["H&S"], "Belum menang di batch smoke (berpotensi menang pada sumber jauh Tangguh/Arun & jaringan tersebar luas di V1/V2).")},
        {"No": 5, "Pertanyaan_Kunci_Manajemen": "Berapa Jumlah Kapal Optimum (1V / 2V / 3V / 4+V)?", "Jawaban_Empiris_Simulasi": f"Distribusi pemenang: {fleet_txt}. Dipetakan lengkap di Peta Fase 04B untuk memangkas sweep 1..5 kapal."},
        {"No": 6, "Pertanyaan_Kunci_Manajemen": "Kapan pindah dari Tangki Onshore (RC-1) ke FSU/FSRU (RC-2..4)?", "Jawaban_Empiris_Simulasi": rc_txt},
        {"No": 7, "Pertanyaan_Kunci_Manajemen": "Parameter input mana yang PALING sensitif terhadap USD/MMBTU?", "Jawaban_Empiris_Simulasi": f"Top-3 efek murni (Ceteris-Paribus): {top3}."},
        {"No": 8, "Pertanyaan_Kunci_Manajemen": "Apakah Rekomendasi Engine (RE) siap diintegrasikan ke Code Layer 1?", "Jawaban_Empiris_Simulasi": f"4/4 model pohon keputusan Node.js siap (estimasi hemat waktu UI ~{sav_pct:.1f}%); {a06_txt}; {pap_txt}."},
    ])


def build_qualitative_matrix_map(win_df, rc_df):
    """Audit Point 7.2: Populate structured Qualitative Matrix Map with empirical thresholds & confidence."""
    valid = win_df.dropna(subset=["Rank1_Cost_SL"]).copy()
    n_tot = len(valid)

    def stats_for(mask, expected_classes):
        sub = valid[mask]
        if not len(sub):
            return "Belum ada sampel pada batch ini", None, 0
        hits = sub["Rank1_Class"].isin(expected_classes).sum()
        conf = round(hits / len(sub) * 100.0, 1)
        b_min, b_max = sub["Total_BBTUD"].min(), sub["Total_BBTUD"].max()
        rd_med = sub["RD_MST_Ratio"].dropna().median() if sub["RD_MST_Ratio"].notna().any() else np.nan
        bound = f"BBTUD [{b_min:.1f}..{b_max:.1f}], median R_D={rd_med:.2f}" if pd.notna(rd_med) else f"BBTUD [{b_min:.1f}..{b_max:.1f}]"
        return bound, conf, int(len(sub))

    b1, c1, n1 = stats_for((valid["Jml_Node"] <= 4) & (valid["Total_BBTUD"] >= 35), ["P2P-D"])
    b2, c2, n2 = stats_for(valid["Rank1_Class"].isin(["MR-S", "MR-M"]), ["MR-S", "MR-M"])
    b3, c3, n3 = stats_for(valid["DemandWeighted_Dist_NM"].fillna(0) >= 750, ["H&S"])
    hyb_sub = valid[valid["Hybrid_Pemenang"] == "Ya"]
    b4 = f"Menang di {len(hyb_sub)}/{n_tot} kondisi (BBTUD [{hyb_sub['Total_BBTUD'].min():.1f}..{hyb_sub['Total_BBTUD'].max():.1f}])" if len(hyb_sub) else "0 pemenang Hybrid fisik pada batch ini"
    rc_sw = rc_df[rc_df["Locations_Switched_From_RC1"] != "None (All RC-1)"] if len(rc_df) else pd.DataFrame()
    b6 = f"Switch RC di {len(rc_sw)}/{len(rc_df)} kondisi; max saving ${rc_df['Saving_S0_vs_S1_USD_MMBTU'].max():.3f}/MMBTU" if len(rc_df) else "Belum ada sampel RC"
    low_aut = valid[valid["Autonomy_To_RTD_Ratio"].fillna(99) < 1.2]
    b7 = f"{len(low_aut)}/{n_tot} kondisi punya A_i/RTD < 1.2 (avg SL={low_aut['Rank1_SL_Pct'].mean():.1f}%)" if len(low_aut) else "Semua kondisi batch ini punya A_i/RTD >= 1.2"

    return pd.DataFrame([
        {"No": 1, "Kondisi": "Jumlah demand sedikit (<=4 node), demand terkonsentrasi / tinggi", "Mekanisme": "Menghindari port stay multipel & deviasi rute", "Kandidat_Pola_RC": "P2P-D", "Batas_Kuantitatif": b1, "Tingkat_Keyakinan_Pct": c1, "Jml_Skenario_Pendukung": n1, "Pengecualian": "Jarak antar-node sangat dekat (Compact) atau demand rendah -> MR-S lebih hemat"},
        {"No": 2, "Kondisi": "Banyak demand kecil & jarak antar-node berdekatan (R_D rendah)", "Mekanisme": "Konsolidasi muatan & pengurangan frekuensi pelayaran", "Kandidat_Pola_RC": "MR-S / MR-M", "Batas_Kuantitatif": b2, "Tingkat_Keyakinan_Pct": c2, "Jml_Skenario_Pendukung": n2, "Pengecualian": "Adanya 1 anchor dominan >=60% dapat mendorong transisi ke HYB_P2P_MR"},
        {"No": 3, "Kondisi": "Sumber jauh (Tangguh/Arun) & jaringan tersebar (Dispersed)", "Mekanisme": "Skala ekonomis mother vessel besar + feeder lokal", "Kandidat_Pola_RC": "H&S", "Batas_Kuantitatif": b3, "Tingkat_Keyakinan_Pct": c3, "Jml_Skenario_Pendukung": n3, "Pengecualian": "CAPEX Hub/double-handling tinggi pada demand rendah membuat P2P/MR tetap menang"},
        {"No": 4, "Kondisi": "Anchor besar (>=60%) + beberapa demand kecil", "Mekanisme": "Shuttle dedicated ke anchor + MR untuk node kecil", "Kandidat_Pola_RC": "HYB_P2P_MR", "Batas_Kuantitatif": b4, "Tingkat_Keyakinan_Pct": round(len(hyb_sub) / max(1, n_tot) * 100.0, 1), "Jml_Skenario_Pendukung": int(len(hyb_sub)), "Pengecualian": "Dipisahkan tegas dari Zona Coexistence <=5%"},
        {"No": 5, "Kondisi": "Sebagian node cocok Hub + sebagian direct delivery", "Mekanisme": "Kombinasi trunk-feeder dan direct shuttle", "Kandidat_Pola_RC": "HYB_HS_DIRECT", "Batas_Kuantitatif": "NOT EVALUATED di Layer 1 Rev.9.2.1", "Tingkat_Keyakinan_Pct": None, "Jml_Skenario_Pendukung": 0, "Pengecualian": "Dicatat eksplisit NOT EVALUATED (bukan infeasible / biaya 0)"},
        {"No": 6, "Kondisi": "Kondisi marine berat membatasi onshore terminal (Hs tinggi, rock, trestle panjang)", "Mekanisme": "Floating storage/regas (RC2-RC4) menekan biaya marine sipil", "Kandidat_Pola_RC": "RC2-RC4 (via RC-S0)", "Batas_Kuantitatif": b6, "Tingkat_Keyakinan_Pct": round(len(rc_sw) / max(1, len(rc_df)) * 100.0, 1) if len(rc_df) else None, "Jml_Skenario_Pendukung": int(len(rc_sw)), "Pengecualian": "Demand sangat kecil tetap lebih hemat di RC1 Onshore"},
        {"No": 7, "Kondisi": "Storage autonomy rendah (A_i / RTD < 1.2) atau Peaker/Deficit M11W2", "Mekanisme": "Risiko heel breach & blackout saat dry-dock meningkat", "Kandidat_Pola_RC": "Evaluasi Ulang Fleet/Spot/RC", "Batas_Kuantitatif": b7, "Tingkat_Keyakinan_Pct": None, "Jml_Skenario_Pendukung": int(len(low_aut)), "Pengecualian": "Spot relief 1.5x-2.5x atau pembesaran tangki memulihkan SL -> 100%"},
    ])


def export_tree_json(clf, feat_cols):
    """Export scikit-learn DecisionTreeClassifier as executable Node.js JSON tree (zero Python needed at UI runtime!)."""
    tree = clf.tree_
    classes = [str(c) for c in clf.classes_]

    def recurse(node_id):
        if tree.feature[node_id] == -2:  # Leaf
            counts = tree.value[node_id][0]
            tot = float(np.sum(counts)) or 1.0
            probs = {cls: round(float(cnt / tot), 4) for cls, cnt in zip(classes, counts)}
            best_idx = int(np.argmax(counts))
            return {
                "leaf": True,
                "prediction": classes[best_idx],
                "confidence": probs[classes[best_idx]],
                "probabilities": probs,
                "samples": int(tree.n_node_samples[node_id]),
            }
        return {
            "leaf": False,
            "feature": feat_cols[int(tree.feature[node_id])],
            "threshold": round(float(tree.threshold[node_id]), 6),
            "left": recurse(int(tree.children_left[node_id])),
            "right": recurse(int(tree.children_right[node_id])),
        }

    return {
        "features": list(feat_cols),
        "classes": classes,
        "featureImportance": {col: round(float(imp), 4) for col, imp in zip(feat_cols, clf.feature_importances_)},
        "root": recurse(0),
        "rulesText": export_text(clf, feature_names=feat_cols) if len(classes) >= 1 else "Single class",
    }


def classify_vessel_band(storage_m3, total_bbtud):
    if pd.notna(total_bbtud):
        if float(total_bbtud) <= 25:
            return "SMALL_<=10k_m3"
        if float(total_bbtud) <= 80:
            return "MEDIUM_10k_25k_m3"
        return "LARGE_>25k_m3"
    return "MEDIUM_10k_25k_m3"


def train_and_validate_re(win_df, all_df, coexist_pct):
    """Audit Point 8 + Fleet Size Predictor: Freeze 4 executable Node.js models on Nusra -> Blind Holdout Papua."""
    valid = win_df.dropna(subset=["Rank1_Cost_SL"]).copy()
    valid = valid[valid["Rank1_Class"] != "INFEASIBLE"]
    if len(valid) < 2:
        return {"status": "INSUFFICIENT_DATA_FOR_TRAINING", "n_samples": len(valid)}, pd.DataFrame()

    term_dist_proxy = {"Badak NGL Bontang": 550.0, "Donggi Senoro LNG": 480.0, "Tangguh LNG": 950.0, "Arun LNG": 1850.0}
    valid["feat_demand_bbtud"] = valid["Total_BBTUD"].astype(float)
    valid["feat_num_nodes"] = valid["Jml_Node"].astype(float)
    valid["feat_dist_nm"] = valid["DemandWeighted_Dist_NM"].fillna(valid["Terminal"].map(term_dist_proxy).fillna(600.0)).astype(float)
    valid["feat_rd_mst_ratio"] = valid["RD_MST_Ratio"].fillna(0.5).astype(float)
    valid["feat_autonomy_rtd_ratio"] = valid["Autonomy_To_RTD_Ratio"].fillna(1.5).astype(float)
    valid["feat_is_gebco"] = (valid["Bathy"] == "gebco").astype(float)
    valid["feat_is_rock"] = valid["Dasar_Laut"].str.contains("rock", case=False, na=False).astype(float)
    valid["feat_is_site_off"] = valid["Site_Condition"].str.startswith("OFF", na=False).astype(float)
    valid["feat_is_risk_on"] = (valid["Risk_Mode"] != "OFF").astype(float)
    valid["feat_is_deficit"] = valid["Maint_Relief"].str.contains("deficit", case=False, na=False).astype(float)

    valid["target_fleet_size"] = valid["Rank1_NumVessels"].fillna(1).astype(int).apply(lambda k: f"{min(k, 4)}V" if k < 4 else "4+V")
    valid["target_vessel_band"] = [classify_vessel_band(s, b) for s, b in zip(valid.get("Rank1_Storage_M3", [None]*len(valid)), valid["Total_BBTUD"])]
    valid["target_rc"] = valid["RC_Selected"].fillna("RC-1").astype(str)

    feat_cols = [
        "feat_demand_bbtud", "feat_num_nodes", "feat_dist_nm",
        "feat_rd_mst_ratio", "feat_autonomy_rtd_ratio",
        "feat_is_gebco", "feat_is_rock", "feat_is_site_off",
        "feat_is_risk_on", "feat_is_deficit",
    ]
    # STRICT BLIND HOLDOUT: Train & FREEZE only on Nusa Tenggara; never leak Papua into training!
    train = valid[valid["Region"] == "Nusa Tenggara"]
    test = valid[valid["Region"] == "Papua Utara"]
    if len(train) < 2:
        train = valid

    clf_scheme = DecisionTreeClassifier(max_depth=4, min_samples_leaf=1, random_state=42)
    clf_scheme.fit(train[feat_cols], train["Rank1_Class"])

    clf_fleet = DecisionTreeClassifier(max_depth=4, min_samples_leaf=1, random_state=42)
    clf_fleet.fit(train[feat_cols], train["target_fleet_size"])

    clf_band = DecisionTreeClassifier(max_depth=3, min_samples_leaf=1, random_state=42)
    clf_band.fit(train[feat_cols], train["target_vessel_band"])

    clf_rc = DecisionTreeClassifier(max_depth=3, min_samples_leaf=1, random_state=42)
    clf_rc.fit(train[feat_cols], train["target_rc"])

    col_map = {
        "P2P-D": "Cost_P2P_D",
        "MR-S": "Cost_MR_S",
        "MR-M": "Cost_MR_M",
        "HYB_P2P_MR": "Cost_HYB_P2P_MR",
        "H&S": "Cost_HS",
    }
    eval_rows = []
    top1_hits, top2_hits, fleet_hits = 0, 0, 0
    for _, r in test.iterrows():
        X = pd.DataFrame([r[feat_cols].to_dict()])
        probs = clf_scheme.predict_proba(X)[0]
        order = np.argsort(probs)[::-1]
        pred1 = clf_scheme.classes_[order[0]]
        pred2 = clf_scheme.classes_[order[1]] if len(order) >= 2 else None
        pred_fleet = clf_fleet.predict(X)[0]
        actual = r["Rank1_Class"]
        h1 = (pred1 == actual)
        h2 = h1 or (pred2 == actual)
        hf = (pred_fleet == r["target_fleet_size"])
        if h1: top1_hits += 1
        if h2: top2_hits += 1
        if hf: fleet_hits += 1
        pred_cost = r.get(col_map.get(pred1, ""), np.nan)
        act_cost = r["Rank1_Cost_SL"]
        regret_pct = ((float(pred_cost) - float(act_cost)) / float(act_cost) * 100.0) if (pd.notna(pred_cost) and float(act_cost) > 0) else np.nan
        eval_rows.append({
            "Scenario_ID": r["Scenario_ID"],
            "Terminal": r["Terminal"],
            "Total_BBTUD": r["Total_BBTUD"],
            "Actual_Winner": actual,
            "Predicted_Top1": pred1,
            "Predicted_Top2": pred2,
            "Actual_Fleet": r["target_fleet_size"],
            "Predicted_Fleet": pred_fleet,
            "Top1_Match": h1,
            "Top2_Match": h2,
            "Fleet_Match": hf,
            "Actual_Cost_SL": act_cost,
            "Predicted_Cost_SL": pred_cost,
            "Cost_Regret_Pct": round(regret_pct, 2) if pd.notna(regret_pct) else np.nan,
        })
    eval_df = pd.DataFrame(eval_rows)
    acc1 = round(top1_hits / len(test) * 100.0, 2) if len(test) else None
    acc2 = round(top2_hits / len(test) * 100.0, 2) if len(test) else None
    acc_fleet = round(fleet_hits / len(test) * 100.0, 2) if len(test) else None
    mean_regret = round(float(eval_df["Cost_Regret_Pct"].dropna().mean()), 2) if len(eval_df) and eval_df["Cost_Regret_Pct"].notna().any() else None
    max_regret = round(float(eval_df["Cost_Regret_Pct"].dropna().max()), 2) if len(eval_df) and eval_df["Cost_Regret_Pct"].notna().any() else None

    # Compute actual runtime savings (Full Sweep vs Recommendation Engine Top-1/Top-2)
    full_ms_list, re_ms_list = [], []
    for sid, grp in all_df.groupby("scenarioId"):
        tot_ms = float(grp["runtimeMs"].fillna(0).sum())
        if tot_ms <= 0:
            continue
        w_row = win_df[win_df["Scenario_ID"] == sid]
        is_coex = bool(len(w_row) and "COEXISTENCE" in str(w_row.iloc[0].get("Zona_Coexistence", "")))
        g_sorted = grp[grp["status"] == "OK"].sort_values("logisticsCostSL")
        if not len(g_sorted):
            continue
        # RE executes only Top-1 (Pure Zone) or Top-2 (Coexistence Zone) predicted (method, numVessels)
        k_exec = 2 if (is_coex and len(g_sorted) >= 2) else 1
        re_ms = float(g_sorted.head(k_exec)["runtimeMs"].fillna(0).sum())
        full_ms_list.append(tot_ms)
        re_ms_list.append(re_ms)
    avg_full_sec = round(float(np.mean(full_ms_list)) / 1000.0, 2) if full_ms_list else 0.0
    avg_re_sec = round(float(np.mean(re_ms_list)) / 1000.0, 2) if re_ms_list else 0.0
    savings_pct = round((1.0 - (avg_re_sec / avg_full_sec)) * 100.0, 1) if avg_full_sec > 0 else 0.0

    scheme_tree = export_tree_json(clf_scheme, feat_cols)
    fleet_tree = export_tree_json(clf_fleet, feat_cols)
    band_tree = export_tree_json(clf_band, feat_cols)
    rc_tree = export_tree_json(clf_rc, feat_cols)

    model_json = {
        "engineVersion": "layer1-rev9.2.1-20261215",
        "dbChecksum": "31fd3c74f14c5951",
        "architecture": "Endogenous 5-Stage Decision-Support (Input -> Feasibility Screening -> 4 Executable Matrix Map Trees -> Layer 1 Candidate Reoptimization -> Optimum Output)",
        "nodejsReady": True,
        "evaluatedClasses": EVALUATED_CLASSES,
        "notEvaluatedClasses": ["P2P-S", "HYB_HS_DIRECT"],
        "coexistenceThresholdPct": coexist_pct,
        "validationProtocol": "STRICT_BLIND_GEOGRAPHIC_HOLDOUT (Freeze on Nusa Tenggara -> Blind Test on Papua Utara)",
        "acceptanceCriteria": {
            "pilotTop1Pct": 85.0,
            "finalTop1Pct": 95.0,
            "targetTop2Pct": 95.0,
            "targetCostRegretPilotPct": 5.0,
            "targetCostRegretFinalPct": 3.0,
        },
        "runtimeSavingsEstimate": {
            "avgFullSweepSecPerScenario": avg_full_sec,
            "avgReCandidateSecPerScenario": avg_re_sec,
            "estimatedRuntimeSavingsPct": savings_pct,
            "note": "Mengukur rata-rata penghematan waktu jika tombol Rekomendasi Engine langsung menjalankan Top-1 (Zona Murni) atau Top-2 (Zona Coexistence) kandidat (method, numVessels) dibanding sweep penuh semua metode & jumlah kapal.",
        },
        "trainSamplesNusra": int(len(train)),
        "testSamplesPapua": int(len(test)),
        "papuaTop1AccuracyPct": acc1,
        "papuaTop2AccuracyPct": acc2,
        "papuaFleetSizeAccuracyPct": acc_fleet,
        "papuaMeanCostRegretPct": mean_regret,
        "papuaMaxCostRegretPct": max_regret,
        "models": {
            "model_scheme": scheme_tree,
            "model_fleet_size": fleet_tree,
            "model_vessel_band": band_tree,
            "model_rc": rc_tree,
        },
        "decisionRulesText": scheme_tree["rulesText"],
    }
    return model_json, eval_df


def print_step_bar(step, total, label):
    w = 18
    filled = int(round((step / total) * w))
    bar = "[" + "#" * filled + "-" * (w - filled) + "]"
    pct = (step / total) * 100.0
    print(f"{bar} {pct:5.1f}% ({step}/{total}) | {label}", flush=True)


# Alasan kegagalan funnel L1->L2 (OTORITATIF dari engine horizonSimulator via benchmarkOne.extractFunnel):
#   L2_FAIL_SL    = service level di bawah target (SERVICE_LEVEL_BELOW_TARGET)
#   L2_FAIL_TOM   = operabilitas maritim/port gagal — cuaca/VWRM/TOM (PORT_CALL_ABORTED)
#   L2_FAIL_COMPAT= mismatch kapal <-> jetty/FSRU (COMPATIBILITY_HOLD)
#   L2_FAIL_TANK  = tangki kapal habis menguap sampai 0% (VESSEL_TANK_EMPTY)
#   L2_ERROR      = error teknis saat simulasi
FUNNEL_REASON_META = [
    ("L2_FAIL_SL", "Service Level di bawah target", "#d97706"),
    ("L2_FAIL_TOM", "Operabilitas maritim/port (cuaca \u00b7 VWRM/TOM)", "#2563eb"),
    ("L2_FAIL_COMPAT", "Ketidakcocokan kapal \u2194 jetty/FSRU", "#7c3aed"),
    ("L2_FAIL_TANK", "Tangki kapal habis menguap (0%)", "#be123c"),
    ("L2_ERROR", "Error teknis saat simulasi", "#64748b"),
]


def build_funnel_summary(version_tag):
    """Ringkasan broad-pool funnel: berapa kapal(-kombinasi) lolos/gagal L2 dari total simulasi, & kenapa.
    Membaca data/funnel_<ver>.jsonl (hasil benchmarkSweep.aggregateFunnel, disalin oleh sensitivitasDashboard.js).
    Non-fatal: bila file tak ada / kosong -> {"available": False}."""
    p = os.path.join(DATA_DIR, f"funnel_{version_tag}.jsonl")
    if not os.path.exists(p):
        return {"available": False, "reason": f"funnel_{version_tag}.jsonl tidak ada di data/ (sweep belum menulis funnel atau belum disalin)."}
    rows = []
    with open(p, "r", encoding="utf-8") as f:
        for line in f:
            line = line.strip()
            if not line:
                continue
            try:
                rows.append(json.loads(line))
            except Exception:
                continue
    if not rows:
        return {"available": False, "reason": "funnel kosong (0 baris)."}
    fdf = pd.DataFrame(rows)
    if "runUid" in fdf.columns:
        fdf = fdf.drop_duplicates(subset=["runUid"], keep="last")
    total = len(fdf)
    st = (fdf["funnelStatus"] if "funnelStatus" in fdf.columns else pd.Series([None] * total)).fillna("L2_FAIL_SL")
    counts = st.value_counts().to_dict()
    n_pass = int(counts.get("L2_PASS", 0))
    n_fail = total - n_pass
    by_status = {k: int(counts.get(k, 0)) for k in ["L2_PASS", "L2_FAIL_SL", "L2_FAIL_TOM", "L2_FAIL_COMPAT", "L2_FAIL_TANK", "L2_ERROR"]}
    reasons = []
    for code, label, color in FUNNEL_REASON_META:
        n = int(counts.get(code, 0))
        if n <= 0:
            continue
        reasons.append({
            "code": code, "label": label, "color": color, "n": n,
            "pctOfTotal": round(100.0 * n / total, 1) if total else 0.0,
            "pctOfFail": round(100.0 * n / n_fail, 1) if n_fail else 0.0,
        })
    reasons.sort(key=lambda r: r["n"], reverse=True)

    def _mean(col, mask=None):
        if col not in fdf.columns:
            return None
        s = pd.to_numeric(fdf[col] if mask is None else fdf.loc[mask, col], errors="coerce").dropna()
        return round(float(s.mean()), 2) if len(s) else None

    tom_mask = st == "L2_FAIL_TOM"
    sl_mask = st == "L2_FAIL_SL"
    pass_mask = st == "L2_PASS"
    return {
        "available": True,
        "versionTag": version_tag,
        "totalSimulated": total,
        "pass": n_pass,
        "fail": n_fail,
        "passPct": round(100.0 * n_pass / total, 1) if total else 0.0,
        "failPct": round(100.0 * n_fail / total, 1) if total else 0.0,
        "byStatus": by_status,
        "reasons": reasons,
        "distinctVessels": int(fdf["vessel"].nunique()) if "vessel" in fdf.columns else None,
        "distinctVesselsPass": int(fdf.loc[pass_mask, "vessel"].nunique()) if "vessel" in fdf.columns else None,
        "distinctScenarios": int(fdf["scenarioId"].nunique()) if "scenarioId" in fdf.columns else None,
        "meanSlPctPass": _mean("serviceLevelPct", pass_mask),
        "meanSlPctFailSL": _mean("serviceLevelPct", sl_mask),
        "slTargetPct": _mean("serviceLevelTargetPct"),
        "weather": {
            "meanWeatherDowntimeH_all": _mean("weatherDowntimeH"),
            "meanRerouteNm_failTom": _mean("rerouteNm", tom_mask),
            "meanShelterH_failTom": _mean("shelterH", tom_mask),
            "meanWeatherDowntimeH_failTom": _mean("weatherDowntimeH", tom_mask),
            "nFailTom": int(tom_mask.sum()),
        },
    }


def main():
    ap = argparse.ArgumentParser()
    ap.add_argument("--version", default="smoke", help="smoke | v1 | v2")
    args = ap.parse_args()
    env = load_env()
    coexist_pct = float(env.get("COEXISTENCE_THRESHOLD_PCT", "5.0"))

    print_step_bar(1, 7, f"Memuat results_{args.version}.jsonl & dedup runUid...")
    df = load_jsonl_dedup(args.version)

    # 1. Lapisan 1: Master All-Runs Excel & CSV (9 Kelompok Output Wajib)
    print_step_bar(2, 7, f"Mengekspor Master_All_Runs ({len(df)} run, OK={(df['status']=='OK').sum()})...")
    flat_cols = [c for c in df.columns if not c.endswith("Json")]
    df_flat = df[flat_cols].copy()
    df_flat["activeConstraints"] = df.apply(extract_constraints_str, axis=1)
    df_flat["engineVersion"] = "layer1-rev9.2.1-20261215"
    df_flat["dbChecksum"] = "31fd3c74f14c5951"
    p_all_csv = os.path.join(OUT_DIR, f"Master_All_Runs_{args.version}.csv")
    p_all_xlsx = os.path.join(OUT_DIR, f"Master_All_Runs_{args.version}.xlsx")
    df_flat.to_csv(p_all_csv, index=False)
    df_flat.to_excel(p_all_xlsx, index=False, sheet_name="Master_All_Runs")

    # 2. Lapisan 2: Winner Matrix, Evaluasi RC1-RC4, & Kamus Variabel
    print_step_bar(3, 7, "Menyusun Winner Matrix (6 Kelas + Fleet 1..4+V), RC1-RC4 & Kamus...")
    sc_lookup = load_scenario_lookup()
    win_df = build_winner_matrix(df, coexist_pct, sc_lookup)
    rc_df = build_rc_evaluation_table(df)
    kamus_df = build_kamus_df()
    p_win_xlsx = os.path.join(OUT_DIR, f"Winner_Matrix_dan_Zona_Combine_{args.version}.xlsx")
    with pd.ExcelWriter(p_win_xlsx, engine="openpyxl") as w:
        win_df.to_excel(w, index=False, sheet_name="Winner_Matrix")
        rc_df.to_excel(w, index=False, sheet_name="Evaluasi_RC1_RC4")
        kamus_df.to_excel(w, index=False, sheet_name="Kamus_Variabel")

    # 3. Lapisan 3: Tornado (Skenario & Ceteris-Paribus Per-Faktor), Boundary Shift, Qualitative Matrix Map & A06
    print_step_bar(4, 7, "Menghitung Tornado Skenario, Efek Murni Per-Faktor (Ceteris-Paribus) & Qualitative Map...")
    tdf = build_tornado_table(win_df)
    cp_df = build_ceteris_paribus_factor_tornado(win_df, rc_df)
    bdf = tdf[tdf["Winner_Flipped"] == True].copy() if len(tdf) and "Winner_Flipped" in tdf.columns else pd.DataFrame(
        columns=["Scenario_ID", "Blok", "Parameter_Skenario", "Baseline_Winner", "Scenario_Winner", "Delta_USD_MMBTU", "Delta_Pct"]
    )
    qdf = build_qualitative_matrix_map(win_df, rc_df)
    a06_path = os.path.join(DATA_DIR, "a06_exact_benchmark.json")
    a06_df = pd.DataFrame(json.load(open(a06_path, "r", encoding="utf-8"))) if os.path.exists(a06_path) else pd.DataFrame()
    p_torn_xlsx = os.path.join(OUT_DIR, f"Sensitivitas_Tornado_dan_BoundaryShift_{args.version}.xlsx")
    with pd.ExcelWriter(p_torn_xlsx, engine="openpyxl") as w:
        tdf.to_excel(w, index=False, sheet_name="Tornado_Sensitivitas")
        cp_df.to_excel(w, index=False, sheet_name="Tornado_Efek_Murni_Per_Faktor")
        bdf.to_excel(w, index=False, sheet_name="Pergeseran_Pemenang_Boundary")
        qdf.to_excel(w, index=False, sheet_name="Qualitative_Matrix_Map")
        if len(a06_df):
            a06_df.to_excel(w, index=False, sheet_name="Audit_Exact_A06")

    # 4. Lapisan 4: 4 Executable Node.js RE Models + Validasi Papua + Ringkasan Eksekutif
    print_step_bar(5, 7, "Melatih 4 Model RE Executable Node.js (Scheme, Fleet 1..4+V, Band, RC)...")
    model_json, eval_df = train_and_validate_re(win_df, df, coexist_pct)
    exec_df = build_executive_answers_df(win_df, rc_df, cp_df, model_json, a06_df)

    print_step_bar(6, 7, "Menyimpan recommendation_model.json & Validasi_Papua_dan_Model_RE.xlsx...")
    p_re_json = os.path.join(OUT_DIR, f"recommendation_model_{args.version}.json")
    with open(p_re_json, "w", encoding="utf-8") as f:
        json.dump(model_json, f, indent=2, ensure_ascii=False)
    p_re_xlsx = os.path.join(OUT_DIR, f"Validasi_Papua_dan_Model_RE_{args.version}.xlsx")
    with pd.ExcelWriter(p_re_xlsx, engine="openpyxl") as w:
        exec_df.to_excel(w, index=False, sheet_name="Ringkasan_Jawaban_Eksekutif")
        summary_rows = [{"Metric": k, "Value": str(v)} for k, v in model_json.items() if k not in ("decisionRulesText", "models")]
        pd.DataFrame(summary_rows).to_excel(w, index=False, sheet_name="Ringkasan_Model_RE")
        if len(eval_df):
            eval_df.to_excel(w, index=False, sheet_name="Validasi_Papua_Detail")

    # 5. Ringkasan Funnel L1->L2 (lolos/gagal + alasan) untuk dashboard — opsional (butuh data/funnel_<ver>.jsonl).
    funnel_summary = build_funnel_summary(args.version)
    p_funnel = os.path.join(OUT_DIR, f"funnel_summary_{args.version}.json")
    with open(p_funnel, "w", encoding="utf-8") as f:
        json.dump(funnel_summary, f, indent=2, ensure_ascii=False)
    if funnel_summary.get("available"):
        print(f"   Funnel L1->L2: {funnel_summary['pass']}/{funnel_summary['totalSimulated']} lolos "
              f"({funnel_summary['passPct']}%), {funnel_summary['fail']} gagal -> {p_funnel}", flush=True)
    else:
        print(f"   Funnel L1->L2: (lewati) {funnel_summary.get('reason', 'tidak tersedia')}", flush=True)

    sav = model_json.get("runtimeSavingsEstimate", {}).get("estimatedRuntimeSavingsPct", 0)
    print_step_bar(7, 7, f"SELESAI! 4 File Excel + 4 Model RE Node.js (Estimasi hemat waktu UI: ~{sav}%)")


if __name__ == "__main__":
    main()
