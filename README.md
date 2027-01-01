# Lumbung

**Simpan hasilnya, tumbuhkan asetnya.**

Lumbung adalah aplikasi keuangan pribadi open source berbahasa Indonesia. Namanya diambil dari lumbung padi: tempat menyimpan hasil panen supaya cukup sampai musim berikutnya, sekaligus tempat benih untuk ditanam lagi.

![Halaman Catatan Harian](docs/budgeting.png)

## Fitur

- **Catatan Harian**: catat pemasukan dan pengeluaran, pilih kategori, ambil dari budget tertentu, dan langsung lihat sisanya. Ada jatah aman per hari untuk belanja harian.
- **Foto struk**: kamera dibuka, struk dibaca AI, form terisi. Kamu memeriksa dulu sebelum menyimpan. Foto tidak disimpan.
- **Alokasi Gaji**: rencana pembagian gaji per bulan, checklist gajian, rencana 12 bulan.
- **Portofolio**: saham IDX dan AS, emas, reksa dana, obligasi, kas, dengan harga otomatis.
- **Rencana dan ketahanan**: tujuan, proyeksi, dana darurat bertingkat, uji ketahanan, proteksi, wishlist.
- **Multi-pengguna**: username dan kata sandi dengan captcha, atau login Google.
- **Claude (MCP)**: catat dan tanya keuanganmu lewat Claude memakai token pribadi.
- **Datamu milikmu**: ekspor, impor, dan hapus akun kapan saja. Bisa dijalankan di server sendiri.

## Jalankan di komputer atau server sendiri

Butuh Docker. Tidak butuh akun apa pun.

```bash
git clone https://github.com/fdfarrel23/Lumbung.git
cd Lumbung
docker compose up -d --build
```

Buka <http://localhost:8787> dan buat akun. Pengguna pertama menjadi satu-satunya pengguna, kecuali kamu mengubah `REGISTRATION`. Semua data ada di satu berkas SQLite di volume `lumbung-data`.

Akses dari HP, HTTPS, cadangan, pembaca struk lokal, login Google, dan pemasangan di Cloudflare dijelaskan di **[panduan self-host](docs/SELF-HOSTING.md)**.

## Pengembangan

```bash
npm install
npm start             # Node + SQLite di http://localhost:8787
npm test              # tes logika, login, dan isolasi antar pengguna
npm run typecheck
```

Butuh Node 22.18 atau lebih baru. Untuk mencoba versi Workers: `npm run db:migrate:local && npm run dev`.

```
public/        halaman aplikasi (index.html) dan halaman masuk (auth.html)
src/app.ts     rute HTTP dan pekerjaan berkala, dipakai kedua platform
src/index.ts   titik masuk Cloudflare Workers
src/server.ts  titik masuk Node/Docker (SQLite lewat src/sqlite.ts)
src/db.ts      isolasi data antar pengguna
src/auth.ts    akun, sesi, Google, token
src/spending.ts, src/receipt.ts   Catatan Harian dan foto struk
```

Aturan terpenting saat menambah fitur: semua query ke tabel data pengguna memakai `:uid`. `TenantDB` menolak query yang lupa menuliskannya, dan tabel baru harus didaftarkan di `TENANT_TABLES`.

Keputusan produk dan rencana berikutnya ada di [docs/PRODUK.md](docs/PRODUK.md). Cara melaporkan celah keamanan ada di [SECURITY.md](SECURITY.md).

## Batasan

- Harga berasal dari endpoint publik Yahoo Finance dan Kontan, yang bisa berubah atau membatasi permintaan. Harga emas Antam diisi manual.
- Insight dan proyeksi adalah hitungan berbasis asumsi, bukan prediksi dan bukan nasihat investasi.

## Lisensi

[MIT](LICENSE). Font Plus Jakarta Sans memakai [SIL Open Font License](public/FONT-LICENSE-PlusJakartaSans.txt).
