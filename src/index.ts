/**
 * PTKIN Inventory Crawler
 * - Cron mingguan: membuat satu Workflow instance per domain PTKIN (dengan jeda bertahap).
 * - Workflow per domain: enumerasi subdomain dari Certificate Transparency (crt.sh, cadangan CertSpotter)
 *   -> cek DNS lewat DoH Cloudflare -> HTTP probe ringan -> simpan ke D1.
 * - fetch handler: portal publik read-only (src/portal.ts); pemicu scan manual butuh ADMIN_TOKEN.
 *
 * Etika: hanya pengumpulan pasif (CT log, DNS, 1 request halaman depan per host).
 * Tidak ada brute-force subdomain maupun port scan.
 */
import { WorkflowEntrypoint, WorkflowEvent, WorkflowStep } from "cloudflare:workers";
import { handlePortal } from "./portal";

export interface Env {
  DB: D1Database;
  CRAWL: Workflow;
  USER_AGENT: string;
  PROBE_BATCH?: string;   // jumlah host per step (default 8)
  STAGGER_SEC?: string;   // jeda antar-domain saat cron (default 30)
  ADMIN_TOKEN?: string;   // secret: wrangler secret put ADMIN_TOKEN
}

type Params = { domain: string; delaySec?: number };

type Probe = {
  host: string;
  resolves: number;
  ip: string | null;
  cname: string | null;
  internal_ip: number;
  http_status: number;
  final_url: string | null;
  title: string | null;
  server: string | null;
  app_guess: string | null;
};

const now = () => new Date().toISOString();
const HOST_RE = /^(?=.{1,253}$)([a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?\.)+[a-z]{2,}$/;

// ---------------------------------------------------------------- Workflow

export class PtkinCrawl extends WorkflowEntrypoint<Env, Params> {
  async run(event: WorkflowEvent<Params>, step: WorkflowStep) {
    const { domain, delaySec = 0 } = event.payload;
    const runId = event.instanceId;
    const ua = this.env.USER_AGENT;
    const batchSize = Math.max(1, Number(this.env.PROBE_BATCH ?? 8));

    if (delaySec > 0) await step.sleep("stagger", delaySec * 1000);

    await step.do("start", async () => {
      await this.env.DB.batch([
        this.env.DB.prepare(
          "INSERT OR REPLACE INTO scan_run (id, domain, started_at, status) VALUES (?,?,?, 'berjalan')"
        ).bind(runId, domain, now()),
        this.env.DB.prepare(
          "UPDATE ptkin SET last_scan_at = ?, last_status = 'berjalan' WHERE domain = ?"
        ).bind(now(), domain),
      ]);
    });

    // 1. Pastikan domain utama memang ada
    const rootOk = await step.do("cek-domain-utama", async () => (await resolve(domain)).resolves);
    if (!rootOk) {
      await step.do("tandai-tidak-resolve", async () => {
        await this.finish(runId, domain, "gagal", "domain_tidak_resolve", 0, 0, null, "domain utama tidak resolve");
      });
      return { domain, status: "domain_tidak_resolve" };
    }

    // 2. Enumerasi subdomain dari CT log
    let enumResult: { source: string; hosts: string[] };
    try {
      enumResult = await step.do(
        "enumerasi-ct",
        { retries: { limit: 4, delay: "1 minute", backoff: "exponential" }, timeout: "3 minutes" },
        async () => {
          let source = "crt.sh";
          let names = await fromCrtSh(domain, ua).catch(() => null);
          if (!names || names.size === 0) {
            source = "certspotter";
            names = await fromCertSpotter(domain, ua);
          }
          names.add(domain);
          names.add(`www.${domain}`);
          return { source, hosts: [...names].sort() };
        }
      );
    } catch (e) {
      await step.do("tandai-gagal-enumerasi", async () => {
        await this.finish(runId, domain, "gagal", `gagal: ${String(e).slice(0, 200)}`, 0, 0, null, String(e));
      });
      return { domain, status: "gagal" };
    }
    const { source, hosts } = enumResult;

    // 3. Simpan host yang ditemukan
    await step.do("simpan-temuan", async () => {
      const t = now();
      const stmts = hosts.map((h) =>
        this.env.DB.prepare(
          `INSERT INTO subdomain (host, domain, source, first_seen, last_seen) VALUES (?,?,?,?,?)
           ON CONFLICT(host) DO UPDATE SET last_seen = excluded.last_seen, source = excluded.source`
        ).bind(h, domain, source, t, t)
      );
      for (let i = 0; i < stmts.length; i += 100) await this.env.DB.batch(stmts.slice(i, i + 100));
    });

    // 4. Probe bertahap (beberapa host per step agar tidak melewati batas subrequest)
    let alive = 0;
    let redirectTo: string | null = null;
    for (let i = 0; i < hosts.length; i += batchSize) {
      const chunk = hosts.slice(i, i + batchSize);
      const r = await step.do(
        `probe-${i}`,
        { retries: { limit: 2, delay: "15 seconds" }, timeout: "5 minutes" },
        async () => {
          const results = await mapLimit(chunk, 4, (h) => probeHost(h, ua));
          const t = now();
          await this.env.DB.batch(
            results.map((p) =>
              this.env.DB.prepare(
                `UPDATE subdomain SET resolves=?, ip=?, cname=?, internal_ip=?, http_status=?, final_url=?,
                 title=?, server=?, app_guess=?, last_checked=? WHERE host=?`
              ).bind(p.resolves, p.ip, p.cname, p.internal_ip, p.http_status, p.final_url,
                     p.title, p.server, p.app_guess, t, p.host)
            )
          );
          // deteksi domain utama dialihkan ke domain lain (mis. setelah alih status)
          let redir: string | null = null;
          for (const p of results) {
            if ((p.host === domain || p.host === `www.${domain}`) && p.final_url) {
              const fh = safeHost(p.final_url);
              if (fh && fh !== domain && !fh.endsWith(`.${domain}`)) redir = fh;
            }
          }
          return { alive: results.filter((p) => p.http_status > 0).length, redir };
        }
      );
      alive += r.alive;
      if (r.redir) redirectTo = r.redir;
    }

    await step.do("selesai", async () => {
      await this.finish(runId, domain, "selesai", "selesai", hosts.length, alive, redirectTo, null, source);
    });

    return { domain, found: hosts.length, alive, source };
  }

  private async finish(
    runId: string, domain: string, runStatus: string, ptkinStatus: string,
    found: number, alive: number, redirectTo: string | null, error: string | null, source: string | null = null
  ) {
    await this.env.DB.batch([
      this.env.DB.prepare(
        "UPDATE scan_run SET finished_at=?, status=?, found=?, alive=?, error=?, source=? WHERE id=?"
      ).bind(now(), runStatus, found, alive, error, source, runId),
      this.env.DB.prepare(
        "UPDATE ptkin SET last_status=?, redirect_to=COALESCE(?, redirect_to) WHERE domain=?"
      ).bind(ptkinStatus, redirectTo, domain),
    ]);
  }
}

// ---------------------------------------------------------------- Enumerasi

function cleanNames(raw: string[], domain: string): Set<string> {
  const out = new Set<string>();
  for (let n of raw) {
    n = n.trim().toLowerCase().replace(/\.$/, "");
    if (n.startsWith("*.")) n = n.slice(2);
    if ((n === domain || n.endsWith(`.${domain}`)) && HOST_RE.test(n)) out.add(n);
  }
  return out;
}

async function fromCrtSh(domain: string, ua: string): Promise<Set<string>> {
  const url = `https://crt.sh/?q=${encodeURIComponent("%." + domain)}&output=json&deduplicate=Y`;
  const res = await fetch(url, { headers: { "User-Agent": ua }, signal: AbortSignal.timeout(90_000) });
  if (!res.ok) throw new Error(`crt.sh HTTP ${res.status}`);
  const rows = await res.json<{ name_value: string }[]>();
  return cleanNames(rows.flatMap((r) => r.name_value.split("\n")), domain);
}

async function fromCertSpotter(domain: string, ua: string): Promise<Set<string>> {
  const all: string[] = [];
  let after = "";
  for (let page = 0; page < 5; page++) {
    const url = `https://api.certspotter.com/v1/issuances?domain=${domain}&include_subdomains=true&expand=dns_names${after ? `&after=${after}` : ""}`;
    const res = await fetch(url, { headers: { "User-Agent": ua }, signal: AbortSignal.timeout(30_000) });
    if (!res.ok) throw new Error(`certspotter HTTP ${res.status}`);
    const rows = await res.json<{ id: string; dns_names: string[] }[]>();
    if (!rows.length) break;
    rows.forEach((r) => all.push(...r.dns_names));
    after = rows[rows.length - 1].id;
  }
  return cleanNames(all, domain);
}

// ---------------------------------------------------------------- DNS & HTTP

async function resolve(host: string) {
  let cname: string | null = null;
  for (const type of ["A", "AAAA"]) {
    const res = await fetch(
      `https://cloudflare-dns.com/dns-query?name=${encodeURIComponent(host)}&type=${type}`,
      { headers: { accept: "application/dns-json" }, signal: AbortSignal.timeout(10_000) }
    );
    if (!res.ok) continue;
    const j = await res.json<{ Status: number; Answer?: { type: number; data: string }[] }>();
    const ans = j.Answer ?? [];
    cname ??= ans.find((a) => a.type === 5)?.data.replace(/\.$/, "") ?? null;
    const ips = ans.filter((a) => a.type === 1 || a.type === 28).map((a) => a.data);
    if (ips.length) return { resolves: true, ips, cname };
    if (j.Status === 3) break; // NXDOMAIN: tidak perlu cek AAAA
  }
  return { resolves: false, ips: [] as string[], cname };
}

function isPrivate(ip: string) {
  return /^(10\.|127\.|192\.168\.|169\.254\.|172\.(1[6-9]|2\d|3[01])\.|100\.(6[4-9]|[7-9]\d|1[01]\d|12[0-7])\.)/.test(ip)
    || /^(fc|fd|fe80|::1)/i.test(ip);
}

async function probeHost(host: string, ua: string): Promise<Probe> {
  const base: Probe = {
    host, resolves: 0, ip: null, cname: null, internal_ip: 0,
    http_status: 0, final_url: null, title: null, server: null, app_guess: null,
  };
  let dns;
  try { dns = await resolve(host); } catch { return base; }
  base.cname = dns.cname;
  if (!dns.resolves) return base;
  base.resolves = 1;
  base.ip = dns.ips.join(",");
  if (dns.ips.every(isPrivate)) { base.internal_ip = 1; return base; }

  for (const scheme of ["https", "http"]) {
    try {
      const res = await fetch(`${scheme}://${host}/`, {
        redirect: "follow",
        headers: { "User-Agent": ua, accept: "text/html,*/*;q=0.8" },
        signal: AbortSignal.timeout(12_000),
      });
      const html = await readLimited(res, 65_536);
      const title = html.match(/<title[^>]*>([\s\S]*?)<\/title>/i)?.[1];
      return {
        ...base,
        http_status: res.status,
        final_url: res.url || `${scheme}://${host}/`,
        title: title ? decodeEntities(title).replace(/\s+/g, " ").trim().slice(0, 200) : null,
        server: res.headers.get("server"),
        app_guess: detectApp(html, res.headers, title ?? ""),
      };
    } catch { /* coba skema berikutnya */ }
  }
  return base;
}

async function readLimited(res: Response, limit: number): Promise<string> {
  if (!res.body) return "";
  const reader = res.body.getReader();
  const dec = new TextDecoder();
  let out = "";
  while (out.length < limit) {
    const { done, value } = await reader.read();
    if (done) break;
    out += dec.decode(value, { stream: true });
  }
  reader.cancel().catch(() => {});
  return out;
}

function decodeEntities(s: string) {
  return s.replace(/&amp;/g, "&").replace(/&lt;/g, "<").replace(/&gt;/g, ">")
    .replace(/&quot;/g, '"').replace(/&#39;|&#039;/g, "'").replace(/&#(\d+);/g, (_, n) => String.fromCharCode(+n));
}

const APP_RULES: [string, RegExp][] = [
  ["OJS", /pkp_structure|open journal systems|pkp-lib|\/index\.php\/[^"']+\/issue/i],
  ["SIAKAD Cloud (SEVIMA)", /siakadcloud|sevima/i],
  ["Moodle", /moodle/i],
  ["Odoo", /\bodoo\b|\/web\/static\//i],
  ["DSpace", /dspace/i],
  ["EPrints", /eprints/i],
  ["SLiMS", /slims|senayan library/i],
  ["WordPress", /wp-content|wp-includes/i],
  ["Joomla", /joomla/i],
  ["Roundcube/Webmail", /roundcube|rcmloginuser/i],
  ["Zimbra", /zimbra/i],
  ["cPanel", /cpanel|cpsess/i],
  ["phpMyAdmin", /phpmyadmin/i],
  ["Grafana", /grafana/i],
  ["Wazuh", /wazuh/i],
];

function detectApp(html: string, headers: Headers, title: string): string | null {
  const cookies = headers.get("set-cookie") ?? "";
  const hay = `${title}\n${html}\n${cookies}\n${headers.get("x-powered-by") ?? ""}`;
  for (const [name, re] of APP_RULES) if (re.test(hay)) return name;
  if (/neo ?feeder|feeder pddikti/i.test(title)) return "Neo Feeder";
  if (/laravel_session/i.test(cookies)) return "Laravel";
  if (/ci_session/i.test(cookies)) return "CodeIgniter";
  const gen = html.match(/<meta[^>]+name=["']generator["'][^>]+content=["']([^"']+)/i)?.[1];
  return gen ? gen.slice(0, 60) : null;
}

function safeHost(u: string) {
  try { return new URL(u).hostname.toLowerCase(); } catch { return null; }
}

async function mapLimit<T, R>(items: T[], limit: number, fn: (x: T) => Promise<R>): Promise<R[]> {
  const out: R[] = new Array(items.length);
  let idx = 0;
  const workers = Array.from({ length: Math.min(limit, items.length) }, async () => {
    while (idx < items.length) {
      const i = idx++;
      out[i] = await fn(items[i]);
    }
  });
  await Promise.all(workers);
  return out;
}

// ---------------------------------------------------------------- Entrypoints

export default {
  // Portal publik read-only + POST /api/scan (butuh ADMIN_TOKEN)
  fetch: (req: Request, env: Env) => handlePortal(req, env),

  // Cron mingguan: semua PTKIN aktif, dijalankan bertahap
  async scheduled(_ctrl: ScheduledController, env: Env): Promise<void> {
    const stagger = Number(env.STAGGER_SEC ?? 30);
    const { results } = await env.DB.prepare(
      "SELECT domain FROM ptkin WHERE aktif = 1 ORDER BY domain"
    ).all<{ domain: string }>();
    const stamp = Date.now();
    const batch = results.map((r, i) => ({
      id: `${r.domain.replace(/[^a-z0-9]/gi, "-")}-${stamp}`,
      params: { domain: r.domain, delaySec: i * stagger },
    }));
    for (let i = 0; i < batch.length; i += 100) {
      await env.CRAWL.createBatch(batch.slice(i, i + 100));
    }
  },
} satisfies ExportedHandler<Env>;
