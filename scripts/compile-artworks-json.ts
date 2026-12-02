/**
 * Compile src/content/artworks into public/data/artworks.json.
 *
 * Source manifests are the photography catalog. This script only reads them.
 * Preflight fixture slugs stay out of the public catalog until a real preview
 * file exists in public/images/artworks. See What Sticks POD masters and crops
 * are a separate store and are never copied into this catalog.
 */

import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { altTextForArtwork, isSeeWhatSticksPodPath } from '../src/lib/catalog-integrity';
import { writeFileIfChanged } from './atomic-write';

export interface CompiledArtwork {
  id: string;
  slug: string;
  title: string;
  caption: string;
  alt: string;
  description: string;
  previewImage: string;
  cleanImage: string;
  master_file: string;
  display: { watermark: string };
  capture: Record<string, unknown>;
  collections: string[];
  tags: string[];
  print_variants: Array<Record<string, unknown>>;
}

function readManifest(filePath: string): Record<string, unknown> {
  let raw: string;
  try {
    raw = fs.readFileSync(filePath, 'utf8');
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    throw new Error(`Unable to read artwork manifest ${filePath}: ${message}`);
  }
  try {
    const parsed = JSON.parse(raw.replace(/^\uFEFF/, ''));
    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
      throw new Error('manifest must be a JSON object');
    }
    return parsed as Record<string, unknown>;
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    throw new Error(`Malformed artwork JSON ${filePath}: ${message}`);
  }
}

function stringList(value: unknown): string[] {
  if (!Array.isArray(value)) return [];
  return value.filter((item): item is string => typeof item === 'string');
}

export function loadContentArtworks(root = process.cwd()): CompiledArtwork[] {
  const dir = path.join(root, 'src', 'content', 'artworks');
  if (!fs.existsSync(dir)) {
    throw new Error(`Artwork manifest directory is missing: ${dir}`);
  }

  const files = fs
    .readdirSync(dir)
    .filter((file) => file.endsWith('.json'))
    .sort((a, b) => a.localeCompare(b));

  const artworks: CompiledArtwork[] = [];
  for (const file of files) {
    const manifest = readManifest(path.join(dir, file));
    const id = typeof manifest.id === 'string' ? manifest.id.trim() : '';
    const title = typeof manifest.title === 'string' ? manifest.title.trim() : '';
    const master = typeof manifest.master_file === 'string' ? manifest.master_file : '';
    if (isSeeWhatSticksPodPath(master) || isSeeWhatSticksPodPath(file)) {
      throw new Error(`Refusing to compile See What Sticks POD asset into the photography catalog: ${file}`);
    }
    const display = manifest.display;
    const watermark =
      display && typeof display === 'object' && !Array.isArray(display) && typeof (display as { watermark?: unknown }).watermark === 'string'
        ? (display as { watermark: string }).watermark
        : 'default';
    const capture =
      manifest.capture && typeof manifest.capture === 'object' && !Array.isArray(manifest.capture)
        ? (manifest.capture as Record<string, unknown>)
        : {};
    const variants = Array.isArray(manifest.print_variants)
      ? manifest.print_variants.filter((item): item is Record<string, unknown> => Boolean(item) && typeof item === 'object')
      : [];

    artworks.push({
      id,
      slug: id,
      title,
      caption: typeof manifest.caption === 'string' ? manifest.caption : '',
      alt: altTextForArtwork(manifest),
      description: typeof manifest.description === 'string' ? manifest.description : '',
      previewImage: `/images/artworks/${id}.webp`,
      cleanImage: `/images/artworks/clean/${id}.webp`,
      master_file: master.replace(/\\/g, '/'),
      display: { watermark },
      capture,
      collections: stringList(manifest.collections),
      tags: stringList(manifest.tags),
      print_variants: variants,
    });
  }

  artworks.sort((a, b) => a.id.localeCompare(b.id) || a.slug.localeCompare(b.slug));
  return artworks;
}

export function compileArtworksJson(root = process.cwd()): string {
  return `${JSON.stringify(loadContentArtworks(root), null, 2)}\n`;
}

export function writeCompiledArtworks(root = process.cwd()): boolean {
  const target = path.join(root, 'public', 'data', 'artworks.json');
  return writeFileIfChanged(target, compileArtworksJson(root));
}

const isCliEntrypoint =
  process.argv[1] != null && path.resolve(process.argv[1]) === path.resolve(fileURLToPath(import.meta.url));

if (isCliEntrypoint) {
  try {
    const changed = writeCompiledArtworks();
    const count = loadContentArtworks().length;
    console.log(
      changed
        ? `Compiled ${count} artworks to public/data/artworks.json`
        : `public/data/artworks.json already matches ${count} artworks`
    );
  } catch (error) {
    console.error(error instanceof Error ? error.message : error);
    process.exitCode = 1;
  }
}
