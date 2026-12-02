import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const MANIFEST_DIR = path.resolve('src/content/artworks');

const TARGET_PRODUCTS = [
  { name: 'Large Archival 24x36"', ratio: '2:3', minW: 7200, minH: 10800, lab: 'Prodigi' },
  { name: 'Medium Archival 16x24"', ratio: '2:3', minW: 4800, minH: 7200, lab: 'Prodigi' },
  { name: 'Desk Mat 36x16"', ratio: '16:7', minW: 10800, minH: 4800, lab: 'Printify' },
  { name: 'Square Coaster / Acrylic', ratio: '1:1', minW: 3000, minH: 3000, lab: 'Prodigi' },
  { name: 'Mug Wrap 15oz', ratio: '2.4:1', minW: 2580, minH: 1110, lab: 'Printify' },
];

export function auditPrintResolutions(manifestDir = MANIFEST_DIR): { files: number; belowFloor: number } {
  if (!fs.existsSync(manifestDir)) {
    throw new Error(`Artwork manifest directory is missing: ${manifestDir}`);
  }
  const files = fs
    .readdirSync(manifestDir)
    .filter((file) => file.endsWith('.json'))
    .sort((a, b) => a.localeCompare(b));
  console.log(`Auditing ${files.length} active catalog items against ${300} DPI POD lab specs...\n`);

  let belowFloor = 0;
  for (const file of files) {
    const filePath = path.join(manifestDir, file);
    let data: { title?: string; master_file?: string; capture?: { native_dimensions?: { width?: number; height?: number } } };
    try {
      const raw = fs.readFileSync(filePath, 'utf8').replace(/^\uFEFF/, '');
      const parsed = JSON.parse(raw);
      if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
        throw new Error('manifest must be a JSON object');
      }
      data = parsed;
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error);
      throw new Error(`Malformed artwork JSON ${filePath}: ${message}`);
    }

    const nativeW = data.capture?.native_dimensions?.width || 0;
    const nativeH = data.capture?.native_dimensions?.height || 0;
    const title = data.title || file;
    if (nativeW <= 0 || nativeH <= 0) {
      console.log(`[MISSING DIMENSIONS] ${title} (${file}) has no positive native pixel size.`);
      belowFloor++;
      continue;
    }

    const maxDim = Math.max(nativeW, nativeH);
    const masterFile = data.master_file || '';
    const deficitProducts: string[] = [];
    for (const prod of TARGET_PRODUCTS) {
      const requiredMax = Math.max(prod.minW, prod.minH);
      if (maxDim < requiredMax) {
        const factor = (requiredMax / maxDim).toFixed(1);
        deficitProducts.push(`${prod.name} via ${prod.lab} (needs ${factor}x)`);
      }
    }

    const isEnhanced = /-(enhanced|upscaled)\.[^.]+$/i.test(masterFile);
    const tag = isEnhanced ? ' [ENHANCED MASTER ACTIVE]' : '';
    if (deficitProducts.length > 0) {
      console.log(`[UPSCALE REQUIRED] ${title}${tag} (${nativeW}x${nativeH} px)`);
      deficitProducts.forEach((item) => console.log(`   - ${item}`));
      belowFloor++;
    } else {
      console.log(`[NATIVE READY] ${title}${tag} (${nativeW}x${nativeH} px) -> Clears the audited vendor specs.`);
    }
  }

  console.log(`\nAudit complete: ${belowFloor} of ${files.length} works are below at least one audited print floor.`);
  return { files: files.length, belowFloor };
}

const isCliEntrypoint =
  process.argv[1] != null && path.resolve(process.argv[1]) === path.resolve(fileURLToPath(import.meta.url));

if (isCliEntrypoint) {
  try {
    auditPrintResolutions();
  } catch (error) {
    console.error(error instanceof Error ? error.message : error);
    process.exitCode = 1;
  }
}
