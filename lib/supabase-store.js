'use strict';

const crypto = require('crypto');

const DEFAULT_PAYOUT_TERMS =
  'Repasse ao beneficiário em até 5 dias úteis após liquidação bancária confirmada.';

class SupabasePostgresStore {
  constructor({ supabaseUrl, serviceRoleKey, fetchImpl = global.fetch }) {
    if (!supabaseUrl || !serviceRoleKey) {
      throw new Error('SUPABASE_URL e SUPABASE_SERVICE_ROLE_KEY são obrigatórios.');
    }
    this.baseUrl = String(supabaseUrl).replace(/\/+$/, '');
    this.serviceRoleKey = String(serviceRoleKey).trim();
    this.fetchImpl = fetchImpl;
  }

  async _request(path, { method = 'GET', body, prefer } = {}) {
    const headers = {
      apikey: this.serviceRoleKey,
      Authorization: `Bearer ${this.serviceRoleKey}`,
      'Content-Type': 'application/json'
    };
    if (prefer) headers.Prefer = prefer;

    const res = await this.fetchImpl(`${this.baseUrl}/rest/v1/${path}`, {
      method,
      headers,
      body: body !== undefined ? JSON.stringify(body) : undefined
    });

    const text = await res.text();
    let json = null;
    try {
      json = text ? JSON.parse(text) : null;
    } catch {
      json = { raw: text };
    }

    if (!res.ok) {
      const msg = (json && (json.message || json.error || json.hint)) || `Supabase HTTP ${res.status}`;
      const err = new Error(msg);
      err.status = res.status;
      err.details = json;
      throw err;
    }
    return json;
  }

  async listActiveCampaigns() {
    const rows = await this._request(
      'campaigns?status=eq.active&select=id,organization_id,slug,title,category,category_name,description,full_description,beneficiary_name,beneficiary_document_masked,city,state,cover_url,creator_avatar_url,goal_cents,gross_collected_cents,fee_collected_cents,net_collected_cents,donors_count,status,is_spotlight,organizations(legal_name,trade_name,cnpj,platform_fee_bps,payout_terms,support_email)&order=is_spotlight.desc,id.asc'
    );
    return (rows || []).map(mapDbCampaignToPublic);
  }

  async getCampaignById(campaignId) {
    const idNum = Number(campaignId);
    if (!Number.isInteger(idNum) || idNum <= 0) return null;
    const rows = await this._request(
      `campaigns?id=eq.${idNum}&select=*,organizations(legal_name,trade_name,cnpj,platform_fee_bps,payout_terms,support_email)&limit=1`
    );
    return rows && rows[0] ? mapDbCampaignToPublic(rows[0]) : null;
  }

  async createTransaction(tx) {
    const rows = await this._request('payment_transactions', {
      method: 'POST',
      prefer: 'return=representation',
      body: {
        id: tx.id,
        public_code: tx.publicCode,
        campaign_id: tx.campaignId,
        organization_id: tx.organizationId,
        provider: tx.provider,
        provider_tx_id: tx.providerTxId || null,
        expected_gross_cents: tx.expectedGrossCents,
        paid_gross_cents: null,
        fee_bps: tx.feeBps,
        fee_amount_cents: tx.feeAmountCents,
        net_amount_cents: tx.netAmountCents,
        payer_name: tx.payerName,
        payer_email: tx.payerEmail,
        payer_document_hash: tx.payerDocumentHash,
        pix_copy_paste: tx.pixCopyPaste,
        pix_e2e_id: null,
        status: 'pending',
        meta_event_id: tx.metaEventId,
        expires_at: tx.expiresAt
      }
    });
    return rows && rows[0] ? mapDbTx(rows[0]) : tx;
  }

  async getTransactionByAnyId(idOrProviderTxId) {
    const clean = encodeURIComponent(String(idOrProviderTxId || '').trim());
    if (!clean) return null;
    const isUuid = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(idOrProviderTxId);
    const filter = isUuid
      ? `id=eq.${clean}`
      : `or=(public_code.eq.${clean},provider_tx_id.eq.${clean})`;
    const rows = await this._request(
      `payment_transactions?${filter}&select=*,campaigns(title,beneficiary_name,beneficiary_document_masked),organizations(legal_name,trade_name,cnpj,payout_terms)&limit=1`
    );
    return rows && rows[0] ? mapDbTx(rows[0]) : null;
  }

  async confirmPaymentAtomic({ provider, providerEventId, transactionId, paidGrossCents, pixE2eId, rawPayload }) {
    return this._request('rpc/confirm_pix_payment_atomic', {
      method: 'POST',
      body: {
        p_provider: provider,
        p_provider_event_id: providerEventId,
        p_transaction_id: transactionId,
        p_paid_gross_cents: paidGrossCents,
        p_pix_e2e_id: pixE2eId || null,
        p_raw_payload: rawPayload || {}
      }
    });
  }

  async cancelPaymentAtomic({ provider, providerEventId, transactionId, rawPayload }) {
    return this._request('rpc/cancel_pix_payment_atomic', {
      method: 'POST',
      body: {
        p_provider: provider,
        p_provider_event_id: providerEventId,
        p_transaction_id: transactionId,
        p_raw_payload: rawPayload || {}
      }
    });
  }

  async reversePaymentAtomic({ provider, providerEventId, transactionId, reversalKind, rawPayload }) {
    return this._request('rpc/reverse_pix_payment_atomic', {
      method: 'POST',
      body: {
        p_provider: provider,
        p_provider_event_id: providerEventId,
        p_transaction_id: transactionId,
        p_reversal_kind: reversalKind,
        p_raw_payload: rawPayload || {}
      }
    });
  }

  async reconcileLedger() {
    return this._request('rpc/reconcile_financial_ledger', {
      method: 'POST',
      body: {}
    });
  }

  async markMetaCapiSent(transactionId) {
    return this._request('rpc/mark_meta_capi_sent', {
      method: 'POST',
      body: { p_transaction_id: transactionId }
    });
  }

  async getPlatformInfo() {
    const rows = await this._request(
      'organizations?select=legal_name,trade_name,cnpj,platform_fee_bps,payout_terms,support_email&order=created_at.asc&limit=1'
    );
    const org = rows && rows[0];
    return {
      tradeName: org?.trade_name || 'VK Solidária',
      legalName: org?.legal_name || process.env.OPERATOR_LEGAL_NAME || '',
      cnpj: org?.cnpj || process.env.OPERATOR_CNPJ || '',
      platformFeeBps: Number(org?.platform_fee_bps ?? process.env.PLATFORM_FEE_BPS ?? 699),
      payoutTerms: org?.payout_terms || process.env.PAYOUT_TERMS || DEFAULT_PAYOUT_TERMS,
      supportEmail: org?.support_email || 'contato@vakbr.org'
    };
  }

  async appendAuditLog({ actorType, actorId, action, resourceType, resourceId, metadata }) {
    return this._request('audit_logs', {
      method: 'POST',
      body: {
        actor_type: actorType,
        actor_id: actorId || null,
        action,
        resource_type: resourceType,
        resource_id: String(resourceId || ''),
        metadata: metadata || {}
      }
    });
  }

  async saveContactMessage({ name, email, topic, message }) {
    return this._request('contact_messages', {
      method: 'POST',
      prefer: 'return=representation',
      body: { name, email, topic, message }
    });
  }
}

/**
 * Store transacional em memória com mutex real para testes automatizados
 * (simula bloqueio pessimista FOR UPDATE e unicidade ON CONFLICT do Postgres
 * sem executar pagamentos nem tocar produção).
 */
class TransactionalMemoryStore {
  constructor({ campaigns = [], organization = null } = {}) {
    this.organization = organization || {
      id: '00000000-0000-4000-8000-000000000001',
      legalName: process.env.OPERATOR_LEGAL_NAME || 'VK PAGAMENTOS SOLIDARIOS LTDA (HOMOLOGACAO)',
      tradeName: 'VK Solidária',
      cnpj: process.env.OPERATOR_CNPJ || '00.000.000/0001-00',
      platformFeeBps: Number(process.env.PLATFORM_FEE_BPS || 699),
      payoutTerms: process.env.PAYOUT_TERMS || DEFAULT_PAYOUT_TERMS,
      supportEmail: 'contato@vakbr.org'
    };
    this.campaigns = new Map();
    for (const c of campaigns) {
      const id = Number(c.id);
      this.campaigns.set(id, {
        id,
        organizationId: this.organization.id,
        slug: c.slug,
        title: c.title,
        category: c.category,
        categoryName: c.categoryName,
        description: c.description,
        fullDescription: c.fullDescription,
        beneficiaryName: c.beneficiaryName || c.creator,
        beneficiaryDocumentMasked: c.beneficiaryDocumentMasked || '***.***.***-**',
        city: c.city,
        state: c.state,
        image: c.image,
        creator: c.creator,
        creatorAvatar: c.creatorAvatar,
        goalCents: Math.round(Number(c.goal || 0) * 100),
        grossCollectedCents: Number(c.grossCollectedCents || 0),
        feeCollectedCents: Number(c.feeCollectedCents || 0),
        netCollectedCents: Number(c.netCollectedCents || 0),
        donorsCount: Number(c.donorsCount || 0),
        status: c.status || 'active',
        isSpotlight: Boolean(c.isSpotlight),
        organization: this.organization
      });
    }
    this.transactions = new Map();
    this.webhookEvents = new Set();
    this.ledger = [];
    this.auditLogs = [];
    this.contactMessages = [];
    this._mutexQueue = Promise.resolve();
  }

  _withLock(fn) {
    const run = this._mutexQueue.then(() => fn());
    this._mutexQueue = run.catch(() => {});
    return run;
  }

  async listActiveCampaigns() {
    return Array.from(this.campaigns.values())
      .filter((c) => c.status === 'active')
      .map((c) => formatMemoryCampaign(c));
  }

  async getCampaignById(campaignId) {
    const c = this.campaigns.get(Number(campaignId));
    return c ? formatMemoryCampaign(c) : null;
  }

  async createTransaction(tx) {
    return this._withLock(async () => {
      const record = {
        ...tx,
        status: 'pending',
        paidGrossCents: null,
        pixE2eId: null,
        paidAt: null,
        metaCapiSentAt: null,
        reversedAt: null,
        createdAt: new Date().toISOString()
      };
      this.transactions.set(record.id, record);
      return { ...record };
    });
  }

  async getTransactionByAnyId(idOrProviderTxId) {
    const key = String(idOrProviderTxId || '').trim();
    if (!key) return null;
    for (const tx of this.transactions.values()) {
      if (tx.id === key || tx.publicCode === key || (tx.providerTxId && tx.providerTxId === key)) {
        const camp = this.campaigns.get(tx.campaignId);
        return {
          ...tx,
          campaignTitle: camp ? camp.title : null,
          beneficiaryName: camp ? camp.beneficiaryName : null,
          beneficiaryDocumentMasked: camp ? camp.beneficiaryDocumentMasked : null,
          operatorLegalName: this.organization.legalName,
          operatorTradeName: this.organization.tradeName,
          operatorCnpj: this.organization.cnpj,
          payoutTerms: this.organization.payoutTerms
        };
      }
    }
    return null;
  }

  async confirmPaymentAtomic({ provider, providerEventId, transactionId, paidGrossCents, pixE2eId, rawPayload }) {
    return this._withLock(async () => {
      const eventKey = `${provider}:${providerEventId}`;
      if (this.webhookEvents.has(eventKey)) {
        return { ok: true, idempotent: true };
      }
      this.webhookEvents.add(eventKey);

      const tx = this.transactions.get(transactionId);
      if (!tx) {
        this.auditLogs.push({
          actorType: 'webhook',
          actorId: provider,
          action: 'orphan_transaction_rejected',
          resourceType: 'payment_transaction',
          resourceId: String(transactionId),
          metadata: rawPayload || {}
        });
        return { ok: false, error: 'transaction_not_found' };
      }

      if (tx.status === 'paid') {
        return { ok: true, idempotent: true, already_paid: true, transaction_id: tx.id };
      }

      if (['canceled', 'refunded', 'chargedback', 'amount_mismatch'].includes(tx.status)) {
        this.auditLogs.push({
          actorType: 'webhook',
          actorId: provider,
          action: 'invalid_state_transition_blocked',
          resourceType: 'payment_transaction',
          resourceId: tx.id,
          metadata: { current_status: tx.status }
        });
        return { ok: false, error: 'invalid_transaction_state', status: tx.status };
      }

      if (paidGrossCents === null || paidGrossCents === undefined || Number(paidGrossCents) !== tx.expectedGrossCents) {
        tx.status = 'amount_mismatch';
        tx.paidGrossCents = paidGrossCents;
        tx.pixE2eId = pixE2eId || tx.pixE2eId;
        this.auditLogs.push({
          actorType: 'webhook',
          actorId: provider,
          action: 'amount_mismatch_rejected',
          resourceType: 'payment_transaction',
          resourceId: tx.id,
          metadata: { expected_cents: tx.expectedGrossCents, paid_cents: paidGrossCents }
        });
        return { ok: false, error: 'amount_mismatch' };
      }

      const camp = this.campaigns.get(tx.campaignId);
      if (!camp || camp.status !== 'active') {
        this.auditLogs.push({
          actorType: 'webhook',
          actorId: provider,
          action: 'inactive_or_missing_campaign_blocked',
          resourceType: 'campaign',
          resourceId: String(tx.campaignId),
          metadata: { transaction_id: tx.id }
        });
        return { ok: false, error: 'campaign_not_active' };
      }

      tx.status = 'paid';
      tx.paidGrossCents = Number(paidGrossCents);
      tx.pixE2eId = pixE2eId || null;
      tx.paidAt = new Date().toISOString();

      this.ledger.push(
        {
          id: crypto.randomUUID(),
          transactionId: tx.id,
          campaignId: tx.campaignId,
          organizationId: tx.organizationId,
          entryType: 'donation_gross',
          amountCents: tx.expectedGrossCents,
          createdAt: tx.paidAt
        },
        {
          id: crypto.randomUUID(),
          transactionId: tx.id,
          campaignId: tx.campaignId,
          organizationId: tx.organizationId,
          entryType: 'platform_fee',
          amountCents: tx.feeAmountCents,
          createdAt: tx.paidAt
        },
        {
          id: crypto.randomUUID(),
          transactionId: tx.id,
          campaignId: tx.campaignId,
          organizationId: tx.organizationId,
          entryType: 'campaign_net',
          amountCents: tx.netAmountCents,
          createdAt: tx.paidAt
        }
      );

      camp.grossCollectedCents += tx.expectedGrossCents;
      camp.feeCollectedCents += tx.feeAmountCents;
      camp.netCollectedCents += tx.netAmountCents;
      camp.donorsCount += 1;

      this.auditLogs.push({
        actorType: 'webhook',
        actorId: provider,
        action: 'payment_confirmed',
        resourceType: 'payment_transaction',
        resourceId: tx.id,
        metadata: {
          campaign_id: tx.campaignId,
          gross_cents: tx.expectedGrossCents,
          fee_cents: tx.feeAmountCents,
          net_cents: tx.netAmountCents,
          pix_e2e_id: tx.pixE2eId
        }
      });

      return {
        ok: true,
        transaction_id: tx.id,
        campaign_id: tx.campaignId,
        meta_event_id: tx.metaEventId,
        gross_cents: tx.expectedGrossCents,
        fee_cents: tx.feeAmountCents,
        net_cents: tx.netAmountCents
      };
    });
  }

  async cancelPaymentAtomic({ provider, providerEventId, transactionId }) {
    return this._withLock(async () => {
      const eventKey = `${provider}:${providerEventId}`;
      if (this.webhookEvents.has(eventKey)) {
        return { ok: true, idempotent: true };
      }
      this.webhookEvents.add(eventKey);

      const tx = this.transactions.get(transactionId);
      if (!tx) return { ok: false, error: 'transaction_not_found' };
      if (tx.status !== 'pending') return { ok: true, ignored: true, status: tx.status };

      tx.status = 'canceled';
      this.auditLogs.push({
        actorType: 'webhook',
        actorId: provider,
        action: 'payment_canceled',
        resourceType: 'payment_transaction',
        resourceId: tx.id,
        metadata: {}
      });
      return { ok: true, transaction_id: tx.id, status: 'canceled' };
    });
  }

  async reversePaymentAtomic({ provider, providerEventId, transactionId, reversalKind }) {
    return this._withLock(async () => {
      if (!['refund', 'chargeback'].includes(reversalKind)) {
        throw new Error(`Tipo de estorno inválido: ${reversalKind}`);
      }
      const eventKey = `${provider}:${providerEventId}`;
      if (this.webhookEvents.has(eventKey)) {
        return { ok: true, idempotent: true };
      }
      this.webhookEvents.add(eventKey);

      const tx = this.transactions.get(transactionId);
      if (!tx) return { ok: false, error: 'transaction_not_found' };
      if (tx.status !== 'paid') {
        return { ok: false, error: 'cannot_reverse_non_paid_tx', status: tx.status };
      }

      const targetStatus = reversalKind === 'refund' ? 'refunded' : 'chargedback';
      const prefix = reversalKind === 'refund' ? 'refund' : 'chargeback';
      tx.status = targetStatus;
      tx.reversedAt = new Date().toISOString();

      this.ledger.push(
        {
          id: crypto.randomUUID(),
          transactionId: tx.id,
          campaignId: tx.campaignId,
          organizationId: tx.organizationId,
          entryType: `${prefix}_gross`,
          amountCents: -tx.expectedGrossCents,
          createdAt: tx.reversedAt
        },
        {
          id: crypto.randomUUID(),
          transactionId: tx.id,
          campaignId: tx.campaignId,
          organizationId: tx.organizationId,
          entryType: `${prefix}_fee`,
          amountCents: -tx.feeAmountCents,
          createdAt: tx.reversedAt
        },
        {
          id: crypto.randomUUID(),
          transactionId: tx.id,
          campaignId: tx.campaignId,
          organizationId: tx.organizationId,
          entryType: `${prefix}_net`,
          amountCents: -tx.netAmountCents,
          createdAt: tx.reversedAt
        }
      );

      const camp = this.campaigns.get(tx.campaignId);
      if (camp) {
        camp.grossCollectedCents = Math.max(0, camp.grossCollectedCents - tx.expectedGrossCents);
        camp.feeCollectedCents = Math.max(0, camp.feeCollectedCents - tx.feeAmountCents);
        camp.netCollectedCents = Math.max(0, camp.netCollectedCents - tx.netAmountCents);
        camp.donorsCount = Math.max(0, camp.donorsCount - 1);
      }

      this.auditLogs.push({
        actorType: 'webhook',
        actorId: provider,
        action: `payment_${targetStatus}`,
        resourceType: 'payment_transaction',
        resourceId: tx.id,
        metadata: { gross_cents: tx.expectedGrossCents, net_cents: tx.netAmountCents }
      });

      return { ok: true, transaction_id: tx.id, status: targetStatus };
    });
  }

  async reconcileLedger() {
    return this._withLock(async () => {
      const results = [];
      for (const camp of this.campaigns.values()) {
        const entries = this.ledger.filter((e) => e.campaignId === camp.id);
        const lGross = entries
          .filter((e) => ['donation_gross', 'refund_gross', 'chargeback_gross'].includes(e.entryType))
          .reduce((acc, e) => acc + e.amountCents, 0);
        const lFee = entries
          .filter((e) => ['platform_fee', 'refund_fee', 'chargeback_fee'].includes(e.entryType))
          .reduce((acc, e) => acc + e.amountCents, 0);
        const lNet = entries
          .filter((e) => ['campaign_net', 'refund_net', 'chargeback_net'].includes(e.entryType))
          .reduce((acc, e) => acc + e.amountCents, 0);

        const balanced =
          camp.grossCollectedCents === lGross &&
          camp.feeCollectedCents === lFee &&
          camp.netCollectedCents === lNet &&
          lGross === lFee + lNet;

        results.push({
          campaign_id: camp.id,
          campaign_gross_cents: camp.grossCollectedCents,
          ledger_gross_cents: lGross,
          campaign_fee_cents: camp.feeCollectedCents,
          ledger_fee_cents: lFee,
          campaign_net_cents: camp.netCollectedCents,
          ledger_net_cents: lNet,
          is_balanced: balanced
        });
      }
      return results;
    });
  }

  async appendAuditLog({ actorType, actorId, action, resourceType, resourceId, metadata }) {
    const entry = {
      id: crypto.randomUUID(),
      actorType,
      actorId: actorId || null,
      action,
      resourceType,
      resourceId: String(resourceId || ''),
      metadata: metadata || {},
      createdAt: new Date().toISOString()
    };
    this.auditLogs.push(entry);
    return entry;
  }

  async saveContactMessage(msg) {
    const saved = { id: crypto.randomUUID(), ...msg, createdAt: new Date().toISOString() };
    this.contactMessages.push(saved);
    return saved;
  }

  async markMetaCapiSent(transactionId) {
    return this._withLock(async () => {
      const tx = this.transactions.get(transactionId);
      if (!tx || tx.status !== 'paid' || tx.metaCapiSentAt) return false;
      tx.metaCapiSentAt = new Date().toISOString();
      return true;
    });
  }

  async getPlatformInfo() {
    return {
      tradeName: this.organization.tradeName,
      legalName: this.organization.legalName,
      cnpj: this.organization.cnpj,
      platformFeeBps: this.organization.platformFeeBps,
      payoutTerms: this.organization.payoutTerms,
      supportEmail: this.organization.supportEmail
    };
  }
}

function formatMemoryCampaign(c) {
  const goalBRL = Number((c.goalCents / 100).toFixed(2));
  const netBRL = Number((c.netCollectedCents / 100).toFixed(2));
  const grossBRL = Number((c.grossCollectedCents / 100).toFixed(2));
  return {
    id: c.id,
    organizationId: c.organizationId,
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
    goal: goalBRL,
    goalCents: c.goalCents,
    collectedValue: netBRL,
    grossCollectedCents: c.grossCollectedCents,
    grossCollectedValue: grossBRL,
    feeCollectedCents: c.feeCollectedCents,
    netCollectedCents: c.netCollectedCents,
    collectedPercentValue: c.goalCents > 0 ? Math.min(100, Number(((c.netCollectedCents / c.goalCents) * 100).toFixed(1))) : 0,
    donorsCount: c.donorsCount,
    status: c.status,
    isSpotlight: c.isSpotlight,
    organization: c.organization
  };
}

function mapDbCampaignToPublic(row) {
  const org = row.organizations || {};
  const goalCents = Number(row.goal_cents || 0);
  const netCents = Number(row.net_collected_cents || 0);
  const grossCents = Number(row.gross_collected_cents || 0);
  return {
    id: Number(row.id),
    organizationId: row.organization_id,
    slug: row.slug,
    title: row.title,
    category: row.category,
    categoryName: row.category_name,
    description: row.description,
    fullDescription: row.full_description,
    beneficiaryName: row.beneficiary_name,
    beneficiaryDocumentMasked: row.beneficiary_document_masked,
    city: row.city,
    state: row.state,
    image: row.cover_url,
    creator: row.beneficiary_name,
    creatorAvatar: row.creator_avatar_url,
    goal: Number((goalCents / 100).toFixed(2)),
    goalCents,
    collectedValue: Number((netCents / 100).toFixed(2)),
    grossCollectedCents: grossCents,
    grossCollectedValue: Number((grossCents / 100).toFixed(2)),
    feeCollectedCents: Number(row.fee_collected_cents || 0),
    netCollectedCents: netCents,
    collectedPercentValue: goalCents > 0 ? Math.min(100, Number(((netCents / goalCents) * 100).toFixed(1))) : 0,
    donorsCount: Number(row.donors_count || 0),
    status: row.status,
    isSpotlight: Boolean(row.is_spotlight),
    organization: {
      id: row.organization_id,
      legalName: org.legal_name || process.env.OPERATOR_LEGAL_NAME || '',
      tradeName: org.trade_name || 'VK Solidária',
      cnpj: org.cnpj || process.env.OPERATOR_CNPJ || '',
      platformFeeBps: Number(org.platform_fee_bps ?? process.env.PLATFORM_FEE_BPS ?? 699),
      payoutTerms: org.payout_terms || DEFAULT_PAYOUT_TERMS,
      supportEmail: org.support_email || 'contato@vakbr.org'
    }
  };
}

function mapDbTx(row) {
  const camp = row.campaigns || {};
  const org = row.organizations || {};
  return {
    id: row.id,
    publicCode: row.public_code,
    campaignId: Number(row.campaign_id),
    organizationId: row.organization_id,
    provider: row.provider,
    providerTxId: row.provider_tx_id,
    expectedGrossCents: Number(row.expected_gross_cents),
    paidGrossCents: row.paid_gross_cents !== null ? Number(row.paid_gross_cents) : null,
    feeBps: Number(row.fee_bps),
    feeAmountCents: Number(row.fee_amount_cents),
    netAmountCents: Number(row.net_amount_cents),
    pixCopyPaste: row.pix_copy_paste,
    pixE2eId: row.pix_e2e_id,
    status: row.status,
    metaEventId: row.meta_event_id,
    expiresAt: row.expires_at,
    paidAt: row.paid_at,
    reversedAt: row.reversed_at,
    createdAt: row.created_at,
    campaignTitle: camp.title || null,
    beneficiaryName: camp.beneficiary_name || null,
    beneficiaryDocumentMasked: camp.beneficiary_document_masked || null,
    operatorLegalName: org.legal_name || process.env.OPERATOR_LEGAL_NAME || '',
    operatorTradeName: org.trade_name || 'VK Solidária',
    operatorCnpj: org.cnpj || process.env.OPERATOR_CNPJ || '',
    payoutTerms: org.payout_terms || DEFAULT_PAYOUT_TERMS
  };
}

module.exports = {
  SupabasePostgresStore,
  TransactionalMemoryStore,
  DEFAULT_PAYOUT_TERMS
};
