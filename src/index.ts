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
  PROBE_BATCH?: string;        // jumlah host per instance probe (default 5)
  STAGGER_SEC?: string;        // jeda antar-domain saat cron (default 60)
  ADMIN_TOKEN?: string;        // secret: wrangler secret put ADMIN_TOKEN
  CERTSPOTTER_TOKEN?: string;  // secret opsional: API key CertSpotter (kuota lebih besar)
}

/**
 * Satu kelas Workflow, dua mode:
 * - "domain" (default): enumerasi subdomain lalu fan-out ke instance "probe".
 * - "probe": memeriksa beberapa host saja. Dipecah begini karena batas subrequest Workers
 *   (50 di paket Free) berlaku per instance, bukan per step.
 */
type Params = {
  domain: string;
  delaySec?: number;
  mode?: "domain" | "probe";
  hosts?: string[];
  runId?: string;
};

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
    if (event.payload.delaySec && event.payload.delaySec > 0) {
      await step.sleep("stagger", event.payload.delaySec * 1000);
    }
    return event.payload.mode === "probe"
      ? this.runProbe(event, step)
      : this.runDomain(event, step);
  }

  // ------------------------------------------------ mode domain
  private async runDomain(event: WorkflowEvent<Params>, step: WorkflowStep) {
    const { domain } = event.payload;
    const runId = event.instanceId;
    const ua = this.env.USER_AGENT;
    const batchSize = Math.max(1, Math.min(8, Number(this.env.PROBE_BATCH ?? 5)));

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
        await this.markRun(runId, domain, "gagal", "domain_tidak_resolve", "domain utama tidak resolve");
      });
      return { domain, status: "domain_tidak_resolve" };
    }

    // 2. Enumerasi subdomain (semua level, termasuk sub-subdomain) dari CT log
    let enumResult: { source: string; hosts: string[]; note: string | null };
    try {
      enumResult = await step.do(
        "enumerasi-ct",
        { retries: { limit: 5, delay: "2 minutes", backoff: "exponential" }, timeout: "5 minutes" },
        async () => {
          // Gabungkan banyak sumber pasif. CT log saja tidak cukup: kampus yang memakai
          // sertifikat wildcard (*.domain) tidak menampakkan nama subdomain di CT log.
          const errs: string[] = [];
          const names = new Set<string>();
          const used: string[] = [];
          const collect = async (label: string, fn: () => Promise<Set<string>>) => {
            try {
              const got = await fn();
              got.forEach((n) => names.add(n));
              used.push(`${label}:${got.size}`);
            } catch (e) {
              errs.push(`${label}: ${String(e).slice(0, 80)}`);
            }
          };
          await collect("crt.sh", async () => {
            let last: unknown;
            for (let i = 0; i < 2; i++) {
              try { return await fromCrtSh(domain, ua); } catch (e) { last = e; await new Promise((r) => setTimeout(r, 10_000)); }
            }
            throw last;
          });
          await Promise.all([
            collect("certspotter", () => fromCertSpotter(domain, ua, this.env.CERTSPOTTER_TOKEN)),
            collect("wayback", () => fromWayback(domain, ua)),
            collect("otx", () => fromOtx(domain, ua)),
            collect("anubis", () => fromAnubis(domain, ua)),
            collect("hackertarget", () => fromHackerTarget(domain, ua)),
            collect("homepage", () => fromHomepage(domain, ua)),
          ]);
          // Hanya domain utama/www = hampir pasti kedua sumber gagal -> lempar agar step diulang (backoff).
          const meaningful = [...names].filter((n) => n !== domain && n !== `www.${domain}`);
          if (meaningful.length === 0) throw new Error(`CT log kosong/gagal: ${errs.join("; ") || "tidak ada hasil"}`);
          const source = used.join(" ");
          const note = errs.length ? errs.join("; ") : null;
          names.add(domain);
          names.add(`www.${domain}`);
          return { source, hosts: [...names].sort(), note };
        }
      );
    } catch (e) {
      await step.do("tandai-gagal-enumerasi", async () => {
        await this.markRun(runId, domain, "gagal", `gagal: ${String(e).slice(0, 200)}`, String(e));
      });
      return { domain, status: "gagal" };
    }
    const { source, hosts, note } = enumResult;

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
      await this.env.DB.prepare(
        "UPDATE scan_run SET found = ?, probed = 0, alive = 0, source = ?, error = ? WHERE id = ?"
      ).bind(hosts.length, source, note, runId).run();
    });

    // 4. Fan-out: satu instance "probe" per beberapa host, dengan jeda kecil agar server kampus tidak dibanjiri
    const chunks: string[][] = [];
    for (let i = 0; i < hosts.length; i += batchSize) chunks.push(hosts.slice(i, i + batchSize));
    for (let c = 0; c < chunks.length; c += 100) {
      await step.do(`fanout-${c}`, async () => {
        await this.env.CRAWL.createBatch(
          chunks.slice(c, c + 100).map((hs, j) => ({
            id: `${runId}-p${c + j}`.slice(0, 100),
            params: { mode: "probe", domain, hosts: hs, runId, delaySec: (c + j) * 3 } satisfies Params,
          }))
        );
      });
    }

    return { domain, found: hosts.length, probeInstances: chunks.length, source };
  }

  // ------------------------------------------------ mode probe
  private async runProbe(event: WorkflowEvent<Params>, step: WorkflowStep) {
    const { domain, hosts = [], runId = "" } = event.payload;
    const ua = this.env.USER_AGENT;

    const r = await step.do(
      "probe",
      { retries: { limit: 2, delay: "30 seconds" }, timeout: "5 minutes" },
      async () => {
        const results = await mapLimit(hosts, 3, (h) => probeHost(h, ua));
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

    // Catat progres; instance probe terakhir menandai scan selesai.
    await step.do("catat-progres", async () => {
      const t = now();
      const stmts = [
        this.env.DB.prepare("UPDATE scan_run SET probed = probed + ?, alive = alive + ? WHERE id = ?")
          .bind(hosts.length, r.alive, runId),
        this.env.DB.prepare(
          `UPDATE scan_run SET status = 'selesai', finished_at = ?
            WHERE id = ? AND status = 'berjalan' AND probed >= found`
        ).bind(t, runId),
        this.env.DB.prepare(
          `UPDATE ptkin SET last_status = 'selesai'
            WHERE domain = ? AND EXISTS (SELECT 1 FROM scan_run WHERE id = ? AND status = 'selesai')`
        ).bind(domain, runId),
      ];
      if (r.redir) {
        stmts.push(this.env.DB.prepare("UPDATE ptkin SET redirect_to = ? WHERE domain = ?").bind(r.redir, domain));
      }
      await this.env.DB.batch(stmts);
    });

    return { domain, probed: hosts.length, alive: r.alive };
  }

  private async markRun(runId: string, domain: string, runStatus: string, ptkinStatus: string, error: string | null) {
    await this.env.DB.batch([
      this.env.DB.prepare("UPDATE scan_run SET finished_at=?, status=?, error=? WHERE id=?")
        .bind(now(), runStatus, error, runId),
      this.env.DB.prepare("UPDATE ptkin SET last_status=? WHERE domain=?").bind(ptkinStatus, domain),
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

async function fromCertSpotter(domain: string, ua: string, token?: string): Promise<Set<string>> {
  const all: string[] = [];
  let after = "";
  const headers: Record<string, string> = { "User-Agent": ua };
  if (token) headers.Authorization = `Bearer ${token}`;
  for (let page = 0; page < 10; page++) {
    const url = `https://api.certspotter.com/v1/issuances?domain=${domain}&include_subdomains=true&expand=dns_names${after ? `&after=${after}` : ""}`;
    const res = await fetch(url, { headers, signal: AbortSignal.timeout(30_000) });
    if (!res.ok) throw new Error(`certspotter HTTP ${res.status}`);
    const rows = await res.json<{ id: string; dns_names: string[] }[]>();
    if (!rows.length) break;
    rows.forEach((r) => all.push(...r.dns_names));
    after = rows[rows.length - 1].id;
  }
  return cleanNames(all, domain);
}

async function getText(url: string, ua: string, ms = 45_000) {
  const res = await fetch(url, { headers: { "User-Agent": ua, accept: "*/*" }, signal: AbortSignal.timeout(ms) });
  if (!res.ok) throw new Error(`HTTP ${res.status}`);
  return res.text();
}

function hostsInText(text: string, domain: string): Set<string> {
  const esc = domain.replace(/[.-]/g, (c) => "\\" + c);
  const re = new RegExp(`(?:[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?\\.)*${esc}`, "gi");
  return cleanNames(text.match(re) ?? [], domain);
}

// Wayback Machine CDX: host yang pernah diarsipkan (hanya kolom host, dibatasi agar ringan)
async function fromWayback(domain: string, ua: string) {
  const url = `https://web.archive.org/cdx/search/cdx?url=*.${domain}&fl=original&collapse=urlkey&limit=30000`;
  return hostsInText(await getText(url, ua, 90_000), domain);
}

// AlienVault OTX passive DNS
async function fromOtx(domain: string, ua: string) {
  const t = await getText(`https://otx.alienvault.com/api/v1/indicators/domain/${domain}/passive_dns`, ua);
  return hostsInText(t, domain);
}

async function fromAnubis(domain: string, ua: string) {
  return hostsInText(await getText(`https://jldc.me/anubis/subdomains/${domain}`, ua), domain);
}

// HackerTarget (kuota gratis harian terbatas)
async function fromHackerTarget(domain: string, ua: string) {
  const t = await getText(`https://api.hackertarget.com/hostsearch/?q=${domain}`, ua);
  if (/API count exceeded|error/i.test(t.slice(0, 100))) throw new Error(t.slice(0, 60));
  return hostsInText(t, domain);
}

// Tautan di halaman depan kampus
async function fromHomepage(domain: string, ua: string) {
  const out = new Set<string>();
  for (const u of [`https://${domain}/`, `https://www.${domain}/`]) {
    try { hostsInText(await getText(u, ua, 20_000), domain).forEach((h) => out.add(h)); } catch { /* lanjut */ }
  }
  return out;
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
    const stagger = Number(env.STAGGER_SEC ?? 60);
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
