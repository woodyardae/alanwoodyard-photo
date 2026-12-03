# alanwoodyard.photo

Fine-art photography storefront at [https://alanwoodyard.photo/](https://alanwoodyard.photo/).

## Architecture

- **SSG Framework:** Astro 7 + TypeScript + Tailwind CSS
- **Edge Deployment:** Cloudflare Pages (`alanwoodyard.photo` and `www.alanwoodyard.photo`)
- **Catalog System:** Astro Content Collections with a Zod schema (`src/content/config.ts`) and the compiled public catalog `public/data/artworks.json`
- **Catalog verification:** `scripts/verify-catalog-assets.ts` (`npm run verify:catalog`), from commit `170ba11`
  - Each `src/content/artworks/*.json` manifest needs an id that matches the filename, a title, alt text or a caption, a watermark policy, capture metadata, and positive integer native dimensions
  - Preview and clean WebP files must exist under `public/images/artworks`
  - `public/data/artworks.json` must match a fresh compile. Compile and pricing-matrix writes are idempotent: a second write of unchanged output is skipped
  - See What Sticks POD paths are rejected from the photography catalog
- **Print guardrails:** `src/lib/catalog-integrity.ts`
  - Sized print variants must cover the requested inches at 300 DPI in either orientation. Sizes without inch dimensions (mugs, packs) skip that DPI check
  - Print-ready crops tagged below 300 DPI fail verification
  - Active photography labs are Prodigi and Printify
  - Prodigi rag 12x18 (`prodigi:rag-12x18` / `GLOBAL-FAP-12x18`) is pinned at $125.00 (12500 cents)
- **Gooten:** Retired from the buyer catalog. Verification, pricing sync, and storefront resolution refuse Gooten SKUs and vendors, including when `CHECKOUT_ENABLED_VENDORS` names Gooten. The fulfillment router still recognizes the `gooten` lab id for an explicit dispatch, and that path is not a storefront route.
- **Pre-Flight Asset Engine:** Sharp (`scripts/preflight-prints.ts`)
  - Calculates maximum print dimensions at 300 DPI (paper/canvas) and 180 DPI (metal)
  - Produces 300 DPI TIFFs with 0.125-inch mirrored bleed margins
  - Perceptual transform to sRGB with WebP storefront mockups
- **Fulfillment router:** `src/lib/fulfillment.ts`
  - `prodigi:*` -> Prodigi API v4.0 (Hahnemühle, fine-art rag, acrylic float mounts)
  - `printify:*` -> Printify API v1 (framed posters, crossover merch)
  - `printful:*` -> Printful API v2 (wall art, canvas), opt-in
  - `gelato:*` -> Gelato API v2 (international orders), opt-in
  - Split-cart multi-package shipping calculation
- **Telemetry:** First-party Umami analytics (`chantecler-01:3008`). The storefront loads `/stats/script.js` and falls back to `https://analytics.alanwoodyard.com/script.js`.
- **Order alerts:** Optional Telegram Bot API message when `TELEGRAM_BOT_TOKEN` and `TELEGRAM_CHAT_ID` are both set. Otherwise the paid-order summary is logged.

## Subdomain and DNS

- `https://alanwoodyard.photo/` -> Cloudflare Pages (apex and www)
- `faa.alanwoodyard.photo` -> CNAME to Pixels.com (Fine Art America / Pixels white-label gallery)

See [docs/dns.md](docs/dns.md) for full records.

## Scripts

```bash
npm run dev            # Local Astro dev server
npm test               # Catalog, checkout, and storefront tests
npm run typecheck      # tsc --noEmit
npm run build          # verify:catalog, sync-pricing, then astro build
npm run verify:catalog # Artwork, pricing, 300 DPI, and Gooten guardrails
npm run preflight      # Sharp pre-flight asset engine
```
