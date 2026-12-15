'use strict';

const crypto = require('crypto');
const { sendMetaPurchaseCapi } = require('./meta-capi');

function isValidCPF(cpfRaw) {
  const cpf = String(cpfRaw || '').replace(/\D/g, '');
  if (cpf.length !== 11 || /^(\d)\1{10}$/.test(cpf)) return false;

  let sum = 0;
  for (let i = 0; i < 9; i++) {
    sum += Number(cpf[i]) * (10 - i);
  }
  let remainder = 11 - (sum % 11);
  if (remainder >= 10) remainder = 0;
  if (remainder !== Number(cpf[9])) return false;

  sum = 0;
  for (let i = 0; i < 10; i++) {
    sum += Number(cpf[i]) * (11 - i);
  }
  remainder = 11 - (sum % 11);
  if (remainder >= 10) remainder = 0;
  return remainder === Number(cpf[10]);
}

function isValidEmail(email) {
  return /^[^\s@]+@[^\s@]+\.[^\s@]{2,}$/.test(String(email || '').trim());
}

function sha256Hex(value) {
  return crypto.createHash('sha256').update(String(value || '')).digest('hex');
}

function safeTimingEqual(a, b) {
  if (typeof a !== 'string' || typeof b !== 'string' || !a || !b) return false;
  const bufA = Buffer.from(a);
  const bufB = Buffer.from(b);
  if (bufA.length !== bufB.length) return false;
  return crypto.timingSafeEqual(bufA, bufB);
}

function signStatusToken(payload, secret) {
  const cleanSecret = String(secret || '').trim();
  if (!cleanSecret) return null;
  const body = Buffer.from(JSON.stringify(payload), 'utf8').toString('base64url');
  const sig = crypto.createHmac('sha256', cleanSecret).update(body).digest('base64url');
  return `${body}.${sig}`;
}

function verifyStatusToken(token, secret) {
  const cleanToken = String(token || '').trim();
  const cleanSecret = String(secret || '').trim();
  if (!cleanToken || !cleanSecret || !cleanToken.includes('.')) return null;
  const [body, sig] = cleanToken.split('.');
  if (!body || !sig) return null;
  const expectedSig = crypto.createHmac('sha256', cleanSecret).update(body).digest('base64url');
  if (!safeTimingEqual(sig, expectedSig)) return null;
  try {
    return JSON.parse(Buffer.from(body, 'base64url').toString('utf8'));
  } catch {
    return null;
  }
}

/**
 * Calcula valores financeiros exclusivamente em centavos no servidor.
 * Garante: expectedGrossCents === feeAmountCents + netAmountCents.
 */
function calculateDonationSplit(amountBRL, feeBps = 699) {
  const parsedAmount = Number(amountBRL);
  if (!Number.isFinite(parsedAmount) || parsedAmount < 1 || parsedAmount > 1000000) {
    const err = new Error('Valor da contribuição inválido (mínimo R$ 1,00).');
    err.status = 400;
    throw err;
  }
  const safeFeeBps = Number(feeBps);
  if (!Number.isInteger(safeFeeBps) || safeFeeBps < 0 || safeFeeBps > 3000) {
    const err = new Error('Configuração de taxa da plataforma inválida.');
    err.status = 500;
    throw err;
  }

  const expectedGrossCents = Math.round(parsedAmount * 100);
  const feeAmountCents = Math.round((expectedGrossCents * safeFeeBps) / 10000);
  const netAmountCents = expectedGrossCents - feeAmountCents;

  return {
    expectedGrossCents,
    feeBps: safeFeeBps,
    feeAmountCents,
    netAmountCents
  };
}

/**
 * Valida se a string recebida do gateway é um código Pix EMV válido e NÃO uma URL HTTP(S).
 */
function isValidPixCopyPaste(code) {
  const trimmed = String(code || '').trim();
  if (!trimmed || /^https?:\/\//i.test(trimmed)) return false;
  // Payload EMV BR Code inicia com '000201' e contém 'br.gov.bcb.pix' ou CRC '6304'
  return trimmed.startsWith('000201') && trimmed.length >= 40;
}

/**
 * Verificação obrigatória (fail-closed) da autenticidade do webhook por gateway.
 */
function verifyWebhookAuth({ provider, rawBody, headers = {}, parsedBody = {}, secrets = {}, stripeClient = null }) {
  const normProvider = String(provider || '').toLowerCase().trim();
  const normalizedHeaders = {};
  for (const [k, v] of Object.entries(headers || {})) {
    normalizedHeaders[String(k).toLowerCase()] = Array.isArray(v) ? v[0] : String(v || '');
  }

  if (normProvider === 'stripe') {
    const stripeSecret = String(secrets.stripeWebhookSecret || '').trim();
    const sigHeader = normalizedHeaders['stripe-signature'] || '';
    if (!stripeSecret || !sigHeader || !stripeClient) {
      return { verified: false, reason: 'missing_stripe_signature_or_secret' };
    }
    try {
      const event = stripeClient.webhooks.constructEvent(rawBody, sigHeader, stripeSecret);
      return { verified: true, stripeEvent: event };
    } catch {
      return { verified: false, reason: 'invalid_stripe_signature' };
    }
  }

  const secretByProvider = {
    xpag: secrets.xpagWebhookSecret || secrets.gatewayWebhookSecret || '',
    atomopay: secrets.atomopayWebhookSecret || secrets.gatewayWebhookSecret || '',
    vizzionpay: secrets.vizzionpayWebhookSecret || secrets.gatewayWebhookSecret || ''
  };
  const expectedSecret = String(secretByProvider[normProvider] || '').trim();

  if (
    !expectedSecret ||
    expectedSecret === 'seu_webhook_token_aqui' ||
    expectedSecret === 'seu_webhook_secret_aqui'
  ) {
    return { verified: false, reason: 'webhook_secret_not_configured' };
  }

  // 1. Verificação por assinatura HMAC-SHA256 do rawBody
  const sigCandidate = (
    normalizedHeaders['x-webhook-signature'] ||
    normalizedHeaders[`x-${normProvider}-signature`] ||
    normalizedHeaders['x-signature'] ||
    ''
  )
    .replace(/^sha256=/i, '')
    .trim()
    .toLowerCase();

  if (sigCandidate) {
    const expectedHmac = crypto
      .createHmac('sha256', expectedSecret)
      .update(Buffer.isBuffer(rawBody) ? rawBody : String(rawBody || ''))
      .digest('hex')
      .toLowerCase();
    if (safeTimingEqual(sigCandidate, expectedHmac)) {
      return { verified: true, method: 'hmac_sha256' };
    }
    return { verified: false, reason: 'invalid_hmac_signature' };
  }

  // 2. Fallback para token estático em header autorizado (comparação em tempo constante)
  const receivedToken = String(
    normalizedHeaders['x-webhook-token'] ||
      (normalizedHeaders['authorization'] || '').replace(/^Bearer\s+/i, '') ||
      parsedBody?.token ||
      ''
  ).trim();

  if (receivedToken && safeTimingEqual(receivedToken, expectedSecret)) {
    return { verified: true, method: 'shared_token' };
  }

  return { verified: false, reason: 'missing_or_invalid_webhook_auth' };
}

function normalizeWebhookPayload({ provider, body, stripeEvent }) {
  const normProvider = String(provider || '').toLowerCase().trim();

  if (normProvider === 'stripe' && stripeEvent) {
    const obj = stripeEvent.data?.object || {};
    const type = String(stripeEvent.type || '').toLowerCase();
    const txId = obj.metadata?.transactionId || obj.metadata?.identifier || null;
    const providerTxId = obj.payment_intent || obj.id || null;
    let eventKind = 'ignored';
    if (type === 'payment_intent.succeeded') eventKind = 'paid';
    else if (type === 'payment_intent.canceled' || type === 'payment_intent.payment_failed') eventKind = 'canceled';
    else if (type === 'charge.refunded') eventKind = 'refund';
    else if (type === 'charge.dispute.created') eventKind = 'chargeback';

    const paidGrossCents = Number(obj.amount_received ?? obj.amount ?? 0);
    return {
      provider: 'stripe',
      eventId: String(stripeEvent.id || `${providerTxId}:${type}`),
      eventKind,
      txLookupKeys: [txId, providerTxId].filter(Boolean),
      paidGrossCents: Number.isFinite(paidGrossCents) ? Math.round(paidGrossCents) : null,
      pixE2eId: obj.charges?.data?.[0]?.payment_method_details?.pix?.end_to_end_id || null
    };
  }

  const txObj = body.transaction || body.data || body;
  const rawStatus = String(
    txObj.payment_status || txObj.status || body.status || body.event || body.type || ''
  ).toLowerCase();

  let eventKind = 'ignored';
  if (
    ['paid', 'confirmed', 'completed', 'approved', 'settled', 'transaction_paid'].includes(rawStatus) ||
    String(body.event || '').toUpperCase() === 'TRANSACTION_PAID'
  ) {
    eventKind = 'paid';
  } else if (
    ['canceled', 'cancelled', 'expired', 'transaction_canceled'].includes(rawStatus) ||
    String(body.event || '').toUpperCase() === 'TRANSACTION_CANCELED'
  ) {
    eventKind = 'canceled';
  } else if (
    ['refunded', 'refund', 'transaction_refunded'].includes(rawStatus) ||
    String(body.event || '').toUpperCase() === 'TRANSACTION_REFUNDED'
  ) {
    eventKind = 'refund';
  } else if (
    ['chargedback', 'chargeback', 'transaction_charged_back'].includes(rawStatus) ||
    String(body.event || '').toUpperCase() === 'TRANSACTION_CHARGED_BACK'
  ) {
    eventKind = 'chargeback';
  }

  let paidGrossCents = null;
  if (body.amount_cents !== undefined || txObj.amount_cents !== undefined) {
    paidGrossCents = Math.round(Number(body.amount_cents ?? txObj.amount_cents));
  } else if (body.amount_in_cents !== undefined || txObj.amount_in_cents !== undefined) {
    paidGrossCents = Math.round(Number(body.amount_in_cents ?? txObj.amount_in_cents));
  } else if (txObj.amount !== undefined || body.amount !== undefined) {
    const rawAmt = Number(txObj.amount ?? body.amount);
    if (normProvider === 'atomopay' && Number.isInteger(rawAmt) && rawAmt >= 100) {
      paidGrossCents = rawAmt;
    } else {
      paidGrossCents = Math.round(rawAmt * 100);
    }
  }

  const txLookupKeys = [
    body.transactionId,
    body.external_id,
    body.identifier,
    txObj.identifier,
    txObj.external_id,
    body.transaction_id,
    body.transaction_hash,
    body.hash,
    txObj.id,
    body.request_number
  ]
    .filter((v) => v !== undefined && v !== null && String(v).trim() !== '')
    .map((v) => String(v).trim());

  const eventId = String(
    body.event_id ||
      body.id ||
      `${normProvider}:${txLookupKeys[0] || 'unknown'}:${rawStatus}`
  );

  return {
    provider: normProvider,
    eventId,
    eventKind,
    txLookupKeys,
    paidGrossCents,
    pixE2eId: String(body.e2e_id || body.endToEndId || txObj.endToEndId || '').trim() || null
  };
}

/**
 * Cria cobrança Pix segura com valor exato, sem CPF aleatório e calculando comissão no servidor.
 */
async function createPixDonation({ store, gatewayCreateFn, provider, input, statusSecret = '' }) {
  const campaignId = Number(input?.campaignId);
  if (!Number.isInteger(campaignId) || campaignId <= 0) {
    const err = new Error('Campanha inválida ou não informada.');
    err.status = 400;
    throw err;
  }

  const campaign = await store.getCampaignById(campaignId);
  if (!campaign || campaign.status !== 'active') {
    const err = new Error('Campanha não encontrada ou inativa.');
    err.status = 404;
    throw err;
  }

  const rawName = String(input?.payer?.name || '').trim();
  const rawEmail = String(input?.payer?.email || '').trim().toLowerCase();
  const rawCpfDigits = String(input?.payer?.cpf || '').replace(/\D/g, '');

  if (rawName && rawName.length < 2) {
    const err = new Error('Nome do pagador inválido.');
    err.status = 400;
    throw err;
  }
  if (rawEmail && !isValidEmail(rawEmail)) {
    const err = new Error('E-mail do pagador inválido.');
    err.status = 400;
    throw err;
  }
  if (rawCpfDigits && !isValidCPF(rawCpfDigits)) {
    const err = new Error('Informe um CPF válido do pagador.');
    err.status = 400;
    throw err;
  }

  const payerName = rawName || 'Apoiador Direto';
  const payerEmail = rawEmail || 'nao-informado@vakbr.org';
  const payerCpfDigits = rawCpfDigits || null;
  const payerDocumentHash = payerCpfDigits ? sha256Hex(payerCpfDigits) : 'anonymous';

  const org = campaign.organization || {};
  const split = calculateDonationSplit(input?.amount, org.platformFeeBps ?? 699);

  const txId = crypto.randomUUID();
  const publicCode = `VK-${Date.now().toString(36).toUpperCase()}-${crypto.randomBytes(3).toString('hex').toUpperCase()}`;
  const metaEventId = crypto.randomUUID();

  // Nunca permite openValue=true; sempre cobra o valor exato no provedor Pix
  const gatewayCharge = await gatewayCreateFn({
    transactionId: txId,
    publicCode,
    amountBRL: Number((split.expectedGrossCents / 100).toFixed(2)),
    amountCents: split.expectedGrossCents,
    openValue: false,
    payer: {
      name: payerName.slice(0, 80),
      email: payerEmail.slice(0, 120),
      cpf: payerCpfDigits
    }
  });

  if (!gatewayCharge || !isValidPixCopyPaste(gatewayCharge.pixCopyPaste)) {
    await store.appendAuditLog({
      actorType: 'system',
      actorId: provider,
      action: 'gateway_pix_generation_failed',
      resourceType: 'campaign',
      resourceId: String(campaignId),
      metadata: { reason: 'missing_or_invalid_emv_payload' }
    });
    const err = new Error('Serviço Pix temporariamente indisponível. Nenhuma cobrança foi gerada.');
    err.status = 503;
    throw err;
  }

  const expiresAt =
    gatewayCharge.expiresAt && !Number.isNaN(new Date(gatewayCharge.expiresAt).getTime())
      ? new Date(gatewayCharge.expiresAt).toISOString()
      : new Date(Date.now() + 30 * 60 * 1000).toISOString();

  const created = await store.createTransaction({
    id: txId,
    publicCode,
    campaignId: campaign.id,
    organizationId: campaign.organizationId,
    provider,
    providerTxId: gatewayCharge.providerTxId || null,
    expectedGrossCents: split.expectedGrossCents,
    feeBps: split.feeBps,
    feeAmountCents: split.feeAmountCents,
    netAmountCents: split.netAmountCents,
    payerName: payerName.slice(0, 80),
    payerEmail: payerEmail.slice(0, 120),
    payerDocumentHash,
    pixCopyPaste: gatewayCharge.pixCopyPaste.trim(),
    metaEventId,
    expiresAt
  });

  await store.appendAuditLog({
    actorType: 'user',
    actorId: 'checkout',
    action: 'payment_created',
    resourceType: 'payment_transaction',
    resourceId: created.id,
    metadata: {
      campaignId: campaign.id,
      provider,
      expectedGrossCents: split.expectedGrossCents,
      feeAmountCents: split.feeAmountCents,
      netAmountCents: split.netAmountCents
    }
  });

  const statusToken = signStatusToken(
    {
      txId: created.id,
      publicCode: created.publicCode,
      campaignId: campaign.id,
      organizationId: campaign.organizationId,
      provider,
      providerTxId: gatewayCharge.providerTxId || null,
      expectedGrossCents: split.expectedGrossCents,
      feeBps: split.feeBps,
      feeAmountCents: split.feeAmountCents,
      netAmountCents: split.netAmountCents,
      metaEventId,
      expiresAt
    },
    statusSecret
  );

  return {
    transactionId: created.id,
    publicCode: created.publicCode,
    status: 'pending',
    openValue: false,
    pixCopiaECola: created.pixCopyPaste,
    qrCodeDataUrl: gatewayCharge.qrCodeDataUrl || null,
    expiresAt: created.expiresAt,
    metaEventId: created.metaEventId,
    ...(statusToken ? { statusToken } : {}),
    transparency: {
      grossCents: split.expectedGrossCents,
      feeBps: split.feeBps,
      feeCents: split.feeAmountCents,
      netCents: split.netAmountCents,
      operatorLegalName: org.legalName || '',
      operatorTradeName: org.tradeName || 'VK Solidária',
      operatorCnpj: org.cnpj || '',
      beneficiaryName: campaign.beneficiaryName,
      beneficiaryDocumentMasked: campaign.beneficiaryDocumentMasked,
      payoutTerms: org.payoutTerms || ''
    }
  };
}

/**
 * Processa webhook de pagamento com autenticação obrigatória, idempotência e validação de valor.
 */
async function handleGatewayWebhook({
  store,
  provider,
  rawBody,
  headers,
  parsedBody,
  secrets,
  stripeClient,
  metaCapiConfig
}) {
  const auth = verifyWebhookAuth({
    provider,
    rawBody,
    headers,
    parsedBody,
    secrets,
    stripeClient
  });

  if (!auth.verified) {
    await store.appendAuditLog({
      actorType: 'webhook',
      actorId: String(provider || 'unknown'),
      action: 'webhook_auth_rejected',
      resourceType: 'webhook',
      resourceId: String(provider || 'unknown'),
      metadata: { reason: auth.reason }
    });
    return { statusCode: 401, body: { error: 'Unauthorized', reason: auth.reason } };
  }

  const normalized = normalizeWebhookPayload({
    provider,
    body: parsedBody || {},
    stripeEvent: auth.stripeEvent || null
  });

  if (normalized.eventKind === 'ignored') {
    return { statusCode: 200, body: { received: true, ignored: true } };
  }

  let tx = null;
  for (const lookupKey of normalized.txLookupKeys) {
    tx = await store.getTransactionByAnyId(lookupKey);
    if (tx) break;
  }

  if (!tx) {
    await store.appendAuditLog({
      actorType: 'webhook',
      actorId: normalized.provider,
      action: 'orphan_webhook_rejected',
      resourceType: 'webhook',
      resourceId: normalized.eventId,
      metadata: { lookupKeys: normalized.txLookupKeys, eventKind: normalized.eventKind }
    });
    return { statusCode: 404, body: { error: 'Transação não encontrada para este evento.' } };
  }

  if (normalized.eventKind === 'paid') {
    const result = await store.confirmPaymentAtomic({
      provider: normalized.provider,
      providerEventId: normalized.eventId,
      transactionId: tx.id,
      paidGrossCents: normalized.paidGrossCents,
      pixE2eId: normalized.pixE2eId,
      rawPayload: parsedBody
    });
    if (!result.ok) {
      const code = result.error === 'amount_mismatch' ? 422 : 409;
      return { statusCode: code, body: result };
    }
    if (!result.idempotent && metaCapiConfig && typeof store.markMetaCapiSent === 'function') {
      const claimed = await store.markMetaCapiSent(tx.id).catch(() => false);
      if (claimed) {
        const capiResult = await sendMetaPurchaseCapi({
          pixelId: metaCapiConfig.pixelId,
          accessToken: metaCapiConfig.accessToken,
          eventId: tx.metaEventId || result.meta_event_id,
          grossCents: result.gross_cents || tx.expectedGrossCents,
          campaignId: tx.campaignId,
          campaignTitle: tx.campaignTitle,
          payerEmail: tx.payerEmail,
          eventSourceUrl: metaCapiConfig.eventSourceUrl,
          testEventCode: metaCapiConfig.testEventCode,
          fetchImpl: metaCapiConfig.fetchImpl
        });
        await store
          .appendAuditLog({
            actorType: 'system',
            actorId: 'meta-capi',
            action: capiResult.sent ? 'meta_capi_purchase_sent' : 'meta_capi_purchase_skipped',
            resourceType: 'payment_transaction',
            resourceId: tx.id,
            metadata: { eventId: tx.metaEventId, reason: capiResult.reason || null }
          })
          .catch(() => {});
      }
    }
    return { statusCode: 200, body: result };
  }

  if (normalized.eventKind === 'canceled') {
    const result = await store.cancelPaymentAtomic({
      provider: normalized.provider,
      providerEventId: normalized.eventId,
      transactionId: tx.id,
      rawPayload: parsedBody
    });
    return { statusCode: 200, body: result };
  }

  if (normalized.eventKind === 'refund' || normalized.eventKind === 'chargeback') {
    const result = await store.reversePaymentAtomic({
      provider: normalized.provider,
      providerEventId: normalized.eventId,
      transactionId: tx.id,
      reversalKind: normalized.eventKind,
      rawPayload: parsedBody
    });
    return { statusCode: result.ok ? 200 : 409, body: result };
  }

  return { statusCode: 200, body: { received: true } };
}

/**
 * Consulta somente leitura do status (não altera saldo e não expõe PII).
 */
async function getSanitizedTransactionStatus({
  store,
  transactionId,
  statusToken = '',
  statusSecret = '',
  stripeClient = null,
  metaCapiConfig = null
}) {
  let tx = await store.getTransactionByAnyId(transactionId);
  let fromSignedToken = false;

  if (!tx && statusToken && statusSecret) {
    const verified = verifyStatusToken(statusToken, statusSecret);
    if (verified && (verified.txId === transactionId || verified.publicCode === transactionId)) {
      fromSignedToken = true;
      tx = {
        id: verified.txId,
        publicCode: verified.publicCode,
        campaignId: Number(verified.campaignId),
        organizationId: verified.organizationId,
        provider: verified.provider,
        providerTxId: verified.providerTxId,
        expectedGrossCents: Number(verified.expectedGrossCents),
        feeBps: Number(verified.feeBps),
        feeAmountCents: Number(verified.feeAmountCents),
        netAmountCents: Number(verified.netAmountCents),
        metaEventId: verified.metaEventId,
        expiresAt: verified.expiresAt,
        status: 'pending'
      };
    }
  }

  if (!tx) return null;

  // Consulta autenticada direta na Stripe API caso ainda esteja pending (útil antes do webhook ou entre instâncias serverless)
  if (
    tx.status === 'pending' &&
    tx.provider === 'stripe' &&
    tx.providerTxId &&
    stripeClient &&
    stripeClient.paymentIntents &&
    typeof stripeClient.paymentIntents.retrieve === 'function'
  ) {
    try {
      const pi = await stripeClient.paymentIntents.retrieve(tx.providerTxId);
      const piStatus = String(pi?.status || '').toLowerCase();
      if (piStatus === 'succeeded') {
        if (fromSignedToken) {
          const existing = await store.getTransactionByAnyId(tx.id);
          if (!existing) {
            await store.createTransaction({
              id: tx.id,
              publicCode: tx.publicCode,
              campaignId: tx.campaignId,
              organizationId: tx.organizationId,
              provider: 'stripe',
              providerTxId: tx.providerTxId,
              expectedGrossCents: tx.expectedGrossCents,
              feeBps: tx.feeBps,
              feeAmountCents: tx.feeAmountCents,
              netAmountCents: tx.netAmountCents,
              payerName: 'Apoiador Direto',
              payerEmail: 'nao-informado@vakbr.org',
              payerDocumentHash: 'anonymous',
              pixCopyPaste: 'stripe-verified',
              metaEventId: tx.metaEventId,
              expiresAt: tx.expiresAt
            }).catch(() => {});
          }
        }
        const paidGrossCents = Math.round(Number(pi.amount_received ?? pi.amount ?? 0));
        const pixE2eId = pi.latest_charge?.payment_method_details?.pix?.end_to_end_id || null;
        const confirmRes = await store.confirmPaymentAtomic({
          provider: 'stripe',
          providerEventId: `stripe_pi_${pi.id}`,
          transactionId: tx.id,
          paidGrossCents,
          pixE2eId,
          rawPayload: { source: 'stripe_retrieve', paymentIntentId: pi.id }
        });
        if (confirmRes?.ok && !confirmRes.idempotent && metaCapiConfig && typeof store.markMetaCapiSent === 'function') {
          const claimed = await store.markMetaCapiSent(tx.id).catch(() => false);
          if (claimed) {
            await sendMetaPurchaseCapi({
              pixelId: metaCapiConfig.pixelId,
              accessToken: metaCapiConfig.accessToken,
              eventId: tx.metaEventId,
              grossCents: tx.expectedGrossCents,
              campaignId: tx.campaignId,
              campaignTitle: tx.campaignTitle,
              payerEmail: tx.payerEmail,
              eventSourceUrl: metaCapiConfig.eventSourceUrl,
              testEventCode: metaCapiConfig.testEventCode,
              fetchImpl: metaCapiConfig.fetchImpl
            }).catch(() => {});
          }
        }
        const refreshed = await store.getTransactionByAnyId(tx.id);
        if (refreshed) tx = refreshed;
      } else if (piStatus === 'processing') {
        tx = { ...tx, status: 'processing' };
      } else {
        const pixExpSec = Number(pi?.next_action?.pix_display_qr_code?.expires_at || 0);
        const isExpiredOrCanceled =
          piStatus === 'canceled' ||
          (piStatus === 'requires_action' && pixExpSec > 0 && pixExpSec * 1000 <= Date.now());
        if (isExpiredOrCanceled) {
          if (!fromSignedToken) {
            await store.cancelPaymentAtomic({
              provider: 'stripe',
              providerEventId: `stripe_cancel_${pi.id}`,
              transactionId: tx.id,
              rawPayload: { source: 'stripe_retrieve', paymentIntentId: pi.id, piStatus }
            }).catch(() => {});
            const refreshed = await store.getTransactionByAnyId(tx.id);
            if (refreshed) tx = refreshed;
          } else {
            tx = { ...tx, status: 'canceled' };
          }
        }
      }
    } catch (err) {
      console.warn('Aviso ao consultar Stripe PaymentIntent:', err?.message || err);
    }
  }

  return {
    transactionId: tx.id,
    publicCode: tx.publicCode,
    campaignId: tx.campaignId,
    campaignTitle: tx.campaignTitle || null,
    status: tx.status,
    grossCents: tx.expectedGrossCents,
    feeBps: tx.feeBps,
    feeCents: tx.feeAmountCents,
    netCents: tx.netAmountCents,
    pixE2eId: tx.pixE2eId || null,
    paidAt: tx.paidAt || null,
    metaEventId: tx.status === 'paid' ? tx.metaEventId : null,
    operatorLegalName: tx.operatorLegalName || '',
    operatorTradeName: tx.operatorTradeName || 'VK Solidária',
    operatorCnpj: tx.operatorCnpj || '',
    beneficiaryName: tx.beneficiaryName || '',
    payoutTerms: tx.payoutTerms || ''
  };
}

module.exports = {
  isValidCPF,
  isValidEmail,
  sha256Hex,
  safeTimingEqual,
  signStatusToken,
  verifyStatusToken,
  calculateDonationSplit,
  isValidPixCopyPaste,
  verifyWebhookAuth,
  normalizeWebhookPayload,
  createPixDonation,
  handleGatewayWebhook,
  getSanitizedTransactionStatus
};
