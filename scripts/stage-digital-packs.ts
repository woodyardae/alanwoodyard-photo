/**
 * Validate Alan Woodyard preset zips and print Stripe CLI price commands.
 * This script does not call Stripe, upload objects, or deploy the site.
 * Missing .dng files are flagged while Lightroom QA is still pending.
 */

import fs from 'node:fs';
import path from 'node:path';
import { inflateRawSync } from 'node:zlib';
import { fileURLToPath } from 'node:url';
import { digitalCatalogError, listDigitalProducts, type DigitalProduct } from '../src/lib/checkout-catalog';

const ZIP_TIME = (12 << 11) | (0 << 5) | 0;
const ZIP_DATE = ((2026 - 1980) << 9) | (12 << 5) | 12;
const SLOT_README = 'README_DROP_DNG_HERE.txt';

const CRC_TABLE = (() => {
  const table = new Uint32Array(256);
  for (let n = 0; n < 256; n++) {
    let crc = n;
    for (let k = 0; k < 8; k++) crc = crc & 1 ? 0xedb88320 ^ (crc >>> 1) : crc >>> 1;
    table[n] = crc >>> 0;
  }
  return table;
})();

export function crc32(data: Uint8Array): number {
  let crc = 0xffffffff;
  for (const byte of data) crc = CRC_TABLE[(crc ^ byte) & 0xff] ^ (crc >>> 8);
  return (crc ^ 0xffffffff) >>> 0;
}

function concat(parts: Uint8Array[]): Uint8Array {
  const total = parts.reduce((sum, part) => sum + part.length, 0);
  const out = new Uint8Array(total);
  let offset = 0;
  for (const part of parts) {
    out.set(part, offset);
    offset += part.length;
  }
  return out;
}

function u16(value: number): Uint8Array {
  const bytes = new Uint8Array(2);
  new DataView(bytes.buffer).setUint16(0, value, true);
  return bytes;
}

function u32(value: number): Uint8Array {
  const bytes = new Uint8Array(4);
  new DataView(bytes.buffer).setUint32(0, value, true);
  return bytes;
}

/** Stored zip with a fixed timestamp so the same entries always produce the same bytes. */
export function writeStoredZip(entries: { name: string; data: Uint8Array }[]): Uint8Array {
  const sorted = [...entries].sort((left, right) => (left.name < right.name ? -1 : left.name > right.name ? 1 : 0));
  const locals: Uint8Array[] = [];
  const centrals: Uint8Array[] = [];
  let offset = 0;
  for (const entry of sorted) {
    const name = new TextEncoder().encode(entry.name);
    const checksum = crc32(entry.data);
    const local = concat([
      u32(0x04034b50),
      u16(20),
      u16(0),
      u16(0),
      u16(ZIP_TIME),
      u16(ZIP_DATE),
      u32(checksum),
      u32(entry.data.length),
      u32(entry.data.length),
      u16(name.length),
      u16(0),
      name,
      entry.data,
    ]);
    locals.push(local);
    centrals.push(
      concat([
        u32(0x02014b50),
        u16(20),
        u16(20),
        u16(0),
        u16(0),
        u16(ZIP_TIME),
        u16(ZIP_DATE),
        u32(checksum),
        u32(entry.data.length),
        u32(entry.data.length),
        u16(name.length),
        u16(0),
        u16(0),
        u16(0),
        u16(0),
        u32(0),
        u32(offset),
        name,
      ])
    );
    offset += local.length;
  }
  const central = concat(centrals);
  const eocd = concat([
    u32(0x06054b50),
    u16(0),
    u16(0),
    u16(sorted.length),
    u16(sorted.length),
    u32(central.length),
    u32(offset),
    u16(0),
  ]);
  return concat([...locals, central, eocd]);
}

function dataView(bytes: Uint8Array): DataView {
  return new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
}

function findEocd(bytes: Uint8Array): number {
  const min = Math.max(0, bytes.length - 22 - 65535);
  for (let index = bytes.length - 22; index >= min; index--) {
    if (
      bytes[index] === 0x50 &&
      bytes[index + 1] === 0x4b &&
      bytes[index + 2] === 0x05 &&
      bytes[index + 3] === 0x06
    ) {
      return index;
    }
  }
  return -1;
}

export function listZipNames(bytes: Uint8Array): { ok: true; names: string[] } | { ok: false; error: string } {
  if (bytes.length < 22) return { ok: false, error: 'Zip archive is too small' };
  const eocd = findEocd(bytes);
  if (eocd < 0) return { ok: false, error: 'Zip archive is missing its directory' };
  const view = dataView(bytes);
  const count = view.getUint16(eocd + 10, true);
  const centralSize = view.getUint32(eocd + 12, true);
  const centralOffset = view.getUint32(eocd + 16, true);
  if (centralOffset + centralSize > bytes.length) return { ok: false, error: 'Zip directory is truncated' };
  const names: string[] = [];
  let cursor = centralOffset;
  for (let index = 0; index < count; index++) {
    if (cursor + 46 > bytes.length || view.getUint32(cursor, true) !== 0x02014b50) {
      return { ok: false, error: 'Zip directory entry is invalid' };
    }
    const method = view.getUint16(cursor + 10, true);
    const checksum = view.getUint32(cursor + 16, true);
    const compressedSize = view.getUint32(cursor + 20, true);
    const nameLength = view.getUint16(cursor + 28, true);
    const extraLength = view.getUint16(cursor + 30, true);
    const commentLength = view.getUint16(cursor + 32, true);
    const localOffset = view.getUint32(cursor + 42, true);
    const nameStart = cursor + 46;
    const nameEnd = nameStart + nameLength;
    if (nameEnd > bytes.length) return { ok: false, error: 'Zip entry name is truncated' };
    const name = new TextDecoder().decode(bytes.subarray(nameStart, nameEnd));
    cursor = nameEnd + extraLength + commentLength;
    if (name.endsWith('/')) continue;
    if (localOffset + 30 > bytes.length || view.getUint32(localOffset, true) !== 0x04034b50) {
      return { ok: false, error: `Zip entry ${name} is missing its local header` };
    }
    const localNameLength = view.getUint16(localOffset + 26, true);
    const localExtraLength = view.getUint16(localOffset + 28, true);
    const dataStart = localOffset + 30 + localNameLength + localExtraLength;
    const dataEnd = dataStart + compressedSize;
    if (dataEnd > bytes.length) return { ok: false, error: `Zip entry ${name} is truncated` };
    const compressed = bytes.subarray(dataStart, dataEnd);
    let data: Uint8Array;
    try {
      if (method === 0) data = compressed;
      else if (method === 8) data = inflateRawSync(compressed);
      else return { ok: false, error: `Zip entry ${name} uses an unsupported compression method` };
    } catch {
      return { ok: false, error: `Zip entry ${name} could not be inflated` };
    }
    if (crc32(data) !== checksum) return { ok: false, error: `Zip entry ${name} failed its checksum` };
    names.push(name);
  }
  return { ok: true, names };
}

export interface ArchiveInspection {
  archiveName: string;
  present: boolean;
  ok: boolean;
  errors: string[];
  missingDng: string[];
  lightroomQaPending: boolean;
}

function memberPathError(name: string, root: string): string | null {
  if (!name || name.includes('\\') || name.startsWith('/') || name.split('/').includes('..')) {
    return `Zip entry ${name} is not a safe relative path`;
  }
  if (name !== root && !name.startsWith(`${root}/`)) {
    return `Zip entry ${name} is outside ${root}`;
  }
  return null;
}

export function requiredArchiveMembers(product: DigitalProduct): string[] {
  const root = product.layout.root;
  const names = [
    `${root}/${product.layout.readme}`,
    `${root}/${product.layout.pdf}`,
    ...product.layout.xmp.map((stem) => `${root}/presets/${stem}.xmp`),
    ...product.layout.cube.map((stem) => `${root}/luts/${stem}.cube`),
  ];
  if (product.layout.dngSlot) names.push(`${root}/${product.layout.dngSlot}/${SLOT_README}`);
  return names;
}

export function inspectZipArchive(bytes: Uint8Array, product: DigitalProduct): ArchiveInspection {
  const listed = listZipNames(bytes);
  if (!listed.ok) {
    return {
      archiveName: product.archiveName,
      present: true,
      ok: false,
      errors: [listed.error],
      missingDng: [],
      lightroomQaPending: false,
    };
  }
  const errors: string[] = [];
  const root = product.layout.root;
  const required = new Set(requiredArchiveMembers(product));
  const optionalDng = new Set(
    product.layout.dngSlot ? product.layout.dng.map((name) => `${root}/${product.layout.dngSlot}/${name}`) : []
  );
  const seen = new Set<string>();
  for (const name of listed.names) {
    if (seen.has(name)) errors.push(`Zip entry ${name} is duplicated`);
    seen.add(name);
    const pathError = memberPathError(name, root);
    if (pathError) {
      errors.push(pathError);
      continue;
    }
    if (!product.layout.dngSlot && name.toLowerCase().endsWith('.dng')) {
      errors.push(`Zip entry ${name} is a DNG in an xmp-only pack`);
    }
    if (!required.has(name) && !optionalDng.has(name)) {
      errors.push(`Zip entry ${name} is not part of the pack layout`);
    }
  }
  for (const name of required) {
    if (!seen.has(name)) errors.push(`Zip is missing ${name}`);
  }
  const missingDng = product.layout.dng.filter((name) => {
    const slot = product.layout.dngSlot;
    return slot ? !seen.has(`${root}/${slot}/${name}`) : false;
  });
  return {
    archiveName: product.archiveName,
    present: true,
    ok: errors.length === 0,
    errors,
    missingDng,
    lightroomQaPending: missingDng.length > 0,
  };
}

export function stripeCliCommands(products: readonly DigitalProduct[]): string {
  const lines = [
    '# Alan Woodyard preset prices. These commands are not executed.',
    '# Copy each created price id into the matching environment variable.',
  ];
  for (const product of products) {
    lines.push(
      `stripe products create -d "name=${product.title}" -d "shippable=false" -d "metadata[sku]=${product.sku}" -d "metadata[archive]=${product.archiveName}" -d "metadata[attribution]=Alan Woodyard" -d "metadata[requires_shipping]=false"`,
      `stripe prices create -d "currency=usd" -d "unit_amount=${product.unitAmountCents}" -d "product=$PRODUCT_ID" -d "lookup_key=${product.sku}" -d "nickname=${product.priceEnv}"`
    );
  }
  return lines.join('\n');
}

export function catalogTextIssues(catalogText: string): string[] {
  const issues: string[] = [];
  if (catalogText.includes('\u2014')) issues.push('Digital catalog contains an em dash');
  if (/seewhatsticks/i.test(catalogText)) issues.push('Digital catalog names seewhatsticks');
  if (/meridian/i.test(catalogText)) issues.push('Digital catalog names meridian');
  if (!catalogText.includes('Alan Woodyard')) issues.push('Digital catalog does not name Alan Woodyard');
  return issues;
}

export function inspectPackDirectory(
  directory: string,
  products: readonly DigitalProduct[]
): ArchiveInspection[] {
  return products.map((product) => {
    const file = path.join(directory, product.archiveName);
    if (!fs.existsSync(file)) {
      return {
        archiveName: product.archiveName,
        present: false,
        ok: true,
        errors: [],
        missingDng: [],
        lightroomQaPending: false,
      };
    }
    return inspectZipArchive(fs.readFileSync(file), product);
  });
}

export function main(argv = process.argv.slice(2)): number {
  const repoRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
  const packsFlag = argv.indexOf('--packs');
  const packsDir =
    packsFlag >= 0 && argv[packsFlag + 1]
      ? path.resolve(argv[packsFlag + 1])
      : path.join(repoRoot, 'dist', 'digital_packs');
  const catalogPath = path.join(repoRoot, 'src', 'data', 'digital-products.json');
  const catalogText = fs.readFileSync(catalogPath, 'utf8');
  const issues = catalogTextIssues(catalogText);
  const drift = digitalCatalogError();
  if (drift) issues.push(drift);
  const products = listDigitalProducts();
  const inspections = products.length > 0 ? inspectPackDirectory(packsDir, products) : [];
  const structureErrors = inspections.filter((entry) => entry.present && !entry.ok);

  const report = [
    'Alan Woodyard digital pack manifest',
    issues.length === 0 && structureErrors.length === 0 ? 'status: PASS' : 'status: FAIL',
    '',
    ...issues.map((issue) => `catalog: ${issue}`),
    ...inspections.flatMap((entry) => {
      if (!entry.present) return [`${entry.archiveName}: not staged`];
      const lines = [`${entry.archiveName}: ${entry.ok ? 'structure ok' : 'structure failed'}`];
      lines.push(...entry.errors.map((error) => `  ${error}`));
      if (entry.lightroomQaPending) {
        lines.push(`  Lightroom QA pending. Missing DNG files: ${entry.missingDng.join(', ')}`);
      }
      return lines;
    }),
    '',
    stripeCliCommands(products),
    '',
  ];
  console.log(report.join('\n'));
  return issues.length > 0 || structureErrors.length > 0 ? 1 : 0;
}

const invokedDirectly = process.argv[1]
  ? path.resolve(process.argv[1]) === path.resolve(fileURLToPath(import.meta.url))
  : false;

if (invokedDirectly) {
  process.exit(main());
}
