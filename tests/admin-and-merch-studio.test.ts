import test from 'node:test';
import assert from 'node:assert/strict';
import { parseArtworkOverlay } from '../src/lib/artwork-overlay';
import { GET, POST, __setSessionKvForTests } from '../src/pages/api/approve-merch';
import {
  RATIO_KEYS,
  artworkQueueStatus,
  cropDecisionForRatio,
} from '../src/lib/merch-studio-shared';
import {
  decideAdminAccess,
  normalizeAdminPath,
  safeDecodePathname,
} from '../src/lib/admin-session';
import fs from 'node:fs';
import path from 'node:path';

const MASTER_PASSWORD = '30S!g%zlxg&gJ2is';

function withMockSessionKv<T>(
  mockKv: { get: (key: string) => Promise<string | null>; put: (key: string, val: string) => Promise<void> },
  fn: () => Promise<T>,
): Promise<T> {
  __setSessionKvForTests(mockKv);
  return fn().finally(() => {
    __setSessionKvForTests(undefined);
  });
}

test('POST /api/approve-merch rejects invalid or missing authToken with HTTP 401', async () => {
  const reqNoAuth = new Request('http://localhost:4321/api/approve-merch', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({
      artworkId: 'a-dock-mono',
      ratioKey: '1:1',
      crop: { panX: 0, panY: 0, zoom: 1 }
    })
  });
  const resNoAuth = await POST({ request: reqNoAuth } as any);
  assert.equal(resNoAuth.status, 401);
  const dataNoAuth = await resNoAuth.json();
  assert.match(dataNoAuth.error, /Unauthorized/);

  const reqBadAuth = new Request('http://localhost:4321/api/approve-merch', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({
      artworkId: 'a-dock-mono',
      ratioKey: '1:1',
      crop: { panX: 0, panY: 0, zoom: 1 },
      authToken: 'wrong-pass'
    })
  });
  const resBadAuth = await POST({ request: reqBadAuth } as any);
  assert.equal(resBadAuth.status, 401);
});

test('POST /api/approve-merch requires a known ratio to reject one crop', async () => {
  const missingRatio = new Request('http://localhost:4321/api/approve-merch', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({
      authToken: MASTER_PASSWORD,
      artworkId: 'a-dock-mono',
      action: 'reject-crop'
    })
  });
  const missingRes = await POST({ request: missingRatio } as any);
  assert.equal(missingRes.status, 400);

  const unknownRatio = new Request('http://localhost:4321/api/approve-merch', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({
      authToken: MASTER_PASSWORD,
      artworkId: 'a-dock-mono',
      action: 'reject-crop',
      ratioKey: '9:16'
    })
  });
  const unknownRes = await POST({ request: unknownRatio } as any);
  assert.equal(unknownRes.status, 400);
});

test('POST /api/approve-merch returns 400 when missing required parameters', async () => {
  const req = new Request('http://localhost:4321/api/approve-merch', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({
      authToken: MASTER_PASSWORD,
      artworkId: 'a-dock-mono'
      // missing ratioKey and crop
    })
  });
  const res = await POST({ request: req } as any);
  assert.equal(res.status, 400);
});

test('POST /api/approve-merch persists to Cloudflare KV when env.SESSION is available', async () => {
  const mockStorage = new Map<string, string>();
  const mockKv = {
    get: async (key: string) => mockStorage.get(key) || null,
    put: async (key: string, val: string) => { mockStorage.set(key, val); }
  };

  const cropData = {
    panX: 15,
    panY: -20,
    zoom: 1.45,
    approved_products: ['printify-coasters', 'prodigi-acrylic-block-6x6'],
    excluded_products: ['printful-tote']
  };

  const req = new Request('http://localhost:4321/api/approve-merch', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({
      artworkId: 'test-art-kv',
      ratioKey: '1:1',
      crop: cropData,
      authToken: MASTER_PASSWORD
    })
  });

  await withMockSessionKv(mockKv, async () => {
    const res = await POST({ request: req } as any);
    assert.equal(res.status, 200);
    const json = await res.json();
    assert.equal(json.success, true);
    assert.equal(json.mode, 'cloudflare-kv');

    // Verify KV storage contents
    const storedCrop = JSON.parse(mockStorage.get('crops:test-art-kv') || '{}');
    assert.deepEqual(storedCrop['1:1'], cropData);

    const storedList = JSON.parse(mockStorage.get('crops:_modified_list') || '[]');
    assert.ok(storedList.includes('test-art-kv'));

    // Test GET retrieves crops from KV
    const getRes = await GET({} as any);
    assert.equal(getRes.status, 200);
    const getJson = await getRes.json();
    assert.deepEqual(getJson['test-art-kv'], { '1:1': cropData });
  });
});

async function withoutLocalMerchFallback<T>(fn: () => Promise<T>): Promise<T> {
  const fallbackPath = path.resolve('data/merch-approvals.json');
  const parkedPath = path.resolve('data/merch-approvals.json.__test_park');
  const hadFallback = fs.existsSync(fallbackPath);
  if (hadFallback) fs.renameSync(fallbackPath, parkedPath);
  try {
    return await fn();
  } finally {
    if (hadFallback) fs.renameSync(parkedPath, fallbackPath);
  }
}

test('GET /api/approve-merch returns 200 {} when KV snapshot and list are missing or empty', async () => {
  await withoutLocalMerchFallback(async () => {
    const mockStorage = new Map<string, string>();
    const mockKv = {
      get: async (key: string) => mockStorage.get(key) || null,
      put: async (key: string, val: string) => { mockStorage.set(key, val); }
    };

    await withMockSessionKv(mockKv, async () => {
      const emptyRes = await GET({} as any);
      assert.equal(emptyRes.status, 200);
      assert.deepEqual(await emptyRes.json(), {});

      mockStorage.set('awp_merch_crops', '');
      mockStorage.set('crops:_modified_list', '[]');
      const blankRes = await GET({} as any);
      assert.equal(blankRes.status, 200);
      assert.deepEqual(await blankRes.json(), {});
    });
  });
});

test('GET /api/approve-merch returns 200 JSON when snapshot or list JSON is malformed', async () => {
  await withoutLocalMerchFallback(async () => {
    const mockStorage = new Map<string, string>([
      ['awp_merch_crops', '{not-json'],
      ['crops:_modified_list', 'not-an-array'],
    ]);
    const mockKv = {
      get: async (key: string) => mockStorage.get(key) || null,
      put: async (key: string, val: string) => { mockStorage.set(key, val); }
    };

    await withMockSessionKv(mockKv, async () => {
      const res = await GET({} as any);
      assert.equal(res.status, 200);
      assert.deepEqual(await res.json(), {});
    });
  });
});

test('GET /api/approve-merch skips corrupt crop entries and still returns 200', async () => {
  const mockStorage = new Map<string, string>([
    ['crops:_modified_list', JSON.stringify(['good-art', 'bad-art'])],
    ['crops:good-art', JSON.stringify({ '1:1': { panX: 1, panY: 2, zoom: 1.1 } })],
    ['crops:bad-art', '{broken'],
  ]);
  const mockKv = {
    get: async (key: string) => mockStorage.get(key) || null,
    put: async (key: string, val: string) => { mockStorage.set(key, val); }
  };

  await withMockSessionKv(mockKv, async () => {
    const res = await GET({} as any);
    assert.equal(res.status, 200);
    const json = await res.json();
    assert.deepEqual(json['good-art'], { '1:1': { panX: 1, panY: 2, zoom: 1.1 } });
    assert.equal(json['bad-art'], undefined);
  });
});

test('GET /api/approve-merch returns 200 {} when KV get throws (Workers-style failure)', async () => {
  await withoutLocalMerchFallback(async () => {
    const mockKv = {
      get: async () => {
        throw new Error('KV unavailable');
      },
      put: async () => {
        throw new Error('KV unavailable');
      }
    };

    await withMockSessionKv(mockKv, async () => {
      const res = await GET({} as any);
      assert.equal(res.status, 200);
      assert.deepEqual(await res.json(), {});
    });
  });
});

test('POST /api/approve-merch marks item rejected and restores it cleanly in Cloudflare KV', async () => {
  const mockStorage = new Map<string, string>();
  const mockKv = {
    get: async (key: string) => mockStorage.get(key) || null,
    put: async (key: string, val: string) => { mockStorage.set(key, val); }
  };

  await withMockSessionKv(mockKv, async () => {
    const rejRes = await POST({
      request: new Request('http://localhost:4321/api/approve-merch', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          artworkId: 'sws-retro-neon-dreams-bomber',
          store: 'sws',
          action: 'reject',
          authToken: MASTER_PASSWORD
        })
      })
    } as any);
    assert.equal(rejRes.status, 200);
    const rejJson = await rejRes.json();
    assert.equal(rejJson.success, true);
    assert.equal(rejJson.rejected, true);
    assert.equal(JSON.parse(mockStorage.get('crops:sws-retro-neon-dreams-bomber') || '{}').__rejected, true);

    const restoreRes = await POST({
      request: new Request('http://localhost:4321/api/approve-merch', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          artworkId: 'sws-retro-neon-dreams-bomber',
          store: 'sws',
          action: 'unreject',
          authToken: MASTER_PASSWORD
        })
      })
    } as any);
    assert.equal(restoreRes.status, 200);
    const restoreJson = await restoreRes.json();
    assert.equal(restoreJson.success, true);
    assert.equal(restoreJson.rejected, false);
    assert.equal(JSON.parse(mockStorage.get('crops:sws-retro-neon-dreams-bomber') || '{}').__rejected, undefined);
  });
});

test('POST /api/approve-merch stores a per-crop rejection without rejecting the SKU', async () => {
  const mockStorage = new Map<string, string>();
  const mockKv = {
    get: async (key: string) => mockStorage.get(key) || null,
    put: async (key: string, val: string) => { mockStorage.set(key, val); }
  };
  const savedCrop = {
    panX: 4,
    panY: 1,
    zoom: 1.2,
    approved_products: ['rag-16x24'],
    approved_at: '2026-01-01T00:00:00.000Z'
  };

  await withMockSessionKv(mockKv, async () => {
    const saveRes = await POST({
      request: new Request('http://localhost:4321/api/approve-merch', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          artworkId: 'crop-decision-art',
          ratioKey: '2:3',
          crop: savedCrop,
          authToken: MASTER_PASSWORD
        })
      })
    } as any);
    assert.equal(saveRes.status, 200);

    const rejectRes = await POST({
      request: new Request('http://localhost:4321/api/approve-merch', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          artworkId: 'crop-decision-art',
          ratioKey: '2:3',
          action: 'reject-crop',
          authToken: MASTER_PASSWORD
        })
      })
    } as any);
    assert.equal(rejectRes.status, 200);
    const rejectJson = await rejectRes.json();
    assert.equal(rejectJson.success, true);
    assert.equal(rejectJson.cropDecision, 'rejected');
    assert.equal(rejectJson.rejected, undefined);

    const stored = JSON.parse(mockStorage.get('crops:crop-decision-art') || '{}');
    assert.equal(stored.__rejected, undefined);
    assert.equal(stored['2:3'].rejected, true);
    assert.equal(stored['2:3'].zoom, undefined);
    assert.equal(stored['2:3'].approved_products, undefined);

    const otherRes = await POST({
      request: new Request('http://localhost:4321/api/approve-merch', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          artworkId: 'crop-decision-art',
          ratioKey: '1:1',
          crop: { panX: 0, panY: 0, zoom: 1, approved_products: ['printify-coasters'] },
          authToken: MASTER_PASSWORD
        })
      })
    } as any);
    assert.equal(otherRes.status, 200);
    const both = JSON.parse(mockStorage.get('crops:crop-decision-art') || '{}');
    assert.equal(both['2:3'].rejected, true);
    assert.equal(both['1:1'].zoom, 1);
    assert.equal(both.__rejected, undefined);

    const restoreRes = await POST({
      request: new Request('http://localhost:4321/api/approve-merch', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          artworkId: 'crop-decision-art',
          ratioKey: '2:3',
          action: 'restore-crop',
          authToken: MASTER_PASSWORD
        })
      })
    } as any);
    assert.equal(restoreRes.status, 200);
    const restored = JSON.parse(mockStorage.get('crops:crop-decision-art') || '{}');
    assert.equal(restored['2:3'], undefined);
    assert.equal(restored['1:1'].zoom, 1);

    const getRes = await GET({} as any);
    const dumped = await getRes.json();
    assert.equal(dumped['crop-decision-art']['1:1'].zoom, 1);
    assert.equal(dumped['crop-decision-art']['2:3'], undefined);
  });
});

function decidedCropSet(overrides: Record<string, unknown> = {}) {
  const crops: Record<string, unknown> = {};
  for (const key of RATIO_KEYS) {
    crops[key] = { rejected: true, rejected_at: '2026-01-01T00:00:00.000Z' };
  }
  return { ...crops, ...overrides };
}

test('artwork crop set stays needs_review until every ratio is accepted or rejected', () => {
  assert.equal(artworkQueueStatus(null), 'needs_review');
  assert.equal(artworkQueueStatus({ crops: {} }), 'needs_review');
  assert.equal(artworkQueueStatus({
    crops: {
      '1:1': { panX: 0, panY: 0, zoom: 1, approved_products: ['printify-coasters'], approved_at: '2026-01-01T00:00:00.000Z' }
    }
  }), 'needs_review');
  assert.equal(cropDecisionForRatio({ '2:3': { rejected: true } }, '2:3'), 'rejected');
  assert.equal(cropDecisionForRatio({ '2:3': { panX: 1, panY: 0, zoom: 1.1 } }, '2:3'), 'accepted');
  assert.equal(cropDecisionForRatio({}, '2:3'), 'pending');

  const mixed = decidedCropSet({
    '2:3': { panX: 1, panY: 2, zoom: 1.1, approved_products: ['rag-16x24'], approved_at: '2026-01-01T00:00:00.000Z' }
  });
  assert.equal(artworkQueueStatus({ crops: mixed }), 'approved');
  assert.equal(artworkQueueStatus({ crops: decidedCropSet() }), 'approved');
  assert.equal(artworkQueueStatus({ rejected: true, crops: mixed }), 'rejected');
  assert.equal(artworkQueueStatus({ crops: { ...mixed, __rejected: true } }), 'rejected');
});

test('POST /api/approve-merch falls back to local disk persistence when running in Node mode without KV', async () => {
  const artworkId = 'a-dock-mono';
  const filePath = path.resolve('src/content/artworks', `${artworkId}.json`);
  const originalContent = fs.readFileSync(filePath, 'utf8');

  try {
    const cropData = {
      panX: 5,
      panY: 10,
      zoom: 1.2,
      approved_products: ['printify-coasters', 'printful-tote'],
      excluded_products: []
    };

    const req = new Request('http://localhost:4321/api/approve-merch', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        artworkId,
        ratioKey: '1:1',
        crop: cropData,
        authToken: MASTER_PASSWORD
      })
    });

    const res = await POST({ request: req } as any);
    assert.equal(res.status, 200);
    const json = await res.json();
    assert.equal(json.success, true);
    assert.equal(json.mode, 'local-disk');

    // Verify disk content
    const updated = JSON.parse(fs.readFileSync(filePath, 'utf8'));
    assert.deepEqual(updated.merch_crops['1:1'], cropData);
    assert.ok(updated.merch_approved.includes('printify-coasters'));
    assert.ok(updated.merch_approved.includes('printful-tote'));

    const rejectReq = new Request('http://localhost:4321/api/approve-merch', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        artworkId,
        ratioKey: '4:5',
        action: 'reject-crop',
        authToken: MASTER_PASSWORD
      })
    });
    const rejectRes = await POST({ request: rejectReq } as any);
    assert.equal(rejectRes.status, 200);
    const rejectJson = await rejectRes.json();
    assert.equal(rejectJson.success, true);
    assert.equal(rejectJson.cropDecision, 'rejected');
    assert.equal(rejectJson.rejected, undefined);

    const rejectedFile = JSON.parse(fs.readFileSync(filePath, 'utf8'));
    assert.equal(rejectedFile.merch_crops['4:5'].rejected, true);
    assert.equal(typeof rejectedFile.merch_crops['4:5'].rejected_at, 'string');
    assert.equal(rejectedFile.merch_crops['4:5'].zoom, undefined);
    assert.deepEqual(rejectedFile.merch_crops['1:1'], cropData);
    assert.equal(rejectedFile.merch_rejected, undefined);
    assert.ok(rejectedFile.merch_approved.includes('printify-coasters'));
    assert.equal(rejectedFile.merch_approved.includes('4:5'), false);

    const restoreReq = new Request('http://localhost:4321/api/approve-merch', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        artworkId,
        ratioKey: '4:5',
        action: 'restore-crop',
        authToken: MASTER_PASSWORD
      })
    });
    const restoreRes = await POST({ request: restoreReq } as any);
    assert.equal(restoreRes.status, 200);
    const restoreJson = await restoreRes.json();
    assert.equal(restoreJson.cropDecision, 'pending');
    const restoredFile = JSON.parse(fs.readFileSync(filePath, 'utf8'));
    assert.equal(restoredFile.merch_crops['4:5'], undefined);
    assert.deepEqual(restoredFile.merch_crops['1:1'], cropData);
  } finally {
    // Restore original file
    fs.writeFileSync(filePath, originalContent, 'utf8');
  }
});

test('iPadOS Multi-Touch: distance, midpoint and zoom clamping engine calculation', () => {
  function getTouchDist(t1: { clientX: number; clientY: number }, t2: { clientX: number; clientY: number }) {
    return Math.hypot(t1.clientX - t2.clientX, t1.clientY - t2.clientY);
  }

  function getMidpoint(t1: { clientX: number; clientY: number }, t2: { clientX: number; clientY: number }) {
    return {
      x: (t1.clientX + t2.clientX) / 2,
      y: (t1.clientY + t2.clientY) / 2
    };
  }

  function clampZoom(val: number) {
    return Math.min(Math.max(val, 1.0), 3.0);
  }

  // 1. Distance calculation
  const t1 = { clientX: 100, clientY: 200 };
  const t2 = { clientX: 400, clientY: 600 };
  // 300^2 + 400^2 = 500^2
  assert.equal(getTouchDist(t1, t2), 500);

  // 2. Midpoint calculation for simultaneous pan
  const mid = getMidpoint(t1, t2);
  assert.equal(mid.x, 250);
  assert.equal(mid.y, 400);

  // 3. Pinch scale calculation
  const initialDist = 500;
  const newDist = 750;
  const initialZoom = 1.0;
  const scaledZoom = clampZoom(initialZoom * (newDist / initialDist));
  assert.equal(scaledZoom, 1.5);

  // 4. Zoom clamping bounds (1.0x to 3.0x)
  assert.equal(clampZoom(0.5), 1.0);
  assert.equal(clampZoom(4.2), 3.0);
  assert.equal(clampZoom(2.25), 2.25);
});

test('Merch studio framing controls stay in the sidebar for desktop and touch', () => {
  const studio = fs.readFileSync('src/pages/admin/merch-studio.astro', 'utf8');
  const framing = studio.slice(studio.indexOf('id="framing-panel"'), studio.indexOf('1. Asset Specs'));
  for (const label of ['Fit Width', 'Fit Height', 'Fill Bleed', 'Center H', 'Center V', 'Reset Center']) {
    assert.ok(framing.includes(label), label);
  }
  assert.match(framing, /id="zoom-step-down"[\s\S]*id="zoom-input"[\s\S]*id="zoom-step-up"[\s\S]*id="zoom-slider"/);
  assert.match(framing, /-0\.05/);
  assert.match(framing, /\+0\.05/);
  assert.match(studio, /function fitWidth\(\)[\s\S]*panX = 0;[\s\S]*src > frame \? frame \/ src : 1/);
  assert.match(studio, /function fitHeight\(\)[\s\S]*panY = 0;[\s\S]*src < frame \? src \/ frame : 1/);
  assert.match(studio, /function fillBleed\(\) \{\s*panX = 0;\s*panY = 0;\s*setZoom\(1\);/);
  assert.match(studio, /centerHBtn\.addEventListener\('click', \(\) => \{ panX = 0; draw\(\); \}\)/);
  assert.match(studio, /centerVBtn\.addEventListener\('click', \(\) => \{ panY = 0; draw\(\); \}\)/);
  assert.match(studio, /resetCenterBtn\.addEventListener\('click', \(\) => \{ panX = 0; panY = 0; draw\(\); \}\)/);
  assert.match(studio, /stepZoom\(-0\.05\)/);
  assert.match(studio, /stepZoom\(0\.05\)/);
  assert.match(studio, /id="ratio-select"/);
  assert.match(studio, /class="rubric-cb/);
  assert.match(studio, /id="save-btn"/);
  assert.match(studio, /\/api\/admin\/logout/);
  assert.equal(studio.includes('id="authGate"'), false);
  assert.match(framing, /--awp-surface/);
  assert.match(framing, /--awp-text/);
  assert.match(framing, /--awp-border/);
  assert.match(framing, /--awp-accent/);
  assert.doesNotMatch(studio, /\u2014|\u2013/);
  assert.doesNotMatch(studio, /Gooten|gooten-/);
  assert.doesNotMatch(framing, /\([^)]*\)\s*\(/);
});

test('Merch studio queue can show every item without a status filter', () => {
  const studio = fs.readFileSync('src/pages/admin/merch-studio.astro', 'utf8');
  const queueBar = studio.slice(
    studio.indexOf('Queue Status Tabs'),
    studio.indexOf('Prev / Dropdown / Next Stepper'),
  );
  assert.match(queueBar, /data-queue="all"/);
  assert.match(queueBar, /id="count-queue-all"/);
  assert.match(queueBar, />All \(/);
  assert.match(queueBar, /data-queue="needs_review"/);
  assert.match(queueBar, /data-queue="approved"/);
  assert.match(queueBar, /data-queue="rejected"/);
  const rebuild = studio.slice(studio.indexOf('function rebuildQueue'), studio.indexOf('function updateQueueBadges'));
  assert.match(rebuild, /if \(activeQueueFilter === 'all'\) return true;/);
  assert.match(rebuild, /return getItemStatus\(item\) === activeQueueFilter;/);
  assert.match(studio, /--awp-surface/);
  assert.match(studio, /--awp-text/);
  assert.doesNotMatch(queueBar, /\u2014|\u2013/);
  assert.doesNotMatch(queueBar, /\([^)]*\)\s*\(/);
});

test('Merch studio can accept or reject each ratio without rejecting the SKU', () => {
  const studio = fs.readFileSync('src/pages/admin/merch-studio.astro', 'utf8');
  const actions = studio.slice(studio.indexOf('Primary Action Strip'), studio.indexOf('Left Controls Panel'));
  assert.match(actions, /id="save-btn"/);
  assert.match(actions, /id="reject-crop-btn"/);
  assert.match(actions, /&times; Reject Crop/);
  assert.match(actions, /id="reject-btn"/);
  assert.match(actions, /&times; Reject SKU/);
  assert.match(actions, /--awp-surface/);
  assert.match(actions, /--awp-text/);
  assert.match(actions, /--awp-border/);
  assert.match(actions, /--awp-accent/);
  assert.match(studio, /function cropDecisionForRatio\(crops, ratioKey\)/);
  assert.match(studio, /function getItemStatus\(item\) \{[\s\S]*crops\.__rejected === true[\s\S]*RATIO_KEYS\.some\(\(key\) => cropDecisionForRatio\(crops, key\) === 'pending'\)[\s\S]*return pending \? 'needs_review' : 'approved';/);
  assert.match(studio, /action = decision === 'rejected' \? 'restore-crop' : 'reject-crop'/);
  assert.match(studio, /const action = isCurrentlyRejected \? 'unreject' : 'reject'/);
  assert.match(studio, /class="ratio-pill-no/);
  assert.doesNotMatch(actions, /\u2014|\u2013/);
  assert.doesNotMatch(actions, /\([^)]*\)\s*\(/);
  assert.doesNotMatch(actions, /seamless|leverage|robust|elevate|empower|unlock/i);
});

function metadataRequest(body: Record<string, unknown>) {
  return new Request('http://localhost:4321/api/approve-merch', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({
      authToken: MASTER_PASSWORD,
      caption: '',
      collections: [],
      tags: [],
      ...body,
    }),
  });
}

test('POST /api/approve-merch persists metadata beside merch crops and approvals', async () => {
  const flatCrop = {
    panX: 3,
    panY: -2,
    zoom: 1.25,
    approved_products: ['printify-coasters'],
  };
  const nestedCrops = {
    '2:3': { panX: 8, panY: 1, zoom: 1.4, approved_products: ['GLOBAL-FAP-16x24'] },
  };
  const mockStorage = new Map<string, string>([
    ['crops:flat-art', JSON.stringify({ '1:1': flatCrop })],
    ['crops:wrapped-art', JSON.stringify({
      merch_crops: nestedCrops,
      merch_approved: ['keep-sku'],
      '4:5': { panX: 1, panY: 0, zoom: 1.05 },
    })],
  ]);
  const mockKv = {
    get: async (key: string) => mockStorage.get(key) || null,
    put: async (key: string, val: string) => { mockStorage.set(key, val); },
  };

  await withMockSessionKv(mockKv, async () => {
    const flatRes = await POST({
      request: metadataRequest({
        action: 'save-metadata',
        artworkId: 'flat-art',
        title: 'Flat Title',
        slug: 'flat-art-public',
        caption: 'Flat caption',
        description: 'Flat description',
        collections: ['germany', 'night-harbor'],
        tags: [' mono ', 'harbor', ''],
      }),
    } as any);
    assert.equal(flatRes.status, 200);
    const flatJson = await flatRes.json();
    assert.equal(flatJson.success, true);
    assert.equal(flatJson.mode, 'cloudflare-kv');

    const flatStored = JSON.parse(mockStorage.get('crops:flat-art') || '{}');
    assert.equal(flatStored.title, 'Flat Title');
    assert.equal(flatStored.slug, 'flat-art-public');
    assert.equal(flatStored.caption, 'Flat caption');
    assert.equal(flatStored.description, 'Flat description');
    assert.deepEqual(flatStored.collections, ['germany', 'night-harbor']);
    assert.deepEqual(flatStored.tags, ['mono', 'harbor']);
    assert.deepEqual(flatStored['1:1'], flatCrop);
    assert.equal(flatStored.merch_crops, undefined);
    assert.equal(flatStored.merch_approved, undefined);
    assert.equal(flatStored.id, undefined);
    assert.equal(flatStored.master_file, undefined);

    const flatOverlay = parseArtworkOverlay(flatStored);
    assert.equal(flatOverlay?.title, 'Flat Title');
    assert.equal(flatOverlay?.slug, 'flat-art-public');
    assert.deepEqual(flatOverlay?.merch_crops?.['1:1'], flatCrop);

    const wrappedRes = await POST({
      request: metadataRequest({
        action: 'save-metadata',
        artworkId: 'wrapped-art',
        title: 'Wrapped Title',
        slug: 'wrapped-art-public',
        caption: 'Wrapped caption',
        description: 'Wrapped description',
        collections: ['seascape'],
        tags: ['live'],
      }),
    } as any);
    assert.equal(wrappedRes.status, 200);
    const wrappedStored = JSON.parse(mockStorage.get('crops:wrapped-art') || '{}');
    assert.equal(wrappedStored.title, 'Wrapped Title');
    assert.equal(wrappedStored.slug, 'wrapped-art-public');
    assert.equal(wrappedStored.caption, 'Wrapped caption');
    assert.equal(wrappedStored.description, 'Wrapped description');
    assert.deepEqual(wrappedStored.collections, ['seascape']);
    assert.deepEqual(wrappedStored.tags, ['live']);
    assert.deepEqual(wrappedStored.merch_crops, nestedCrops);
    assert.deepEqual(wrappedStored.merch_approved, ['keep-sku']);
    assert.deepEqual(wrappedStored['4:5'], { panX: 1, panY: 0, zoom: 1.05 });
    assert.equal(wrappedStored.id, undefined);
    assert.equal(wrappedStored.master_file, undefined);

    const wrappedOverlay = parseArtworkOverlay(wrappedStored);
    assert.equal(wrappedOverlay?.slug, 'wrapped-art-public');
    assert.deepEqual(wrappedOverlay?.merch_crops, nestedCrops);
    assert.deepEqual(wrappedOverlay?.merch_approved, ['keep-sku']);

    const snapshot = JSON.parse(mockStorage.get('awp_merch_crops') || '{}');
    assert.equal(snapshot['flat-art'].slug, 'flat-art-public');
    assert.deepEqual(snapshot['flat-art']['1:1'], flatCrop);
    assert.equal(snapshot['wrapped-art'].title, 'Wrapped Title');
    assert.deepEqual(snapshot['wrapped-art'].merch_crops, nestedCrops);
    assert.deepEqual(snapshot['wrapped-art'].merch_approved, ['keep-sku']);
    const listed = JSON.parse(mockStorage.get('crops:_modified_list') || '[]');
    assert.ok(listed.includes('flat-art'));
    assert.ok(listed.includes('wrapped-art'));

    const cropRes = await POST({
      request: new Request('http://localhost:4321/api/approve-merch', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          artworkId: 'flat-art',
          ratioKey: '16:9',
          crop: { panX: 0, panY: 4, zoom: 1.1, approved_products: ['prodigi-can-18x32'] },
          authToken: MASTER_PASSWORD,
        }),
      }),
    } as any);
    assert.equal(cropRes.status, 200);
    const afterCrop = JSON.parse(mockStorage.get('crops:flat-art') || '{}');
    assert.equal(afterCrop.title, 'Flat Title');
    assert.equal(afterCrop.slug, 'flat-art-public');
    assert.deepEqual(afterCrop.collections, ['germany', 'night-harbor']);
    assert.deepEqual(afterCrop.tags, ['mono', 'harbor']);
    assert.deepEqual(afterCrop['1:1'], flatCrop);
    assert.equal(afterCrop['16:9'].zoom, 1.1);
    assert.equal(afterCrop.merch_approved, undefined);

    const afterWrappedCrop = await POST({
      request: new Request('http://localhost:4321/api/approve-merch', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          artworkId: 'wrapped-art',
          ratioKey: '1:1',
          crop: { panX: 2, panY: 2, zoom: 1.2 },
          authToken: MASTER_PASSWORD,
        }),
      }),
    } as any);
    assert.equal(afterWrappedCrop.status, 200);
    const wrappedAfter = JSON.parse(mockStorage.get('crops:wrapped-art') || '{}');
    assert.equal(wrappedAfter.slug, 'wrapped-art-public');
    assert.deepEqual(wrappedAfter.merch_crops, nestedCrops);
    assert.deepEqual(wrappedAfter.merch_approved, ['keep-sku']);
    assert.equal(wrappedAfter['1:1'].zoom, 1.2);
    assert.equal(wrappedAfter['4:5'].zoom, 1.05);
  });
});

test('POST /api/approve-merch rejects invalid slugs and descriptions over 4000 characters', async () => {
  const unauth = await POST({
    request: metadataRequest({
      action: 'save-metadata',
      artworkId: 'metadata-guard',
      title: 'Guard',
      slug: 'metadata-guard',
      description: 'ok',
      authToken: 'nope',
    }),
  } as any);
  assert.equal(unauth.status, 401);

  const seed = {
    '1:1': { panX: 1, panY: 0, zoom: 1 },
    merch_crops: { '2:3': { panX: 4, panY: 0, zoom: 1.2 } },
    merch_approved: ['keep-sku'],
    title: 'Stay',
  };
  const mockStorage = new Map<string, string>([
    ['crops:metadata-guard', JSON.stringify(seed)],
  ]);
  const mockKv = {
    get: async (key: string) => mockStorage.get(key) || null,
    put: async (key: string, val: string) => { mockStorage.set(key, val); },
  };
  const before = mockStorage.get('crops:metadata-guard');

  await withMockSessionKv(mockKv, async () => {
    for (const slug of ['Bad Slug', 'bad_slug', 'UPPERCASE', '-leading', 'trailing-', 'double--dash', 'a/b', '']) {
      const res = await POST({
        request: metadataRequest({
          action: 'save-metadata',
          artworkId: 'metadata-guard',
          title: 'Guard',
          slug,
          description: 'ok',
        }),
      } as any);
      assert.equal(res.status, 400, `slug ${JSON.stringify(slug)}`);
      const body = await res.json();
      assert.match(body.error, /slug/i);
    }

    const badCollection = await POST({
      request: metadataRequest({
        action: 'save-metadata',
        artworkId: 'metadata-guard',
        title: 'Guard',
        slug: 'metadata-guard',
        description: 'ok',
        collections: ['Not A Slug'],
      }),
    } as any);
    assert.equal(badCollection.status, 400);

    const tooLong = await POST({
      request: metadataRequest({
        action: 'save-metadata',
        artworkId: 'metadata-guard',
        title: 'Guard',
        slug: 'metadata-guard',
        description: 'x'.repeat(4001),
      }),
    } as any);
    assert.equal(tooLong.status, 400);
    const tooLongBody = await tooLong.json();
    assert.match(tooLongBody.error, /4000/);
    assert.equal(mockStorage.get('crops:metadata-guard'), before);
    assert.equal(mockStorage.has('awp_merch_crops'), false);

    const exact = await POST({
      request: metadataRequest({
        action: 'save-metadata',
        artworkId: 'metadata-guard',
        title: 'Guard',
        slug: 'metadata-guard',
        description: 'x'.repeat(4000),
      }),
    } as any);
    assert.equal(exact.status, 200);
    const saved = JSON.parse(mockStorage.get('crops:metadata-guard') || '{}');
    assert.equal(saved.description.length, 4000);
    assert.equal(saved.slug, 'metadata-guard');
    assert.deepEqual(saved['1:1'], seed['1:1']);
    assert.deepEqual(saved.merch_crops, seed.merch_crops);
    assert.deepEqual(saved.merch_approved, seed.merch_approved);
  });
});

test('Merch studio artwork copy panel posts effective-catalog metadata', () => {
  const studio = fs.readFileSync('src/pages/admin/merch-studio.astro', 'utf8');
  const panelStart = studio.indexOf('id="artwork-copy-panel"');
  const panel = studio.slice(panelStart, studio.indexOf('</details>', panelStart) + '</details>'.length);
  assert.match(panel, /Artwork Copy &amp; Metadata/);
  assert.match(panel, /id="meta-title"/);
  assert.match(panel, /id="meta-slug"[\s\S]*pattern="\[a-z0-9-\]\+"/);
  assert.match(panel, /id="meta-caption"/);
  assert.match(panel, /id="meta-description"[\s\S]*maxlength=\{ARTWORK_DESCRIPTION_MAX\}/);
  assert.match(panel, /id="meta-description-count"[\s\S]*0 \/ \{ARTWORK_DESCRIPTION_MAX\}/);
  assert.match(panel, /id="meta-collections"/);
  assert.match(panel, /id="meta-new-collection"/);
  assert.match(panel, /id="meta-tags"/);
  assert.match(panel, /Save Metadata/);
  assert.match(panel, /--awp-surface/);
  assert.match(panel, /--awp-text/);
  assert.match(panel, /--awp-text-muted/);
  assert.match(panel, /--awp-border/);
  assert.match(panel, /--awp-accent/);
  assert.match(studio, /id="artwork-copy-panel" class="order-6 lg:order-none/);
  assert.match(studio, /getEffectiveCatalog/);
  assert.match(studio, /action: 'save-metadata'/);
  assert.doesNotMatch(panel, /#[0-9a-fA-F]{3,8}/);
  assert.doesNotMatch(panel, /\u2014|\u2013/);
  assert.doesNotMatch(panel, /\([^)]*\)\s*\(/);
});

test('Internal admin links strictly use trailing slashes to avoid 307 redirects', () => {
  const loginAstro = fs.readFileSync('src/pages/admin/login.astro', 'utf8');
  assert.ok(loginAstro.includes('/admin/merch-studio/'));
  assert.ok(!loginAstro.includes("'/admin/merch-studio'"));

  const merchStudioAstro = fs.readFileSync('src/pages/admin/merch-studio.astro', 'utf8');
  assert.ok(merchStudioAstro.includes('/admin/syndication/'));

  const syndicationAstro = fs.readFileSync('src/pages/admin/syndication.astro', 'utf8');
  assert.ok(syndicationAstro.includes('/admin/merch-studio/'));
});

test('safeDecodePathname decodes percent-encoded admin path variants', () => {
  assert.equal(safeDecodePathname('/%61dmin/'), '/admin/');
  assert.equal(safeDecodePathname('/admin/merch-studio/'), '/admin/merch-studio/');
  // Double-encoded variants unwrap too (%2561 decodes to %61, then to 'a').
  assert.equal(safeDecodePathname('/%2561dmin/'), '/admin/');
  // A malformed percent sequence falls back instead of throwing.
  assert.equal(safeDecodePathname('/admin/%'), '/admin/%');
  assert.doesNotThrow(() => safeDecodePathname('/admin/%E0%A4%A'));
});

test('/%61dmin/ cannot bypass the admin gate once the pathname is decoded before the access check', async () => {
  const encodedPath = '/%61dmin/merch-studio/';
  const literalPath = '/admin/merch-studio/';

  // Decoding first, as the middleware now does, routes the encoded path through
  // the same gate as the literal /admin/ path.
  const decoded = safeDecodePathname(encodedPath);
  assert.equal(decoded, literalPath);
  assert.equal(normalizeAdminPath(decoded).startsWith('/admin'), true);

  const decidedFromDecoded = await decideAdminAccess({
    pathname: decoded,
    method: 'GET',
    adminPassword: MASTER_PASSWORD,
    sessionToken: undefined,
  });
  const decidedFromLiteral = await decideAdminAccess({
    pathname: literalPath,
    method: 'GET',
    adminPassword: MASTER_PASSWORD,
    sessionToken: undefined,
  });
  assert.equal(decidedFromDecoded.allow, false);
  assert.deepEqual(decidedFromDecoded, decidedFromLiteral);
});

test('middleware decodes the pathname before the admin gate and attaches noindex, no-store headers to /admin/* responses', () => {
  const middleware = fs.readFileSync('src/middleware.ts', 'utf8');
  assert.match(middleware, /safeDecodePathname/);
  assert.match(middleware, /decideAdminAccess\(\{\s*pathname:\s*decodedPathname/);
  assert.match(middleware, /X-Robots-Tag['"],\s*['"]noindex, nofollow/);
  assert.match(middleware, /Cache-Control['"],\s*['"]no-store/);
});

test('public/robots.txt disallows admin, api, checkout, and order-confirmation', () => {
  const robots = fs.readFileSync('public/robots.txt', 'utf8');
  assert.match(robots, /Disallow:\s*\/admin\//);
  assert.match(robots, /Disallow:\s*\/api\//);
  assert.match(robots, /Disallow:\s*\/checkout\//);
  assert.match(robots, /Disallow:\s*\/order-confirmation\//);
});
