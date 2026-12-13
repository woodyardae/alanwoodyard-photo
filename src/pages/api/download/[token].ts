import type { APIRoute } from 'astro';
// @ts-ignore
import { env } from 'cloudflare:workers';
import { openDigitalDownload, type DigitalAssetBucket } from '../../../lib/digital-fulfillment';

export const prerender = false;

function readEnv(key: string): string | undefined {
  return (
    (env as Record<string, string | undefined>)?.[key] ||
    (import.meta.env as Record<string, string | undefined>)?.[key] ||
    process.env[key]
  );
}

/** Verify an HMAC download token and stream the Alan Woodyard preset zip. */
export const GET: APIRoute = async ({ params, request }) => {
  const sku = new URL(request.url).searchParams.get('sku') || undefined;
  const bucket = (env as { DIGITAL_ASSETS_BUCKET?: DigitalAssetBucket } | undefined)?.DIGITAL_ASSETS_BUCKET;
  const result = await openDigitalDownload({
    token: params.token || '',
    sku,
    secret: readEnv('DIGITAL_DOWNLOAD_SECRET'),
    bucket,
    b2BaseUrl: readEnv('B2_DOWNLOAD_BASE_URL'),
    b2SigningKey: readEnv('B2_DOWNLOAD_SIGNING_KEY'),
  });
  return new Response(result.body, { status: result.status, headers: result.headers });
};
