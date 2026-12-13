/**
 * Alan Woodyard preset delivery.
 * Download tokens are HMAC-SHA256 over the order id, SKU list, and expiry.
 * The archive name always comes from the server catalog, never from the token.
 */

import { lookupDigitalSku, type DigitalProduct } from './checkout-catalog';

export const DIGITAL_DOWNLOAD_TTL_SECONDS = 7 * 24 * 60 * 60;
const MIN_DOWNLOAD_SECRET_LENGTH = 16;

export interface DownloadTokenPayload {
  orderId: string;
  skus: string[];
  exp: number;
}

export interface DigitalAssetObject {
  body?: ReadableStream<Uint8Array> | null;
  arrayBuffer?: () => Promise<ArrayBuffer>;
  size?: number;
}

export interface DigitalAssetBucket {
  get(key: string): Promise<DigitalAssetObject | null>;
}

export interface OpenDigitalDownloadInput {
  token: string;
  sku?: string;
  secret?: string;
  nowSeconds?: number;
  bucket?: DigitalAssetBucket | null;
  b2BaseUrl?: string;
  b2SigningKey?: string;
  fetchImpl?: typeof fetch;
}

export interface OpenDigitalDownloadResult {
  status: number;
  headers: Record<string, string>;
  body: BodyInit | null;
}

function utf8(value: string): Uint8Array {
  return new TextEncoder().encode(value);
}

/** Copy into a fresh ArrayBuffer so Web Crypto accepts the view. */
function bufferSource(bytes: Uint8Array): ArrayBuffer {
  const copy = new ArrayBuffer(bytes.byteLength);
  new Uint8Array(copy).set(bytes);
  return copy;
}

export function bytesToBase64Url(bytes: Uint8Array): string {
  let binary = '';
  for (const byte of bytes) binary += String.fromCharCode(byte);
  return btoa(binary).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/g, '');
}

export function base64UrlToBytes(value: string): Uint8Array | null {
  const padded = value.replace(/-/g, '+').replace(/_/g, '/');
  const pad = padded.length % 4 === 0 ? '' : '='.repeat(4 - (padded.length % 4));
  try {
    const binary = atob(padded + pad);
    const bytes = new Uint8Array(binary.length);
    for (let i = 0; i < binary.length; i++) bytes[i] = binary.charCodeAt(i);
    return bytes;
  } catch {
    return null;
  }
}

function timingSafeEqual(left: Uint8Array, right: Uint8Array): boolean {
  if (left.length !== right.length) return false;
  let diff = 0;
  for (let i = 0; i < left.length; i++) diff |= left[i] ^ right[i];
  return diff === 0;
}

async function hmacSha256(secret: string, message: string): Promise<Uint8Array> {
  const key = await crypto.subtle.importKey(
    'raw',
    bufferSource(utf8(secret)),
    { name: 'HMAC', hash: 'SHA-256' },
    false,
    ['sign']
  );
  const signature = await crypto.subtle.sign('HMAC', key, bufferSource(utf8(message)));
  return new Uint8Array(signature);
}

export function canonicalDownloadPayload(payload: DownloadTokenPayload): string {
  const skus = [...payload.skus].map((sku) => sku.trim()).filter(Boolean).sort();
  return JSON.stringify({ exp: payload.exp, orderId: payload.orderId, skus });
}

export function downloadSecretError(secret: string | undefined): string | null {
  const value = (secret || '').trim();
  if (!value || value.length < MIN_DOWNLOAD_SECRET_LENGTH || value.toLowerCase().includes('placeholder')) {
    return 'DIGITAL_DOWNLOAD_SECRET is not configured';
  }
  return null;
}

export async function mintDownloadToken(
  input: { orderId: string; skus: string[]; secret: string; nowSeconds?: number; ttlSeconds?: number }
): Promise<{ token: string; payload: DownloadTokenPayload } | { error: string }> {
  const secretError = downloadSecretError(input.secret);
  if (secretError) return { error: secretError };
  const orderId = (input.orderId || '').trim();
  if (!orderId || orderId.length > 200) return { error: 'Download token order id is invalid' };
  const skus = [...new Set(input.skus.map((sku) => sku.trim()).filter(Boolean))].sort();
  if (skus.length === 0) return { error: 'Download token SKU list is empty' };
  for (const sku of skus) {
    const found = lookupDigitalSku(sku);
    if (!found.ok) return { error: found.error };
  }
  const nowSeconds = input.nowSeconds ?? Math.floor(Date.now() / 1000);
  const ttl = input.ttlSeconds ?? DIGITAL_DOWNLOAD_TTL_SECONDS;
  if (!Number.isInteger(ttl) || ttl < 60 || ttl > 30 * 24 * 60 * 60) {
    return { error: 'Download token lifetime is invalid' };
  }
  const payload: DownloadTokenPayload = { orderId, skus, exp: nowSeconds + ttl };
  const encoded = bytesToBase64Url(utf8(canonicalDownloadPayload(payload)));
  const signature = await hmacSha256(input.secret.trim(), encoded);
  return { token: `${encoded}.${bytesToBase64Url(signature)}`, payload };
}

export async function verifyDownloadToken(
  token: string,
  secret: string,
  nowSeconds = Math.floor(Date.now() / 1000)
): Promise<{ ok: true; payload: DownloadTokenPayload } | { ok: false; status: number; error: string }> {
  const secretError = downloadSecretError(secret);
  if (secretError) return { ok: false, status: 503, error: secretError };
  const trimmed = (token || '').trim();
  const dot = trimmed.indexOf('.');
  if (dot <= 0 || dot !== trimmed.lastIndexOf('.')) {
    return { ok: false, status: 403, error: 'Download token is invalid' };
  }
  const encoded = trimmed.slice(0, dot);
  const presented = base64UrlToBytes(trimmed.slice(dot + 1));
  if (!presented) return { ok: false, status: 403, error: 'Download token is invalid' };
  const expected = await hmacSha256(secret.trim(), encoded);
  if (!timingSafeEqual(expected, presented)) {
    return { ok: false, status: 403, error: 'Download token is invalid' };
  }
  const payloadBytes = base64UrlToBytes(encoded);
  if (!payloadBytes) return { ok: false, status: 403, error: 'Download token is invalid' };
  let parsed: { exp?: unknown; orderId?: unknown; skus?: unknown };
  try {
    parsed = JSON.parse(new TextDecoder().decode(payloadBytes)) as typeof parsed;
  } catch {
    return { ok: false, status: 403, error: 'Download token is invalid' };
  }
  const orderId = typeof parsed.orderId === 'string' ? parsed.orderId.trim() : '';
  const exp = parsed.exp;
  const skus = Array.isArray(parsed.skus) ? parsed.skus.filter((sku): sku is string => typeof sku === 'string') : [];
  if (!orderId || typeof exp !== 'number' || !Number.isInteger(exp) || skus.length === 0) {
    return { ok: false, status: 403, error: 'Download token is invalid' };
  }
  if (canonicalDownloadPayload({ orderId, skus, exp }) !== new TextDecoder().decode(payloadBytes)) {
    return { ok: false, status: 403, error: 'Download token is invalid' };
  }
  if (nowSeconds >= exp) return { ok: false, status: 410, error: 'Download token is expired' };
  for (const sku of skus) {
    const found = lookupDigitalSku(sku);
    if (!found.ok) return { ok: false, status: 403, error: 'Download token SKU is not in the catalog' };
  }
  return { ok: true, payload: { orderId, skus: [...skus].sort(), exp } };
}

export function buildDigitalDownloadMessage(input: {
  orderId: string;
  links: { title: string; url: string }[];
  expiresAt: string;
}): { subject: string; text: string } {
  const lines = [
    'Your Alan Woodyard preset download is ready.',
    '',
    `Order: ${input.orderId}`,
    '',
  ];
  for (const link of input.links) {
    lines.push(link.title, link.url, '');
  }
  lines.push(`These links stop working at ${input.expiresAt}.`, '', 'Alan Woodyard', '');
  return {
    subject: 'Your Alan Woodyard preset download',
    text: lines.join('\n'),
  };
}

export function digitalDownloadLinks(input: {
  origin: string;
  token: string;
  products: DigitalProduct[];
}): { title: string; url: string; sku: string }[] {
  const origin = input.origin.replace(/\/+$/, '');
  return input.products.map((product) => ({
    sku: product.sku,
    title: product.title,
    url: `${origin}/api/download/${input.token}?sku=${encodeURIComponent(product.sku)}`,
  }));
}

export async function signedB2DownloadUrl(
  archiveName: string,
  baseUrl: string,
  signingKey: string,
  exp: number
): Promise<string | null> {
  let parsed: URL;
  try {
    parsed = new URL(baseUrl);
  } catch {
    return null;
  }
  if (parsed.protocol !== 'https:' || parsed.username || parsed.password) return null;
  const signature = bytesToBase64Url(await hmacSha256(signingKey, `${archiveName}\n${exp}`));
  const prefix = parsed.toString().replace(/\/+$/, '');
  return `${prefix}/${encodeURIComponent(archiveName)}?exp=${exp}&sig=${signature}`;
}

function attachmentHeaders(archiveName: string, size?: number): Record<string, string> {
  const headers: Record<string, string> = {
    'Content-Type': 'application/zip',
    'Content-Disposition': `attachment; filename="${archiveName}"`,
    'Cache-Control': 'private, no-store',
    'X-Content-Type-Options': 'nosniff',
  };
  if (typeof size === 'number' && Number.isFinite(size) && size >= 0) {
    headers['Content-Length'] = String(size);
  }
  return headers;
}

function jsonError(status: number, error: string): OpenDigitalDownloadResult {
  return {
    status,
    headers: { 'Content-Type': 'application/json', 'Cache-Control': 'private, no-store' },
    body: JSON.stringify({ error }),
  };
}

export async function openDigitalDownload(input: OpenDigitalDownloadInput): Promise<OpenDigitalDownloadResult> {
  const verified = await verifyDownloadToken(input.token, input.secret || '', input.nowSeconds);
  if (!verified.ok) return jsonError(verified.status, verified.error);

  const requested = (input.sku || '').trim();
  const sku = requested || (verified.payload.skus.length === 1 ? verified.payload.skus[0] : '');
  if (!sku) return jsonError(400, 'Download SKU is required');
  if (!verified.payload.skus.includes(sku)) return jsonError(403, 'Download SKU is not on this order');
  const found = lookupDigitalSku(sku);
  if (!found.ok) return jsonError(403, 'Download SKU is not in the catalog');
  const archiveName = found.product.archiveName;

  const stored = input.bucket ? await input.bucket.get(archiveName) : null;
  if (stored?.body) {
    return { status: 200, headers: attachmentHeaders(archiveName, stored.size), body: stored.body };
  }
  if (stored?.arrayBuffer) {
    const bytes = new Uint8Array(await stored.arrayBuffer());
    return { status: 200, headers: attachmentHeaders(archiveName, bytes.byteLength), body: bytes };
  }

  const baseUrl = (input.b2BaseUrl || '').trim();
  const signingKey = (input.b2SigningKey || '').trim();
  if (!baseUrl || !signingKey) return jsonError(404, 'Digital archive is not available');
  const exp = (input.nowSeconds ?? Math.floor(Date.now() / 1000)) + 120;
  const signedUrl = await signedB2DownloadUrl(archiveName, baseUrl, signingKey, exp);
  if (!signedUrl) return jsonError(503, 'B2 download URL is not configured');
  const fetchImpl = input.fetchImpl ?? fetch;
  const response = await fetchImpl(signedUrl);
  if (!response.ok || !response.body) return jsonError(502, 'B2 download failed');
  const length = Number(response.headers.get('content-length'));
  return {
    status: 200,
    headers: attachmentHeaders(archiveName, Number.isFinite(length) ? length : undefined),
    body: response.body,
  };
}
