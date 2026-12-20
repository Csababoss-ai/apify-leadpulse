// LeadPulse Apify Actor: B2B company, tech-stack, public contact & pricing enrichment from live public websites.
// Pay-Per-Event charging via Actor.charge(). No API keys required.
import { Actor, log } from "apify";
import { companyEnrich, companyTechStack, companyContacts, companyPricingSummary, companyBatchEnrich } from "./lib/handlers.js";

const MODES = {
  "enrich": companyEnrich,
  "tech-stack": companyTechStack,
  "contacts": companyContacts,
  "pricing-summary": companyPricingSummary,
};
const ALL_MODES = [...Object.keys(MODES), "batch-enrich"];
const DEFAULT_TARGETS = { "enrich": ["linear.app"], "tech-stack": ["vercel.com"], "contacts": ["stripe.com"], "pricing-summary": ["linear.app"], "batch-enrich": ["stripe.com", "linear.app", "vercel.com"] };

await Actor.init();
try {
  const input = (await Actor.getInput()) || {};
  const mode = ALL_MODES.includes(input.mode) ? input.mode : "enrich";
  const maxItems = Math.min(100, Math.max(1, Number(input.maxItems) || 25));
  const raw = Array.isArray(input.domains) && input.domains.length ? input.domains : (Array.isArray(input.targets) && input.targets.length ? input.targets : DEFAULT_TARGETS[mode]);
  const domains = raw.map((d) => (typeof d === "string" ? d : d?.domain || d?.url || "")).map((d) => String(d).trim()).filter(Boolean).slice(0, maxItems);

  await Actor.charge({ eventName: "apify-actor-start" }).catch(() => {});
  let ok = 0, failed = 0, limitHit = false;

  if (mode === "batch-enrich") {
    for (let i = 0; i < domains.length && !limitHit; i += 5) {
      const chunk = domains.slice(i, i + 5);
      try {
        const result = await companyBatchEnrich({ domains: chunk });
        for (const r of result.results) {
          await Actor.pushData({ mode, target: r.domain, ok: r.ok, ...(r.ok ? { result: r.data } : { error: r.error }) });
          r.ok ? ok++ : failed++;
        }
        const c = await Actor.charge({ eventName: "batch-enrich" }).catch(() => null);
        if (c && c.eventChargeLimitReached) limitHit = true;
      } catch (err) {
        failed++;
        await Actor.pushData({ mode, target: chunk.join(","), ok: false, error: err?.message || String(err) });
      }
    }
  } else {
    for (const domain of domains) {
      if (limitHit) break;
      const row = { mode, target: domain, ok: false };
      try {
        row.result = await MODES[mode]({ domain });
        row.ok = true;
        const c = await Actor.charge({ eventName: mode }).catch((e) => { log.warning("charge failed: " + e?.message); return null; });
        if (c && c.eventChargeLimitReached) limitHit = true;
      } catch (err) { row.error = err?.message || String(err); }
      row.ok ? ok++ : failed++;
      await Actor.pushData(row);
    }
  }
  await Actor.setStatusMessage("Done: " + ok + " ok, " + failed + " failed" + (limitHit ? " (stopped: spending limit reached)" : "") + ".", { isTerminal: true });
} finally {
  await Actor.exit();
}
