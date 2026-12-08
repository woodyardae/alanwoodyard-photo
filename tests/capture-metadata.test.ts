import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import sharp from 'sharp';
import {
  canonicalAspectRatio,
  isPlaceholderCaptureValue,
  parseXmpCapture,
  readMasterCapture,
} from '../scripts/capture-metadata';
import { resolveCaptureDate } from '../scripts/repair-artwork-manifests';

test('aspect ratios use print names, then an exact reduced fraction', () => {
  assert.equal(canonicalAspectRatio(4702, 7054), '2:3');
  assert.equal(canonicalAspectRatio(9504, 6336), '3:2');
  assert.equal(canonicalAspectRatio(12952, 7286), '16:9');
  assert.equal(canonicalAspectRatio(17000, 6000), '17:6');
  assert.equal(canonicalAspectRatio(15000, 10001), '3:2');
  assert.equal(isPlaceholderCaptureValue('EXIF'), true);
  assert.equal(isPlaceholderCaptureValue('Extracted from EXIF'), true);
  assert.equal(isPlaceholderCaptureValue('Germany Coast'), false);
});

test('XMP capture facts keep the shutter date and place', () => {
  const facts = parseXmpCapture(`
    <rdf:Description tiff:Make="SONY" tiff:Model="ILCE-7RM5"
      aux:Lens="E 28-200mm F2.8-5.6 A071"
      exif:FNumber="28/10" exif:ExposureTime="1/400" exif:ISOSpeedRatings="100"
      exif:DateTimeOriginal="2026-08-10T21:46:39.627-06:00"
      photoshop:City="Norderney" photoshop:State="Ostfriesland" photoshop:Country="Germany" />
  `);
  assert.equal(facts.date, '2026-08-10');
  assert.equal(facts.camera, 'SONY ILCE-7RM5');
  assert.match(facts.lens || '', /28-200mm/);
  assert.equal(facts.location, 'Norderney, Ostfriesland, Germany');
  assert.equal(facts.aperture, 'f/2.8');
  assert.equal(facts.shutter, '1/400');
  assert.equal(facts.iso, '100');
});

test('photography masters expose oriented pixels and capture facts', async () => {
  const heron = await readMasterCapture(path.resolve('assets/source-masters/Caged-Heron.jpg'));
  assert.equal(heron.width, 12952);
  assert.equal(heron.height, 7286);
  assert.match(heron.camera, /ILCE-7RM5/);
  assert.equal(heron.date, '2025-10-18');
  assert.match(heron.lens, /28-200mm/);

  const phone = await readMasterCapture(path.resolve('assets/source-masters/Gold-and-Void.tiff'));
  assert.equal(phone.camera, 'Apple iPhone 15 Pro Max');
  assert.equal(phone.location, 'Austin, Texas, United States');

  assert.equal(resolveCaptureDate('2026-11-10', '2026-08-10', false), '2026-11-10');
  assert.equal(resolveCaptureDate('2026-11-10', '2026-08-10', true), '2026-08-10');
  assert.equal(resolveCaptureDate('EXIF', '2026-08-10', false), '2026-08-10');
});

test('XMP sidecar files are skipped and do not fill capture facts', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'awp-xmp-'));
  const file = path.join(dir, 'harbor.jpg');
  await sharp({
    create: { width: 32, height: 16, channels: 3, background: { r: 12, g: 24, b: 36 } },
  })
    .jpeg()
    .toFile(file);
  fs.writeFileSync(
    path.join(dir, 'harbor.xmp'),
    '<rdf:Description exif:DateTimeOriginal="2024-05-01T12:00:00" tiff:Model="ILCE-7RM5" photoshop:City="Galveston" photoshop:State="Texas" photoshop:Country="United States" />'
  );
  const facts = await readMasterCapture(file);
  assert.equal(facts.width, 32);
  assert.equal(facts.date, '');
  assert.equal(facts.camera, '');
  assert.equal(facts.location, '');
  const skipped = await readMasterCapture(path.join(dir, 'harbor.xmp'));
  assert.equal(skipped.width, 0);
  assert.equal(skipped.date, '');
  assert.equal(skipped.camera, '');
  assert.equal(skipped.location, '');
});
