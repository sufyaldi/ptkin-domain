# Inventaris Domain & Subdomain PTKIN

Portal: **https://ptkin-domain.langkof.workers.dev**

Satu Cloudflare Worker yang memetakan domain dan subdomain seluruh PTKIN (UIN, IAIN, STAIN):

- **Portal publik read-only** (`src/portal.ts`): daftar PTKIN, detail subdomain per kampus, filter, ekspor CSV, JSON API.
- **Crawler** (`src/index.ts`, Cloudflare Workflows): per domain, enumerasi subdomain dari Certificate Transparency
  (crt.sh, cadangan CertSpotter), cek DNS lewat DoH Cloudflare, lalu HTTP probe halaman depan. Hasilnya disimpan ke D1.
- **Cron** Senin 02.00 WITA: semua PTKIN aktif di-scan bertahap (jeda 30 detik antar-domain).

## Struktur

| Path | Isi |
|---|---|
| `migrations/0002_ptkin_schema.sql` | Tabel `ptkin`, `subdomain`, `scan_run` |
| `migrations/0003_seed_ptkin.sql` | 58 domain PTKIN awal (**perlu diverifikasi**, lihat bawah) |
| `migrations/0004_drop_template_comments.sql` | Menghapus tabel contoh dari template |
| `src/index.ts` | Workflow `ptkin-crawl`, cron, entrypoint |
| `src/portal.ts` | Halaman portal & API |

Migrasi dijalankan otomatis saat deploy (`predeploy` → `wrangler d1 migrations apply DB --remote`).
Setiap push ke `main` akan di-build dan di-deploy oleh Workers Builds.

## Setelah deploy pertama

1. **Set token admin** untuk tombol "Scan ulang" di portal:
   Dashboard Cloudflare → Workers → `ptkin-domain` → Settings → Variables and Secrets → Add → tipe **Secret**,
   nama `ADMIN_TOKEN`, isi string acak yang panjang. Atau lewat CLI: `npx wrangler secret put ADMIN_TOKEN`.
   Tanpa secret ini, pemicu scan manual nonaktif (cron tetap berjalan).
2. **Scan pertama.** Tidak perlu menunggu cron:
   - Dari portal: buka halaman PTKIN → "Admin: scan ulang" → masukkan token.
   - Dari CLI: `npx wrangler workflows trigger ptkin-crawl '{"domain":"iainpare.ac.id"}'`
   - Lewat API: `curl -X POST https://ptkin-domain.langkof.workers.dev/api/scan -H "Authorization: Bearer $TOKEN" -H "content-type: application/json" -d '{"domain":"iainpare.ac.id"}'`
3. Pantau progres di Dashboard → Workflows → `ptkin-crawl`.

## API

| Endpoint | Keterangan |
|---|---|
| `GET /api/ptkin.json` | Ringkasan semua PTKIN |
| `GET /api/subdomain.json?domain=iainpare.ac.id` | Semua subdomain satu PTKIN |
| `GET /api/export.csv?domain=...&status=hidup&app=OJS&q=...` | Ekspor CSV (filter opsional) |
| `POST /api/scan` | Picu scan; butuh `Authorization: Bearer <ADMIN_TOKEN>`; maksimal 1×/jam per domain |

## Tentang data seed

Daftar PTKIN disusun tanpa verifikasi online. Beberapa IAIN sudah atau akan alih status menjadi UIN, sehingga nama dan domainnya bisa berubah.
Setelah scan pertama, periksa:

- Status **"domain tidak ada"**: domain salah atau sudah tidak dipakai.
- Label **"→ domain lain"**: halaman depan dialihkan, biasanya ke domain baru. Tambahkan domain baru sebagai PTKIN baru agar subdomainnya ikut dipetakan.

Tambahkan perubahan sebagai migrasi baru, misalnya `migrations/0005_update_ptkin.sql`:

```sql
INSERT OR IGNORE INTO ptkin (domain, nama, jenis, provinsi) VALUES ('domainbaru.ac.id','UIN ...','UIN','...');
UPDATE ptkin SET aktif = 0 WHERE domain = 'domainlama.ac.id';
```

## Etika & batasan

- Hanya pengumpulan **pasif**: log Certificate Transparency, DNS publik, dan satu request ke halaman depan per host.
  Tidak ada brute-force subdomain, port scan, atau uji kerentanan.
- User-Agent mencantumkan identitas crawler (`vars.USER_AGENT` di `wrangler.json`). Sebaiknya tambahkan email kontak di sana.
- Host yang resolve ke IP privat ditandai "IP internal", tidak di-probe, dan IP-nya tidak ditampilkan di portal.
- Subdomain yang tidak pernah memakai sertifikat HTTPS tidak muncul di CT log, jadi hasilnya mendekati, bukan 100% lengkap.
- crt.sh sering lambat atau membatasi request. Workflow mengulang otomatis dengan backoff, lalu beralih ke CertSpotter.

## Pengembangan lokal

```bash
npm install
npm run dev          # migrasi D1 lokal + wrangler dev (http://localhost:8787)
# picu cron lokal:  curl "http://localhost:8787/__scheduled?cron=0+18+*+*+SUN"
```

Penyesuaian: `PROBE_BATCH` (host per step Workflow, default 8) dan `STAGGER_SEC` di `wrangler.json`;
aturan deteksi aplikasi (OJS, SIAKAD Cloud, Moodle, Odoo, SLiMS, dll.) ada di `APP_RULES`, `src/index.ts`.
