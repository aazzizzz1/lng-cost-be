# Model Supply Chain LNG 3 Layer

Kode: `services/layered/` dan `services/supplychainLayers.js`. API halaman: `/api/supplychain/layers/*`. Halaman: `/supplychain`.
Tanda **[A]** = asumsi yang disimpan di tabel `ModelParameter` (diisi dari `prisma/seedData/modelParameters.js` oleh seed); saat run, model mengambil snapshot versi aktif dari database. Workbook Excel tidak dibaca oleh program ketika berjalan. Data cuaca Copernicus hanya diproses di backend.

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

Pada halaman supply chain, opsi historis mengganti Hs dan W classifier dengan maksimum terpisah dari grid PostgreSQL dalam radius pengguna selama hingga 20 tahun tersedia (`W_kn = W_m/s × 3600/1852`). Grid, waktu, periode, dan kelengkapan ditampilkan. Maksimum dapat berasal dari waktu/grid berbeda, sehingga vektor ini adalah sensitivitas konservatif input cuaca, bukan kejadian simultan. Arus/pasut dan fitur lain masih memakai asumsi; nearest-centroid bukan aturan desain dan tidak dijamin monoton terhadap ekstrem. Observasi di atas W atau Hs MS6 ditolak. Level hasil dapat memengaruhi rencana infrastruktur dan sub-engine Layer 2/3, tetapi bukan pemilihan kapal atau routing engine lama. Lihat README_LAYERED untuk penggunaan dan batasannya.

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
| RC-2 | FSU – Jetty – Regas darat – ORF – Pipeline darat – User |
| RC-3 | FSRU – Jetty – Trestle – ORF – Pipeline darat – User |
| RC-4 | FSRU – Jetty – Offshore Pipeline – ORF – Pipeline darat – User |

Sebagian komponen masih menggunakan biaya skala `C = C_ref (Q/Q_ref)^α` atau asumsi screening. Regas/pump memakai tabel `RegasPumpCapex` dengan interpolasi/ekstrapolasi log-log; ORF menggunakan titik kapasitas layak termurah seri utama `CapexCurvePoint`, atau ekstrapolasi 0,6 di atas rentang. Dipilih RC dengan annual terendah yang lolos kendala model (trestle > 8.000 m = tidak layak).
Demand m³/hari = BBTUD × 1000 / 22,4. Contoh 3,6 BBTUD → 160,7 m³/hari.

Untuk RC-3/RC-4, kapasitas FSRU penerima diseleksi terpisah dari kapasitas LNGC pengangkut:

    storage_req = max(7 × demand_m3_per_day, LNGC_capacity × loadFactor, 10.000 m³)
    asset layak ⇔ storage_asset ≥ storage_req ∧ sendout_asset ≥ demand_MMSCFd
    biaya own = CAPEX_2022 × (1+i)^(Y−2022) × CRF + OPEX_2022_per_day × 365 × (1+i)^(Y−2022)
    biaya charter = TC_base_2022_per_day × 365 × (1+i)^(Y−2022)

`Y` adalah `analysisYear` (default tahun berjalan), `i` adalah `inflationRate` (default 3%). Ukuran terminal menggunakan `storage_asset`; kapasitas LNGC hanya kendala agar satu muatan LNGC pada load factor model dapat diterima. Own dan charter dihitung sebagai alternatif, bukan dijumlahkan; opsi dengan total annual cost RC terendah dipilih. Biaya charter tidak memiliki vessel CAPEX atau owned OPEX tambahan. Ketika tidak ada benchmark yang memenuhi storage/sendout, konfigurasi FSRU dinyatakan tidak layak dan alasan ditampilkan; fallback generik hanya digunakan jika katalog benchmark kosong. `FSRU_V2` tidak memiliki draft numerik pada kolom yang dipetakan, sehingga draft 9 m tetap menjadi proxy screening dan UKC ditambahkan seperti biasa.

Untuk RC-2, kandidat FSU harus memenuhi batas storage di atas, memiliki CAPEX dan OPEX valid, serta `scheduleGate = PASS`. Karena tahun basis harga FSU tidak diketahui, CAPEX dan OPEX diambil tanpa eskalasi dan hasil menandai tahun basis sebagai tidak diketahui. Regas/pump dihitung terpisah dari ORF; input ORF memakai nilai metering dari kurva ORF, bukan total ORU yang sudah mencakup regas/pump.

Matriks utama mengganti seluruh CAPEX dan OPEX penerima engine dengan biaya RC, sambil mempertahankan bagian terminal muat dan biaya kapal. Rumus, contoh numerik dan pengecualian hub-spoke dijelaskan di README_LAYERED, bagian **Rekonsiliasi biaya matriks Layer 1**. Risiko belum diterapkan ke RC pengganti; annualisasi engine (`CAPEX/N`) dan RC (`CAPEX×CRF`) berbeda. Pemakaian satu kapal referensi pada semua lokasi, P2P terpisah dan pilihan satu topologi dalam matriks utama membatasi interpretasi hasil. Matriks hybrid gabungan opsional diuraikan pada bagian topologi.

### 1.4 Topologi

Terdapat dua jalur yang berbeda. Untuk matriks dan peta engine lama, point-to-point dihitung sebagai run terpisah per titik dan digabung menurut peringkat; milk-run memakai satu run multi-drop; hub-spoke memakai mother dan feeder; mode `hybrid` memilih **satu** topologi termurah per skenario. Jalur ini belum menjadwalkan P2P sekuensial atau mencampur metode pada rute yang berbeda.

Secara opsional tersedia **matriks hybrid gabungan** terpisah untuk 2–5 tujuan: subset engine legacy dievaluasi pada setiap skenario risiko, MS dan RC; subset-DP memilih partisi, biaya asal dan receiving legacy dikeluarkan per cluster, dan biaya asal bersama yang diisi pengguna ditambahkan sekali. Biaya fasilitas transfer tambahan hub juga diisi pengguna. RC dihitung untuk kapal yang melayani setiap titik. Kandidat dibatasi hasil legacy dan risiko tidak diterapkan pada RC, asal bersama dan transfer hub. Pemenang satu sel SC/MS/RC yang dipilih eksplisit dapat diteruskan ke peta sketsa dan Layer 2 dengan kapal dan urutan yang sama; tidak ada optimasi ulang seluruh sel di Layer 2. Rumus biaya campuran, risiko tumpang tindih dan batasannya ada di README_LAYERED.

Sub-engine layered mandiri memiliki model partisi klaster dengan rumus screening `armada = ceil(hari_kapal_tahunan / hari_operasi_tahunan)`, `siklus = jarak/(v·24) + hari_pelabuhan·n`. BBM laut Layer 1 memakai rata-rata tarif voyage dan ballast per hari dari `Vessel`; tarif port call dan interval maksimum juga merupakan asumsi model. Model partisinya:

      min Σ_C cost(C)  s.t. klaster saling lepas, ∪C = semua titik,
                           kapasitas kapal ≥ kargo, draft ≤ batas terminal, interval ≤ 45 hari

  Diselesaikan dengan subset-DP (`dp[mask] = min dp[mask∖S] + cost(S)`), pruning bila cost(S) tak layak; algoritma partisi diuji terhadap brute force. Pada mode hybrid, halaman Layer 1 kini menampilkan partisi bebas dan shortlist per kapal utama yang sama dengan input Layer 2. Ini terpisah dari peta/matriks engine lama. Pool kapal berasal dari shortlist engine lama; urutan kelompok di atas delapan titik tidak dicari secara penuh. Hasil bukan bukti optimum global atau kelayakan operasi; jadwal, STS, sumber daya bersama dan UKC aktual belum terintegrasi.

Pada halaman supply chain, CP1 membandingkan topologi per skenario, CP2 membandingkan akses trestle/pipa laut/dredging, dan CP3 membandingkan RC per level site. Nilainya bergantung input dan versi data.

### 1.5 Rencana nominal satu port call

Panel Layer 1 menyediakan rencana tersimpan untuk satu kegiatan loading, unloading, atau STS dengan data eksplisit pengguna. `t_mulai = max(t_kapal, t_sumber_daya, t_counterpart_STS)` dan `t_transfer = V / min(R_pengirim, R_penerima, R_jalur)`. Tahapan pendekatan, berthing, mooring, persiapan, transfer, penyelesaian, unmooring dan unberthing dihitung berurutan. Rencana ini belum digunakan oleh optimizer dan tidak membuktikan kelayakan: cuaca, UKC, kompatibilitas, manuver counterpart dan antrean belum dijadwalkan.

Simulator terpisah membaca rencana loading, unloading dan STS milik pengguna pada satu lokasi untuk satu aset inventori; jadwal yang tumpang tindih ditolak. Pada STS aset yang dihitung adalah counterpart yang namanya dicocokkan persis; kesamaan nama bukan pembuktian identitas. Selama tahap transfer, laju `r_in` atau `r_out` = volume / durasi tahap. Untuk `h` jam dengan laju konstan, `k = −ln(1 − BOR_harian)/24`, `q = r_in − r_out − demand_harian/24`, dan jika stok tidak habis, `I(h) = I(0)e^(−kh) + q(1−e^(−kh))/k` (jika `k=0`, `I(h)=I(0)+qh`). Di luar transfer keluar, setelah stok mencapai nol selisih demand dan pasokan menjadi unmet. Transfer keluar yang tidak dapat dilaksanakan bersama demand ditolak, demikian pula pelampauan kapasitas. Simulasi ini belum terhubung ke optimizer atau inventori Layer 2 dan tidak memodelkan neraca kapal lawan, rangkaian mother–feeder, cuaca atau UKC. Rincian input, keterbatasan dan uji ada di README_LAYERED.

Opsional, evaluasi privat satu lokasi menggunakan neraca jadwal yang sama untuk setiap kandidat Layer 2, dengan kapasitas RC dan demand kandidat. Kandidat yang tidak cocok dengan kapal rencana ditandai; kandidat yang dapat dievaluasi diurutkan berdasarkan service level horizon, bukan biaya jadwal. Ini evaluasi tambahan dan tidak mengubah run Layer 2: neraca mother–feeder dua sisi, rute-waktu, cuaca, UKC dan biaya jadwal tetap belum terhubung. Lihat README_LAYERED, **Evaluasi jadwal pada kandidat Layer 2**.

## 2. Layer 2

### 2.1 Rute: bidirectional A*
Grid BATNAS (max-pool, stride 6 ≈ 0,01°). Sel dengan kedalaman < draft + allowance grid (2 m) diblok. Pencarian maju dan mundur, berhenti saat `min f_forward ≥ μ` atau `min f_backward ≥ μ` (μ = biaya sambungan terbaik). Heuristik Euclidean pada grid menggunakan resolusi NM → hasil sama dengan A* satu arah pada 60 grid acak yang diuji. Kunci cache rute tidak bergantung arah.

Penyederhanaan rute mempertahankan belokan; titik awal dan akhir dapat disnap dari lokasi ke air. Sambungan hasil snap tidak diperiksa terhadap kedalaman; bila A* gagal, jarak perkiraan fallback dilabeli dan bukan rute yang diperiksa. Untuk sel A* yang dilalui, panel melaporkan `minDepth − ceil(draft×2)/2 − 2 m` sebagai margin screening grid, bukan audit UKC. Pasut, datum, squat, gerak, survei resmi dan keselamatan navigasi belum dibuktikan. Geometri playback adalah sampel dan dapat memotong belokan. Lihat README_LAYERED, bagian **Screening kedalaman grid sepanjang rute Layer 2**.

### 2.2 VWRM — respons cuaca
Kecepatan efektif `v = v_nom · (1 − loss(Hs, angin, draft))` (`weatherService.calcSpeedLoss`), memakai komponen magnitudo, bukan arah angin/gelombang:

    jam_aktual = Σ_segmen  jarak_i / v_i
Contoh: v_nom 13 kn, Hs 1,54 m, angin 11 kn → v = 11,51 kn (loss 11,5 %). Rute 1.445,6 NM: nominal 111,2 jam, aktual 126,2 jam (+15 jam).
Draft: bermuatan = draft kapal, ballast = 0,55 × draft **[A]**. Delapan skenario memakai indeks mulai `floor(s × T / 8)`, s=0..7, dari T frame forecast berinterval tiga jam. Untuk sub-langkah sampai 5 NM, indeksnya `indeks_mulai + floor(jam_berlalu / 3)`; jam berlalu mencakup segmen sebelumnya dan asumsi waktu pelabuhan setelah setiap tujuan, tetapi tidak memasukkan waktu muat awal. Forecast tidak diulang bila melewati akhir rentang. Nilai yang hilang atau di luar rentang memakai kecepatan nominal sebagai asumsi dan menghasilkan risiko `UNKNOWN`; biaya dan waktu yang memakai asumsi ini bukan hasil cuaca terverifikasi. Rute fallback juga memakai jarak perkiraan × circuity, kecepatan nominal dan risiko `UNKNOWN`.

Playback memakai skenario mulai di tengah rentang forecast, bukan rata-rata delapan skenario. Jamnya memasukkan waktu kunjungan dan tunggu model di setiap tujuan tetapi animasi tidak memeragakan berhenti atau aktivitas. Cuaca hilang/tidak dievaluasi ditampilkan tanpa Hs, angin atau persentase perlambatan; grafik terputus. Rencana nominal kunjungan Layer 1 belum dipakai di sini.

### 2.3 TOM — Terminal Operability Model
Tiap tahap N (navigasi), M (mooring), T (transfer) punya batas operasi (Hs, angin, arus). Hs di terminal = Hs laut terbuka × faktor shelter eksposur (E1 0,25; E2 0,35; E3 0,5; E4 0,7) **[A]**.

    Op_s = fraksi frame yang memenuhi batas tahap s
    Op_all = fraksi frame yang memenuhi batas N, M dan T secara bersamaan
    hari tunggu per kunjungan = (1 − Op_all)/Op_all × 0,5 hari **[A]**

Jika forecast tidak tersedia/tidak lengkap atau Op_all = 0, TOM menolak run (HTTP 422) karena angka waktu tunggu tidak dapat ditentukan dengan rumus ini. Batas dan shelter di atas masih asumsi screening, bukan jendela operasi tervalidasi. Perhitungan belum menjadwalkan aktivitas loading, unloading, berthing, unberthing atau STS; Layer 2 dan 3 menandai kelayakan operasi `UNKNOWN`.

### 2.4 Inventori dinamis (365 hari, seed tetap)
    q_diterima = min(q_ditawarkan, max(0, 0,95 × tank − I_awal))
    BOG = (I_awal + q_diterima) × BOR_harian
    d_terpenuhi = min(d, I_awal + q_diterima − BOG)
    I_akhir = I_awal + q_diterima − BOG − d_terpenuhi
    service level = 1 − unmet / demand total
Penalti stockout 20 USD/MMBtu **[A]**; layak bila service level ≥ 0,98. Untuk tiap tujuan, deviasi stokastik sampel berasal dari waktu penyelesaian tujuan tersebut relatif terhadap rata-rata delapan skenario, ditambah sampel badai berdasarkan operabilitas TOM. Durasi pelabuhan sebelumnya memengaruhi slot forecast perjalanan; tunggu TOM rata-rata yang konstan tidak muncul sebagai deviasi setelah pemusatan. Ini tetap simulasi stok harian perkiraan, bukan jadwal transfer, alokasi muatan atau sinkronisasi mother–feeder.

Grafik kandidat teratas Layer 2 menampilkan nilai akhir setiap hari dan volume penerimaan yang benar-benar berasal dari simulasi tersebut; penggeser menunjukkan neraca hari yang dipilih. Stok awal diasumsikan 60% kapasitas; safety stock 15% dan batas penerimaan 95%. Contoh: kapasitas 1.000 m³, stok awal 389,06 m³, tawaran 1.000 m³, BOR 1% dan demand 100 m³: diterima 560,94 m³, ditolak 439,06 m³, BOG 9,5 m³ dan stok akhir 840,5 m³. BOG ini hanya kehilangan inventori, bukan neraca energi atau BBM kapal.

Annual L2 = kapal(+delay) + terminal + transship + penalti.

### 2.5 BBM kapal per fase

Untuk setiap leg, `n = volume_tahunan / (kapasitas_kapal × loadFactor)`. Durasi laut laden dan ballast dijumlahkan per segmen kemudian dirata-rata atas delapan skenario. Hari sandar = jumlah port call × hari/kunjungan + hari tunggu TOM. Tarif harian masing-masing fase berasal dari `Vessel` di PostgreSQL:

    BBM_ton_tahun = n × (hari_laden × voyageTonPerDay
                         + hari_ballast × ballastTonPerDay
                         + hari_sandar × berthTonPerDay)
    biaya_BBM_USD_tahun = BBM_ton_tahun × harga_tunggal_USD_per_ton

Misalnya n=2; hari laden=1, ballast=4, sandar=2; tarif masing-masing 30, 10, 4 t/hari. Hasilnya `2 × (1×30 + 4×10 + 2×4) = 156 t/tahun`; harga 500 USD/t menghasilkan 78.000 USD/tahun. Harga tunggal adalah input pengguna atau asumsi database, bukan harga terpisah untuk masing-masing jenis BBM. Tarif per hari tidak dipengaruhi kecepatan mesin; perubahan cuaca memengaruhi durasi. Segmen sebelum pulang dianggap laden meskipun kapal multi-drop mengurangi muatan. Fallback rute memakai durasi nominal dan risiko cuaca UNKNOWN.

Basis fisik dan jenis bahan bakar angka Revised Fuel di workbook perlu diverifikasi; model belum menghitung natural BOG, forced LNG, pilot MDO, backup oil, neraca energi atau pengurangan kargo akibat pembakaran. Perubahan biaya L1→L2 mencakup perubahan metode selain cuaca, sehingga bukan isolasi efek cuaca. Panduan input dan uji ada di README_LAYERED.

Secara terpisah, panel rencana menghitung neraca satu kapal dengan tarif gas dan MDO per fase dari input pengguna dan tahapan port-call/STS tersimpan. Untuk massa cair `M`, transfer `q`, BOR `k = −ln(1−BOR_harian)/24` dan konsumsi gas `g`: `dM/dt = q − max(kM,g)`. BOG alami `kM` diprioritaskan; jika kurang, sisanya forced LNG dari muatan, dan jika lebih, surplus dicatat tanpa menentukan penanganannya. Ini menggunakan laju konsumsi yang diberikan, bukan model daya/energi mesin; data, counterpart dan hasil belum divalidasi atau dihubungkan ke optimizer maupun BBM Layer 2. Batas, contoh dan cara pakai ada di README_LAYERED.

## 3. Layer 3
- Emisi kapal screening: `E_kapal = Σ_leg BBM_ton_leg × faktor_leg`; `faktor_leg = TTW_gCO2e_MJ × LCV_MJ_kg / 1000`. TTW berasal dari `LngcOperatingParam` terhubung ke kapal; LCV 49,5 LNG atau 42,7 MDO/HFO adalah asumsi kode. Bila data tidak tersedia atau jenis tidak dikenali, model menggunakan faktor generik `ModelParameter` dan menampilkan alasan. Contoh mother 10 t, TTW 80, LCV 49,5 dan feeder 20 t, TTW 70, LCV 42,7 menghasilkan 99,38 tCO₂e. `shipCo2T` adalah nama API lama untuk estimasi CO₂e, bukan CO₂ murni.
- Methane slip `= lngSlipFrac × kargo × ch4TonPerM3Lng × gwpCh4`; regas `= energi_MMBtu × regasKgPerMmbtu / 1000`; embodied `= CAPEX_USD × embodiedKgPerUsdCapex / 1000 / tahun` **[A]**. Karena cakupan methane tambahan dapat tumpang tindih dengan TTW, methane ditampilkan terpisah dan tidak ditambahkan. Subtotal screening = kapal + regas + embodied, dan intensitas subtotal = `subtotal_tCO2e × 10^6 / (MMBtu × mjPerMmbtu)`. Total dan intensitas total dikembalikan `null`, bukan nol; subtotal bukan LCA maupun batas bawah tervalidasi. Seluruh hasil berstatus `UNKNOWN`; BBM belum dipisahkan per jenis dan LCV bukan data spesifik kapal.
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

Seluruh parameter ada di tabel Prisma (`ModelParameter`, `SiteCondition`, `TrestleScenarioFactor`, `JettyLngcCostBand`, `FsruModuleCost`, `FsruAsset`, `FsuCandidate`, `ReceivingConfig`, `RegasPumpCapex`, `CapexCurvePoint`, dll.). Formula tetap di source code; tidak ada JSON konfigurasi dan tidak ada API untuk mengubah parameter.

1. Terapkan schema: `npx prisma migrate deploy`.
2. Isi/perbarui data: `node prisma/seedLngSupplychain.js` (`--dry-run` untuk cek). Workbook hanya dibaca saat seed, bukan saat aplikasi menghitung. Nilai [A]/asumsi ada di `prisma/seedData/modelParameters.js`.
3. Restart backend. Versi data (`SupplyChainDataVersion`) naik setiap seed dan menjadi bagian kunci cache, jadi hasil lama tidak terpakai.
4. Run yang sudah dimulai mempertahankan snapshot konfigurasi awal agar satu kalkulasi tidak mencampur parameter.

Daftar tabel, definisi RC-1..RC-4 (RC-2 = FSU), dan langkah deployment server ada di [README_LAYERED.md](./README_LAYERED.md).

Kualitas sumber berbeda: LNGC T6 berstatus hold/low confidence (basis IFI 2012), T1–T5 planning basis setara 2022; pipeline offshore basis 2023 dan onshore basis 2027; biaya concrete trestle hanya satu referensi dan FX perlu diverifikasi. Anchor OPEX marine ber-confidence rendah dan mengecualikan dredging. Faktor S0–S4 adalah sensitivitas, bukan batas operasi atau keselamatan. Basis tahun FSU tidak diketahui (tanpa inflasi). `Asset_CAPEX_Value_m` FSRU bercampur mata uang/basis sehingga kalkulasi memakai kolom preferred 2022. Jangan memakai output sebagai estimasi investasi final sebelum review scope, tahun harga, FX, pajak, contingency, dan validasi vendor/engineering.

Setiap perubahan engineering wajib mencatat sumber, satuan, tahun harga, pemilik/reviewer, serta alasan. Eskalasi inflasi harus dilakukan satu kali saja. Jangan mengubah formula hanya untuk memaksa hasil cocok dengan workbook tanpa pemeriksaan asumsi dan satuan.
