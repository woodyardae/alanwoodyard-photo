import test from 'node:test';
import assert from 'node:assert/strict';
import { createHmac } from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import {
  DIGITAL_SKU_TABLE,
  digitalCatalogError,
  listDigitalProducts,
  validateStripeDigitalPrice,
} from '../src/lib/checkout-catalog';
import {
  buildStripeSessionParams,
  createEmbeddedCheckoutSession,
  prepareCheckoutCart,
  type CheckoutCartItem,
  type CheckoutStripeClient,
  type PricingMatrixEntry,
} from '../src/lib/create-checkout-session';
import {
  buildDigitalDownloadMessage,
  mintDownloadToken,
  openDigitalDownload,
  verifyDownloadToken,
} from '../src/lib/digital-fulfillment';
import { routeOrder, type FulfillmentOrder, type OrderItem } from '../src/lib/fulfillment';
import { clearDispatchReceipts } from '../src/lib/dispatch-ledger';
import { handleStripeWebhook } from '../src/lib/handle-stripe-webhook';
import {
  catalogTextIssues,
  inspectZipArchive,
  requiredArchiveMembers,
  stripeCliCommands,
  writeStoredZip,
} from '../scripts/stage-digital-packs';
import pricingMatrix from '../src/content/pricing-matrix.json';

const matrix = pricingMatrix as Record<string, PricingMatrixEntry>;
const origin = 'https://alanwoodyard.photo';
const masters = 'https://masters.example.test';
const secret = 'digital-download-secret-test';
const repoRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');

function digitalItem(sku: string, price: number, id = sku): CheckoutCartItem {
  return {
    id,
    sku,
    artworkId: 'presets',
    artworkTitle: 'Client title',
    variantTitle: 'Client variant',
    price,
    quantity: 1,
    provider: 'prodigi',
    packagingType: 'download',
  };
}

function printItem(): CheckoutCartItem {
  return {
    id: 'vertigo-print',
    sku: 'prodigi:rag-16x24',
    artworkId: 'vertigo',
    artworkTitle: 'Vertigo',
    variantTitle: '16x24 Fine-Art Print',
    price: 195,
    quantity: 1,
    provider: 'printify',
    packagingType: 'rigid_tube',
  };
}

function sign(body: string, webhookSecret: string): string {
  const timestamp = Math.floor(Date.now() / 1000);
  const digest = createHmac('sha256', webhookSecret).update(`${timestamp}.${body}`).digest('hex');
  return `t=${timestamp},v1=${digest}`;
}

test('digital catalog cents, archives, and price env bindings match the server table', () => {
  assert.equal(digitalCatalogError(), null);
  const products = listDigitalProducts();
  assert.deepEqual(
    products.map((product) => product.sku),
    ['aw-signature-desktop-xmp-v1', 'aw-signature-complete-bundle-v1', 'aw-monochrome-grain-kit-v1']
  );
  assert.equal(products[0].unitAmountCents, 2400);
  assert.equal(products[0].archiveName, 'AW_Signature_Desktop_XMP_v1.zip');
  assert.equal(products[0].priceEnv, 'STRIPE_PRICE_SIGNATURE_DESKTOP');
  assert.equal(products[0].layout.dng.length, 0);
  assert.equal(products[1].unitAmountCents, 3900);
  assert.equal(products[1].archiveName, 'AW_Signature_Complete_Bundle_v1.zip');
  assert.equal(products[1].priceEnv, 'STRIPE_PRICE_SIGNATURE_COMPLETE');
  assert.equal(products[1].layout.dngSlot, 'mobile_reference_dng');
  assert.equal(products[1].layout.xmp.length, 10);
  assert.equal(products[2].unitAmountCents, 1200);
  assert.equal(products[2].bumpUnitAmountCents, 1200);
  assert.equal(products[2].offer, 'addon');
  assert.equal(products[2].priceEnv, 'STRIPE_PRICE_MONOCHROME_KIT');
  assert.equal(DIGITAL_SKU_TABLE['aw-monochrome-grain-kit-v1'].unitAmountCents, 1200);
  for (const product of products) {
    assert.equal(product.requiresShipping, false);
    assert.equal(product.attribution, 'Alan Woodyard');
    assert.match(product.title, /^Alan Woodyard/);
  }
  const catalogText = fs.readFileSync(path.join(repoRoot, 'src', 'data', 'digital-products.json'), 'utf8');
  assert.deepEqual(catalogTextIssues(catalogText), []);
});

test('preset checkout uses catalog cents and turns shipping off for a digital-only cart', () => {
  const tampered = prepareCheckoutCart([digitalItem('aw-signature-desktop-xmp-v1', 1)], matrix, origin);
  assert.equal(tampered.ok, false);
  if (!tampered.ok) assert.match(tampered.error, /24\.00 USD/);

  const desktop = prepareCheckoutCart([digitalItem('aw-signature-desktop-xmp-v1', 24)], matrix, origin);
  assert.equal(desktop.ok, true);
  if (!desktop.ok) return;
  assert.equal(desktop.requiresShipping, false);
  assert.equal(desktop.orderItems.length, 0);
  assert.equal(desktop.digitalLines[0].unitAmountCents, 2400);
  assert.equal(desktop.digitalLines[0].requiresShipping, false);
  assert.equal(desktop.digitalLines[0].title.startsWith('Alan Woodyard'), true);
  assert.equal(desktop.digitalLines[0].productMetadata.requires_shipping, 'false');
  assert.equal(desktop.digitalLines[0].productMetadata.provider, undefined);

  const bumped = prepareCheckoutCart(
    [digitalItem('aw-signature-complete-bundle-v1', 39, 'bundle'), digitalItem('aw-monochrome-grain-kit-v1', 12, 'bump')],
    matrix,
    origin
  );
  assert.equal(bumped.ok, true);
  if (!bumped.ok) return;
  assert.deepEqual(
    bumped.digitalLines.map((line) => line.unitAmountCents),
    [3900, 1200]
  );
  const digitalParams = buildStripeSessionParams(bumped, { origin });
  assert.equal(digitalParams.shipping_address_collection, undefined);
  assert.equal(digitalParams.metadata?.requires_shipping, 'false');
  assert.equal(digitalParams.metadata?.fulfillment, 'digital');
  assert.equal(digitalParams.line_items?.[0].price_data?.unit_amount, 3900);
  assert.equal(digitalParams.line_items?.[1].price_data?.unit_amount, 1200);

  const print = prepareCheckoutCart([printItem()], matrix, origin, { printMastersBaseUrl: masters });
  assert.equal(print.ok, true);
  if (!print.ok) return;
  const printParams = buildStripeSessionParams(print, { origin });
  assert.deepEqual(printParams.shipping_address_collection?.allowed_countries, ['US']);

  const mixed = prepareCheckoutCart(
    [printItem(), digitalItem('aw-monochrome-grain-kit-v1', 12, 'bump')],
    matrix,
    origin,
    { printMastersBaseUrl: masters }
  );
  assert.equal(mixed.ok, true);
  if (!mixed.ok) return;
  assert.equal(mixed.requiresShipping, true);
  const mixedParams = buildStripeSessionParams(mixed, { origin });
  assert.deepEqual(mixedParams.shipping_address_collection?.allowed_countries, ['US']);
  assert.equal(mixedParams.metadata?.fulfillment, 'mixed');
});

test('configured Stripe Price ids are rejected unless the Price amount matches the catalog', async () => {
  const priceId = 'price_desktop_test';
  const items = [digitalItem('aw-signature-desktop-xmp-v1', 24)];
  let created = false;
  const client = (unitAmount: number): CheckoutStripeClient => ({
    prices: {
      retrieve: async () => ({ id: priceId, unit_amount: unitAmount, currency: 'usd' }),
    },
    checkout: {
      sessions: {
        create: async (params) => {
          created = true;
          assert.equal(params.line_items?.[0]?.price, priceId);
          assert.equal(params.line_items?.[0]?.price_data, undefined);
          assert.equal(params.shipping_address_collection, undefined);
          return { client_secret: 'cs_test_secret' };
        },
      },
    },
  });

  const mismatch = await createEmbeddedCheckoutSession({
    items,
    origin,
    stripeSecretKey: 'sk_test_live_shape',
    stripePublishableKey: 'pk_test_live_shape',
    pricingMatrix: matrix,
    digitalPriceIds: { 'aw-signature-desktop-xmp-v1': priceId },
    stripeClient: client(1000),
  });
  assert.equal(mismatch.status, 400);
  assert.match(String(mismatch.body.error), /2400 cents/);

  const matched = await createEmbeddedCheckoutSession({
    items,
    origin,
    stripeSecretKey: 'sk_test_live_shape',
    stripePublishableKey: 'pk_test_live_shape',
    pricingMatrix: matrix,
    digitalPriceIds: { 'aw-signature-desktop-xmp-v1': priceId },
    stripeClient: client(2400),
  });
  assert.equal(matched.status, 200);
  assert.equal(created, true);
  assert.equal(validateStripeDigitalPrice('aw-signature-desktop-xmp-v1', { id: priceId, unit_amount: 2400, currency: 'usd' }, priceId).ok, true);
  assert.equal(validateStripeDigitalPrice('aw-signature-desktop-xmp-v1', { id: priceId, unit_amount: 2401, currency: 'usd' }, priceId).ok, false);
});

test('routeOrder does not call prodigi, printify, or gooten when the order is digital only', async () => {
  const item: OrderItem = {
    id: 'print-1',
    sku: 'prodigi:rag-16x24',
    artworkId: 'vertigo',
    artworkTitle: 'Vertigo',
    substrate: 'hahnemuhle-rag',
    size: '16x24',
    quantity: 1,
    unitPriceCents: 19500,
    lab: 'prodigi',
    supplierSku: 'prodigi:GLOBAL-FAP-16x24',
    printAssetUrl: `${masters}/masters/vertigo/2-3.tif`,
  };
  const order: FulfillmentOrder = {
    sessionId: 'cs_test_digital_skip',
    orderNumber: 'AWP-DIGITAL',
    recipient: {
      name: 'Alan Collector',
      email: 'collector@example.com',
      address1: '400 Congress Ave',
      city: 'Austin',
      state: 'TX',
      postalCode: '78701',
      countryCode: 'US',
    },
    items: [item, { ...item, id: 'print-2', lab: 'printify', supplierSku: 'printify:x' }, { ...item, id: 'print-3', lab: 'gooten', supplierSku: 'gooten:x' }],
    currency: 'USD',
  };
  let calls = 0;
  const previous = globalThis.fetch;
  globalThis.fetch = async () => {
    calls += 1;
    return new Response('lab', { status: 500 });
  };
  try {
    const result = await routeOrder(
      order,
      { PRODIGI_API_KEY: 'test', PRINTIFY_API_TOKEN: 'test', PRINTIFY_SHOP_ID: '1', GOOTEN_RECIPE_ID: 'test' },
      { digitalOnly: true }
    );
    assert.equal(result.success, true);
    assert.equal(result.totalParcels, 0);
    assert.equal(calls, 0);
  } finally {
    globalThis.fetch = previous;
  }
});

test('paid digital webhook mints an expiring download link and skips print labs', async () => {
  clearDispatchReceipts();
  const prepared = prepareCheckoutCart(
    [digitalItem('aw-signature-desktop-xmp-v1', 24), digitalItem('aw-monochrome-grain-kit-v1', 12, 'bump')],
    matrix,
    origin
  );
  assert.equal(prepared.ok, true);
  if (!prepared.ok) return;
  const params = buildStripeSessionParams(prepared, { origin });
  const event = {
    type: 'checkout.session.completed',
    data: {
      object: {
        id: 'cs_test_digital_order',
        payment_status: 'paid',
        currency: 'usd',
        amount_subtotal: 3600,
        amount_total: 3600,
        metadata: params.metadata,
        customer_details: { name: 'Alan Collector', email: 'collector@example.com' },
      },
    },
  };
  const raw = JSON.stringify(event);
  const calls: { url: string; body: string }[] = [];
  const previous = globalThis.fetch;
  globalThis.fetch = async (input: RequestInfo | URL, init?: RequestInit) => {
    const url = String(input);
    const body = typeof init?.body === 'string' ? init.body : '';
    calls.push({ url, body });
    if (url.includes('/line_items')) {
      return new Response(
        JSON.stringify({
          data: prepared.digitalLines.map((line) => ({
            quantity: line.quantity,
            currency: 'usd',
            price: {
              unit_amount: line.unitAmountCents,
              currency: 'usd',
              product: { name: line.title, metadata: line.productMetadata },
            },
          })),
        }),
        { status: 200 }
      );
    }
    if (url.includes('api.resend.com') || url.includes('api.telegram.org')) {
      return new Response(JSON.stringify({ id: 'ok' }), { status: 200 });
    }
    return new Response('unexpected', { status: 500 });
  };

  try {
    const result = await handleStripeWebhook(
      new Request(`${origin}/api/stripe-webhook`, {
        method: 'POST',
        headers: { 'stripe-signature': sign(raw, 'whsec_test') },
        body: raw,
      }),
      {
        STRIPE_SECRET_KEY: 'sk_test_live_shape',
        STRIPE_WEBHOOK_SECRET: 'whsec_test',
        DIGITAL_DOWNLOAD_SECRET: secret,
        RESEND_API_KEY: 're_test_key',
        TELEGRAM_BOT_TOKEN: '123456:test-token',
        TELEGRAM_CHAT_ID: '4242',
        PRODIGI_API_KEY: 'should-not-be-used',
        PRINTIFY_API_TOKEN: 'should-not-be-used',
        GOOTEN_RECIPE_ID: 'should-not-be-used',
        pricingMatrix: matrix,
        PUBLIC_SITE_ORIGIN: origin,
      }
    );
    assert.equal(result.status, 200);
    assert.equal(result.body.routed, true);
    assert.equal(result.body.digital, true);
    const urls = calls.map((call) => call.url).join('\n');
    assert.match(urls, /api\.resend\.com/);
    assert.match(urls, /api\.telegram\.org/);
    assert.doesNotMatch(urls, /prodigi|printify|gooten|printful|gelato/i);
    const email = calls.find((call) => call.url.includes('api.resend.com'));
    const telegram = calls.find((call) => call.url.includes('api.telegram.org'));
    assert.ok(email);
    assert.ok(telegram);
    const emailBody = JSON.parse(email.body) as { subject: string; text: string; from: string };
    assert.match(emailBody.subject, /Alan Woodyard/);
    assert.match(emailBody.text, /Alan Woodyard/);
    assert.match(emailBody.from, /Alan Woodyard/);
    assert.equal(emailBody.text.includes('\u2014'), false);
    assert.doesNotMatch(emailBody.text, /seewhatsticks|meridian/i);
    assert.doesNotMatch(telegram.body, /\/api\/download\//);
    const link = emailBody.text.match(/https:\/\/alanwoodyard\.photo\/api\/download\/([^\s?]+)\?sku=([^\s]+)/);
    assert.ok(link);
    const verified = await verifyDownloadToken(link[1], secret);
    assert.equal(verified.ok, true);
    if (verified.ok) {
      assert.deepEqual(verified.payload.skus, ['aw-monochrome-grain-kit-v1', 'aw-signature-desktop-xmp-v1']);
      assert.equal(verified.payload.orderId, 'cs_test_digital_order');
    }
  } finally {
    globalThis.fetch = previous;
  }
});

test('download tokens expire, reject a bad signature, and stream the catalog zip', async () => {
  const minted = await mintDownloadToken({
    orderId: 'cs_test_download',
    skus: ['aw-signature-complete-bundle-v1'],
    secret,
    nowSeconds: 1_700_000_000,
  });
  assert.ok(!('error' in minted));
  if ('error' in minted) return;
  const fresh = await verifyDownloadToken(minted.token, secret, minted.payload.exp - 1);
  assert.equal(fresh.ok, true);
  const expired = await verifyDownloadToken(minted.token, secret, minted.payload.exp);
  assert.equal(expired.ok, false);
  if (!expired.ok) assert.equal(expired.status, 410);

  const [encoded, signature] = minted.token.split('.');
  const flipped = `${encoded}.${signature.slice(0, -1)}${signature.endsWith('a') ? 'b' : 'a'}`;
  const bad = await verifyDownloadToken(flipped, secret, minted.payload.exp - 1);
  assert.equal(bad.ok, false);
  if (!bad.ok) assert.equal(bad.status, 403);

  const zip = writeStoredZip([{ name: 'AW_Signature_Complete_Bundle_v1/README.txt', data: Uint8Array.from([7, 7, 7]) }]);
  const streamed = await openDigitalDownload({
    token: minted.token,
    secret,
    nowSeconds: minted.payload.exp - 1,
    bucket: {
      get: async (key) => {
        assert.equal(key, 'AW_Signature_Complete_Bundle_v1.zip');
        return { arrayBuffer: async () => zip.buffer.slice(zip.byteOffset, zip.byteOffset + zip.byteLength) };
      },
    },
  });
  assert.equal(streamed.status, 200);
  assert.match(streamed.headers['Content-Disposition'], /AW_Signature_Complete_Bundle_v1\.zip/);
  const bytes = new Uint8Array(await new Response(streamed.body).arrayBuffer());
  assert.equal(bytes.byteLength, zip.byteLength);

  const wrongSku = await openDigitalDownload({
    token: minted.token,
    sku: 'aw-signature-desktop-xmp-v1',
    secret,
    nowSeconds: minted.payload.exp - 1,
  });
  assert.equal(wrongSku.status, 403);

  let b2Url = '';
  const fallback = await openDigitalDownload({
    token: minted.token,
    secret,
    nowSeconds: minted.payload.exp - 1,
    bucket: { get: async () => null },
    b2BaseUrl: 'https://b2.example.test/file/alanwoodyard',
    b2SigningKey: secret,
    fetchImpl: async (input) => {
      b2Url = String(input);
      return new Response(Uint8Array.from([4, 5, 6]), { status: 200, headers: { 'content-length': '3' } });
    },
  });
  assert.equal(fallback.status, 200);
  assert.match(b2Url, /^https:\/\/b2\.example\.test\/file\/alanwoodyard\/AW_Signature_Complete_Bundle_v1\.zip\?exp=\d+&sig=/);
  const fallbackBytes = new Uint8Array(await new Response(fallback.body).arrayBuffer());
  assert.deepEqual([...fallbackBytes], [4, 5, 6]);

  const message = buildDigitalDownloadMessage({
    orderId: 'cs_test_download',
    links: [{ title: 'Alan Woodyard Signature Complete Bundle', url: 'https://alanwoodyard.photo/api/download/token?sku=aw-signature-complete-bundle-v1' }],
    expiresAt: '2026-12-19T18:00:00.000Z',
  });
  assert.equal(message.text.includes('\u2014'), false);
  assert.doesNotMatch(`${message.subject}\n${message.text}`, /seewhatsticks|meridian/i);
});

test('pack staging flags missing DNG files and prints the three Stripe price commands', () => {
  const products = listDigitalProducts();
  const desktop = products[0];
  const complete = products[1];
  const desktopZip = writeStoredZip(
    requiredArchiveMembers(desktop).map((name) => ({ name, data: Uint8Array.from([1]) }))
  );
  const desktopReport = inspectZipArchive(desktopZip, desktop);
  assert.equal(desktopReport.ok, true);
  assert.equal(desktopReport.lightroomQaPending, false);

  const completeNames = requiredArchiveMembers(complete);
  const completeZip = writeStoredZip(completeNames.map((name) => ({ name, data: Uint8Array.from([2]) })));
  const pending = inspectZipArchive(completeZip, complete);
  assert.equal(pending.ok, true);
  assert.equal(pending.lightroomQaPending, true);
  assert.equal(pending.missingDng.length, 10);
  assert.match(pending.missingDng.join(','), /01_Coastal_Daylight\.dng/);

  const broken = writeStoredZip(
    completeNames.filter((name) => !name.endsWith('.xmp')).map((name) => ({ name, data: Uint8Array.from([3]) }))
  );
  const failed = inspectZipArchive(broken, complete);
  assert.equal(failed.ok, false);
  assert.match(failed.errors.join('\n'), /presets\/01_Coastal_Daylight\.xmp/);

  const commands = stripeCliCommands(products);
  assert.match(commands, /unit_amount=2400/);
  assert.match(commands, /unit_amount=3900/);
  assert.match(commands, /unit_amount=1200/);
  assert.match(commands, /STRIPE_PRICE_SIGNATURE_DESKTOP/);
  assert.match(commands, /STRIPE_PRICE_SIGNATURE_COMPLETE/);
  assert.match(commands, /STRIPE_PRICE_MONOCHROME_KIT/);
  assert.match(commands, /shippable=false/);
  assert.match(commands, /metadata\[requires_shipping\]=false/);
  assert.match(commands, /Alan Woodyard/);
  assert.doesNotMatch(commands, /seewhatsticks|meridian/i);
  assert.equal(commands.includes('\u2014'), false);
});
