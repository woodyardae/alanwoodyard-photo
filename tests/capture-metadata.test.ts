import test from 'node:test';
import assert from 'node:assert/strict';
import path from 'node:path';
import {
  canonicalAspectRatio,
  isPlaceholderCaptureValue,
  parseXmpCapture,
  readMasterCapture,
} from '../scripts/capture-metadata';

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

  const coast = await readMasterCapture(path.resolve('assets/source-masters/norderney-01.tif'));
  assert.equal(coast.width, 9489);
  assert.equal(coast.height, 5338);
  assert.equal(coast.date, '2026-08-10');
  assert.match(coast.location, /Norderney/);
  assert.match(coast.location, /Germany/);
  assert.match(coast.lens, /28-200mm/);
});
