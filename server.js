'use strict';

require('dotenv').config();
const http = require('http');
const fs = require('fs');
const path = require('path');
const https = require('https');
const crypto = require('crypto');
const QRCode = require('qrcode');

const { SupabasePostgresStore, TransactionalMemoryStore } = require('./lib/supabase-store');
const {
  createPixDonation,
  handleGatewayWebhook,
  getSanitizedTransactionStatus,
  safeTimingEqual,
  isValidEmail
} = require('./lib/financial-service');

const PORT = process.env.PORT || 3000;
const PUBLIC_DIR = __dirname;

const MIME_TYPES = {
  '.html': 'text/html; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.js': 'application/javascript; charset=utf-8',
  '.json': 'application/json; charset=utf-8',
  '.svg': 'image/svg+xml',
  '.png': 'image/png',
  '.jpg': 'image/jpeg',
  '.jpeg': 'image/jpeg',
  '.gif': 'image/gif',
  '.ico': 'image/x-icon',
  '.woff': 'font/woff',
  '.woff2': 'font/woff2'
};

function readRawBody(req) {
  return new Promise((resolve, reject) => {
    const chunks = [];
    let totalBytes = 0;
    req.on('data', (chunk) => {
      totalBytes += chunk.length;
      if (totalBytes > 1e6) {
        req.destroy();
        reject(new Error('Payload too large'));
        return;
      }
      chunks.push(chunk);
    });
    req.on('end', () => resolve(Buffer.concat(chunks)));
    req.on('error', reject);
  });
}

function parseJsonSafe(rawBuffer) {
  const str = Buffer.isBuffer(rawBuffer) ? rawBuffer.toString('utf8') : String(rawBuffer || '');
  if (!str.trim()) return {};
  return JSON.parse(str);
}

function computeCRC16(payload) {
  let crc = 0xffff;
  for (let i = 0; i < payload.length; i++) {
    crc ^= payload.charCodeAt(i) << 8;
    for (let j = 0; j < 8; j++) {
      if ((crc & 0x8000) !== 0) {
        crc = ((crc << 1) ^ 0x1021) & 0xffff;
      } else {
        crc = (crc << 1) & 0xffff;
      }
    }
  }
  return crc.toString(16).toUpperCase().padStart(4, '0');
}

function generateExactEmvPixPayload({ key, amountBRL, name = 'VK SOLIDARIA', city = 'SAO PAULO', txId = 'VKPIX' }) {
  const cleanName = String(name || 'VK SOLIDARIA')
    .normalize('NFD')
    .replace(/[\u0300-\u036f]/g, '')
    .toUpperCase()
    .slice(0, 25);
  const cleanCity = String(city || 'SAO PAULO')
    .normalize('NFD')
    .replace(/[\u0300-\u036f]/g, '')
    .toUpperCase()
    .slice(0, 15);
  const cleanKey = String(key || '').trim();
  const cleanTxId = String(txId || 'VKPIX').replace(/[^a-zA-Z0-9]/g, '').slice(0, 25) || 'VKPIX';

  const formatField = (id, val) => `${id}${String(val.length).padStart(2, '0')}${val}`;
  const gui = formatField('00', 'br.gov.bcb.pix');
  const pixKeyField = formatField('01', cleanKey);
  const merchantAccountInfo = formatField('26', `${gui}${pixKeyField}`);
  const mcc = formatField('52', '0000');
  const currency = formatField('53', '986');
  const amt = formatField('54', Number(amountBRL).toFixed(2));
  const country = formatField('58', 'BR');
  const merName = formatField('59', cleanName);
  const merCity = formatField('60', cleanCity);
  const additionalDataField = formatField('62', formatField('05', cleanTxId));
  const rawPayload = `000201${merchantAccountInfo}${mcc}${currency}${amt}${country}${merName}${merCity}${additionalDataField}6304`;
  return `${rawPayload}${computeCRC16(rawPayload)}`;
}

function createGatewayClient({ env = process.env, stripeClient = null } = {}) {
  const provider = String(env.GATEWAY_PROVIDER || 'stripe').toLowerCase().trim();
  const siteUrl = String(env.SITE_URL || 'http://localhost:3000').replace(/\/+$/, '');

  const makeHttpsJsonRequest = ({ hostname, path: reqPath, method = 'POST', headers = {}, payload = null, timeout = 10000 }) =>
    new Promise((resolve) => {
      const bodyStr = payload ? JSON.stringify(payload) : null;
      const reqHeaders = { 'User-Agent': 'VK-Platform/2.0', ...headers };
      if (bodyStr) {
        reqHeaders['Content-Type'] = 'application/json';
        reqHeaders['Content-Length'] = Buffer.byteLength(bodyStr);
      }
      const req = https.request(
        { hostname, port: 443, path: reqPath, method, headers: reqHeaders, timeout },
        (res) => {
          let data = '';
          res.on('data', (c) => (data += c));
          res.on('end', () => {
            try {
              resolve({ statusCode: res.statusCode, data: JSON.parse(data) });
            } catch {
              resolve({ statusCode: res.statusCode, data: null });
            }
          });
        }
      );
      req.on('error', () => resolve({ statusCode: 0, data: null }));
      req.on('timeout', () => {
        req.destroy();
        resolve({ statusCode: 0, data: null });
      });
      if (bodyStr) req.write(bodyStr);
      req.end();
    });

  async function toQrDataUrl(pixCode) {
    return QRCode.toDataURL(pixCode, {
      errorCorrectionLevel: 'M',
      margin: 2,
      width: 320,
      color: { dark: '#0f172a', light: '#ffffff' }
    });
  }

  return {
    provider,
    async createCharge({ transactionId, publicCode, amountBRL, amountCents, payer }) {
      let lastReason = null;

      if (provider === 'stripe') {
        if (!stripeClient) {
          lastReason = 'stripe_key_missing';
        } else {
          try {
            let pi = null;
            // Tentativa 1: API moderna Stripe (payment_method_data + return_url, sem payment_method_types)
            try {
              pi = await stripeClient.paymentIntents.create({
                amount: amountCents,
                currency: 'brl',
                payment_method_data: { type: 'pix' },
                confirm: true,
                return_url: `${siteUrl}/`,
                description: `Contribuicao VK - ${publicCode}`,
                metadata: {
                  transactionId,
                  publicCode,
                  identifier: publicCode
                }
              });
            } catch (modernErr) {
              // Tentativa 2: payment_method_types explícito sem return_url
              pi = await stripeClient.paymentIntents.create({
                amount: amountCents,
                currency: 'brl',
                payment_method_types: ['pix'],
                payment_method_data: { type: 'pix' },
                confirm: true,
                description: `Contribuicao VK - ${publicCode}`,
                metadata: {
                  transactionId,
                  publicCode,
                  identifier: publicCode
                }
              });
            }

            const pixData = pi?.next_action?.pix_display_qr_code;
            if (pixData?.data) {
              return {
                providerTxId: pi.id,
                pixCopyPaste: pixData.data,
                qrCodeDataUrl: pixData.image_url_png || (await toQrDataUrl(pixData.data)),
                ...(pixData.expires_at
                  ? { expiresAt: new Date(Number(pixData.expires_at) * 1000).toISOString() }
                  : {})
              };
            }
            lastReason = `stripe_missing_qr:${pi?.status || 'unknown'}`;
          } catch (stripeErr) {
            lastReason = `stripe_api_error:${stripeErr?.code || stripeErr?.type || stripeErr?.message || 'unknown'}`;
            console.warn('⚠️ Stripe Pix Error:', stripeErr?.message || stripeErr);
          }
        }
      }

      if (provider === 'xpag') {
        const clientId = String(env.XPAG_CLIENT_ID || '').trim();
        const clientSecret = String(env.XPAG_CLIENT_SECRET || '').trim();
        if (!clientId || !clientSecret) return null;
        const apiUrl = new URL(env.XPAG_API_URL || 'https://api.xpag.global');
        const res = await makeHttpsJsonRequest({
          hostname: apiUrl.hostname,
          path: '/cashin',
          headers: { 'X-Client-Id': clientId, 'X-Client-Secret': clientSecret },
          payload: {
            currency: 'BRL',
            amount: amountBRL,
            name: payer.name,
            ...(payer.cpf ? { document: payer.cpf } : {}),
            description: `Contribuicao VK - ${publicCode}`,
            external_id: transactionId,
            webhook_url: `${siteUrl}/api/webhooks/xpag`
          }
        });
        const d = res.data;
        const pixCode = d?.copyPaste || d?.copy_paste || d?.code;
        if (!d?.ok || !pixCode) return null;
        return {
          providerTxId: d.transaction_id || d.request_number || null,
          pixCopyPaste: pixCode,
          qrCodeDataUrl: d.qr_img?.startsWith('data:') ? d.qr_img : await toQrDataUrl(pixCode)
        };
      }

      if (provider === 'atomopay') {
        const token = String(env.ATOMOPAY_API_TOKEN || '').trim();
        const productHash = String(env.ATOMOPAY_PRODUCT_HASH || '').trim();
        const offerHash = String(env.ATOMOPAY_OFFER_HASH || '').trim();
        if (!token || !productHash || !offerHash) return null;
        const apiUrl = new URL(
          `${(env.ATOMOPAY_API_URL || 'https://api.atomopay.com.br/api/public/v1').replace(/\/+$/, '')}/transactions?api_token=${encodeURIComponent(token)}`
        );
        const res = await makeHttpsJsonRequest({
          hostname: apiUrl.hostname,
          path: `${apiUrl.pathname}${apiUrl.search}`,
          headers: { Authorization: `Bearer ${token}` },
          payload: {
            amount: amountCents,
            offer_hash: offerHash,
            payment_method: 'pix',
            external_id: transactionId,
            customer: {
              name: payer.name,
              email: payer.email,
              ...(payer.cpf ? { document: payer.cpf } : {})
            },
            cart: [
              {
                product_hash: productHash,
                title: `Contribuicao VK - ${publicCode}`,
                price: amountCents,
                quantity: 1,
                operation_type: 1,
                tangible: false
              }
            ],
            expire_in_days: 1,
            transaction_origin: 'api',
            postback_url: `${siteUrl}/api/webhooks/atomopay`
          }
        });
        const d = res.data?.data || res.data;
        const pixCode = d?.pix?.pix_qr_code || d?.pix?.pix_url;
        if (!pixCode) return null;
        return {
          providerTxId: d.hash || String(d.id || ''),
          pixCopyPaste: pixCode,
          qrCodeDataUrl: d.pix?.qr_code_base64?.startsWith('data:')
            ? d.pix.qr_code_base64
            : await toQrDataUrl(pixCode)
        };
      }

      if (provider === 'vizzionpay') {
        const apiKey = String(env.VIZIONPAY_API_KEY || '').trim();
        const secretKey = String(env.VIZIONPAY_SECRET_KEY || '').trim();
        if (!apiKey || !secretKey) return null;
        const apiUrl = new URL(env.VIZIONPAY_API_URL || 'https://app.vizzionpay.com.br/api/v1');
        const res = await makeHttpsJsonRequest({
          hostname: apiUrl.hostname,
          path: '/api/v1/gateway/pix/receive',
          headers: { 'x-public-key': apiKey, 'x-secret-key': secretKey },
          payload: {
            identifier: transactionId,
            amount: amountBRL,
            client: {
              name: payer.name,
              email: payer.email,
              ...(payer.cpf ? { document: payer.cpf } : {})
            },
            products: [
              {
                id: publicCode,
                name: `Contribuicao VK - ${publicCode}`,
                quantity: 1,
                price: amountBRL
              }
            ],
            dueDate: new Date(Date.now() + 24 * 60 * 60 * 1000).toISOString().split('T')[0]
          }
        });
        const d = res.data;
        if (res.statusCode !== 200 || !d?.pix?.code) return null;
        return {
          providerTxId: d.transactionId || d.id || transactionId,
          pixCopyPaste: d.pix.code,
          qrCodeDataUrl: d.pix.base64?.startsWith('data:')
            ? d.pix.base64
            : await toQrDataUrl(d.pix.code)
        };
      }

      // Fallback EMV BACEN com valor exato (somente quando PIX_KEY real estiver configurado no env)
      const configuredPixKey = String(env.PIX_KEY || '').trim();
      if (
        (provider === 'emv' || env.ALLOW_EMV_FALLBACK === 'true' || configuredPixKey) &&
        configuredPixKey &&
        configuredPixKey !== 'doacao@vakinha.com.br'
      ) {
        const emvCode = generateExactEmvPixPayload({
          key: configuredPixKey,
          amountBRL,
          name: env.PIX_RECEIVER_NAME || 'VK SOLIDARIA',
          city: env.PIX_CITY || 'SAO PAULO',
          txId: publicCode
        });
        return {
          providerTxId: publicCode,
          pixCopyPaste: emvCode,
          qrCodeDataUrl: await toQrDataUrl(emvCode)
        };
      }

      if (lastReason) {
        const err = new Error('Serviço Pix temporariamente indisponível. Nenhuma cobrança foi gerada.');
        err.status = 503;
        err.reason = lastReason;
        throw err;
      }

      return null;
    }
  };
}

function loadDefaultCatalogZeroed() {
  try {
    const raw = fs.readFileSync(path.join(PUBLIC_DIR, 'data_campaigns.json'), 'utf-8');
    const items = JSON.parse(raw);
    // Regra de integridade: NÃO migrar saldos financeiros sem conciliação no ledger
    return (Array.isArray(items) ? items : []).map((c) => ({
      ...c,
      grossCollectedCents: 0,
      feeCollectedCents: 0,
      netCollectedCents: 0,
      donorsCount: 0,
      status: 'active'
    }));
  } catch {
    return [];
  }
}

function buildDefaultStore(env = process.env) {
  const supabaseUrl = String(env.SUPABASE_URL || '').trim();
  const serviceRoleKey = String(env.SUPABASE_SERVICE_ROLE_KEY || '').trim();
  if (supabaseUrl && serviceRoleKey) {
    return {
      isPersistentDb: true,
      isSupabase: true,
      store: new SupabasePostgresStore({ supabaseUrl, serviceRoleKey })
    };
  }

  if (String(env.REQUIRE_PERSISTENT_DB || '').toLowerCase() === 'true') {
    return { isPersistentDb: false, isSupabase: false, store: null };
  }

  return {
    isPersistentDb: true,
    isSupabase: false,
    store: new TransactionalMemoryStore({ campaigns: loadDefaultCatalogZeroed() })
  };
}

function createApp(options = {}) {
  const env = options.env || process.env;
  const isProdRuntime = env.VERCEL === '1' || env.NODE_ENV === 'production';
  const rateLimitStore = new Map();

  let stripeClient = options.stripeClient || null;
  if (!stripeClient && env.STRIPE_SECRET_KEY) {
    try {
      const Stripe = require('stripe');
      stripeClient = new Stripe(String(env.STRIPE_SECRET_KEY).trim());
    } catch {
      stripeClient = null;
    }
  }

  const storeConfig = options.store
    ? { isPersistentDb: true, isSupabase: true, store: options.store }
    : buildDefaultStore(env);

  const gateway = options.gateway || createGatewayClient({ env, stripeClient });

  const secrets = options.secrets || {
    stripeWebhookSecret: env.STRIPE_WEBHOOK_SECRET || '',
    xpagWebhookSecret: env.XPAG_WEBHOOK_SECRET || '',
    atomopayWebhookSecret: env.ATOMOPAY_WEBHOOK_SECRET || '',
    vizzionpayWebhookSecret: env.VIZIONPAY_WEBHOOK_SECRET || '',
    gatewayWebhookSecret: env.GATEWAY_WEBHOOK_TOKEN || ''
  };

  const metaCapiConfig = options.metaCapiConfig || {
    pixelId: env.META_PIXEL_ID || '1679805890559317',
    accessToken: env.META_CAPI_TOKEN || '',
    eventSourceUrl: env.SITE_URL || 'https://www.vakbr.org/',
    testEventCode: env.META_TEST_EVENT_CODE || ''
  };

  const ephemeralSecret = crypto.randomBytes(32).toString('hex');
  const statusTokenSecret = String(
    options.statusSecret ||
      env.STATUS_TOKEN_SECRET ||
      env.STRIPE_SECRET_KEY ||
      env.ADMIN_AUDIT_TOKEN ||
      ephemeralSecret
  ).trim();

  function getClientIp(req) {
    const fwd = req.headers['x-forwarded-for'];
    if (typeof fwd === 'string' && fwd.trim()) {
      return fwd.split(',')[0].trim();
    }
    return req.socket?.remoteAddress || 'unknown';
  }

  function isRateLimited(req, bucket, maxRequests, windowMs) {
    if (options.disableRateLimit) return false;
    const ip = getClientIp(req);
    const key = `${bucket}:${ip}`;
    const now = Date.now();
    const entry = rateLimitStore.get(key);
    if (!entry || now > entry.resetAt) {
      if (rateLimitStore.size > 10000) rateLimitStore.clear();
      rateLimitStore.set(key, { count: 1, resetAt: now + windowMs });
      return false;
    }
    entry.count += 1;
    return entry.count > maxRequests;
  }

  function getSafeBaseUrl(req) {
    if (env.SITE_URL) return String(env.SITE_URL).replace(/\/+$/, '');
    const rawHost = String(req.headers.host || '').trim();
    const safeHost = /^[a-zA-Z0-9.-]+(:\d+)?$/.test(rawHost) ? rawHost : `localhost:${PORT}`;
    const proto = req.headers['x-forwarded-proto'] === 'https' || req.socket?.encrypted ? 'https' : 'http';
    return `${proto}://${safeHost}`;
  }

  function applySecurityHeaders(req, res) {
    res.setHeader('X-Content-Type-Options', 'nosniff');
    res.setHeader('X-Frame-Options', 'DENY');
    res.setHeader('Referrer-Policy', 'strict-origin-when-cross-origin');
    res.setHeader('Permissions-Policy', 'camera=(), microphone=(), geolocation=(), payment=()');
    res.setHeader('Cross-Origin-Opener-Policy', 'same-origin');
    res.setHeader('Cross-Origin-Resource-Policy', 'same-origin');
    res.setHeader(
      'Content-Security-Policy',
      "default-src 'self'; script-src 'self' 'unsafe-inline' https://connect.facebook.net https://*.facebook.com; style-src 'self' 'unsafe-inline' https://fonts.googleapis.com; font-src 'self' https://fonts.gstatic.com; img-src 'self' data: blob: https:; connect-src 'self' https://www.facebook.com https://*.facebook.com https://connect.facebook.net https://*.facebook.net; frame-src 'self' https://www.facebook.com https://*.facebook.com https://connect.facebook.net; child-src 'self' https://www.facebook.com https://*.facebook.com https://connect.facebook.net; frame-ancestors 'none'; object-src 'none'; base-uri 'self'; form-action 'self' https://www.facebook.com https://*.facebook.com"
    );
    if (req.headers['x-forwarded-proto'] === 'https' || req.socket?.encrypted) {
      res.setHeader('Strict-Transport-Security', 'max-age=31536000; includeSubDomains');
    }
    res.removeHeader('X-Powered-By');
  }

  function sendJson(res, statusCode, payload) {
    res.writeHead(statusCode, { 'Content-Type': 'application/json; charset=utf-8' });
    res.end(JSON.stringify(payload));
  }

  return async function requestHandler(req, res) {
    applySecurityHeaders(req, res);

    const origin = req.headers.origin;
    const safeBaseUrl = getSafeBaseUrl(req);
    if (origin && (origin === safeBaseUrl || (env.SITE_URL && origin === String(env.SITE_URL).replace(/\/+$/, '')))) {
      res.setHeader('Access-Control-Allow-Origin', origin);
      res.setHeader('Vary', 'Origin');
      res.setHeader('Access-Control-Allow-Methods', 'GET, POST, OPTIONS');
      res.setHeader('Access-Control-Allow-Headers', 'Content-Type, Authorization');
    }

    if (req.method === 'OPTIONS') {
      res.writeHead(204);
      res.end();
      return;
    }

    let parsedUrl;
    try {
      parsedUrl = new URL(req.url, safeBaseUrl);
    } catch {
      res.writeHead(400, { 'Content-Type': 'text/plain; charset=utf-8' });
      res.end('Requisição inválida');
      return;
    }
    let pathname = parsedUrl.pathname;

    if (pathname.startsWith('/api/') && isRateLimited(req, 'api-global', 120, 60 * 1000)) {
      sendJson(res, 429, { error: 'Muitas requisições. Aguarde alguns instantes.' });
      return;
    }

    // Configuração pública mínima (sem expor mode/sandbox ou segredos)
    if (pathname === '/api/payment/config' && req.method === 'GET') {
      sendJson(res, 200, {
        pixInstantEnabled: storeConfig.isPersistentDb,
        cardEnabled: false,
        openValueAllowed: false
      });
      return;
    }

    // Informações institucionais públicas e transparência financeira da operadora
    if (pathname === '/api/platform-info' && req.method === 'GET') {
      if (storeConfig.store && typeof storeConfig.store.getPlatformInfo === 'function') {
        try {
          const info = await storeConfig.store.getPlatformInfo();
          sendJson(res, 200, info);
          return;
        } catch {
          // fallback para variáveis públicas abaixo
        }
      }
      sendJson(res, 200, {
        tradeName: 'VK Solidária',
        legalName: env.OPERATOR_LEGAL_NAME || '',
        cnpj: env.OPERATOR_CNPJ || '',
        platformFeeBps: Number(env.PLATFORM_FEE_BPS || 699),
        payoutTerms: env.PAYOUT_TERMS || 'Repasse ao beneficiário em até 5 dias úteis após liquidação bancária confirmada.',
        supportEmail: 'contato@vakbr.org'
      });
      return;
    }

    // Simulação de pagamento permanentemente desativada na API HTTP
    if (
      /^\/api\/(payment|xpag|atomopay|vizionpay)\/simulate-paid$/.test(pathname) &&
      req.method === 'POST'
    ) {
      sendJson(res, 410, {
        error: 'Operação desativada. Confirmações ocorrem exclusivamente por webhook autenticado.'
      });
      return;
    }

    // Bloqueio explícito contra tentativa do frontend alterar saldos ou campanhas diretamente
    if (
      (pathname.startsWith('/api/campaigns') && req.method !== 'GET') ||
      pathname === '/api/payment/confirm'
    ) {
      if (storeConfig.store) {
        await storeConfig.store
          .appendAuditLog({
            actorType: 'user',
            actorId: getClientIp(req),
            action: 'client_mutation_blocked',
            resourceType: 'campaigns',
            resourceId: pathname,
            metadata: { method: req.method }
          })
          .catch(() => {});
      }
      sendJson(res, 403, {
        error: 'Alteração direta pelo cliente não permitida. Valores financeiros são controlados exclusivamente no servidor.'
      });
      return;
    }

    // Criar pagamento Pix (valor exato, sem CPF aleatório, cálculo no servidor)
    if (pathname === '/api/payment/create-payment' && req.method === 'POST') {
      if (isRateLimited(req, 'create-payment', 20, 60 * 1000)) {
        sendJson(res, 429, { error: 'Limite de tentativas excedido. Aguarde um minuto.' });
        return;
      }
      if (!storeConfig.store) {
        sendJson(res, 503, { error: 'DATABASE_NOT_CONFIGURED' });
        return;
      }

      try {
        const raw = await readRawBody(req);
        const data = parseJsonSafe(raw);
        const result = await createPixDonation({
          store: storeConfig.store,
          gatewayCreateFn: gateway.createCharge,
          provider: gateway.provider,
          input: data,
          statusSecret: statusTokenSecret
        });
        sendJson(res, 200, { success: true, ...result });
      } catch (err) {
        const status = err.status || 400;
        sendJson(res, status, {
          error: err.message || 'Erro ao gerar cobrança Pix.',
          ...(err.reason ? { reason: err.reason } : {})
        });
      }
      return;
    }

    // Consultar status da transação (ESTRITAMENTE somente leitura)
    if (pathname.startsWith('/api/payment/status/') && req.method === 'GET') {
      if (!storeConfig.store) {
        sendJson(res, 503, { error: 'DATABASE_NOT_CONFIGURED' });
        return;
      }
      const txId = pathname.split('/').pop().trim();
      const statusToken = parsedUrl.searchParams.get('token') || '';
      try {
        const statusData = await getSanitizedTransactionStatus({
          store: storeConfig.store,
          transactionId: txId,
          statusToken,
          statusSecret: statusTokenSecret,
          stripeClient,
          metaCapiConfig
        });
        if (!statusData) {
          sendJson(res, 404, { error: 'Transação não encontrada' });
          return;
        }
        sendJson(res, 200, { success: true, ...statusData });
      } catch {
        sendJson(res, 500, { error: 'Erro ao consultar transação' });
      }
      return;
    }

    // Webhooks autenticados por gateway (fail-closed)
    const webhookMatch = pathname.match(
      /^\/api\/(?:webhooks\/(stripe|xpag|atomopay|vizzionpay)|(xpag|atomopay|vizionpay)\/webhook|webhook\/(xpag|atomopay|vizzionpay)|webhook)$/
    );
    if (webhookMatch && req.method === 'POST') {
      if (!storeConfig.store) {
        sendJson(res, 503, { error: 'DATABASE_NOT_CONFIGURED' });
        return;
      }
      const routeProvider =
        webhookMatch[1] || webhookMatch[2] || webhookMatch[3] || String(gateway.provider || 'xpag');

      try {
        const rawBody = await readRawBody(req);
        let parsedBody = {};
        try {
          parsedBody = parseJsonSafe(rawBody);
        } catch {
          sendJson(res, 400, { error: 'JSON inválido no webhook' });
          return;
        }

        const result = await handleGatewayWebhook({
          store: storeConfig.store,
          provider: routeProvider,
          rawBody,
          headers: req.headers,
          parsedBody,
          secrets,
          stripeClient,
          metaCapiConfig
        });
        sendJson(res, result.statusCode, result.body);
      } catch {
        sendJson(res, 500, { error: 'Erro ao processar webhook' });
      }
      return;
    }

    // Conciliação financeira (somente leitura administrativa com token seguro)
    if (pathname === '/api/internal/reconciliation' && req.method === 'GET') {
      const adminToken = String(env.ADMIN_AUDIT_TOKEN || '').trim();
      const authHeader = String(req.headers.authorization || '').replace(/^Bearer\s+/i, '').trim();
      if (!adminToken || !safeTimingEqual(authHeader, adminToken)) {
        sendJson(res, 401, { error: 'Unauthorized' });
        return;
      }
      if (!storeConfig.store) {
        sendJson(res, 503, { error: 'DATABASE_NOT_CONFIGURED' });
        return;
      }
      try {
        const rows = await storeConfig.store.reconcileLedger();
        const unbalanced = rows.filter((r) => !r.is_balanced);
        sendJson(res, 200, { ok: unbalanced.length === 0, unbalancedCount: unbalanced.length, campaigns: rows });
      } catch (err) {
        sendJson(res, 500, { error: err.message || 'Erro na conciliação' });
      }
      return;
    }

    // Formulário de contato real
    if (pathname === '/api/contact' && req.method === 'POST') {
      if (isRateLimited(req, 'contact', 10, 60 * 1000)) {
        sendJson(res, 429, { error: 'Muitas mensagens enviadas. Aguarde um minuto.' });
        return;
      }
      if (!storeConfig.store) {
        sendJson(res, 503, { error: 'DATABASE_NOT_CONFIGURED' });
        return;
      }
      try {
        const raw = await readRawBody(req);
        const body = parseJsonSafe(raw);
        const name = String(body.name || '').trim().slice(0, 120);
        const email = String(body.email || '').trim().toLowerCase().slice(0, 140);
        const topic = String(body.topic || 'Geral').trim().slice(0, 80);
        const message = String(body.message || '').trim().slice(0, 2000);
        if (name.length < 2 || !isValidEmail(email) || message.length < 5) {
          sendJson(res, 400, { error: 'Preencha nome, e-mail válido e mensagem.' });
          return;
        }
        await storeConfig.store.saveContactMessage({ name, email, topic, message });
        sendJson(res, 201, { success: true });
      } catch {
        sendJson(res, 400, { error: 'Dados inválidos' });
      }
      return;
    }

    // Listagem pública de campanhas (somente campos públicos, sem dados pessoais)
    if (pathname === '/api/campaigns' && req.method === 'GET') {
      if (!storeConfig.isSupabase && storeConfig.store) {
        try {
          const raw = fs.readFileSync(path.join(PUBLIC_DIR, 'data_campaigns.json'), 'utf-8');
          const staticList = JSON.parse(raw);
          sendJson(res, 200, Array.isArray(staticList) ? staticList : []);
          return;
        } catch {
          // fallback abaixo
        }
      }
      if (storeConfig.store) {
        try {
          const list = await storeConfig.store.listActiveCampaigns();
          const sanitized = list.map((c) => ({
            id: c.id,
            slug: c.slug,
            title: c.title,
            category: c.category,
            categoryName: c.categoryName,
            description: c.description,
            fullDescription: c.fullDescription,
            beneficiaryName: c.beneficiaryName,
            beneficiaryDocumentMasked: c.beneficiaryDocumentMasked,
            city: c.city,
            state: c.state,
            image: c.image,
            creator: c.creator,
            creatorAvatar: c.creatorAvatar,
            goal: c.goal,
            collectedValue: c.collectedValue,
            grossCollectedValue: c.grossCollectedValue,
            collectedPercentValue: c.collectedPercentValue,
            donorsCount: c.donorsCount,
            isSpotlight: c.isSpotlight,
            organization: {
              tradeName: c.organization?.tradeName || 'VK Solidária',
              legalName: c.organization?.legalName || '',
              cnpj: c.organization?.cnpj || '',
              platformFeeBps: c.organization?.platformFeeBps ?? 699,
              payoutTerms: c.organization?.payoutTerms || ''
            }
          }));
          sendJson(res, 200, sanitized);
          return;
        } catch {
          sendJson(res, 500, { error: 'Erro ao carregar campanhas' });
          return;
        }
      }
      if (isProdRuntime) {
        sendJson(res, 503, { error: 'DATABASE_NOT_CONFIGURED' });
        return;
      }
      sendJson(res, 200, loadDefaultCatalogZeroed());
      return;
    }

    // Roteamento estático seguro (allowlist)
    if (pathname === '/' || /^\/home\/?$/i.test(pathname)) {
      pathname = '/index.html';
    } else if (/^\/upsell\/?$/i.test(pathname)) {
      pathname = '/upsell.html';
    } else if (/^\/privacidade\/?$/i.test(pathname)) {
      pathname = '/privacidade.html';
    } else if (/^\/termos\/?$/i.test(pathname)) {
      pathname = '/termos.html';
    } else if (/^\/contato\/?$/i.test(pathname)) {
      pathname = '/contato.html';
    } else if (pathname === '/favicon.ico') {
      pathname = '/assets/favicon.svg';
    }

    const decodedPathname = (() => {
      try {
        return decodeURIComponent(pathname);
      } catch {
        return pathname;
      }
    })();

    const normalizedPath = path.posix.normalize(decodedPathname);
    const hasExplicitAssetExt = /\.(html|css|js|json|svg|png|jpg|jpeg|gif|ico|webp|env|txt|md)$/i.test(
      normalizedPath
    );

    const isAllowedStatic =
      normalizedPath === '/index.html' ||
      normalizedPath === '/upsell.html' ||
      normalizedPath === '/privacidade.html' ||
      normalizedPath === '/termos.html' ||
      normalizedPath === '/contato.html' ||
      normalizedPath === '/data_campaigns.json' ||
      /^\/css\/[a-zA-Z0-9._-]+\.css$/.test(normalizedPath) ||
      /^\/js\/[a-zA-Z0-9._-]+\.js$/.test(normalizedPath) ||
      /^\/assets\/(?:campaigns\/)?[a-zA-Z0-9._-]+\.(svg|png|jpg|jpeg|gif|ico|webp)$/i.test(normalizedPath);

    let filePath;
    if (isAllowedStatic) {
      filePath = path.join(PUBLIC_DIR, normalizedPath.replace(/^\/+/, ''));
    } else if (
      !hasExplicitAssetExt &&
      !normalizedPath.startsWith('/api') &&
      !normalizedPath.startsWith('/.') &&
      !/^\/(server|package|vercel|supabase|lib)/i.test(normalizedPath)
    ) {
      filePath = path.join(PUBLIC_DIR, 'index.html');
    } else {
      res.writeHead(403, { 'Content-Type': 'text/plain; charset=utf-8' });
      res.end('Acesso negado');
      return;
    }

    const resolvedPublic = path.resolve(PUBLIC_DIR);
    const resolvedFile = path.resolve(filePath);
    if (!resolvedFile.startsWith(resolvedPublic + path.sep) && resolvedFile !== resolvedPublic) {
      res.writeHead(403, { 'Content-Type': 'text/plain; charset=utf-8' });
      res.end('Acesso negado');
      return;
    }

    fs.readFile(resolvedFile, (err, content) => {
      if (err) {
        res.writeHead(404, { 'Content-Type': 'text/html; charset=utf-8' });
        res.end('<h1>404 - Página não encontrada</h1>');
        return;
      }
      const ext = path.extname(resolvedFile).toLowerCase();
      res.writeHead(200, { 'Content-Type': MIME_TYPES[ext] || 'application/octet-stream' });
      res.end(content);
    });
  };
}

const requestHandler = createApp();
const server = http.createServer(requestHandler);

module.exports = requestHandler;
module.exports.server = server;
module.exports.createApp = createApp;
module.exports.createGatewayClient = createGatewayClient;

if (require.main === module) {
  server.listen(PORT, () => {
    console.log(`🚀 Plataforma VK Solidária rodando em http://localhost:${PORT}`);
  });
}
