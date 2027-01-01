# Supply Chain LNG 3 Layer — README

## Update 1 Januari 2027

Versi Layer 2: **v20** (v17 + BOG sepanjang siklus seperti Layer 1 + gagal bila tangki kapal habis + 100 rancangan di benchmark, no. 9–12). Belum dicoba dengan database, dan tes otomatis belum dijalankan. Pemeriksaan sejauh ini memakai simulasi buatan. Hasil Layer 2 dan benchmark sebelum v20 tidak bisa dibandingkan dengan versi ini.

### Yang dikerjakan dan tempat mengeceknya

| No | Perubahan | Cek di aplikasi | Cek di kode |
|---|---|---|---|
| 1 | Grafik muatan LNGC Layer 1, satu siklus perjalanan | Hasil Layer 1, bagian "Muatan LNGC (m³) per siklus" | `lng-cost-fe/src/Pages/Supplychain/layer1/` |
| 2 | Grafik muatan LNGC Layer 2 per 3 jam, termasuk penguapan saat kapal diam | Layer 2, kartu 4, kolom kanan | [cargoLedger.js](../services/layered/tom/cargoLedger.js) |
| 3 | Waktu armada dibagi: berlayar, operasi sandar, idle cuaca, idle operasional, perawatan | Layer 2, kartu 4, batang paling atas | [idleLedger.js](../services/layered/tom/idleLedger.js) baris 55 |
| 4 | Idle dirinci per kejadian: kapal, tempat, waktu, penyebab, LNG menguap, BBM, USD | Layer 2, kartu 5 | [idleLedger.js](../services/layered/tom/idleLedger.js) baris 11 |
| 5 | Kerugian blackout rendah, moderat, tinggi per lokasi | Layer 2, kartu "Kerugian blackout" | [layer2Cost.js](../services/layered/tom/layer2Cost.js) baris 63 |
| 6 | Harga proksi 31,52 / 39,04 / 52,64 USD/MMBtu, terpisah dari harga BBM kapal | Form run, langkah Demand, bagian Layer 2, "Harga proksi kerugian blackout" | [layer2Cost.js](../services/layered/tom/layer2Cost.js) baris 27 |
| 7 | Service level kosong ditulis "tidak tersedia", bukan 100% | Lokasi tanpa demand di Layer 1, Layer 2, dan Excel | [horizonSimulator.js](../services/layered/tom/horizonSimulator.js) baris 50 dan 61 |
| 8 | Kolom jam blackout di benchmark diperbaiki (dulu berisi jam gangguan cuaca) | Hasil benchmark baru | [benchmarkOne.js](../scripts/benchmarkOne.js) |
| 9 | BOR kapal yang kosong memakai 0,15%/hari untuk semua ukuran, sama dengan Layer 1 | Asumsi hasil Layer 2 | [boilOff.js](../services/layered/tom/boilOff.js) |
| 10 | LNG menguap dihitung sepanjang siklus: berlayar bermuatan, berlayar kosong, muat, bongkar, antre, menunggu | Layer 2, kartu 4, grafik muatan | [fleetOps.js](../services/layered/tom/fleetOps.js) |
| 11 | Kapal gagal bila tangkinya habis menguap sampai 0% | Alasan gagal di Layer 2, kode `L2-VESSEL-TANK-EMPTY` | [layerComparison.js](../services/layered/tom/layerComparison.js) |
| 12 | Benchmark menguji 100 rancangan termurah Layer 1 (dulu 20 per skenario risiko) dan menambah tahun cuaca 2008. Hub-spoke dibedakan per kapal induk, hub, dan feeder (dulu satu rancangan per kapal induk). Aplikasi tetap 20 | `npm run bench:l1:hs8` untuk hub-spoke 8 lokasi saja, `npm run bench:l1` untuk semua | [benchmarkSweep.js](../scripts/benchmarkSweep.js), opsi `--top=` dan `--years=` |

Rumus dan aturan: [LAYER2_LOGIKA.md](./LAYER2_LOGIKA.md) bagian 5, 6, dan 10.

### Referensi dan letak angkanya

Halaman sumber dibuka pada 1 Januari 2027 dan isinya ditemukan di letak yang ditulis. "PDF" adalah nomor halaman di pembaca PDF. Pengecualian ditulis di bagian "Batas pembuktian".

**A. Jurnal dan standar**

| Dipakai untuk | Isi sumber | Sumber dan letak | Sudah ada di Layer 1? |
|---|---|---|---|
| LNG menguap = kapasitas × laju (BOR) × hari | Rumus BOR; 0,10–0,15%/hari bermuatan, 0,06–0,10%/hari ballast | [Dobrota dkk. 2013, Transactions on Maritime Science 2(2)](https://hrcak.srce.hr/file/161548), hal. 97, rumus (1). DOI 10.7225/toms.v02.n02.001 | Ya: Cap × BOR × RTD |
| Kisaran BOR yang sama | 0,10–0,15% bermuatan, 0,06–0,10% ballast | [Peruško dkk. 2023, J. Mar. Sci. Eng. 11(10):1980](https://www.mdpi.com/2077-1312/11/10/1980), bagian 1, paragraf 3 | Ya: bawaan 0,15% |
| BOR kapal besar modern | Laju maksimum 0,07%/hari | [Balcombe dkk. 2022, Environ. Sci. Technol. 56(13)](https://pmc.ncbi.nlm.nih.gov/articles/PMC9261184), bagian 2.1. DOI 10.1021/acs.est.2c01383 | Ya: katalog 174.000 m³ = 0,07% |
| Pembanding: uap saat muat dan bongkar (tidak dipakai model) | Uap yang terdesak dikembalikan lewat jalur uap balik | Dobrota dkk. 2013, hal. 96 | Tidak: Layer 1 menghitung BOG selama seluruh RTD, dan Layer 2 mengikutinya |
| Batas isi tangki 98% | Batas isi bawaan 98% | [IMO IGC Code, MSC.370(93) (PDF)](https://wwwcdn.imo.org/localresources/en/KnowledgeCentre/IndexofIMOResolutions/MSCResolutions/MSC.370(93).pdf), pasal 15.3, PDF 136 | Ya: `filling_pct` 0,98 |
| Uap berlebih tidak dibuang ke udara | Pembuangan untuk menjaga tekanan dilarang, kecuali darurat | IGC Code, pasal 7.1.3, PDF 108 | Ya: kelebihan BOG ke GCU |
| Uap LNG dipakai sebagai bahan bakar | Muatan sebagai bahan bakar | IGC Code, bab 16, PDF 137; [IMO Fourth GHG Study 2020 (PDF)](https://ghgsmart.imo.org/wp-content/uploads/2023/05/Fourth-IMO-GHG-Study-2020-Full-report-and-annexes_compressed.pdf), PDF 118 | Ya: BOG dipakai dulu, kurangnya dari LNG atau MDO |
| Waktu kapal dipisah: berlayar, sandar, menunggu | Fase operasi: sandar, lego jangkar, manuver, berlayar | IMO Fourth GHG Study 2020, tabel 16, hal. 66 (PDF 94) | Sebagian: bermuatan, ballast, sandar. Menunggu baru di Layer 2 |
| Kapal tetap memakai bahan bakar saat menunggu | Daya mesin bantu dan boiler saat sandar dan lego jangkar | IMO Fourth GHG Study 2020, tabel 17, hal. 68 (PDF 96) | Hanya saat sandar |
| Idle operasional karena tangki penuh atau dermaga dipakai | Penjadwalan LNG dengan batas persediaan dan dermaga | [Halvorsen-Weare & Fagerholt 2013, Ann. Oper. Res. 203](https://doi.org/10.1007/s10479-010-0794-y), hal. 167–168 | Tidak |
| Konsep nilai kerugian listrik padam untuk NTB | VoLL Lombok dan Sumbawa-Bima; biaya padam Rp37,57 miliar untuk 2021–2023 | [Suwargono & Garniwa 2024, IJECBE 2(2)](https://ijecbe.ui.ac.id/go/article/view/48), definisi PDF 2, biaya hal. 148 (PDF 8). DOI 10.62146/ijecbe.v2i2.48 | Tidak |

**B. Laporan teknis, pendukung**

| Dipakai untuk | Isi sumber | Sumber dan letak |
|---|---|---|
| BOR lebih tinggi pada kapal kecil | 0,1–0,15%/hari untuk LNGC besar, 0,2–0,6%/hari untuk LNGC kecil | [CE Delft 2025 (PDF)](https://ce.nl/wp-content/uploads/2026/02/CE_Delft_240546_LNG_boil-off_gas_at_berth_Def.pdf), hal. 17 |
| LNG tetap menguap saat kapal diam | Tangki 10.000 m³, 0,15% = 15 m³/hari, berapa pun isinya | CE Delft 2025, hal. 14 |
| Menunggu lama menambah kehilangan BOG | Peringatan risiko untuk LNGC yang menunggu lama | [Steamship Mutual RA 144 (PDF)](https://www.steamshipmutual.com/sites/default/files/medialibrary/files/144%20-%20LNG%20Carriers%20%20Excessive%20Boil%20Off%20Gas%20%28BOG%29%20Exposure.pdf), hal. 1 |
| Blackout dinilai dari biaya genset diesel pengganti | Dua cara menilai energi tak terlayani: biaya per kWh, atau genset diesel cadangan | [SEforALL, OnSSET 2025 (PDF)](https://www.seforall.org/system/files/2025-12/GridReliaiblityOnSSETWhiteReport.pdf), PDF 7, 9, dan 10 |
| Pembanding nilai listrik padam | Indonesia USD 3,52/kWh | [Ember 2025 (PDF)](https://ember-energy.org/app/uploads/2025/10/ASEANs-low-carbon-future-flows-through-smart-grids-PDF.pdf), hal. 4 (PDF 5) |
| Pembanding BOR di pelabuhan | 25% dari laju bermuatan | [Hellenic Shipping News, mengutip Platts](https://www.hellenicshippingnews.com/platts-clarifies-boil-off-rates-used-for-lng-freight-route-cost-calculations/) |

**C. Harga proksi blackout 31,52 / 39,04 / 52,64 USD/MMBtu**

Sumber angkanya adalah **data harga HSD industri 2025–2026 milik tim**, dikalikan inflasi 3% per tahun selama 2 tahun (× 1,03²) dengan kurs Rp17.500/USD. Angka ini tidak berasal dari jurnal dan tidak ada di Layer 1. Ditetapkan sebagai nilai bawaan pada 1 Januari 2027.

| Nilai | Sebelum inflasi | × 1,03² | Hasil periksa |
|---|---|---|---|
| Rendah | 29,71 | 31,52 | Cocok dengan tabel Januari–Agustus 2026 |
| Moderat | 36,80 | 39,04 | Hitungannya benar. Angka 36,80 perlu lampiran data 2025, karena tabel 2026 saja menghasilkan 36,05–36,29 |
| Tinggi | 49,62 | 52,64 | Cocok dengan tabel Januari–Agustus 2026 |

Pembanding dari luar, bukan asal angkanya:

- Harga B40 industri: [Rp30.550/liter, 15–30 April 2026](https://industri.kontan.co.id/news/harga-solar-industri-b40-naik-jadi-rp-30550-per-liter-ini-penjelasan-pertamina) dan [Rp23,05 juta/kiloliter tanpa pajak, 15–31 Maret 2026](https://industri.kontan.co.id/news/pertamina-patra-niaga-sesuaikan-harga-bbm-industri-marine-berlaku-1531-maret-2026) (Kontan).
- Nilai kalor solar dan biodiesel: [AFDC](https://afdc.energy.gov/fuels/properties.html), baris "Energy Content (higher heating value)".
- B50 sejak 1 Juli 2026: Kepmen ESDM 257.K/EK.01/MEM.E/2026, lewat [Kontan](https://industri.kontan.co.id/news/bahlil-resmi-terbitkan-kepmen-soal-b50-yang-berlaku-1-juli-begini-poin-pentingnya).

**Jangan tertukar dengan BBM kapal.** BBM kapal memakai MDO 1.198 USD/ton dan LNG 656 USD/ton dari Layer 1. Harga proksi hanya dipakai untuk energi pembangkit yang tidak terlayani.

**Batas pembuktian**

- Tabel nilai VoLL per pelanggan di jurnal IJECBE berupa gambar, jadi belum terbaca. Cek manual tabel 5, 6, dan 11.
- Pembagian "idle cuaca" dan "idle operasional" adalah definisi kita. Standar terkait (ISO 29400, DNV-ST-N001) berbayar dan belum dibuka.
- Kontan, Hellenic, dan Steamship Mutual adalah media atau sumber industri, bukan jurnal.

### Yang sudah ada di Layer 1 dan yang baru di Layer 2

Mesin Layer 1 ada di [marineFuelEngineService.js](../services/marineFuelEngineService.js). Isinya sama dengan kode referensi dan tidak diubah.

| Hal | Layer 1 | Layer 2 |
|---|---|---|
| LNG menguap | Kapasitas × BOR × satu RTD penuh, termasuk waktu sandar | Aturan yang sama, per jam, ditambah waktu cuaca buruk, antre, dan menunggu. Tangki habis 0% = kapal gagal |
| BOR | Per kapal dari katalog 39 LNGC: 24 kapal kecil dari rumus ukuran, 15 lainnya dari data kapal atau nilai desain tangki | Data kapal yang sama. Bila kosong, `bog_pct` atau 0,15%/hari, sama dengan Layer 1 |
| Bahan bakar | BOG dipakai dulu, kurangnya LNG atau MDO, lebihnya ke GCU, ditambah pilot MDO | Untuk biaya idle: BBM yang belum tertutup BOG |
| Nilai kalor | GIIGNL dan ISO 6976:2016, [lngEnergyHelper.js](../utils/lngEnergyHelper.js) | Sama |
| Cuaca, antre, dan waktu tunggu | Tidak ada | Ada, per 3 jam dan per kejadian |
| Blackout dan kerugiannya | Tidak ada | Ada, tiga harga proksi |

**BOG Layer 2 disamakan dengan Layer 1 (v19).** BOG memakai laju penuh di semua fase, termasuk berlayar kosong, muat, dan bongkar. Jurnal di tabel A memberi laju ballast yang lebih rendah (0,06–0,10%/hari), jadi perhitungan ini konservatif. Kapal tanpa data BOR memakai 0,15%/hari untuk semua ukuran. BOR di katalog tidak berubah: 24 kapal kecil tetap memakai `MIN(0,6; 0,3 × (5.000 ÷ kapasitas)^(1/3))` dari [Excel sumber](../data/All%20Database%20Supply%20Chain.xlsx), sheet `LNGC` kolom N dan `Parameter_LNGC` sel K24:L27. Nilai acuannya, 0,3%/hari untuk kapal 5.000 m³, berasal dari [Kim dkk. 2019, J. Mar. Sci. Eng. 7(5):130](https://www.mdpi.com/2077-1312/7/5/130), tabel 2; penskalaan menurut ukuran adalah turunan di Excel, bukan rumus dari jurnal itu. Kode: [boilOff.js](../services/layered/tom/boilOff.js) dan [fleetOps.js](../services/layered/tom/fleetOps.js).

### Yang perlu dicek

1. **Lampiran harga moderat.** Simpan data 2025 yang menghasilkan 36,80 supaya 39,04 bisa ditelusuri saat ditanya.
2. **BOR di pelabuhan.** Model memakai laju penuh seperti Layer 1; Platts memakai 25%. Uji dengan `port_bor_factor` 0,25.
3. **Biaya untuk Layer 3 bisa naik**, karena penalti blackout berubah dari 20 menjadi 39,04 USD/MMBtu.
4. **Asumsi BOR.** Bila nama kapal muncul di asumsi, isi `borPctDay` dari data pembuat kapal.

### Tes yang perlu dijalankan

```
cd lng-cost-be
node --test tests/layer2Losses.test.js tests/cargoLedger.test.js tests/layer2RoutesAndDemand.test.js
cd ../lng-cost-fe
npx react-scripts test --watchAll=false src/Pages/Supplychain/layer1 src/Pages/Supplychain/layer2
```

## Cara pakai dan arsitektur

Rumus lengkap dan contoh hitung ada di [LAYERED_MODEL.md](./LAYERED_MODEL.md). Dokumen ini berisi cara pakai, arsitektur, validasi, keterbatasan, dan saran.

Laporan sementara [status dan perbandingan Layer 1–2](./Laporan_Status_LNG_Layer_1_2_Revisi.pdf) membandingkan sistem dengan Marine Facilities Design Basis Rev B2 yang diperiksa, dan membedakan implementasi dari pekerjaan yang belum selesai. Laporan ini bukan desain final atau izin operasi.

## Data supply chain di PostgreSQL (Prisma + seed)

Katalog dan parameter supply chain yang tercantum di bawah dibaca dari **PostgreSQL lewat Prisma**; workbook dibaca oleh seed `prisma/seedLngSupplychain.js`, bukan saat kalkulasi. Ini belum berarti semua input kalkulasi berasal dari PostgreSQL: batimetri memakai raster file, cache raster memakai metadata JSON, dan masih ada jalur fallback data cuaca berbasis file. Sebagian parameter merupakan asumsi seed dan tidak semua isi workbook dipakai dalam model. Mengubah parameter katalog berarti mengubah workbook/`prisma/seedData/modelParameters.js` lalu menjalankan seed. Endpoint `PUT /api/layered/config` sudah dihapus.

### Tabel dan sumbernya

| Tabel Prisma | Isi | Sumber |
|---|---|---|
| `SupplyChainSourceFile` | nama file, SHA-256, jumlah sel error/formula tanpa cache | semua workbook |
| `SupplyChainDataVersion` | satu baris (`id=1`): `version` naik setiap seed, dipakai sebagai kunci cache | seed |
| `ModelParameter` | asumsi biaya/keuangan, batas TOM, emisi, bobot klasifikasi, operasi, kurs `fx.idrPerUsd` | `prisma/seedData/modelParameters.js` + unit biaya trestle dari Excel |
| `SiteCondition` | MS0–MS6: W, Hs, arus, tide, L, D, E, G, faktor CAPEX/OPEX jetty, kelas FSRU | sheet 80/81 Jetty Mooring |
| `TrestleScenarioFactor` | faktor CAPEX/OPEX/pile skenario S0–S4 | `modelParameters.js` |
| `JettyLngcCostBand`, `FsruModuleCost` | CAPEX jetty LNGC T1–T6, modul FSRU S–XL | Jetty Mooring Final01 |
| `FsruAsset` | 22 aset FSRU; `Asset_CAPEX_Value_m` asli disimpan di `assetCapexValueM` (mata uang/basis campuran, tidak dipakai langsung) dan nilai ternormalisasi 2022 dipakai kalkulasi | `FSRU_V2 (7).xlsx` |
| `FsuCandidate` | 17 kandidat FSU, `totalCapexUsdM` (FSU Total CAPEX USDm), OPEX/tahun, schedule gate | sheet 36 Decision Engine |
| `TrestleScenarioCapex` | 18.900 skenario CAPEX trestle + pipeline | Database Trestle Pipeline Clean |
| `SiteSensitivity` | 679 baris sensitivitas jetty/trestle per MS | Jetty Mooring |
| `ReceivingConfig` | definisi RC-1..RC-4 (receiver, akses, komponen) | `modelParameters.js` |
| `RegasPumpCapex` | MMSCFD, CAPEX ORU/ORF/Regas-Pump (IDR) | All Database |
| `CapexCurvePoint`, `OruCapex`, `OruModuleCombo`, `RegasModuleSpec`, `LngcOperatingParam`, `FsruConversionOption`, `Vessel` | kurva ORU/ORF/pipa, ORU, modul, LNGC, konversi FSRU | All Database (di-upsert; baris lama di luar workbook dipertahankan) |

### Definisi RC yang dipakai model

| RC | Rantai | Perilaku model |
|---|---|---|
| RC-1 | Jetty → Trestle → LNG Tank Darat → Regas → ORF → Pipa Darat | LNGC sandar; tank darat diskalakan; regas+pump dari `RegasPumpCapex` |
| RC-2 | FSU → Jetty → Regas → ORF → Pipa Darat | **tanpa trestle**; kandidat `FsuCandidate` (CAPEX + OPEX milik sendiri, filter storage ≥ max(7×demand harian, kapasitas LNGC×loadFactor, 10.000 m³) dan gate PASS); draft FSU `ASSUMPTIONS.fsu.draftM`+2 m; regas+pump darat |
| RC-3 | FSRU → Jetty → Trestle → ORF → Pipa Darat | aset `FsruAsset`, own vs charter, panjang trestle dari profil kedalaman |
| RC-4 | FSRU → Jetty → Pipa Offshore → ORF → Pipa Darat | pipa offshore + mooring |

Catatan: ORU = ORF + Regas/Pump, jadi keduanya tidak dijumlahkan dengan ORU. Basis tahun FSU di workbook tidak diketahui, sehingga faktor inflasi FSU = 1 (diperlakukan sebagai biaya `analysisYear`). Sel error Excel (54 di All Database, 6 di Decision Engine) dan formula tanpa cache disimpan apa adanya sebagai `null`, tidak diperbaiki.

### Menjalankan di server secara manual

1. Backup: `pg_dump -Fc -h <host> -U <user> <database> > backup_$(date +%F).dump`.
2. Deploy kode dan salin **enam** workbook ke folder (default `../flowchart-dataproject`, atau set `LNG_SUPPLYCHAIN_DATA_DIR`): `All Database Supply Chain.xlsx`, `Database Trestle Pipeline Clean (1).xlsx`, `FSRU_V2 (7).xlsx`, `Jetty_Mooring_LNGc_FSRU_Site_Sensitivity_Final01.xlsx`, `LNG_Maritime_Decision_Engine_v6_Live_Market_FSU_FSRU_Final01.xlsx`, `Trestle Engine with Site Condition.xlsx`.
3. `npm ci`, lalu `npx prisma migrate deploy` dan `npx prisma generate`. Jangan memakai `migrate dev`/`migrate reset` di server.
4. Cek ekstraksi tanpa menulis DB: `node prisma/seedLngSupplychain.js --dry-run` (jumlah baris harus: 22 FSRU, 17 FSU, 7 site, 4 RC, 13 regas-pump, 18.900 trestle, 679 sensitivitas).
5. Seed: `node prisma/seedLngSupplychain.js` (atau `npm run seed:lng-supplychain`). Satu transaksi atomik dan idempoten; tabel baru diganti penuh (`deleteMany` + `createMany`), tabel legacy di-upsert, `SupplyChainDataVersion.version` naik. Opsional kurs: `IDR_PER_USD=16000`.
6. Restart backend agar versi data baru terbaca. Cache hasil otomatis tidak terpakai karena kunci cache memuat versi data.
7. Verifikasi:

   ```sql
   SELECT version, "seededAt" FROM "SupplyChainDataVersion";
   SELECT 'FsruAsset', count(*) FROM "FsruAsset"
   UNION ALL SELECT 'FsuCandidate', count(*) FROM "FsuCandidate"
   UNION ALL SELECT 'SiteCondition', count(*) FROM "SiteCondition"
   UNION ALL SELECT 'ReceivingConfig', count(*) FROM "ReceivingConfig"
   UNION ALL SELECT 'RegasPumpCapex', count(*) FROM "RegasPumpCapex"
   UNION ALL SELECT 'TrestleScenarioCapex', count(*) FROM "TrestleScenarioCapex"
   UNION ALL SELECT 'SiteSensitivity', count(*) FROM "SiteSensitivity";
   ```

Mengubah schema: edit `prisma/schema.prisma`, buat SQL dengan `npx prisma migrate diff --from-schema-datasource prisma/schema.prisma --to-schema-datamodel prisma/schema.prisma --script` (atau dari schema lama), simpan sebagai folder migrasi baru di `prisma/migrations/`, commit, lalu `migrate deploy` di server. Seed standar proyek (`npx prisma db seed` → `prisma/seed.js`) tidak berubah.

Jika hanya ingin mengaitkan identitas dan metadata sumber LNGC tanpa menimpa nilai operasi atau tabel katalog lain, setelah migrasi dan generate jalankan `node prisma/seedLngSupplychain.js --link-lngc-provenance`. Perintah ini hanya berhasil bila hash workbook All Database sama dengan `SupplyChainSourceFile` dan semua nilai operasi yang dibandingkan sesuai workbook (toleransi pembulatan numerik 1e-12 relatif); perbedaan ditolak dan transaksi dibatalkan. Nama sumber dan baris tetap dicatat tanpa mengubah isi kolom operasi. Versi data bertambah jika ada perubahan; jalankan kembali menghasilkan nol perubahan. Untuk memperbarui nilai yang memang berubah, lakukan audit dan gunakan prosedur seed penuh di atas, yang mengganti tabel-tabel yang dijelaskan.

Tes: `node scripts/testLayered.js` (butuh DB ter-seed) dan `node --test tests/seedLngSupplychain.test.js`.

### Cuaca historis terburuk di sekitar lokasi

Setelah Layer 1 dijalankan, panel Layer 1 menyediakan analisis historis terpisah: pilih lokasi dan isi radius area dalam kilometer (lebih dari 0 hingga 100 km). Backend membaca `WeatherGridCell` dan frame `history` pada `WeatherGridFrame` dari PostgreSQL untuk 20 tahun terakhir hingga slot 3 jam UTC saat ini. Semua pusat grid di dalam lingkaran radius dihitung; grid kosong tidak digantikan dengan grid yang lebih jauh. Jika tidak ada grid atau salah satu variabel tidak memiliki data, hasil berupa error, bukan asumsi.

Maksimum Hs (m) dan angin (m/s) dipilih terpisah; masing-masing menampilkan waktu UTC, koordinat grid dan jarak dari lokasi. Keduanya tidak harus terjadi bersamaan. Cakupan menunjukkan periode diminta, periode frame tersedia, jumlah frame/slot dan jumlah frame dengan data valid; hanya data aktual yang tersedia digunakan. Pembacaan memakai batch 128 frame dan snapshot database; satu analisis per proses backend diizinkan sekaligus. Pemindaian 20 tahun dapat membaca beberapa GB dan memakan waktu beberapa menit; hindari menjalankan import historis bersamaan dan periksa timeout proxy deployment.

Endpoint terautentikasi: `POST /api/layered/weather-history` dengan `{ "locationId": 1, "radiusKm": 25 }`. Radius bukan batas resmi terminal dan harus ditentukan pengguna. Resolusi grid dan lokasi darat dapat membuat tidak ada pusat grid dalam area. Analisis panel ini sendiri tidak mengubah run.

Untuk memakai cuaca historis pada **klasifikasi site penerima di Layer 1**, buka modal run, centang opsi maksimum historis, isi radius yang sama untuk setiap lokasi penerima, lalu jalankan Layer 1 atau Semua Layer. API menerima `historicalWeatherRadiusKm` (> 0–100); jika tidak diberikan, perilaku lama tetap. Pemindaian dilakukan satu per satu untuk setiap lokasi dan satu pemindaian per proses diizinkan; request bersamaan memperoleh error 429. Setiap lokasi harus ada di database dan memiliki data angin serta gelombang. Waktu dapat beberapa menit **per lokasi**; timeout frontend adalah 15 menit per request, tetapi reverse proxy dan konfigurasi deployment mungkin perlu disesuaikan. Jalankan analisis terpisah untuk memeriksa cakupan terlebih dahulu.

Konversi input classifier adalah `W_kn = max(W_m/s) × 3600 / 1852` dan `Hs = max(Hs_m)`. Keduanya maksimum independen dalam radius dan periode tersedia, bukan satu kejadian yang terjadi bersamaan. Classifier nearest-centroid yang sudah ada menggabungkannya dengan profil kedalaman dan asumsi arus/pasut; pengukuran tidak lengkap tetap ditandai. MS6 digunakan sebagai batas rentang referensi: jika salah satu maksimum melampaui `W` atau `Hs` MS6, run ditolak untuk review engineering, bukan otomatis dibatasi ke MS6. Memakai hasil dalam batas itu juga **bukan** pembuktian kondisi aman atau kelas desain; centroid tidak menjamin kelas terburuk monoton dan satuan serta representativitas tabel dan grid harus diverifikasi.

Level terdeteksi dipakai untuk rencana infrastruktur otomatis dan diteruskan ke sub-engine layered pada Layer 2/3. Override MS manual di peta didahulukan; jika level terpilih tidak ada dalam filter `siteLevels`, run historis ditolak. Matriks SC × MS × RC tetap analisis sensitivitas seluruh level, bukan biaya aktual khusus per lokasi; pemilihan topologi/kapal engine lama, routing, dan UKC tidak menggunakan data historis ini. Layer 2 tetap memakai forecast untuk respons cuaca. Run disimpan sementara di memori proses, bukan arsip audit permanen. Tes: `node --test tests/weatherHistory.test.js tests/historicalSiteWeather.test.js`; integrasi PostgreSQL yang membaca riwayat sungguhan: `node scripts/testHistoricalSiteLayer.js`.

### Audit UKC satu titik

Panel Layer 1 menyediakan audit UKC pada lokasi, kapal, dan waktu yang dipilih. Isi draft aktual, kedalaman survei, muka air relatif terhadap datum yang sama, allowance squat/gerak kapal/lainnya/ketidakpastian, UKC minimum dan allowance tambahan jenis dasar. Angka dan referensi tiap kelompok **wajib diisi pengguna**; nol hanya boleh dimasukkan bila didukung data. Jenis dasar tidak menghasilkan allowance otomatis: batas harus ditetapkan berdasarkan ketentuan lokasi yang relevan. Jangan menambah kedalaman karena lumpur atau menganggap lumpur aman disentuh.

Rumus screening (satuan meter):

```
UKC_tersedia = kedalaman + muka_air − draft_aktual − squat − gerak − allowance_lain − ketidakpastian
UKC_diminta  = UKC_minimum + allowance_dasar
margin       = UKC_tersedia − UKC_diminta
```

Komponen harus terpisah dan tidak dihitung dua kali. `muka_air` bertanda positif di atas datum dan negatif di bawah datum. Status hanya membandingkan margin dengan nol berdasarkan input; bukan validasi sumber, kepatuhan PIANC, izin navigasi, atau pemeriksaan seluruh rute. BATNAS/GEBCO bukan pengganti survei navigasi resmi. Audit tidak mengubah hasil routing, seleksi armada, MS atau TOM. Sumber, konfirmasi pengguna, input dan hasil disimpan pada tabel `UkcAssessment`; panel hanya menampilkan 20 audit terakhir milik pengguna yang masuk. Jika akun dihapus, audit tetap ada tetapi kaitan ke akun menjadi kosong dan audit tidak lagi muncul di panel.

Endpoint terautentikasi `POST /api/layered/ukc-assessments` membuat audit; `GET /api/layered/ukc-assessments` hanya mengembalikan audit pengguna tersebut. Terapkan migrasi Prisma dan generate client seperti langkah deployment di atas; restart backend. Tes: `node --test tests/ukcAssessment.test.js`.

### Screening kedalaman grid sepanjang rute Layer 2

Panel Layer 2 menampilkan kandidat teratas sub-engine layered per segmen: kedalaman minimum sel A*, draft screening, allowance grid, margin dan jarak sambungan dari lokasi ke pusat sel. Draft dikelompokkan ke atas per 0,5 m; mask memakai `kedalaman ≥ draft_screening + allowance_grid` (default 2 m). Raster BATNAS diperkasar dengan mengambil elevasi terdangkal setiap blok, kemudian dihitung:

```text
draft_screening = ceil(draft_kapal × 2) / 2
kedalaman_min_grid = min(kedalaman sel yang dilalui A*)
margin_grid = kedalaman_min_grid − draft_screening − allowance_grid
```

Contoh hipotetis: draft kapal 4,1 m menjadi 4,5 m; kedalaman minimum grid 20 m dan allowance 2 m menghasilkan margin grid 13,5 m. Margin ini **bukan UKC aktual**: tidak memuat datum dan pasut terverifikasi, squat, gerak kapal, ketidakpastian survei, atau kedalaman sepanjang sambungan dari lokasi ke grid. Grid yang terlalu kasar juga tidak menggantikan survei navigasi resmi. Pemeriksaan berlaku pada draft screening muat, termasuk segmen ballast, bukan perhitungan draft aktual setiap waktu.

Lokasi di darat atau di sel dangkal dapat disnap ke pusat sel air lain; sambungan itu **tidak diperiksa terhadap kedalaman** dan jaraknya ditampilkan. Jika endpoint di luar raster atau A* gagal, engine saat ini memakai jarak perkiraan sebagai fallback: segmen ditandai `fallback` beserta alasannya dan tidak memiliki margin grid. Rating cuaca untuk leg yang mengandung fallback atau data cuaca hilang ditandai `UNKNOWN`, bukan `LOW`; biaya tetap hasil model dengan asumsi, bukan validasi operasi. Predikat `feasible` kandidat hanya mencerminkan batas service level inventori dan bukan kelayakan navigasi.

Geometri rute A* di peta kini mempertahankan seluruh belokan grid; jalur worker juga diperiksa terhadap sel terlarang, langkah tidak bersebelahan dan pemotongan sudut. Sambungan yang disnap tetap belum divalidasi. Playback memakai sampel yang dapat menyederhanakan garis dan memotong belokan, sehingga tidak boleh dipakai untuk navigasi. Run berikutnya menghitung geometri baru dengan versi cache rute berbeda. Tes: `node --test tests/layeredRouting.test.js`, integrasi: `node scripts/smokeSupplyLayers.js 2`. Pada smoke test lokal, 10 segmen kandidat memiliki sambungan yang disnap dan belum diperiksa; ini bukan kesimpulan untuk rute lain.

Pada frontend, Layer 1 mode hybrid menampilkan sketsa garis lurus kandidat shortlist pertama sub-engine; jika handoff matriks diaktifkan, sketsa menunjukkan partisi dan urutan sel matriks terpilih. Layer 2 menampilkan kandidat pertamanya; Layer 3 menampilkan kandidat terpilih Layer 3, yang bisa berbeda dari peringkat pertama Layer 2 dan merupakan kandidat playback. Pada Layer 2/3 garis grid memakai geometri tanpa smoothing, garis oranye putus-putus menunjukkan sambungan lokasi ke grid, dan merah putus-putus menunjukkan fallback yang belum diperiksa. Semua tetap screening, bukan rute navigasi. Tombol Layer 2 dan 3 menggunakan `runId` hasil layer sebelumnya jika seluruh input modal sama; bila input berubah, backend membuat run baru. Run hanya tersimpan sementara di memori backend: jika kedaluwarsa atau data berubah, jalankan Layer 1 kembali. Tes frontend: `npm test -- --watch=false --runInBand layeredMapRoutes.test`.

### Audit UKC lintasan berdasarkan input survei

Panel Layer 2 menyediakan **Audit UKC pada lintasan leg Layer 2** untuk tiap leg kandidat teratas, termasuk lintasan kembali. Pilih leg, masukkan waktu awal/akhir pelayaran dan masa berlaku data yang mencakup seluruh pelayaran, datum, lima sumber dan konfirmasi. Masukkan satu atau lebih interval berurutan; bagi interval sebelum akhir, berikan chainage akhir dari awal lintasan dan waktu saat batas dicapai. Interval terakhir berakhir otomatis di akhir lintasan. Untuk setiap interval berikan kedalaman survei minimum, muka air minimum, draft aktual maksimum, squat/gerak/allowance maksimum, ketidakpastian, UKC minimum, jenis dasar dan allowance dasarnya. Nilai-nilai tersebut harus berlaku di **seluruh koridor dan waktu interval**, termasuk semua sambungan lokasi–grid dan bagian fallback. Angka dan klaim cakupan harus didukung survei dan prediksi yang relevan; tidak boleh memakai titik terdalam atau beberapa sampel jarang untuk menyimpulkan cakupan keseluruhan.

Backend menghitung panjang dari geometri yang dikirim memakai haversine, menolak celah/overlap chainage atau waktu, serta masa berlaku yang tidak mencakup pelayaran. Chainage dihitung di atas geometri lengkap yang diberikan, bukan angka jarak per segmen yang dibulatkan di tabel; untuk banyak interval, tentukan batas chainage pada geometri yang sama. Pada setiap interval dipakai persamaan audit satu titik di atas, menggunakan batas konservatif yang diberikan; minimum margin ditampilkan. SHA-256 mengidentifikasi urutan koordinat yang diterima, bukan memverifikasi keaslian rute, survei, atau data. `comparison` membandingkan margin dengan batas input saja, sedangkan status tetap `UNKNOWN`. API terautentikasi `POST /api/layered/route-ukc`; input dan hasil belum disimpan atau dihubungkan ke optimizer, TOM atau keputusan navigasi. Fallback dan sambungan tidak menjadi tervalidasi hanya karena ada formulir audit; sistem tidak memverifikasi cakupan spasial, otoritas survei, pasut, waktu aktual kapal atau identitas geometri dengan run server.

Pilihan topologi sekarang diteruskan ke shortlist sub-engine Layer 2: point-to-point membentuk satu cluster per tujuan, milk-run satu cluster untuk semua tujuan, hub-spoke satu cluster dengan mother dan feeder, sedangkan hybrid dapat mempartisi tujuan. Untuk kandidat point-to-point, jenis kapal utama sama pada setiap cluster; unit kapal dan jadwal aktual belum dialokasikan. Hub-spoke memerlukan setidaknya dua tujuan. Bila tidak ada kandidat yang memenuhi screening untuk mode yang dipilih, run ditolak, bukan diam-diam diganti menjadi hybrid. Tes: `node --test tests/hybridPartition.test.js`; integrasi untuk tiap mode: `node scripts/smokeSupplyLayers.js 3 --sequential --topology=point-to-point` (ganti mode dengan `milk-run`, `hub-spoke`, atau `hybrid`).

Engine lama melaporkan komponen CAPEX dan OPEX fasilitas asal secara terpisah pada kandidat nominal, risiko, dan sistem hub-spoke; pada P2P komponen ini masih merupakan jumlah dari setiap run dan dapat menghitung fasilitas yang sama berulang. Matriks utama lama masih memilih satu topologi. Matriks gabungan opsional di bawah menggunakan input biaya fasilitas bersama dan memisahkan komponen tersebut. Fasilitas asal bersama perlu ukuran, konfigurasi, kapasitas, biaya, dan alokasi risiko yang didukung data; tidak aman menganggap nilai terbesar dari tiap cluster otomatis sebagai biaya fasilitas bersama. Uji basis risiko dan cache: `node scripts/testReceivingReconciliation.js`.

#### Matriks hybrid gabungan engine lama (opsional)

Di modal pilih `Hybrid`, aktifkan **Hitung matriks hybrid gabungan engine lama**, gunakan satu terminal dan 2–5 tujuan. Isi CAPEX dan OPEX tahunan fasilitas asal bersama, biaya tahunan **tambahan** fasilitas transfer untuk setiap lokasi jika menjadi hub, sumber semua biaya, dan konfirmasi basis desain. Biaya hub tidak boleh mengulang komponen RC penerima; masukkan nol hanya jika ada dasar. Nilai ini tetap untuk semua skenario risiko dan sistem tidak memverifikasi ukuran, kelayakan, throughput, jumlah berth, kompatibilitas atau ketersediaan fasilitas. Perhitungan dapat memakan waktu lama dan menghasilkan cache run subset pada database.

Untuk tiap SC, subset tak kosong dievaluasi oleh engine legacy sebagai milk-run (subset satu titik adalah P2P), dan subset dengan paling sedikit dua titik juga sebagai hub-spoke dengan satu feeder. Untuk tiap MS dan RC, biaya penerima dihitung ulang memakai kapal yang melayani lokasi, termasuk ukuran storage untuk arus hub, bukan kapal referensi tunggal. Komponen asal dan penerima legacy dikeluarkan dari tiap run; komponen asal bersama ditambahkan tepat satu kali dan tambahan hub sekali per cluster hub. Dengan `N` tahun penyaluran:

```
net_cluster = (CAPEX_legacy − CAPEX_asal_legacy − CAPEX_penerima_legacy)/N
            + OPEX_legacy − OPEX_asal_legacy − OPEX_penerima_legacy
cost_cluster = net_cluster + annual_RC_seluruh_titik + annual_transfer_hub
cost_sistem = (CAPEX_asal_bersama/N + OPEX_asal_bersama) + Σ cost_cluster
dp[mask] = min(dp[mask − subset] + cost_cluster(subset))
LCOS = cost_sistem / (Σ demand_BBTUD × 1000 × 365)
```

Partisi menutupi setiap tujuan tepat sekali. Contoh hipotetis: asal 10 juta USD CAPEX/20 tahun dan 0,1 juta USD/tahun OPEX menghasilkan 0,6 juta USD/tahun; dua cluster masing-masing 1 dan 2 juta USD/tahun menghasilkan 3,6 juta USD/tahun. RC tetap memakai CRF-nya sendiri, sedangkan komponen engine dan asal memakai CAPEX/N. Risiko RC, fasilitas asal yang diinput dan biaya transfer hub **belum** diterapkan. Hasil dibatasi kandidat yang dikembalikan legacy engine, termasuk batas jumlah kandidat mother/feeder, dan tidak membuktikan optimum global atau penjadwalan. Kandidat tanpa data kapal/draft dilewati dan jumlahnya ditampilkan. Kelayakan keselamatan tetap belum diketahui.

Untuk memakai satu sel di Layer 2, centang **Gunakan pemenang satu sel matriks untuk Layer 2**, pilih SC, MS dan RC, lalu jalankan Layer 1 dan Layer 2 tanpa mengubah input. Pilihan MS dan RC diterapkan seragam ke semua lokasi sebagai sensitivitas, bukan otomatis kondisi historis aktual. SC-CUSTOM memerlukan pilihan risiko custom. Sel yang tidak tersedia atau tidak layak ditolak. Layer 2 menghitung satu pemenang sel, mempertahankan partisi, mother/feeder, urutan lokasi dan RC dari matriks. A* menghitung ulang geometri antar lokasi tanpa mengubah urutan. Kandidat tersebut tetap harus melewati screening sub-engine; ini bukan penjadwalan kapal. Layer 3 ditolak khusus untuk handoff ini karena basis annualisasi berbeda.

Basis biaya Layer 2 handoff:

```
biaya_L2 = biaya_sel_matriks + Σ(biaya_model_kapal_cuaca_TOM − biaya_model_kapal_nominal)
           + penalti_stockout_model
```

Kedua biaya model kapal memakai volume dan rute A* yang sama; yang nominal memakai kecepatan nominal dan tanpa tunggu TOM. Biaya asal bersama hanya dihitung sekali dan biaya transfer hub memakai input matriks, bukan tarif transfer default Layer 2. Misalnya matriks 3,6 juta USD/tahun, perubahan model kapal +0,2 juta dan penalti 0,1 juta menghasilkan 3,9 juta USD/tahun. Model kapal lengkap ditampilkan sebagai informasi dan **tidak** ditambahkan lagi ke biaya matriks. Sel skenario berisiko sudah dapat memuat dampak cuaca, sehingga penambahan model ini dapat tumpang tindih dan bukan rekonsiliasi risiko tervalidasi. Inventori tetap pengiriman periodik sintetis; jadwal dan STS tersimpan belum diteruskan ke Layer 2. Verifikasi aktual sumber cuaca, UKC, bahan bakar dan kesiapan operasi tetap diperlukan.

### Waktu cuaca dan kedatangan

Delapan skenario dimulai pada frame `floor(s × T/8)`, s=0..7. Setiap sub-langkah rute mengambil frame `indeks_mulai + floor(jam_berlalu/3)`, dengan jam berlalu mencakup pelayaran sebelumnya serta durasi kunjungan dan tunggu TOM model pada tujuan yang sudah dikunjungi. Tidak ada waktu loading awal dalam jam tersebut. Misalnya jika 2,5 jam telah berlalu dan segmen selanjutnya memerlukan 1 jam, sub-langkah berikutnya mengambil frame 3 jam, bukan kembali ke frame awal. Tidak dilakukan interpolasi kondisi cuaca antarframe atau evaluasi ulang di dalam sub-langkah.

Forecast **tidak diulang** saat rentangnya habis. Kecepatan nominal dipakai sebagai asumsi bila cuaca pada titik tidak tersedia; risiko leg menjadi `UNKNOWN`, dan waktu/biaya hanya estimasi. Segmen rute fallback menggunakan jarak perkiraan × circuity dan kecepatan nominal, bukan cuaca rute yang diverifikasi. Playback memakai satu waktu mulai di tengah forecast, menunjukkan cuaca tidak tersedia/tidak dievaluasi dengan warna abu-abu dan grafik terputus, serta tidak menampilkan proses berhenti meskipun jamnya mencakup waktu pelabuhan model. Sampel playback bukan resolusi navigasi.

Inventori menggunakan deviasi waktu penyelesaian masing-masing tujuan terhadap rata-rata skenarionya, ditambah sampel badai TOM; ini belum menghubungkan transfer aktual, neraca muatan atau rencana kunjungan Layer 1. Tes: `node --test tests/layeredWeatherTiming.test.js`; integrasi: `node scripts/smokeSupplyLayers.js 3`.

### Grafik inventori harian

Setelah Layer 2 selesai, bagian **Inventori dinamis** menampilkan grafik untuk setiap terminal kandidat teratas sub-engine. Pilih terminal dan geser hari untuk melihat stok awal, volume ditawarkan, diterima dan ditolak, kehilangan boil-off, demand, volume terpenuhi, kekurangan dan stok akhir. Garis biru adalah stok akhir hari, garis hijau adalah volume yang diterima hari itu, dan garis putus-putus menunjukkan batas penerimaan 95% dan safety stock 15% kapasitas. Hari 1 adalah indeks simulasi 0, bukan tanggal kalender.

Stok awal 60% kapasitas dan BOR tank adalah asumsi model; suplai mengikuti interval dan delay stokastik, bukan jadwal kunjungan Layer 1. Penerimaan dibatasi ruang sampai 95%, kemudian boil-off dan demand dikurangkan secara berurutan. Ini hanya satu realisasi model inventori, bukan stok aktual, neraca muatan kapal, ataupun bukti bahwa transfer dan STS layak. Data 365 hari hanya dikirim untuk kandidat teratas Layer 2; kandidat lain tidak memiliki seri grafik. Rumus dan contoh ada di `LAYERED_MODEL.md` bagian 2.4. Tes: `node --test tests/inventorySeries.test.js`.

### BBM per fase pada sub-engine Layer 2

Panel Layer 2 menampilkan kandidat teratas sub-engine, dipisah menurut kapal dan leg, dengan durasi per siklus, tarif dan konsumsi tahunan untuk bermuatan, ballast, serta sandar/tunggu. Tarif `voyageTonPerDay`, `ballastTonPerDay`, dan `berthTonPerDay` berasal dari tabel Prisma `Vessel`, yang diisi seed dari kolom Revised Fuel pada sheet LNGC. Tarif yang tidak valid ditolak. Pastikan arti satuan dan basis bahan bakar workbook diverifikasi sebelum menggunakan hasil untuk desain atau pembelian.

Di modal run, isi **Harga referensi tunggal BBM Layer 2 (USD/ton)** dengan angka nonnegatif, atau kosongkan untuk menggunakan `ModelParameter` default. API halaman menerima `layer2FuelUsdPerTon` sebagai angka. Harga ini memengaruhi sub-engine Layer 1–3 yang dijalankan dalam proses Layer 2/3; harga engine lama dan matriks Layer 1 tetap menggunakan input engine lama. Satu harga diterapkan pada semua fase, bukan harga terpisah untuk LNG dan MDO. Untuk mengubah harga default di deployment, perbarui parameter seed dan jalankan seed sesuai langkah di atas.

Untuk masing-masing leg, durasi tiap fase laut adalah rata-rata atas delapan waktu mulai skenario; jika rute fallback, durasi nominal segmen digunakan. Hari sandar termasuk waktu kunjungan dan waktu tunggu TOM. Dengan `n` siklus/tahun:

```text
BBM_tahun = n × (hari_laden × rate_voyage + hari_ballast × rate_ballast + hari_sandar_tunggu × rate_berth)
biaya_BBM_tahun = BBM_tahun × harga_tunggal_USD_per_ton
```

Contoh hipotetis: 2 siklus/tahun, masing-masing 1 hari laden pada 30 t/hari, 4 hari ballast pada 10 t/hari, dan 2 hari sandar/tunggu pada 4 t/hari menghasilkan 156 t/tahun. Pada harga 500 USD/t, biayanya 78.000 USD/tahun. Jumlah siklus UI dibulatkan untuk tampilan; nilai internal tidak dibulatkan.

Ini bukan neraca energi atau model dual-fuel: natural BOG, LNG paksa, pilot MDO, backup oil, perubahan muatan karena konsumsi, efisiensi mesin, dan konsumsi spesifik terhadap kecepatan belum dihitung. Pada multi-drop semua segmen sebelum perjalanan pulang diperlakukan bermuatan meskipun muatan berkurang. Perubahan cuaca mengubah durasi, bukan tarif konsumsi harian. Sub-engine Layer 1 tetap menggunakan rata-rata tarif voyage/ballast; perubahan annual L1→L2 tidak dapat diklaim hanya akibat cuaca. Layer 3 sekarang menggunakan faktor per kapal/leg, tetapi komposisi BBM dan basis emisinya masih asumsi; lihat bagian emisi. Uji: `node --test tests/shippingFuelPhases.test.js` dan `node scripts/smokeSupplyLayers.js 2`.

### Emisi kapal per leg di Layer 3

Setelah menjalankan Layer 3, tabel **Jejak estimasi emisi kapal terpilih** menunjukkan BBM tahunan model, faktor, emisi dan sumber untuk setiap leg, termasuk mother dan feeder. Basis katalog dibaca dari `LngcOperatingParam` melalui relasi `vesselId` ke `Vessel`, bukan pencocokan nama bebas. LCV yang saat ini digunakan masih angka asumsi di kode: 49,5 MJ/kg untuk label LNG dan 42,7 MJ/kg untuk label MDO/HFO. Bila data operasi/TTW tidak ada atau label BBM tidak dikenali, estimasi memakai `EMISSION.fuelTco2PerTon` dari `ModelParameter`, disertai alasan fallback yang ditampilkan.

Contoh: mother memakai 10 t/tahun dengan TTW 80 gCO₂e/MJ dan LCV asumsi 49,5 MJ/kg, feeder 20 t/tahun dengan TTW 70 dan LCV asumsi 42,7: `10 × 80 × 49,5 / 1000 + 20 × 70 × 42,7 / 1000 = 99,38 tCO₂e/tahun`. Ini menggantikan pemakaian faktor kapal utama pada seluruh BBM. Kolom API lama `shipCo2T` menyimpan estimasi CO₂e, bukan CO₂ murni.

**Status seluruh emisi tetap UNKNOWN.** Nilai Revised Fuel belum dipastikan sebagai massa setiap jenis BBM; TTW dan LCV belum divalidasi untuk komposisi bahan bakar aktual. Methane slip dihitung terpisah dan tidak ditambahkan karena cakupannya belum jelas dan berpotensi tumpang tindih dengan TTW katalog. `screeningSubtotalTco2eYr` hanya menjumlahkan estimasi kapal, regas, dan embodied; bukan total atau batas bawah tervalidasi. `screeningSubtotalIntensityGco2ePerMj` menggunakan subtotal ini. Perubahan kontrak API: `totalCo2eTYr` dan `intensityGco2ePerMj` kini `null`, dengan alasan pada `totalUnavailableReason`; konsumen tidak boleh menganggap `null` sebagai nol. Faktor regas, methane dan embodied tetap pendekatan konfigurasi; emisi bukan LCA tervalidasi. Ranking masih LCOS P50, bukan optimasi sustainability. Dibutuhkan data per bahan bakar, basis GWP/cakupan TTW dan LCA yang disepakati sebelum hasil digunakan sebagai inventaris emisi. Uji: `node --test tests/layer3ShipEmissions.test.js`; integrasi: `node scripts/smokeSupplyLayers.js 3`.

Grafik inventori pada Layer 3 menggunakan seri harian kandidat yang benar-benar dipilih Layer 3, termasuk ketika bukan kandidat pertama Layer 2. Untuk membatasi payload, Layer 2 tetap mengirim seri hanya untuk kandidat pertamanya; backend menyimpan daftar hari dan volume kedatangan model secara internal untuk merekonstruksi seri kandidat terpilih tanpa mengundi ulang keterlambatan. Ini tetap simulasi stok berbasis interval, **bukan** hasil jadwal loading/unloading/STS. Uji: `node --test tests/inventorySeries.test.js`; integrasi: `node scripts/smokeSupplyLayers.js 3 --sequential`.

### Identitas data operasi dan batas kelayakan

`LngcOperatingParam.vesselId` menghubungkan baris operasi ke `Vessel`; `vesselName` tetap menyimpan nama sumber. Migrasi menghubungkan nama yang cocok tanpa memperhatikan huruf besar/kecil serta dua alias seed yang sudah ada: `Shinju Maru No. 2` → `Shinju Maru` dan `Norgas Innovation` → `Norgas`. Pasangan ambigu tidak dihubungkan. Baris di luar workbook atau tanpa pasangan dapat tetap `null`; tidak ada pencocokan kira-kira. Seed mencatat file, sheet, dan nomor baris untuk baris LNGC yang diimpor.

Panel Layer 2 memperlihatkan data operasi yang terhubung untuk kapal pada leg kandidat teratas, termasuk laju transfer maksimum, BBM manuver, BOR, dan sumber. Angka ini masih memerlukan verifikasi dan **belum** digunakan untuk jadwal transfer, manuver, STS, ataupun perhitungan BBM tambahan. Status `operationalReadiness = UNKNOWN` diteruskan ke Layer 3: ranking hanya screening, bukan bukti operasi aman. `feasible` pada kandidat tetap hanya batas service level inventori.

TOM menolak perhitungan dengan HTTP 422 jika forecast terminal hilang/tidak lengkap atau tidak ada frame yang memenuhi batas model; tidak lagi menganggap data hilang sebagai operabilitas 100% atau memaksakan minimal 5%. Penolakan saat ini menghentikan run, termasuk bila hanya satu kandidat tidak memiliki frame layak; evaluasi per kandidat dan penjadwalan jendela operasi masih perlu dibuat. TOM yang berhasil masih menggunakan batas dan shelter model, bukan batas resmi terminal atau audit UKC. Tes: `node --test tests/terminalOperability.test.js` dan `node scripts/smokeSupplyLayers.js 3`.

### Rencana nominal satu kunjungan pelabuhan / STS pada Layer 1

Setelah Layer 1, panel menyediakan **Rencana satu kunjungan pelabuhan / STS**. Pilih lokasi dan kapal utama, jenis loading/unloading/STS, masukkan waktu kedatangan dan kesiapan fasilitas; untuk STS isi counterpart, peran kapal utama dan waktu kedatangan/kesiapan counterpart. Isi volume tersedia dan ruang penerima, tiga laju maksimum, durasi semua tahap, serta sumber data. Tidak ada nilai default: input kosong atau tidak valid ditolak. Counterpart saat ini berupa nama yang belum diverifikasi; kapal utama dan lokasi harus ada di PostgreSQL.

Tahapan dihitung **berurutan**: pendekatan → berthing → mooring → persiapan → transfer → penyelesaian → unmooring → unberthing. Awal urutan adalah maksimum waktu kedatangan kapal, kesiapan fasilitas, dan waktu counterpart untuk STS. Waktu tunggu kedua pihak dihitung terpisah sampai awal urutan. Untuk volume `V` dan batas laju pengirim, penerima dan jalur:

```text
R = min(R_pengirim, R_penerima, R_jalur)
T_transfer = V / R
```

Volume tidak boleh melampaui muatan pengirim, ruang penerima, atau kapasitas kapal utama yang relevan. Contoh hipotetis: 9.000 m³ dengan laju 1.000, 700 dan 500 m³/jam menghasilkan 18 jam transfer. Durasi lain ditambahkan satu kali sesuai urutan. Rencana dan tahap disimpan di `PortCallPlan`/`PortCallStage`, hanya ditampilkan pada riwayat pengguna yang membuatnya. Jika akun dihapus, kaitan pengguna menjadi null dan rencana tidak lagi muncul dalam riwayat; data audit tetap ada. API terautentikasi `POST/GET /api/layered/port-call-plans`.

Rencana ini adalah **kalkulasi nominal terpisah**, bukan pemeriksaan keselamatan: sumber dan waktu diisi pengguna dan belum diverifikasi; tidak ada pemeriksaan cuaca, UKC, kompatibilitas STS, overlap aktivitas, manuver counterpart, antrean bersama, atau biaya. Rencana tidak otomatis mengubah optimizer, biaya engine, jadwal multi-kunjungan, run Layer 2 atau Layer 3. Rencana terpilih dapat digunakan dalam simulasi inventori dan evaluasi kandidat Layer 2 terpisah di bawah ini. Status selalu `UNKNOWN`; jangan gunakan sebagai izin operasi. Terapkan migrasi/generate seperti langkah deployment; tidak ada seed nilai operasi yang belum diketahui. Tes: `node --test tests/portCallPlan.test.js`; integrasi PostgreSQL dengan rollback: `node scripts/testPortCallPlan.js`.

### Inventori dari rencana transfer tersimpan

Pada panel rencana Layer 1, buat rencana `LOADING`, `UNLOADING` atau `STS` terlebih dahulu. Di **Simulasi inventori dari jadwal transfer**, pilih lokasi dan 1–20 rencana milik pengguna dari 20 riwayat terakhir; isi waktu awal/akhir lokal, kapasitas tangki, stok awal, demand konstan, dan BOR sebagai fraksi per hari (0,001 = 0,1%). Untuk STS, masukkan nama counterpart persis seperti pada rencana: inventori yang dihitung adalah milik counterpart, bukan kapal utama. Jika menggabungkan loading/unloading dan STS, pengguna harus memastikan sendiri bahwa terminal dan counterpart tersebut adalah aset inventori yang sama; kesamaan nama bukan verifikasi identitas. Tekan **Simulasikan jadwal dan inventori**. Setiap transfer harus seluruhnya dalam periode maksimal 365 hari. Jadwal yang memakai fasilitas tunggal tidak boleh tumpang tindih dari awal kegiatan sampai keberangkatan. Bila stok melebihi kapasitas atau transfer keluar bersama demand mengosongkan stok sebelum selesai, input ditolak.

Transfer berlangsung dengan laju konstan `volume / durasi_transfer` hanya selama tahap transfer. Unloading dan STS dengan kapal utama sebagai pengirim menambah inventori; loading dan STS dengan kapal utama sebagai penerima mengurangi inventori. Di antara perubahan laju dan batas 24 jam, `dI/dt = laju_masuk − laju_keluar − demand_per_jam − k × I`, dengan `k = −ln(1 − BOR_harian)/24`. Neraca: `I_akhir = I_awal + masuk − keluar − demand_terpenuhi − BOG`. Bila tangki kosong di luar transfer keluar, demand yang tidak terpenuhi dicatat dan stok tidak negatif. Contoh tanpa BOR: stok awal 20 m³, demand 24 m³/hari dan unloading 40 m³ selama jam 6–10 menghasilkan stok 14 m³ pada jam 6 dan 36 m³ pada jam 24. Dengan stok awal 80 m³, demand yang sama dan STS keluar 40 m³, stok akhir 16 m³. Grafik menghubungkan batas interval; tabel memperlihatkan transfer masuk dan keluar, demand terpenuhi, kekurangan, BOG dan stok.

API terautentikasi `POST /api/layered/port-call-inventory` membaca rencana dan tahap dari PostgreSQL untuk pengguna dan lokasi yang sama. `counterpartName` opsional untuk loading/unloading dan wajib cocok untuk STS. Tidak ada migrasi atau seed baru; input dan hasil simulasi ini tidak disimpan. Ini hanya satu realisasi nominal untuk satu aset: identitas aset STS, sisi kapal lain, hubungan mother–feeder, sumber daya lain, jendela cuaca, UKC dan jadwal multi-terminal belum diperiksa. Grafik bukan stok aktual; hasil `UNKNOWN` dan belum digunakan optimizer atau Layer 2. Uji: `node --test tests/portCallInventory.test.js tests/portCallPlan.test.js`; integrasi PostgreSQL (rollback): `node scripts/testPortCallPlan.js`.

#### Evaluasi jadwal pada kandidat Layer 2

Jalankan Layer 2, kembali ke tab Layer 1 dan pada formulir inventori centang **Evaluasi rencana terhadap kandidat Layer 2**. Pilih lokasi dan rencana tersimpan, periode, stok awal, BOR, serta konfirmasi bahwa semua transfer mengacu pada aset inventori penerima yang sama. Nama counterpart STS harus cocok persis dan bukan kapal mother/feeder kandidat. Perubahan pilihan rencana, lokasi atau counterpart menghapus konfirmasi. Kapasitas dan demand tidak lagi diisi manual dalam mode ini: diambil dari tangki RC dan demand masing-masing kandidat Layer 2.

Endpoint terautentikasi `POST /api/layered/schedule-layer2` hanya membaca rencana milik pengguna pada lokasi yang dipilih. Run Layer 2 harus masih ada di memori dan versi data harus sama; hasil evaluasi dan rencana privat tidak dimasukkan ke cache run publik dan tidak disimpan. Tiap kapal pada rencana harus cocok dengan leg kandidat yang mengunjungi lokasi. Kecocokan nama katalog bukan bukti identitas fisik. Rencana dengan counterpart STS yang namanya sama dengan kapal kandidat tidak dipakai untuk inventori terminal karena neraca dua kapal belum dimodelkan.

Untuk setiap kandidat, neraca menggunakan persamaan inventori jadwal pada bagian sebelumnya; service level = demand terpenuhi / demand selama periode. Kandidat yang cocok diurutkan berdasarkan service level lokasi ini, lalu peringkat Layer 2 semula sebagai pemecah nilai sama. Kandidat yang tak cocok atau melampaui kapasitas ditandai beserta alasan. Ini **bukan** optimasi ekonomi atau kelayakan seluruh jaringan: biaya tahunan dan inventori lokasi lain tetap hasil simulasi Layer 2 sebelumnya, bukan biaya dari jadwal. Horizon tidak diulang atau diekstrapolasi. Grafik inventori menampilkan kandidat teratas yang dapat dievaluasi. Jadwal dan hasil tidak mengganti run Layer 2, peta atau Layer 3. Cuaca, rute dan waktu kedatangan, kapasitas kapal, identitas aset, sumber daya, UKC, dan STS dua sisi masih harus diverifikasi; status tetap `UNKNOWN`.

### Neraca muatan kapal, BOG dan dual-fuel berbasis rencana

Panel rencana port call menyediakan **Neraca muatan kapal, BOG dan dual-fuel dari jadwal**. Pilih satu kapal dan 1–20 rencana milik pengguna untuk kapal tersebut, periode, muatan awal, densitas LNG (ton/m³), BOR fraksi/hari, nilai gas dan harga MDO (USD/ton), serta sumber. Tambahkan waktu pelayaran laden/ballast secara eksplisit; celah waktu diisi fase menunggu. Isi tarif konsumsi gas dan MDO (ton/hari) untuk setiap fase yang berdurasi positif; nilai nol hanya jika ada data pendukung. Tahap yang tidak dipakai boleh dikosongkan. Rencana dan pelayaran bertumpuk, tahap tidak lengkap, muatan negatif atau melampaui kapasitas kapal ditolak. Seluruh rencana dan waktu kedatangan harus di dalam periode maksimal 365 hari.

Untuk fase dengan laju transfer massa tetap `q` (positif ke kapal), laju konsumsi gas tetap `g` dan `k = −ln(1−BOR_harian)/24`, model menggunakan `b(t) = k M(t)` untuk BOG alami dan `dM/dt = q − max(b(t), g)`. Bila `b < g`, BOG dipakai semua dan `g−b` dipenuhi forced LNG dari muatan. Bila `b ≥ g`, gas yang digunakan `g` dan `b−g` dicatat sebagai surplus yang masih memerlukan penanganan. Fase diselesaikan secara analitis per bagian, termasuk perubahan antara kedua kondisi; laju transfer berasal dari volume dan waktu tahap tersimpan. Massa awal + transfer masuk − transfer keluar − BOG alami − forced LNG = massa akhir. Gas terpakai = BOG alami + forced LNG − surplus BOG. MDO = tarif fase × durasi; nilai fuel yang ditampilkan = gas terpakai × nilai gas + MDO × harga MDO. Ini bukan biaya total atau biaya kehilangan cargo, dan penilaian BOG bukan otomatis pengeluaran kas.

Contoh hipotetis tanpa BOG: stok awal 100 m³, densitas 0,5 ton/m³, gas 2,4 ton/hari, MDO 0,24 ton/hari, dan satu hari tanpa transfer: forced LNG 2,4 ton, MDO 0,24 ton, muatan akhir `100 − 2,4/0,5 = 95,2 m³`. Timeline menunjukkan fase laden, ballast, transfer dan port call; grafik muatan menghubungkan batas tahap dan tabel memperlihatkan transfer bertanda, BOG, forced LNG, gas, surplus, MDO dan muatan. API terautentikasi `POST /api/layered/vessel-fuel-ledger` hanya membaca rencana pengguna; input dan hasil tidak disimpan. Tarif, BOR, densitas, harga, pelayaran, dan sumber merupakan input pengguna, bukan pengukuran yang telah diverifikasi. Model tidak menentukan daya/efisiensi mesin, kemampuan vaporizer, bunker tersedia, backup oil, perlakuan surplus, neraca counterpart, maupun jadwal nyata; nama kapal katalog bukan identitas unit armada. Hasil berstatus `UNKNOWN` dan belum digunakan optimizer atau Layer 2.

Saat kapal dipilih, `GET /api/layered/vessel-fuel-provenance?vesselName=...` menampilkan nilai katalog dan file/sheet/baris `LngcOperatingParam` jika tersedia, kolom operasi yang kosong, serta hash dan waktu impor dari registri sumber bila nama file cocok. Hash adalah metadata workbook saat impor, bukan bukti nilai pada baris tidak berubah. Data `Vessel` dan workbook bukan otomatis pengukuran kapal aktual; keterisian bukan verifikasi satuan, basis, masa berlaku atau identitas unit. Tidak ada nilai yang otomatis disalin ke ledger dan data hilang tidak diisi nol. Perlu data terukur atau dokumentasi kapal yang sah serta verifikasi independen sebelum menyebutnya aktual.

## 0. Integrasi ke supply chain lama (terbaru — berlaku di atas bagian lain)

3 layer kini adalah **mode tambahan di halaman `/supplychain` lama** (halaman `/supplychain-layers` dihapus). Mesin biaya tetap `supplychainEngine.js`; `services/supplychainLayers.js` mengorkestrasi dan `services/layered/*` menjadi sub-engine (site, RC, TOM, inventori, Layer 3).

- Endpoint: `POST /api/supplychain/layers/{1|2|3|all}` (body sama dengan `/supplychain/run`), `GET /api/supplychain/layers/catalog`.
- UI: di form run ada tombol **Layer 1, Layer 2, Layer 3, Semua Layer** di samping Run lama. Modal risiko yang dicentang dihormati (SC-CUSTOM).
- Layer 1 (screening, tanpa A* raster): CP1 SC0/SC1/SC2 × topologi yang dipilih; CP2 MS0–MS6 per lokasi (trestle vs pipa laut vs dredging, break-even); CP3 RC-1..RC-4 per level; matriks mengganti biaya penerima engine lama dengan RC dan menghasilkan shortlist kapal. Ini bukan optimasi global.
- Layer 2: ulang hitung mesin dengan rute **bidirectional A\*** (BATNAS/GEBCO) + cuaca Copernicus, lalu TOM dan inventori dinamis (lebih lambat, ±puluhan detik).
- Layer 3: Monte Carlo, SC0 vs SC1 vs SC2, kapal terpilih termurah dan simulasi play (kecepatan aktual, draft, Hs, perlambatan). Forecast hanya di backend.
- Titik kritis = titik di mana pilihan optimum berubah (SC, level MS, RC) karena CAPEX/OPEX.
- Perbaikan bug legacy di jalur risiko engine (`legHoursCache`, `maxJettyM`, CAPEX jetty/trestle).
- Tes: `node scripts/testLayered.js`, `node --test tests/costReconciliation.test.js`, integrasi PostgreSQL: `node scripts/testReceivingReconciliation.js`, smoke: `node scripts/smokeSupplyLayers.js [1|2|3]`, benchmark router: `node scripts/benchRouting.js`.

### Rekonsiliasi biaya matriks Layer 1

Untuk setiap baris SC × MS × RC yang layak, `C` dan `O` masing-masing CAPEX dan OPEX tahunan engine; `C_rec` dan `O_rec` adalah bagian infrastruktur penerima yang benar-benar termasuk dalam angka engine, termasuk penyesuaian risiko engine; `N` adalah tahun penyaluran. Engine melaporkan komponen itu untuk nominal maupun risiko. Matriks menghitung:

```text
annual_penerima_lama = C_rec / N + O_rec
annual_engine_netto  = (C - C_rec) / N + (O - O_rec)
annual_RC             = CAPEX_RC × CRF + OPEX_RC
annual_total          = annual_engine_netto + annual_RC
biaya_USD_per_MMBtu   = annual_total / (total_demand_BBTUD × 1000 × 365)
```

Sebagai contoh hipotetis, jika `C=1.000`, `O=200/tahun`, `C_rec=600`, `O_rec=90/tahun`, `N=10`, dan `annual_RC=80/tahun`, penerima lama adalah `150/tahun`, engine netto `150/tahun`, dan total baru `230/tahun`. Biaya terminal muat yang ada pada engine tidak dikurangi. P2P menjumlahkan hasil tiap lokasi. Pada hub-spoke, biaya penerima mother, penerima feeder, dan infrastruktur asal feeder di hub dikurangi; infrastruktur asal mother tetap. Rincian ini tersedia pada tabel matriks di UI.

**Batas penting:** `C/N` adalah penyusutan garis lurus engine, sedangkan RC menggunakan capital recovery factor (CRF) konfigurasi; keduanya belum diseragamkan sehingga hasil hanya screening. Risiko SC memengaruhi bagian engine, tetapi **belum diterapkan ke biaya RC pengganti** (`rcRiskApplied=false`); risiko terhadap terminal lama tidak ikut dipertahankan setelah terminal itu diganti. Kandidat RC memakai satu kapal referensi untuk semua lokasi, termasuk hub dan spoke, dan ukuran hub belum disesuaikan dengan arus trunk dan feeder. P2P menggabungkan peringkat run per lokasi, bukan penjadwalan sekuensial, dan biaya terminal muat dapat terhitung berulang. **Matriks dan peta engine lama** pada mode `hybrid` tetap memakai satu topologi termurah per skenario; partisi gabungan sub-engine ditampilkan terpisah di Layer 1. Perbandingan ini tidak membuktikan kelayakan navigasi, operasi atau optimum global.

### Hybrid gabungan sub-engine dan handoff Layer 1 → 2

Pilih **Hybrid (otomatis)** dan jalankan Layer 1. Setelah perbandingan engine lama, panel **Hybrid gabungan — shortlist sub-engine untuk Layer 2** menunjukkan partisi tujuan, metode tiap cluster, kapal/leg, biaya dan shortlist. Sub-engine membagi tujuan tanpa duplikasi dan dapat menggabungkan P2P, milk-run dan hub-and-spoke pada cluster berbeda. `cost(S)` adalah biaya screening kandidat terbaik untuk subset S, kemudian `dp(M) = min[dp(M \ S) + cost(S)]` untuk subset S tak kosong dari M. Misal tujuan A dan B dilayani milk-run senilai 4 dan C P2P senilai 3, totalnya 7; bandingkan semua partisi subset yang tersedia. Tes: `node --test tests/hybridPartition.test.js`.

Hasil **kombinasi bebas pada pool tersaring** memakai kapal yang tersedia dalam shortlist engine lama; shortlist yang diteruskan ke Layer 2 adalah solusi terpisah per kapal utama, yang membatasi semua cluster kandidat ke kapal utama tersebut, dengan feeder dari pool. Oleh sebab itu kombinasi bebas tidak selalu merupakan kandidat yang dievaluasi Layer 2. Layer 2 memakai kembali tepat shortlist dan urutan leg Layer 1 ini, dan Layer 3 memakai hasil Layer 2; uji kedua jalur dengan `node scripts/smokeSupplyLayers.js 3` dan `node scripts/smokeSupplyLayers.js 3 --sequential`. Run hanya disimpan sementara di memori; jika sub-engine kedaluwarsa atau versi data berubah, jalankan Layer 1 lagi. Input lokasi sub-engine harus 1–10 plant berbeda, dengan demand positif dan terminal valid.

Ini **belum** hybrid gabungan pada matriks risiko, biaya dan peta engine lama. Kedua jalur memakai basis biaya dan batas berbeda; angka tidak boleh dicampur. Sub-engine belum menjadwalkan transfer, sumber daya bersama, mother–feeder/STS, atau UKC aktual; belum menjamin optimum global. Rute pada kelompok lebih dari delapan tujuan memakai urutan default, bukan pencarian seluruh permutasi. `siteLevels` dan `receivingConfigs` membatasi matriks lama, bukan daftar opsi sub-engine; override lokasi MS/RC tetap diteruskan. Mode selain hybrid kini membatasi bentuk cluster shortlist sub-engine sesuai topologi yang dipilih, tetapi biaya dan pilihan kapal sub-engine tetap berbeda dari engine lama.

ORF pada matriks berasal dari `CapexCurvePoint` seri ORF utama; opsi berkapasitas cukup dengan biaya terendah dipilih, dan di atas rentang dipakai ekstrapolasi pangkat 0,6. Rincian item memuat sumber, kapasitas, metode, kurs, dan tahun; regas/pump tidak dijumlahkan lagi ke ORU total. Komponen lain masih mempunyai rumus atau asumsi screening; tabel skenario Excel yang tersimpan belum semuanya aktif.

Hasil cache engine layered dibedakan oleh versi implementasi rincian dan `SupplyChainDataVersion`. Seed menaikkan versi data sehingga hasil lama tidak dipakai; Layer 1 menolak hasil jika versi berubah saat berjalan. Perubahan data manual di luar seed harus disertai pembaruan versi data secara konsisten. Tes integrasi membandingkan hasil berulang dengan toleransi numerik relatif `1e-7`; pembulatan serialisasi database dapat menghasilkan perbedaan floating-point yang sangat kecil.

### Pembaruan terbaru

- **Topologi**: `topologyMode` = `point-to-point | milk-run | hub-spoke | hybrid`. Pada hybrid, engine lama memilih satu topologi per SC dan sub-engine menjalankan partisi gabungan yang diteruskan ke Layer 2. Filter `siteLevels` (MS0–6) dan `receivingConfigs` (RC-1..4) membatasi matriks lama. Point-to-point dihitung di orkestrator (satu run per lokasi, lalu digabung); `/run` lama memetakan p2p/hybrid ke milk-run.
- **Infra per lokasi (peta)**: klik marker lokasi → pilih MS dan RC → "Terapkan & hitung ulang Layer 1". Dikirim sebagai `infraByLocation: { "<lokasi>": { level, rc } }`; Layer 1 mengembalikan `infraPlan`, dan Layer 2/3 memakai pilihan yang sama lewat `overrides`.
- **Layer 1 tanpa cuaca**: `weatherTimestamp` diabaikan di Layer 1 (nominal). Cuaca mulai Layer 2. (Sebelumnya cuaca ikut menyaring kapal dan bisa membuat shortlist kosong → HTTP 500 di Layer 3.)
- **Layer 3 tidak routing lagi**: rute dihitung sekali di Layer 2 dan disimpan di server (`layer2._routes`, tidak dikirim ke FE). Playback Layer 3 memakai rute itu. Layer 3 hanya keekonomian (Monte Carlo, LCOS, emisi, SC0/1/2).
- **Risiko cuaca di titik forecast 3 jam**: Layer 2 menghitung per leg `weatherRisk` (Hs/angin maks, peluang melewati batas model Hs>4 m atau angin>40 kn, NM terpapar, titik terburuk) dengan forecast maju sesuai waktu kapal dan sub-langkah maksimum 5 NM. Rute fallback atau data cuaca hilang menghasilkan status `UNKNOWN`, bukan risiko rendah. Perlambatan masuk ke biaya model lewat Holtrop–Mennen; pelampauan batas hanya dilaporkan (tidak otomatis memaksa reroute).
- **Bidirectional A\* vs A\***: hasil biaya identik (diuji), tetapi pada grid BATNAS terbuka dengan heuristik Euclid, A\* satu arah lebih cepat (±2,4× pada benchmark). Percepatan nyata berasal dari cache rute, dedup OD, dan worker pool, bukan dari arah pencarian.
- **Timeout / restart**: run pertama dengan pasangan lokasi baru memanggil A\* mesin lama tanpa cache (menit, melewati timeout FE 900 s). Run ulang yang sama ±5 detik. Restart disebabkan nodemon memantau file; `nodemon.json` kini mengabaikan `data/`, `scripts/`, cache.

## 1. Cara menjalankan

Backend (`lng-cost-be`):

    npm install
    npx prisma migrate deploy
    npx prisma generate
    node prisma/seedLngSupplychain.js     # isi/perbarui data supply chain dari Excel ke PostgreSQL
    node server.js            # atau perintah start yang biasa dipakai
    node scripts/testLayered.js   # tes validasi

Frontend (`lng-cost-fe`): jalankan seperti biasa dan buka halaman `/supplychain` (mode Layer 1/2/3).

Prasyarat data: Postgres (lokasi, kapal, OruCapex, forecast cuaca, **dan hasil seed di atas**), file BATNAS `.tif` seperti yang sudah dipakai `bathymetryService`. Tanpa seed, API mengembalikan HTTP 503 dengan petunjuk menjalankan seed.
Run pertama lambat (±1 menit) karena raster BATNAS dibangun dan disimpan di `data/layered/raster/`; run berikutnya ±2 detik.

### Sumber parameter dan pembaruan

Konfigurasi model dirakit `services/layered/configStore.js` dari tabel Prisma (lihat bagian "Data supply chain di PostgreSQL") dan di-cache per `SupplyChainDataVersion.version`. Rumus tetap di source code; koefisien, tabel site, kurva biaya, asumsi [A], TOM, dan definisi RC ada di tabel. Untuk mengubahnya: edit workbook atau `prisma/seedData/modelParameters.js`, jalankan seed, restart backend. Tidak ada edit lewat API atau JSON.

**Data aktif dalam perhitungan**:
- `Vessel`/`LngcOperatingParam`: kapasitas, kecepatan, charter, konsumsi, draft. 11 kapal lama di luar workbook tetap dipertahankan sesuai keputusan.
- `JettyLngcCostBand` (T1–T6) dan `FsruModuleCost` (S–XL) sebagai CAPEX dasar jetty; dikali faktor `SiteCondition` MS0–MS6. FSU diperlakukan seperti FSRU untuk modul jetty (berbasis storage) dan override matriks FSRU.
- `CapexCurvePoint` OFFSHORE_PIPE/ONSHORE_PIPE (interpolasi log-log), ORU/ORF.
- `RegasPumpCapex` (IDR → USD dengan `fx.idrPerUsd`): regas+pump darat RC-1/RC-2, interpolasi log-log pada demand MMSCFD dan ekstrapolasi dengan kemiringan segmen ujung.
- `FsruAsset` (own: CAPEX × CRF + OPEX/hari × 365; charter: TC × 365) dan `FsuCandidate` (own: CAPEX FSU × CRF + OPEX/tahun).
- Trestle: biaya unit steel/concrete dari Excel × faktor skenario S0–S4 (`TrestleScenarioFactor`).

**Batas validitas**: workbook mencampur basis harga dan tingkat confidence. T1–T5 setara 2022; T6 berbasis IFI 2012 (hold/low confidence). Kurva offshore 2023, onshore 2027. `FsruAsset.assetCapexValueM` (kolom `Asset_CAPEX_Value_m`) bercampur USD/EUR dan basis tahun berbeda sehingga **tidak** dipakai langsung; kalkulasi memakai kolom preferred 2022 ternormalisasi, dan 6 aset tanpa kolom tersebut tidak lolos filter. Nilai tidak otomatis diinflasikan ke satu tahun kecuali `analysisYear` diberikan. Tabel `TrestleScenarioCapex` (18.900 skenario) dan `SiteSensitivity` tersimpan sebagai referensi; model aktif memakai rumus faktor skenario, belum membaca tiap skenario. Sheet breakdown jetty, marine master, dan snapshot sheet tidak diimpor. Faktor site adalah sensitivitas, bukan batas keselamatan. Review engineering tetap diperlukan sebelum keputusan investasi.

**Biaya FSRU/FSU**: kandidat FSRU harus memenuhi `storageM3 >= max(7 × demandM3PerDay, LNGC_capacity × loadFactor, 10.000)` dan `sendoutMmscfd >= demandMmscfd`; FSU memakai syarat storage yang sama plus `scheduleGate = PASS`.

- FSRU own: `CAPEX FSRU × CRF + totalOpexUsdDay × 365`; charter: `tcBaseUsdDay × 365` (tanpa CAPEX kapal dan tanpa OPEX owned). Mode `ASSUMPTIONS.fsru.costMode` = `compare_own_and_charter` | `own_only` | `charter_only`.
- FSU (RC-2): `FSU Total CAPEX × CRF + OPEX/tahun`, ditambah jetty dan regas+pump darat.
- Nilai 2022 dinormalisasi dengan `biaya_tahun = biaya_2022 × (1 + inflationRate)^(analysisYear − 2022)`; default `inflationRate` 3%/tahun adalah asumsi screening. Draft FSRU memakai kolom draft bila ada, atau proxy; draft FSU memakai `fsu.draftM`.

## 2. Cara memakai halaman

1. **Parameter**: Top-K kapal, hari forecast, sampel Monte Carlo, charter/beli, dan pilihan titik tujuan (kosong = semua plant non-Papua).
2. **Jalankan Layer 1** → klasifikasi site MS0–MS6, konfigurasi RC-1..RC-4, 3 titik kritis, strategi P2P / milk-run / hub-spoke / hybrid, shortlist kapal.
3. **Jalankan Layer 2** → memakai shortlist Layer 1, menambah rute A* dua arah, respons cuaca (VWRM), TOM, inventori dinamis. Jika Layer 1 belum dijalankan, otomatis dijalankan.
4. **Jalankan Layer 3** → emisi, Monte Carlo, ranking akhir, perbandingan SC0/SC1/SC2, simulasi kapal termurah.
5. **Jalankan Semua** = 1→2→3 sekali jalan.
6. **Panel Kondisi Site**: pilih lokasi (bisa isi override angin/Hs/tide/arus) untuk melihat kelas site dan perbandingan CAPEX trestle vs offshore pipeline vs dredging.
7. **Simulasi (tab Layer 3)**: pilih lintasan, tekan Play. Kecepatan hasil model atau asumsi nominal, perlambatan bila cuaca tersedia, draft model, Hs dan angin tampil per titik. Data forecast mentah tidak dikirim ke browser.
8. Tab **Metrik** menampilkan waktu per tahap dan statistik cache; tab **Rumus** menampilkan dokumen rumus.

Perubahan parameter akan mereset run sehingga layer dihitung ulang.

## 3. API

Semua di bawah `/api/layered`:

| Method | Path | Fungsi |
|---|---|---|
| GET | `/catalog` | lokasi, kapal, level site, definisi RC, batas TOM |
| POST | `/site-critical` | `{locationId, overrides?}` → kelas site + titik kritis (LNGC & FSRU) |
| GET | `/config` | snapshot konfigurasi hasil rakitan dari tabel PostgreSQL + nomor versi data (hanya baca) |
| POST | `/layer1` `/layer2` `/layer3` | `{runId?, topK, forecastDays, ownership, stopIds, mcSamples, ...}` |
| POST | `/run-all` | menjalankan ketiganya |
| GET | `/metrics` | cache, baseline |
| POST | `/cache/clear` | kosongkan cache |
| GET | `/docs` | isi LAYERED_MODEL.md |

Parameter tambahan (di body): `demands {id: BBTUD}`, `vesselNames`, `fuelUsdPerTon`, `overrides`, `rasterStride`, `heatingValue`, `forecastEnd`, `analysisYear` (default tahun berjalan), `inflationRate` (default 0,03/tahun), `saveBaseline: true` (menyimpan metrik ke `data/layered/baselines`). Mode default FSRU `compare_own_and_charter` dapat diubah oleh admin melalui `ASSUMPTIONS.fsru.costMode`.

## 4. Arsitektur

    services/layered/
      siteData.js     akses konfigurasi per-permintaan (AsyncLocalStorage); tanpa nilai bawaan
      configStore.js  merakit konfigurasi dari tabel Prisma, cache per versi data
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

Kesimpulan: beberapa bagian telah diuji secara komputasi, tetapi implementasi dan validasi engineering belum lengkap; hasil tidak boleh dipakai sebagai dasar tunggal keputusan investasi atau operasi.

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
- *Tidak ada forecast*: pastikan data forecast tersedia dan lengkap; TOM menolak run dengan HTTP 422 bila data terminal tidak tersedia atau tidak lengkap.
- *Data belum di-seed (HTTP 503)*: jalankan `npx prisma migrate deploy` lalu `node prisma/seedLngSupplychain.js`.
- *Hasil tidak berubah setelah seed*: restart backend; kunci cache memuat `SupplyChainDataVersion.version`, atau tekan "Bersihkan cache".

## 9. Data referensi CAPEX di Prisma (ORU, ORF, pipa, konversi FSRU)

Tabel diisi oleh `node prisma/seedLngSupplychain.js` (idempoten). Excel hanya dibaca saat seed; runtime hanya membaca PostgreSQL.

Tambahan: `OruCapex` (tabel lama yang dipakai engine legacy `getDynamicOruCapex`) kini juga berisi 20 baris tahun 2025 (`province=IKK100`, kolom baru `capexIdr`, `basisNote`) dari sheet ORU; total 31 baris. `RegasModuleSpec` (C1A/C1B/C2: pompa, vaporizer, genset, CAPEX regas & metering) dan `LngcOperatingParam` (39 kapal: daya mesin, AE, GHG TtW, slip, MBL, dll.) berasal dari sheet *Regas dan Pump*, *Metering ORF*, dan *LNGC*.

Pemakaian di logika: ORU/ORF/konversi FSRU → CAPEX RC (Layer 1/2); `LngcOperatingParam.ttwGhgGco2ePerMj × LCV` → estimasi faktor emisi per kapal/leg di Layer 3, dengan LCV asumsi dan fallback generik yang ditampilkan jika input tidak tersedia. `RegasPumpCapex` kini dipakai untuk regas+pump darat RC-1/RC-2; `RegasModuleSpec` tersimpan sebagai referensi.

**Koreksi**: ORU SENA sudah memuat modul metering ORF (C1A: regas 96,99 M + metering 19,07 M = 116,06 M), sehingga ORU dan ORF **tidak dijumlahkan** lagi (versi sebelumnya double count). Aset FSRU kini berada di tabel `FsruAsset` dan kapal LNGC di `Vessel`, keduanya diisi oleh seed.

Tabel lama (dijelaskan sebelumnya):

| Tabel | Isi | Basis |
|---|---|---|
| `CapexCurvePoint` (`ORU_RESET`, `ORU_PLANT`, `ORF`, `OFFSHORE_PIPE`, `ONSHORE_PIPE`; seri `primary`/`alt`/`outlier`) | kurva x→y | ORU/ORF IDR 2025 (IKK 100%), offshore USD/m-inch 2023, onshore USD/inch 2027 |
| `OruModuleCombo` | 13 kombinasi modul ORU SENA (C1A, C1B, C2, ½ modul), vaporizer, pompa, kW, CAPEX | IDR 2025 |
| `FsruConversionOption` | 21 opsi konversi LNGC→FSRU + kolom regresi linear/poly2/poly3/terpisah | IDR 2025 |

Kurva pipa tersimpan di `CapexCurvePoint` dan dibaca langsung oleh `configStore` (versi data naik bersama seed).

**Rumus**
- ORU (sudah termasuk metering ORF) (USD) = CAPEX_ORU / `idrPerUsd` × (1+i)^max(0, tahunAnalisis−2025). Tidak ada penskalaan IKK karena data sudah IKK 100%.
- Pemilihan opsi: ambil opsi **termurah dengan kapasitas ≥ demand** (kendala kapasitas eksplisit; data tidak monoton, mis. 4,1 MMSCFD lebih murah dari 2,2). Di atas rentang data: C = C_maks × (Q/Q_maks)^0,6.
- Demand MMSCFD = BBTUD × 1000 / heatingValue (default 1050 BTU/scf).
- Pipa offshore = harga(L km, interpolasi log-log) × L(m) × diameter(in). Pipa onshore = harga(L m) × diameter(in) × L(m). Contoh 6" × 10 km = 37,8356 × 6 × 10.000 = USD 2,27 juta.
- Konversi FSRU (dipakai pada mode *own* bila tidak ada FSRU benchmark yang cocok): bebas → regresi linear; user memilih 1–2 kapal → polinomial derajat 2; interpolasi linear antar baris, di luar rentang pangkat 0,6.
- Contoh: demand 5 MMSCFD → ORU `1x 1/2 C2` (6,84 MMSCFD) Rp93,25 M ≈ USD 5,83 juta (kurs 16.000, 2025; sudah termasuk metering).

**Asumsi yang perlu dikonfirmasi**: kurs `idrPerUsd` default 16.000 (bisa dikirim di body request); ORU sudah mencakup ORF (tidak dijumlahkan); jalur legacy dan layered memperlakukan IKK berbeda (legacy memakai rasio IKK, layered tidak karena data IKK 100%); seri ORF utama = kolom *Total CAPEX* (13 titik), tabel ke-3 disimpan sebagai `outlier` dan tidak dipakai; pipa onshore 2027 dan offshore 2023 belum disamakan tahun basisnya.
