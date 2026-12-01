# Sistem Presensi Mahasiswa Magang — Badan Penghubung Provinsi Jawa Tengah

Aplikasi web Node.js + SQLite dengan login mahasiswa/admin, QR dinamis bertanda tangan server, validasi GPS tiga titik (radius 100 meter), pencatatan akurasi, anti-presensi-ganda, jam kerja fleksibel, rekap bulanan, dan ekspor CSV.

## Aturan jam kerja (konfigurasi final)

- Presensi masuk dibuka mulai **07.30 WIB**.
- Flexi time sampai **08.30 WIB**; terlambat jika waktu server melewati 08.30:00 WIB.
- Kerja efektif **8 jam 15 menit (495 menit)**.
- Istirahat **30 menit**, tidak dihitung sebagai kerja efektif.
- Total waktu dari presensi masuk sampai target pulang adalah **8 jam 45 menit (525 menit)**.
- Target pulang = jam masuk aktual + 525 menit. Contoh: masuk 08.30, target pulang 17.15 WIB.
- Pulang sebelum target tetap tercatat, tetapi ditandai pulang lebih awal/durasi belum terpenuhi.
- Seluruh waktu memakai jam server zona `Asia/Jakarta`.

## Tiga titik validasi GPS

| Titik | Latitude | Longitude |
|---|---:|---:|
| 1 | -6.253380747309959 | 106.80758682140858 |
| 2 | -6.303307995191641 | 106.89567714747835 |
| 3 | -6.170888085305883 | 106.80531900435598 |

Mahasiswa dapat presensi jika berada maksimal 100 meter dari salah satu titik. Koordinat, akurasi GPS, titik terdekat, dan jarak dicatat. GPS spoofing pada perangkat yang dimodifikasi tidak dapat dicegah sepenuhnya.

## Fitur

- Login mahasiswa dengan NIM dan password bcrypt.
- Login admin dari kredensial environment.
- QR dinamis bertanda tangan server dan kedaluwarsa otomatis.
- Presensi masuk/pulang dan pencegahan presensi ganda per tanggal.
- Validasi salah satu dari tiga titik GPS.
- Riwayat presensi, target pulang, durasi aktual, dan status terlambat.
- Dashboard rekap bulanan dan ekspor CSV (dengan mitigasi formula injection).

## Menjalankan aplikasi

1. Gunakan Node.js 20 atau lebih baru.
2. Ekstrak proyek, lalu jalankan `npm install`.
3. Salin `.env.example` menjadi `.env`.
4. Ganti `JWT_SECRET`, `QR_SECRET`, dan `ADMIN_PASSWORD` dengan nilai acak/kuat. Jangan gunakan password contoh.
5. Jalankan `npm test` untuk pengujian aturan jam kerja.
6. Jalankan `npm start`, lalu buka `http://localhost:3000`.
7. Untuk digunakan dari HP, deploy ke server dengan HTTPS karena kamera dan GPS browser memerlukan secure context.

## Penggunaan awal

- Login admin menggunakan `ADMIN_USERNAME` dan `ADMIN_PASSWORD` di `.env`.
- Tambahkan mahasiswa dari dashboard; password awal minimal 8 karakter.
- Tampilkan QR dinamis di layar petugas; mahasiswa login lalu scan QR untuk masuk dan pulang.
- Unduh laporan bulanan dalam format CSV yang dapat dibuka dengan Excel.

## Batasan dan kesiapan produksi

- Ini paket aplikasi untuk instalasi dan uji coba, bukan situs yang sudah online.
- Pengujian otomatis yang disertakan mencakup rumus target pulang, durasi elapsed, dan batas keterlambatan. Uji perangkat fisik, GPS di tiga lokasi, kamera, HTTPS, dan beban pengguna masih harus dilakukan di lingkungan kantor.
- Kalender hari kerja, libur, izin, dan cuti belum dimasukkan; karena itu sistem belum boleh menyimpulkan ketidakhadiran dari hari tanpa data.
- Belum tersedia reset password mandiri, impor Excel, audit log admin, backup otomatis, dan proteksi GPS spoofing tingkat perangkat.
- Database SQLite berada di folder proyek; atur backup berkala dan batasi akses server.
