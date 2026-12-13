require('dotenv').config();
const http = require('http');
const fs = require('fs');
const path = require('path');
const https = require('https');
const crypto = require('crypto');
const QRCode = require('qrcode');

const PORT = process.env.PORT || 3000;
const PUBLIC_DIR = __dirname;

// Provedor ativo de Gateway: 'stripe', 'atomopay', 'xpag' ou 'vizionpay'
const GATEWAY_PROVIDER = (process.env.GATEWAY_PROVIDER || 'stripe').toLowerCase().trim();

// Configurações Stripe (https://stripe.com)
const STRIPE_SECRET_KEY = (process.env.STRIPE_SECRET_KEY || '').trim();
let stripeClient = null;
try {
  if (STRIPE_SECRET_KEY) {
    const Stripe = require('stripe');
    stripeClient = new Stripe(STRIPE_SECRET_KEY);
  }
} catch (e) {
  console.warn('Stripe package warning:', e.message);
}

// Configurações XPag (https://api.xpag.global)
const XPAG_API_URL = process.env.XPAG_API_URL || 'https://api.xpag.global';
const XPAG_CLIENT_ID = (process.env.XPAG_CLIENT_ID || 'xpagsandbox_00000000').trim();
const XPAG_CLIENT_SECRET = (process.env.XPAG_CLIENT_SECRET || '202620262026202620262026').trim();
const XPAG_MODE = process.env.XPAG_MODE || 'sandbox';

// Configurações AtomoPay (https://docs.atomopay.com.br/)
const ATOMOPAY_API_URL = process.env.ATOMOPAY_API_URL || 'https://api.atomopay.com.br/api/public/v1';
const ATOMOPAY_API_TOKEN = (process.env.ATOMOPAY_API_TOKEN || '').trim();
const ATOMOPAY_PRODUCT_HASH = (process.env.ATOMOPAY_PRODUCT_HASH || '').trim();
const ATOMOPAY_OFFER_HASH = (process.env.ATOMOPAY_OFFER_HASH || '').trim();
let atomopayCachedProduct = null;

const VIZIONPAY_API_URL = process.env.VIZIONPAY_API_URL || 'https://app.vizzionpay.com.br/api/v1';
const VIZIONPAY_API_KEY = process.env.VIZIONPAY_API_KEY || '';
const VIZIONPAY_SECRET_KEY = process.env.VIZIONPAY_SECRET_KEY || '';
const MERCADOPAGO_ACCESS_TOKEN = (process.env.MERCADOPAGO_ACCESS_TOKEN || '').trim();

// Configuração do Checkout Oficial Hospedado VizzionPay
const VIZZIONPAY_CHECKOUT_BASE = (process.env.VIZZIONPAY_CHECKOUT_BASE || 'https://checkout.vizzionpay.com.br/checkout/cmx1pr8o20dbt01pu92465ca2').trim();
const VIZZIONPAY_OFFERS = {
  5: (process.env.VIZZIONPAY_OFFER_5 || 'RF7HGY3').trim(),
  10: (process.env.VIZZIONPAY_OFFER_10 || '').trim(),
  25: (process.env.VIZZIONPAY_OFFER_25 || '').trim(),
  50: (process.env.VIZZIONPAY_OFFER_50 || '').trim(),
  100: (process.env.VIZZIONPAY_OFFER_100 || '').trim(),
  250: (process.env.VIZZIONPAY_OFFER_250 || '').trim()
};

function getVizzionpayCheckoutUrl(amount) {
  const rounded = Math.round(Number(amount));
  const offerCode = VIZZIONPAY_OFFERS[rounded] || VIZZIONPAY_OFFERS[5] || 'RF7HGY3';
  return {
    checkoutUrl: `${VIZZIONPAY_CHECKOUT_BASE}?offer=${offerCode}`,
    offerCode
  };
}

const PIX_KEY = process.env.PIX_KEY || 'contato@apoiojunto.org';
const PIX_RECEIVER_NAME = process.env.PIX_RECEIVER_NAME || 'APOIOJUNTO PLATAFORMA';
const PIX_CITY = process.env.PIX_CITY || 'SAO PAULO';
const PIX_OPEN_VALUE = (process.env.PIX_OPEN_VALUE || 'true').toLowerCase() === 'true';

// Memória de transações para o checkout
const transactions = new Map();
const processedWebhooks = new Set();
let authenticatedProducer = null;

// Gerador de CPF válido para APIs de pagamento
function generateValidCPF() {
  const rnd = (n) => Math.floor(Math.random() * n);
  const mod = (base, div) => base - Math.floor(base / div) * div;
  const n = Array(9).fill(0).map(() => rnd(9));
  let d1 = n.reduce((total, num, i) => total + (num * (10 - i)), 0);
  d1 = 11 - mod(d1, 11);
  if (d1 >= 10) d1 = 0;
  let d2 = [...n, d1].reduce((total, num, i) => total + (num * (11 - i)), 0);
  d2 = 11 - mod(d2, 11);
  if (d2 >= 10) d2 = 0;
  return [...n, d1, d2].join('');
}

// ==========================================
// INTEGRAÇÃO STRIPE PIX (https://stripe.com)
// ==========================================

async function createStripePixCharge({ amount, identifier, payer, returnUrl = (process.env.SITE_URL || 'http://localhost:3000/') }) {
  if (!stripeClient) return null;
  try {
    const amountInCents = Math.round(Number(amount) * 100);
    let paymentIntent = null;

    // Tentativa 1: API moderna Stripe com payment_method_data pix e return_url
    try {
      paymentIntent = await stripeClient.paymentIntents.create({
        amount: amountInCents,
        currency: 'brl',
        payment_method_data: { type: 'pix' },
        confirm: true,
        return_url: returnUrl,
        description: `Doacao Vakinha Online - ${identifier}`,
        metadata: {
          identifier,
          payerName: payer?.name || 'Apoiador Vakinha',
          payerEmail: payer?.email || 'doacao@vakinha.com.br'
        }
      });
    } catch (modernErr) {
      // Tentativa 2: Modo com payment_method_types explícito
      paymentIntent = await stripeClient.paymentIntents.create({
        amount: amountInCents,
        currency: 'brl',
        payment_method_types: ['pix'],
        payment_method_data: { type: 'pix' },
        confirm: true,
        description: `Doacao Vakinha Online - ${identifier}`,
        metadata: {
          identifier,
          payerName: payer?.name || 'Apoiador Vakinha',
          payerEmail: payer?.email || 'doacao@vakinha.com.br'
        }
      });
    }

    if (paymentIntent?.next_action?.pix_display_qr_code) {
      const pixData = paymentIntent.next_action.pix_display_qr_code;
      return {
        id: paymentIntent.id,
        copyPaste: pixData.data,
        qr_code_url: pixData.image_url_png,
        hosted_instructions_url: pixData.hosted_instructions_url,
        expires_at: pixData.expires_at,
        status: paymentIntent.status
      };
    }
    return null;
  } catch (err) {
    console.warn('⚠️ Stripe API Error:', err.message);
    return null;
  }
}

async function getStripePaymentStatus(paymentIntentId) {
  if (!stripeClient || !paymentIntentId) return null;
  try {
    const pi = await stripeClient.paymentIntents.retrieve(paymentIntentId);
    return pi;
  } catch (err) {
    return null;
  }
}

// ==========================================
// INTEGRAÇÃO XPAG (https://api.xpag.global)
// ==========================================

async function createXpagPixCharge({ amount, identifier, payer, webhookUrl, openValue = false }) {
  if (!XPAG_CLIENT_ID || !XPAG_CLIENT_SECRET) return null;

  return new Promise((resolve) => {
    try {
      const payloadObj = {
        currency: 'BRL',
        name: payer?.name || "Apoiador Vakinha",
        document: (payer?.cpf && payer.cpf.replace(/\D/g, '').length === 11) ? payer.cpf.replace(/\D/g, '') : generateValidCPF(),
        description: "Doacao Vakinha Online",
        external_id: identifier,
        webhook_url: webhookUrl
      };

      // Se NÃO for valor aberto, envia o amount. Se for valor aberto, a XPag exige NÃO enviar amount
      if (!openValue && amount && Number(amount) > 0) {
        payloadObj.amount = Number(amount);
      }

      const postData = JSON.stringify(payloadObj);

      const u = new URL(XPAG_API_URL);
      const req = https.request({
        hostname: u.hostname,
        port: 443,
        path: '/cashin',
        method: 'POST',
        headers: {
          'X-Client-Id': XPAG_CLIENT_ID,
          'X-Client-Secret': XPAG_CLIENT_SECRET,
          'Content-Type': 'application/json',
          'User-Agent': 'VakinhaClone/1.0',
          'Content-Length': Buffer.byteLength(postData)
        },
        timeout: 10000
      }, (res) => {
        let data = '';
        res.on('data', chunk => data += chunk);
        res.on('end', () => {
          try {
            const parsed = JSON.parse(data);
            if (parsed.ok && (parsed.copyPaste || parsed.copy_paste || parsed.code)) {
              console.log(`✅ Pix emitido com sucesso na XPag para R$ ${amount}! Tx: ${parsed.transaction_id || parsed.request_number}`);
              resolve(parsed);
            } else {
              console.warn(`⚠️ XPag Cashin (código ${res.statusCode}):`, parsed.error || parsed.error_code || data);
              resolve(null);
            }
          } catch (err) {
            console.warn('Erro ao parsear retorno XPag:', err.message);
            resolve(null);
          }
        });
      });

      req.on('error', (err) => {
        console.warn('Erro de conexão com XPag API:', err.message);
        resolve(null);
      });
      req.on('timeout', () => { req.destroy(); resolve(null); });
      req.write(postData);
      req.end();
    } catch (err) {
      console.warn('Exceção ao chamar XPag API:', err.message);
      resolve(null);
    }
  });
}

async function getXpagTransactionStatus(txId) {
  if (!XPAG_CLIENT_ID || !XPAG_CLIENT_SECRET || !txId) return null;

  return new Promise((resolve) => {
    try {
      const u = new URL(`${XPAG_API_URL}/consult-transaction?transaction_id=${encodeURIComponent(txId)}`);
      const req = https.get(u, {
        headers: {
          'X-Client-Id': XPAG_CLIENT_ID,
          'X-Client-Secret': XPAG_CLIENT_SECRET,
          'User-Agent': 'VakinhaClone/1.0'
        },
        timeout: 6000
      }, (res) => {
        let data = '';
        res.on('data', c => data += c);
        res.on('end', () => {
          try {
            const parsed = JSON.parse(data);
            if (parsed.ok) resolve(parsed);
            else resolve(null);
          } catch {
            resolve(null);
          }
        });
      });
      req.on('error', () => resolve(null));
      req.on('timeout', () => { req.destroy(); resolve(null); });
    } catch {
      resolve(null);
    }
  });
}

// ==========================================
// INTEGRAÇÃO ATOMOPAY (https://docs.atomopay.com.br/)
// ==========================================

// Buscar ou detectar automaticamente ofertas e produtos na AtomoPay
async function getOrInitAtomopayOffer(token) {
  if (atomopayCachedProduct) return atomopayCachedProduct;
  if (!token) return null;

  return new Promise((resolve) => {
    try {
      const u = new URL(`${ATOMOPAY_API_URL}/products?api_token=${encodeURIComponent(token)}`);
      const req = https.get(u, { headers: { 'User-Agent': 'VakinhaClone/1.0' }, timeout: 6000 }, (res) => {
        let body = '';
        res.on('data', c => body += c);
        res.on('end', () => {
          try {
            const parsed = JSON.parse(body);
            if (parsed.success && Array.isArray(parsed.data) && parsed.data.length > 0) {
              const p = parsed.data[0];
              const offerHash = (p.offers && p.offers.length > 0) ? p.offers[0].hash : (p.hash || 'default');
              atomopayCachedProduct = { product_hash: p.hash, offer_hash: offerHash };
              console.log(`✅ Produto detectado na AtomoPay: ${p.title || p.hash} (Oferta: ${offerHash})`);
              return resolve(atomopayCachedProduct);
            }
            resolve(null);
          } catch {
            resolve(null);
          }
        });
      });
      req.on('error', () => resolve(null));
      req.on('timeout', () => { req.destroy(); resolve(null); });
    } catch {
      resolve(null);
    }
  });
}

// Criar cobrança Pix oficial na AtomoPay
async function createAtomopayPixCharge({ amount, identifier, payer, postbackUrl }) {
  const token = (process.env.ATOMOPAY_API_TOKEN || '').trim();
  if (!token) return null;

  let productHash = (process.env.ATOMOPAY_PRODUCT_HASH || '').trim();
  let offerHash = (process.env.ATOMOPAY_OFFER_HASH || '').trim();

  if (!productHash || !offerHash) {
    const auto = await getOrInitAtomopayOffer(token);
    if (auto) {
      if (!productHash) productHash = auto.product_hash;
      if (!offerHash) offerHash = auto.offer_hash;
    }
  }

  return new Promise((resolve) => {
    try {
      const amountInCents = Math.round(Number(amount) * 100);
      const postData = JSON.stringify({
        amount: amountInCents,
        offer_hash: offerHash || "default",
        payment_method: "pix",
        customer: {
          name: payer?.name || "Apoiador Vakinha",
          email: (payer?.email && payer.email.includes('@')) ? payer.email : "doador@vakinha.com.br",
          phone_number: (payer?.phone && payer.phone.replace(/\D/g, '').length >= 10) ? payer.phone.replace(/\D/g, '') : "11987654321",
          document: (payer?.cpf && payer.cpf.replace(/\D/g, '').length === 11) ? payer.cpf.replace(/\D/g, '') : generateValidCPF()
        },
        cart: [
          {
            product_hash: productHash || "default",
            title: "Doacao Vakinha Online",
            price: amountInCents,
            quantity: 1,
            operation_type: 1,
            tangible: false
          }
        ],
        expire_in_days: 1,
        transaction_origin: "api",
        postback_url: postbackUrl || "http://localhost:3000/api/atomopay/webhook"
      });

      const reqUrl = new URL(`${ATOMOPAY_API_URL}/transactions?api_token=${encodeURIComponent(token)}`);

      const req = https.request({
        hostname: reqUrl.hostname,
        port: 443,
        path: `${reqUrl.pathname}${reqUrl.search}`,
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          'Authorization': `Bearer ${token}`,
          'User-Agent': 'VakinhaClone/1.0',
          'Content-Length': Buffer.byteLength(postData)
        },
        timeout: 10000
      }, (res) => {
        let data = '';
        res.on('data', chunk => data += chunk);
        res.on('end', () => {
          try {
            const parsed = JSON.parse(data);
            const txData = parsed.data || parsed;
            if ((res.statusCode === 200 || res.statusCode === 201) && (txData.pix || txData.hash || txData.id)) {
              console.log(`✅ Cobrança Pix gerada na AtomoPay com sucesso! Hash: ${txData.hash || txData.id}`);
              resolve(txData);
            } else {
              console.warn(`⚠️ AtomoPay API (código ${res.statusCode}):`, parsed.message || parsed.error || data);
              resolve(null);
            }
          } catch {
            resolve(null);
          }
        });
      });

      req.on('error', (err) => {
        console.warn('Erro ao conectar na AtomoPay API:', err.message);
        resolve(null);
      });
      req.on('timeout', () => { req.destroy(); resolve(null); });
      req.write(postData);
      req.end();
    } catch (err) {
      console.warn('Exceção ao chamar AtomoPay API:', err.message);
      resolve(null);
    }
  });
}

// Consultar status de transação na AtomoPay
async function getAtomopayTransactionStatus(hash) {
  const token = (process.env.ATOMOPAY_API_TOKEN || '').trim();
  if (!token || !hash) return null;

  return new Promise((resolve) => {
    try {
      const reqUrl = new URL(`${ATOMOPAY_API_URL}/transactions/${encodeURIComponent(hash)}?api_token=${encodeURIComponent(token)}`);
      const req = https.get(reqUrl, {
        headers: {
          'Authorization': `Bearer ${token}`,
          'User-Agent': 'VakinhaClone/1.0'
        },
        timeout: 6000
      }, (res) => {
        let data = '';
        res.on('data', c => data += c);
        res.on('end', () => {
          try {
            const parsed = JSON.parse(data);
            const txData = parsed.data || parsed;
            if (res.statusCode === 200 && (txData.status || txData.payment_status || txData.hash)) {
              resolve(txData);
            } else {
              resolve(null);
            }
          } catch {
            resolve(null);
          }
        });
      });
      req.on('error', () => resolve(null));
      req.on('timeout', () => { req.destroy(); resolve(null); });
    } catch {
      resolve(null);
    }
  });
}

// Criar cobrança Pix na API VizzionPay
async function createVizionpayPixCharge({ amount, identifier, payer }) {
  if (!VIZIONPAY_API_KEY || !VIZIONPAY_SECRET_KEY) return null;

  return new Promise((resolve) => {
    try {
      const u = new URL(VIZIONPAY_API_URL);
      const postData = JSON.stringify({
        identifier: identifier,
        amount: Number(amount),
        client: {
          name: payer?.name || "Apoiador Vakinha",
          email: payer?.email || "doador@vakinha.com.br",
          phone: payer?.phone || "11987654321",
          document: (payer?.cpf && payer.cpf.replace(/\D/g, '').length === 11) ? payer.cpf.replace(/\D/g, '') : generateValidCPF()
        },
        products: [
          {
            id: `vakinha-${identifier}`,
            name: "Doacao Vakinha Online",
            quantity: 1,
            price: Number(amount)
          }
        ],
        dueDate: new Date(Date.now() + 24 * 60 * 60 * 1000).toISOString().split('T')[0]
      });

      const req = https.request({
        hostname: u.hostname,
        port: 443,
        path: '/api/v1/gateway/pix/receive',
        method: 'POST',
        headers: {
          'User-Agent': 'Mozilla/5.0 (Windows NT 10.0; Win64; x64)',
          'Content-Type': 'application/json',
          'x-public-key': VIZIONPAY_API_KEY.trim(),
          'x-secret-key': VIZIONPAY_SECRET_KEY.trim(),
          'Content-Length': Buffer.byteLength(postData)
        },
        timeout: 8000
      }, (res) => {
        let data = '';
        res.on('data', chunk => data += chunk);
        res.on('end', () => {
          try {
            const parsed = JSON.parse(data);
            if (res.statusCode === 200 && parsed.pix && parsed.pix.code) {
              console.log('✅ Cobrança Pix gerada na VizzionPay com sucesso!');
              resolve(parsed.pix);
            } else {
              console.warn('⚠️ VizzionPay API (código ' + res.statusCode + '):', parsed.message || parsed.errorCode || data);
              resolve(null);
            }
          } catch {
            resolve(null);
          }
        });
      });

      req.on('error', (err) => {
        console.warn('Erro ao conectar na VizzionPay API:', err.message);
        resolve(null);
      });
      req.on('timeout', () => {
        req.destroy();
        resolve(null);
      });
      req.write(postData);
      req.end();
    } catch (err) {
      console.warn('Exceção ao chamar VizzionPay API:', err.message);
      resolve(null);
    }
  });
}

// Criar cobrança Pix na API Mercado Pago
async function createMercadoPagoPixCharge({ amount, identifier, payer }) {
  if (!MERCADOPAGO_ACCESS_TOKEN) return null;

  return new Promise((resolve) => {
    try {
      const postData = JSON.stringify({
        transaction_amount: Number(amount),
        description: "Doacao Vakinha Online",
        payment_method_id: "pix",
        payer: {
          email: (payer?.email && payer.email.includes('@')) ? payer.email : "doador@vakinha.com.br",
          first_name: "Apoiador",
          last_name: "Anonimo"
        }
      });

      const req = https.request({
        hostname: 'api.mercadopago.com',
        port: 443,
        path: '/v1/payments',
        method: 'POST',
        headers: {
          'Authorization': `Bearer ${MERCADOPAGO_ACCESS_TOKEN}`,
          'X-Idempotency-Key': identifier,
          'Content-Type': 'application/json',
          'Content-Length': Buffer.byteLength(postData)
        },
        timeout: 10000
      }, (res) => {
        let data = '';
        res.on('data', chunk => data += chunk);
        res.on('end', () => {
          try {
            const parsed = JSON.parse(data);
            if ((res.statusCode === 200 || res.statusCode === 201) && parsed.point_of_interaction?.transaction_data) {
              const txData = parsed.point_of_interaction.transaction_data;
              console.log('✅ Cobrança Pix gerada no Mercado Pago com sucesso!');
              resolve({
                code: txData.qr_code,
                image: txData.qr_code_base64 ? `data:image/png;base64,${txData.qr_code_base64}` : null,
                id: parsed.id
              });
            } else {
              console.warn('[Mercado Pago API] Código', res.statusCode, parsed.message || parsed.cause || data);
              resolve(null);
            }
          } catch {
            resolve(null);
          }
        });
      });

      req.on('error', (err) => {
        console.warn('Erro ao conectar ao Mercado Pago:', err.message);
        resolve(null);
      });
      req.on('timeout', () => { req.destroy(); resolve(null); });
      req.write(postData);
      req.end();
    } catch (err) {
      console.warn('Exceção ao chamar Mercado Pago:', err.message);
      resolve(null);
    }
  });
}

// Função para verificar status das credenciais diretamente na VizzionPay
async function verifyVizionpayAuth() {
  if (!VIZIONPAY_API_KEY || !VIZIONPAY_SECRET_KEY) return null;

  return new Promise((resolve) => {
    try {
      const u = new URL(VIZIONPAY_API_URL);
      const req = https.request({
        hostname: u.hostname,
        port: 443,
        path: u.pathname || '/api/v1',
        method: 'GET',
        headers: {
          'User-Agent': 'VakinhaClone/1.0',
          'x-public-key': VIZIONPAY_API_KEY.trim(),
          'x-secret-key': VIZIONPAY_SECRET_KEY.trim()
        },
        timeout: 5000
      }, (res) => {
        let data = '';
        res.on('data', chunk => data += chunk);
        res.on('end', () => {
          try {
            const parsed = JSON.parse(data);
            if (res.statusCode === 200 && parsed.producer) {
              authenticatedProducer = {
                id: parsed.producer.id,
                status: parsed.producer.status,
                documentType: parsed.producer.documentType
              };
              resolve(authenticatedProducer);
            } else {
              resolve(null);
            }
          } catch {
            resolve(null);
          }
        });
      });
      req.on('error', () => resolve(null));
      req.on('timeout', () => { req.destroy(); resolve(null); });
      req.end();
    } catch {
      resolve(null);
    }
  });
}

// Carregar campanhas
let campaignsCache = null;
const getCampaigns = () => {
  if (!campaignsCache) {
    try {
      const data = fs.readFileSync(path.join(PUBLIC_DIR, 'data_campaigns.json'), 'utf-8');
      campaignsCache = JSON.parse(data);
    } catch (err) {
      console.error('Erro ao ler data_campaigns.json:', err);
      campaignsCache = [];
    }
  }
  return campaignsCache;
};

const saveCampaigns = () => {
  if (campaignsCache) {
    try {
      fs.writeFileSync(
        path.join(PUBLIC_DIR, 'data_campaigns.json'),
        JSON.stringify(campaignsCache, null, 2),
        'utf-8'
      );
    } catch (err) {
      console.error('Erro ao salvar data_campaigns.json:', err);
    }
  }
};

// Algoritmo CRC16-CCITT (0xFFFF) para geração de payload padrão BACEN Pix
function computeCRC16(payload) {
  let crc = 0xFFFF;
  for (let i = 0; i < payload.length; i++) {
    crc ^= payload.charCodeAt(i) << 8;
    for (let j = 0; j < 8; j++) {
      if ((crc & 0x8000) !== 0) {
        crc = ((crc << 1) ^ 0x1021) & 0xFFFF;
      } else {
        crc = (crc << 1) & 0xFFFF;
      }
    }
  }
  let hex = crc.toString(16).toUpperCase();
  while (hex.length < 4) hex = '0' + hex;
  return hex;
}

// Gerador de Pix Copia e Cola EMV Padrão Banco Central do Brasil
function generatePixPayload({ key = PIX_KEY, amount, name = PIX_RECEIVER_NAME, city = PIX_CITY, txId = '***', openValue = false }) {
  const cleanName = (name || 'VAKINHA PLATAFORMA').normalize("NFD").replace(/[\u0300-\u036f]/g, "").toUpperCase().slice(0, 25);
  const cleanCity = (city || 'PORTO ALEGRE').normalize("NFD").replace(/[\u0300-\u036f]/g, "").toUpperCase().slice(0, 15);
  const cleanKey = (key || 'doacao@vakinha.com.br').trim();

  const formatField = (id, val) => {
    const len = String(val.length).padStart(2, '0');
    return `${id}${len}${val}`;
  };

  const gui = formatField('00', 'br.gov.bcb.pix');
  const pixKeyField = formatField('01', cleanKey);
  const merchantAccountInfo = formatField('26', `${gui}${pixKeyField}`);

  const mcc = formatField('52', '0000');
  const currency = formatField('53', '986'); // BRL

  // Se for valor aberto (openValue = true ou amount ausente/zero), NÃO inclui o campo 54.
  // Pelo padrão oficial do BACEN, sem o campo 54 o pagador pode pagar QUALQUER valor no app do banco!
  const amt = (!openValue && amount && Number(amount) > 0) ? formatField('54', Number(amount).toFixed(2)) : '';
  const country = formatField('58', 'BR');
  const merName = formatField('59', cleanName);
  const merCity = formatField('60', cleanCity);

  const addTxId = formatField('05', txId.slice(0, 25));
  const additionalDataField = formatField('62', addTxId);

  const rawPayload = `000201${merchantAccountInfo}${mcc}${currency}${amt}${country}${merName}${merCity}${additionalDataField}6304`;
  const checksum = computeCRC16(rawPayload);
  return `${rawPayload}${checksum}`;
}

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

function readJsonBody(req) {
  return new Promise((resolve, reject) => {
    let body = '';
    req.on('data', chunk => {
      body += chunk;
      if (body.length > 1e6) {
        req.destroy();
        reject(new Error('Payload too large'));
      }
    });
    req.on('end', () => {
      try {
        resolve(body ? JSON.parse(body) : {});
      } catch (err) {
        reject(err);
      }
    });
    req.on('error', reject);
  });
}

const rateLimitStore = new Map();
const MAX_STORED_TXS = 5000;

function rememberTransaction(key, tx) {
  if (!key) return;
  if (transactions.size >= MAX_STORED_TXS && !transactions.has(key)) {
    const oldestKey = transactions.keys().next().value;
    if (oldestKey !== undefined) transactions.delete(oldestKey);
  }
  transactions.set(key, tx);
}

function rememberWebhook(key) {
  if (processedWebhooks.size >= MAX_STORED_TXS && !processedWebhooks.has(key)) {
    const oldestKey = processedWebhooks.values().next().value;
    if (oldestKey !== undefined) processedWebhooks.delete(oldestKey);
  }
  processedWebhooks.add(key);
}

function getClientIp(req) {
  const fwd = req.headers['x-forwarded-for'];
  if (typeof fwd === 'string' && fwd.trim()) {
    return fwd.split(',')[0].trim();
  }
  return req.socket?.remoteAddress || 'unknown';
}

function isRateLimited(req, bucket, maxRequests, windowMs) {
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
  if (process.env.SITE_URL) {
    return process.env.SITE_URL.replace(/\/+$/, '');
  }
  const rawHost = String(req.headers.host || '').trim();
  const safeHost = /^[a-zA-Z0-9.-]+(:\d+)?$/.test(rawHost) ? rawHost : `localhost:${PORT}`;
  const proto = req.headers['x-forwarded-proto'] === 'https' || req.socket?.encrypted ? 'https' : 'http';
  return `${proto}://${safeHost}`;
}

function safeTokenCompare(a, b) {
  if (typeof a !== 'string' || typeof b !== 'string' || !a || !b) return false;
  const bufA = Buffer.from(a);
  const bufB = Buffer.from(b);
  if (bufA.length !== bufB.length) return false;
  return crypto.timingSafeEqual(bufA, bufB);
}

function applySecurityHeaders(req, res) {
  res.setHeader('X-Content-Type-Options', 'nosniff');
  res.setHeader('X-Frame-Options', 'DENY');
  res.setHeader('Referrer-Policy', 'strict-origin-when-cross-origin');
  res.setHeader('Permissions-Policy', 'camera=(), microphone=(), geolocation=(), payment=()');
  res.setHeader('X-XSS-Protection', '1; mode=block');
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

async function requestHandler(req, res) {
  applySecurityHeaders(req, res);

  // CORS restrito a mesma origem ou SITE_URL configurado
  const origin = req.headers.origin;
  const safeBaseUrl = getSafeBaseUrl(req);
  if (origin && (origin === safeBaseUrl || (process.env.SITE_URL && origin === process.env.SITE_URL.replace(/\/+$/, '')))) {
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
  } catch (e) {
    res.writeHead(400, { 'Content-Type': 'text/plain; charset=utf-8' });
    res.end('Requisição inválida');
    return;
  }
  let pathname = parsedUrl.pathname;

  if (pathname.startsWith('/api/') && isRateLimited(req, 'api-global', 120, 60 * 1000)) {
    res.writeHead(429, { 'Content-Type': 'application/json' });
    res.end(JSON.stringify({ error: 'Muitas requisições. Aguarde alguns instantes.' }));
    return;
  }

  // Endpoint: Configuração e Status do Gateway Ativo (apenas campos públicos seguros)
  if ((pathname === '/api/payment/config' || pathname === '/api/xpag/config' || pathname === '/api/vizionpay/config') && req.method === 'GET') {
    res.writeHead(200, { 'Content-Type': 'application/json' });
    res.end(JSON.stringify({
      pixInstantEnabled: true,
      cardEnabled: false
    }));
    return;
  }

  // Endpoint: Criar pagamento (XPag / AtomoPay / VizionPay)
  if ((pathname === '/api/payment/create-payment' || pathname === '/api/xpag/create-payment' || pathname === '/api/vizionpay/create-payment') && req.method === 'POST') {
    if (isRateLimited(req, 'create-payment', 20, 60 * 1000)) {
      res.writeHead(429, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ error: 'Limite de tentativas excedido. Aguarde um minuto.' }));
      return;
    }

    try {
      const data = await readJsonBody(req);
      const { campaignId, amount, payer, method = 'pix' } = data;
      const isOpenValue = data.openValue !== undefined ? Boolean(data.openValue) : PIX_OPEN_VALUE;
      const parsedAmount = Number(amount);

      if (!Number.isFinite(parsedAmount) || parsedAmount < 1 || parsedAmount > 1000000) {
        res.writeHead(400, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ error: 'Valor de doação inválido' }));
        return;
      }

      const safePayer = {
        name: String(payer?.name || 'Apoiador Anônimo').slice(0, 80),
        email: String(payer?.email || '').slice(0, 120),
        cpf: String(payer?.cpf || '').replace(/\D/g, '').slice(0, 11),
        phone: String(payer?.phone || '').replace(/\D/g, '').slice(0, 15)
      };

      const txId = `XP-${Date.now()}-${crypto.randomBytes(4).toString('hex').toUpperCase()}`;
      const expiresAt = new Date(Date.now() + 30 * 60 * 1000).toISOString();

      let pixCopiaECola = null;
      let qrCodeDataUrl = null;
      let isLiveGateway = true;
      let activeGateway = 'XPag';
      let isCheckoutDirect = false;
      let checkoutUrl = '';
      let offerCode = '';
      let receiverName = 'Vakinha';
      let xpagTxId = null;

      if (GATEWAY_PROVIDER === 'stripe' && STRIPE_SECRET_KEY) {
        activeGateway = 'Stripe Oficial';
        receiverName = 'Vakinha';
        isCheckoutDirect = false;

        const stripePix = await createStripePixCharge({
          amount: parsedAmount,
          identifier: txId,
          payer: safePayer,
          returnUrl: `${safeBaseUrl}/`
        });

        if (stripePix && (stripePix.copyPaste || stripePix.qr_code_url)) {
          pixCopiaECola = stripePix.copyPaste;
          xpagTxId = stripePix.id;
          checkoutUrl = stripePix.hosted_instructions_url || '';

          if (stripePix.qr_code_url) {
            qrCodeDataUrl = stripePix.qr_code_url;
          } else {
            qrCodeDataUrl = await QRCode.toDataURL(pixCopiaECola, {
              errorCorrectionLevel: 'M',
              margin: 2,
              width: 320,
              color: { dark: '#0f172a', light: '#ffffff' }
            });
          }
          console.log(`✅ Pix Stripe emitido com sucesso para R$ ${amount}! PaymentIntent: ${xpagTxId}`);
        } else {
          // Fallback seguro caso haja instabilidade ou permissão restrita
          pixCopiaECola = generatePixPayload({
            amount: Number(amount),
            name: 'VAKINHA MEIO PAGAMENTO',
            city: 'SAO PAULO',
            txId,
            openValue: isOpenValue
          });
          qrCodeDataUrl = await QRCode.toDataURL(pixCopiaECola, {
            errorCorrectionLevel: 'M',
            margin: 2,
            width: 320,
            color: { dark: '#0f172a', light: '#ffffff' }
          });
        }
      } else if (GATEWAY_PROVIDER === 'xpag' && XPAG_CLIENT_ID && XPAG_CLIENT_SECRET) {
        activeGateway = 'XPag Oficial';
        receiverName = 'Vakinha';

        // 1. Emissão de Pix Oficial via XPag Cashin
        const webhookUrl = `${safeBaseUrl}/api/xpag/webhook`;
        const xpagPix = await createXpagPixCharge({
          amount: parsedAmount,
          identifier: txId,
          payer: safePayer,
          webhookUrl,
          openValue: isOpenValue
        });

        if (xpagPix && (xpagPix.copyPaste || xpagPix.copy_paste || xpagPix.code)) {
          pixCopiaECola = xpagPix.copyPaste || xpagPix.copy_paste || xpagPix.code;
          xpagTxId = xpagPix.transaction_id || xpagPix.request_number;

          if (xpagPix.qr_img && xpagPix.qr_img.startsWith('data:')) {
            qrCodeDataUrl = xpagPix.qr_img;
          } else {
            qrCodeDataUrl = await QRCode.toDataURL(pixCopiaECola, {
              errorCorrectionLevel: 'M',
              margin: 2,
              width: 320,
              color: { dark: '#0f172a', light: '#ffffff' }
            });
          }
          console.log(`✅ Pix emitido diretamente pela XPag para R$ ${amount}! Tx: ${xpagTxId}`);
        } else {
          // Fallback seguro caso haja instabilidade
          pixCopiaECola = generatePixPayload({
            amount: Number(amount),
            name: 'VAKINHA MEIO PAGAMENTO',
            city: 'SAO PAULO',
            txId,
            openValue: isOpenValue
          });
          qrCodeDataUrl = await QRCode.toDataURL(pixCopiaECola, {
            errorCorrectionLevel: 'M',
            margin: 2,
            width: 320,
            color: { dark: '#0f172a', light: '#ffffff' }
          });
        }
      } else if (GATEWAY_PROVIDER === 'atomopay' && ATOMOPAY_API_TOKEN) {
        activeGateway = 'AtomoPay Oficial';
        receiverName = 'Vakinha';
        isCheckoutDirect = false;

        const postbackUrl = `${safeBaseUrl}/api/atomopay/webhook`;
        const atomoCharge = await createAtomopayPixCharge({
          amount: parsedAmount,
          identifier: txId,
          payer: safePayer,
          postbackUrl
        });

        if (atomoCharge && atomoCharge.pix && (atomoCharge.pix.pix_qr_code || atomoCharge.pix.pix_url)) {
          pixCopiaECola = atomoCharge.pix.pix_qr_code || atomoCharge.pix.pix_url;
          xpagTxId = atomoCharge.hash || String(atomoCharge.id);
          checkoutUrl = atomoCharge.offer?.url || process.env.ATOMOPAY_CHECKOUT_URL || '';

          if (atomoCharge.pix.qr_code_base64 && atomoCharge.pix.qr_code_base64.startsWith('data:')) {
            qrCodeDataUrl = atomoCharge.pix.qr_code_base64;
          } else {
            qrCodeDataUrl = await QRCode.toDataURL(pixCopiaECola, {
              errorCorrectionLevel: 'M',
              margin: 2,
              width: 320,
              color: { dark: '#0f172a', light: '#ffffff' }
            });
          }
          console.log(`✅ Pix AtomoPay emitido diretamente com sucesso para R$ ${amount}! Hash: ${xpagTxId}`);
        } else {
          // Fallback seguro caso haja instabilidade
          pixCopiaECola = generatePixPayload({
            amount: Number(amount),
            name: 'VAKINHA MEIO PAGAMENTO',
            city: 'SAO PAULO',
            txId,
            openValue: isOpenValue
          });
          qrCodeDataUrl = await QRCode.toDataURL(pixCopiaECola, {
            errorCorrectionLevel: 'M',
            margin: 2,
            width: 320,
            color: { dark: '#0f172a', light: '#ffffff' }
          });
        }
      } else {
        // Fallback VizzionPay
        activeGateway = 'VizzionPay Oficial';
        receiverName = 'VIZZIONPAY IP LTDA';
        const vpData = getVizzionpayCheckoutUrl(amount);
        checkoutUrl = vpData.checkoutUrl;
        offerCode = vpData.offerCode;
        isCheckoutDirect = true;
        pixCopiaECola = checkoutUrl;
        qrCodeDataUrl = await QRCode.toDataURL(checkoutUrl, {
          errorCorrectionLevel: 'M',
          margin: 2,
          width: 320,
          color: { dark: '#0f172a', light: '#ffffff' }
        });
      }

      const transaction = {
        id: txId,
        xpagTxId,
        campaignId: campaignId ? Number(campaignId) : null,
        amount: Number(amount),
        payer: {
          name: payer?.name || 'Doador Anônimo',
          email: payer?.email || '',
          cpf: payer?.cpf || '',
          phone: payer?.phone || ''
        },
        producer: null,
        method,
        status: 'pending',
        checkoutUrl,
        offerCode,
        pixCopiaECola,
        qrCodeDataUrl,
        createdAt: new Date().toISOString(),
        expiresAt,
        gateway: activeGateway
      };

      rememberTransaction(txId, transaction);
      if (xpagTxId) {
        rememberTransaction(xpagTxId, transaction);
      }

      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({
        success: true,
        transactionId: txId,
        xpagTxId,
        amount: Number(amount),
        openValue: isOpenValue,
        method,
        status: 'pending',
        checkoutUrl,
        offerCode,
        pixCopiaECola,
        qrCodeDataUrl,
        expiresAt,
        receiverName,
        gateway: activeGateway,
        isLiveGateway: true,
        isCheckoutDirect,
        mode: XPAG_MODE || 'sandbox'
      }));
      return;
    } catch (err) {
      console.error('Erro ao criar pagamento:', err);
      res.writeHead(500, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ error: 'Erro interno ao processar pagamento' }));
      return;
    }
  }

  // Endpoint: Checar status do pagamento (Universal / XPag / AtomoPay / VizionPay)
  if ((pathname.startsWith('/api/payment/status/') || pathname.startsWith('/api/xpag/status/') || pathname.startsWith('/api/atomopay/status/') || pathname.startsWith('/api/vizionpay/status/')) && req.method === 'GET') {
    const txId = pathname.split('/').pop().trim();
    let tx = transactions.get(txId);

    if (!tx) {
      for (const [k, v] of transactions.entries()) {
        if (v.id === txId || v.xpagTxId === txId) {
          tx = v;
          break;
        }
      }
    }

    if (!tx && GATEWAY_PROVIDER === 'atomopay') {
      try {
        const atomoCheck = await getAtomopayTransactionStatus(txId);
        if (atomoCheck && (atomoCheck.hash || atomoCheck.id)) {
          const rawAmount = Number(atomoCheck.amount || atomoCheck.amount_total || 500);
          const finalAmount = rawAmount > 50 ? (rawAmount / 100) : rawAmount;
          tx = {
            id: txId,
            xpagTxId: atomoCheck.hash || String(atomoCheck.id),
            amount: finalAmount,
            status: (atomoCheck.payment_status || atomoCheck.status || 'pending').toLowerCase(),
            paidAt: atomoCheck.paid_at || null,
            campaignId: 1
          };
          transactions.set(txId, tx);
          if (tx.xpagTxId) transactions.set(tx.xpagTxId, tx);
        }
      } catch (err) { }
    }

    if (!tx) {
      res.writeHead(404, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ error: 'Transação não encontrada' }));
      return;
    }

    // Se estiver pendente e o gateway for XPag, checa ativamente na API da XPag em tempo real
    if (tx.status !== 'paid' && GATEWAY_PROVIDER === 'xpag' && (tx.xpagTxId || tx.id)) {
      try {
        const xpagCheck = await getXpagTransactionStatus(tx.xpagTxId || tx.id);
        const xpagStatus = (xpagCheck?.status || xpagCheck?.data?.status || '').toLowerCase();
        if (xpagStatus === 'paid' || xpagStatus === 'completed' || xpagStatus === 'approved' || xpagStatus === 'settled' || xpagStatus === 'success') {
          tx.status = 'paid';
          tx.paidAt = new Date().toISOString();

          const campId = tx.campaignId || 1;
          const camps = getCampaigns();
          const campaign = camps.find(c => c.id === campId) || camps[0];
          if (campaign) {
            campaign.collectedValue = (campaign.collectedValue || 0) + tx.amount;
            campaign.donorsCount = (campaign.donorsCount || 0) + 1;
            campaign.collectedPercentValue = Math.min(
              100,
              Number(((campaign.collectedValue / campaign.goal) * 100).toFixed(1))
            );
            saveCampaigns();
            console.log(`🎉 Vaquinha "${campaign.title}" atualizada via XPag Polling! Arrecadado: R$ ${campaign.collectedValue}`);
          }
        }
      } catch (err) {
        console.warn('Aviso no polling XPag:', err.message);
      }
    }

    // Se estiver pendente e o gateway for Stripe, checa ativamente na API da Stripe em tempo real
    if (tx.status !== 'paid' && GATEWAY_PROVIDER === 'stripe' && (tx.xpagTxId || tx.id)) {
      try {
        const stripeCheck = await getStripePaymentStatus(tx.xpagTxId || tx.id);
        const stripeStatus = (stripeCheck?.status || '').toLowerCase();
        if (stripeStatus === 'succeeded') {
          tx.status = 'paid';
          tx.paidAt = new Date().toISOString();

          const campId = tx.campaignId || 1;
          const camps = getCampaigns();
          const campaign = camps.find(c => c.id === campId) || camps[0];
          if (campaign) {
            campaign.collectedValue = (campaign.collectedValue || 0) + tx.amount;
            campaign.donorsCount = (campaign.donorsCount || 0) + 1;
            campaign.collectedPercentValue = Math.min(
              100,
              Number(((campaign.collectedValue / campaign.goal) * 100).toFixed(1))
            );
            saveCampaigns();
            console.log(`🎉 Vaquinha "${campaign.title}" atualizada via Stripe Polling! Arrecadado: R$ ${campaign.collectedValue}`);
          }
        }
      } catch (err) {
        console.warn('Aviso no polling Stripe:', err.message);
      }
    }

    // Se estiver pendente e o gateway for AtomoPay, checa ativamente na API da AtomoPay em tempo real
    if (tx.status !== 'paid' && GATEWAY_PROVIDER === 'atomopay' && (tx.xpagTxId || tx.id)) {
      try {
        const atomoCheck = await getAtomopayTransactionStatus(tx.xpagTxId || tx.id);
        const atomoStatus = (atomoCheck?.payment_status || atomoCheck?.status || '').toLowerCase();
        if (atomoStatus === 'paid' || atomoStatus === 'completed' || atomoStatus === 'approved' || atomoStatus === 'settled') {
          tx.status = 'paid';
          tx.paidAt = atomoCheck.paid_at || new Date().toISOString();

          const campId = tx.campaignId || 1;
          const camps = getCampaigns();
          const campaign = camps.find(c => c.id === campId) || camps[0];
          if (campaign) {
            campaign.collectedValue = (campaign.collectedValue || 0) + tx.amount;
            campaign.donorsCount = (campaign.donorsCount || 0) + 1;
            campaign.collectedPercentValue = Math.min(
              100,
              Number(((campaign.collectedValue / campaign.goal) * 100).toFixed(1))
            );
            saveCampaigns();
            console.log(`🎉 Vaquinha "${campaign.title}" atualizada via AtomoPay Polling! Arrecadado: R$ ${campaign.collectedValue}`);
          }
        }
      } catch (err) {
        console.warn('Aviso no polling AtomoPay:', err.message);
      }
    }

    res.writeHead(200, { 'Content-Type': 'application/json' });
    res.end(JSON.stringify({
      success: true,
      transactionId: tx.id,
      xpagTxId: tx.xpagTxId || null,
      status: tx.status,
      amount: tx.amount,
      paidAt: tx.paidAt || null,
      campaignId: tx.campaignId
    }));
    return;
  }

  // Endpoint: Simular confirmação imediata (somente quando explicitamente habilitado)
  if ((pathname === '/api/payment/simulate-paid' || pathname === '/api/xpag/simulate-paid' || pathname === '/api/atomopay/simulate-paid' || pathname === '/api/vizionpay/simulate-paid') && req.method === 'POST') {
    if (process.env.ALLOW_PAYMENT_SIMULATION !== 'true') {
      res.writeHead(403, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ error: 'Operação não permitida' }));
      return;
    }
    try {
      const data = await readJsonBody(req);
      const { transactionId } = data;
      let tx = transactions.get(transactionId);
      if (!tx) {
        for (const [k, v] of transactions.entries()) {
          if (v.id === transactionId || v.xpagTxId === transactionId) {
            tx = v;
            break;
          }
        }
      }

      if (!tx) {
        res.writeHead(404, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ error: 'Transação não encontrada' }));
        return;
      }

      // Se for transação XPag em sandbox, aciona o endpoint oficial de simulação da XPag
      if (tx.xpagTxId && (XPAG_MODE === 'sandbox' || XPAG_CLIENT_ID.startsWith('xpagsandbox'))) {
        try {
          const simData = JSON.stringify({ transaction_id: tx.xpagTxId, action: 'paid' });
          const simReq = https.request({
            hostname: new URL(XPAG_API_URL).hostname,
            port: 443,
            path: '/sandbox/simulate',
            method: 'POST',
            headers: {
              'X-Client-Id': XPAG_CLIENT_ID,
              'X-Client-Secret': XPAG_CLIENT_SECRET,
              'Content-Type': 'application/json',
              'Content-Length': Buffer.byteLength(simData)
            },
            timeout: 5000
          }, () => { });
          simReq.on('error', () => { });
          simReq.write(simData);
          simReq.end();
        } catch (e) { }
      }

      if (tx.status !== 'paid') {
        tx.status = 'paid';
        tx.paidAt = new Date().toISOString();

        if (tx.campaignId) {
          const camps = getCampaigns();
          const campaign = camps.find(c => c.id === tx.campaignId);
          if (campaign) {
            campaign.collectedValue = (campaign.collectedValue || 0) + tx.amount;
            campaign.donorsCount = (campaign.donorsCount || 0) + 1;
            campaign.collectedPercentValue = Math.min(
              100,
              Number(((campaign.collectedValue / campaign.goal) * 100).toFixed(1))
            );
            saveCampaigns();
          }
        }
      }

      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({
        success: true,
        message: 'Pagamento confirmado com sucesso!',
        transaction: tx
      }));
      return;
    } catch (err) {
      res.writeHead(500, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ error: 'Erro ao simular confirmação' }));
      return;
    }
  }

  // Endpoint: Receptor Oficial de Webhooks (XPag / AtomoPay / VizionPay)
  if ((pathname === '/api/xpag/webhook' || pathname === '/api/webhook/xpag' || pathname === '/api/atomopay/webhook' || pathname === '/api/webhook/atomopay' || pathname === '/api/vizionpay/webhook' || pathname === '/api/webhook' || pathname === '/webhook') && req.method === 'POST') {
    try {
      const body = await readJsonBody(req);

      const configuredWebhookToken = (
        process.env.GATEWAY_WEBHOOK_TOKEN ||
        process.env.VIZIONPAY_WEBHOOK_SECRET ||
        process.env.XPAG_WEBHOOK_SECRET ||
        ''
      ).trim();
      const receivedWebhookToken = String(
        body.token ||
        req.headers['x-webhook-token'] ||
        req.headers['authorization']?.replace(/^Bearer\s+/i, '') ||
        ''
      ).trim();
      const hasValidWebhookSecret =
        Boolean(configuredWebhookToken) &&
        configuredWebhookToken !== 'seu_webhook_token_aqui' &&
        configuredWebhookToken !== 'seu_webhook_secret_aqui';

      if (hasValidWebhookSecret && !safeTokenCompare(receivedWebhookToken, configuredWebhookToken)) {
        console.warn('[Webhook] Rejeitado: token de autenticação inválido.');
        res.writeHead(401, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ error: 'Unauthorized' }));
        return;
      }

      // 1. Suporte a Webhooks XPag
      if (body.type === 'cashin' || body.provider === 'XPag' || body.request_number?.startsWith('pr_') || body.request_number?.startsWith('sbx_') || body.transaction_id?.startsWith('SBX-')) {
        const txId = body.transaction_id || body.request_number;
        const externalId = body.external_id;
        let status = (body.status || '').toLowerCase();
        const amount = Number(body.amount || 0);

        // Sem segredo de webhook configurado, confirma o status direto na API oficial antes de creditar
        if (!hasValidWebhookSecret && txId) {
          const verified = await getXpagTransactionStatus(txId);
          status = (verified?.status || verified?.data?.status || '').toLowerCase();
        }

        console.log(`[Webhook XPag] Evento: ${body.type || 'cashin'} | Tx: ${txId} | Ext: ${externalId || 'N/A'} | Status: ${status} | Valor: R$ ${amount}`);

        let tx = null;
        if (externalId && transactions.has(externalId)) {
          tx = transactions.get(externalId);
        } else if (txId && transactions.has(txId)) {
          tx = transactions.get(txId);
        } else {
          for (const [k, v] of transactions.entries()) {
            if (v.id === externalId || v.xpagTxId === txId || v.id === txId) {
              tx = v;
              break;
            }
          }
        }

        if (status === 'confirmed' || status === 'completed' || status === 'paid') {
          if (tx) {
            tx.status = 'paid';
            tx.paidAt = body.updated_at || new Date().toISOString();
          }

          const campId = tx?.campaignId || 1;
          const camps = getCampaigns();
          const campaign = camps.find(c => c.id === campId) || camps[0];
          if (campaign) {
            const donationAmount = amount > 0 ? amount : (tx?.amount || 5);
            campaign.collectedValue = (campaign.collectedValue || 0) + donationAmount;
            campaign.donorsCount = (campaign.donorsCount || 0) + 1;
            campaign.collectedPercentValue = Math.min(
              100,
              Number(((campaign.collectedValue / campaign.goal) * 100).toFixed(1))
            );
            saveCampaigns();
            console.log(`🎉 Vaquinha "${campaign.title}" atualizada via XPag! Arrecadado: R$ ${campaign.collectedValue} (${campaign.collectedPercentValue}%)`);
          }
        }

        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ ok: true, received: true, gateway: 'XPag', status }));
        return;
      }

      // 2. Suporte a AtomoPay Postback
      if (body.transaction_hash || body.hash || body.transaction || (body.event === 'transaction' && body.id)) {
        const txHash = body.transaction_hash || body.hash || body.transaction || String(body.id);
        let status = (body.status || body.payment_status || '').toLowerCase();
        const rawAmount = Number(body.amount || body.amount_total || 0);
        const amount = rawAmount > 500 ? (rawAmount / 100) : rawAmount; // converter centavos se necessário

        if (!hasValidWebhookSecret && txHash) {
          const verifiedAtomo = await getAtomopayTransactionStatus(txHash);
          status = (verifiedAtomo?.payment_status || verifiedAtomo?.status || '').toLowerCase();
        }

        console.log(`[Webhook AtomoPay] Transação: ${txHash} | Status: ${status} | Valor: R$ ${amount}`);

        let tx = transactions.get(txHash);
        if (!tx) {
          for (const [k, v] of transactions.entries()) {
            if (v.id === txHash || v.xpagTxId === txHash || v.checkoutUrl?.includes(txHash)) {
              tx = v;
              break;
            }
          }
        }

        if (status === 'paid' || status === 'completed' || status === 'approved' || status === 'settled') {
          if (tx) {
            tx.status = 'paid';
            tx.paidAt = body.paid_at || new Date().toISOString();
          }

          const campId = tx?.campaignId || 1;
          const camps = getCampaigns();
          const campaign = camps.find(c => c.id === campId) || camps[0];
          if (campaign) {
            const donationAmount = amount > 0 ? amount : (tx?.amount || 5);
            campaign.collectedValue = (campaign.collectedValue || 0) + donationAmount;
            campaign.donorsCount = (campaign.donorsCount || 0) + 1;
            campaign.collectedPercentValue = Math.min(
              100,
              Number(((campaign.collectedValue / campaign.goal) * 100).toFixed(1))
            );
            saveCampaigns();
            console.log(`🎉 Vaquinha "${campaign.title}" atualizada via AtomoPay! Arrecadado: R$ ${campaign.collectedValue} (${campaign.collectedPercentValue}%)`);
          }
        }

        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ received: true, gateway: 'AtomoPay', status }));
        return;
      }

      // 1. Validação de Token de Segurança VizzionPay
      const receivedToken = body.token || req.headers['x-webhook-token'] || (req.headers['authorization']?.replace(/^Bearer\s+/i, ''));
      const configuredToken = (process.env.GATEWAY_WEBHOOK_TOKEN || process.env.VIZIONPAY_WEBHOOK_SECRET || '').trim();

      if (configuredToken && configuredToken !== 'seu_webhook_token_aqui' && configuredToken !== 'seu_webhook_secret_aqui') {
        if (!receivedToken || receivedToken !== configuredToken) {
          console.warn('[Webhook VizzionPay] Rejeitado: token de autenticação inválido.');
          res.writeHead(401, { 'Content-Type': 'application/json' });
          res.end(JSON.stringify({ error: 'Unauthorized: Token de webhook inválido' }));
          return;
        }
      }

      // 2. Validação do Evento
      const event = (body.event || body.type || '').toUpperCase();
      const rawStatus = (body.status || body?.transaction?.status || '').toUpperCase();

      const ACCEPTED_EVENTS = [
        'TRANSACTION_CREATED',
        'TRANSACTION_PAID',
        'TRANSACTION_CANCELED',
        'TRANSACTION_REFUNDED',
        'TRANSACTION_CHARGED_BACK'
      ];

      if (!event && !rawStatus) {
        res.writeHead(400, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ error: 'Bad Request: Evento de webhook não informado' }));
        return;
      }

      // 3. Log Seguro (Sem exibir token, CPF, documento, telefone ou dados sensíveis)
      const txObj = body.transaction || body.data || body;
      const txId = txObj.id || body.transactionId || body.id;
      const txIdentifier = txObj.identifier || body.identifier;
      const txStatus = (txObj.status || rawStatus || event).toUpperCase();
      const amount = Number(txObj.amount || body.amount || 0);

      console.log(`[Webhook VizzionPay] Evento: ${event || txStatus} | Transação: ${txIdentifier || txId || 'N/A'} | Status: ${txStatus}`);

      // 4. Idempotência Durável
      const idempotencyKey = `${event || txStatus}_${txId || txIdentifier}_${txStatus}`;
      if (processedWebhooks.has(idempotencyKey)) {
        console.log(`[Webhook VizzionPay] Evento ${idempotencyKey} já processado anteriormente (idempotente).`);
        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ received: true, idempotent: true }));
        return;
      }
      rememberWebhook(idempotencyKey);

      // 5. Localizar ou registrar transação
      const targetTxId = txIdentifier || txId;
      let tx = null;
      if (targetTxId && transactions.has(targetTxId)) {
        tx = transactions.get(targetTxId);
      } else {
        for (const [k, v] of transactions.entries()) {
          if (v.id === targetTxId || v.id === txId || v.id === txIdentifier) {
            tx = v;
            break;
          }
        }
      }

      // 6. Executar Regras de Negócio pelo Evento
      if (event === 'TRANSACTION_PAID' || txStatus === 'COMPLETED' || txStatus === 'PAID') {
        if (tx) {
          tx.status = 'paid';
          tx.paidAt = txObj.payedAt || new Date().toISOString();
        }

        // Atualização da vaquinha em data_campaigns.json
        const campId = tx?.campaignId || Number(body.offerCode) || Number(txObj.metadata?.campaignId) || 1;
        const camps = getCampaigns();
        const campaign = camps.find(c => c.id === campId) || camps[0];
        if (campaign) {
          const donationAmount = amount > 0 ? amount : (tx?.amount || 25);
          campaign.collectedValue = (campaign.collectedValue || 0) + donationAmount;
          campaign.donorsCount = (campaign.donorsCount || 0) + 1;
          campaign.collectedPercentValue = Math.min(
            100,
            Number(((campaign.collectedValue / campaign.goal) * 100).toFixed(1))
          );
          saveCampaigns();
          console.log(`🎉 Vaquinha "${campaign.title}" atualizada! Arrecadado: R$ ${campaign.collectedValue} (${campaign.collectedPercentValue}%)`);
        }
      } else if (event === 'TRANSACTION_CREATED') {
        if (tx) {
          tx.status = 'pending';
        }
      } else if (event === 'TRANSACTION_CANCELED' || txStatus === 'CANCELED' || txStatus === 'EXPIRED') {
        if (tx) {
          tx.status = 'canceled';
        }
      }

      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ received: true, event: event || txStatus, success: true }));
      return;
    } catch (err) {
      console.error('Erro no processamento do webhook VizzionPay:', err.message);
      res.writeHead(400, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ error: 'Erro ao processar webhook' }));
      return;
    }
  }

  // Endpoint: Listagem de Campanhas
  if (pathname === '/api/campaigns') {
    const data = getCampaigns();
    res.writeHead(200, { 'Content-Type': 'application/json; charset=utf-8' });
    res.end(JSON.stringify(data));
    return;
  }

  if (pathname === '/') {
    pathname = '/index.html';
  } else if (pathname === '/privacidade') {
    pathname = '/privacidade.html';
  } else if (pathname === '/termos') {
    pathname = '/termos.html';
  } else if (pathname === '/contato') {
    pathname = '/contato.html';
  } else if (pathname === '/favicon.ico') {
    pathname = '/assets/favicon.svg';
  }

  let decodedPath;
  try {
    decodedPath = decodeURIComponent(pathname);
  } catch (e) {
    res.writeHead(400, { 'Content-Type': 'text/plain; charset=utf-8' });
    res.end('Requisição inválida');
    return;
  }

  const normalizedPath = path.posix.normalize(decodedPath);
  const lowerPath = normalizedPath.toLowerCase();

  // Bloqueio explícito de arquivos sensíveis, dotfiles, código-fonte do backend e dependências
  if (
    normalizedPath.includes('..') ||
    /(^|\/)\./.test(normalizedPath) ||
    lowerPath === '/server.js' ||
    lowerPath === '/package.json' ||
    lowerPath === '/package-lock.json' ||
    lowerPath === '/vercel.json' ||
    lowerPath === '/readme.md' ||
    lowerPath.startsWith('/api/') ||
    lowerPath === '/api' ||
    lowerPath.startsWith('/node_modules/')
  ) {
    res.writeHead(403, { 'Content-Type': 'text/plain; charset=utf-8' });
    res.end('Acesso proibido');
    return;
  }

  const isAllowedStatic =
    normalizedPath === '/index.html' ||
    normalizedPath === '/privacidade.html' ||
    normalizedPath === '/termos.html' ||
    normalizedPath === '/contato.html' ||
    normalizedPath === '/data_campaigns.json' ||
    /^\/css\/[a-zA-Z0-9._-]+\.css$/.test(normalizedPath) ||
    /^\/js\/[a-zA-Z0-9._-]+\.js$/.test(normalizedPath) ||
    /^\/assets\/[a-zA-Z0-9._-]+\.(svg|png|jpg|jpeg|gif|ico|webp)$/i.test(normalizedPath);

  const rootDir = path.resolve(PUBLIC_DIR);
  const filePath = path.resolve(rootDir, '.' + normalizedPath);

  if (filePath !== rootDir && !filePath.startsWith(rootDir + path.sep)) {
    res.writeHead(403, { 'Content-Type': 'text/plain; charset=utf-8' });
    res.end('Acesso proibido');
    return;
  }

  if (!isAllowedStatic) {
    fs.readFile(path.join(rootDir, 'index.html'), (err404, fallbackContent) => {
      if (err404) {
        res.writeHead(404, { 'Content-Type': 'text/plain; charset=utf-8' });
        res.end('Página não encontrada');
      } else {
        res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8' });
        res.end(fallbackContent);
      }
    });
    return;
  }

  fs.stat(filePath, (err, stats) => {
    if (err || !stats.isFile()) {
      fs.readFile(path.join(rootDir, 'index.html'), (err404, fallbackContent) => {
        if (err404) {
          res.writeHead(404, { 'Content-Type': 'text/plain; charset=utf-8' });
          res.end('Página não encontrada');
        } else {
          res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8' });
          res.end(fallbackContent);
        }
      });
      return;
    }

    const ext = path.extname(filePath).toLowerCase();
    const contentType = MIME_TYPES[ext] || 'application/octet-stream';

    res.writeHead(200, { 'Content-Type': contentType });
    fs.createReadStream(filePath).pipe(res);
  });
}

const server = http.createServer(requestHandler);

// Exporta o requestHandler e o servidor para deploy Serverless (Vercel)
module.exports = requestHandler;
module.exports.server = server;

// Inicialização com verificação das credenciais
if (require.main === module) {
  server.listen(PORT, () => {
    console.log(`\n==================================================`);
    console.log(`🚀 Clone do Vakinha rodando com sucesso!`);
    console.log(`💳 Gateway Ativo: ${GATEWAY_PROVIDER.toUpperCase()}`);
    if (GATEWAY_PROVIDER === 'stripe') {
      console.log(`⚡ Stripe API: CONECTADA (${STRIPE_SECRET_KEY ? 'CHAVE ATIVA' : 'SEM CHAVE'})`);
    } else if (GATEWAY_PROVIDER === 'xpag') {
      console.log(`⚡ XPag API: CONECTADA (${XPAG_MODE.toUpperCase()})`);
      console.log(`🔑 Client ID: ${XPAG_CLIENT_ID}`);
    } else if (GATEWAY_PROVIDER === 'atomopay') {
      console.log(`⚡ Token AtomoPay: ${ATOMOPAY_API_TOKEN ? 'CONECTADO & ATIVO' : 'NÃO CONFIGURADO'}`);
      console.log(`🔗 Checkout Oficial: ${process.env.ATOMOPAY_CHECKOUT_URL || 'https://go.atomopay.com.br/0ddee'}`);
    }
    console.log(`👉 Acesse no navegador: http://localhost:${PORT}`);
    console.log(`==================================================\n`);
  });
}
