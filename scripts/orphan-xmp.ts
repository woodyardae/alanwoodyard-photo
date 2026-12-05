/**
 * Sidecar XMP files that do not sit next to a photography master.
 * Warnings only. These files are never deleted.
 */
import fs from 'node:fs';
import path from 'node:path';

const IMAGE_EXT = ['.jpg', '.jpeg', '.tif', '.tiff', '.dng', '.png'];

export function findOrphanXmpSidecars(mastersDir: string): string[] {
  if (!fs.existsSync(mastersDir)) return [];
  const names = fs.readdirSync(mastersDir, { withFileTypes: true });
  const images = new Set(
    names
      .filter((entry) => entry.isFile() && IMAGE_EXT.includes(path.extname(entry.name).toLowerCase()))
      .map((entry) => entry.name.toLowerCase())
  );
  const orphans: string[] = [];
  for (const entry of names) {
    if (!entry.isFile() || path.extname(entry.name).toLowerCase() !== '.xmp') continue;
    const lower = entry.name.toLowerCase();
    const withoutXmp = lower.slice(0, -'.xmp'.length);
    if (images.has(withoutXmp)) continue;
    const stem = path.parse(entry.name).name.toLowerCase();
    const paired = IMAGE_EXT.some((ext) => images.has(`${stem}${ext}`));
    if (!paired) orphans.push(entry.name);
  }
  return orphans.sort((a, b) => a.localeCompare(b));
}

export function warnOrphanXmpSidecars(root = process.cwd()): string[] {
  const mastersDir = path.join(root, 'assets', 'source-masters');
  const orphans = findOrphanXmpSidecars(mastersDir);
  if (orphans.length === 0) return orphans;
  console.warn(
    `[WARN] ${orphans.length} orphan XMP sidecar(s) in assets/source-masters/ were left in place:\n${orphans
      .map((name) => `- ${name}`)
      .join('\n')}`
  );
  return orphans;
}
