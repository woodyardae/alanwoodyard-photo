/**
 * Fail-fast catalog, asset, and print-readiness check.
 *
 * Every src/content/artworks entry must resolve to a real preview file under
 * public/images/artworks (and its clean derivative). See What Sticks POD
 * directories are rejected if a photography manifest points at them.
 */

import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import sharp from 'sharp';
import pricingMatrix from '../src/content/pricing-matrix.json';
import {
  PRINT_DPI,
  PRODIGI_RAG_12X18_CENTS,
  PRODIGI_RAG_12X18_DOLLARS,
  PRODIGI_RAG_12X18_PRODUCT_ID,
  altTextForArtwork,
  isGootenRoute,
  isSeeWhatSticksPodPath,
  variantGuardrailError,
  type CatalogVariant,
} from '../src/lib/catalog-integrity';
import { PHOTO_RATIO_PRODUCTS, SWS_RATIO_PRODUCTS, parseRetailDollars } from '../src/lib/merch-studio-shared';
import { resolveMatrixSku, type PricingMatrixEntry } from '../src/lib/checkout-catalog';
import { compileArtworksJson } from './compile-artworks-json';
import { buildUpscaleQueue, serializeUpscaleQueue } from './export-upscale-queue';
import { warnOrphanXmpSidecars } from './orphan-xmp';

const matrix = pricingMatrix as Record<string, PricingMatrixEntry>;
const IMAGE_EXT = new Set(['.webp', '.jpg', '.jpeg', '.png', '.tif', '.tiff']);

function pushAssetErrors(root: string, publicPath: string, errors: string[], label: string): void {
  const relative = publicPath.replace(/^\//, '');
  const filePath = path.join(root, 'public', relative);
  if (!fs.existsSync(filePath)) {
    errors.push(`${label} is missing: public/${relative}`);
    return;
  }
  const size = fs.statSync(filePath).size;
  if (size <= 0) {
    errors.push(`${label} is empty: public/${relative}`);
  }
}

async function readImageSize(filePath: string): Promise<{ width: number; height: number; density: number | null }> {
  const meta = await sharp(filePath, { limitInputPixels: false }).metadata();
  return {
    width: meta.width || 0,
    height: meta.height || 0,
    density: typeof meta.density === 'number' ? meta.density : null,
  };
}

export async function verifyCatalogAssets(root = process.cwd()): Promise<string[]> {
  const errors: string[] = [];
  const contentDir = path.join(root, 'src', 'content', 'artworks');
  if (!fs.existsSync(contentDir)) {
    return [`Artwork manifest directory is missing: ${contentDir}`];
  }

  const files = fs
    .readdirSync(contentDir)
    .filter((file) => file.endsWith('.json'))
    .sort((a, b) => a.localeCompare(b));

  if (files.length === 0) errors.push(`No artwork manifests found in ${contentDir}`);

  for (const file of files) {
    const filePath = path.join(contentDir, file);
    const slug = file.slice(0, -'.json'.length);
    let manifest: Record<string, unknown>;
    try {
      const parsed = JSON.parse(fs.readFileSync(filePath, 'utf8').replace(/^\uFEFF/, ''));
      if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
        errors.push(`${file}: manifest must be a JSON object`);
        continue;
      }
      manifest = parsed as Record<string, unknown>;
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error);
      errors.push(`${file}: malformed JSON (${message})`);
      continue;
    }

    const id = typeof manifest.id === 'string' ? manifest.id.trim() : '';
    if (!id) errors.push(`${file}: id is required`);
    else if (id !== slug) errors.push(`${file}: id "${id}" must match the filename`);

    const title = typeof manifest.title === 'string' ? manifest.title.trim() : '';
    if (!title) errors.push(`${slug || file}: title is required`);
    if (!altTextForArtwork(manifest)) errors.push(`${slug || file}: alt text or caption is required`);

    const master = typeof manifest.master_file === 'string' ? manifest.master_file : '';
    if (isSeeWhatSticksPodPath(master)) {
      errors.push(`${slug}: photography catalog cannot reference See What Sticks POD assets (${master})`);
    }
    if (master) {
      const masterPath = path.resolve(root, master);
      if (!fs.existsSync(masterPath)) errors.push(`${slug}: master file is missing (${master})`);
      else if (fs.statSync(masterPath).size <= 0) errors.push(`${slug}: master file is empty (${master})`);
    }

    const display = manifest.display;
    const watermark =
      display && typeof display === 'object' && !Array.isArray(display)
        ? (display as { watermark?: unknown }).watermark
        : undefined;
    if (typeof watermark !== 'string' || !watermark.trim()) {
      errors.push(`${slug}: display.watermark policy is required`);
    }

    const capture = manifest.capture;
    if (!capture || typeof capture !== 'object' || Array.isArray(capture)) {
      errors.push(`${slug}: capture metadata is required`);
    } else {
      const shot = capture as Record<string, unknown>;
      for (const key of ['date', 'location', 'camera'] as const) {
        if (!Object.prototype.hasOwnProperty.call(shot, key)) {
          errors.push(`${slug}: capture.${key} is required`);
        }
      }
      const ratio = shot.aspect_ratio;
      if (typeof ratio !== 'string' || !ratio.trim()) errors.push(`${slug}: capture.aspect_ratio is required`);
      const dims = shot.native_dimensions;
      const width =
        dims && typeof dims === 'object' && !Array.isArray(dims) ? (dims as { width?: unknown }).width : undefined;
      const height =
        dims && typeof dims === 'object' && !Array.isArray(dims) ? (dims as { height?: unknown }).height : undefined;
      if (typeof width !== 'number' || !Number.isInteger(width) || width <= 0) {
        errors.push(`${slug}: capture.native_dimensions.width must be a positive integer`);
      }
      if (typeof height !== 'number' || !Number.isInteger(height) || height <= 0) {
        errors.push(`${slug}: capture.native_dimensions.height must be a positive integer`);
      }
      const variants = manifest.print_variants;
      if (!Array.isArray(variants)) {
        errors.push(`${slug}: print_variants must be an array`);
      } else if (typeof width === 'number' && typeof height === 'number') {
        variants.forEach((variant, index) => {
          if (!variant || typeof variant !== 'object') {
            errors.push(`${slug}: print_variants[${index}] is malformed`);
            return;
          }
          const row = variant as CatalogVariant;
          const problem = variantGuardrailError(row, width, height);
          if (problem) errors.push(`${slug}: ${problem}`);
          else if (row.sku && !resolveMatrixSku(row.sku, matrix)) {
            errors.push(`${slug}: ${row.sku} is not in the pricing matrix`);
          }
        });
      }
    }

    if (id) {
      pushAssetErrors(root, `/images/artworks/${id}.webp`, errors, `${slug} preview`);
      pushAssetErrors(root, `/images/artworks/clean/${id}.webp`, errors, `${slug} clean preview`);
    }
  }

  const publicCatalog = path.join(root, 'public', 'data', 'artworks.json');
  if (!fs.existsSync(publicCatalog)) {
    errors.push('public/data/artworks.json is missing. Run npm run compile:artworks');
  } else {
    try {
      const expected = compileArtworksJson(root);
      const actual = fs.readFileSync(publicCatalog, 'utf8').replace(/^\uFEFF/, '');
      if (actual !== expected) {
        errors.push('public/data/artworks.json does not match src/content/artworks. Run npm run compile:artworks');
      }
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error);
      errors.push(`Unable to compile public catalog: ${message}`);
    }
  }

  const rag = matrix['GLOBAL-FAP-12x18'];
  if (!rag) errors.push('pricing matrix is missing GLOBAL-FAP-12x18');
  else if (rag.retail !== PRODIGI_RAG_12X18_DOLLARS) {
    errors.push(`GLOBAL-FAP-12x18 must retail at $${PRODIGI_RAG_12X18_DOLLARS.toFixed(2)}`);
  }
  for (const [sku, entry] of Object.entries(matrix)) {
    if (isGootenRoute(entry.vendor) || isGootenRoute(sku)) {
      errors.push(`${sku} routes to Gooten`);
    }
    if (!(entry.retail > 0)) errors.push(`${sku} retail must be positive`);
  }

  for (const [label, products] of [
    ['photo', PHOTO_RATIO_PRODUCTS],
    ['seewhatsticks', SWS_RATIO_PRODUCTS],
  ] as const) {
    for (const items of Object.values(products)) {
      for (const item of items) {
        if (isGootenRoute(item.id) || isGootenRoute(item.vendor)) {
          errors.push(`${label} rubric ${item.id} routes to Gooten`);
        }
        if (item.id === PRODIGI_RAG_12X18_PRODUCT_ID) {
          const dollars = parseRetailDollars(item.retail);
          if (dollars !== PRODIGI_RAG_12X18_DOLLARS) {
            errors.push(`${label} ${item.id} must be $125.00 / ${PRODIGI_RAG_12X18_CENTS} cents`);
          }
        }
      }
    }
  }

  const cropDir = path.join(root, 'assets', 'print-ready');
  if (fs.existsSync(cropDir)) {
    const cropFiles: string[] = [];
    const walk = (dir: string) => {
      for (const entry of fs.readdirSync(dir, { withFileTypes: true }).sort((a, b) => a.name.localeCompare(b.name))) {
        const full = path.join(dir, entry.name);
        if (entry.isDirectory()) walk(full);
        else if (IMAGE_EXT.has(path.extname(entry.name).toLowerCase())) cropFiles.push(full);
      }
    };
    walk(cropDir);
    for (const crop of cropFiles) {
      const relative = path.relative(root, crop).replace(/\\/g, '/');
      if (isSeeWhatSticksPodPath(relative)) {
        errors.push(`${relative} is a See What Sticks POD crop and cannot live in the photography print-ready tree`);
        continue;
      }
      const size = fs.statSync(crop).size;
      if (size <= 0) {
        errors.push(`${relative} is an empty print crop`);
        continue;
      }
      try {
        const image = await readImageSize(crop);
        if (!(image.width > 0) || !(image.height > 0)) {
          errors.push(`${relative} has invalid image dimensions`);
        } else if (image.density != null && image.density < PRINT_DPI) {
          errors.push(`${relative} is tagged ${image.density} DPI, below the ${PRINT_DPI} DPI print floor`);
        }
      } catch (error) {
        const message = error instanceof Error ? error.message : String(error);
        errors.push(`${relative} is not a readable image (${message})`);
      }
    }
  }

  const pendingAssets: Array<{ filePath: string; label: string }> = [];
  for (const file of files) {
    let id = file.slice(0, -'.json'.length);
    try {
      const parsed = JSON.parse(fs.readFileSync(path.join(contentDir, file), 'utf8')) as { id?: string };
      if (parsed.id) id = parsed.id;
    } catch {
      continue;
    }
    pendingAssets.push(
      { filePath: path.join(root, 'public', 'images', 'artworks', `${id}.webp`), label: `${id} preview` },
      { filePath: path.join(root, 'public', 'images', 'artworks', 'clean', `${id}.webp`), label: `${id} clean preview` }
    );
  }

  await Promise.all(
    pendingAssets.map(async (asset) => {
      if (!fs.existsSync(asset.filePath) || fs.statSync(asset.filePath).size <= 0) return;
      try {
        const image = await readImageSize(asset.filePath);
        if (!(image.width > 0) || !(image.height > 0)) {
          errors.push(`${asset.label} has invalid image dimensions`);
        }
      } catch (error) {
        const message = error instanceof Error ? error.message : String(error);
        errors.push(`${asset.label} is not a readable image (${message})`);
      }
    })
  );

  warnOrphanXmpSidecars(root);

  const queuePath = path.join(root, 'data', 'upscale-queue.json');
  try {
    const expectedQueue = serializeUpscaleQueue(await buildUpscaleQueue(root));
    if (!fs.existsSync(queuePath)) {
      errors.push('data/upscale-queue.json is missing. Run npm run export:upscale');
    } else if (fs.readFileSync(queuePath, 'utf8').replace(/^\uFEFF/, '') !== expectedQueue) {
      errors.push('data/upscale-queue.json is stale. Run npm run export:upscale');
    }
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    errors.push(`Unable to build the upscale queue: ${message}`);
  }

  return errors;
}

const isCliEntrypoint =
  process.argv[1] != null && path.resolve(process.argv[1]) === path.resolve(fileURLToPath(import.meta.url));

if (isCliEntrypoint) {
  verifyCatalogAssets()
    .then((errors) => {
      if (errors.length === 0) {
        console.log('Catalog assets, metadata, pricing, and print readiness verified.');
        return;
      }
      console.error(`Catalog verification failed with ${errors.length} error(s):`);
      for (const error of errors) console.error(`- ${error}`);
      process.exitCode = 1;
    })
    .catch((error) => {
      console.error(error instanceof Error ? error.message : error);
      process.exitCode = 1;
    });
}
