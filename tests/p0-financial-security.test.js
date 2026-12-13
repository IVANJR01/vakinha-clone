'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const http = require('node:http');
const crypto = require('node:crypto');

const { createApp } = require('../server');
const { TransactionalMemoryStore } = require('../lib/supabase-store');
const { isValidCPF, calculateDonationSplit } = require('../lib/financial-service');

// CPF matematicamente válido gerado apenas para payload de teste local (sem pagamento real)
const TEST_VALID_CPF = '52998224725';
const TEST_XPAG_SECRET = 'whsec_test_xpag_9a8b7c6d5e4f';
const TEST_STRIPE_SECRET = 'whsec_test_stripe_1a2b3c4d5e';
const TEST_ADMIN_TOKEN = 'adm_test_reconcile_token_xyz';

function makeValidPixEmv(amountBRL) {
  const amt = Number(amountBRL).toFixed(2);
  return `00020126330014br.gov.bcb.pix0111test@vakbr520400005303986540${String(amt.length).padStart(1, '0')}${amt}5802BR5911VK SOLIDARIA6009SAO PAULO62070503VK16304ABCD`;
}

function signHmacSha256(secret, bodyStr) {
  return crypto.createHmac('sha256', secret).update(bodyStr).digest('hex');
}

function createTestEnvironment({ gatewayOverride } = {}) {
  const store = new TransactionalMemoryStore({
    campaigns: [
      {
        id: 100101,
        slug: 'campanha-teste-1',
        title: 'Campanha Teste P0',
        category: 'health-treatments',
        categoryName: 'Saúde / Tratamentos',
        description: 'Descrição teste',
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
    ]
  });

  const gateway = gatewayOverride || {
    provider: 'xpag',
    async createCharge({ transactionId, amountBRL }) {
      return {
        providerTxId: `xpag_tx_${transactionId.slice(0, 8)}`,
        pixCopyPaste: makeValidPixEmv(amountBRL),
        qrCodeDataUrl: 'data:image/png;base64,iVBORw0KGgo='
      };
    }
  };

  const fakeStripeClient = {
    webhooks: {
      constructEvent(rawBody, sigHeader, secret) {
        const expected = signHmacSha256(secret, Buffer.isBuffer(rawBody) ? rawBody.toString('utf8') : rawBody);
        if (!sigHeader || sigHeader !== `t=123,v1=${expected}`) {
          throw new Error('Invalid Stripe signature');
        }
        return JSON.parse(rawBody.toString('utf8'));
      }
    }
  };

  const handler = createApp({
    store,
    gateway,
    stripeClient: fakeStripeClient,
    disableRateLimit: true,
    secrets: {
      stripeWebhookSecret: TEST_STRIPE_SECRET,
      xpagWebhookSecret: TEST_XPAG_SECRET,
      atomopayWebhookSecret: TEST_XPAG_SECRET,
      vizzionpayWebhookSecret: TEST_XPAG_SECRET
    },
    env: {
      NODE_ENV: 'test',
      ADMIN_AUDIT_TOKEN: TEST_ADMIN_TOKEN
    }
  });

  return { store, handler };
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

async function createDonation(baseUrl, amount = 100, campaignId = 100101) {
  const res = await fetch(`${baseUrl}/api/payment/create-payment`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({
      campaignId,
      amount,
      openValue: true, // Servidor deve ignorar e impor valor exato (openValue=false)
      payer: {
        name: 'Maria Apoiadora Teste',
        email: 'maria@exemplo.org',
        cpf: TEST_VALID_CPF
      }
    })
  });
  return { status: res.status, data: await res.json() };
}

test('1. Webhook sem assinatura deve ser rejeitado (401) sem alterar saldo', async () => {
  const { store, handler } = createTestEnvironment();
  await withServer(handler, async (baseUrl) => {
    const created = await createDonation(baseUrl, 50);
    assert.equal(created.status, 200);

    const payload = JSON.stringify({
      event_id: 'evt_no_sig_1',
      external_id: created.data.transactionId,
      status: 'paid',
      amount: 50
    });

    const resXpag = await fetch(`${baseUrl}/api/webhooks/xpag`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: payload
    });
    assert.equal(resXpag.status, 401);

    const resStripe = await fetch(`${baseUrl}/api/webhooks/stripe`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: payload
    });
    assert.equal(resStripe.status, 401);

    const camp = await store.getCampaignById(100101);
    assert.equal(camp.grossCollectedCents, 0);
    assert.equal(store.ledger.length, 0);
  });
});

test('2. Webhook com assinatura inválida deve ser rejeitado (401) e auditado', async () => {
  const { store, handler } = createTestEnvironment();
  await withServer(handler, async (baseUrl) => {
    const created = await createDonation(baseUrl, 50);
    const payload = JSON.stringify({
      event_id: 'evt_bad_sig_1',
      external_id: created.data.transactionId,
      status: 'paid',
      amount: 50
    });

    const res = await fetch(`${baseUrl}/api/webhooks/xpag`, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        'x-webhook-signature': 'sha256=' + '0'.repeat(64)
      },
      body: payload
    });
    assert.equal(res.status, 401);

    const resStripe = await fetch(`${baseUrl}/api/webhooks/stripe`, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        'stripe-signature': 't=123,v1=assinatura_falsa'
      },
      body: payload
    });
    assert.equal(resStripe.status, 401);

    const camp = await store.getCampaignById(100101);
    assert.equal(camp.grossCollectedCents, 0);
    assert.ok(store.auditLogs.some((l) => l.action === 'webhook_auth_rejected'));
  });
});

test('3. Webhook válido processado uma única vez separa bruto, comissão e líquido no ledger imutável', async () => {
  const { store, handler } = createTestEnvironment();
  await withServer(handler, async (baseUrl) => {
    const created = await createDonation(baseUrl, 100);
    assert.equal(created.status, 200);
    assert.equal(created.data.openValue, false);
    assert.equal(created.data.transparency.grossCents, 10000);
    assert.equal(created.data.transparency.feeCents, 699);
    assert.equal(created.data.transparency.netCents, 9301);

    const payload = JSON.stringify({
      event_id: 'evt_valid_100',
      external_id: created.data.transactionId,
      status: 'paid',
      amount: 100,
      e2e_id: 'E12345678202612130001'
    });

    const res = await fetch(`${baseUrl}/api/webhooks/xpag`, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        'x-webhook-signature': `sha256=${signHmacSha256(TEST_XPAG_SECRET, payload)}`
      },
      body: payload
    });
    assert.equal(res.status, 200);
    const body = await res.json();
    assert.equal(body.ok, true);
    assert.equal(body.gross_cents, 10000);
    assert.equal(body.fee_cents, 699);
    assert.equal(body.net_cents, 9301);

    const camp = await store.getCampaignById(100101);
    assert.equal(camp.grossCollectedCents, 10000);
    assert.equal(camp.feeCollectedCents, 699);
    assert.equal(camp.netCollectedCents, 9301);
    assert.equal(camp.donorsCount, 1);
    assert.equal(store.ledger.length, 3);

    const rec = await fetch(`${baseUrl}/api/internal/reconciliation`, {
      headers: { Authorization: `Bearer ${TEST_ADMIN_TOKEN}` }
    });
    assert.equal(rec.status, 200);
    const recJson = await rec.json();
    assert.equal(recJson.ok, true);
    assert.equal(recJson.unbalancedCount, 0);
  });
});

test('4. Webhook duplicado não duplica saldo nem lançamentos no ledger', async () => {
  const { store, handler } = createTestEnvironment();
  await withServer(handler, async (baseUrl) => {
    const created = await createDonation(baseUrl, 40);
    const payload = JSON.stringify({
      event_id: 'evt_dup_40',
      external_id: created.data.transactionId,
      status: 'paid',
      amount: 40
    });
    const sig = `sha256=${signHmacSha256(TEST_XPAG_SECRET, payload)}`;

    const res1 = await fetch(`${baseUrl}/api/webhooks/xpag`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', 'x-webhook-signature': sig },
      body: payload
    });
    const res2 = await fetch(`${baseUrl}/api/webhooks/xpag`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', 'x-webhook-signature': sig },
      body: payload
    });

    assert.equal(res1.status, 200);
    assert.equal(res2.status, 200);
    const body2 = await res2.json();
    assert.equal(body2.idempotent, true);

    const camp = await store.getCampaignById(100101);
    assert.equal(camp.grossCollectedCents, 4000);
    assert.equal(camp.donorsCount, 1);
    assert.equal(store.ledger.length, 3);
  });
});

test('5. Pagamento pendente e polling repetido não geram arrecadação', async () => {
  const { store, handler } = createTestEnvironment();
  await withServer(handler, async (baseUrl) => {
    const created = await createDonation(baseUrl, 75);
    assert.equal(created.status, 200);

    for (let i = 0; i < 3; i++) {
      const st = await fetch(`${baseUrl}/api/payment/status/${created.data.transactionId}`);
      assert.equal(st.status, 200);
      const stJson = await st.json();
      assert.equal(stJson.status, 'pending');
      assert.equal(stJson.metaEventId, null);
    }

    const camp = await store.getCampaignById(100101);
    assert.equal(camp.grossCollectedCents, 0);
    assert.equal(camp.donorsCount, 0);
    assert.equal(store.ledger.length, 0);
  });
});

test('6. Pagamento cancelado não gera arrecadação e bloqueia confirmação posterior', async () => {
  const { store, handler } = createTestEnvironment();
  await withServer(handler, async (baseUrl) => {
    const created = await createDonation(baseUrl, 60);
    const cancelPayload = JSON.stringify({
      event_id: 'evt_cancel_60',
      external_id: created.data.transactionId,
      status: 'canceled',
      amount: 60
    });

    const resCancel = await fetch(`${baseUrl}/api/webhooks/xpag`, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        'x-webhook-signature': `sha256=${signHmacSha256(TEST_XPAG_SECRET, cancelPayload)}`
      },
      body: cancelPayload
    });
    assert.equal(resCancel.status, 200);

    const paidAfterCancelPayload = JSON.stringify({
      event_id: 'evt_paid_after_cancel_60',
      external_id: created.data.transactionId,
      status: 'paid',
      amount: 60
    });
    const resPaidAfter = await fetch(`${baseUrl}/api/webhooks/xpag`, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        'x-webhook-signature': `sha256=${signHmacSha256(TEST_XPAG_SECRET, paidAfterCancelPayload)}`
      },
      body: paidAfterCancelPayload
    });
    assert.equal(resPaidAfter.status, 409);

    const camp = await store.getCampaignById(100101);
    assert.equal(camp.grossCollectedCents, 0);
    assert.equal(store.ledger.length, 0);
  });
});

test('7. Valor Pix divergente não confirma transação nem credita campanha', async () => {
  const { store, handler } = createTestEnvironment();
  await withServer(handler, async (baseUrl) => {
    const created = await createDonation(baseUrl, 50);
    const mismatchPayload = JSON.stringify({
      event_id: 'evt_mismatch_1',
      external_id: created.data.transactionId,
      status: 'paid',
      amount: 1 // Esperado 50.00, liquidado 1.00
    });

    const res = await fetch(`${baseUrl}/api/webhooks/xpag`, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        'x-webhook-signature': `sha256=${signHmacSha256(TEST_XPAG_SECRET, mismatchPayload)}`
      },
      body: mismatchPayload
    });
    assert.equal(res.status, 422);
    const json = await res.json();
    assert.equal(json.error, 'amount_mismatch');

    const tx = await store.getTransactionByAnyId(created.data.transactionId);
    assert.equal(tx.status, 'amount_mismatch');
    const camp = await store.getCampaignById(100101);
    assert.equal(camp.grossCollectedCents, 0);
    assert.equal(store.ledger.length, 0);
  });
});

test('8. Campanha inexistente e webhook órfão não recebem crédito', async () => {
  const { store, handler } = createTestEnvironment();
  await withServer(handler, async (baseUrl) => {
    const missingCamp = await createDonation(baseUrl, 50, 999999);
    assert.equal(missingCamp.status, 404);

    const orphanPayload = JSON.stringify({
      event_id: 'evt_orphan_999',
      external_id: '00000000-0000-4000-8000-999999999999',
      status: 'paid',
      amount: 50
    });
    const resOrphan = await fetch(`${baseUrl}/api/webhooks/xpag`, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        'x-webhook-signature': `sha256=${signHmacSha256(TEST_XPAG_SECRET, orphanPayload)}`
      },
      body: orphanPayload
    });
    assert.equal(resOrphan.status, 404);

    const camp1 = await store.getCampaignById(100101);
    assert.equal(camp1.grossCollectedCents, 0);
    assert.equal(store.ledger.length, 0);
  });
});

test('9. Frontend tentando alterar saldo, simular pagamento, enviar CPF inválido ou URL no Copia e Cola é bloqueado', async () => {
  const { store, handler } = createTestEnvironment();
  await withServer(handler, async (baseUrl) => {
    const resMutate = await fetch(`${baseUrl}/api/campaigns/100101`, {
      method: 'PATCH',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ collectedValue: 999999, net_collected_cents: 99999900 })
    });
    assert.equal(resMutate.status, 403);

    const resConfirm = await fetch(`${baseUrl}/api/payment/confirm`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ status: 'paid' })
    });
    assert.equal(resConfirm.status, 403);

    const resSim = await fetch(`${baseUrl}/api/payment/simulate-paid`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ transactionId: 'fake' })
    });
    assert.equal(resSim.status, 410);

    // CPF inválido bloqueado (sem fallback gerador de CPF)
    const badCpf = await fetch(`${baseUrl}/api/payment/create-payment`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        campaignId: 100101,
        amount: 25,
        payer: { name: 'Teste', email: 't@exemplo.org', cpf: '11111111111' }
      })
    });
    assert.equal(badCpf.status, 400);
    assert.equal(isValidCPF('11111111111'), false);

    // Gateway retornando URL HTTPS no lugar de código Pix EMV é bloqueado com 503
    const urlFallbackEnv = createTestEnvironment({
      gatewayOverride: {
        provider: 'vizzionpay',
        async createCharge() {
          return {
            providerTxId: 'vp_url_bad',
            pixCopyPaste: 'https://checkout.exemplo.com/oferta',
            qrCodeDataUrl: 'data:image/png;base64,abc'
          };
        }
      }
    });
    await withServer(urlFallbackEnv.handler, async (badGwUrl) => {
      const resBadPix = await createDonation(badGwUrl, 25);
      assert.equal(resBadPix.status, 503);
    });

    const camp = await store.getCampaignById(100101);
    assert.equal(camp.grossCollectedCents, 0);
  });
});

test('10. Concorrência, múltiplas instâncias serverless e estorno mantêm conciliação exata', async () => {
  const sharedStore = new TransactionalMemoryStore({
    campaigns: [
      {
        id: 100101,
        slug: 'campanha-concorrencia',
        title: 'Campanha Concorrência',
        category: 'health-treatments',
        categoryName: 'Saúde / Tratamentos',
        description: 'Teste',
        fullDescription: '<p>Teste</p>',
        beneficiaryName: 'Instituto Teste',
        beneficiaryDocumentMasked: '**.***.***/0001-**',
        city: 'São Paulo',
        state: 'SP',
        image: 'assets/cover-saude.svg',
        creator: 'Instituto Teste',
        creatorAvatar: 'assets/avatar-1.svg',
        goal: 5000,
        status: 'active'
      }
    ]
  });

  const sharedGateway = {
    provider: 'xpag',
    async createCharge({ transactionId, amountBRL }) {
      return {
        providerTxId: `xp_${transactionId}`,
        pixCopyPaste: makeValidPixEmv(amountBRL),
        qrCodeDataUrl: 'data:image/png;base64,iVBORw0KGgo='
      };
    }
  };

  const makeInstance = () =>
    createApp({
      store: sharedStore,
      gateway: sharedGateway,
      disableRateLimit: true,
      secrets: { xpagWebhookSecret: TEST_XPAG_SECRET },
      env: { NODE_ENV: 'test', ADMIN_AUDIT_TOKEN: TEST_ADMIN_TOKEN }
    });

  // Duas instâncias HTTP independentes simulando 2 workers serverless Vercel
  const instanceA = makeInstance();
  const instanceB = makeInstance();

  await withServer(instanceA, async (urlA) => {
    await withServer(instanceB, async (urlB) => {
      const tx1 = await createDonation(urlA, 80);
      const tx2 = await createDonation(urlB, 20);
      assert.equal(tx1.status, 200);
      assert.equal(tx2.status, 200);

      // 10 disparos concorrentes do mesmo pagamento divididos entre Instância A e Instância B
      const payloadTx1 = JSON.stringify({
        event_id: 'evt_concurrent_tx1',
        external_id: tx1.data.transactionId,
        status: 'paid',
        amount: 80
      });
      const sig1 = `sha256=${signHmacSha256(TEST_XPAG_SECRET, payloadTx1)}`;

      const payloadTx2 = JSON.stringify({
        event_id: 'evt_concurrent_tx2',
        external_id: tx2.data.transactionId,
        status: 'paid',
        amount: 20
      });
      const sig2 = `sha256=${signHmacSha256(TEST_XPAG_SECRET, payloadTx2)}`;

      const raceRequests = [];
      for (let i = 0; i < 5; i++) {
        raceRequests.push(
          fetch(`${urlA}/api/webhooks/xpag`, {
            method: 'POST',
            headers: { 'Content-Type': 'application/json', 'x-webhook-signature': sig1 },
            body: payloadTx1
          }),
          fetch(`${urlB}/api/webhooks/xpag`, {
            method: 'POST',
            headers: { 'Content-Type': 'application/json', 'x-webhook-signature': sig1 },
            body: payloadTx1
          })
        );
      }
      raceRequests.push(
        fetch(`${urlB}/api/webhooks/xpag`, {
          method: 'POST',
          headers: { 'Content-Type': 'application/json', 'x-webhook-signature': sig2 },
          body: payloadTx2
        })
      );

      const results = await Promise.all(raceRequests);
      assert.ok(results.every((r) => r.status === 200));

      let camp = await sharedStore.getCampaignById(100101);
      assert.equal(camp.grossCollectedCents, 10000); // 80 + 20 exatos (R$ 100,00)
      assert.equal(camp.donorsCount, 2);

      // Estorno (refund) da doação tx2 via webhook autenticado na Instância A
      const splitTx2 = calculateDonationSplit(20, 699);
      const refundPayload = JSON.stringify({
        event_id: 'evt_refund_tx2',
        external_id: tx2.data.transactionId,
        status: 'refunded',
        amount: 20
      });
      const refundRes = await fetch(`${urlA}/api/webhooks/xpag`, {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          'x-webhook-signature': `sha256=${signHmacSha256(TEST_XPAG_SECRET, refundPayload)}`
        },
        body: refundPayload
      });
      assert.equal(refundRes.status, 200);

      camp = await sharedStore.getCampaignById(100101);
      assert.equal(camp.grossCollectedCents, 8000);
      assert.equal(camp.netCollectedCents, 8000 - calculateDonationSplit(80, 699).feeAmountCents);
      assert.equal(camp.donorsCount, 1);
      assert.equal(splitTx2.expectedGrossCents, splitTx2.feeAmountCents + splitTx2.netAmountCents);

      // Conciliação final deve estar 100% balanceada
      const reconciliation = await sharedStore.reconcileLedger();
      assert.equal(reconciliation.length, 1);
      assert.equal(reconciliation[0].is_balanced, true);
    });
  });

  // Validação extra: quando REQUIRE_PERSISTENT_DB=true sem SUPABASE_URL, recusa pagamentos (503) em vez de usar RAM
  const prodNoDbHandler = createApp({
    env: { VERCEL: '1', NODE_ENV: 'production', REQUIRE_PERSISTENT_DB: 'true' },
    disableRateLimit: true
  });
  await withServer(prodNoDbHandler, async (prodUrl) => {
    const res = await createDonation(prodUrl, 25);
    assert.equal(res.status, 503);
    assert.equal(res.data.error, 'DATABASE_NOT_CONFIGURED');
  });
});
