document.addEventListener('DOMContentLoaded', () => {
  let campaigns = typeof PLATFORM_CAMPAIGNS !== 'undefined' ? PLATFORM_CAMPAIGNS : [];
  const params = new URLSearchParams(window.location.search);
  const requestedId = parseInt(params.get('v') || params.get('campanha') || '', 10);
  const requestedAmount = parseFloat(params.get('valor') || '');

  let campaign = (!isNaN(requestedId) && campaigns.find((c) => c.id === requestedId)) || campaigns[0] || null;
  let selectedAmount = Number.isFinite(requestedAmount) && requestedAmount >= 1 ? Math.round(requestedAmount) : 30;
  let pollTimer = null;
  let countdownTimer = null;
  let countdownSeconds = 15 * 60;

  const isValidCpfClient = (cpfRaw) => {
    const cpf = String(cpfRaw || '').replace(/\D/g, '');
    if (cpf.length !== 11 || /^(\d)\1{10}$/.test(cpf)) return false;
    let sum = 0;
    for (let i = 0; i < 9; i++) sum += Number(cpf[i]) * (10 - i);
    let rem = 11 - (sum % 11);
    if (rem >= 10) rem = 0;
    if (rem !== Number(cpf[9])) return false;
    sum = 0;
    for (let i = 0; i < 10; i++) sum += Number(cpf[i]) * (11 - i);
    rem = 11 - (sum % 11);
    if (rem >= 10) rem = 0;
    return rem === Number(cpf[10]);
  };

  const formatBRL = (val) => new Intl.NumberFormat('pt-BR', {
    style: 'currency',
    currency: 'BRL'
  }).format(val);

  const trackMeta = (eventName, data) => {
    try {
      if (typeof window.fbq === 'function') {
        if (data && data.eventID) {
          const { eventID, ...cleanData } = data;
          window.fbq('track', eventName, cleanData, { eventID });
        } else if (data) {
          window.fbq('track', eventName, data);
        } else {
          window.fbq('track', eventName);
        }
      }
    } catch (e) {}
  };

  if (campaign) {
    const thumbEl = document.getElementById('upsellCampaignThumb');
    const catEl = document.getElementById('upsellCampaignCategory');
    const titleEl = document.getElementById('upsellCampaignTitle');
    const progEl = document.getElementById('upsellCampaignProgress');

    if (thumbEl && /^(https?:\/\/|assets\/)/i.test(campaign.image || '')) {
      thumbEl.src = campaign.image;
    }
    if (catEl) catEl.textContent = campaign.categoryName || 'Campanha solidária';
    if (titleEl) titleEl.textContent = campaign.title || 'Campanha em destaque';
    if (progEl) {
      progEl.textContent = `${formatBRL(campaign.collectedValue || 0)} arrecadados de ${formatBRL(campaign.goal || 0)}`;
    }
  }

  const customInput = document.getElementById('upsellCustomInput');
  const generateBtn = document.getElementById('upsellGeneratePixBtn');
  const tierButtons = document.querySelectorAll('.upsell-tier-btn');

  const syncAmountUI = (val) => {
    selectedAmount = val;
    if (customInput) customInput.value = val > 0 ? String(val) : '';
    if (generateBtn) {
      generateBtn.textContent = `GERAR PIX DE ${formatBRL(val > 0 ? val : 1)}`;
    }
    const grossCents = Math.round((val > 0 ? val : 1) * 100);
    const feeBps = Number(campaign?.organization?.platformFeeBps ?? 699);
    const feeCents = Math.round((grossCents * feeBps) / 10000);
    const netCents = grossCents - feeCents;
    const tpGross = document.getElementById('upsellTpGross');
    const tpFee = document.getElementById('upsellTpFee');
    const tpNet = document.getElementById('upsellTpNet');
    const tpOp = document.getElementById('upsellTpOperator');
    if (tpGross) tpGross.textContent = formatBRL(grossCents / 100);
    if (tpFee) tpFee.textContent = formatBRL(feeCents / 100);
    if (tpNet) tpNet.textContent = formatBRL(netCents / 100);
    if (tpOp && campaign?.organization) {
      tpOp.textContent = campaign.organization.legalName
        ? `${campaign.organization.legalName}${campaign.organization.cnpj ? ' • CNPJ ' + campaign.organization.cnpj : ''}`
        : (campaign.organization.tradeName || 'VK Solidária');
    }
    tierButtons.forEach((btn) => {
      btn.classList.toggle('active', parseFloat(btn.dataset.val) === val);
    });
  };

  syncAmountUI(selectedAmount);

  tierButtons.forEach((btn) => {
    btn.addEventListener('click', () => {
      const val = parseFloat(btn.dataset.val) || 30;
      syncAmountUI(val);
    });
  });

  if (customInput) {
    customInput.addEventListener('input', (e) => {
      const val = parseFloat(e.target.value) || 0;
      selectedAmount = val;
      if (generateBtn) {
        generateBtn.textContent = `GERAR PIX DE ${formatBRL(val >= 1 ? val : 1)}`;
      }
      tierButtons.forEach((btn) => {
        btn.classList.toggle('active', parseFloat(btn.dataset.val) === val);
      });
    });
  }

  let stopPollingFn = null;

  const startCountdown = (expiresAtIso = null) => {
    clearInterval(countdownTimer);
    let targetMs = Date.now() + 15 * 60 * 1000;
    if (expiresAtIso) {
      const parsedMs = new Date(expiresAtIso).getTime();
      if (Number.isFinite(parsedMs) && parsedMs > Date.now()) targetMs = parsedMs;
    }
    const el = document.getElementById('upsellCountdown');
    const tick = () => {
      countdownSeconds = Math.max(0, Math.floor((targetMs - Date.now()) / 1000));
      const hours = Math.floor(countdownSeconds / 3600);
      const min = Math.floor((countdownSeconds % 3600) / 60);
      const sec = countdownSeconds % 60;
      if (el) {
        el.textContent = hours > 0
          ? `${String(hours).padStart(2, '0')}:${String(min).padStart(2, '0')}:${String(sec).padStart(2, '0')}`
          : `${String(min).padStart(2, '0')}:${String(sec).padStart(2, '0')}`;
      }
      if (countdownSeconds <= 0) {
        clearInterval(countdownTimer);
        if (typeof stopPollingFn === 'function') stopPollingFn();
        const st = document.getElementById('upsellStatusText');
        if (st) st.textContent = 'Tempo expirado. Gere um novo código Pix.';
      }
    };
    tick();
    countdownTimer = setInterval(tick, 1000);
  };

  const startPolling = (txId, amount, statusToken = '') => {
    if (typeof stopPollingFn === 'function') stopPollingFn();
    clearInterval(pollTimer);
    let terminal = false;
    let inFlight = false;
    const tokenQuery = statusToken ? `?token=${encodeURIComponent(statusToken)}` : '';

    const pollNow = async () => {
      if (terminal || inFlight) return;
      inFlight = true;
      try {
        const res = await fetch(`/api/payment/status/${encodeURIComponent(txId)}${tokenQuery}`);
        if (!res.ok) return;
        const data = await res.json();
        if (data.status === 'paid' && !terminal) {
          terminal = true;
          if (typeof stopPollingFn === 'function') stopPollingFn();
          clearInterval(countdownTimer);
          document.getElementById('upsellStepSelect').style.display = 'none';
          document.getElementById('upsellStepPix').style.display = 'none';
          document.getElementById('upsellStepSuccess').style.display = 'block';
          trackMeta('Purchase', {
            content_ids: campaign ? [String(campaign.id)] : [],
            content_name: campaign ? `${campaign.title} (Contribuição Adicional)` : 'Contribuicao Adicional VK',
            currency: 'BRL',
            value: (Number(data.grossCents || 0) / 100) || Number(amount) || 0,
            eventID: data.metaEventId || undefined
          });
        } else if (data.status === 'processing') {
          const st = document.getElementById('upsellStatusText');
          if (st) st.textContent = 'Pagamento identificado! Finalizando confirmação...';
        } else if ((data.status === 'canceled' || data.status === 'amount_mismatch') && !terminal) {
          terminal = true;
          if (typeof stopPollingFn === 'function') stopPollingFn();
          clearInterval(countdownTimer);
          const st = document.getElementById('upsellStatusText');
          if (st) st.textContent = 'Este código Pix expirou ou foi cancelado. Gere uma nova contribuição.';
        }
      } catch (e) {
      } finally {
        inFlight = false;
      }
    };

    const onReturn = () => {
      if (!document.hidden) pollNow();
    };
    document.addEventListener('visibilitychange', onReturn);
    window.addEventListener('focus', onReturn);
    pollTimer = setInterval(pollNow, 2500);

    stopPollingFn = () => {
      clearInterval(pollTimer);
      pollTimer = null;
      document.removeEventListener('visibilitychange', onReturn);
      window.removeEventListener('focus', onReturn);
    };
  };

  if (generateBtn) {
    generateBtn.addEventListener('click', async () => {
      const amount = selectedAmount >= 1 ? selectedAmount : 30;
      generateBtn.disabled = true;
      generateBtn.textContent = 'GERANDO CÓDIGO PIX...';

      trackMeta('InitiateCheckout', {
        content_ids: campaign ? [String(campaign.id)] : [],
        currency: 'BRL',
        value: amount
      });

      try {
        const res = await fetch('/api/payment/create-payment', {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({
            campaignId: campaign ? campaign.id : 5333124,
            amount,
            openValue: false,
            payer: {},
            method: 'pix'
          })
        });

        const data = await res.json();
        if (!res.ok) throw new Error(data.error || 'Falha ao gerar Pix');

        document.getElementById('upsellPixAmount').textContent = formatBRL(amount);
        document.getElementById('upsellQrImg').src = data.qrCodeDataUrl;
        document.getElementById('upsellPixInput').value = data.pixCopiaECola;
        document.getElementById('upsellStatusText').textContent = 'Aguardando pagamento no app do seu banco...';

        document.getElementById('upsellStepSelect').style.display = 'none';
        document.getElementById('upsellStepPix').style.display = 'block';

        startCountdown(data.expiresAt || null);
        startPolling(data.transactionId, amount, data.statusToken || '');

        trackMeta('AddPaymentInfo', {
          content_ids: campaign ? [String(campaign.id)] : [],
          currency: 'BRL',
          value: amount
        });
      } catch (err) {
        alert(err?.message || 'Não foi possível gerar o código Pix agora. Tente novamente.');
      } finally {
        generateBtn.disabled = false;
        syncAmountUI(amount);
      }
    });
  }

  const copyBtn = document.getElementById('upsellCopyCta');
  if (copyBtn) {
    copyBtn.addEventListener('click', () => {
      const input = document.getElementById('upsellPixInput');
      const txt = document.getElementById('upsellCopyCtaText');
      if (!input || !input.value) return;
      input.select();
      input.setSelectionRange(0, 99999);
      if (navigator.clipboard && navigator.clipboard.writeText) {
        navigator.clipboard.writeText(input.value).catch(() => document.execCommand('copy'));
      } else {
        document.execCommand('copy');
      }
      copyBtn.classList.add('copied');
      if (txt) txt.textContent = '✅ CÓDIGO COPIADO!';
      setTimeout(() => {
        copyBtn.classList.remove('copied');
        if (txt) txt.textContent = 'COPIAR CÓDIGO PIX';
      }, 3500);
    });
  }

  const backBtn = document.getElementById('upsellBackBtn');
  if (backBtn) {
    backBtn.addEventListener('click', () => {
      if (typeof stopPollingFn === 'function') stopPollingFn();
      clearInterval(countdownTimer);
      document.getElementById('upsellStepPix').style.display = 'none';
      document.getElementById('upsellStepSelect').style.display = 'block';
    });
  }
});
