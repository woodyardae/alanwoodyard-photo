/**
 * Deterministic upscale queue for masters and approved crops under the
 * 300 DPI print floor. See What Sticks POD paths and Gooten products are omitted.
 */
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import sharp from 'sharp';
import { PRINT_DPI, fitsPrintDpi, isGootenRoute, isSeeWhatSticksPodPath } from '../src/lib/catalog-integrity';
import { cropFileToken } from '../src/lib/checkout-catalog';
import { PHOTO_RATIO_PRODUCTS, isRejectedCropValue, type ProductRubricItem } from '../src/lib/merch-studio-shared';
import { writeFileIfChanged } from './atomic-write';
import { planCropExtract } from './render-print-crops';

export const EIGHT_BY_TEN_FLOOR = {
  size: '8x10',
  dpi: PRINT_DPI,
  min_width: 2400,
  min_height: 3000,
} as const;

const CROP_EXTENSIONS = ['.tif', '.tiff', '.jpg', '.jpeg', '.png'];

export interface UpscaleMaster {
  slug: string;
  master_file: string;
  width: number;
  height: number;
  required_width: number;
  required_height: number;
}

export interface UpscaleCrop {
  slug: string;
  crop: string;
  master_file: string;
  file: string;
  width: number;
  height: number;
  required_width: number;
  required_height: number;
  product_id: string;
}

export interface UpscaleQueue {
  dpi: number;
  master_floor: { size: '8x10'; dpi: number; min_width: number; min_height: number };
  masters: UpscaleMaster[];
  crops: UpscaleCrop[];
}

function readManifest(filePath: string): Record<string, unknown> {
  const parsed = JSON.parse(fs.readFileSync(filePath, 'utf8').replace(/^\uFEFF/, ''));
  if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
    throw new Error(`Malformed artwork JSON ${filePath}`);
  }
  return parsed as Record<string, unknown>;
}

function photoProducts(): ProductRubricItem[] {
  const items: ProductRubricItem[] = [];
  for (const group of Object.values(PHOTO_RATIO_PRODUCTS)) items.push(...group);
  return items.filter((item) => !isGootenRoute(item.id) && !isGootenRoute(item.vendor));
}

function nameKey(value: string): string {
  return value.split('(')[0].trim().toLowerCase();
}

function approvedProductIds(config: unknown): string[] {
  if (!config || typeof config !== 'object' || Array.isArray(config)) return [];
  const list = (config as { approved_products?: unknown }).approved_products;
  if (!Array.isArray(list)) return [];
  return list.filter((item): item is string => typeof item === 'string' && item.trim().length > 0);
}

function productsForCrop(cropKey: string, config: unknown, merchApproved: string[]): ProductRubricItem[] {
  const products = photoProducts();
  const byId = new Map(products.map((item) => [item.id, item]));
  const approved = approvedProductIds(config).filter((id) => !isGootenRoute(id));
  if (approved.length > 0) {
    const selected: ProductRubricItem[] = [];
    for (const id of approved) {
      const item = byId.get(id);
      if (item) selected.push(item);
    }
    return selected;
  }
  const keys = new Set([cropKey, ...merchApproved].map(nameKey).filter((key) => key.length >= 8));
  return products.filter((item) => keys.has(nameKey(item.name)) || keys.has(item.id.toLowerCase()));
}

function requiredPixels(minPx: string): { width: number; height: number } | null {
  const match = /^(\d+)\s*x\s*(\d+)$/i.exec(minPx.trim());
  if (!match) return null;
  const width = Number(match[1]);
  const height = Number(match[2]);
  if (!(width > 0) || !(height > 0)) return null;
  return { width, height };
}

function covers(width: number, height: number, required: { width: number; height: number }): boolean {
  return (
    (width >= required.width && height >= required.height) ||
    (width >= required.height && height >= required.width)
  );
}

function findCropFile(root: string, slug: string, token: string): string | null {
  const dir = path.join(root, 'assets', 'print-ready', slug);
  for (const extension of CROP_EXTENSIONS) {
    const candidate = path.join(dir, `${token}${extension}`);
    if (fs.existsSync(candidate) && fs.statSync(candidate).size > 0) return candidate;
  }
  return null;
}

async function imageSize(filePath: string): Promise<{ width: number; height: number } | null> {
  try {
    const meta = await sharp(filePath, { limitInputPixels: false }).metadata();
    const width = meta.width || 0;
    const height = meta.height || 0;
    if (!(width > 0) || !(height > 0)) return null;
    return { width, height };
  } catch {
    return null;
  }
}

export async function buildUpscaleQueue(root = process.cwd()): Promise<UpscaleQueue> {
  const dir = path.join(root, 'src', 'content', 'artworks');
  if (!fs.existsSync(dir)) throw new Error(`Artwork manifest directory is missing: ${dir}`);
  const files = fs
    .readdirSync(dir)
    .filter((file) => file.endsWith('.json'))
    .sort((a, b) => a.localeCompare(b));

  const masters: UpscaleMaster[] = [];
  const crops: UpscaleCrop[] = [];

  for (const file of files) {
    const manifest = readManifest(path.join(dir, file));
    const slug = typeof manifest.id === 'string' && manifest.id.trim() ? manifest.id.trim() : file.slice(0, -'.json'.length);
    const masterFile = typeof manifest.master_file === 'string' ? manifest.master_file.replace(/\\/g, '/') : '';
    if (isSeeWhatSticksPodPath(masterFile) || isSeeWhatSticksPodPath(slug)) continue;

    const capture =
      manifest.capture && typeof manifest.capture === 'object' && !Array.isArray(manifest.capture)
        ? (manifest.capture as { native_dimensions?: { width?: unknown; height?: unknown } })
        : {};
    const width = capture.native_dimensions?.width;
    const height = capture.native_dimensions?.height;
    const nativeW = typeof width === 'number' ? width : 0;
    const nativeH = typeof height === 'number' ? height : 0;
    if (
      nativeW > 0 &&
      nativeH > 0 &&
      !fitsPrintDpi(nativeW, nativeH, { widthInches: 8, heightInches: 10 }, EIGHT_BY_TEN_FLOOR.dpi)
    ) {
      masters.push({
        slug,
        master_file: masterFile,
        width: nativeW,
        height: nativeH,
        required_width: EIGHT_BY_TEN_FLOOR.min_width,
        required_height: EIGHT_BY_TEN_FLOOR.min_height,
      });
    }

    const merchCrops =
      manifest.merch_crops && typeof manifest.merch_crops === 'object' && !Array.isArray(manifest.merch_crops)
        ? (manifest.merch_crops as Record<string, unknown>)
        : {};
    const merchApproved = Array.isArray(manifest.merch_approved)
      ? manifest.merch_approved.filter((item): item is string => typeof item === 'string')
      : [];
    const cropKeys = Object.keys(merchCrops).sort((a, b) => a.localeCompare(b));
    for (const cropKey of cropKeys) {
      const config = merchCrops[cropKey];
      if (isRejectedCropValue(config)) continue;
      const token = cropFileToken(cropKey);
      if (!token) continue;
      const products = productsForCrop(cropKey, config, merchApproved);
      if (products.length === 0) continue;

      const cropFile = findCropFile(root, slug, token);
      let current = cropFile ? await imageSize(cropFile) : null;
      let relativeFile = '';
      if (current && cropFile) {
        relativeFile = path.relative(root, cropFile).replace(/\\/g, '/');
        if (isSeeWhatSticksPodPath(relativeFile)) continue;
      } else if (nativeW > 0 && nativeH > 0) {
        const planned = planCropExtract(cropKey, config, nativeW, nativeH);
        if (!planned) continue;
        current = { width: planned.width, height: planned.height };
      }
      if (!current) continue;

      for (const product of products) {
        const required = requiredPixels(product.minPx);
        if (!required || covers(current.width, current.height, required)) continue;
        crops.push({
          slug,
          crop: token,
          master_file: masterFile,
          file: relativeFile,
          width: current.width,
          height: current.height,
          required_width: required.width,
          required_height: required.height,
          product_id: product.id,
        });
      }
    }
  }

  masters.sort((a, b) => a.slug.localeCompare(b.slug) || a.master_file.localeCompare(b.master_file));
  crops.sort(
    (a, b) =>
      a.slug.localeCompare(b.slug) ||
      a.crop.localeCompare(b.crop) ||
      a.product_id.localeCompare(b.product_id) ||
      a.required_width - b.required_width ||
      a.required_height - b.required_height
  );

  return {
    dpi: EIGHT_BY_TEN_FLOOR.dpi,
    master_floor: {
      size: '8x10',
      dpi: EIGHT_BY_TEN_FLOOR.dpi,
      min_width: EIGHT_BY_TEN_FLOOR.min_width,
      min_height: EIGHT_BY_TEN_FLOOR.min_height,
    },
    masters,
    crops,
  };
}

export function serializeUpscaleQueue(queue: UpscaleQueue): string {
  return `${JSON.stringify(queue, null, 2)}\n`;
}

export async function writeUpscaleQueue(root = process.cwd()): Promise<{ changed: boolean; queue: UpscaleQueue }> {
  const queue = await buildUpscaleQueue(root);
  const changed = writeFileIfChanged(path.join(root, 'data', 'upscale-queue.json'), serializeUpscaleQueue(queue));
  return { changed, queue };
}

const isCliEntrypoint =
  process.argv[1] != null && path.resolve(process.argv[1]) === path.resolve(fileURLToPath(import.meta.url));

if (isCliEntrypoint) {
  writeUpscaleQueue()
    .then(({ changed, queue }) => {
      console.log(
        `${changed ? 'Wrote' : 'Unchanged'} data/upscale-queue.json: ${queue.masters.length} masters below ${queue.master_floor.min_width}x${queue.master_floor.min_height}, ${queue.crops.length} approved crop floors.`
      );
      for (const master of queue.masters) {
        console.log(`  master ${master.slug} ${master.width}x${master.height} ${master.master_file}`);
      }
      for (const crop of queue.crops) {
        console.log(
          `  crop ${crop.slug}/${crop.crop} ${crop.width}x${crop.height} needs ${crop.required_width}x${crop.required_height} (${crop.product_id})`
        );
      }
    })
    .catch((error) => {
      console.error(error instanceof Error ? error.message : error);
      process.exitCode = 1;
    });
}
