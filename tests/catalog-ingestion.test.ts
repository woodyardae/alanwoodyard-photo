import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import sharp from 'sharp';
import { fitsPrintDpi, isSeeWhatSticksPodPath } from '../src/lib/catalog-integrity';
import { buildUpscaleQueue, serializeUpscaleQueue } from '../scripts/export-upscale-queue';
import { ingestMasters } from '../scripts/ingest-masters';
import { findOrphanXmpSidecars } from '../scripts/orphan-xmp';

const NAMED_MASTER_SLUGS = [
  'beneath-the-span-with-title',
  'clawing-at-the-sky',
  'cloud-web',
  'cross-lake-bridge',
  'gold-and-void',
  'vertigo',
];

test('upscale queue is sorted and keeps the 8x10 and named crop floors', async () => {
  const queue = await buildUpscaleQueue();
  const again = serializeUpscaleQueue(await buildUpscaleQueue());
  assert.equal(serializeUpscaleQueue(queue), again);
  assert.deepEqual(
    queue.masters.map((master) => master.slug),
    [...queue.masters.map((master) => master.slug)].sort((a, b) => a.localeCompare(b))
  );
  for (const slug of NAMED_MASTER_SLUGS) {
    assert.equal(
      queue.masters.some((master) => master.slug === slug),
      true,
      slug
    );
  }
  for (const master of queue.masters) {
    assert.equal(fitsPrintDpi(master.width, master.height, { widthInches: 8, heightInches: 10 }), false);
    assert.equal(master.required_width, 2400);
    assert.equal(master.required_height, 3000);
    assert.equal(isSeeWhatSticksPodPath(master.master_file), false);
  }
  for (const token of ['rhythm-and-flow/16-7', 'rhythm-and-flow/3-4', 'white-wings/studio-panoramic-desk-mat-landscape']) {
    assert.equal(
      queue.crops.some((crop) => `${crop.slug}/${crop.crop}` === token),
      true,
      token
    );
  }
  const wings = queue.crops.find((crop) => crop.slug === 'white-wings');
  assert.ok(wings);
  assert.equal(wings.product_id, 'printify-deskmat-std');
  assert.equal(wings.required_width, 9450);
  assert.equal(wings.required_height, 4650);
  assert.equal(
    queue.crops.some((crop) => /gooten/i.test(crop.product_id) || isSeeWhatSticksPodPath(crop.file)),
    false
  );
});

test('orphan XMP sidecars are listed and left on disk', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'awp-orphan-xmp-'));
  fs.writeFileSync(path.join(dir, 'harbor.tif'), 'not-read');
  fs.writeFileSync(path.join(dir, 'harbor.xmp'), '<x:xmpmeta />');
  fs.writeFileSync(path.join(dir, 'harbor.tif.xmp'), '<x:xmpmeta />');
  fs.writeFileSync(path.join(dir, 'Path.xmp'), '<x:xmpmeta />');
  assert.deepEqual(findOrphanXmpSidecars(dir), ['Path.xmp']);
  assert.equal(fs.existsSync(path.join(dir, 'Path.xmp')), true);
});

test('new master ingestion writes a manifest, both previews, the catalog, and the queue', async () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'awp-ingest-'));
  const source = path.join(root, 'assets', 'source-masters');
  fs.mkdirSync(source, { recursive: true });
  fs.writeFileSync(path.join(source, 'Loose-Note.xmp'), '<x:xmpmeta />');
  fs.writeFileSync(path.join(source, 'Tiny-Harbor.xmp'), '<x:xmpmeta />');
  fs.writeFileSync(path.join(source, 'Tiny-Harbor.jpg.xmp'), '<x:xmpmeta />');
  await sharp({
    create: { width: 64, height: 32, channels: 3, background: { r: 20, g: 30, b: 40 } },
  })
    .jpeg()
    .toFile(path.join(source, 'Tiny-Harbor.jpg'));

  const first = await ingestMasters(root);
  assert.deepEqual(first.rendered, ['tiny-harbor']);
  const manifest = JSON.parse(fs.readFileSync(path.join(root, 'src', 'content', 'artworks', 'tiny-harbor.json'), 'utf8'));
  assert.equal(manifest.display.watermark, 'default');
  assert.equal(manifest.capture.aspect_ratio, '2:1');
  assert.equal(manifest.capture.native_dimensions.width, 64);
  assert.deepEqual(manifest.print_variants, []);
  assert.equal(fs.statSync(path.join(root, 'public', 'images', 'artworks', 'tiny-harbor.webp')).size > 0, true);
  assert.equal(fs.statSync(path.join(root, 'public', 'images', 'artworks', 'clean', 'tiny-harbor.webp')).size > 0, true);
  assert.match(fs.readFileSync(path.join(root, 'public', 'data', 'artworks.json'), 'utf8'), /tiny-harbor/);
  const queue = JSON.parse(fs.readFileSync(path.join(root, 'data', 'upscale-queue.json'), 'utf8'));
  assert.equal(queue.masters.some((master: { slug: string }) => master.slug === 'tiny-harbor'), true);
  assert.equal(fs.existsSync(path.join(source, 'Loose-Note.xmp')), false);
  assert.equal(fs.existsSync(path.join(source, 'Tiny-Harbor.xmp')), false);
  assert.equal(fs.existsSync(path.join(source, 'Tiny-Harbor.jpg.xmp')), false);
  assert.equal(fs.existsSync(path.join(root, 'src', 'content', 'artworks', 'loose-note.json')), false);

  const manifestBytes = fs.readFileSync(path.join(root, 'src', 'content', 'artworks', 'tiny-harbor.json'));
  const second = await ingestMasters(root);
  assert.deepEqual(second.rendered, []);
  assert.equal(fs.readFileSync(path.join(root, 'src', 'content', 'artworks', 'tiny-harbor.json')).equals(manifestBytes), true);
});

test('storefront routes pass share title, description, and image into the layout head', () => {
  const layout = fs.readFileSync(path.resolve('src/layouts/Layout.astro'), 'utf8');
  const home = fs.readFileSync(path.resolve('src/pages/index.astro'), 'utf8');
  const artworks = fs.readFileSync(path.resolve('src/pages/artworks/index.astro'), 'utf8');
  const artwork = fs.readFileSync(path.resolve('src/pages/artwork/[id].astro'), 'utf8');
  assert.match(layout, /property="og:title"/);
  assert.match(layout, /property="og:description"/);
  assert.match(layout, /property="og:image"/);
  assert.match(layout, /name="twitter:card"/);
  for (const source of [home, artworks, artwork]) {
    assert.match(source, /<Layout[\s\S]*title=/);
    assert.match(source, /description=/);
    assert.match(source, /image=/);
  }
});
