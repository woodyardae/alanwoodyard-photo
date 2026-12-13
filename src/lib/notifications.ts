/**
 * Operator alerts for paid print orders.
 * Telegram is used only when TELEGRAM_BOT_TOKEN and TELEGRAM_CHAT_ID are both set.
 * Otherwise the structured summary is logged and callers keep any saved dispatch receipt.
 */

export interface NotificationEnv {
  TELEGRAM_BOT_TOKEN?: string;
  TELEGRAM_CHAT_ID?: string;
}

export interface DispatchNotice {
  kind: 'dispatch' | 'failure';
  sessionId: string;
  customerEmail: string;
  destinationCountry: string;
  skus: string[];
  supplierOrderIds: string[];
  errors?: string[];
  /** Preset orders use this so the operator alert stays separate from lab dispatch. */
  channel?: 'print' | 'digital';
  downloadLinks?: string[];
  downloadExpiresAt?: string;
}

export interface NotificationResult {
  operatorSent: boolean;
  operatorSkipped: boolean;
  customerSent: boolean;
  customerSkipped?: boolean;
  error?: string;
}

export interface DigitalNoticeEnv extends NotificationEnv {
  RESEND_API_KEY?: string;
  RESEND_FROM_EMAIL?: string;
}

function clean(value: string | undefined): string {
  return (value || '').trim();
}

function list(values: string[], emptyLabel: string): string {
  const items = values.map((value) => value.trim()).filter(Boolean);
  return items.length > 0 ? items.join(', ') : emptyLabel;
}

export function buildAlertSummary(notice: DispatchNotice): string {
  const lines = [
    `Session: ${notice.sessionId}`,
    `Customer email: ${notice.customerEmail || 'none'}`,
    `Destination country: ${notice.destinationCountry || 'none'}`,
    `SKUs: ${list(notice.skus, 'none')}`,
    `Supplier order IDs: ${list(notice.supplierOrderIds, 'none')}`,
  ];

  if (notice.channel === 'digital') {
    lines.unshift(`Digital download ready ${notice.sessionId}`);
    lines.push(`Download count: ${(notice.downloadLinks || []).length}`);
    if (notice.downloadExpiresAt) lines.push(`Download expires: ${notice.downloadExpiresAt}`);
    return lines.join('\n');
  }

  if (notice.kind === 'failure') {
    lines.unshift(`Supplier dispatch failed ${notice.sessionId}`);
    const errors = (notice.errors || []).map((error) => error.trim()).filter(Boolean);
    if (errors.length > 0) {
      lines.push(`Errors: ${errors.join(' | ')}`);
    }
    return lines.join('\n');
  }

  lines.unshift(`Order dispatched ${notice.sessionId}`);
  return lines.join('\n');
}

function telegramTarget(env: NotificationEnv): { token: string; chatId: string } | null {
  const token = clean(env.TELEGRAM_BOT_TOKEN);
  const chatId = clean(env.TELEGRAM_CHAT_ID);
  if (!token || !chatId) return null;
  return { token, chatId };
}

async function sendTelegram(
  token: string,
  chatId: string,
  text: string,
  fetchImpl: typeof fetch
): Promise<{ sent: boolean; error?: string }> {
  try {
    const res = await fetchImpl(`https://api.telegram.org/bot${token}/sendMessage`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        chat_id: chatId,
        text,
      }),
    });
    if (!res.ok) {
      const body = await res.text();
      console.error('[notify] Telegram rejected a message', res.status, body.slice(0, 300));
      return { sent: false, error: `Telegram HTTP ${res.status}` };
    }
    return { sent: true };
  } catch (err: unknown) {
    const messageText = err instanceof Error ? err.message : String(err);
    console.error('[notify] Telegram request failed', messageText);
    return { sent: false, error: 'Telegram request failed' };
  }
}

export async function deliverOrderNotifications(
  env: NotificationEnv,
  notice: DispatchNotice,
  fetchImpl: typeof fetch = fetch
): Promise<NotificationResult> {
  const summary = buildAlertSummary(notice);
  const target = telegramTarget(env);
  if (!target) {
    console.info(`[notify] order alert\n${summary}`);
    return { operatorSent: false, operatorSkipped: true, customerSent: false };
  }

  const operator = await sendTelegram(target.token, target.chatId, summary, fetchImpl);
  return {
    operatorSent: operator.sent,
    operatorSkipped: false,
    customerSent: false,
    error: operator.error,
  };
}

const DEFAULT_DIGITAL_FROM = 'Alan Woodyard <downloads@alanwoodyard.photo>';

async function sendResend(
  apiKey: string,
  from: string,
  to: string,
  subject: string,
  text: string,
  fetchImpl: typeof fetch
): Promise<{ sent: boolean; error?: string }> {
  try {
    const res = await fetchImpl('https://api.resend.com/emails', {
      method: 'POST',
      headers: {
        Authorization: `Bearer ${apiKey}`,
        'Content-Type': 'application/json',
      },
      body: JSON.stringify({ from, to: [to], subject, text }),
    });
    if (!res.ok) {
      const body = await res.text();
      console.error('[notify] Resend rejected a message', res.status, body.slice(0, 300));
      return { sent: false, error: `Resend HTTP ${res.status}` };
    }
    return { sent: true };
  } catch (err: unknown) {
    const messageText = err instanceof Error ? err.message : String(err);
    console.error('[notify] Resend request failed', messageText);
    return { sent: false, error: 'Resend request failed' };
  }
}

/**
 * Buyer email for a paid preset order, plus the optional operator alert.
 * The operator text counts the links. It does not include the signed URLs.
 */
export async function deliverDigitalFulfillment(
  env: DigitalNoticeEnv,
  notice: DispatchNotice,
  email: { subject: string; text: string },
  fetchImpl: typeof fetch = fetch,
  options: { skipOperator?: boolean } = {}
): Promise<NotificationResult> {
  const operator = options.skipOperator
    ? { operatorSent: false, operatorSkipped: true, customerSent: false }
    : await deliverOrderNotifications(env, { ...notice, channel: 'digital' }, fetchImpl);
  const apiKey = clean(env.RESEND_API_KEY);
  const to = clean(notice.customerEmail);
  if (!apiKey || !to) {
    return {
      ...operator,
      customerSent: false,
      customerSkipped: true,
      error: operator.error || (!apiKey ? 'RESEND_API_KEY is not configured' : 'Digital order is missing a customer email'),
    };
  }
  const from = clean(env.RESEND_FROM_EMAIL) || DEFAULT_DIGITAL_FROM;
  const customer = await sendResend(apiKey, from, to, email.subject, email.text, fetchImpl);
  return {
    operatorSent: operator.operatorSent,
    operatorSkipped: operator.operatorSkipped,
    customerSent: customer.sent,
    customerSkipped: false,
    error: customer.error || operator.error,
  };
}
