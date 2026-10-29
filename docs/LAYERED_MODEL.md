# Model Supply Chain LNG 3 Layer

Kode: `services/layered/`. API: `/api/layered/*`. Halaman: `/supplychain-layers`.
Tanda **[A]** = asumsi yang dapat diperbarui melalui tabel `LayeredSupplyChainConfig` (lihat `config` JSON). Nilai bawaan dipakai hanya untuk seed awal; saat run, model mengambil snapshot versi aktif dari database. Workbook Excel tidak dibaca oleh program ketika berjalan. Data cuaca Copernicus hanya diproses di backend.

Alur: **Layer 1** (site + RC + topologi hybrid) → **Layer 2** (cuaca, TOM, inventori, rute A*) → **Layer 3** (emisi, Monte Carlo, ranking, simulasi).
Tiap layer punya tombol sendiri; layer N otomatis menjalankan prasyaratnya. "Jalankan Semua" = 1→2→3.

## 0. Notasi umum

Faktor anuitas (CRF), r = 10 %, n = 20 th:

    CRF = r(1+r)^n / ((1+r)^n − 1) = 0,1 × 6,7275 / 5,7275 = 0,11746

Biaya tahunan = CAPEX × CRF + OPEX/th.
Contoh (kandidat #1 Layer 1): 373,5 M × 0,11746 + 41,85 M = **85,72 M USD/th** (LCOS 9,06 USD/MMBtu).

LCOS = Biaya tahunan / (Σ demand_BBTUD × 1000 × 365) [USD/MMBtu].
1 m³ LNG = 22,4 MMBtu **[A]**.

## 1. Layer 1

### 1.1 Klasifikasi site MS0–MS6
Fitur x = (W angin kn, Hs m, C arus kn, Tide m, log10(L/D)). Tiap level punya centroid c_k dari tabel Anda (J0..J4 / S1..S4).

    d_k = sqrt( Σ_i w_i · ((x_i − c_ki)/σ_i)² )      level = argmin d_k
    w = (1,2; 1,5; 0,8; 0,5; 1,0)   σ = (35; 5,7; 1,9; 4; 1,0)
    confidence = d_2nd / (d_1st + d_2nd)   (0,5 = ragu antar dua level)

Ini nearest-centroid berbobot (model ringan, deterministik) sehingga klik lokasi langsung menghasilkan level tanpa optimasi berat.
Faktor biaya per level (dari matriks): CAPEX jetty ×1,00/1,00/1,05/1,15/1,25/1,30/1,30; OPEX ×1,00/1,00/1,04/1,10/1,15/1,20/1,20.
Input site: Hs & angin P90 dari zona forecast terdekat (angin m/s → kn ×1,94384 **[A]**), kedalaman dari profil BATNAS (16 arah), tide 1,5 m & arus 0,5 kn default **[A]**.

### 1.2 Opsi akses terminal
- Trestle: `CAPEX = (L + 5·pile)·c_trestle·f_capex(S0–S4) + CAPEX_jetty`, c_trestle = 12.920 / 44.760 USD/m (Excel).
- Offshore pipeline + mooring: `CAPEX = pipa(L, E) + 22 M` **[A]**; kurva pipa dari Excel (interpolasi log-log).
- Dredging works: `CAPEX_dredge = L × lebar 120 m × max(D_req − 4, 0)/2 × 9 USD/m³` **[A]**; total CAPEX opsi dredging = `CAPEX_dredge + CAPEX_jetty`.
- OPEX dredging = `CAPEX_dredge × 4% × f_opex(site) + OPEX_marine_jetty`; OPEX marine dihitung sekali memakai anchor `3,07 M × (CAPEX_jetty_basis / 28,513 M)^0,6` dan faktor site. Pemisahan ini mencegah OPEX jetty dihitung dua kali.
- Titik impas L\* (bisection) dari `Annual_trestle(L) = Annual_offshore(L)`.
- Margin = 1 − L_perlu / L\*.

Contoh (MPP Jeranjang, MS2): L perlu 752 m, L\* 1.020 m → margin 0,262 → opsi terbaik dredging.

### 1.3 Konfigurasi terminal penerima RC-1..RC-4
| RC | Rantai |
|----|--------|
| RC-1 | LNGC – Jetty – Trestle – LNG Tank – Regas – ORF – Pipeline – User |
| RC-2 | FSRU – Jetty – Trestle – Regas(FSRU) – ORF – Pipeline – User |
| RC-3 | FSRU – Jetty – Offshore Pipeline – ORF – User |
| RC-4 | LNGC – Jetty – Offshore Pipeline – LNG Tank – Regas – ORF – User |

Biaya skala: `C = C_ref (Q/Q_ref)^α` (tank α=0,65; regas/ORF α=0,7; FSRU α=0,6). Dipilih RC dengan annual terendah yang layak (trestle > 8.000 m = tidak layak).
Demand m³/hari = BBTUD × 1000 / 22,4. Contoh 3,6 BBTUD → 160,7 m³/hari.

Untuk RC-2/RC-3, kapasitas FSRU penerima diseleksi terpisah dari kapasitas LNGC pengangkut:

    storage_req = max(7 × demand_m3_per_day, LNGC_capacity × loadFactor, 10.000 m³)
    asset layak ⇔ storage_asset ≥ storage_req ∧ sendout_asset ≥ demand_MMSCFd
    biaya own = CAPEX_2022 × (1+i)^(Y−2022) × CRF + OPEX_2022_per_day × 365 × (1+i)^(Y−2022)
    biaya charter = TC_base_2022_per_day × 365 × (1+i)^(Y−2022)

`Y` adalah `analysisYear` (default tahun berjalan), `i` adalah `inflationRate` (default 3%). Ukuran terminal menggunakan `storage_asset`; kapasitas LNGC hanya kendala agar satu muatan LNGC pada load factor model dapat diterima. Own dan charter dihitung sebagai alternatif, bukan dijumlahkan; opsi dengan total annual cost RC terendah dipilih. Biaya charter tidak memiliki vessel CAPEX atau owned OPEX tambahan. Ketika tidak ada benchmark yang memenuhi storage/sendout, konfigurasi FSRU dinyatakan tidak layak dan alasan ditampilkan; fallback generik hanya digunakan jika katalog benchmark kosong. `FSRU_V2` tidak memiliki draft numerik pada kolom yang dipetakan, sehingga draft 9 m tetap menjadi proxy screening dan UKC ditambahkan seperti biasa.

### 1.4 Topologi
Biaya kapal per klaster: `armada = ceil(siklus_hari / interval)`, `siklus = jarak/(v·24) + hari_pelabuhan·n`, BBM = f(v, draft) × jam, + port call 15.000 USD **[A]**.
Interval kirim maksimum 45 hari (kendala keselamatan stok).
- Point-to-point: satu kapal per titik.
- Milk-run: satu tur (permutasi urutan terbaik).
- Hub-and-spoke: kapal utama ke hub + feeder ke spoke.
- **Hybrid**: partisi himpunan titik ke klaster, tiap klaster dipilih mode & kapal terbaik:

      min Σ_C cost(C)  s.t. klaster saling lepas, ∪C = semua titik,
                           kapasitas kapal ≥ kargo, draft ≤ batas terminal, interval ≤ 45 hari

  Diselesaikan eksak dengan subset-DP (`dp[mask] = min dp[mask∖S] + cost(S)`), pruning bila cost(S) tak layak. Diuji = brute force.

Titik kritis: **CP1** klaster hybrid yang mengalahkan P2P (hemat 11,8 %: 96,68 M → 85,24 M), **CP2** trestle vs offshore, **CP3** draft kapal maksimum (batas trestle).

## 2. Layer 2

### 2.1 Rute: bidirectional A*
Grid BATNAS (max-pool, stride 6 ≈ 0,01°). Sel dengan kedalaman < draft + UKC (2 m) diblok. Pencarian maju dan mundur, berhenti saat `min f_forward ≥ μ` atau `min f_backward ≥ μ` (μ = biaya sambungan terbaik). Heuristik haversine (konsisten) → hasil sama dengan A* satu arah (diuji pada 60 grid acak). Kunci cache rute tidak bergantung arah.

### 2.2 VWRM — respons cuaca
Kecepatan efektif `v = v_nom · (1 − loss(Hs, angin, arah, draft))` (`weatherService.calcSpeedLoss`), forecast dimajukan sesuai waktu kapal:

    jam_aktual = Σ_segmen  jarak_i / v_i
Contoh: v_nom 13 kn, Hs 1,54 m, angin 11 kn → v = 11,51 kn (loss 11,5 %). Rute 1.445,6 NM: nominal 111,2 jam, aktual 126,2 jam (+15 jam).
Draft: bermuatan = draft kapal, ballast = 0,55 × draft **[A]**. 8 skenario forecast (P10..P90 waktu mulai).

### 2.3 TOM — Terminal Operability Model
Tiap tahap N (navigasi), M (mooring), T (transfer) punya batas operasi (Hs, angin, arus). Hs di terminal = Hs laut terbuka × faktor shelter eksposur (E1 0,25; E2 0,35; E3 0,5; E4 0,7) **[A]**.

    Op_s = P(Hs ≤ H_s ∧ W ≤ W_s)           Op_all = Op_N · Op_M · Op_T
    hari tunggu per kunjungan = (1 − Op_all)/Op_all × 0,5 hari **[A]**

### 2.4 Inventori dinamis (365 hari, seed tetap)
    I_t+1 = I_t − d + q_t·1[kedatangan t],  0 ≤ I ≤ tank
    service level = 1 − unmet / demand total
Penalti stockout 20 USD/MMBtu **[A]**; layak bila service level ≥ 0,98. Kedatangan tertunda sesuai delay cuaca dan hari tunggu TOM.

Annual L2 = kapal(+delay) + terminal + transship + penalti.

## 3. Layer 3
- Emisi: `CO2_kapal = BBM_ton × 3,114`; methane slip `= 0,2 % × kargo × 0,405 t/m³ × GWP 29,8`; regas 1,2 kg/MMBtu; embodied 0,35 kg/USD CAPEX **[A]**. Intensitas gCO2e/MJ = total / (MMBtu × 1055,06).
- Monte Carlo (n sampel, common random numbers antar kandidat): harga BBM tri(0,7;1;1,4), CAPEX tri(0,85;1;1,35), delay cuaca logU(0,6;1,8), opex lain N(1;0,05). Ranking utama = LCOS P50; `probBest` = fraksi sampel kandidat terbaik.
- SC0 (P2P) vs SC1 (hybrid Layer 1) vs SC2 (hybrid + cuaca/TOM/inventori).
  Contoh: SC0 96,68 M → SC1 85,24 M → SC2 85,79 M (uplift cuaca +0,05 %).
- Simulasi: kapal terpilih (biaya termurah), titik tiap ±0,5–10 NM dengan kecepatan aktual, nominal, draft, Hs, angin; di frontend dapat di-play.

## 4. Peran machine learning
ML tidak menggantikan optimasi. Model ringan hanya dipakai untuk mempercepat estimasi (klasifikasi site, tebakan awal). Kendala eksplisit tetap di optimizer: kapasitas kapal, demand, kompatibilitas draft/terminal, interval kirim, service level, batas trestle.

## 5. Empat tahap percepatan dan rollback
| Tahap | Isi | File | Rollback |
|---|---|---|---|
| 1 Instrumentasi | timer per tahap, counter, config (raster, titik, OD, skenario, kombinasi), baseline `data/layered/baselines` | `infra.js`, `index.js` (`saveBaseline`) | hapus pemanggilan profiler |
| 2 Cache | canonical key, single-flight, versi data (`DATA_VERSION`), hit/miss/joined | `infra.js` | `clearCaches()` / endpoint `cache/clear` |
| 3 Routing | MinHeap typed-array, reset array dengan generation stamp, worker pool terbatas (queue 256) | `gridRouter.js`, `workerPool.js`, `routing.js` | kembalikan `routing.js` ke pemanggilan A* langsung (`gridRouter.js` tetap dipakai) |
| 4 Forecast & optimizer | batch query forecast (1 query → tensor), cost matrix terpisah dari subset-DP + pruning | `forecast.js`, `optimizer.js` | — |

Hasil ukur (run penuh): dingin ±62 s (build raster BATNAS sekali, lalu cache disk), hangat ±1,6 s; cache `speed` 70.932 hit / 272 miss.
Tes: `node scripts/testLayered.js` (A* dua arah = referensi, pool terbatas, cache warm = cold, optimizer = brute force).
Catatan: GEBCO belum terbaca (HDF5 tidak didukung parser saat ini); BATNAS dipakai sebagai satu-satunya batimetri.

## 6. Mengubah parameter tanpa mengubah formula

Tabel Prisma `LayeredSupplyChainConfig` menyimpan satu JSON penuh untuk `SITE_LEVELS`, kurva pipa, faktor biaya trestle, asumsi, batas TOM, emisi, klasifikasi, operasional dan RC. Formula tetap di source code.

1. Terapkan schema: `npx prisma db push`.
2. Inisialisasi record awal sekali: `npm run seed:layered-config`. Seed bersifat insert-if-missing, tidak menimpa konfigurasi yang sudah diedit.
3. Seed workbook engineering yang dipetakan: `npm run seed:layered-engineering` dari backend (alias `npm run import:layered-engineering`); workbook hanya dibaca ketika perintah ini dijalankan, bukan ketika aplikasi menghitung.
4. Admin mengambil snapshot lewat `GET /api/layered/config`, mengedit JSON, lalu `PUT /api/layered/config` dengan `{ "config": { ... }, "expectedVersion": n }`; tersedia juga tab **Konfigurasi** pada halaman.
5. API memvalidasi struktur, menolak versi usang (optimistic concurrency), menaikkan `version`, dan mengosongkan cache. Run baru memakai versi terbaru. Run yang sudah dimulai mempertahankan snapshot konfigurasi awal agar satu kalkulasi tidak mencampur parameter.

Data yang dipetakan mencakup LNGC jetty bands T1–T6 (USD 8,18–86 juta), FSRU module classes S–XL (USD 14,20–53,15 juta), 12 titik kurva offshore, 5 titik onshore, unit trestle steel/concrete, faktor site S0–S4, serta anchor OPEX marine. Referensi aset FSRU, rincian jetty/mooring, matriks gabungan, dan revalidasi LNGC ikut tersimpan tetapi tidak semuanya dipakai langsung oleh formula.

Kualitas sumber berbeda: LNGC T6 berstatus hold/low confidence (basis IFI 2012), T1–T5 planning basis setara 2022; pipeline offshore basis 2023 dan onshore basis 2027; biaya concrete trestle hanya satu referensi dan mata uang/FX perlu diverifikasi. Anchor OPEX marine ber-confidence rendah dan mengecualikan dredging. Faktor S0–S4 adalah sensitivitas, bukan batas operasi atau keselamatan. Nilai uang belum otomatis dinormalisasi ke satu tahun harga. Jangan memakai output sebagai estimasi investasi final sebelum review scope, tahun harga, FX, pajak, contingency, dan validasi vendor/engineering.

Seed engineering mengimpor 39 kapal LNGC dari workbook `All Database Supply Chain.xlsx`: 28 primary/secondary/Indonesia-operating eligible untuk optimizer, sementara 11 legacy/technology comparator tersimpan tetapi dikecualikan. Data operasional kapasitas, kecepatan, charter harian, konsumsi voyage/ballast/berth, draft, dan CAPEX (untuk opsi own) mengalir ke tabel Prisma `Vessel` dan dipakai oleh Layer 1–3. Atribut GT/DWT/LPP/breadth ikut disimpan tetapi belum dipakai formula layered.

Pada seed v8, 204 referensi/snapshot workbook tersimpan di tabel Prisma `LNGEngineeringReference`: 39 LNGC, 16 benchmark FSRU, 83 parameter marine facility, dan 66 snapshot sheet engineering terpilih. Snapshot mencakup `All Database Supply Chain.xlsx`, `Jetty_Mooring_LNGc_FSRU_Site_Sensitivity_Final01.xlsx`, `Trestle Engine with Site Condition.xlsx`, `LNG_Marine_Facility_Master_Data.xlsx`, `FSRU_Site_Weather_Physical_Redesign_v21.xlsx`, dan `JETTY ENERGIS Bismillah.xlsx`. v8 juga mengaktifkan benchmark FSRU sebagai perbandingan biaya own/charter. Workbook v20 yang lebih lama tidak dipakai sebagai input aktif karena sudah disupersede Final01.

Enam belas benchmark aset FSRU dan item equipment regas/pump/metering tersimpan untuk audit, tetapi belum menjadi input formula biaya. Biaya FSRU terminal masih memakai asumsi generik `refCapexUSD` dan `tcUsdPerDayRef`; perlu keputusan desain yang membedakan biaya memiliki kapal, charter, OPEX operasi, dan biaya modul/site-side sebelum benchmark aset diaktifkan, agar CAPEX dan hire tidak terhitung ganda. Data mentah ORF/ORU workbook juga tidak otomatis dikonversi dari IDR ke USD; `OruCapex` yang sudah ada digunakan saat tersedia.

Setiap perubahan engineering wajib mencatat sumber, satuan, tahun harga, pemilik/reviewer, serta alasan. Eskalasi inflasi harus dilakukan satu kali saja. Jangan mengubah formula hanya untuk memaksa hasil cocok dengan workbook tanpa pemeriksaan asumsi dan satuan.
