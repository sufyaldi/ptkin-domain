/**
 * Portal publik (read-only) + endpoint admin untuk memicu scan.
 * Dirender di Worker tanpa framework agar satu deploy berisi portal + crawler.
 */

type Env = { DB: D1Database; CRAWL: Workflow; ADMIN_TOKEN?: string };

type PtkinRow = {
  domain: string; nama: string; jenis: string; provinsi: string | null; aktif: number;
  last_scan_at: string | null; last_status: string | null; redirect_to: string | null; catatan?: string | null;
  total: number; hidup: number; ojs: number;
};
type SubRow = {
  host: string; domain: string; source: string | null; first_seen: string; last_seen: string;
  resolves: number | null; ip: string | null; cname: string | null; internal_ip: number;
  http_status: number | null; final_url: string | null; title: string | null; server: string | null;
  app_guess: string | null; last_checked: string | null;
};

const COOLDOWN_MS = 60 * 60 * 1000;

// ------------------------------------------------------------------ util

const esc = (v: unknown) =>
  String(v ?? "").replace(/[&<>"']/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" })[c]!);

const fmt = (iso: string | null) =>
  iso ? new Date(iso).toLocaleString("id-ID", { timeZone: "Asia/Makassar", dateStyle: "medium", timeStyle: "short" }) : "–";

const num = (n: number) => n.toLocaleString("id-ID");

function html(body: string, title = "Inventaris Domain PTKIN", status = 200) {
  return new Response(
    `<!doctype html><html lang="id"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1">
<title>${esc(title)}</title><style>${CSS}</style></head><body>
<header class="top"><a href="/" class="brand">Inventaris Domain PTKIN</a>
<span class="muted">Sumber: Certificate Transparency · DNS publik · HTTP halaman depan</span></header>
<main>${body}</main>
<footer class="muted small">Data dikumpulkan secara pasif. Admin kampus yang keberatan dapat menghubungi pengelola portal.</footer>
</body></html>`,
    { status, headers: { "content-type": "text/html; charset=utf-8" } }
  );
}

const json = (data: unknown, status = 200) =>
  new Response(JSON.stringify(data), { status, headers: { "content-type": "application/json" } });

function statusPill(s: string | null) {
  if (!s) return `<span class="pill">belum</span>`;
  if (s === "selesai") return `<span class="pill ok">selesai</span>`;
  if (s === "berjalan") return `<span class="pill warn">berjalan</span>`;
  if (s === "domain_tidak_resolve") return `<span class="pill bad">domain tidak ada</span>`;
  return `<span class="pill bad" title="${esc(s)}">gagal</span>`;
}

function httpPill(r: SubRow) {
  if (r.resolves === null && r.http_status === null) return `<span class="pill">belum dicek</span>`;
  if (r.internal_ip) return `<span class="pill warn">IP internal</span>`;
  if (r.resolves === 0) return `<span class="pill bad">DNS mati</span>`;
  if (!r.http_status) return `<span class="pill bad">tidak merespons</span>`;
  const c = r.http_status < 400 ? "ok" : r.http_status < 500 ? "warn" : "bad";
  return `<span class="pill ${c}">${r.http_status}</span>`;
}

// ------------------------------------------------------------------ query

async function listPtkin(env: Env) {
  const { results } = await env.DB.prepare(
    `SELECT p.domain, p.nama, p.jenis, p.provinsi, p.aktif, p.last_scan_at, p.last_status, p.redirect_to,
            COUNT(s.host) AS total,
            COALESCE(SUM(CASE WHEN s.http_status > 0 THEN 1 ELSE 0 END),0) AS hidup,
            COALESCE(SUM(CASE WHEN s.app_guess = 'OJS' THEN 1 ELSE 0 END),0) AS ojs
       FROM ptkin p LEFT JOIN subdomain s ON s.domain = p.domain
      GROUP BY p.domain
      ORDER BY CASE p.jenis WHEN 'UIN' THEN 1 WHEN 'IAIN' THEN 2 ELSE 3 END, p.nama`
  ).all<PtkinRow>();
  return results;
}

type Filter = { status?: string | null; app?: string | null; q?: string | null };

async function listSub(env: Env, domain: string, f: Filter) {
  const where = ["domain = ?"];
  const args: unknown[] = [domain];
  if (f.status === "hidup") where.push("http_status > 0");
  if (f.status === "mati") where.push("(http_status = 0 OR resolves = 0)");
  if (f.status === "internal") where.push("internal_ip = 1");
  if (f.app) { where.push("app_guess = ?"); args.push(f.app); }
  if (f.q) { where.push("(host LIKE ? OR title LIKE ?)"); args.push(`%${f.q}%`, `%${f.q}%`); }
  const { results } = await env.DB.prepare(`SELECT * FROM subdomain WHERE ${where.join(" AND ")} ORDER BY host`)
    .bind(...args).all<SubRow>();
  // IP internal tidak ditampilkan ke publik
  return results.map((r) => (r.internal_ip ? { ...r, ip: null } : r));
}

// ------------------------------------------------------------------ halaman

async function pageHome(env: Env) {
  const rows = await listPtkin(env);
  const sum = (k: "total" | "hidup" | "ojs") => rows.reduce((a, r) => a + r[k], 0);
  const stat = (v: string | number, l: string) => `<div class="stat"><b>${v}</b><span>${l}</span></div>`;
  return html(`
<h1>Domain &amp; subdomain PTKIN</h1>
<p class="muted">${rows.length} perguruan tinggi terdaftar. Klik nama untuk melihat subdomain. Data JSON: <a href="/api/ptkin.json">/api/ptkin.json</a></p>
<div class="stats">
  ${stat(rows.length, "PTKIN")}
  ${stat(num(sum("total")), "subdomain ditemukan")}
  ${stat(num(sum("hidup")), "merespons HTTP")}
  ${stat(num(sum("ojs")), "situs OJS")}
  ${stat(rows.filter((r) => !r.last_scan_at).length, "belum pernah di-scan")}
  ${stat(rows.filter((r) => r.redirect_to).length, "domain dialihkan")}
</div>
<div class="filters"><input id="cari" placeholder="Saring nama / domain / provinsi…" oninput="saring(this.value)"></div>
<div class="card"><table id="tbl">
<thead><tr><th>PTKIN</th><th>Jenis</th><th>Provinsi</th><th>Domain</th><th class="num">Subdomain</th>
<th class="num">Hidup</th><th class="num">OJS</th><th>Scan terakhir</th><th>Status</th></tr></thead><tbody>
${rows.map((r) => `<tr>
  <td><a href="/ptkin/${esc(r.domain)}">${esc(r.nama)}</a></td><td>${esc(r.jenis)}</td><td>${esc(r.provinsi ?? "–")}</td>
  <td>${esc(r.domain)}${r.redirect_to ? `<div class="small"><span class="pill warn">→ ${esc(r.redirect_to)}</span></div>` : ""}</td>
  <td class="num">${r.total}</td><td class="num">${r.hidup}</td><td class="num">${r.ojs}</td>
  <td class="small">${fmt(r.last_scan_at)}</td><td>${statusPill(r.last_status)}</td></tr>`).join("")}
</tbody></table></div>
<script>function saring(q){q=q.toLowerCase();for(const tr of document.querySelectorAll('#tbl tbody tr'))tr.style.display=tr.textContent.toLowerCase().includes(q)?'':'none'}</script>`);
}

async function pageDetail(env: Env, domain: string, url: URL) {
  const p = await env.DB.prepare("SELECT * FROM ptkin WHERE domain = ?").bind(domain).first<PtkinRow>();
  if (!p) return html(`<h1>Tidak ditemukan</h1><p><a href="/">← Kembali</a></p>`, "Tidak ditemukan", 404);

  const f: Filter = { status: url.searchParams.get("status"), app: url.searchParams.get("app"), q: url.searchParams.get("q") };
  const [subs, apps, runs] = await Promise.all([
    listSub(env, domain, f),
    env.DB.prepare(`SELECT app_guess, COUNT(*) n FROM subdomain WHERE domain=? AND app_guess IS NOT NULL GROUP BY app_guess ORDER BY n DESC`)
      .bind(domain).all<{ app_guess: string; n: number }>().then((r) => r.results),
    env.DB.prepare(`SELECT * FROM scan_run WHERE domain=? ORDER BY started_at DESC LIMIT 5`)
      .bind(domain).all<{ id: string; started_at: string; finished_at: string | null; status: string; source: string | null; found: number; alive: number; error: string | null }>().then((r) => r.results),
  ]);
  const qs = new URLSearchParams(url.searchParams); qs.set("domain", domain);
  const sel = (v: string, cur: string | null | undefined) => (v === (cur ?? "") ? " selected" : "");

  return html(`
<p class="small"><a href="/">← Semua PTKIN</a></p>
<h1>${esc(p.nama)}</h1>
<p class="muted">${esc(p.jenis)} · ${esc(p.provinsi ?? "–")} · <a href="https://${esc(p.domain)}" target="_blank" rel="noreferrer">${esc(p.domain)}</a>
${p.redirect_to ? ` · <span class="pill warn">dialihkan ke ${esc(p.redirect_to)}</span>` : ""}</p>
${p.catatan ? `<p class="small muted">${esc(p.catatan)}</p>` : ""}
<div class="row"><span class="small muted">Scan terakhir: ${fmt(p.last_scan_at)}</span> ${statusPill(p.last_status)}
<details class="admin"><summary class="small">Admin: scan ulang</summary>
<form method="post" action="/api/scan" class="row"><input type="hidden" name="domain" value="${esc(p.domain)}">
<input type="password" name="token" placeholder="Token admin" required><button>Scan ulang</button></form></details></div>

<form class="filters">
  <input name="q" placeholder="Cari host atau judul…" value="${esc(f.q ?? "")}">
  <select name="status"><option value="">Semua status</option>
    <option value="hidup"${sel("hidup", f.status)}>Merespons HTTP</option>
    <option value="mati"${sel("mati", f.status)}>Mati / tidak merespons</option>
    <option value="internal"${sel("internal", f.status)}>IP internal</option></select>
  <select name="app"><option value="">Semua aplikasi</option>
    ${apps.map((a) => `<option value="${esc(a.app_guess)}"${sel(a.app_guess, f.app)}>${esc(a.app_guess)} (${a.n})</option>`).join("")}</select>
  <button>Terapkan</button><a class="btn ghost" href="/api/export.csv?${esc(qs.toString())}">Unduh CSV</a>
  <span class="small muted">${subs.length} host</span>
</form>

<div class="card"><table><thead><tr><th>Host</th><th>Status</th><th>Aplikasi</th><th>Judul halaman</th><th>IP / CNAME</th><th>Server</th><th>Pertama terlihat</th></tr></thead><tbody>
${subs.map((s) => `<tr>
  <td><a href="${esc(s.final_url ?? `https://${s.host}`)}" target="_blank" rel="noreferrer">${esc(s.host)}</a>
    ${s.final_url && !s.final_url.includes(s.host) ? `<div class="small muted trunc">→ ${esc(s.final_url)}</div>` : ""}</td>
  <td>${httpPill(s)}</td><td>${s.app_guess ? `<span class="pill">${esc(s.app_guess)}</span>` : "–"}</td>
  <td class="trunc" title="${esc(s.title)}">${esc(s.title ?? "–")}</td>
  <td class="small">${esc(s.ip ?? "–")}${s.cname ? `<div class="muted">${esc(s.cname)}</div>` : ""}</td>
  <td class="small">${esc(s.server ?? "–")}</td><td class="small">${fmt(s.first_seen)}</td></tr>`).join("")
  || `<tr><td colspan="7" class="muted">Belum ada data untuk filter ini.</td></tr>`}
</tbody></table></div>

${runs.length ? `<h2>Riwayat scan</h2><div class="card"><table><thead><tr><th>Mulai</th><th>Selesai</th><th>Status</th><th>Sumber</th><th class="num">Ditemukan</th><th class="num">Hidup</th><th>Error</th></tr></thead><tbody>
${runs.map((r) => `<tr><td class="small">${fmt(r.started_at)}</td><td class="small">${fmt(r.finished_at)}</td><td>${statusPill(r.status)}</td>
<td class="small">${esc(r.source ?? "–")}</td><td class="num">${r.found}</td><td class="num">${r.alive}</td><td class="small trunc">${esc(r.error ?? "")}</td></tr>`).join("")}
</tbody></table></div>` : ""}`, `${p.nama} – Inventaris Domain PTKIN`);
}

// ------------------------------------------------------------------ API

const CSV_COLS = ["host", "http_status", "resolves", "internal_ip", "app_guess", "title", "ip", "cname",
  "server", "final_url", "source", "first_seen", "last_seen", "last_checked"] as const;

async function exportCsv(env: Env, url: URL) {
  const domain = url.searchParams.get("domain");
  if (!domain) return new Response("parameter domain wajib diisi", { status: 400 });
  const rows = await listSub(env, domain, { status: url.searchParams.get("status"), app: url.searchParams.get("app"), q: url.searchParams.get("q") });
  const cell = (v: unknown) => { const s = v == null ? "" : String(v); return /[",\n]/.test(s) ? `"${s.replace(/"/g, '""')}"` : s; };
  const csv = [CSV_COLS.join(","), ...rows.map((r) => CSV_COLS.map((c) => cell(r[c])).join(","))].join("\n");
  return new Response("﻿" + csv, {
    headers: { "content-type": "text/csv; charset=utf-8", "content-disposition": `attachment; filename="subdomain-${domain}.csv"` },
  });
}

function timingSafeEqual(a: string, b: string) {
  if (a.length !== b.length) return false;
  let r = 0;
  for (let i = 0; i < a.length; i++) r |= a.charCodeAt(i) ^ b.charCodeAt(i);
  return r === 0;
}

async function triggerScan(env: Env, req: Request) {
  const isForm = (req.headers.get("content-type") ?? "").includes("form");
  let domain = "", token = "";
  if (isForm) {
    const fd = await req.formData();
    domain = String(fd.get("domain") ?? ""); token = String(fd.get("token") ?? "");
  } else {
    const b = await req.json<{ domain?: string }>().catch(() => ({} as { domain?: string }));
    domain = b.domain ?? "";
    token = (req.headers.get("authorization") ?? "").replace(/^Bearer\s+/i, "");
  }
  const reply = (msg: string, status: number, extra: Record<string, unknown> = {}) =>
    isForm
      ? html(`<h1>${status < 300 ? "Scan dimulai" : "Tidak bisa memulai scan"}</h1><p>${esc(msg)}</p><p><a href="/ptkin/${esc(domain)}">← Kembali</a></p>`, "Scan", status)
      : json({ ...(status < 300 ? {} : { error: msg }), ...extra }, status);

  if (!env.ADMIN_TOKEN) return reply("ADMIN_TOKEN belum diset di Worker, pemicu scan dinonaktifkan.", 503);
  if (!timingSafeEqual(token, env.ADMIN_TOKEN)) return reply("Token admin salah.", 401);
  const p = await env.DB.prepare("SELECT last_scan_at FROM ptkin WHERE domain = ?").bind(domain).first<{ last_scan_at: string | null }>();
  if (!p) return reply("Domain tidak terdaftar.", 404);
  if (p.last_scan_at && Date.now() - Date.parse(p.last_scan_at) < COOLDOWN_MS)
    return reply("Domain ini baru saja di-scan. Coba lagi setelah satu jam.", 429);

  const inst = await env.CRAWL.create({ id: `${domain.replace(/[^a-z0-9]/gi, "-")}-${Date.now()}`, params: { domain } });
  return reply(`ID ${inst.id}. Muat ulang halaman domain ini beberapa menit lagi.`, 202, { id: inst.id, domain });
}

// ------------------------------------------------------------------ router

export async function handlePortal(req: Request, env: Env): Promise<Response> {
  const url = new URL(req.url);
  const path = url.pathname.replace(/\/+$/, "") || "/";

  if (req.method === "GET" || req.method === "HEAD") {
    if (path === "/") return pageHome(env);
    if (path.startsWith("/ptkin/")) return pageDetail(env, decodeURIComponent(path.slice(7)).toLowerCase(), url);
    if (path === "/api/ptkin.json") return json(await listPtkin(env));
    if (path === "/api/subdomain.json") {
      const d = url.searchParams.get("domain");
      return d ? json(await listSub(env, d, {})) : json({ error: "parameter domain wajib diisi" }, 400);
    }
    if (path === "/api/export.csv") return exportCsv(env, url);
    if (path === "/robots.txt") return new Response("User-agent: *\nDisallow: /api/\n", { headers: { "content-type": "text/plain" } });
  }
  if (req.method === "POST" && path === "/api/scan") return triggerScan(env, req);

  return html(`<h1>Halaman tidak ditemukan</h1><p><a href="/">← Beranda</a></p>`, "404", 404);
}

const CSS = `:root{--bg:#f6f7f9;--card:#fff;--ink:#1c2430;--muted:#6b7684;--line:#e3e7ec;--brand:#0f6b4f;--ok:#127a43;--warn:#a15c00;--bad:#b42318}
*{box-sizing:border-box}body{margin:0;font:14px/1.5 system-ui,-apple-system,"Segoe UI",Roboto,sans-serif;background:var(--bg);color:var(--ink)}
a{color:var(--brand);text-decoration:none}a:hover{text-decoration:underline}
.top{display:flex;flex-wrap:wrap;gap:16px;align-items:baseline;padding:14px 24px;background:var(--card);border-bottom:1px solid var(--line)}
.brand{font-weight:700;font-size:16px;color:var(--ink)}main{max-width:1280px;margin:0 auto;padding:24px}
footer{max-width:1280px;margin:0 auto;padding:0 24px 32px}
h1{font-size:22px;margin:0 0 4px}h2{font-size:16px;margin:24px 0 8px}.muted{color:var(--muted)}.small{font-size:12px}
.stats{display:grid;grid-template-columns:repeat(auto-fit,minmax(170px,1fr));gap:12px;margin:16px 0 24px}
.stat{background:var(--card);border:1px solid var(--line);border-radius:10px;padding:14px 16px}
.stat b{display:block;font-size:24px;font-variant-numeric:tabular-nums}.stat span{color:var(--muted);font-size:12px}
.card{background:var(--card);border:1px solid var(--line);border-radius:10px;overflow:auto}
table{width:100%;border-collapse:collapse}th,td{text-align:left;padding:8px 12px;border-bottom:1px solid var(--line);vertical-align:top}
th{font-size:12px;color:var(--muted);font-weight:600;background:#fafbfc;position:sticky;top:0}
td.num,th.num{text-align:right;font-variant-numeric:tabular-nums}tr:last-child td{border-bottom:0}
.pill{display:inline-block;padding:1px 8px;border-radius:99px;font-size:12px;background:#eef1f4;white-space:nowrap}
.pill.ok{background:#e3f4ea;color:var(--ok)}.pill.warn{background:#fdf0dc;color:var(--warn)}.pill.bad{background:#fde7e5;color:var(--bad)}
.filters{display:flex;flex-wrap:wrap;gap:8px;align-items:center;margin:16px 0}
input,select{padding:6px 10px;border:1px solid var(--line);border-radius:8px;font:inherit;background:#fff}
button,.btn{padding:6px 14px;border-radius:8px;border:1px solid var(--brand);background:var(--brand);color:#fff;font:inherit;cursor:pointer}
.btn.ghost{background:#fff;color:var(--brand)}.row{display:flex;gap:12px;align-items:center;flex-wrap:wrap;margin:12px 0}
.admin summary{cursor:pointer;color:var(--muted)}.trunc{max-width:320px;overflow:hidden;text-overflow:ellipsis;white-space:nowrap}`;
