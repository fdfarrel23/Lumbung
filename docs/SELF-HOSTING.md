# Memasang Lumbung sendiri

Ada dua cara. Kodenya sama; yang berbeda hanya tempat datanya.

| | Docker | Cloudflare |
|---|---|---|
| Data disimpan di | Servermu, satu berkas SQLite | Akun Cloudflare-mu (D1) |
| Cocok untuk | Yang ingin data tidak keluar rumah | Yang ingin online tanpa mengurus server |
| Foto struk | Ollama lokal atau API pilihanmu | Workers AI |

## Docker

```bash
git clone https://github.com/fdfarrel23/Lumbung.git && cd Lumbung
docker compose up -d --build
```

Buka <http://localhost:8787>. Pengguna pertama yang mendaftar menjadi satu-satunya pengguna. Untuk keluarga, salin `.env.example` ke `.env`, isi `REGISTRATION=open`, daftarkan semuanya, lalu kembalikan ke `first`. Setiap perubahan `.env` diterapkan dengan `docker compose up -d`.

Tanpa Docker: `npm ci --omit=dev && npm start` dengan Node 22.18 atau lebih baru. Datanya di `data/lumbung.db`.

### Akses dari HP

Bawaannya hanya bisa dibuka dari komputer itu sendiri. Pilihan yang paling aman adalah VPN pribadi seperti Tailscale, atau Cloudflare Tunnel. Kalau hanya untuk jaringan rumah, ganti `127.0.0.1:8787:8787` menjadi `8787:8787` di `docker-compose.yml`. Di `http://` kata sandi lewat tanpa enkripsi, jadi jangan lakukan ini di jaringan umum.

Untuk HTTPS dengan domain sendiri, pasang reverse proxy (contoh Caddy):

```
lumbung.rumahku.id {
  reverse_proxy 127.0.0.1:8787
}
```

lalu isi `.env`:

```
PUBLIC_URL=https://lumbung.rumahku.id
TRUST_PROXY=1
```

Isi `TRUST_PROXY=1` hanya bila semua permintaan memang lewat proxy.

### Cadangan dan pembaruan

```bash
# Cadangan yang aman dibuat saat aplikasi berjalan
docker compose exec lumbung node -e "new (require('node:sqlite').DatabaseSync)('/data/lumbung.db').exec(\"VACUUM INTO '/data/cadangan.db'\")"
docker compose cp lumbung:/data/cadangan.db ./lumbung-$(date +%F).db
docker compose exec lumbung rm /data/cadangan.db

# Pembaruan; perubahan skema berjalan otomatis saat mulai
git pull && docker compose up -d --build
```

### Foto struk tanpa mengirim data keluar

```bash
docker compose --profile ai up -d
docker compose exec ollama ollama pull gemma3:4b
```

Isi `.env` dengan `AI_BASE_URL=http://ollama:11434/v1` dan `AI_MODEL=gemma3:4b`, lalu `docker compose up -d`. Model ini butuh sekitar 4-6 GB RAM dan lebih lambat tanpa GPU. Model lain yang bisa membaca gambar juga bisa dipakai. Tanpa pengaturan ini tombol foto struk tidak muncul, dan semua fitur lain tetap jalan.

### Apa yang tetap terhubung ke internet

Hanya pengambilan harga: kode saham ke Yahoo Finance dan kode reksa dana ke Kontan, tanpa jumlah atau identitas. Google, Telegram, dan Turnstile hanya dipakai bila kamu mengisinya. Captcha bawaan berjalan sepenuhnya di servermu.

## Pindah dari versi online

Di versi online buka **Akun > Unduh semua data**. Di server sendiri buat akun baru, lalu **Akun > Impor data**. Setelah angkanya cocok, akun online bisa dihapus dari menu yang sama.

## Cloudflare

```bash
npm install
npx wrangler login
npx wrangler d1 create lumbung-db      # salin database_id ke wrangler.jsonc
npm run deploy
```

Paket gratis cukup untuk pemakaian pribadi. Untuk server tertutup, tambahkan variabel `REGISTRATION` = `first` di dashboard Worker. Data aplikasi dicicil tiap 5 menit oleh cron, jadi tidak perlu server tambahan.

**Turnstile (opsional).** Buat widget di dashboard Turnstile dengan domain Worker-mu, lalu:

```bash
npx wrangler secret put TURNSTILE_SITE_KEY
npx wrangler secret put TURNSTILE_SECRET_KEY
```

## Login Google

1. Buka [Google Cloud Console](https://console.cloud.google.com/auth/clients), buat project, lalu isi halaman persetujuan (External). Scope yang dipakai hanya `openid`, `email`, dan `profile`.
2. Buat OAuth client jenis **Web application** dengan *Authorized redirect URI*: `https://ALAMATMU/auth/google/callback`.
3. Isi `GOOGLE_CLIENT_ID` dan `GOOGLE_CLIENT_SECRET` (di `.env`, atau `npx wrangler secret put` untuk Cloudflare). Tombolnya muncul otomatis.
4. Ubah status aplikasi menjadi *In production* supaya orang di luar daftar penguji bisa masuk.

## Pengingat Telegram

Buat bot lewat @BotFather, lalu isi `TELEGRAM_BOT_TOKEN`. Satu bot dipakai bersama; tiap pengguna menyambungkan chat-nya sendiri dari menu **Notifikasi Telegram** dengan kode sekali pakai.
