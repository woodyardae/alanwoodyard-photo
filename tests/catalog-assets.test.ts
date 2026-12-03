import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {
  PRODIGI_RAG_12X18_CENTS,
  Q4_MARGIN_FLOOR_PCT,
  fitsPrintDpi,
  isSeeWhatSticksPodPath,
  printifyUsPeakSurchargeCents,
  q4MarginPct,
  variantGuardrailError,
} from '../src/lib/catalog-integrity';
import { resolveApprovedStorefront } from '../src/lib/checkout-catalog';
import { compileArtworksJson, writeCompiledArtworks } from '../scripts/compile-artworks-json';
import { syncManifests } from '../scripts/sync-manifests';
import { writePricingMatrix } from '../scripts/sync-pricing';
import { verifyCatalogAssets } from '../scripts/verify-catalog-assets';

test('print guardrails keep Prodigi and Printify, reject Gooten, and pin 12x18 at $125', () => {
  assert.equal(fitsPrintDpi(3600, 5400, { widthInches: 12, heightInches: 18 }), true);
  assert.equal(fitsPrintDpi(4504, 8007, { widthInches: 16, heightInches: 24 }), false);
  assert.equal(
    variantGuardrailError(
      { sku: 'prodigi:rag-12x18', size: '12x18', price_cents: PRODIGI_RAG_12X18_CENTS },
      4504,
      8007
    ),
    null
  );
  assert.match(
    variantGuardrailError(
      { sku: 'prodigi:rag-12x18', size: '12x18', price_cents: 9500 },
      4504,
      8007
    ) || '',
    /12500/
  );
  assert.match(
    variantGuardrailError({ sku: 'gooten:rag-12x18', size: '12x18', price_cents: 12500 }, 8000, 6000) || '',
    /Gooten/
  );
  assert.equal(isSeeWhatSticksPodPath('C:/dev/repos/SeeWhatSticks/seewhatsticks-pod-masters/poster.tif'), true);
  assert.equal(isSeeWhatSticksPodPath('assets/source-masters/norderney-01.tif'), false);
});

test('storefront resolution never routes a priced row to Gooten', () => {
  const resolved = resolveApprovedStorefront(['prodigi-rag-12x18'], {
    matrix: {
      'GLOBAL-FAP-12x18': {
        retail: 125,
        category: 'Fine Art Paper',
        size: '12x18"',
        vendor: 'Gooten',
      },
    },
    enabledVendors: ['gooten'],
    crops: { '2:3': { panX: 0, panY: 0, zoom: 1 } },
  });
  assert.equal(resolved.prints.length, 0);
  assert.equal(resolved.goods.length, 0);
});

test('catalog compilation is deterministic and does not rewrite source manifests', () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'awp-catalog-'));
  const artDir = path.join(root, 'src', 'content', 'artworks');
  fs.mkdirSync(artDir, { recursive: true });
  const manifest = {
    id: 'harbor-light',
    title: 'Harbor Light',
    caption: '',
    description: 'Harbor light on still water.',
    master_file: 'assets/source-masters/harbor-light.tif',
    display: { watermark: 'default' },
    capture: {
      date: '2024-01-01',
      location: 'Galveston',
      camera: 'Test Body',
      native_dimensions: { width: 7200, height: 4800 },
      aspect_ratio: '3:2',
    },
    print_variants: [{ sku: 'prodigi:rag-16x24', size: '16x24', price_cents: 19500 }],
  };
  const sourcePath = path.join(artDir, 'harbor-light.json');
  fs.writeFileSync(sourcePath, JSON.stringify(manifest, null, 2));
  const before = fs.readFileSync(sourcePath);

  const first = compileArtworksJson(root);
  const second = compileArtworksJson(root);
  assert.equal(first, second);
  assert.match(first, /Harbor light on still water/);
  assert.equal(fs.readFileSync(sourcePath).equals(before), true);
  assert.equal(writeCompiledArtworks(root), true);
  assert.equal(writeCompiledArtworks(root), false);

  fs.writeFileSync(path.join(artDir, 'pod.json'), '{"id":"pod","master_file":"seewhatsticks-pod-crops/poster.png"}');
  assert.throws(() => compileArtworksJson(root), /See What Sticks POD/);
});

test('manifest sync reports malformed JSON and does not rewrite a stable file twice', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'awp-manifest-'));
  fs.writeFileSync(
    path.join(dir, 'bridgerowertriptych-2.json'),
    `${JSON.stringify({ id: 'bridgerowertriptych-2', title: 'Old', solo_display: false }, null, 2)}\n`
  );
  assert.equal(syncManifests(dir), 1);
  const once = fs.readFileSync(path.join(dir, 'bridgerowertriptych-2.json'), 'utf8');
  assert.match(once, /Bridge Rower/);
  assert.equal(syncManifests(dir), 0);
  assert.throws(() => {
    fs.writeFileSync(path.join(dir, 'broken.json'), '{');
    syncManifests(dir);
  }, /Malformed artwork JSON/);
});

test('Q4 margin floor counts the Printify 40 cent US peak surcharge', () => {
  assert.equal(printifyUsPeakSurchargeCents(new Date('2026-10-14T23:59:59Z')), 0);
  assert.equal(printifyUsPeakSurchargeCents(new Date('2026-10-15T00:00:00Z')), 40);
  assert.equal(printifyUsPeakSurchargeCents(new Date('2026-12-03T18:00:00Z')), 40);
  assert.equal(printifyUsPeakSurchargeCents(new Date('2027-01-17T23:59:59Z')), 40);
  assert.equal(printifyUsPeakSurchargeCents(new Date('2027-01-18T00:00:00Z')), 0);
  const cleared = q4MarginPct({
    retail: 28,
    wholesale: 7.84,
    shippingEst: 5.5,
    vendor: 'Printify',
    now: new Date('2026-12-03T00:00:00Z'),
  });
  assert.ok(cleared != null && cleared >= Q4_MARGIN_FLOOR_PCT);
  const absorbed = q4MarginPct({
    retail: 10,
    wholesale: 8,
    shippingEst: 1.7,
    vendor: 'Printify',
    now: new Date('2026-12-03T00:00:00Z'),
  });
  assert.ok(absorbed != null && absorbed < Q4_MARGIN_FLOOR_PCT);
});

test('pricing sync refuses a second write when the matrix is unchanged', () => {
  const file = path.join(fs.mkdtempSync(path.join(os.tmpdir(), 'awp-price-')), 'pricing-matrix.json');
  assert.equal(writePricingMatrix(file), true);
  assert.equal(writePricingMatrix(file), false);
  const matrix = JSON.parse(fs.readFileSync(file, 'utf8')) as Record<string, { retail: number; vendor: string }>;
  assert.equal(matrix['GLOBAL-FAP-12x18'].retail, 125);
  assert.equal(
    Object.values(matrix).some((entry) => /gooten/i.test(entry.vendor)),
    false
  );
});

test('the photography catalog on disk passes asset and print-readiness verification', async () => {
  const errors = await verifyCatalogAssets(process.cwd());
  assert.deepEqual(errors, []);
});
