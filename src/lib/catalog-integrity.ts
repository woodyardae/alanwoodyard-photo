/**
 * Pure catalog guardrails shared by verification, compilation, and checkout.
 * Photography records stay on Prodigi and Printify. Gooten is never a route.
 */

export const PRINT_DPI = 300;
export const PRODIGI_RAG_12X18_SKU = 'prodigi:rag-12x18';
export const PRODIGI_RAG_12X18_PRODUCT_ID = 'prodigi-rag-12x18';
export const PRODIGI_RAG_12X18_CENTS = 12500;
export const PRODIGI_RAG_12X18_DOLLARS = 125;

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
  return title ? `${title} — photograph by Alan Woodyard` : '';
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
