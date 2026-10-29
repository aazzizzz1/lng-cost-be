# Supply Chain LNG 3 Layer — README

Rumus lengkap dan contoh hitung ada di [LAYERED_MODEL.md](./LAYERED_MODEL.md). Dokumen ini berisi cara pakai, arsitektur, validasi, keterbatasan, dan saran.

## 0. Integrasi ke supply chain lama (terbaru — berlaku di atas bagian lain)

3 layer kini adalah **mode tambahan di halaman `/supplychain` lama** (halaman `/supplychain-layers` dihapus). Mesin biaya tetap `supplychainEngine.js`; `services/supplychainLayers.js` mengorkestrasi dan `services/layered/*` menjadi sub-engine (site, RC, TOM, inventori, Layer 3).

- Endpoint: `POST /api/supplychain/layers/{1|2|3|all}` (body sama dengan `/supplychain/run`), `GET /api/supplychain/layers/catalog`.
- UI: di form run ada tombol **Layer 1, Layer 2, Layer 3, Semua Layer** di samping Run lama. Modal risiko yang dicentang dihormati (SC-CUSTOM).
- Layer 1 (screening, tanpa A* raster, ±detik): CP1 SC0/SC1/SC2 × milk-run/hub-spoke → hybrid; CP2 MS0–MS6 per lokasi (trestle vs pipa laut vs dredging, break-even); CP3 RC-1..RC-4 per level; matriks seluruh opsi SC×MS×RC (total = mesin − jetty/trestle kasar mesin + RC, menghindari double count) dan shortlist kapal.
- Layer 2: ulang hitung mesin dengan rute **bidirectional A\*** (BATNAS/GEBCO) + cuaca Copernicus, lalu TOM dan inventori dinamis (lebih lambat, ±puluhan detik).
- Layer 3: Monte Carlo, SC0 vs SC1 vs SC2, kapal terpilih termurah dan simulasi play (kecepatan aktual, draft, Hs, perlambatan). Forecast hanya di backend.
- Titik kritis = titik di mana pilihan optimum berubah (SC, level MS, RC) karena CAPEX/OPEX.
- Perbaikan bug legacy di jalur risiko engine (`legHoursCache`, `maxJettyM`, CAPEX jetty/trestle).
- Tes: `node scripts/testLayered.js`, smoke: `node scripts/smokeSupplyLayers.js [1|2|3]`, benchmark router: `node scripts/benchRouting.js`.

### Pembaruan terbaru

- **Topologi**: `topologyMode` = `point-to-point | milk-run | hub-spoke | hybrid` (hybrid = termurah per SC). Filter `siteLevels` (MS0–6) dan `receivingConfigs` (RC-1..4) membatasi matriks. Point-to-point dihitung di orkestrator (satu run per lokasi, lalu digabung); `/run` lama memetakan p2p/hybrid ke milk-run.
- **Infra per lokasi (peta)**: klik marker lokasi → pilih MS dan RC → "Terapkan & hitung ulang Layer 1". Dikirim sebagai `infraByLocation: { "<lokasi>": { level, rc } }`; Layer 1 mengembalikan `infraPlan`, dan Layer 2/3 memakai pilihan yang sama lewat `overrides`.
- **Layer 1 tanpa cuaca**: `weatherTimestamp` diabaikan di Layer 1 (nominal). Cuaca mulai Layer 2. (Sebelumnya cuaca ikut menyaring kapal dan bisa membuat shortlist kosong → HTTP 500 di Layer 3.)
- **Layer 3 tidak routing lagi**: rute dihitung sekali di Layer 2 dan disimpan di server (`layer2._routes`, tidak dikirim ke FE). Playback Layer 3 memakai rute itu. Layer 3 hanya keekonomian (Monte Carlo, LCOS, emisi, SC0/1/2).
- **Risiko cuaca di titik forecast 3 jam**: Layer 2 menghitung per leg `weatherRisk` (Hs/angin maks, peluang melewati batas Hs>4 m atau angin>40 kn, NM terpapar, titik terburuk) dengan forecast maju sesuai waktu kapal. Perlambatan sudah masuk ke biaya lewat Holtrop–Mennen; risiko keselamatan saat ini hanya dilaporkan (tidak otomatis memaksa reroute).
- **Bidirectional A\* vs A\***: hasil biaya identik (diuji), tetapi pada grid BATNAS terbuka dengan heuristik Euclid, A\* satu arah lebih cepat (±2,4× pada benchmark). Percepatan nyata berasal dari cache rute, dedup OD, dan worker pool, bukan dari arah pencarian.
- **Timeout / restart**: run pertama dengan pasangan lokasi baru memanggil A\* mesin lama tanpa cache (menit, melewati timeout FE 900 s). Run ulang yang sama ±5 detik. Restart disebabkan nodemon memantau file; `nodemon.json` kini mengabaikan `data/`, `scripts/`, cache.

## 1. Cara menjalankan

Backend (`lng-cost-be`):

    npm install
    npx prisma db push
    npm run seed:layered-config
    npm run seed:layered-engineering    # seed/upsert data LNG dan engineering ke Prisma
    node server.js            # atau perintah start yang biasa dipakai
    node scripts/testLayered.js   # tes validasi

Frontend (`lng-cost-fe`): jalankan seperti biasa, login sebagai **admin**, buka menu **Supplychain 3 Layer** (`/supplychain-layers`).

Prasyarat data: Postgres (lokasi, kapal, OruCapex, forecast cuaca), file BATNAS `.tif` seperti yang sudah dipakai `bathymetryService`.
Run pertama lambat (±1 menit) karena raster BATNAS dibangun dan disimpan di `data/layered/raster/`; run berikutnya ±2 detik.

### Sumber parameter dan pembaruan

Workbook Excel **tidak dibaca saat aplikasi berjalan**. Nilai hasil ekstraksi/perhitungan dari workbook disimpan sebagai konfigurasi JSON di tabel PostgreSQL `LayeredSupplyChainConfig` (kolom `config` bertipe JSON, `version` naik setiap update). Rumusnya tetap di source code; koefisien, tabel site, kurva biaya, asumsi, TOM, dan definisi RC dapat diedit tanpa mengubah rumus.

Seed awal menyalin nilai konfigurasi bawaan saat ini **hanya bila record belum ada**. Menjalankan seed ulang tidak menimpa perubahan database. Pembaruan bisa dilakukan:

- dari halaman admin **Supplychain 3 Layer → Konfigurasi**: muat JSON, edit, simpan;
- atau `PUT /api/layered/config` dengan body `{ "config": { ...konfigurasi lengkap... }, "expectedVersion": n }`.

Endpoint GET `/api/layered/config` dapat dipakai untuk mengambil snapshot terkini. API update hanya untuk admin, memvalidasi struktur/nilai minimum, mensyaratkan versi yang diedit (`expectedVersion`) untuk optimistic concurrency, menyimpan versi baru, lalu membersihkan cache. Jika versinya berubah, simpan ditolak dan admin perlu memuat ulang. Run yang sedang berlangsung tetap memakai snapshot konfigurasi awal; hasil baru harus dijalankan ulang. Tabel konfigurasi tidak mengimpor/mengeksekusi file Excel.

### Impor engineering terbaru dari folder proyek

Seed engineering membaca workbook hanya ketika perintah dijalankan. Sumber saat ini:

| Workbook | Dimodifikasi (UTC) | Data yang dipetakan |
|---|---:|---|
| `Jetty_Mooring_LNGc_FSRU_Site_Sensitivity_Final01.xlsx` | 2026-10-25 12:39 | band CAPEX jetty LNGC T1–T6; biaya modul FSRU S–XL; faktor site; anchor OPEX marine; rincian jetty/mooring; matriks gabungan; revalidasi LNGC |
| `All Database Supply Chain.xlsx` | 2026-10-25 10:03 | kurva pipa offshore/onshore; 16 benchmark aset FSRU |
| `Trestle Engine with Site Condition.xlsx` | 2026-09-21 08:30 | biaya unit trestle steel dan concrete |
| `LNG_Marine_Facility_Master_Data.xlsx` | sumber folder | 83 parameter fasilitas marine |
| `FSRU_Site_Weather_Physical_Redesign_v21.xlsx` | sumber folder | sheet redesign FSRU/site |
| `JETTY ENERGIS Bismillah.xlsx` | sumber folder | referensi jetty |

Terapkan schema dengan `npx prisma db push` (atau `npx prisma migrate deploy` untuk deployment bermigrasi), inisialisasi konfigurasi dengan `npm run seed:layered-config`, lalu jalankan `npm run seed:layered-engineering` dari `lng-cost-be`. Script gagal eksplisit bila workbook/sheet wajib hilang atau nilai input inti tidak valid. Import berulang melakukan upsert sehingga kapal/referensi tidak terduplikasi; setiap import berhasil menyimpan versi konfigurasi baru. Alias `npm run import:layered-engineering` tetap tersedia.

Schema menambahkan kolom `Vessel.eligibleForOptimization` dan tabel `LNGEngineeringReference` untuk provenance serta snapshot workbook. Pada konfigurasi **v8** tersimpan **204 record**: 39 LNGC, 16 benchmark FSRU, 83 parameter marine facility, dan 66 snapshot sheet engineering terpilih. v8 juga mengaktifkan benchmark FSRU sebagai kandidat own/charter di kalkulasi terminal. Workbook tidak dibaca saat kalkulasi berjalan. Workbook v20 yang lebih lama tidak dipakai sebagai input aktif karena sudah ada revisi Final01 yang lebih baru.

**Data aktif dalam perhitungan**:
- Dari 39 baris kapal di `All Database Supply Chain.xlsx#LNGC`, 28 kapal ber-tier primary/secondary/Indonesia-operating masuk ke tabel `Vessel` dan boleh dipilih optimizer. 11 baris legacy/technology comparator tetap tersimpan sebagai referensi tetapi `eligibleForOptimization = false`. Database berisi 48 kapal total, 37 eligible (termasuk 9 kapal lama yang tetap dipertahankan).
- Perhitungan kapal memakai kapasitas, kecepatan, charter harian, konsumsi voyage/ballast/berth, dan draft; CAPEX kapal digunakan bila mode kepemilikan dipilih. GT/DWT/LPP/breadth juga disimpan, tetapi belum dipakai formula layered.
- CAPEX jetty LNGC: T1–T6 = USD 8,18 / 9,11 / 10,00 / 17,99 / 28,14 / 86,00 juta; dipilih menurut kapasitas kapal.
- Biaya sisi/modul FSRU: S/M/L/XL = USD 14,20 / 19,80 / 34,12 / 53,15 juta; dipilih berdasarkan storage terminal. Ini bukan harga pembelian kapal FSRU.
- Kurva pipa offshore 12 titik dan onshore 5 titik; interpolasi digunakan dalam model.
- Biaya unit trestle hasil ekstraksi: steel sekitar USD 12.918/m (median n=2) dan concrete USD 44.755/m (turunan satu referensi).
- Faktor sensitivitas site S0–S4 dan anchor OPEX marine USD 3,07 juta/tahun pada CAPEX USD 28,513 juta dengan eksponen 0,6. Anchor ini ber-confidence rendah dan tidak mencakup dredging.

**Data FSRU yang sekarang aktif**: 16 benchmark aset FSRU dari `FSRU_V2` dipakai sebagai kandidat kapal penerima. Kandidat harus memenuhi `storageM3 >= max(7 × demandM3PerDay, LNGC_capacity × loadFactor, 10.000)` serta `sendoutMmscfd >= demandMmscfd`. Kapasitas LNGC hanya menjadi batas kecocokan untuk menerima satu muatan, bukan nilai storage yang dipakai untuk sizing terminal; ukuran storage terminal dan modul FSRU memakai kapasitas aset FSRU terpilih.

- Own: `CAPEX FSRU × CRF + totalOpexUsdDay × 365`.
- Charter: `tcBaseUsdDay × 365`, tanpa CAPEX kapal dan tanpa menambahkan OPEX owned.

Opsi dibandingkan sebagai total biaya RC tahunan dengan biaya fasilitas yang sama, lalu opsi termurah dipilih. Hasil Layer 1 mencantumkan aset, mode terpilih, komponen CAPEX/OPEX FSRU, dan total RC untuk kedua alternatif. Default mode `compare_own_and_charter` dapat diubah pada `ASSUMPTIONS.fsru.costMode` ke `own_only` atau `charter_only`. Nilai benchmark berbasis 2022 dinormalisasi dengan `biaya_tahun = biaya_2022 × (1 + inflationRate)^(analysisYear − 2022)`; default `analysisYear` adalah tahun berjalan dan `inflationRate` 3%/tahun. Nilai tersebut screening asumsi eskalasi, bukan indeks inflasi kontraktual. Kolom draft pada baris benchmark FSRU yang diimpor tidak berisi nilai numerik yang dapat dipakai, jadi model secara eksplisit memakai proxy draft 9 m untuk FSRU.

**Data yang sudah masuk Prisma tetapi belum dipakai langsung sebagai komponen biaya**: 83 parameter fasilitas marine; 66 snapshot sheet engineering; equipment ORF/ORU/regas/pump/metering; rincian jetty/mooring; matriks CAPEX gabungan; dan catatan revalidasi LNGC. ORF menggunakan `OruCapex` bila tersedia, tetapi data mentah workbook tidak otomatis dikonversi dari IDR ke USD.

**Batas validitas**: workbook mencampur basis harga dan tingkat confidence. T1–T5 memakai planning basis setara 2022; T6 berlandaskan IFI 2012 dan berstatus hold/low confidence. Kurva offshore berbasis 2023, kurva onshore 2027. Nilai diimpor sebagaimana sumbernya dan tidak otomatis diinflasikan ke satu tahun harga. Referensi concrete trestle n=1 dan currency/FX perlu diverifikasi. Faktor site adalah sensitivitas, bukan batas keselamatan/operabilitas. FSRU module cost screening tidak sama dengan biaya pembelian/charter kapal. Normalisasi tahun harga, scope, pajak, contingency, serta review engineering masih diperlukan sebelum keputusan investasi.

## 2. Cara memakai halaman

1. **Parameter**: Top-K kapal, hari forecast, sampel Monte Carlo, charter/beli, dan pilihan titik tujuan (kosong = semua plant non-Papua).
2. **Jalankan Layer 1** → klasifikasi site MS0–MS6, konfigurasi RC-1..RC-4, 3 titik kritis, strategi P2P / milk-run / hub-spoke / hybrid, shortlist kapal.
3. **Jalankan Layer 2** → memakai shortlist Layer 1, menambah rute A* dua arah, respons cuaca (VWRM), TOM, inventori dinamis. Jika Layer 1 belum dijalankan, otomatis dijalankan.
4. **Jalankan Layer 3** → emisi, Monte Carlo, ranking akhir, perbandingan SC0/SC1/SC2, simulasi kapal termurah.
5. **Jalankan Semua** = 1→2→3 sekali jalan.
6. **Panel Kondisi Site**: pilih lokasi (bisa isi override angin/Hs/tide/arus) untuk melihat kelas site dan perbandingan CAPEX trestle vs offshore pipeline vs dredging.
7. **Simulasi (tab Layer 3)**: pilih lintasan, tekan Play. Kecepatan aktual, nominal, perlambatan, draft, Hs, angin tampil per titik. Data forecast mentah tidak dikirim ke browser.
8. Tab **Metrik** menampilkan waktu per tahap dan statistik cache; tab **Rumus** menampilkan dokumen rumus.

Perubahan parameter akan mereset run sehingga layer dihitung ulang.

## 3. API

Semua di bawah `/api/layered`:

| Method | Path | Fungsi |
|---|---|---|
| GET | `/catalog` | lokasi, kapal, level site, definisi RC, batas TOM |
| POST | `/site-critical` | `{locationId, overrides?}` → kelas site + titik kritis (LNGC & FSRU) |
| GET | `/config` | snapshot parameter konfigurasi tersimpan dan nomor versi |
| PUT | `/config` | mengganti seluruh JSON konfigurasi (admin saja; validasi + versi baru) |
| POST | `/layer1` `/layer2` `/layer3` | `{runId?, topK, forecastDays, ownership, stopIds, mcSamples, ...}` |
| POST | `/run-all` | menjalankan ketiganya |
| GET | `/metrics` | cache, baseline |
| POST | `/cache/clear` | kosongkan cache |
| GET | `/docs` | isi LAYERED_MODEL.md |

Parameter tambahan (di body): `demands {id: BBTUD}`, `vesselNames`, `fuelUsdPerTon`, `overrides`, `rasterStride`, `heatingValue`, `forecastEnd`, `analysisYear` (default tahun berjalan), `inflationRate` (default 0,03/tahun), `saveBaseline: true` (menyimpan metrik ke `data/layered/baselines`). Mode default FSRU `compare_own_and_charter` dapat diubah oleh admin melalui `ASSUMPTIONS.fsru.costMode`.

## 4. Arsitektur

    services/layered/
      siteData.js     konstanta, tabel MS0–MS6, RC-1..RC-4, asumsi [A]
      configStore.js  validasi, load snapshot, update versi konfigurasi DB
      siteModel.js    klasifikasi site, opsi akses, titik impas, titik kritis
      siteGeo.js      profil kedalaman BATNAS, Hs/angin P90 dari forecast
      terminalModel.js evaluasi RC (jetty, trestle/pipa, tank, regas/FSRU, ORF)
      shipping.js     biaya kapal (armada, siklus, BBM, port, charter/beli)
      optimizer.js    partisi himpunan (subset-DP) + pruning
      layer1/2/3.js   logika tiap layer
      routing.js, gridRouter.js, routeWorker.js, workerPool.js   A* dua arah + worker pool
      forecast.js     tensor forecast (1 query), backend saja
      infra.js        profiler (Stage 1), cache + single-flight (Stage 2)
      index.js        orkestrasi, penyimpanan run di server, baseline

Empat tahap percepatan: (1) instrumentasi, (2) cache/dedup, (3) routing & worker pool, (4) forecast batch & optimizer — rincian dan cara rollback ada di LAYERED_MODEL.md bagian 5.

## 5. Ringkasan rumus

(Detail dan contoh angka: LAYERED_MODEL.md.)

- Biaya tahunan `= CAPEX·CRF + OPEX`, `CRF = r(1+r)^n/((1+r)^n−1)`; r=10 %, n=20 → 0,11746.
- LCOS `= biaya tahunan / (Σ BBTUD·1000·365)`.
- Site: nearest-centroid berbobot pada (angin, Hs, arus, tide, log10 L/D).
- Trestle vs offshore: titik impas L\* dari `Annual_trestle(L) = Annual_offshore(L)`.
- Hybrid: `min Σ_C cost(C)`, klaster saling lepas dan menutup semua titik; dipecahkan eksak dengan `dp[mask] = min dp[mask∖S] + cost(S)`.
- Kecepatan efektif: `v = v_nom·(1 − loss(Hs, angin, draft))`.
- TOM: `Op = Op_N·Op_M·Op_T`; tunggu `= (1−Op)/Op·0,5` hari.
- Inventori: `I(t+1) = I(t) − d + q·1[kedatangan]`, service level ≥ 0,98.
- Monte Carlo: sampel BBM, CAPEX, delay cuaca, opex; ranking P50 LCOS.

## 6. Apakah solusinya sudah benar? (penilaian jujur)

**Sudah terverifikasi**
- A* dua arah menghasilkan biaya sama dengan A* satu arah pada 60 grid acak.
- Optimizer subset-DP sama dengan brute force.
- Cache dingin dan hangat memberi keluaran sama; worker pool membatasi thread dan antrian.
- Pipeline 1→2→3 berjalan end-to-end pada data nyata proyek; semua rute dari Bontang ke 8 plant ditemukan (540–867 NM).
- Frontend lolos build; forecast tidak ditampilkan di browser.

**Belum / tidak bisa dianggap valid, perlu diketahui**
1. **Banyak biaya adalah asumsi [A]**: jetty, tank, regas, ORF, FSRU, dredging, mooring, port call, harga BBM 650 USD/ton, penalti stockout 20 USD/MMBtu, faktor shelter, tide 1,5 m dan arus 0,5 kn default. Hasil angka absolut (mis. 85 M USD/tahun) belum boleh dipakai sebagai keputusan investasi sebelum diganti data proyek/vendor.
2. **Forecast 30 hari dipakai mewakili setahun.** Cuaca musiman (monsun) tidak tercakup, sehingga uplift cuaca (hanya +0,05 %) dan operabilitas TOM (≈100 %) kemungkinan **terlalu optimistis**. Ini temuan paling penting.
3. **Faktor shelter Hs (E1 0,25 … E4 0,7)** hasil kalibrasi kasar saya, bukan model gelombang nyata; ini mengendalikan TOM dan lama tunggu.
4. **Satuan angin forecast** diasumsikan m/s lalu dikonversi ke kn; perlu dikonfirmasi dengan sumber data.
5. **GEBCO belum terbaca**; hanya BATNAS. Raster max-pool (≈0,6 NM) konservatif untuk draft, tetapi bisa memblok kanal sempit dan titik pantai di-snap ke perairan utama.
6. **"Model" klasifikasi site adalah nearest-centroid**, bukan machine learning terlatih. Itu sesuai prinsip bahwa optimasi tetap matematis, tetapi belum ada model ML untuk estimasi waktu/konsumsi/risiko. Kendala eksplisit (kapasitas, demand, draft, interval, service level) berada di optimizer.
7. **Layer 1 memakai jarak ×1,25 (circuity)**, bukan rute A*; ranking Layer 1 bisa bergeser di Layer 2 (rute nyata).
8. **Tes validitas rute dilakukan pada grid sintetis**, bukan dibandingkan dengan raster BATNAS asli. Stage 4 (batch Copernicus, solver tambahan) belum dibangun karena profil menunjukkan bukan bottleneck.
9. Demand default 2,0 BBTUD bila tidak ada data OruCapex; Papua dikeluarkan dari titik default.
10. Hasil playback memakai sampel ≤600 titik per lintasan (cukup untuk visual, bukan resolusi navigasi).

Kesimpulan: **struktur, logika, dan optimasi sudah benar secara komputasi dan teruji**; **angka biaya dan cuaca belum tervalidasi secara engineering** dan harus dikalibrasi sebelum dipakai untuk keputusan.

## 7. Saran lanjutan (urut prioritas)

1. Pakai forecast/hindcast **multi-musim** (mis. 12 bulan atau klimatologi Copernicus per bulan) untuk Layer 2 agar TOM dan delay mewakili setahun.
2. Ganti semua [A] dengan data proyek/vendor, simpan sebagai tabel konfigurasi di DB dengan versi (`DATA_VERSION`).
3. Kalibrasi shelter dan batas TOM dengan data mooring analysis / operability lapangan atau model gelombang nearshore.
4. Validasi rute A* terhadap rute pelayaran nyata/AIS dan bandingkan dengan routing lama (`spatialRouteService`) pada raster asli.
5. Tambahkan parser GEBCO (NetCDF4/HDF5, mis. via Python/GDAL) sebagai pembanding BATNAS.
6. Gunakan Layer 2 untuk mengganti circuity Layer 1 (iterasi dua langkah) bila ranking sering berubah.
7. ML opsional: surrogate untuk speed-loss/konsumsi BBM atau risiko tunggu, dilatih dari hasil VWRM, dipakai hanya sebagai estimator; keputusan tetap lewat optimizer berkendala.
8. Tahap 4 jika kombinasi bertambah (>15 titik): pruning/branch-and-bound atau solver MILP; uji batch Copernicus bila API mendukung.
9. Uji beban dan sensitivitas (tornado) atas parameter [A] untuk melihat mana yang paling mengubah ranking kapal.
10. Tambah tes regresi baseline otomatis (bandingkan `data/layered/baselines` antar versi).

## 8. Pemecahan masalah

- *Run pertama lama*: normal (raster BATNAS); cek `data/layered/raster/`.
- *Rute fallback / tidak ditemukan*: lihat `fallbackSegments` pada hasil VWRM; naikkan `rasterStride` lebih kecil atau kurangi UKC.
- *Hasil tidak berubah setelah edit data*: tekan "Bersihkan cache" atau naikkan `DATA_VERSION`.
- *Tidak ada forecast*: pastikan tabel forecast terisi; backend akan memakai tanpa cuaca bila kosong.
- *Config belum diinisialisasi*: jalankan `npx prisma db push`, lalu `npm run seed:layered-config`.
- *Config API menolak perubahan*: ambil JSON terbaru dari GET `/api/layered/config`, edit JSON lengkap (bukan patch sebagian), lalu kirim ulang; gunakan versi terbaru bila terjadi update bersamaan.

## 9. Data referensi CAPEX di Prisma (ORU, ORF, pipa, konversi FSRU)

Tabel baru (migrasi `20261101000000_...` dan `20261102000000_add_regas_module_lngc_param`), diisi oleh `npm run import:supplychain-db` (`scripts/importSupplyChainDatabase.js`, idempotent). Excel hanya dibaca saat import; runtime hanya membaca PostgreSQL. **Urutan import**: `node scripts/importLayeredEngineeringData.js` (Vessel, FSRU_V2, konfigurasi, 13 sheet mentah ke `LNGEngineeringReference`) lalu `npm run import:supplychain-db`.

Tambahan: `OruCapex` (tabel lama yang dipakai engine legacy `getDynamicOruCapex`) kini juga berisi 20 baris tahun 2025 (`province=IKK100`, kolom baru `capexIdr`, `basisNote`) dari sheet ORU; total 31 baris. `RegasModuleSpec` (C1A/C1B/C2: pompa, vaporizer, genset, CAPEX regas & metering) dan `LngcOperatingParam` (39 kapal: daya mesin, AE, GHG TtW, slip, MBL, dll.) berasal dari sheet *Regas dan Pump*, *Metering ORF*, dan *LNGC*.

Pemakaian di logika: ORU/ORF/konversi FSRU → CAPEX RC (Layer 1/2); `LngcOperatingParam.ttwGhgGco2ePerMj × LCV` → faktor emisi kapal di Layer 3 (fallback ke konstanta bila kapal tidak ada). `RegasModuleSpec` baru tersimpan, belum dipakai rumus.

**Koreksi**: ORU SENA sudah memuat modul metering ORF (C1A: regas 96,99 M + metering 19,07 M = 116,06 M), sehingga ORU dan ORF **tidak dijumlahkan** lagi (versi sebelumnya double count). FSRU_V2 dan LNGC sebenarnya sudah ada di Prisma (`config.fsruAssets`, `Vessel`) dari importer awal.

Tabel lama (dijelaskan sebelumnya):

| Tabel | Isi | Basis |
|---|---|---|
| `CapexCurvePoint` (`ORU_RESET`, `ORU_PLANT`, `ORF`, `OFFSHORE_PIPE`, `ONSHORE_PIPE`; seri `primary`/`alt`/`outlier`) | kurva x→y | ORU/ORF IDR 2025 (IKK 100%), offshore USD/m-inch 2023, onshore USD/inch 2027 |
| `OruModuleCombo` | 13 kombinasi modul ORU SENA (C1A, C1B, C2, ½ modul), vaporizer, pompa, kW, CAPEX | IDR 2025 |
| `FsruConversionOption` | 21 opsi konversi LNGC→FSRU + kolom regresi linear/poly2/poly3/terpisah | IDR 2025 |

Skrip seed juga menyinkronkan kurva pipa ke `LayeredSupplyChainConfig` (versi config naik 1).

**Rumus**
- ORU (sudah termasuk metering ORF) (USD) = CAPEX_ORU / `idrPerUsd` × (1+i)^max(0, tahunAnalisis−2025). Tidak ada penskalaan IKK karena data sudah IKK 100%.
- Pemilihan opsi: ambil opsi **termurah dengan kapasitas ≥ demand** (kendala kapasitas eksplisit; data tidak monoton, mis. 4,1 MMSCFD lebih murah dari 2,2). Di atas rentang data: C = C_maks × (Q/Q_maks)^0,6.
- Demand MMSCFD = BBTUD × 1000 / heatingValue (default 1050 BTU/scf).
- Pipa offshore = harga(L km, interpolasi log-log) × L(m) × diameter(in). Pipa onshore = harga(L m) × diameter(in) × L(m). Contoh 6" × 10 km = 37,8356 × 6 × 10.000 = USD 2,27 juta.
- Konversi FSRU (dipakai pada mode *own* bila tidak ada FSRU benchmark yang cocok): bebas → regresi linear; user memilih 1–2 kapal → polinomial derajat 2; interpolasi linear antar baris, di luar rentang pangkat 0,6.
- Contoh: demand 5 MMSCFD → ORU `1x 1/2 C2` (6,84 MMSCFD) Rp93,25 M ≈ USD 5,83 juta (kurs 16.000, 2025; sudah termasuk metering).

**Asumsi yang perlu dikonfirmasi**: kurs `idrPerUsd` default 16.000 (bisa dikirim di body request); ORU sudah mencakup ORF (tidak dijumlahkan); jalur legacy dan layered memperlakukan IKK berbeda (legacy memakai rasio IKK, layered tidak karena data IKK 100%); seri ORF utama = kolom *Total CAPEX* (13 titik), tabel ke-3 disimpan sebagai `outlier` dan tidak dipakai; pipa onshore 2027 dan offshore 2023 belum disamakan tahun basisnya.
