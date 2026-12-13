/**
 * Cloudflare Pages Function: Stripe webhook listener.
 * Fail-closed signature verification via handleStripeWebhook (missing/invalid
 * stripe-signature → HTTP 400). Do not restore the legacy soft-open pattern of
 * only verifying when both secret and signature are present.
 */

import pricingMatrix from '../../src/content/pricing-matrix.json';
import { checkoutArtworkState } from '../../src/lib/artwork-overlay';
import type { PricingMatrixEntry } from '../../src/lib/checkout-catalog';
import { handleStripeWebhook, type StripeWebhookEnv } from '../../src/lib/handle-stripe-webhook';

export async function onRequestPost(context: { request: Request; env: StripeWebhookEnv }) {
  try {
    const artworkState = await checkoutArtworkState({ SESSION: context.env.SESSION });
    const result = await handleStripeWebhook(context.request, {
      STRIPE_SECRET_KEY: context.env.STRIPE_SECRET_KEY,
      STRIPE_WEBHOOK_SECRET: context.env.STRIPE_WEBHOOK_SECRET,
      PRODIGI_API_KEY: context.env.PRODIGI_API_KEY,
      PRINTIFY_API_TOKEN: context.env.PRINTIFY_API_TOKEN,
      PRINTIFY_SHOP_ID: context.env.PRINTIFY_SHOP_ID,
      PRINTFUL_API_TOKEN: context.env.PRINTFUL_API_TOKEN,
      PRINTFUL_STORE_ID: context.env.PRINTFUL_STORE_ID,
      GELATO_API_KEY: context.env.GELATO_API_KEY,
      GOOTEN_RECIPE_ID: context.env.GOOTEN_RECIPE_ID,
      PRINT_MASTERS_BASE_URL: context.env.PRINT_MASTERS_BASE_URL,
      PRINT_MASTERS_EXTENSION: context.env.PRINT_MASTERS_EXTENSION,
      ALLOW_CLEAN_PREVIEW_ASSETS: context.env.ALLOW_CLEAN_PREVIEW_ASSETS,
      TELEGRAM_BOT_TOKEN: context.env.TELEGRAM_BOT_TOKEN,
      TELEGRAM_CHAT_ID: context.env.TELEGRAM_CHAT_ID,
      RESEND_API_KEY: context.env.RESEND_API_KEY,
      RESEND_FROM_EMAIL: context.env.RESEND_FROM_EMAIL,
      DIGITAL_DOWNLOAD_SECRET: context.env.DIGITAL_DOWNLOAD_SECRET,
      PUBLIC_SITE_ORIGIN: context.env.PUBLIC_SITE_ORIGIN,
      STRIPE_PRICE_SIGNATURE_DESKTOP: context.env.STRIPE_PRICE_SIGNATURE_DESKTOP,
      STRIPE_PRICE_SIGNATURE_COMPLETE: context.env.STRIPE_PRICE_SIGNATURE_COMPLETE,
      STRIPE_PRICE_MONOCHROME_KIT: context.env.STRIPE_PRICE_MONOCHROME_KIT,
      pricingMatrix: pricingMatrix as Record<string, PricingMatrixEntry>,
      SESSION: context.env.SESSION,
      artworkCrops: artworkState.artworkCrops,
      canonicalArtworkIds: artworkState.canonicalArtworkIds,
      publishedSlugs: artworkState.publishedSlugs,
      // Never pass ALLOW_MOCK_DISPATCH from production webhook path.
    });

    return new Response(JSON.stringify(result.body), {
      status: result.status,
      headers: { 'Content-Type': 'application/json' },
    });
  } catch (err: unknown) {
    const message = err instanceof Error ? err.message : 'Webhook error';
    return new Response(JSON.stringify({ error: message }), {
      status: 500,
      headers: { 'Content-Type': 'application/json' },
    });
  }
}
