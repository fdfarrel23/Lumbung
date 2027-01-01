# Keamanan

Laporkan celah lewat **Security > Report a vulnerability** di repo GitHub ini, jangan lewat issue publik. Jangan sertakan data keuangan asli.

## Yang sudah dipasang

- Kata sandi di-hash dengan scrypt (N=2^14, r=8, p=5). Token sesi, token API, dan kode pemulihan hanya disimpan sebagai hash SHA-256.
- Cookie sesi `HttpOnly`, `SameSite=Lax`, `Secure` dan `__Host-` di HTTPS, ditambah pemeriksaan `Origin` untuk semua perubahan data.
- Captcha dan batas percobaan untuk daftar, masuk, dan pemulihan.
- Login Google memakai authorization code + PKCE + state. Akun tidak digabung otomatis berdasarkan email.
- Setiap query data dibatasi ke satu pengguna oleh `TenantDB`; tes memeriksa semua endpoint dengan dua akun.
- Token API tidak bisa mengubah akun, kata sandi, atau mengekspor data.

## Yang perlu diketahui

- Data di database tidak dienkripsi per pengguna. Siapa pun yang mengelola server bisa membacanya. Ini alasan utama menyediakan self-host.
- Bentuk URL `/mcp/<token>` membuat token bisa tercatat di log proxy. Pakai header `Authorization` bila klienmu mendukung.
