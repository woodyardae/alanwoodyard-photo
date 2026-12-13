/**
 * Shared embedded Checkout session creator.
 * Charges catalog retail in USD only.
 * Returns clientSecret + publishableKey, or a local simulated payload when
 * ALLOW_SIMULATED_CHECKOUT is explicitly enabled. Production must not set that flag.
 */

import Stripe from 'stripe';
import type { OrderItem } from './fulfillment';
import { getPublishedArtworkSlugs } from './artwork-catalog';
import { checkoutArtworkState, type SessionKv } from './artwork-overlay';
import {
  artworkCropsForSlug,
  catalogUnitAmountCents,
  checkoutRequiresShipping,
  describeUnresolvedSku,
  enabledStorefrontLabs,
  isArtworkSlug,
  labFromVendor,
  lookupDigitalSku,
  mapCategoryToSubstrate,
  normalizeSize,
  readCropAdjustments,
  resolveCropSelection,
  resolveMatrixSku,
  resolvePrintAssetUrl,
  validateStripeDigitalPrice,
  type DigitalPriceBindings,
  type PricingMatrixEntry,
  type PrintAssetConfig,
} from './checkout-catalog';

export type { PricingMatrixEntry };

export interface CheckoutCartItem {
  id: string;
  sku: string;
  artworkId: string;
  artworkTitle: string;
  variantTitle: string;
  price: number;
  quantity: number;
  provider: string;
  packagingType: string;
  imageSrc?: string;
}

export interface CreateCheckoutSessionInput {
  items: CheckoutCartItem[];
  customerEmail?: string;
  origin: string;
  stripeSecretKey?: string;
  stripePublishableKey?: string;
  pricingMatrix: Record<string, PricingMatrixEntry>;
  /** Local sandbox only. Production callers must leave this unset. */
  allowSimulatedCheckout?: boolean;
  printMastersBaseUrl?: string;
  printMastersExtension?: string;
  /** Explicit opt-in. Leave unset so labs never receive the clean webp preview. */
  allowCleanPreviewAssets?: boolean;
  publishedSlugs?: ReadonlySet<string>;
  /** Extra labs from CHECKOUT_ENABLED_VENDORS. Printful and Gelato stay off until named. */
  enabledVendors?: readonly string[] | null;
  /** Buyer shipping countries. Defaults to US-only; overridable via CHECKOUT_ALLOWED_COUNTRIES. */
  allowedCountries?: readonly string[] | null;
  /**
   * Per-cart attempt nonce from the client. Combined with the cart contents into a
   * deterministic Stripe idempotency key so page reloads or double-submits within
   * the same cart reuse the same Checkout Session instead of creating duplicates.
   */
  attemptNonce?: string;
  /** Test seam. Production callers leave this unset and use the Stripe SDK. */
  stripeClient?: CheckoutStripeClient;
  /**
   * Stripe Price ids for preset SKUs.
   * When a binding is set, Checkout uses that Price and rejects it unless
   * Stripe's unit_amount matches the server cent table.
   */
  digitalPriceIds?: DigitalPriceBindings;
  /**
   * Merch Studio KV. When set, crop and approval overlays replace the bundled
   * JSON for this request. id stays the print-master key.
   */
  session?: SessionKv | null;
  /** Fixture root for tests. Production leaves this unset and uses the bundled catalog. */
  catalogRoot?: string;
}

/** Minimal Checkout client so tests can observe idempotency keys without a network call. */
export interface CheckoutStripeClient {
  checkout: {
    sessions: {
      create(
        params: Stripe.Checkout.SessionCreateParams,
        options?: { idempotencyKey?: string }
      ): Promise<{ client_secret: string | null }>;
    };
  };
  prices?: {
    retrieve(id: string): Promise<{ id?: string; unit_amount: number | null; currency: string | null }>;
  };
}

export interface DigitalCheckoutLine {
  id: string;
  sku: string;
  title: string;
  archiveName: string;
  quantity: number;
  unitAmountCents: number;
  priceId?: string;
  requiresShipping: false;
  productMetadata: Record<string, string>;
}

export interface CheckoutIdempotencyContext {
  customerEmail?: string;
  /** Resolved crop per cart line id. Crop changes must not reuse a previous Stripe key. */
  crops?: readonly { id: string; crop?: string; ratio?: string; panX?: number; panY?: number; zoom?: number }[];
  /** Session expires_at actually sent to Stripe, so the key tracks those params. */
  expiresAt?: number;
  /** Bound Stripe Price ids. Present only when a preset line uses a catalog Price. */
  digitalPriceIds?: readonly string[];
}

export interface CreateCheckoutSessionResult {
  status: number;
  body: Record<string, unknown>;
}

export interface PreparedCheckoutLine {
  orderItem: OrderItem;
  matrixSku: string;
  category: string;
  variantTitle: string;
  packagingType: string;
  productMetadata: Record<string, string>;
}

export type CheckoutSkuFailureCode = 'unresolved_sku' | 'unapproved_sku';

export type PrepareCheckoutResult =
  | {
      ok: true;
      orderItems: OrderItem[];
      lines: PreparedCheckoutLine[];
      digitalLines: DigitalCheckoutLine[];
      requiresShipping: boolean;
    }
  | {
      ok: false;
      status: number;
      error: string;
      code?: CheckoutSkuFailureCode;
      sku?: string;
      itemId?: string;
    };

function isPlaceholderSecret(key: string | undefined): boolean {
  return !key || key.includes('placeholder') || key === 'sk_test_placeholder';
}

function clientPriceCents(price: number): number | null {
  if (typeof price !== 'number' || !Number.isFinite(price)) return null;
  const cents = Math.round(price * 100);
  if (!Number.isSafeInteger(cents)) return null;
  return cents;
}

export type CheckoutAssetConfig = PrintAssetConfig & {
  publishedSlugs?: ReadonlySet<string>;
  artworkCrops?: Record<string, Record<string, unknown>>;
  /** Public slug or bundled id -> immutable artwork id used for masters and crops. */
  canonicalArtworkIds?: ReadonlyMap<string, string>;
  enabledVendors?: readonly string[] | null;
  digitalPriceIds?: DigitalPriceBindings;
};

function skuFailure(
  code: CheckoutSkuFailureCode,
  error: string,
  item: CheckoutCartItem,
  sku?: string
): PrepareCheckoutResult {
  return {
    ok: false,
    status: 400,
    error,
    code,
    sku: (sku || item.sku || '').trim(),
    itemId: (item.id || '').trim(),
  };
}

/** Resolve cart rows to catalog-priced fulfillment items. Rejects unknown SKUs and price mismatches. */
export function prepareCheckoutCart(
  items: CheckoutCartItem[],
  matrix: Record<string, PricingMatrixEntry>,
  origin: string,
  config: CheckoutAssetConfig = {}
): PrepareCheckoutResult {
  if (!Array.isArray(items) || items.length === 0) {
    return { ok: false, status: 400, error: 'Cart is empty' };
  }
  if (items.length > 20) {
    return { ok: false, status: 400, error: 'Cart exceeds the 20 item limit' };
  }

  let parsedOrigin: URL;
  try {
    parsedOrigin = new URL(origin);
  } catch {
    return { ok: false, status: 400, error: 'Checkout origin is invalid' };
  }
  if (parsedOrigin.protocol !== 'https:' && parsedOrigin.protocol !== 'http:') {
    return { ok: false, status: 400, error: 'Checkout origin is invalid' };
  }

  const lines: PreparedCheckoutLine[] = [];
  const digitalLines: DigitalCheckoutLine[] = [];
  const enabledLabs = enabledStorefrontLabs(config.enabledVendors);

  for (let index = 0; index < items.length; index++) {
    const item = items[index];
    if (!item || typeof item !== 'object') {
      return { ok: false, status: 400, error: 'Malformed cart item' };
    }

    const quantity = Number(item.quantity);
    if (!Number.isInteger(quantity) || quantity < 1 || quantity > 10) {
      return { ok: false, status: 400, error: 'Item quantity must be an integer from 1 to 10' };
    }

    const digitalSku = (item.sku || '').trim();
    const digital = lookupDigitalSku(digitalSku);
    if (digital.ok || digital.reason === 'drift') {
      if (!digital.ok) {
        return { ok: false, status: 503, error: digital.error };
      }
      const submitted = clientPriceCents(item.price);
      if (submitted == null || submitted !== digital.product.unitAmountCents) {
        return {
          ok: false,
          status: 400,
          error: `Price for ${digital.product.sku} does not match the catalog (${(digital.product.unitAmountCents / 100).toFixed(2)} USD)`,
        };
      }
      const priceId = (config.digitalPriceIds?.[digital.product.sku] || '').trim();
      const productMetadata: Record<string, string> = {
        sku: digital.product.sku,
        fulfillment: 'digital',
        archiveName: digital.product.archiveName,
        unitAmountCents: String(digital.product.unitAmountCents),
        requires_shipping: 'false',
        attribution: digital.product.attribution,
        offer: digital.product.offer,
        priceBinding: priceId ? 'catalog' : 'inline',
      };
      digitalLines.push({
        id: item.id || `${digital.product.sku}-${index}`,
        sku: digital.product.sku,
        title: digital.product.title,
        archiveName: digital.product.archiveName,
        quantity,
        unitAmountCents: digital.product.unitAmountCents,
        ...(priceId ? { priceId } : {}),
        requiresShipping: false,
        productMetadata,
      });
      continue;
    }

    const requestedSlug = (item.artworkId || '').trim().toLowerCase();
    if (!isArtworkSlug(requestedSlug)) {
      return { ok: false, status: 400, error: 'Artwork slug is not a published print id' };
    }
    const artworkSlug = config.canonicalArtworkIds?.get(requestedSlug) ?? requestedSlug;
    const published = config.publishedSlugs ?? getPublishedArtworkSlugs();
    if (!isArtworkSlug(artworkSlug) || !published.has(artworkSlug)) {
      return { ok: false, status: 400, error: 'Artwork slug is not in the print catalog' };
    }

    const matrixSku = resolveMatrixSku(item.sku || '', matrix);
    if (!matrixSku) {
      return skuFailure('unresolved_sku', describeUnresolvedSku(item.sku || '', matrix), item);
    }

    const canonical = matrix[matrixSku];
    const unitPriceCents = catalogUnitAmountCents(canonical);
    const lab = labFromVendor(canonical.vendor);
    const size = normalizeSize(canonical.size || '');
    if (unitPriceCents == null || !lab || !size) {
      return skuFailure(
        'unresolved_sku',
        `Pricing matrix entry is incomplete: ${matrixSku}`,
        item,
        matrixSku
      );
    }

    if (!enabledLabs.has(lab)) {
      const vendorName = (canonical.vendor || '').trim();
      const reason = vendorName
        ? `${vendorName} fulfillment is not enabled for this store.`
        : 'Fulfillment for this lab is not enabled for this store.';
      return skuFailure(
        'unapproved_sku',
        `Cart SKU ${item.sku || matrixSku} is not available. ${reason}`,
        item,
        item.sku || matrixSku
      );
    }

    const submitted = clientPriceCents(item.price);
    if (submitted == null || submitted !== unitPriceCents) {
      return {
        ok: false,
        status: 400,
        error: `Price for ${item.sku} does not match the catalog (${(unitPriceCents / 100).toFixed(2)} USD)`,
      };
    }

    const supplierSku = `${lab}:${matrixSku}`;
    // Crop path when size, ratio, or artwork mapping names a variant. Uncropped master is
    // allowed only when merch_crops.__uncropped.approved_products explicitly approves this SKU.
    const crops = artworkCropsForSlug(artworkSlug, config.artworkCrops);
    const selection = resolveCropSelection({
      size,
      sku: `${supplierSku} ${matrixSku}`,
      crops,
    });
    if (!selection.ok) {
      return skuFailure('unapproved_sku', selection.error, item);
    }
    const adjustments = readCropAdjustments(crops, selection.ratio, selection.crop);
    const printAsset = resolvePrintAssetUrl(parsedOrigin.origin, artworkSlug, config, selection.crop, lab);
    if (!printAsset.ok) {
      return { ok: false, status: 400, error: printAsset.error };
    }
    const printAssetUrl = printAsset.url;
    // Client item.provider is ignored. The pricing matrix vendor is the only lab.
    const productMetadata: Record<string, string> = {
      sku: item.sku,
      matrixSku,
      supplierSku,
      artworkSlug,
      artworkId: artworkSlug,
      provider: lab,
      packagingType: item.packagingType || '',
      size,
      category: canonical.category || '',
      unitAmountCents: String(unitPriceCents),
    };
    if (selection.crop) productMetadata.crop = selection.crop;
    if (selection.ratio) productMetadata.cropRatio = selection.ratio;
    if (adjustments.panX !== undefined) productMetadata.cropPanX = String(adjustments.panX);
    if (adjustments.panY !== undefined) productMetadata.cropPanY = String(adjustments.panY);
    if (adjustments.zoom !== undefined) productMetadata.cropZoom = String(adjustments.zoom);

    const orderItem: OrderItem = {
      id: item.id || `${artworkSlug}-${matrixSku}-${index}`,
      sku: item.sku,
      artworkId: artworkSlug,
      artworkTitle: item.artworkTitle || artworkSlug,
      substrate: mapCategoryToSubstrate(canonical.category || ''),
      size,
      quantity,
      unitPriceCents,
      lab,
      supplierSku,
      printAssetUrl,
    };

    lines.push({
      orderItem,
      matrixSku,
      category: canonical.category || '',
      variantTitle: item.variantTitle || size,
      packagingType: item.packagingType || '',
      productMetadata,
    });
  }

  return {
    ok: true,
    orderItems: lines.map((line) => line.orderItem),
    lines,
    digitalLines,
    requiresShipping: checkoutRequiresShipping(lines.length, digitalLines.length),
  };
}

/** Compact fulfillment payload for session.metadata.items (Stripe 500-char value limit). */
export function buildFulfillmentMetadataItems(
  items: CheckoutCartItem[],
  matrix: Record<string, PricingMatrixEntry>,
  origin: string,
  config: CheckoutAssetConfig = {}
): OrderItem[] {
  const prepared = prepareCheckoutCart(items, matrix, origin, config);
  if (!prepared.ok) {
    throw new Error(prepared.error);
  }
  return prepared.orderItems;
}

/** Session metadata. The compact items payload is omitted once it passes Stripe's 500 character cap. */
export function buildCheckoutSessionMetadata(
  orderItems: OrderItem[],
  digitalLines: DigitalCheckoutLine[] = []
): Record<string, string> {
  const itemsJson = JSON.stringify(orderItems);
  const metadata: Record<string, string> = {
    item_count: String(orderItems.length + digitalLines.length),
    source: 'alanwoodyard.photo',
    currency: 'usd',
    ...(itemsJson.length <= 500 ? { items: itemsJson } : {}),
  };
  if (digitalLines.length > 0) {
    metadata.digital_skus = digitalLines.map((line) => line.sku).join(',');
    metadata.fulfillment = orderItems.length === 0 ? 'digital' : 'mixed';
    metadata.requires_shipping = orderItems.length === 0 ? 'false' : 'true';
    const bound = digitalLines.filter((line) => line.priceId);
    if (bound.length > 0) {
      metadata.digital_price_ids = bound.map((line) => `${line.sku}=${line.priceId}`).join(',');
    }
  }
  return metadata;
}

const DEFAULT_ALLOWED_COUNTRIES: readonly string[] = ['US'];
const CHECKOUT_SESSION_EXPIRY_SECONDS = 4 * 60 * 60; // 4 hours, within Stripe's 30min-24h window.
const CHECKOUT_EXPIRY_BUCKET_SECONDS = 10 * 60;

/**
 * Stripe rejects a reused idempotency key when any param differs, including expires_at.
 * Bucket the timestamp so a reload inside the window sends the same expiry.
 */
export function checkoutExpiresAt(nowMs: number): number {
  const nowSeconds = Math.floor(nowMs / 1000);
  const bucketStart = nowSeconds - (nowSeconds % CHECKOUT_EXPIRY_BUCKET_SECONDS);
  return bucketStart + CHECKOUT_SESSION_EXPIRY_SECONDS;
}

/**
 * Deterministic idempotency key from the canonical cart payload plus a per-cart
 * attempt nonce. Quantity, crop, email, or expiry changes mint a new key so Stripe
 * never sees an old `awp_checkout_…` key reused with different Checkout params.
 * A page reload or double-submit with the same payload reuses the same session.
 */
export async function computeCheckoutIdempotencyKey(
  items: readonly CheckoutCartItem[],
  attemptNonce: string,
  context: CheckoutIdempotencyContext = {}
): Promise<string> {
  const cropById = new Map((context.crops ?? []).map((entry) => [entry.id, entry]));
  const normalized = items
    .map((item) => {
      const crop = cropById.get(item.id);
      const parts = [
        item.id,
        item.sku,
        item.quantity,
        item.price,
        crop?.crop || '',
        crop?.ratio || '',
      ];
      if (
        crop &&
        (typeof crop.panX === 'number' || typeof crop.panY === 'number' || typeof crop.zoom === 'number')
      ) {
        parts.push(crop.panX ?? '', crop.panY ?? '', crop.zoom ?? '');
      }
      return parts.join(':');
    })
    .sort()
    .join('|');
  const email = (context.customerEmail || '').trim();
  const expiresAt = context.expiresAt ?? '';
  const binding = (context.digitalPriceIds || []).filter(Boolean).sort().join(',');
  const encoder = new TextEncoder();
  const payload = binding
    ? `${normalized}#${email}#${expiresAt}#${attemptNonce || ''}#${binding}`
    : `${normalized}#${email}#${expiresAt}#${attemptNonce || ''}`;
  const data = encoder.encode(payload);
  const digest = await crypto.subtle.digest('SHA-256', data);
  const hash = Array.from(new Uint8Array(digest))
    .map((byte) => byte.toString(16).padStart(2, '0'))
    .join('');
  return `awp_checkout_${hash.slice(0, 32)}`;
}

const IDEMPOTENCY_MISMATCH =
  /same parameters they were first used with|idempotency parameter mismatch/i;

/** True only for Stripe's 400 "key reused with different parameters" error. */
export function isIdempotencyParameterMismatch(error: unknown): boolean {
  if (!error || typeof error !== 'object') return false;
  const err = error as {
    type?: string;
    rawType?: string;
    statusCode?: number;
    message?: string;
    raw?: { type?: string; message?: string; statusCode?: number };
  };
  const status = err.statusCode ?? err.raw?.statusCode;
  if (status != null && status !== 400) return false;
  const type = err.type || err.rawType || err.raw?.type || '';
  const message = err.message || err.raw?.message || '';
  const idempotencyType = type === 'StripeIdempotencyError' || type === 'idempotency_error';
  return idempotencyType && IDEMPOTENCY_MISMATCH.test(message);
}

function rotateAttemptNonce(nonce: string): string {
  const seed =
    typeof crypto !== 'undefined' && typeof crypto.randomUUID === 'function'
      ? crypto.randomUUID()
      : `${Date.now().toString(36)}-${Math.random().toString(36).slice(2)}`;
  return `${nonce || 'attempt'}:retry:${seed}`;
}

async function createStripeSessionIdempotently(
  stripe: CheckoutStripeClient,
  params: Stripe.Checkout.SessionCreateParams,
  keyForNonce: (nonce: string) => Promise<string>,
  attemptNonce: string
): Promise<{ clientSecret: string | null; attemptNonce: string }> {
  const firstNonce = attemptNonce || '';
  const firstKey = await keyForNonce(firstNonce);
  try {
    const session = await stripe.checkout.sessions.create(params, { idempotencyKey: firstKey });
    return { clientSecret: session.client_secret, attemptNonce: firstNonce };
  } catch (error) {
    if (!isIdempotencyParameterMismatch(error)) throw error;
    const rotated = rotateAttemptNonce(firstNonce);
    const retryKey = await keyForNonce(rotated);
    if (retryKey === firstKey) throw error;
    const session = await stripe.checkout.sessions.create(params, { idempotencyKey: retryKey });
    return { clientSecret: session.client_secret, attemptNonce: rotated };
  }
}

/**
 * Pure Stripe session param builder, kept separate from the network call so the
 * phone/expiry/shipping-country defaults are unit-testable without hitting Stripe.
 */
export function buildStripeSessionParams(
  prepared: { lines: PreparedCheckoutLine[]; orderItems: OrderItem[]; digitalLines?: DigitalCheckoutLine[] },
  input: { origin: string; customerEmail?: string; allowedCountries?: readonly string[] | null },
  nowMs = Date.now()
): Stripe.Checkout.SessionCreateParams {
  const digitalLines = prepared.digitalLines || [];
  const allowedCountries =
    input.allowedCountries && input.allowedCountries.length > 0
      ? [...input.allowedCountries]
      : [...DEFAULT_ALLOWED_COUNTRIES];

  const line_items: Stripe.Checkout.SessionCreateParams.LineItem[] = [
    ...prepared.lines.map((line) => ({
      price_data: {
        currency: 'usd',
        unit_amount: line.orderItem.unitPriceCents,
        product_data: {
          name: `${line.orderItem.artworkTitle} - ${line.variantTitle}`,
          metadata: line.productMetadata,
        },
      },
      quantity: line.orderItem.quantity,
    })),
    ...digitalLines.map((line) =>
      line.priceId
        ? { price: line.priceId, quantity: line.quantity }
        : {
            price_data: {
              currency: 'usd',
              unit_amount: line.unitAmountCents,
              product_data: {
                name: line.title,
                metadata: line.productMetadata,
              },
            },
            quantity: line.quantity,
          }
    ),
  ];

  const requiresShipping = checkoutRequiresShipping(prepared.lines.length, digitalLines.length);
  const params: Stripe.Checkout.SessionCreateParams = {
    ui_mode: 'embedded',
    mode: 'payment',
    line_items,
    customer_email: input.customerEmail || undefined,
    phone_number_collection: { enabled: requiresShipping },
    allow_promotion_codes: true,
    expires_at: checkoutExpiresAt(nowMs),
    metadata: buildCheckoutSessionMetadata(prepared.orderItems, digitalLines),
    return_url: `${input.origin}/order-confirmation?session_id={CHECKOUT_SESSION_ID}`,
  };
  if (requiresShipping) {
    params.shipping_address_collection = {
      allowed_countries: allowedCountries as Stripe.Checkout.SessionCreateParams.ShippingAddressCollection.AllowedCountry[],
    };
  }
  return params;
}

export async function createEmbeddedCheckoutSession(
  input: CreateCheckoutSessionInput
): Promise<CreateCheckoutSessionResult> {
  const { items, origin, stripeSecretKey, stripePublishableKey, pricingMatrix } = input;
  const customerEmail = (input.customerEmail || '').trim();
  const assetConfig: CheckoutAssetConfig = {
    printMastersBaseUrl: input.printMastersBaseUrl,
    printMastersExtension: input.printMastersExtension,
    allowCleanPreviewAssets: input.allowCleanPreviewAssets,
    publishedSlugs: input.publishedSlugs,
    enabledVendors: input.enabledVendors,
    digitalPriceIds: input.digitalPriceIds,
  };

  if (input.session) {
    const state = await checkoutArtworkState(
      { SESSION: input.session },
      { root: input.catalogRoot, publishedSlugs: input.publishedSlugs }
    );
    assetConfig.artworkCrops = state.artworkCrops;
    assetConfig.canonicalArtworkIds = state.canonicalArtworkIds;
    assetConfig.publishedSlugs = state.publishedSlugs;
  }

  const prepared = prepareCheckoutCart(items, pricingMatrix, origin, assetConfig);
  if (!prepared.ok) {
    return {
      status: prepared.status,
      body: {
        error: prepared.error,
        ...(prepared.code
          ? {
              code: prepared.code,
              sku: prepared.sku || '',
              itemId: prepared.itemId || '',
            }
          : {}),
      },
    };
  }

  if (isPlaceholderSecret(stripeSecretKey)) {
    if (input.allowSimulatedCheckout === true) {
      return {
        status: 200,
        body: {
          returnUrl: `/order-confirmation?session_id=cs_test_simulated_${Date.now()}`,
          simulated: true,
        },
      };
    }
    return {
      status: 503,
      body: { error: 'STRIPE_SECRET_KEY is not configured' },
    };
  }

  if (!stripePublishableKey || stripePublishableKey.includes('placeholder')) {
    return {
      status: 503,
      body: { error: 'STRIPE_PUBLIC_KEY is not configured' },
    };
  }

  const stripe: CheckoutStripeClient =
    input.stripeClient ??
    new Stripe(stripeSecretKey as string, {
      // Pin to the account's Checkout API revision used elsewhere in this repo.
      apiVersion: '2024-12-18.acacia' as any,
    });

  const priced = prepared.digitalLines.filter((line) => line.priceId);
  if (priced.length > 0) {
    if (!stripe.prices) {
      return { status: 503, body: { error: 'Stripe Price lookup is not configured' } };
    }
    for (const line of priced) {
      const priceId = line.priceId as string;
      let price: { id?: string; unit_amount: number | null; currency: string | null };
      try {
        price = await stripe.prices.retrieve(priceId);
      } catch (err: unknown) {
        const message = err instanceof Error ? err.message : 'Stripe Price lookup failed';
        return { status: 503, body: { error: message } };
      }
      const checked = validateStripeDigitalPrice(line.sku, { ...price, id: price.id || priceId }, priceId);
      if (!checked.ok) return { status: 400, body: { error: checked.error } };
    }
  }

  const sessionParams = buildStripeSessionParams(prepared, {
    origin,
    customerEmail: customerEmail || undefined,
    allowedCountries: input.allowedCountries,
  });
  const idempotencyContext: CheckoutIdempotencyContext = {
    customerEmail,
    expiresAt: sessionParams.expires_at,
    ...(priced.length > 0 ? { digitalPriceIds: priced.map((line) => line.priceId as string) } : {}),
    crops: prepared.lines.map((line) => {
      const panX = line.productMetadata.cropPanX;
      const panY = line.productMetadata.cropPanY;
      const zoom = line.productMetadata.cropZoom;
      return {
        id: line.orderItem.id,
        crop: line.productMetadata.crop || '',
        ratio: line.productMetadata.cropRatio || '',
        ...(panX !== undefined || panY !== undefined || zoom !== undefined
          ? {
              panX: panX !== undefined ? Number(panX) : undefined,
              panY: panY !== undefined ? Number(panY) : undefined,
              zoom: zoom !== undefined ? Number(zoom) : undefined,
            }
          : {}),
      };
    }),
  };
  const created = await createStripeSessionIdempotently(
    stripe,
    sessionParams,
    (nonce) => computeCheckoutIdempotencyKey(items, nonce, idempotencyContext),
    input.attemptNonce || ''
  );

  return {
    status: 200,
    body: {
      clientSecret: created.clientSecret,
      publishableKey: stripePublishableKey,
      simulated: false,
      attemptNonce: created.attemptNonce,
    },
  };
}
