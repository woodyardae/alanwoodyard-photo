import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { writeFileIfChanged } from './atomic-write';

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

export function syncManifests(manifestDir = path.resolve('src/content/artworks')): number {
  if (!fs.existsSync(manifestDir)) {
    throw new Error(`Artwork manifest directory is missing: ${manifestDir}`);
  }
  const files = fs
    .readdirSync(manifestDir)
    .filter((file) => file.endsWith('.json'))
    .sort((a, b) => a.localeCompare(b));
  let writes = 0;

  for (const file of files) {
    const filePath = path.join(manifestDir, file);
    const data = readManifest(filePath);
    const slug = typeof data.id === 'string' && data.id.trim() ? data.id.trim() : path.parse(file).name;

    if (slug === 'bridgerowertriptych-1') {
      data.solo_display = false;
    } else if (slug === 'bridgerowertriptych-2') {
      data.solo_display = true;
      data.title = 'Bridge Rower';
    } else if (slug === 'bridgerowertriptych-3') {
      data.solo_display = false;
    } else if (slug === '06-01k1imgrev-clawingatthesky') {
      data.title = 'Clawing at the Sky';
      data.solo_display = true;
    } else if (data.solo_display === undefined) {
      data.solo_display = true;
    }

    if (writeFileIfChanged(filePath, JSON.stringify(data, null, 2))) writes += 1;
  }

  return writes;
}

const isCliEntrypoint =
  process.argv[1] != null && path.resolve(process.argv[1]) === path.resolve(fileURLToPath(import.meta.url));

if (isCliEntrypoint) {
  try {
    const writes = syncManifests();
    console.log(`Synced artwork manifests. Files rewritten: ${writes}.`);
  } catch (error) {
    console.error(error instanceof Error ? error.message : error);
    process.exitCode = 1;
  }
}
