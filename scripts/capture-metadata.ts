/**
 * Read pixel size and capture facts from a photography master.
 * EXIF and XMP fill only fields the caller still treats as placeholders.
 * See What Sticks POD trees are not read here.
 */
import fs from 'node:fs';
import path from 'node:path';
import sharp from 'sharp';

export interface MasterCapture {
  width: number;
  height: number;
  density: number | null;
  date: string;
  camera: string;
  lens: string;
  location: string;
  aperture: string;
  shutter: string;
  iso: string;
}

const NAMED_RATIOS: Array<[string, number]> = [
  ['1:1', 1],
  ['5:4', 1.25],
  ['4:3', 4 / 3],
  ['3:2', 1.5],
  ['16:9', 16 / 9],
  ['16:7', 16 / 7],
  ['4:5', 0.8],
  ['3:4', 0.75],
  ['2:3', 2 / 3],
];

function gcd(a: number, b: number): number {
  return b === 0 ? a : gcd(b, a % b);
}

export function canonicalAspectRatio(width: number, height: number): string {
  if (!(width > 0) || !(height > 0)) return '';
  const value = width / height;
  let best = '';
  let bestDiff = 0.03;
  for (const [label, ratio] of NAMED_RATIOS) {
    const diff = Math.abs(value - ratio);
    if (diff < bestDiff) {
      best = label;
      bestDiff = diff;
    }
  }
  if (best) return best;
  const divisor = gcd(width, height);
  const rw = width / divisor;
  const rh = height / divisor;
  if (rw > 50 || rh > 50) return `${value.toFixed(2)}:1`;
  return `${rw}:${rh}`;
}

export function isPlaceholderCaptureValue(value: unknown): boolean {
  if (typeof value !== 'string') return true;
  const text = value.trim().toLowerCase();
  return text === '' || text === 'exif' || text === 'extracted from exif';
}

function decodeXml(value: string): string {
  return value
    .replace(/&quot;/g, '"')
    .replace(/&apos;/g, "'")
    .replace(/&lt;/g, '<')
    .replace(/&gt;/g, '>')
    .replace(/&amp;/g, '&')
    .trim();
}

function xmpValue(xml: string, localName: string): string {
  const escaped = localName.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
  const attribute = new RegExp(`(?:^|[\\s])${escaped}="([^"]*)"`).exec(xml);
  if (attribute?.[1]) return decodeXml(attribute[1]);
  const element = new RegExp(`<${escaped}[^>]*>([^<]*)</${escaped}>`).exec(xml);
  return element?.[1] ? decodeXml(element[1]) : '';
}

export function normalizeCaptureDate(value: string): string {
  const match = /(\d{4})[:\-](\d{2})[:\-](\d{2})/.exec(value);
  if (!match) return '';
  return `${match[1]}-${match[2]}-${match[3]}`;
}

function formatFNumber(numerator: number, denominator: number): string {
  if (!(denominator > 0) || !(numerator > 0)) return '';
  const value = numerator / denominator;
  const text = value >= 10 ? String(Math.round(value)) : value.toFixed(1).replace(/\.0$/, '');
  return `f/${text}`;
}

function formatShutter(numerator: number, denominator: number): string {
  if (!(denominator > 0) || !(numerator > 0)) return '';
  if (numerator >= denominator) {
    const seconds = numerator / denominator;
    const text = Number.isInteger(seconds) ? String(seconds) : seconds.toFixed(1).replace(/\.0$/, '');
    return `${text}s`;
  }
  return `1/${Math.max(1, Math.round(denominator / numerator))}`;
}

function formatRatioText(raw: string, kind: 'f' | 'shutter' | 'iso'): string {
  const ratio = /^(\d+(?:\.\d+)?)\/(\d+(?:\.\d+)?)$/.exec(raw.trim());
  if (ratio) {
    const numerator = Number(ratio[1]);
    const denominator = Number(ratio[2]);
    if (kind === 'f') return formatFNumber(numerator, denominator);
    if (kind === 'shutter') return formatShutter(numerator, denominator);
    return denominator > 0 ? String(Math.round(numerator / denominator)) : '';
  }
  const numeric = Number(raw);
  if (!Number.isFinite(numeric) || numeric <= 0) return '';
  if (kind === 'f') return formatFNumber(numeric, 1);
  if (kind === 'shutter') return numeric >= 1 ? `${numeric}s` : formatShutter(1, Math.round(1 / numeric));
  return String(Math.round(numeric));
}

function cleanText(value: string): string {
  return value.replace(/\0/g, '').replace(/\s+/g, ' ').trim();
}

function emptyCapture(): MasterCapture {
  return {
    width: 0,
    height: 0,
    density: null,
    date: '',
    camera: '',
    lens: '',
    location: '',
    aperture: '',
    shutter: '',
    iso: '',
  };
}

interface Rational {
  numerator: number;
  denominator: number;
}

export function parseExifApp1(exif: Buffer): Partial<MasterCapture> {
  let tiff = exif;
  if (exif.length >= 6 && exif.subarray(0, 4).toString('ascii') === 'Exif') tiff = exif.subarray(6);
  if (tiff.length < 8) return {};
  const endian = tiff.subarray(0, 2).toString('ascii');
  const little = endian === 'II';
  if (!little && endian !== 'MM') return {};
  const read16 = (offset: number) => (little ? tiff.readUInt16LE(offset) : tiff.readUInt16BE(offset));
  const read32 = (offset: number) => (little ? tiff.readUInt32LE(offset) : tiff.readUInt32BE(offset));
  if (read16(2) !== 42) return {};

  const ascii = (offset: number, count: number): string => {
    if (count <= 0 || offset < 0 || offset >= tiff.length) return '';
    const end = Math.min(tiff.length, offset + count);
    return cleanText(tiff.subarray(offset, end).toString('latin1'));
  };
  const rational = (offset: number): Rational | null => {
    if (offset < 0 || offset + 8 > tiff.length) return null;
    return { numerator: read32(offset), denominator: read32(offset + 4) };
  };

  const facts: Partial<MasterCapture> = {};
  let make = '';
  let model = '';
  const seen = new Set<number>();
  const walk = (offset: number, depth: number) => {
    if (depth > 4 || seen.has(offset) || offset < 0 || offset + 2 > tiff.length) return;
    seen.add(offset);
    const count = read16(offset);
    if (count > 256) return;
    for (let index = 0; index < count; index += 1) {
      const entry = offset + 2 + index * 12;
      if (entry + 12 > tiff.length) return;
      const tag = read16(entry);
      const type = read16(entry + 2);
      const values = read32(entry + 4);
      const unit = type === 1 || type === 2 || type === 7 ? 1 : type === 3 ? 2 : type === 4 || type === 9 ? 4 : type === 5 || type === 10 ? 8 : 0;
      if (!unit || values <= 0) continue;
      const bytes = unit * values;
      const inline = bytes <= 4;
      const dataOffset = inline ? entry + 8 : read32(entry + 8);
      if (tag === 0x8769) {
        walk(read32(entry + 8), depth + 1);
        continue;
      }
      if (type === 2) {
        const text = ascii(dataOffset, values);
        if (tag === 0x010f && text) make = text;
        if (tag === 0x0110 && text) model = text;
        if (tag === 0x0132 && !facts.date) facts.date = normalizeCaptureDate(text);
        if (tag === 0x9003) facts.date = normalizeCaptureDate(text);
        if (tag === 0xa434 && text) facts.lens = text;
      } else if (type === 3 && values === 1 && inline && tag === 0x8827) {
        facts.iso = String(read16(dataOffset));
      } else if (type === 5 && values === 1) {
        const ratio = rational(dataOffset);
        if (!ratio) continue;
        if (tag === 0x829d) facts.aperture = formatFNumber(ratio.numerator, ratio.denominator);
        if (tag === 0x829a) facts.shutter = formatShutter(ratio.numerator, ratio.denominator);
        if (tag === 0x920a && !facts.lens) {
          const focal = ratio.denominator > 0 ? Math.round(ratio.numerator / ratio.denominator) : 0;
          if (focal > 0) facts.lens = `${focal}mm`;
        }
      }
    }
  };

  try {
    walk(read32(4), 0);
  } catch {
    return facts;
  }
  const camera = model
    ? make && !model.toLowerCase().startsWith(make.toLowerCase())
      ? `${make} ${model}`
      : model
    : make;
  if (camera) facts.camera = cleanText(camera);
  if (facts.lens) facts.lens = cleanText(facts.lens);
  return facts;
}

export function parseXmpCapture(xmp: string): Partial<MasterCapture> {
  const xml = xmp.replace(/^\uFEFF/, '');
  const city = xmpValue(xml, 'photoshop:City');
  const state = xmpValue(xml, 'photoshop:State');
  const country = xmpValue(xml, 'photoshop:Country');
  const location = [city, state, country].filter((part, index, all) => part && all.indexOf(part) === index).join(', ');
  const date =
    normalizeCaptureDate(xmpValue(xml, 'exif:DateTimeOriginal')) ||
    normalizeCaptureDate(xmpValue(xml, 'photoshop:DateCreated')) ||
    normalizeCaptureDate(xmpValue(xml, 'xmp:CreateDate'));
  const model = xmpValue(xml, 'tiff:Model') || xmpValue(xml, 'exif:Model');
  const make = xmpValue(xml, 'tiff:Make') || xmpValue(xml, 'exif:Make');
  const camera = model
    ? make && !model.toLowerCase().startsWith(make.toLowerCase())
      ? `${make} ${model}`
      : model
    : make;
  const lens = xmpValue(xml, 'aux:Lens') || xmpValue(xml, 'exif:LensModel') || xmpValue(xml, 'aux:LensModel');
  const aperture = formatRatioText(xmpValue(xml, 'exif:FNumber'), 'f');
  const shutter = formatRatioText(xmpValue(xml, 'exif:ExposureTime'), 'shutter');
  const iso = formatRatioText(
    xmpValue(xml, 'exif:ISOSpeedRatings') || xmpValue(xml, 'exifEX:PhotographicSensitivity'),
    'iso'
  );
  return {
    date,
    camera: cleanText(camera),
    lens: cleanText(lens),
    location,
    aperture,
    shutter,
    iso,
  };
}

function firstText(...values: Array<string | undefined>): string {
  for (const value of values) {
    if (value && value.trim()) return value.trim();
  }
  return '';
}

function readSidecarXmp(filePath: string): Partial<MasterCapture> {
  const parsed = path.parse(filePath);
  const candidates = [path.join(parsed.dir, `${parsed.name}.xmp`), path.join(parsed.dir, `${parsed.base}.xmp`)];
  for (const candidate of candidates) {
    if (!fs.existsSync(candidate)) continue;
    try {
      return parseXmpCapture(fs.readFileSync(candidate, 'utf8'));
    } catch {
      return {};
    }
  }
  return {};
}

export async function readMasterCapture(filePath: string): Promise<MasterCapture> {
  const facts = emptyCapture();
  if (!fs.existsSync(filePath)) return facts;
  const meta = await sharp(filePath, { limitInputPixels: false }).metadata();
  let width = meta.width || 0;
  let height = meta.height || 0;
  const orientation = meta.orientation || 1;
  if (orientation >= 5 && orientation <= 8) {
    const swap = width;
    width = height;
    height = swap;
  }
  facts.width = width;
  facts.height = height;
  facts.density = typeof meta.density === 'number' ? meta.density : null;

  const exif = meta.exif ? parseExifApp1(meta.exif) : {};
  const xmp =
    typeof meta.xmp === 'string'
      ? parseXmpCapture(meta.xmp)
      : Buffer.isBuffer(meta.xmp)
        ? parseXmpCapture(meta.xmp.toString('utf8'))
        : {};

  const sidecar = readSidecarXmp(filePath);
  facts.date = firstText(exif.date, xmp.date, sidecar.date);
  facts.camera = firstText(exif.camera, xmp.camera, sidecar.camera);
  facts.lens = firstText(xmp.lens, exif.lens, sidecar.lens);
  if (!facts.camera) {
    const phone = /((?:iPhone|iPad) .+?) back camera/i.exec(facts.lens);
    if (phone?.[1]) facts.camera = `Apple ${phone[1].trim()}`;
  }
  facts.location = xmp.location || sidecar.location || '';
  facts.aperture = firstText(exif.aperture, xmp.aperture, sidecar.aperture);
  facts.shutter = firstText(exif.shutter, xmp.shutter, sidecar.shutter);
  facts.iso = firstText(exif.iso, xmp.iso, sidecar.iso);
  return facts;
}
