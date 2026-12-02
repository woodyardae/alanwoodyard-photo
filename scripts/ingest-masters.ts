import fs from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';
import { fileURLToPath } from 'node:url';
import sharp from 'sharp';
import { writeFileIfChanged } from './atomic-write';

const SOURCE_DIR = path.resolve('assets/source-masters');
const WATERMARK_DIR = path.resolve('assets/watermarks');
const MANIFEST_DIR = path.resolve('src/content/artworks');
const DISPLAY_DIR = path.resolve('public/images/artworks');

function computeSha256(filePath: string): string {
  const buffer = fs.readFileSync(filePath);
  return crypto.createHash('sha256').update(buffer).digest('hex');
}

function gcd(a: number, b: number): number {
  return b === 0 ? a : gcd(b, a % b);
}

function getAspectRatio(w: number, h: number): string {
  if (!w || !h) return 'N/A';
  const divisor = gcd(w, h);
  const rw = w / divisor;
  const rh = h / divisor;
  if (rw > 50 || rh > 50) return `${(w / h).toFixed(2)}:1`;
  return `${rw}:${rh}`;
}

export async function getBalancedWatermark(targetWidth: number): Promise<Buffer | null> {
  let wmFile = 'alanwoodyard-watermark-sm.png';
  if (targetWidth >= 2000) wmFile = 'alanwoodyard-watermark-lg.png';
  else if (targetWidth >= 1200) wmFile = 'alanwoodyard-watermark-md.png';

  const wmPath = path.join(WATERMARK_DIR, wmFile);
  if (!fs.existsSync(wmPath)) return null;

  const rawBuffer = fs.readFileSync(wmPath);
  const maxWmWidth = Math.round(targetWidth * 0.18);
  const margin = Math.round(targetWidth * 0.025); // Equal 2.5% outer and bottom inset

  // 1. Trim uneven transparent borders from watermark source
  // 2. Resize to calibrated width
  // 3. Extend canvas equally on right and bottom with transparency
  return sharp(rawBuffer)
    .trim()
    .resize({ width: maxWmWidth, withoutEnlargement: true })
    .extend({
      top: 0,
      left: 0,
      right: margin,
      bottom: margin,
      background: { r: 0, g: 0, b: 0, alpha: 0 }
    })
    .toBuffer();
}

function getCanonicalSlug(filename: string): string {
  const parsed = path.parse(filename);
  return parsed.name
    .toLowerCase()
    .replace(/-(enhanced|upscaled)$/i, '')
    .replace(/[^a-z0-9_-]/g, '-');
}

async function run() {
  if (!fs.existsSync(SOURCE_DIR)) {
    throw new Error(`Source master directory is missing: ${SOURCE_DIR}`);
  }
  const allFiles = fs.readdirSync(SOURCE_DIR).filter((f) => /\.(jpe?g|tiff?|dng)$/i.test(f));
  const masterMap = new Map<string, string>();

  for (const file of allFiles) {
    const slug = getCanonicalSlug(file);
    const isEnhanced = /-(enhanced|upscaled)\.[^.]+$/i.test(file);
    if (!masterMap.has(slug) || isEnhanced) {
      masterMap.set(slug, file);
    }
  }

  console.log(`Re-rendering derivatives for ${masterMap.size} works with equalized margins...\n`);

  const entries = [...masterMap.entries()].sort((a, b) => a[0].localeCompare(b[0]));
  for (const [slug, file] of entries) {
    const filePath = path.join(SOURCE_DIR, file);
    const displayOutPath = path.join(DISPLAY_DIR, `${slug}.webp`);

    try {
      const hash = computeSha256(filePath);
      const image = sharp(filePath, { limitInputPixels: false });
      const meta = await image.metadata();
      const width = meta.width || 0;
      const height = meta.height || 0;
      const ratio = getAspectRatio(width, height);

      // Preserve existing manifest data (titles, solo_display, etc.)
      const manifestPath = path.join(MANIFEST_DIR, `${slug}.json`);
      let manifestData: Record<string, any> = {};
      if (fs.existsSync(manifestPath)) {
        try {
          const parsed = JSON.parse(fs.readFileSync(manifestPath, 'utf-8').replace(/^\uFEFF/, ''));
          if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
            throw new Error('manifest must be a JSON object');
          }
          manifestData = parsed;
        } catch (error) {
          const message = error instanceof Error ? error.message : String(error);
          throw new Error(`Malformed artwork JSON ${manifestPath}: ${message}`);
        }
      }

      const masterRel = path.relative(process.cwd(), filePath).replace(/\\/g, '/');
      const displayReady = fs.existsSync(displayOutPath) && fs.statSync(displayOutPath).size > 0;
      const recordedWidth = manifestData.capture?.native_dimensions?.width;
      const recordedHeight = manifestData.capture?.native_dimensions?.height;
      if (
        displayReady &&
        manifestData.sha256 === hash &&
        manifestData.master_file === masterRel &&
        recordedWidth === width &&
        recordedHeight === height &&
        manifestData.capture?.aspect_ratio === ratio
      ) {
        console.log(`[UNCHANGED] ${slug}.webp`);
        continue;
      }

      manifestData.sha256 = hash;
      manifestData.master_file = masterRel;
      if (!manifestData.capture || typeof manifestData.capture !== 'object' || Array.isArray(manifestData.capture)) {
        manifestData.capture = {};
      }
      manifestData.capture.native_dimensions = { width, height };
      manifestData.capture.aspect_ratio = ratio;

      writeFileIfChanged(manifestPath, JSON.stringify(manifestData, null, 2));

      const targetWidth = Math.min(2400, width);
      const wmBuffer = await getBalancedWatermark(targetWidth);

      let pipeline = sharp(filePath, { limitInputPixels: false })
        .rotate()
        .resize({ width: targetWidth, withoutEnlargement: true });

      if (wmBuffer) {
        pipeline = pipeline.composite([{ input: wmBuffer, gravity: 'southeast' }]);
      }

      await pipeline.toFormat('webp', { quality: 85 }).toFile(displayOutPath);
      console.log(`[OK] Rendered: ${slug}.webp (${targetWidth}px)`);
    } catch (err: any) {
      console.warn(`[WARN] Sharp deferred ${file}: ${err.message}. Queuing for WIC fallback.`);
    }
  }
}

const isCliEntrypoint =
  process.argv[1] != null && path.resolve(process.argv[1]) === path.resolve(fileURLToPath(import.meta.url));

if (isCliEntrypoint) {
  run().catch((err) => {
    console.error(err instanceof Error ? err.message : err);
    process.exit(1);
  });
}