import fs from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';
import { fileURLToPath } from 'node:url';
import sharp from 'sharp';
import { isSeeWhatSticksPodPath } from '../src/lib/catalog-integrity';
import { writeFileIfChanged } from './atomic-write';
import { canonicalAspectRatio, isPlaceholderCaptureValue, readMasterCapture } from './capture-metadata';
import { writeCompiledArtworks } from './compile-artworks-json';
import { writeUpscaleQueue } from './export-upscale-queue';
import { fittingRagTiers, repairArtworkManifests, resolveCaptureDate } from './repair-artwork-manifests';

const WATERMARK_DIR = path.resolve('assets/watermarks');

function computeSha256(filePath: string): string {
  const buffer = fs.readFileSync(filePath);
  return crypto.createHash('sha256').update(buffer).digest('hex');
}

export async function getBalancedWatermark(targetWidth: number, watermarkDir = WATERMARK_DIR): Promise<Buffer | null> {
  let wmFile = 'alanwoodyard-watermark-sm.png';
  if (targetWidth >= 2000) wmFile = 'alanwoodyard-watermark-lg.png';
  else if (targetWidth >= 1200) wmFile = 'alanwoodyard-watermark-md.png';

  const wmPath = path.join(watermarkDir, wmFile);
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

function titleFromSlug(slug: string): string {
  return slug
    .split(/[-_]+/)
    .filter(Boolean)
    .map((part) => part.charAt(0).toUpperCase() + part.slice(1))
    .join(' ');
}

function nonEmptyFile(filePath: string): boolean {
  return fs.existsSync(filePath) && fs.statSync(filePath).size > 0;
}

function removeXmpSidecars(sourceDir: string): string[] {
  const removed: string[] = [];
  for (const entry of fs.readdirSync(sourceDir, { withFileTypes: true })) {
    if (!entry.isFile() || path.extname(entry.name).toLowerCase() !== '.xmp') continue;
    fs.unlinkSync(path.join(sourceDir, entry.name));
    removed.push(entry.name);
  }
  removed.sort((a, b) => a.localeCompare(b));
  if (removed.length > 0) {
    console.log(`Removed ${removed.length} XMP sidecar(s) from assets/source-masters/.`);
  }
  return removed;
}

export async function ingestMasters(root = process.cwd()): Promise<{ slugs: string[]; rendered: string[] }> {
  const sourceDir = path.join(root, 'assets', 'source-masters');
  const manifestDir = path.join(root, 'src', 'content', 'artworks');
  const displayDir = path.join(root, 'public', 'images', 'artworks');
  const cleanDir = path.join(displayDir, 'clean');
  if (!fs.existsSync(sourceDir)) throw new Error(`Source master directory is missing: ${sourceDir}`);
  fs.mkdirSync(manifestDir, { recursive: true });
  fs.mkdirSync(displayDir, { recursive: true });
  fs.mkdirSync(cleanDir, { recursive: true });

  removeXmpSidecars(sourceDir);

  const masterMap = new Map<string, string>();
  for (const file of fs.readdirSync(sourceDir)) {
    if (path.extname(file).toLowerCase() === '.xmp') continue;
    if (!/\.(jpe?g|tiff?|dng)$/i.test(file)) continue;
    const filePath = path.join(sourceDir, file);
    const relative = path.relative(root, filePath).replace(/\\/g, '/');
    if (isSeeWhatSticksPodPath(relative)) {
      throw new Error(`Refusing to ingest a See What Sticks POD master into the photography catalog: ${relative}`);
    }
    const slug = getCanonicalSlug(file);
    const isEnhanced = /-(enhanced|upscaled)\.[^.]+$/i.test(file);
    if (!masterMap.has(slug) || isEnhanced) masterMap.set(slug, file);
  }

  const rendered: string[] = [];
  const entries = [...masterMap.entries()].sort((a, b) => a[0].localeCompare(b[0]));
  console.log(`Ingesting ${entries.length} photography master(s)...\n`);

  for (const [slug, file] of entries) {
    const filePath = path.join(sourceDir, file);
    const manifestPath = path.join(manifestDir, `${slug}.json`);
    const displayOutPath = path.join(displayDir, `${slug}.webp`);
    const cleanOutPath = path.join(cleanDir, `${slug}.webp`);
    const facts = await readMasterCapture(filePath);
    const hash = computeSha256(filePath);
    const masterRel = path.relative(root, filePath).replace(/\\/g, '/');
    const ratio = canonicalAspectRatio(facts.width, facts.height);

    let manifestData: Record<string, any> = {};
    let isNew = false;
    if (fs.existsSync(manifestPath)) {
      try {
        const parsed = JSON.parse(fs.readFileSync(manifestPath, 'utf8').replace(/^\uFEFF/, ''));
        if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
          throw new Error('manifest must be a JSON object');
        }
        manifestData = parsed;
      } catch (error) {
        const message = error instanceof Error ? error.message : String(error);
        throw new Error(`Malformed artwork JSON ${manifestPath}: ${message}`);
      }
    } else {
      isNew = true;
      const title = titleFromSlug(slug);
      manifestData = {
        id: slug,
        title,
        caption: '',
        description: `${title}. Photograph by Alan Woodyard.`,
        collections: [],
        tags: [],
        print_variants: fittingRagTiers(facts.width, facts.height),
      };
    }

    if (isSeeWhatSticksPodPath(String(manifestData.master_file || ''))) {
      throw new Error(`Refusing to update ${slug} because its manifest points at a See What Sticks POD asset`);
    }

    const previousHash = typeof manifestData.sha256 === 'string' ? manifestData.sha256 : '';
    manifestData.id = typeof manifestData.id === 'string' && manifestData.id.trim() ? manifestData.id : slug;
    manifestData.sha256 = hash;
    manifestData.master_file = masterRel;
    if (!manifestData.display || typeof manifestData.display !== 'object' || Array.isArray(manifestData.display)) {
      manifestData.display = {};
    }
    if (typeof manifestData.display.watermark !== 'string' || !manifestData.display.watermark.trim()) {
      manifestData.display.watermark = 'default';
    }
    if (!manifestData.capture || typeof manifestData.capture !== 'object' || Array.isArray(manifestData.capture)) {
      manifestData.capture = {};
    }
    const capture = manifestData.capture;
    capture.native_dimensions = { width: facts.width, height: facts.height };
    if (ratio) capture.aspect_ratio = ratio;
    capture.date = resolveCaptureDate(capture.date, facts.date, false);
    if (isPlaceholderCaptureValue(capture.location) && facts.location) capture.location = facts.location;
    if (isPlaceholderCaptureValue(capture.camera) && facts.camera) capture.camera = facts.camera;
    if (isPlaceholderCaptureValue(capture.lens) && facts.lens) capture.lens = facts.lens;
    if (!capture.settings || typeof capture.settings !== 'object' || Array.isArray(capture.settings)) {
      capture.settings = {};
    }
    if (isNew && !Array.isArray(manifestData.print_variants)) {
      manifestData.print_variants = fittingRagTiers(facts.width, facts.height);
    }

    writeFileIfChanged(manifestPath, JSON.stringify(manifestData, null, 2));

    const displayReady = nonEmptyFile(displayOutPath);
    const cleanReady = nonEmptyFile(cleanOutPath);
    if (displayReady && cleanReady && previousHash === hash) {
      console.log(`[UNCHANGED] ${slug}`);
      continue;
    }

    const targetWidth = Math.min(2400, facts.width || 1);
    const wmBuffer = await getBalancedWatermark(targetWidth, path.join(root, 'assets', 'watermarks'));
    let display = sharp(filePath, { limitInputPixels: false }).rotate().resize({
      width: targetWidth,
      withoutEnlargement: true,
    });
    if (wmBuffer) display = display.composite([{ input: wmBuffer, gravity: 'southeast' }]);
    await display.webp({ quality: 85 }).toFile(displayOutPath);
    await sharp(filePath, { limitInputPixels: false })
      .rotate()
      .resize({ width: Math.min(2000, facts.width || 1), withoutEnlargement: true })
      .webp({ quality: 88 })
      .toFile(cleanOutPath);
    rendered.push(slug);
    console.log(`[OK] ${slug} display ${targetWidth}px + clean preview`);
  }

  const repaired = await repairArtworkManifests(root);
  if (repaired.length > 0) console.log(`Updated ${repaired.length} manifest(s) from capture metadata.`);
  const compiled = writeCompiledArtworks(root);
  const queue = await writeUpscaleQueue(root);
  console.log(
    `${compiled ? 'Recompiled' : 'Catalog already matched'} public/data/artworks.json; upscale queue ${queue.changed ? 'refreshed' : 'unchanged'}.`
  );
  return { slugs: entries.map(([slug]) => slug), rendered };
}

async function run() {
  await ingestMasters(process.cwd());
}

const isCliEntrypoint =
  process.argv[1] != null && path.resolve(process.argv[1]) === path.resolve(fileURLToPath(import.meta.url));

if (isCliEntrypoint) {
  run().catch((err) => {
    console.error(err instanceof Error ? err.message : err);
    process.exit(1);
  });
}