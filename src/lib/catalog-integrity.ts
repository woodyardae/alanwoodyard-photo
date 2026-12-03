/**
 * Pure catalog guardrails shared by verification, compilation, and checkout.
 * Photography records stay on Prodigi and Printify. Gooten is never a route.
 */

export const PRINT_DPI = 300;
export const PRODIGI_RAG_12X18_SKU = 'prodigi:rag-12x18';
export const PRODIGI_RAG_12X18_PRODUCT_ID = 'prodigi-rag-12x18';
export const PRODIGI_RAG_12X18_CENTS = 12500;
export const PRODIGI_RAG_12X18_DOLLARS = 125;
/** Printify US peak surcharge, Oct 15 2026 through Jan 17 2027. */
export const PRINTIFY_US_PEAK_SURCHARGE_CENTS = 40;
export const PRINTIFY_US_PEAK_START = '2026-10-15';
export const PRINTIFY_US_PEAK_END = '2027-01-17';
/** Catalog rows must stay at or above this margin after the peak surcharge. */
export const Q4_MARGIN_FLOOR_PCT = 45;

const SWS_POD_MARKERS = ['seewhatsticks-pod-masters', 'seewhatsticks-pod-crops'] as const;
const ACTIVE_VARIANT_LABS = new Set(['prodigi', 'printify']);

export interface PrintInches {
  widthInches: number;
  heightInches: number;
}

export interface CatalogVariant {
  sku?: string;
  substrate?: string;
  size?: string;
  price_cents?: number;
  lab?: string;
}

export function isSeeWhatSticksPodPath(value: string): boolean {
  const normalized = value.replace(/\\/g, '/').toLowerCase();
  return SWS_POD_MARKERS.some((marker) => normalized.includes(marker));
}

export function altTextForArtwork(record: {
  title?: unknown;
  caption?: unknown;
  description?: unknown;
}): string {
  const caption = typeof record.caption === 'string' ? record.caption.trim() : '';
  if (caption) return caption;
  const description = typeof record.description === 'string' ? record.description.trim() : '';
  if (description) return description;
  const title = typeof record.title === 'string' ? record.title.trim() : '';
  return title ? `${title}. Photograph by Alan Woodyard.` : '';
}

export function parsePrintInches(size: string | undefined): PrintInches | null {
  if (!size) return null;
  const match = /(\d+(?:\.\d+)?)\s*x\s*(\d+(?:\.\d+)?)/i.exec(size);
  if (!match) return null;
  const widthInches = Number(match[1]);
  const heightInches = Number(match[2]);
  if (!(widthInches > 0) || !(heightInches > 0)) return null;
  return { widthInches, heightInches };
}

export function fitsPrintDpi(
  widthPx: number,
  heightPx: number,
  size: PrintInches,
  dpi = PRINT_DPI
): boolean {
  if (!(widthPx > 0) || !(heightPx > 0)) return false;
  const needW = size.widthInches * dpi;
  const needH = size.heightInches * dpi;
  return (widthPx >= needW && heightPx >= needH) || (widthPx >= needH && heightPx >= needW);
}

export function variantLab(variant: CatalogVariant): string | null {
  const explicit = (variant.lab || '').trim().toLowerCase();
  if (explicit) return explicit;
  const sku = (variant.sku || '').trim().toLowerCase();
  const prefix = sku.split(':')[0];
  if (prefix === 'prodigi' || prefix === 'printify' || prefix === 'printful' || prefix === 'gelato' || prefix === 'gooten') {
    return prefix;
  }
  return null;
}

export function isGootenRoute(value: string | undefined | null): boolean {
  return typeof value === 'string' && /gooten/i.test(value);
}

export function utcDayStamp(now: Date = new Date()): string {
  if (Number.isNaN(now.getTime())) return '';
  const month = String(now.getUTCMonth() + 1).padStart(2, '0');
  const day = String(now.getUTCDate()).padStart(2, '0');
  return `${now.getUTCFullYear()}-${month}-${day}`;
}

/** $0.40 while the Printify US peak window is open, otherwise zero. */
export function printifyUsPeakSurchargeCents(now: Date = new Date()): number {
  const stamp = utcDayStamp(now);
  if (!stamp || stamp < PRINTIFY_US_PEAK_START || stamp > PRINTIFY_US_PEAK_END) return 0;
  return PRINTIFY_US_PEAK_SURCHARGE_CENTS;
}

export function q4MarginPct(input: {
  retail: number;
  wholesale: number;
  shippingEst: number;
  vendor?: string;
  now?: Date;
}): number | null {
  if (!(input.retail > 0) || !Number.isFinite(input.wholesale) || !Number.isFinite(input.shippingEst)) {
    return null;
  }
  const peak = /printify/i.test(input.vendor || '')
    ? printifyUsPeakSurchargeCents(input.now) / 100
    : 0;
  const cost = input.wholesale + input.shippingEst + peak;
  return ((input.retail - cost) / input.retail) * 100;
}

export function isActivePrintLab(lab: string | null): boolean {
  return lab != null && ACTIVE_VARIANT_LABS.has(lab);
}

export function isProdigiRag12x18(variant: CatalogVariant): boolean {
  const sku = (variant.sku || '').trim().toLowerCase();
  return (
    sku === PRODIGI_RAG_12X18_SKU ||
    sku === PRODIGI_RAG_12X18_PRODUCT_ID ||
    sku.endsWith(':rag-12x18') ||
    sku.endsWith('/rag-12x18')
  );
}

/**
 * Returns an error message when a print variant violates pricing, lab, or DPI rules.
 * Inch-less sizes (mugs, packs) skip the DPI threshold.
 */
export function variantGuardrailError(
  variant: CatalogVariant,
  nativeWidth: number,
  nativeHeight: number
): string | null {
  const sku = (variant.sku || '').trim();
  if (!sku) return 'print variant is missing sku';
  if (isGootenRoute(sku) || isGootenRoute(variant.lab) || isGootenRoute(variant.substrate)) {
    return `${sku} routes to Gooten`;
  }
  const lab = variantLab(variant);
  if (!isActivePrintLab(lab)) {
    return `${sku} must use Prodigi or Printify`;
  }
  if (typeof variant.price_cents !== 'number' || !Number.isInteger(variant.price_cents) || variant.price_cents <= 0) {
    return `${sku} needs a positive integer price_cents`;
  }
  if (isProdigiRag12x18(variant) && variant.price_cents !== PRODIGI_RAG_12X18_CENTS) {
    return `${sku} must be ${PRODIGI_RAG_12X18_CENTS} cents ($125.00)`;
  }
  const inches = parsePrintInches(variant.size);
  if (inches && !fitsPrintDpi(nativeWidth, nativeHeight, inches)) {
    return `${sku} ${variant.size} is below ${PRINT_DPI} DPI for ${nativeWidth}x${nativeHeight}px`;
  }
  return null;
}
