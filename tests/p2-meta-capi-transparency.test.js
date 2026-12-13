'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const http = require('node:http');
const crypto = require('node:crypto');

const { createApp, createGatewayClient } = require('../server');
const { TransactionalMemoryStore } = require('../lib/supabase-store');

const TEST_VALID_CPF = '52998224725';
const TEST_XPAG_SECRET = 'whsec_test_capi_secret_123';

function signHmacSha256(secret, bodyStr) {
  return crypto.createHmac('sha256', secret).update(bodyStr).digest('hex');
}

async function withServer(handler, fn) {
  const server = http.createServer(handler);
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  const baseUrl = `http://127.0.0.1:${server.address().port}`;
  try {
    return await fn(baseUrl);
  } finally {
    await new Promise((resolve) => server.close(resolve));
  }
}

test('Meta CAPI dispara Purchase uma única vez via webhook autenticado e deduplica por event_id', async () => {
  const capiCalls = [];
  const store = new TransactionalMemoryStore({
    campaigns: [
      {
        id: 100101,
        slug: 'campanha-capi',
        title: 'Campanha CAPI Teste',
        category: 'health-treatments',
        categoryName: 'Saúde',
        description: 'Teste',
        fullDescription: '<p>Teste</p>',
        beneficiaryName: 'Instituto Teste',
        beneficiaryDocumentMasked: '**.***.***/0001-**',
        city: 'São Paulo',
        state: 'SP',
        image: 'assets/cover-saude.svg',
        creator: 'Instituto Teste',
        creatorAvatar: 'assets/avatar-1.svg',
        goal: 1000,
        status: 'active'
      }
    ],
    organization: {
      id: '00000000-0000-4000-8000-000000000001',
      legalName: 'OPERADORA EXEMPLO LTDA',
      tradeName: 'VK Solidária',
      cnpj: '12.345.678/0001-99',
      platformFeeBps: 699,
      payoutTerms: 'D+5 úteis após liquidação bancária.',
      supportEmail: 'contato@vakbr.org'
    }
  });

  const handler = createApp({
    store,
    disableRateLimit: true,
    secrets: { xpagWebhookSecret: TEST_XPAG_SECRET },
    gateway: {
      provider: 'xpag',
      async createCharge({ transactionId }) {
        return {
          providerTxId: `xp_${transactionId}`,
          pixCopyPaste: '00020126330014br.gov.bcb.pix0111test@vakbr520400005303986540550.005802BR5902VK6009SAO PAULO6304ABCD',
          qrCodeDataUrl: 'data:image/png;base64,iVBORw0KGgo='
        };
      }
    },
    metaCapiConfig: {
      pixelId: '1679805890559317',
      accessToken: 'capi_test_token',
      eventSourceUrl: 'https://www.vakbr.org/',
      async fetchImpl(url, opts) {
        capiCalls.push({ url, body: JSON.parse(opts.body) });
        return {
          ok: true,
          status: 200,
          async json() {
            return { events_received: 1 };
          }
        };
      }
    }
  });

  await withServer(handler, async (baseUrl) => {
    // 1. Transparência pública (/api/platform-info)
    const infoRes = await fetch(`${baseUrl}/api/platform-info`);
    assert.equal(infoRes.status, 200);
    const info = await infoRes.json();
    assert.equal(info.legalName, 'OPERADORA EXEMPLO LTDA');
    assert.equal(info.cnpj, '12.345.678/0001-99');
    assert.equal(info.platformFeeBps, 699);

    // 2. Criar pagamento (pendente -> CAPI não dispara)
    const createRes = await fetch(`${baseUrl}/api/payment/create-payment`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        campaignId: 100101,
        amount: 50,
        payer: { name: 'João Teste', email: 'joao@exemplo.org', cpf: TEST_VALID_CPF }
      })
    });
    assert.equal(createRes.status, 200);
    const created = await createRes.json();
    assert.equal(capiCalls.length, 0);

    // 3. Webhook válido -> dispara CAPI Purchase 1x com mesmo event_id
    const payload = JSON.stringify({
      event_id: 'evt_capi_paid_1',
      external_id: created.transactionId,
      status: 'paid',
      amount: 50
    });
    const sig = `sha256=${signHmacSha256(TEST_XPAG_SECRET, payload)}`;

    const wh1 = await fetch(`${baseUrl}/api/webhooks/xpag`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', 'x-webhook-signature': sig },
      body: payload
    });
    assert.equal(wh1.status, 200);
    assert.equal(capiCalls.length, 1);
    assert.equal(capiCalls[0].body.data[0].event_name, 'Purchase');
    assert.equal(capiCalls[0].body.data[0].event_id, created.metaEventId);
    assert.equal(capiCalls[0].body.data[0].custom_data.value, 50);

    // 4. Reenvio duplicado -> CAPI não dispara novamente
    const wh2 = await fetch(`${baseUrl}/api/webhooks/xpag`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', 'x-webhook-signature': sig },
      body: payload
    });
    assert.equal(wh2.status, 200);
    assert.equal(capiCalls.length, 1);

    // 5. Formulário de contato real (/api/contact)
    const badContact = await fetch(`${baseUrl}/api/contact`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ name: 'A', email: 'invalido', message: 'oi' })
    });
    assert.equal(badContact.status, 400);

    const okContact = await fetch(`${baseUrl}/api/contact`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        name: 'Maria Contato',
        email: 'maria@exemplo.org',
        topic: 'Privacidade / LGPD',
        message: 'Gostaria de confirmar meu registro.'
      })
    });
    assert.equal(okContact.status, 201);
    assert.equal(store.contactMessages.length, 1);

    // 6. Checkout direto sem preencher nome/email/CPF (1-clique) gera Pix com valor exato
    const directRes = await fetch(`${baseUrl}/api/payment/create-payment`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        campaignId: 100101,
        amount: 25,
        openValue: true,
        payer: {}
      })
    });
    assert.equal(directRes.status, 200);
    const directData = await directRes.json();
    assert.equal(directData.openValue, false);
    assert.equal(directData.transparency.grossCents, 2500);
  });
});

test('Stripe Pix usa Tentativa 1 (return_url) e Tentativa 2 (payment_method_types sem return_url) corretamente', async () => {
  const calls = [];
  const fakeStripe = {
    paymentIntents: {
      async create(params) {
        calls.push(params);
        if (!params.payment_method_types) {
          throw new Error('return_url requires automatic_payment_methods');
        }
        return {
          id: 'pi_test_pix_123',
          next_action: {
            pix_display_qr_code: {
              data: '00020126330014br.gov.bcb.pix0111stripe@vakbr520400005303986540525.005802BR5906STRIPE6009SAO PAULO62070503VK16304ABCD',
              image_url_png: 'https://qr.stripe.com/test.png'
            }
          }
        };
      }
    }
  };
  const gw = createGatewayClient({ env: { GATEWAY_PROVIDER: 'stripe', SITE_URL: 'https://www.vakbr.org' }, stripeClient: fakeStripe });
  const charge = await gw.createCharge({
    transactionId: 'tx_1',
    publicCode: 'VK-TEST-1',
    amountBRL: 25,
    amountCents: 2500,
    payer: { name: 'Apoiador Direto', email: 'nao-informado@vakbr.org', cpf: null }
  });
  assert.equal(calls.length, 2);
  assert.equal(calls[0].return_url, 'https://www.vakbr.org/');
  assert.deepEqual(calls[1].payment_method_types, ['pix']);
  assert.equal(calls[1].return_url, undefined);
  assert.equal(charge.providerTxId, 'pi_test_pix_123');
});
