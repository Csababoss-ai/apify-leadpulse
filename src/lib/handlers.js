// LeadPulse handlers: B2B company, tech-stack, public contact & pricing enrichment from live public websites.
import dns from "node:dns/promises";
import net from "node:net";

export class InputError extends Error {
  constructor(message, statusCode = 400) { super(message); this.statusCode = statusCode; }
}

const UA = "Mozilla/5.0 (compatible; LeadPulseBot/1.0; +https://rolenod.com)";
const MAX_BYTES = 1_500_000;

function isPrivateIp(ip) {
  if (net.isIPv4(ip)) {
    const p = ip.split(".").map(Number);
    return p[0] === 10 || p[0] === 127 || p[0] === 0 || (p[0] === 169 && p[1] === 254) ||
      (p[0] === 172 && p[1] >= 16 && p[1] <= 31) || (p[0] === 192 && p[1] === 168) ||
      (p[0] === 100 && p[1] >= 64 && p[1] <= 127) || p[0] >= 224 || (p[0] === 192 && p[1] === 0 && p[2] === 0) ||
      (p[0] === 198 && (p[1] === 18 || p[1] === 19) && process.env.LEADPULSE_ALLOW_BENCH_NET !== "1");
  }
  if (net.isIPv6(ip)) {
    const l = ip.toLowerCase();
    if (l === "::1" || l === "::") return true;
    if (l.startsWith("::ffff:")) return isPrivateIp(l.slice(7));
    return l.startsWith("fc") || l.startsWith("fd") || l.startsWith("fe80") || l.startsWith("ff");
  }
  return true;
}

export function normalizeTarget(raw) {
  if (typeof raw !== "string" || !raw.trim()) throw new InputError("domain (or url) is required, e.g. 'stripe.com'");
  let s = raw.trim();
  if (!/^[a-z][a-z0-9+.-]*:\/\//i.test(s)) {
    if (/^[a-z][a-z0-9+.-]*:/i.test(s) && !/^[^:]+:\d+/.test(s)) throw new InputError("Only http and https URLs are allowed");
    s = "https://" + s;
  }
  let u;
  try { u = new URL(s); } catch { throw new InputError("Invalid domain or URL"); }
  if (u.protocol !== "http:" && u.protocol !== "https:") throw new InputError("Only http and https URLs are allowed");
  if (u.username || u.password) throw new InputError("Credentials in URL are not allowed");
  const host = u.hostname.replace(/^\[|\]$/g, "").toLowerCase();
  if (!host || host === "localhost" || host.endsWith(".localhost") || host.endsWith(".local") || host.endsWith(".internal") || host === "metadata.google.internal")
    throw new InputError("Blocked host (localhost/internal targets are not allowed)");
  if (net.isIP(host)) { if (isPrivateIp(host)) throw new InputError("Blocked host (private, loopback or metadata IP)"); }
  else if (!host.includes(".")) throw new InputError("Invalid domain");
  if (u.port && !["80", "443"].includes(u.port)) throw new InputError("Only ports 80 and 443 are allowed");
  return u;
}

async function assertPublic(u) {
  const host = u.hostname.replace(/^\[|\]$/g, "");
  if (net.isIP(host)) { if (isPrivateIp(host)) throw new InputError("Blocked host (private IP)"); return; }
  let addrs;
  try { addrs = await dns.lookup(host, { all: true }); } catch { throw new InputError("Domain does not resolve: " + host, 422); }
  if (!addrs.length || addrs.some((a) => isPrivateIp(a.address))) throw new InputError("Blocked host (resolves to a private IP)");
}

export async function safeFetch(url, { timeoutMs = 8000, maxRedirects = 4 } = {}) {
  let u = typeof url === "string" ? normalizeTarget(url) : url;
  for (let i = 0; i <= maxRedirects; i++) {
    await assertPublic(u);
    const ctrl = new AbortController();
    const t = setTimeout(() => ctrl.abort(), timeoutMs);
    let res;
    try {
      res = await fetch(u.href, { redirect: "manual", signal: ctrl.signal, headers: { "user-agent": UA, accept: "text/html,application/xhtml+xml,*/*;q=0.8", "accept-language": "en-US,en;q=0.9" } });
    } catch (e) { clearTimeout(t); throw new InputError("Fetch failed for " + u.hostname + ": " + (e?.name === "AbortError" ? "timeout" : e?.message), 502); }
    if (res.status >= 300 && res.status < 400 && res.headers.get("location")) {
      clearTimeout(t);
      u = normalizeTarget(new URL(res.headers.get("location"), u).href);
      continue;
    }
    let text = "";
    try {
      const reader = res.body?.getReader();
      const dec = new TextDecoder();
      let n = 0;
      if (reader) while (true) { const { done, value } = await reader.read(); if (done) break; n += value.length; text += dec.decode(value, { stream: true }); if (n > MAX_BYTES) { ctrl.abort(); break; } }
    } catch { /* partial body ok */ }
    clearTimeout(t);
    const headers = {}; res.headers.forEach((v, k) => { headers[k] = v; });
    return { url: u.href, status: res.status, headers, html: text };
  }
  throw new InputError("Too many redirects", 502);
}

const decode = (s) => String(s || "").replace(/&amp;/g, "&").replace(/&quot;/g, '"').replace(/&#39;|&#x27;/g, "'").replace(/&lt;/g, "<").replace(/&gt;/g, ">").replace(/&nbsp;/g, " ").replace(/\s+/g, " ").trim();
function meta(html, key) {
  const re1 = new RegExp('<meta[^>]+(?:name|property)=["\']' + key + '["\'][^>]*content=["\']([^"\']*)["\']', "i");
  const re2 = new RegExp('<meta[^>]+content=["\']([^"\']*)["\'][^>]*(?:name|property)=["\']' + key + '["\']', "i");
  const m = html.match(re1) || html.match(re2);
  return m ? decode(m[1]) : null;
}
const abs = (href, base) => { try { return new URL(decode(href), base).href; } catch { return null; } };
function links(html, base) {
  const out = []; const re = /<a\b[^>]*href=["']([^"'#][^"']*)["'][^>]*>([\s\S]{0,300}?)<\/a>/gi; let m;
  while ((m = re.exec(html))) { const h = abs(m[1], base); if (h) out.push({ href: h, text: decode(m[2].replace(/<[^>]+>/g, " ")).slice(0, 80) }); }
  return out;
}

const SOCIAL = {
  x: /^https?:\/\/(www\.)?(twitter|x)\.com\/(?!intent|share|home|search|i\/)[A-Za-z0-9_]{1,30}\/?$/i,
  linkedin: /^https?:\/\/([a-z]{2,3}\.)?linkedin\.com\/(company|school|in|showcase)\/[^/?#]+\/?/i,
  github: /^https?:\/\/(www\.)?github\.com\/[A-Za-z0-9-]+\/?$/i,
  youtube: /^https?:\/\/(www\.)?youtube\.com\/(@|c\/|channel\/|user\/)[^/?#]+/i,
  instagram: /^https?:\/\/(www\.)?instagram\.com\/[A-Za-z0-9_.]+\/?$/i,
  facebook: /^https?:\/\/(www\.)?facebook\.com\/[A-Za-z0-9.\-]+\/?$/i,
  tiktok: /^https?:\/\/(www\.)?tiktok\.com\/@[A-Za-z0-9_.]+/i,
  discord: /^https?:\/\/(www\.)?(discord\.gg|discord\.com\/invite)\/[A-Za-z0-9]+/i,
};
function socials(html, base) {
  const res = {}; const all = new Set(links(html, base).map((l) => l.href));
  const re = /https?:\/\/(?:www\.)?(?:twitter|x|linkedin|github|youtube|instagram|facebook|tiktok|discord)\.(?:com|gg)\/[^\s"'<>\\)]+/gi; let m;
  while ((m = re.exec(html))) all.add(m[0]);
  for (const h of all) for (const [k, re2] of Object.entries(SOCIAL)) if (!res[k] && re2.test(h.split("?")[0])) res[k] = h.split("?")[0].replace(/\/$/, "");
  return res;
}

const BAD_EMAIL = /(example\.|domain\.com|email\.com|yourcompany|sentry|wixpress|@sentry|\.png|\.jpg|\.jpeg|\.gif|\.svg|\.webp|\.css|\.js$|@2x|@3x|noreply|no-reply|u003e|placeholder|test@|user@|name@|john|jane)/i;
function emails(html) {
  const out = new Set();
  const re = /(?:mailto:)?([A-Za-z0-9._%+-]{1,64}@[A-Za-z0-9.-]+\.[A-Za-z]{2,24})/g; let m;
  while ((m = re.exec(html))) { const e = decode(m[1]).toLowerCase().replace(/\.$/, ""); if (!BAD_EMAIL.test(e) && !/^\d/.test(e.split("@")[1]) && !/^[0-9a-f]{16,}$/.test(e.split("@")[0]) && !/@errors\./.test(e)) out.add(e); }
  return [...out].slice(0, 25);
}
function mailtos(html) {
  const out = new Set(); const re = /href=["']mailto:([^"'?]+)/gi; let m;
  while ((m = re.exec(html))) { let e; try { e = decodeURIComponent(decode(m[1])).toLowerCase(); } catch { continue; } if (!BAD_EMAIL.test(e)) out.add(e); }
  return [...out];
}

const KEY_PAGES = ["pricing", "careers", "jobs", "about", "contact", "blog", "docs", "customers", "security", "changelog"];
function keyPages(html, base) {
  const host = new URL(base).hostname.replace(/^www\./, "");
  const res = {};
  for (const l of links(html, base)) {
    let u; try { u = new URL(l.href); } catch { continue; }
    const h = u.hostname.replace(/^www\./, "");
    if (h !== host && !h.endsWith("." + host)) continue;
    const seg = (u.pathname.split("/").filter(Boolean)[0] || "").toLowerCase();
    const sub = h.split(".")[0];
    for (const k of KEY_PAGES) {
      if (res[k]) continue;
      if (seg === k || seg === k + "-us" || (h !== host && sub === k && u.pathname.length <= 1) || (k === "about" && seg === "company") || (k === "contact" && (seg === "contact-sales" || seg === "contact-us"))) res[k] = (u.origin + u.pathname).replace(/\/$/, "");
    }
  }
  if (res.jobs && !res.careers) res.careers = res.jobs; delete res.jobs;
  return res;
}

const T = (re) => (_h, html) => re.test(html);
const TECH = [
  ["Cloudflare", "CDN/Hosting", (h) => /cloudflare/i.test(h.server || "") || h["cf-ray"] !== undefined],
  ["Vercel", "CDN/Hosting", (h) => /vercel/i.test(h.server || "") || h["x-vercel-id"] !== undefined || h["x-vercel-cache"] !== undefined],
  ["Netlify", "CDN/Hosting", (h) => /netlify/i.test(h.server || "") || h["x-nf-request-id"] !== undefined],
  ["Amazon CloudFront", "CDN/Hosting", (h) => /cloudfront/i.test((h.via || "") + (h["x-cache"] || "")) || h["x-amz-cf-id"] !== undefined],
  ["AWS", "CDN/Hosting", (h) => /AmazonS3|awselb/i.test((h.server || "") + (h["set-cookie"] || "")) || h["x-amz-cf-id"] !== undefined || h["x-amz-request-id"] !== undefined],
  ["Fastly", "CDN/Hosting", (h) => h["x-fastly-request-id"] !== undefined || /fastly|cache-[a-z]{3}\d/i.test(h["x-served-by"] || "")],
  ["Akamai", "CDN/Hosting", (h) => /akamai/i.test(h.server || "") || h["x-akamai-transformed"] !== undefined],
  ["Google Cloud", "CDN/Hosting", (h) => /gws|Google Frontend/i.test(h.server || "")],
  ["GitHub Pages", "CDN/Hosting", (h) => /GitHub\.com/i.test(h.server || "")],
  ["Nginx", "Web server", (h) => /nginx/i.test(h.server || "")],
  ["Next.js", "Framework", (h, html) => h["x-nextjs-cache"] !== undefined || /next\.js/i.test(h["x-powered-by"] || "") || /\/_next\/static|__NEXT_DATA__|self\.__next_f/.test(html)],
  ["Nuxt", "Framework", T(/__NUXT__|\/_nuxt\//)],
  ["React", "Framework", T(/react-dom|data-reactroot|__NEXT_DATA__|\/_next\/static|self\.__next_f|_reactListening/)],
  ["Vue.js", "Framework", T(/__VUE__|data-v-[0-9a-f]{6,}|vue(\.min)?\.js|__NUXT__/)],
  ["Astro", "Framework", T(/astro-island|\/_astro\/|data-astro-cid/)],
  ["Svelte/SvelteKit", "Framework", T(/__sveltekit|svelte-[a-z0-9]{5,}|\/_app\/immutable\//)],
  ["Gatsby", "Framework", T(/___gatsby|gatsby-/)],
  ["Remix", "Framework", T(/__remixContext|__remixManifest/)],
  ["Angular", "Framework", T(/ng-version=|ng-app/)],
  ["Tailwind CSS", "UI", T(/class="[^"]*\b(?:md|lg|xl):(?:flex|grid|hidden|block|px-|py-|text-)/)],
  ["Webflow", "CMS/Commerce", T(/data-wf-page|webflow\.(com|io)|website-files\.com/i)],
  ["Shopify", "CMS/Commerce", (h, html) => h["x-shopid"] !== undefined || /cdn\.shopify\.com|Shopify\.theme/.test(html)],
  ["WordPress", "CMS/Commerce", T(/wp-content\/|wp-includes\/|<meta[^>]+WordPress/i)],
  ["Framer", "CMS/Commerce", (h, html) => /framer/i.test(h.server || "") || /framerusercontent\.com|data-framer-|framer\.com\/m\//.test(html)],
  ["Ghost", "CMS/Commerce", T(/<meta[^>]+generator[^>]+Ghost|ghost\.io|\/ghost\/api/i)],
  ["Squarespace", "CMS/Commerce", T(/squarespace\.com|static1\.squarespace/i)],
  ["Wix", "CMS/Commerce", (h, html) => h["x-wix-request-id"] !== undefined || /wixstatic\.com|parastorage\.com/.test(html)],
  ["HubSpot CMS", "CMS/Commerce", (h) => h["x-hs-hub-id"] !== undefined],
  ["Contentful", "CMS/Commerce", T(/ctfassets\.net/)],
  ["Sanity", "CMS/Commerce", T(/cdn\.sanity\.io/)],
  ["Google Analytics (GA4)", "Analytics/Marketing", T(/googletagmanager\.com\/gtag\/js\?id=G-|gtag\(['"]config['"],\s*['"]G-|google-analytics\.com/)],
  ["Google Tag Manager", "Analytics/Marketing", T(/googletagmanager\.com\/gtm\.js|GTM-[A-Z0-9]{4,}/)],
  ["Plausible", "Analytics/Marketing", T(/plausible\.io\/js/)],
  ["PostHog", "Analytics/Marketing", T(/posthog/i)],
  ["Segment", "Analytics/Marketing", T(/cdn\.segment\.com|segment\.io\/analytics|analytics\.js\/v1/)],
  ["HubSpot", "Analytics/Marketing", T(/js\.hs-scripts\.com|js\.hsforms\.net|hs-analytics|js\.hubspot\.com/i)],
  ["Intercom", "Analytics/Marketing", T(/widget\.intercom\.io|intercomSettings|intercomcdn/)],
  ["Crisp", "Analytics/Marketing", T(/client\.crisp\.chat|\$crisp/)],
  ["Drift", "Analytics/Marketing", T(/js\.driftt\.com|drift\.com\/include/)],
  ["Mixpanel", "Analytics/Marketing", T(/cdn\.mxpnl\.com|mixpanel/i)],
  ["Amplitude", "Analytics/Marketing", T(/cdn\.amplitude\.com|amplitude\.com\/libs/)],
  ["Hotjar", "Analytics/Marketing", T(/static\.hotjar\.com/i)],
  ["Meta Pixel", "Analytics/Marketing", T(/connect\.facebook\.net\/[^"']+fbevents\.js|fbq\(/)],
  ["LinkedIn Insight", "Analytics/Marketing", T(/snap\.licdn\.com|_linkedin_partner_id/)],
  ["Vercel Analytics", "Analytics/Marketing", T(/\/_vercel\/insights|va\.vercel-scripts\.com|vercel-analytics/)],
  ["Sentry", "Monitoring", T(/browser\.sentry-cdn\.com|sentry\.io|__SENTRY__|ingest\.sentry/)],
  ["Datadog RUM", "Monitoring", T(/datadoghq|DD_RUM|datadog-rum/)],
  ["Stripe", "Payments", T(/js\.stripe\.com|stripe\.network|stripe\.com\/v3/)],
  ["Paddle", "Payments", T(/cdn\.paddle\.com|paddle\.js|Paddle\.Setup/)],
  ["Lemon Squeezy", "Payments", T(/lemonsqueezy|lmsqueezy/i)],
  ["Chargebee", "Payments", T(/js\.chargebee\.com/)],
  ["Cookiebot", "Privacy", T(/consent\.cookiebot\.com/)],
  ["OneTrust", "Privacy", T(/cdn\.cookielaw\.org|onetrust/i)],
  ["reCAPTCHA", "Security", T(/google\.com\/recaptcha|grecaptcha/)],
  ["Cloudflare Turnstile", "Security", T(/challenges\.cloudflare\.com\/turnstile/)],
];
export const TECH_COUNT = TECH.length;
function detectTech(headers, html) {
  const h = {}; for (const [k, v] of Object.entries(headers || {})) h[k.toLowerCase()] = String(v);
  const found = [];
  for (const [name, category, test] of TECH) { try { if (test(h, html || "")) found.push({ name, category }); } catch { /* ignore */ } }
  const by = {}; for (const f of found) (by[f.category] ||= []).push(f.name);
  return { technologies: found, by_category: by, count: found.length };
}

function parseHome(page) {
  const { html, url } = page;
  const title = decode((html.match(/<title[^>]*>([\s\S]*?)<\/title>/i) || [])[1] || "");
  const siteName = meta(html, "og:site_name") || meta(html, "application-name");
  const name = siteName || (title.split(/\s[|\-–—:·]\s/)[0] || "").trim() || new URL(url).hostname.replace(/^www\./, "");
  const description = meta(html, "description") || meta(html, "og:description") || meta(html, "twitter:description");
  const h1 = decode(((html.match(/<h1[^>]*>([\s\S]*?)<\/h1>/i) || [])[1] || "").replace(/<[^>]+>/g, " "));
  const iconM = html.match(/<link[^>]+rel=["'][^"']*icon[^"']*["'][^>]*href=["']([^"']+)["']/i) || html.match(/<link[^>]+href=["']([^"']+)["'][^>]*rel=["'][^"']*icon[^"']*["']/i);
  const og = meta(html, "og:image") || meta(html, "twitter:image");
  const lang = (html.match(/<html[^>]+lang=["']([^"']+)/i) || [])[1] || null;
  return { name, title: title || null, tagline: h1 || null, description, language: lang,
    favicon: iconM ? abs(iconM[1], url) : abs("/favicon.ico", url), og_image: og ? abs(og, url) : null };
}

async function fetchHome(body) {
  const raw = body.domain ?? body.url ?? body.website ?? "stripe.com";
  const page = await safeFetch(normalizeTarget(String(raw)));
  if (page.status >= 400 && !page.html) throw new InputError("Website returned HTTP " + page.status, 502);
  return page;
}
const hostOf = (u) => new URL(u).hostname.replace(/^www\./, "");

export async function companyEnrich(body = {}) {
  const page = await fetchHome(body);
  const tech = detectTech(page.headers, page.html);
  return {
    domain: hostOf(page.url), final_url: page.url, http_status: page.status,
    company: parseHome(page),
    social_profiles: socials(page.html, page.url),
    public_emails: [...new Set([...mailtos(page.html), ...emails(page.html)])],
    key_pages: keyPages(page.html, page.url),
    tech_stack: { count: tech.count, by_category: tech.by_category },
    fetched_at: new Date().toISOString(),
  };
}

export async function companyTechStack(body = {}) {
  const page = await fetchHome(body);
  const tech = detectTech(page.headers, page.html);
  const pick = ["server", "x-powered-by", "via", "x-vercel-cache", "cf-cache-status", "x-cache", "strict-transport-security"];
  const hdr = {}; for (const k of pick) if (page.headers[k]) hdr[k] = page.headers[k].slice(0, 200);
  return {
    domain: hostOf(page.url), final_url: page.url, http_status: page.status,
    technologies_checked: TECH_COUNT, ...tech, notable_headers: hdr,
    security: { hsts: !!page.headers["strict-transport-security"], csp: !!page.headers["content-security-policy"], https: page.url.startsWith("https:") },
    fetched_at: new Date().toISOString(),
  };
}

export async function companyContacts(body = {}) {
  const home = await fetchHome(body);
  const kp = keyPages(home.html, home.url);
  const extra = [...new Set([kp.contact, kp.about].filter(Boolean))].slice(0, 2);
  const pages = [{ url: home.url, ok: true }];
  const htmls = [home.html];
  const results = await Promise.allSettled(extra.map((p) => safeFetch(p, { timeoutMs: 6000 })));
  results.forEach((r, i) => { pages.push({ url: extra[i], ok: r.status === "fulfilled" && r.value.status < 400 }); htmls.push(r.status === "fulfilled" ? r.value.html : ""); });
  const em = new Set(), mt = new Set(); let soc = {};
  htmls.forEach((h, i) => { mailtos(h).forEach((e) => mt.add(e)); emails(h).forEach((e) => em.add(e)); soc = { ...socials(h, pages[i].url), ...soc }; });
  mt.forEach((e) => em.add(e));
  const contactLinks = [...new Set(htmls.flatMap((h, i) => links(h, pages[i].url)).filter((l) => /contact|support|help|sales|demo/i.test(l.href + " " + l.text)).map((l) => l.href.split("#")[0]))].slice(0, 15);
  return { domain: hostOf(home.url), pages_checked: pages, public_emails: [...em], mailto_links: [...mt], social_profiles: soc, contact_pages: contactLinks, fetched_at: new Date().toISOString() };
}

function priceSignals(html) {
  const text = decode(html.replace(/<script[\s\S]*?<\/script>/gi, " ").replace(/<style[\s\S]*?<\/style>/gi, " ").replace(/<[^>]+>/g, " "));
  const pts = new Map();
  const re = /([$€£])(\d{1,5}(?:[.,]\d{1,2})?)(?:\s*(?:USD|EUR|GBP))?(\s*(?:\/|per)\s*(?:user|seat|member|editor)?\s*\/?\s*(?:mo(?:nth)?|yr|year|annum|user|seat))?/gi; let m;
  while ((m = re.exec(text))) { const k = m[0].replace(/\s+/g, " ").trim(); if (!pts.has(k)) pts.set(k, { raw: k, currency: { "$": "USD", "€": "EUR", "£": "GBP" }[m[1]], amount: Number(m[2].replace(",", ".")), period: m[3] ? (/y(ea)?r|annum/i.test(m[3]) ? "year" : /mo/i.test(m[3]) ? "month" : "unit") : null, per_seat: /user|seat|member|editor/i.test(m[3] || "") }); }
  const headings = [...new Set([...html.matchAll(/<h[2-4][^>]*>([\s\S]{1,200}?)<\/h[2-4]>/gi)].map((x) => decode(x[1].replace(/<[^>]+>/g, " "))).filter((t) => /^(free|hobby|starter|basic|plus|pro|professional|team|teams|business|growth|scale|premium|enterprise|personal|standard|advanced|ultimate)\b/i.test(t) && t.length < 40))].slice(0, 12);
  const lt = text.toLowerCase();
  return {
    price_points: [...pts.values()].slice(0, 40),
    plan_tiers: headings,
    signals: {
      free_tier: /\bfree (plan|tier|forever)|\$0\b|start for free|get started for free|free\b.{0,20}\bforever/.test(lt),
      free_trial: /free trial|\d+[- ]day trial|try .{0,15}free/.test(lt),
      enterprise: /enterprise/.test(lt),
      contact_sales: /contact sales|talk to sales|book a demo|request a demo/.test(lt),
      annual_billing: /billed (annually|yearly)|annual(ly)? billing|per year|\/yr|\/year/.test(lt),
      monthly_billing: /billed monthly|per month|\/mo\b|\/month/.test(lt),
      per_seat: /per (user|seat|member)|\/user|\/seat/.test(lt),
      usage_based: /usage[- ]based|pay as you go|per (request|call|gb|1,?000)/.test(lt),
    },
  };
}

export async function companyPricingSummary(body = {}) {
  const home = await fetchHome(body);
  const kp = keyPages(home.html, home.url);
  const cands = [...new Set([kp.pricing, new URL("/pricing", home.url).href].filter(Boolean))];
  let page = null;
  for (const c of cands) { try { const p = await safeFetch(c, { timeoutMs: 8000 }); if (p.status < 400 && p.html) { page = p; break; } } catch { /* next */ } }
  const src = page || home;
  return { domain: hostOf(home.url), pricing_page: page ? page.url : null, pricing_page_found: !!page, source_url: src.url, ...priceSignals(src.html), fetched_at: new Date().toISOString() };
}

function domainList(body, max, min, fallback) {
  let arr = body.domains ?? body.urls ?? fallback;
  if (typeof arr === "string") arr = arr.split(/[\s,]+/);
  if (!Array.isArray(arr)) throw new InputError("domains must be an array");
  arr = [...new Set(arr.map((d) => String(d).trim()).filter(Boolean))];
  if (arr.length < min) throw new InputError("Provide at least " + min + " domains");
  if (arr.length > max) throw new InputError("At most " + max + " domains per call");
  arr.forEach((d) => normalizeTarget(d));
  return arr;
}

export async function companyBatchEnrich(body = {}) {
  const list = domainList(body, 5, 1, ["stripe.com", "linear.app"]);
  const rs = await Promise.allSettled(list.map((d) => companyEnrich({ domain: d })));
  const results = rs.map((r, i) => r.status === "fulfilled" ? { domain: list[i], ok: true, data: r.value } : { domain: list[i], ok: false, error: r.reason?.message || String(r.reason) });
  return { requested: list.length, succeeded: results.filter((r) => r.ok).length, results, fetched_at: new Date().toISOString() };
}

export async function companyCompare(body = {}) {
  const list = domainList(body, 4, 2, ["linear.app", "vercel.com"]);
  const rs = await Promise.allSettled(list.map(async (d) => {
    const home = await fetchHome({ domain: d });
    const t = detectTech(home.headers, home.html);
    const p = await companyPricingSummary({ domain: d }).catch(() => null);
    return { domain: hostOf(home.url), tech: t.technologies.map((x) => x.name), tech_by_category: t.by_category, social_channels: Object.keys(socials(home.html, home.url)), key_pages: Object.keys(keyPages(home.html, home.url)), pricing: p ? { found: p.pricing_page_found, tiers: p.plan_tiers, price_points: p.price_points.slice(0, 8).map((x) => x.raw), signals: p.signals } : null };
  }));
  const companies = rs.map((r, i) => r.status === "fulfilled" ? { ok: true, ...r.value } : { ok: false, domain: list[i], error: r.reason?.message });
  const okc = companies.filter((c) => c.ok);
  const allTech = [...new Set(okc.flatMap((c) => c.tech))];
  const shared = allTech.filter((t) => okc.every((c) => c.tech.includes(t)));
  return { compared: list.length, companies, summary: {
    shared_technologies: shared,
    unique_technologies: Object.fromEntries(okc.map((c) => [c.domain, c.tech.filter((t) => !shared.includes(t))])),
    social_channel_counts: Object.fromEntries(okc.map((c) => [c.domain, c.social_channels.length])),
    has_free_tier: Object.fromEntries(okc.map((c) => [c.domain, !!c.pricing?.signals?.free_tier])),
  }, fetched_at: new Date().toISOString() };
}
