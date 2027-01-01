// Ikon, manifest, dan halaman kecil yang tidak butuh berkas sendiri.

/** Logo Lumbung: bangunan lumbung padi beratap lengkung di atas tiang, dengan bulir padi di pintunya. */
export const LOGO_PATHS = `<path d="M4.5 18.5C9.5 16 14.5 11 18 5c3.5 6 8.5 11 13.5 13.5l-2.3 2.2H6.8z" fill="#f2c14e"/><path d="M9.5 20.7h17L25 28.5H11z" fill="#fff8e6"/><path d="M13 28.5v3.2M23 28.5v3.2" stroke="#f2c14e" stroke-width="2.2" stroke-linecap="round"/><path d="M18 27.6v-5.4" stroke="#1f5135" stroke-width="1.3" stroke-linecap="round"/><path d="M18 24.2c-1.8 0-2.7-1-2.7-2.4 1.7 0 2.7.9 2.7 2.4zM18 24.2c1.8 0 2.7-1 2.7-2.4-1.7 0-2.7.9-2.7 2.4zM18 26.8c-1.8 0-2.7-1-2.7-2.3 1.7 0 2.7.8 2.7 2.3zM18 26.8c1.8 0 2.7-1 2.7-2.3-1.7 0-2.7.8-2.7 2.3z" fill="#d99a1c"/>`;
export const FAVICON = `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 36 36"><rect width="36" height="36" rx="10" fill="#1f5135"/>${LOGO_PATHS}</svg>`;

export const MANIFEST = JSON.stringify({
  name: "Lumbung", short_name: "Lumbung", description: "Simpan hasilnya, tumbuhkan asetnya.", lang: "id", start_url: "/", display: "standalone",
  background_color: "#f6f3e9", theme_color: "#1f5135", icons: [{ src: "/favicon.svg", sizes: "any", type: "image/svg+xml", purpose: "any" }],
});

export const PRIVACY_HTML = `<!doctype html><html lang="id"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><title>Privasi · Lumbung</title><link rel="icon" href="/favicon.svg">
<style>:root{--bg:#f6f3e9;--card:#fffdf7;--ink:#1d2a20;--mute:#66705f;--brand:#1f5135;color-scheme:light dark}@media(prefers-color-scheme:dark){:root{--bg:#0f1510;--card:#172019;--ink:#eaeee2;--mute:#9aa692;--brand:#8fd0a2}}body{margin:0;background:var(--bg);color:var(--ink);font:16px/1.65 system-ui,sans-serif}main{max-width:680px;margin:0 auto;padding:40px 20px 64px}h1{font-size:28px;line-height:1.2}h2{font-size:18px;margin:28px 0 6px}p,li{color:var(--ink)}a{color:var(--brand)}.m{color:var(--mute);font-size:14px}</style></head><body><main>
<p><a href="/">&larr; Kembali ke Lumbung</a></p><h1>Privasi di Lumbung</h1><p>Halaman ini menjelaskan apa yang disimpan aplikasi, ke mana data keluar, dan cara menghapusnya.</p>
<h2>Yang disimpan</h2><ul><li>Akun: username, nama tampilan, dan kata sandi dalam bentuk hash (scrypt). Kata sandi asli tidak disimpan.</li><li>Bila masuk dengan Google: ID akun, nama, dan email dari Google. Lumbung tidak meminta akses ke Gmail, Drive, atau data Google lain.</li><li>Data keuangan yang kamu isi sendiri: aset, anggaran, catatan, tujuan, dan pengaturan.</li><li>Alamat IP untuk membatasi percobaan masuk, paling lama 1 jam.</li></ul>
<h2>Yang tidak disimpan</h2><ul><li>Foto struk. Foto dikirim ke model AI untuk dibaca, lalu langsung dibuang. Yang tersimpan hanya hasil yang kamu setujui.</li><li>Pelacak dan iklan. Cookie hanya dipakai untuk sesi masuk.</li></ul>
<h2>Data yang keluar dari server</h2><ul><li>Kode saham dan kode reksa dana, tanpa identitas atau jumlah kepemilikan, untuk mengambil harga dari Yahoo Finance dan Kontan.</li><li>Foto struk ke layanan AI yang dipasang pengelola server ini, hanya saat kamu memakai fitur foto struk.</li><li>Ringkasan dan pengingat ke Telegram, hanya bila kamu menyambungkannya.</li><li>Verifikasi captcha ke Cloudflare Turnstile dan login ke Google, bila diaktifkan pengelola.</li></ul>
<h2>Siapa yang bisa melihat</h2><p>Pengguna lain tidak bisa melihat datamu. Pengelola server punya akses teknis ke database, seperti pada aplikasi web lain. Kalau kamu ingin data sepenuhnya di tanganmu, Lumbung bisa dijalankan di server sendiri: <a href="https://github.com/fdfarrel23/Lumbung/blob/main/docs/SELF-HOSTING.md">panduan self-host</a>.</p>
<h2>Kendali kamu</h2><p>Di menu Akun kamu bisa mengunduh semua data, memindahkannya ke server lain, atau menghapus akun beserta seluruh isinya.</p>
<p class="m">Lumbung adalah alat bantu pencatatan dan perencanaan, bukan nasihat investasi.</p></main></body></html>`;
