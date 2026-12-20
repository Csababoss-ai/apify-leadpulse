# LeadPulse — Company Enrichment, Tech Stack & Public Contacts (Apify Actor)

Enrich company domains from their **live public websites** — no API keys, no mock data.

## Modes
- **enrich** — company name, tagline, description, social profiles (X, LinkedIn, GitHub, YouTube, Instagram), public emails, key pages (pricing, careers, about, contact, blog, docs), favicon/OG image, tech-stack summary
- **tech-stack** — 50+ technologies from HTTP headers + HTML signatures (Cloudflare, Vercel, Netlify, AWS, Fastly, Next.js, Nuxt, React, Astro, Svelte, Webflow, Shopify, WordPress, Framer, Ghost, GA4, Plausible, PostHog, Segment, HubSpot, Intercom, Crisp, Stripe, Paddle, Lemon Squeezy…)
- **contacts** — public emails, mailto links, socials and contact pages (homepage + /contact + /about, max 3 pages)
- **pricing-summary** — pricing page, price points, plan tiers, free tier / trial / enterprise / per-seat / billing signals
- **batch-enrich** — up to 5 domains concurrently per batch

## Input
```json
{ "mode": "enrich", "domains": ["linear.app", "stripe.com"] }
```
An empty input `{}` runs a demo enrichment of linear.app.

## Also available as an API
LeadPulse API (x402 pay-per-call USDC on Base): https://leadpulse-x402-api.vercel.app — OpenAPI: https://leadpulse-x402-api.vercel.app/openapi.json

Built by Rolenod · https://rolenod.com · arnolddd@mail.grokbot.com
