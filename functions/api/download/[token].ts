import { openDigitalDownload, type DigitalAssetBucket } from '../../../src/lib/digital-fulfillment';

interface Env {
  DIGITAL_DOWNLOAD_SECRET?: string;
  DIGITAL_ASSETS_BUCKET?: DigitalAssetBucket;
  B2_DOWNLOAD_BASE_URL?: string;
  B2_DOWNLOAD_SIGNING_KEY?: string;
}

/** Pages Function twin of src/pages/api/download/[token].ts. */
export async function onRequestGet(context: { request: Request; params: { token?: string }; env: Env }) {
  const sku = new URL(context.request.url).searchParams.get('sku') || undefined;
  const result = await openDigitalDownload({
    token: context.params.token || '',
    sku,
    secret: context.env.DIGITAL_DOWNLOAD_SECRET,
    bucket: context.env.DIGITAL_ASSETS_BUCKET,
    b2BaseUrl: context.env.B2_DOWNLOAD_BASE_URL,
    b2SigningKey: context.env.B2_DOWNLOAD_SIGNING_KEY,
  });
  return new Response(result.body, { status: result.status, headers: result.headers });
}
