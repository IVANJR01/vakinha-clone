require('dotenv').config();
const http = require('http');
const fs = require('fs');
const path = require('path');
const https = require('https');
const QRCode = require('qrcode');

const PORT = process.env.PORT || 3000;
const PUBLIC_DIR = __dirname;

// Provedor ativo de Gateway: 'atomopay' ou 'vizionpay'
const GATEWAY_PROVIDER = (process.env.GATEWAY_PROVIDER || 'atomopay').toLowerCase().trim();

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

const PIX_KEY = process.env.PIX_KEY || 'doacao@vakinha.com.br';
const PIX_RECEIVER_NAME = process.env.PIX_RECEIVER_NAME || 'VAKINHA PLATAFORMA';
const PIX_CITY = process.env.PIX_CITY || 'PORTO ALEGRE';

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
            if ((res.statusCode === 200 || res.statusCode === 201) && parsed.success && parsed.data) {
              console.log('✅ Cobrança Pix gerada na AtomoPay com sucesso!');
              resolve(parsed.data);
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
            if (res.statusCode === 200 && parsed.success && parsed.data) {
              resolve(parsed.data);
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
function generatePixPayload({ key = PIX_KEY, amount, name = PIX_RECEIVER_NAME, city = PIX_CITY, txId = '***' }) {
  const cleanName = (name || 'VAKINHA PLATAFORMA').normalize("NFD").replace(/[\u0300-\u036f]/g, "").toUpperCase().slice(0, 25);
  const cleanCity = (city || 'PORTO ALEGRE').normalize("NFD").replace(/[\u0300-\u036f]/g, "").toUpperCase().slice(0, 15);
  const cleanKey = (key || 'doacao@vakinha.com.br').trim();
  const formattedAmount = Number(amount).toFixed(2);

  const formatField = (id, val) => {
    const len = String(val.length).padStart(2, '0');
    return `${id}${len}${val}`;
  };

  const gui = formatField('00', 'br.gov.bcb.pix');
  const pixKeyField = formatField('01', cleanKey);
  const merchantAccountInfo = formatField('26', `${gui}${pixKeyField}`);

  const mcc = formatField('52', '0000');
  const currency = formatField('53', '986'); // BRL
  const amt = formatField('54', formattedAmount);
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

const server = http.createServer(async (req, res) => {
  // CORS headers
  res.setHeader('Access-Control-Allow-Origin', '*');
  res.setHeader('Access-Control-Allow-Methods', 'GET, POST, OPTIONS');
  res.setHeader('Access-Control-Allow-Headers', 'Content-Type, Authorization, x-api-key, x-public-key, x-secret-key');

  if (req.method === 'OPTIONS') {
    res.writeHead(204);
    res.end();
    return;
  }

  const parsedUrl = new URL(req.url, `http://${req.headers.host}`);
  let pathname = parsedUrl.pathname;

  // Endpoint: Configuração e Status do Gateway Ativo
  if ((pathname === '/api/payment/config' || pathname === '/api/vizionpay/config') && req.method === 'GET') {
    res.writeHead(200, { 'Content-Type': 'application/json' });
    res.end(JSON.stringify({
      gateway: GATEWAY_PROVIDER === 'atomopay' ? 'AtomoPay' : 'VizionPay',
      provider: GATEWAY_PROVIDER,
      hasApiKey: Boolean(GATEWAY_PROVIDER === 'atomopay' ? ATOMOPAY_API_TOKEN : VIZIONPAY_API_KEY),
      checkoutUrl: process.env.ATOMOPAY_CHECKOUT_URL || 'https://go.atomopay.com.br/0ddee',
      authenticated: Boolean(ATOMOPAY_API_TOKEN),
      mode: 'live',
      pixInstantEnabled: true,
      cardEnabled: false
    }));
    return;
  }

  // Endpoint: Criar pagamento (AtomoPay / VizionPay)
  if ((pathname === '/api/payment/create-payment' || pathname === '/api/vizionpay/create-payment') && req.method === 'POST') {
    try {
      const data = await readJsonBody(req);
      const { campaignId, amount, payer, method = 'pix' } = data;

      if (!amount || Number(amount) < 1) {
        res.writeHead(400, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ error: 'Valor de doação inválido' }));
        return;
      }

      const txId = `AT-${Date.now()}-${Math.random().toString(36).substr(2, 6).toUpperCase()}`;
      const expiresAt = new Date(Date.now() + 15 * 60 * 1000).toISOString();

      let pixCopiaECola = null;
      let qrCodeDataUrl = null;
      let isLiveGateway = true;
      let activeGateway = 'AtomoPay';
      let isCheckoutDirect = false;
      let checkoutUrl = (process.env.ATOMOPAY_CHECKOUT_URL || 'https://go.atomopay.com.br/0ddee').trim();
      let offerCode = (process.env.ATOMOPAY_OFFER_HASH || '0ddee').trim();
      let receiverName = 'ATOMOPAY PAGAMENTOS LTDA';

      if (GATEWAY_PROVIDER === 'atomopay' && ATOMOPAY_API_TOKEN) {
        activeGateway = 'AtomoPay Oficial';
        receiverName = 'ATOMOPAY PAGAMENTOS LTDA';

        // 1. Tentar gerar cobrança Pix via API da AtomoPay
        const atomoPix = await createAtomopayPixCharge({
          amount: Number(amount),
          identifier: txId,
          payer,
          postbackUrl: `http://${req.headers.host}/api/atomopay/webhook`
        });

        if (atomoPix && (atomoPix.pix_code || atomoPix.qr_code)) {
          pixCopiaECola = atomoPix.pix_code || atomoPix.qr_code;
          qrCodeDataUrl = atomoPix.qr_code.startsWith('data:') ? atomoPix.qr_code : `data:image/png;base64,${atomoPix.qr_code}`;
          isLiveGateway = true;
          console.log(`✅ Pix emitido diretamente pela API AtomoPay para R$ ${amount}`);
        } else {
          // 2. Checkout Oficial Hospedado da AtomoPay
          isCheckoutDirect = true;
          checkoutUrl = process.env.ATOMOPAY_CHECKOUT_URL || 'https://go.atomopay.com.br/0ddee';
          pixCopiaECola = checkoutUrl;
          qrCodeDataUrl = await QRCode.toDataURL(checkoutUrl, {
            errorCorrectionLevel: 'M',
            margin: 2,
            width: 320,
            color: { dark: '#0f172a', light: '#ffffff' }
          });
          console.log(`🔗 Checkout Oficial AtomoPay ativado para doação de R$ ${amount}: ${checkoutUrl}`);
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

      transactions.set(txId, transaction);

      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({
        success: true,
        transactionId: txId,
        amount: Number(amount),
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
        mode: 'live'
      }));
      return;
    } catch (err) {
      console.error('Erro ao criar pagamento:', err);
      res.writeHead(500, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ error: 'Erro interno ao processar pagamento' }));
      return;
    }
  }

  // Endpoint: Checar status do pagamento (Universal / AtomoPay / VizionPay)
  if ((pathname.startsWith('/api/payment/status/') || pathname.startsWith('/api/atomopay/status/') || pathname.startsWith('/api/vizionpay/status/')) && req.method === 'GET') {
    const txId = pathname.split('/').pop().trim();
    const tx = transactions.get(txId);

    if (!tx) {
      res.writeHead(404, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ error: 'Transação não encontrada' }));
      return;
    }

    res.writeHead(200, { 'Content-Type': 'application/json' });
    res.end(JSON.stringify({
      success: true,
      transactionId: tx.id,
      status: tx.status,
      amount: tx.amount,
      paidAt: tx.paidAt || null,
      campaignId: tx.campaignId
    }));
    return;
  }

  // Endpoint: Simular confirmação imediata (para testes locais rápidos)
  if ((pathname === '/api/payment/simulate-paid' || pathname === '/api/atomopay/simulate-paid' || pathname === '/api/vizionpay/simulate-paid') && req.method === 'POST') {
    try {
      const data = await readJsonBody(req);
      const { transactionId } = data;
      const tx = transactions.get(transactionId);

      if (!tx) {
        res.writeHead(404, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ error: 'Transação não encontrada' }));
        return;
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
        message: 'Pagamento confirmado com sucesso via AtomoPay!',
        transaction: tx
      }));
      return;
    } catch (err) {
      res.writeHead(500, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ error: 'Erro ao simular confirmação' }));
      return;
    }
  }

  // Endpoint: Receptor Oficial de Webhooks (AtomoPay & VizzionPay)
  if ((pathname === '/api/atomopay/webhook' || pathname === '/api/webhook/atomopay' || pathname === '/api/vizionpay/webhook' || pathname === '/api/webhook' || pathname === '/webhook') && req.method === 'POST') {
    try {
      const body = await readJsonBody(req);

      // Suporte a AtomoPay Postback
      if (body.transaction_hash) {
        const txHash = body.transaction_hash;
        const status = (body.status || '').toLowerCase();
        const rawAmount = Number(body.amount || 0);
        const amount = rawAmount > 500 ? (rawAmount / 100) : rawAmount; // converter centavos se necessário

        console.log(`[Webhook AtomoPay] Transação: ${txHash} | Status: ${status} | Valor: R$ ${amount}`);

        let tx = transactions.get(txHash);
        if (!tx) {
          for (const [k, v] of transactions.entries()) {
            if (v.id === txHash || v.checkoutUrl?.includes(txHash)) {
              tx = v;
              break;
            }
          }
        }

        if (status === 'paid' || status === 'completed') {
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
      processedWebhooks.add(idempotencyKey);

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
  }

  const filePath = path.join(PUBLIC_DIR, pathname);

  if (!filePath.startsWith(PUBLIC_DIR)) {
    res.writeHead(403);
    res.end('Acesso proibido');
    return;
  }

  fs.stat(filePath, (err, stats) => {
    if (err || !stats.isFile()) {
      fs.readFile(path.join(PUBLIC_DIR, 'index.html'), (err404, fallbackContent) => {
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
});

// Inicialização com verificação das credenciais
server.listen(PORT, () => {
  console.log(`\n==================================================`);
  console.log(`🚀 Clone do Vakinha rodando com sucesso!`);
  console.log(`💳 Gateway Ativo: ${GATEWAY_PROVIDER === 'atomopay' ? 'ATOMOPAY' : 'VIZZIONPAY'}`);
  if (GATEWAY_PROVIDER === 'atomopay') {
    console.log(`⚡ Token AtomoPay: ${ATOMOPAY_API_TOKEN ? 'CONECTADO & ATIVO' : 'NÃO CONFIGURADO'}`);
    console.log(`🔗 Checkout Oficial: ${process.env.ATOMOPAY_CHECKOUT_URL || 'https://go.atomopay.com.br/0ddee'}`);
  }
  console.log(`👉 Acesse no navegador: http://localhost:${PORT}`);
  console.log(`==================================================\n`);
});
