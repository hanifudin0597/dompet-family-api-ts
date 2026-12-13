# Dompet Family API

Backend TypeScript dan Hono untuk Cloudflare Workers. D1 menyimpan data dan Durable Object menjalankan bcrypt cost 10. Backend ini berjalan dari folder ini dengan Node.js 22.19 atau lebih baru.

## Deploy ke akun Cloudflare sendiri

Di Dashboard Cloudflare, pilih akun Workers Free dan siapkan subdomain di **Workers & Pages**. Dari folder backend, login dengan Wrangler dan cocokkan nama atau ID akun yang ditampilkan. Jika akun yang muncul lebih dari satu, isi `CLOUDFLARE_ACCOUNT_ID` dengan ID akun tujuan sebelum deploy.

```powershell
npm.cmd ci
npx.cmd wrangler login --device
npx.cmd wrangler whoami
```

Untuk deploy produksi pertama, siapkan Worker dan D1. Pada tahap ini, URL publik Worker masih tertutup. Secret JWT disimpan di Cloudflare.

```powershell
$env:DOMPET_DEPLOY_JWT_SECRET = node -p "require('node:crypto').randomBytes(32).toString('hex')"
npm.cmd run deploy -- production prepare
```

Setelah `prepare` berhasil, hapus secret dari variabel sesi dan terapkan skema ke D1 produksi.

```powershell
Remove-Item Env:DOMPET_DEPLOY_JWT_SECRET
npx.cmd wrangler d1 migrations apply DB --remote --config .wrangler-production.json
```

Untuk membawa data lama, gunakan snapshot MySQL terbaru yang sudah diperiksa. Contoh di bawah memakai dump dari repo Go. Ubah `$mysqlDump` jika ada backup yang lebih baru. Jalankan impor awal pada database tujuan yang kosong. Konverter membawa ID, urutan ID berikutnya, hash password, soft delete, dan nominal desimal. Secret JWT baru membuat pengguna login kembali dengan password lamanya.

```powershell
$mysqlDump = '..\dompet-family-api\dompet_db.sql'
$d1Import = Join-Path $env:TEMP ("dompet-" + [guid]::NewGuid().ToString("N") + ".d1-import.sql")
npm.cmd run db:convert -- $mysqlDump $d1Import
npx.cmd wrangler d1 execute DB --remote --config .wrangler-production.json --file $d1Import
npx.cmd wrangler d1 execute DB --remote --config .wrangler-production.json --command "SELECT COUNT(*) AS transactions, MAX(transaction_date) AS last_transaction FROM transactions"
```

Setelah jumlah baris, riwayat, dan total nominal cocok dengan sumber, buka URL publik.

```powershell
npm.cmd run deploy -- production publish
```

Wrangler menampilkan URL `https://dompet-family-api.<subdomain-akun>.workers.dev`. Set `EXPO_PUBLIC_API_URL` di frontend ke URL tersebut dengan tambahan `/api`, lalu build dan uji aplikasi Android. Untuk ekspor Android lokal setelah mengganti URL, gunakan `npx expo export --platform android --clear`.

Untuk rilis kode berikutnya, gunakan `production publish` lagi. Terapkan migrasi D1 yang baru sebelum rilis yang membutuhkannya. Langkah `prepare` dipakai saat menyiapkan lingkungan dengan rute publik tertutup. Jika database sudah ada, atur `D1_DATABASE_ID` ke UUID yang sesuai untuk lingkungan itu. Staging memakai langkah yang sama dengan mengganti `production` menjadi `staging`, serta memakai database dan data sintetis sendiri.

Simpan ekspor D1 dan catat versi Worker saat rilis. Untuk regresi kode, rollback versi Worker dengan skema D1 yang kompatibel. Sebelum pemulihan data, ekspor perubahan terbaru dan cocokkan transaksinya.

## Pengembangan dan cek staging

```powershell
npm.cmd ci
npm.cmd run typecheck
npm.cmd run db:local
Copy-Item .dev.vars.example .dev.vars
npm.cmd run dev
```

Worker lokal tersedia di `http://127.0.0.1:8787/api`. Koleksi Postman membuat akun, kategori, dan transaksi sintetis untuk memeriksa login dan dashboard. Jalankan di database lokal atau staging.

```powershell
postman collection run postman/collections/workers-smoke --env-var 'api_url=<URL-staging>/api' --no-report-events
```
