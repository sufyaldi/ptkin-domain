-- Migration number: 0002  Skema inventaris PTKIN
-- Skema inventaris domain & subdomain PTKIN
-- Dipakai bersama oleh Worker crawler dan dashboard Next.js (satu database D1).

CREATE TABLE IF NOT EXISTS ptkin (
  domain        TEXT PRIMARY KEY,          -- domain utama, mis. iainpare.ac.id
  nama          TEXT NOT NULL,
  jenis         TEXT NOT NULL CHECK (jenis IN ('UIN','IAIN','STAIN')),
  provinsi      TEXT,
  aktif         INTEGER NOT NULL DEFAULT 1, -- 0 = dilewati cron
  last_scan_at  TEXT,                       -- ISO 8601
  last_status   TEXT,                       -- berjalan | selesai | gagal: ... | domain_tidak_resolve
  redirect_to   TEXT,                       -- terisi jika domain utama dialihkan ke domain lain (mis. alih status jadi UIN)
  catatan       TEXT
);

CREATE TABLE IF NOT EXISTS subdomain (
  host          TEXT PRIMARY KEY,
  domain        TEXT NOT NULL REFERENCES ptkin(domain) ON DELETE CASCADE,
  source        TEXT,                       -- crt.sh | certspotter | seed
  first_seen    TEXT NOT NULL,
  last_seen     TEXT NOT NULL,
  resolves      INTEGER,                    -- 1 / 0 / NULL (belum dicek)
  ip            TEXT,                       -- dipisah koma
  cname         TEXT,
  internal_ip   INTEGER DEFAULT 0,          -- 1 jika resolve ke IP privat (tidak di-probe)
  http_status   INTEGER,                    -- 0 = tidak ada respons HTTP, NULL = belum dicek
  final_url     TEXT,
  title         TEXT,
  server        TEXT,
  app_guess     TEXT,                       -- OJS, WordPress, Moodle, SIAKAD Cloud, ...
  last_checked  TEXT
);

CREATE INDEX IF NOT EXISTS idx_subdomain_domain ON subdomain(domain);
CREATE INDEX IF NOT EXISTS idx_subdomain_app ON subdomain(app_guess);

CREATE TABLE IF NOT EXISTS scan_run (
  id            TEXT PRIMARY KEY,           -- = Workflow instance id
  domain        TEXT NOT NULL,
  started_at    TEXT NOT NULL,
  finished_at   TEXT,
  status        TEXT NOT NULL,              -- berjalan | selesai | gagal
  source        TEXT,
  found         INTEGER DEFAULT 0,
  alive         INTEGER DEFAULT 0,
  error         TEXT
);

CREATE INDEX IF NOT EXISTS idx_scan_run_domain ON scan_run(domain, started_at);
