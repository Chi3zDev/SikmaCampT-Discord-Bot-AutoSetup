# Autosetup Bot

Bot Discord (discord.js v14, ES Modules) buat eksekusi blueprint yang digenerate dari website autosetup. Command `/autosetup <token>` ambil rancangan server (roles/categories/channels) dari website lewat token sekali-pakai, terus dibangun langsung ke server.

## Alur singkat

```
/autosetup token:<token> [wipe:true/false]
  → cek permission user (hanya pemilik server/guild owner) & bot (Manage Channels + Manage Roles)
  → fetch config dari GET <AUTOSETUP_WEB_URL>/api/setup/<token>
  → tampilin ringkasan + tombol Konfirmasi/Batal
  → kalau confirm & wipe:true → hapus semua channel yang ada
  → bikin roles → bikin categories → bikin channels di masing-masing category
  → kirim ringkasan hasil (jumlah dibuat + error kalau ada)
```

## Setup

```bash
npm install
cp .env.example .env
# isi DISCORD_TOKEN, CLIENT_ID, AUTOSETUP_WEB_URL, AUTOSETUP_BOT_SECRET
npm run deploy   # daftarin slash command /autosetup
npm start
```

`AUTOSETUP_BOT_SECRET` **harus sama persis** dengan yang diisi di env website (Vercel), karena endpoint token di website nolak request tanpa header secret yang cocok.

Saran waktu development: isi `GUILD_ID` di `.env` biar command langsung muncul di 1 server tanpa nunggu propagasi global (~1 jam).

## Contoh `.env`

Isi file `.env` seperti ini (salin dari `.env.example`, lalu ganti nilainya — jangan commit `.env` yang sudah terisi):

```env
# --- Bot Discord (wajib) ---
# Discord Developer Portal > aplikasi bot > Bot > Reset Token
DISCORD_TOKEN=

# Discord Developer Portal > General Information > Application ID
CLIENT_ID=

# (Opsional, development) ID server biar command langsung muncul di 1 server.
# Developer Mode aktif > klik kanan server > Copy Server ID
# GUILD_ID=

# --- Website Autosetup (wajib) ---
# URL publik website autosetup di Vercel, tanpa slash di akhir
AUTOSETUP_WEB_URL=https://<domain-vercel-kamu>

# Secret bersama bot & website — harus sama persis dengan env di Vercel.
# Kalau hilang di kedua sisi, generate baru (openssl rand -hex 32)
# lalu set nilai yang sama di bot dan di website.
AUTOSETUP_BOT_SECRET=
```

| Variabel | Wajib? | Dapat dari mana |
| --- | --- | --- |
| `DISCORD_TOKEN` | Ya | Discord Developer Portal > Bot > Reset Token (token lama yang hilang tidak bisa dipulihkan, harus reset) |
| `CLIENT_ID` | Ya | Discord Developer Portal > General Information > Application ID |
| `GUILD_ID` | Tidak | Copy Server ID (Developer Mode aktif); isi buat development biar command instan di 1 server |
| `AUTOSETUP_WEB_URL` | Ya | URL deployment website autosetup di Vercel, misalnya `https://autosetup-nama.vercel.app` |
| `AUTOSETUP_BOT_SECRET` | Ya | String acak panjang yang sama persis dengan `AUTOSETUP_BOT_SECRET` di env website (Vercel) |

> **Migrasi dari versi owner-bot:** variabel `OWNER_IDS` sudah tidak dipakai lagi. Command sekarang hanya bisa dijalankan oleh pemilik server (guild owner) di server tempat command dijalankan, jadi variabel lama itu boleh dihapus dari env — kalau dibiarkan juga tidak berpengaruh apa-apa.

Di Pterodactyl, isi variabel dengan nama yang sama di panel **Environment Variables** — tidak harus membuat file `.env` fisik di server.

## Deploy ke Pterodactyl

Sama kayak bot fishing lo sebelumnya:
1. Upload semua file (kecuali `node_modules`) ke server Pterodactyl.
2. Startup command: `npm install && npm run deploy && npm start` (atau pisahin `deploy` jadi one-time command manual, biar gak register ulang tiap restart).
3. Isi environment variables di panel Pterodactyl sesuai `.env.example`.

## Permission bot yang dibutuhin

Waktu invite bot ke server, minimal centang:
- Manage Roles
- Manage Channels
- Use Application Commands

## Siapa yang boleh menjalankan `/autosetup`

Bot ini public: siapa saja boleh invite bot ke servernya. Tapi di tiap server, command hanya bisa dijalankan oleh **pemilik server** — orang yang membuat server itu (`interaction.guild.ownerId`) di server tempat command dijalankan.

- Bukan owner bot: pemilik bot tidak punya akses khusus untuk menjalankan `/autosetup` di server orang lain.
- Bukan admin/member lain: role dengan permission Administrator tetap tidak bisa menjalankannya (secara default di Discord command ini juga hanya tampil untuk member berpermission Administrator, dan pemilik server selalu termasuk di dalamnya).
- Tombol **Konfirmasi/Batal** hanya merespons user yang menjalankan command, jadi orang lain di channel yang sama tidak bisa ikut klik.
- Kalau kepemilikan server berpindah tangan, akses mengikuti pemilik server yang baru.

Model ini dipilih supaya mode `wipe:true` yang destruktif tidak bisa dipicu sembarang member di server publik. Langkahnya: `commands/autosetup.js` mengecek `interaction.user.id === interaction.guild.ownerId` sebelum token apa pun diproses.

## Kenapa role gak ikut ke-wipe

Opsi `wipe:true` cuma hapus channel, sengaja **tidak** menghapus role — soalnya role bot sendiri, role booster, integrasi, dll ikut ke-drag dan resikonya lebih tinggi daripada manfaatnya. Kalau nanti mau nambahin wipe roles juga, tinggal bikin fungsi baru di `lib/executor.js` yang skip role @everyone dan role yang lebih tinggi dari role bot (gak akan bisa dihapus bot soalnya, tapi baiknya di-skip eksplisit).

## Kalau mau custom field JSON

Schema config di-generate sama website (lihat `lib/prompt.js` di project web). Kalau nambah field baru (misal permission overwrite per-channel), update juga `lib/executor.js` di sini biar sinkron dua sisi.
