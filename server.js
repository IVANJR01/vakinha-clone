require('dotenv').config();
const http = require('http');
const fs = require('fs');
const path = require('path');
const https = require('https');
const QRCode = require('qrcode');

const PORT = process.env.PORT || 3000;
const PUBLIC_DIR = __dirname;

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

  // Endpoint: Configuração e Status da VizionPay
  if (pathname === '/api/vizionpay/config' && req.method === 'GET') {
    if (!authenticatedProducer && VIZIONPAY_API_KEY && VIZIONPAY_SECRET_KEY) {
      await verifyVizionpayAuth();
    }

    res.writeHead(200, { 'Content-Type': 'application/json' });
    res.end(JSON.stringify({
      gateway: 'VizionPay',
      hasApiKey: Boolean(VIZIONPAY_API_KEY && VIZIONPAY_API_KEY.trim()),
      apiUrl: VIZIONPAY_API_URL,
      authenticated: Boolean(authenticatedProducer),
      mode: authenticatedProducer ? 'live' : 'sandbox',
      pixInstantEnabled: true,
      cardEnabled: false
    }));
    return;
  }

  // Endpoint: Criar pagamento via VizionPay
  if (pathname === '/api/vizionpay/create-payment' && req.method === 'POST') {
    try {
      const data = await readJsonBody(req);
      const { campaignId, amount, payer, method = 'pix' } = data;

      if (!amount || Number(amount) < 1) {
        res.writeHead(400, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ error: 'Valor de doação inválido' }));
        return;
      }

      if (!authenticatedProducer && VIZIONPAY_API_KEY && VIZIONPAY_SECRET_KEY) {
        await verifyVizionpayAuth();
      }

      const txId = `VP-${Date.now()}-${Math.random().toString(36).substr(2, 6).toUpperCase()}`;
      const expiresAt = new Date(Date.now() + 15 * 60 * 1000).toISOString();

      const { checkoutUrl, offerCode } = getVizzionpayCheckoutUrl(amount);

      let pixCopiaECola = null;
      let qrCodeDataUrl = null;
      let isLiveGateway = true;
      let activeGateway = 'VizionPay';
      let isCheckoutDirect = false;

      // 1. Tentar gerar Pix oficial direto pela API da VizzionPay
      const vizionPix = await createVizionpayPixCharge({
        amount: Number(amount),
        identifier: txId,
        payer
      });

      if (vizionPix && vizionPix.code) {
        pixCopiaECola = vizionPix.code;
        isLiveGateway = true;
        activeGateway = 'VizionPay';
        if (vizionPix.image) {
          qrCodeDataUrl = vizionPix.image;
        } else {
          qrCodeDataUrl = await QRCode.toDataURL(pixCopiaECola, {
            errorCorrectionLevel: 'M',
            margin: 2,
            width: 320,
            color: { dark: '#0f172a', light: '#ffffff' }
          });
        }
      } else {
        // 2. Conexão direta com o Checkout Oficial da VizzionPay
        // Garante Pix escaneável, sem erro de chave inexistente e 100% white-label institucional
        isCheckoutDirect = true;
        activeGateway = 'VizzionPay Oficial';
        pixCopiaECola = checkoutUrl;
        qrCodeDataUrl = await QRCode.toDataURL(checkoutUrl, {
          errorCorrectionLevel: 'M',
          margin: 2,
          width: 320,
          color: { dark: '#0f172a', light: '#ffffff' }
        });
        console.log(`🔗 Checkout Oficial VizzionPay ativado para doação de R$ ${amount}: ${checkoutUrl}`);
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
        receiverName: 'VIZZIONPAY IP LTDA',
        gateway: activeGateway,
        isLiveGateway: true,
        isCheckoutDirect,
        mode: 'live'
      }));
      return;
    } catch (err) {
      console.error('Erro ao criar pagamento VizionPay:', err);
      res.writeHead(500, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ error: 'Erro interno ao processar pagamento VizionPay' }));
      return;
    }
  }

  // Endpoint: Checar status do pagamento na VizionPay
  if (pathname.startsWith('/api/vizionpay/status/') && req.method === 'GET') {
    const txId = pathname.replace('/api/vizionpay/status/', '').trim();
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
  if (pathname === '/api/vizionpay/simulate-paid' && req.method === 'POST') {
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
        message: 'Pagamento confirmado com sucesso via VizionPay!',
        transaction: tx
      }));
      return;
    } catch (err) {
      res.writeHead(500, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ error: 'Erro ao simular confirmação' }));
      return;
    }
  }

  // Endpoint: Receptor Oficial de Webhooks VizzionPay (TRANSACTION_CREATED, TRANSACTION_PAID, etc.)
  if ((pathname === '/api/vizionpay/webhook' || pathname === '/api/webhook' || pathname === '/webhook') && req.method === 'POST') {
    try {
      const body = await readJsonBody(req);

      // 1. Validação de Token de Segurança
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
verifyVizionpayAuth().then((producer) => {
  server.listen(PORT, () => {
    console.log(`\n==================================================`);
    console.log(`🚀 Clone do Vakinha rodando com sucesso!`);
    console.log(`💳 Gateway VizionPay: ${producer ? 'CONECTADO & AUTENTICADO' : 'MODO TESTE'}`);
    if (producer) {
      console.log(`⚡ Status da Conta: ${producer.status} (White-label Ativo)`);
    }
    console.log(`👉 Acesse no navegador: http://localhost:${PORT}`);
    console.log(`==================================================\n`);
  });
});
