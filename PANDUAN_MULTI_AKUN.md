# Panduan: 5 akun MT5 dalam satu server Netlify

Satu aplikasi Netlify memantau dan mengeksekusi banyak akun Exness sekaligus. Keputusan masuk/keluar varian Lab dihitung **sekali**, lalu diteruskan ke tiap akun dengan lot, risiko, batas rugi harian, kill switch, dan antreannya sendiri.

## Cara kerja singkat
- Setiap EA mengirim nomor akunnya (header `x-ea-account`). Server menyimpan data tiap akun di penyimpanan terpisah (`mt5-a-<nomor akun>`), jadi perintah dan laporan tidak pernah tercampur.
- Akun **terdaftar otomatis** (mode OFF) saat EA pertama kali melapor. OFF berarti tidak ada order apa pun sampai Anda mengubahnya di dashboard.
- Semua pengaturan akun (mode, varian, risiko, modal, maks posisi, batas rugi harian) ada di dashboard, bagian **Pusat Komando Akun** (khusus pemilik, perlu password).
- Akun tunggal lama (EA tanpa header) tetap berjalan seperti sebelumnya.

## Pemasangan per akun (ulangi untuk tiap akun)
1. Buka MT5 untuk akun itu (satu terminal per akun; bisa 5 terminal di satu PC/VPS dengan folder data masing-masing).
2. Salin `exness/AI_Exness_Bot.mq5` ke `MQL5/Experts`, **kompilasi ulang** di MetaEditor (versi ini mengirim nomor akun).
3. Tools → Options → Expert Advisors → centang *Allow WebRequest* dan tambahkan URL Netlify Anda.
4. Pasang EA di satu chart (simbol bebas). Isi `ServerBaseUrl` (alamat Netlify Anda + `/.netlify/functions`) dan `EaKey` yang sama untuk semua akun.
5. Isi `SpecSymbols` dengan nama simbol persis di Market Watch akun itu (mis. `BTCUSDm,ETHUSDm,XAUUSDm,EURUSDm,USDJPYm`).
6. Dalam beberapa detik akun muncul di dashboard.

## Input EA yang disarankan untuk akun real
| Input | Nilai | Alasan |
|---|---|---|
| `EnableExecution` | `true` hanya setelah uji DRY-RUN | pengaman utama |
| `DryRun` | `false` hanya saat akun siap LIVE | pada `true`, EA hanya memvalidasi |
| `MaxTotalActive` | `5` (>= maks posisi aktif di dashboard) | EA memblokir bila lebih; batas ini yang memunculkan "Batas total posisi/order aktif EA tercapai" |
| `MaxRiskPct` | `2.0` | batas keras: EA menolak order berisiko lebih besar walau dashboard salah isi |
| `MaxDailyLossPct` | `50.0` (bawaan 50; turunkan bila ingin lapis kedua lebih ketat) | EA memblokir order baru bila ekuitas turun sebesar ini dari awal hari; lapis kedua di luar batas rugi harian dashboard |
| `AllowLiveAccount` | `true` hanya untuk akun real yang sudah diuji | |

## Gerbang server (Netlify → Environment variables)
`EA_KEY`, `APP_PASSWORD`, `AUTO_TRADE_ENABLED=true`, `MT5_ORDERS_ENABLED=true`, dan untuk akun REAL juga `MT5_ALLOW_LIVE=true`. Dashboard menampilkan peringatan kuning bila ada yang belum aktif.

## Profil risiko (tombol di Pusat Komando)
| Profil | Risiko/trade | Maks posisi | Batas rugi harian | Untuk |
|---|---|---|---|---|
| Konservatif | 0,5% | 2 | 3% | akun real baru/kecil (default) |
| Seimbang | 1% | 3 | 5% | setelah beberapa minggu hasil stabil |
| Agresif | 2% | 4 | 8% | hanya bila siap menanggung drawdown besar |

Winrate 30–50% berarti rugi beruntun 8–10 kali wajar terjadi. Pada risiko 2%, 10 SL beruntun ≈ −18% modal; pada 5% ≈ −40%.

## Urutan penerapan yang aman
1. **OFF → DRY-RUN** untuk semua akun (tombol *Rencana N akun otomatis* mengisi varian berbeda per akun, mode DRY-RUN, profil Konservatif). Biarkan beberapa hari dan bandingkan log.
2. Pilih satu akun, uji **LIVE** di **akun demo** dulu: pastikan order terpasang, SL/TP benar, dan lot sesuai.
3. Naikkan ke akun real satu per satu, mulai dari yang risikonya paling kecil. Jangan menyalakan semua akun real sekaligus.
4. Pantau **Matriks risiko akun**: status AMAN / PERHATIAN / BATAS RUGI / OFFLINE / KILL. Kill switch per akun menghentikan order baru tanpa mengganggu akun lain.

## Catatan penting
- Akun dengan modal kecil sering ditolak karena lot minimum broker melebihi anggaran risiko (cek log akun). Gunakan "Modal alokasi" atau mode lot minimum dengan sadar akan risikonya.
- Tiap akun dengan varian yang sama menerima sinyal yang sama; memakai varian berbeda per akun hanya mengurangi, bukan menghilangkan, ketergantungan pada satu sinyal.
- Hasil Lab adalah simulasi dengan data singkat dan banyak varian: varian teratas cenderung terlalu optimis (lihat studi di tab "Variasi Perbaikan AI").
