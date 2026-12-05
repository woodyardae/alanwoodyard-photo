/**
 * Fill missing photography metadata and drop print variants that cannot
 * be sold at 300 DPI on Prodigi or Printify. Re-runs write nothing when the
 * manifests already satisfy the catalog guardrails.
 */

import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import pricingMatrix from '../src/content/pricing-matrix.json';
import {
  fitsPrintDpi,
  isProdigiRag12x18,
  isSeeWhatSticksPodPath,
  parsePrintInches,
  variantGuardrailError,
  type CatalogVariant,
} from '../src/lib/catalog-integrity';
import { resolveMatrixSku, type PricingMatrixEntry } from '../src/lib/checkout-catalog';
import { writeFileIfChanged } from './atomic-write';
import {
  canonicalAspectRatio,
  isPlaceholderCaptureValue,
  readMasterCapture,
} from './capture-metadata';

const matrix = pricingMatrix as Record<string, PricingMatrixEntry>;

const RAG_TIERS: CatalogVariant[] = [
  { sku: 'prodigi:rag-30x40', substrate: 'Hahnemühle Photo Rag', size: '30x40', price_cents: 48000 },
  { sku: 'prodigi:rag-24x36', substrate: 'Hahnemühle Photo Rag', size: '24x36', price_cents: 34000 },
  { sku: 'prodigi:rag-20x30', substrate: 'Hahnemühle Photo Rag', size: '20x30', price_cents: 26500 },
  { sku: 'prodigi:rag-16x24', substrate: 'Hahnemühle Photo Rag', size: '16x24', price_cents: 19500 },
  { sku: 'prodigi:rag-16x20', substrate: 'Hahnemühle Photo Rag', size: '16x20', price_cents: 16500 },
  { sku: 'prodigi:rag-12x18', substrate: 'Hahnemühle Photo Rag', size: '12x18', price_cents: 12500 },
  { sku: 'prodigi:rag-11x14', substrate: 'Hahnemühle Photo Rag', size: '11x14', price_cents: 9500 },
  { sku: 'prodigi:rag-8x10', substrate: 'Hahnemühle Photo Rag', size: '8x10', price_cents: 7500 },
];

export function fittingRagTiers(width: number, height: number): CatalogVariant[] {
  const kept: CatalogVariant[] = [];
  for (const tier of RAG_TIERS) {
    const inches = parsePrintInches(tier.size);
    if (!inches || !fitsPrintDpi(width, height, inches)) continue;
    if (variantGuardrailError(tier, width, height)) continue;
    if (!tier.sku || !resolveMatrixSku(tier.sku, matrix)) continue;
    kept.push({ ...tier });
  }
  return kept;
}

function closestRatio(widthInches: number, heightInches: number): string {
  const value = Math.min(widthInches, heightInches) / Math.max(widthInches, heightInches);
  const keys: Array<[string, number]> = [
    ['1:1', 1],
    ['4:5', 0.8],
    ['3:4', 0.75],
    ['2:3', 2 / 3],
    ['16:9', 9 / 16],
  ];
  let best = keys[0][0];
  let bestDiff = Number.POSITIVE_INFINITY;
  for (const [key, ratio] of keys) {
    const diff = Math.abs(value - ratio);
    if (diff < bestDiff) {
      best = key;
      bestDiff = diff;
    }
  }
  return best;
}

function rejectedRatios(crops: unknown): Set<string> {
  const rejected = new Set<string>();
  if (!crops || typeof crops !== 'object' || Array.isArray(crops)) return rejected;
  for (const [key, value] of Object.entries(crops)) {
    if (value && typeof value === 'object' && (value as { rejected?: unknown }).rejected === true) rejected.add(key);
  }
  return rejected;
}

function parseDimensionString(value: unknown): { width: number; height: number } | null {
  if (typeof value !== 'string') return null;
  const match = /(\d+)\s*x\s*(\d+)/i.exec(value);
  if (!match) return null;
  return { width: Number(match[1]), height: Number(match[2]) };
}

function fillSetting(settings: Record<string, unknown>, key: string, value: string): void {
  if (!value) return;
  const current = settings[key];
  if (typeof current !== 'string' || !current.trim()) settings[key] = value;
}

function replaceCamera(current: unknown, next: string): boolean {
  if (!next) return false;
  if (isPlaceholderCaptureValue(current)) return true;
  return typeof current === 'string' && current.trim().toLowerCase() === 'studio';
}

function sanitizeVariants(
  variants: CatalogVariant[],
  width: number,
  height: number,
  crops: unknown
): CatalogVariant[] {
  const kept: CatalogVariant[] = [];
  for (const variant of variants) {
    const next: CatalogVariant = { ...variant };
    if (isProdigiRag12x18(next)) next.price_cents = 12500;
    if (variantGuardrailError(next, width, height)) continue;
    if (!next.sku || !resolveMatrixSku(next.sku, matrix)) continue;
    kept.push(next);
  }
  if (kept.length > 0) return kept;

  const rejected = rejectedRatios(crops);
  for (const tier of RAG_TIERS) {
    const inches = parsePrintInches(tier.size);
    if (!inches || !fitsPrintDpi(width, height, inches)) continue;
    if (rejected.has(closestRatio(inches.widthInches, inches.heightInches))) continue;
    if (variantGuardrailError(tier, width, height)) continue;
    if (!tier.sku || !resolveMatrixSku(tier.sku, matrix)) continue;
    return [{ ...tier }];
  }
  return [];
}

function sameJson(current: string, value: unknown): boolean {
  return current.replace(/^\uFEFF/, '').trim() === JSON.stringify(value, null, 2);
}

/**
 * Published calendar dates stay put unless `--use-xmp-date` is passed.
 * Placeholder values (`EXIF`, blank) still take the shutter date either way.
 */
export function resolveCaptureDate(current: unknown, shutterDate: string, useXmpDate: boolean): string {
  const published = typeof current === 'string' ? current : '';
  if (useXmpDate && shutterDate) return shutterDate;
  if (isPlaceholderCaptureValue(current) && shutterDate) return shutterDate;
  return published;
}

export async function repairArtworkManifests(
  root = process.cwd(),
  options: { useXmpDate?: boolean } = {}
): Promise<string[]> {
  const dir = path.join(root, 'src', 'content', 'artworks');
  if (!fs.existsSync(dir)) throw new Error(`Artwork manifest directory is missing: ${dir}`);
  const changed: string[] = [];
  const files = fs
    .readdirSync(dir)
    .filter((file) => file.endsWith('.json'))
    .sort((a, b) => a.localeCompare(b));

  for (const file of files) {
    const filePath = path.join(dir, file);
    const raw = fs.readFileSync(filePath, 'utf8');
    let data: Record<string, unknown>;
    try {
      const parsed = JSON.parse(raw.replace(/^\uFEFF/, ''));
      if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
        throw new Error('manifest must be a JSON object');
      }
      data = parsed as Record<string, unknown>;
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error);
      throw new Error(`Malformed artwork JSON ${filePath}: ${message}`);
    }

    const description = typeof data.description === 'string' ? data.description.trim() : '';
    const caption = typeof data.caption === 'string' ? data.caption.trim() : '';
    if (!caption && !description) {
      const title = typeof data.title === 'string' ? data.title.trim() : '';
      if (title) data.caption = `${title} — photograph by Alan Woodyard`;
    } else if (caption && caption === description) {
      data.caption = '';
    }

    const display =
      data.display && typeof data.display === 'object' && !Array.isArray(data.display)
        ? (data.display as Record<string, unknown>)
        : {};
    if (typeof display.watermark !== 'string' || !display.watermark.trim()) display.watermark = 'default';
    data.display = display;

    const capture =
      data.capture && typeof data.capture === 'object' && !Array.isArray(data.capture)
        ? (data.capture as Record<string, unknown>)
        : {};
    if (!Object.prototype.hasOwnProperty.call(capture, 'date')) capture.date = '';
    if (!Object.prototype.hasOwnProperty.call(capture, 'location')) capture.location = '';
    if (!Object.prototype.hasOwnProperty.call(capture, 'camera')) capture.camera = '';
    if (!Object.prototype.hasOwnProperty.call(capture, 'lens')) capture.lens = '';
    if (!capture.settings || typeof capture.settings !== 'object' || Array.isArray(capture.settings)) {
      capture.settings = {};
    }

    const existingDims =
      capture.native_dimensions && typeof capture.native_dimensions === 'object'
        ? (capture.native_dimensions as { width?: unknown; height?: unknown })
        : null;
    let width = typeof existingDims?.width === 'number' ? existingDims.width : 0;
    let height = typeof existingDims?.height === 'number' ? existingDims.height : 0;
    const master = typeof data.master_file === 'string' ? data.master_file : '';
    if (master && !isSeeWhatSticksPodPath(master)) {
      const masterPath = path.resolve(root, master);
      if (fs.existsSync(masterPath)) {
        const facts = await readMasterCapture(masterPath);
        if (facts.width > 0 && facts.height > 0) {
          width = facts.width;
          height = facts.height;
          capture.native_dimensions = { width, height };
          capture.aspect_ratio = canonicalAspectRatio(width, height);
        }
        const nextDate = resolveCaptureDate(capture.date, facts.date, options.useXmpDate === true);
        if (nextDate !== (typeof capture.date === 'string' ? capture.date : '')) capture.date = nextDate;
        if (isPlaceholderCaptureValue(capture.location) && facts.location) capture.location = facts.location;
        if (facts.camera && replaceCamera(capture.camera, facts.camera)) capture.camera = facts.camera;
        else if (isPlaceholderCaptureValue(capture.camera)) capture.camera = '';
        if (isPlaceholderCaptureValue(capture.lens) && facts.lens) capture.lens = facts.lens;
        const settings = capture.settings as Record<string, unknown>;
        fillSetting(settings, 'aperture', facts.aperture);
        fillSetting(settings, 'shutter_speed', facts.shutter);
        fillSetting(settings, 'iso', facts.iso);
      }
    }
    if (!(width > 0) || !(height > 0)) {
      const fromString = parseDimensionString(capture.dimensions);
      if (fromString) {
        width = fromString.width;
        height = fromString.height;
        capture.native_dimensions = { width, height };
      }
    }
    if (width > 0 && height > 0) {
      const ratio = canonicalAspectRatio(width, height);
      if (ratio) capture.aspect_ratio = ratio;
    }
    if (typeof capture.dimensions === 'string' && width > 0 && height > 0) {
      capture.dimensions = `${width} x ${height}`;
    }
    data.capture = capture;

    const currentVariants = Array.isArray(data.print_variants)
      ? (data.print_variants.filter((item) => item && typeof item === 'object') as CatalogVariant[])
      : [];
    if (width > 0 && height > 0) {
      data.print_variants = sanitizeVariants(currentVariants, width, height, data.merch_crops);
    } else if (!Array.isArray(data.print_variants)) {
      data.print_variants = [];
    }

    if (!sameJson(raw, data)) {
      writeFileIfChanged(filePath, JSON.stringify(data, null, 2));
      changed.push(file);
    }
  }

  return changed;
}

const isCliEntrypoint =
  process.argv[1] != null && path.resolve(process.argv[1]) === path.resolve(fileURLToPath(import.meta.url));

if (isCliEntrypoint) {
  const useXmpDate = process.argv.includes('--use-xmp-date');
  if (useXmpDate) {
    console.log('Applying embedded EXIF/XMP shutter dates because --use-xmp-date was set.');
  }
  repairArtworkManifests(process.cwd(), { useXmpDate })
    .then((changed) => {
      if (changed.length === 0) console.log('Artwork manifests already satisfied catalog guardrails.');
      else console.log(`Updated ${changed.length} artwork manifest(s):\n${changed.join('\n')}`);
    })
    .catch((error) => {
      console.error(error instanceof Error ? error.message : error);
      process.exitCode = 1;
    });
}
