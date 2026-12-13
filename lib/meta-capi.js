'use strict';

const crypto = require('crypto');

function sha256Lower(value) {
  const norm = String(value || '').trim().toLowerCase();
  if (!norm) return undefined;
  return crypto.createHash('sha256').update(norm).digest('hex');
}

/**
 * Envia evento Purchase server-side via Meta Conversions API (CAPI).
 * Nunca lança erro fatal para o fluxo financeiro do webhook e evita duplicidade.
 */
async function sendMetaPurchaseCapi({
  pixelId,
  accessToken,
  eventId,
  grossCents,
  campaignId,
  campaignTitle,
  payerEmail,
  eventSourceUrl,
  testEventCode,
  fetchImpl = global.fetch
}) {
  const cleanPixelId = String(pixelId || '').trim();
  const cleanToken = String(accessToken || '').trim();

  if (!cleanPixelId || !cleanToken) {
    return { sent: false, skipped: true, reason: 'capi_not_configured' };
  }

  const userData = {};
  const hashedEmail = sha256Lower(payerEmail);
  if (hashedEmail) userData.em = [hashedEmail];
  userData.external_id = [sha256Lower(eventId)];

  const body = {
    data: [
      {
        event_name: 'Purchase',
        event_time: Math.floor(Date.now() / 1000),
        event_id: String(eventId),
        action_source: 'website',
        event_source_url: eventSourceUrl || 'https://www.vakbr.org/',
        user_data: userData,
        custom_data: {
          currency: 'BRL',
          value: Number((Number(grossCents || 0) / 100).toFixed(2)),
          content_ids: campaignId ? [String(campaignId)] : [],
          content_name: campaignTitle || 'Contribuicao VK Solidaria',
          content_type: 'product'
        }
      }
    ]
  };

  if (testEventCode) {
    body.test_event_code = String(testEventCode).trim();
  }

  try {
    const res = await fetchImpl(
      `https://graph.facebook.com/v21.0/${encodeURIComponent(cleanPixelId)}/events?access_token=${encodeURIComponent(cleanToken)}`,
      {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify(body)
      }
    );
    const json = await res.json().catch(() => ({}));
    if (!res.ok) {
      return { sent: false, skipped: false, status: res.status, error: json };
    }
    return { sent: true, response: json };
  } catch (err) {
    return { sent: false, skipped: false, error: err.message };
  }
}

module.exports = {
  sendMetaPurchaseCapi,
  sha256Lower
};
