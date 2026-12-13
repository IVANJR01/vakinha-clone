document.addEventListener('DOMContentLoaded', () => {
  const campaigns = typeof VAKINHA_CAMPAIGNS !== 'undefined' ? VAKINHA_CAMPAIGNS : [];
  const params = new URLSearchParams(window.location.search);
  const requestedId = parseInt(params.get('v') || params.get('campanha') || '', 10);
  const requestedAmount = parseFloat(params.get('valor') || '');

  const campaign = (!isNaN(requestedId) && campaigns.find((c) => c.id === requestedId)) || campaigns[0] || null;
  let selectedAmount = Number.isFinite(requestedAmount) && requestedAmount >= 1 ? Math.round(requestedAmount) : 30;
  let pollTimer = null;
  let countdownTimer = null;
  let countdownSeconds = 15 * 60;

  const formatBRL = (val) => new Intl.NumberFormat('pt-BR', {
    style: 'currency',
    currency: 'BRL'
  }).format(val);

  const trackMeta = (eventName, data) => {
    try {
      if (typeof window.fbq === 'function') {
        if (data) window.fbq('track', eventName, data);
        else window.fbq('track', eventName);
      }
    } catch (e) {}
  };

  if (campaign) {
    const thumbEl = document.getElementById('upsellCampaignThumb');
    const catEl = document.getElementById('upsellCampaignCategory');
    const titleEl = document.getElementById('upsellCampaignTitle');
    const progEl = document.getElementById('upsellCampaignProgress');

    if (thumbEl && /^https?:\/\//i.test(campaign.image || '')) {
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

  const startCountdown = () => {
    clearInterval(countdownTimer);
    countdownSeconds = 15 * 60;
    const el = document.getElementById('upsellCountdown');
    const tick = () => {
      const min = Math.floor(countdownSeconds / 60);
      const sec = countdownSeconds % 60;
      if (el) el.textContent = `${String(min).padStart(2, '0')}:${String(sec).padStart(2, '0')}`;
      if (countdownSeconds <= 0) {
        clearInterval(countdownTimer);
        clearInterval(pollTimer);
        const st = document.getElementById('upsellStatusText');
        if (st) st.textContent = 'Tempo expirado. Gere um novo código Pix.';
      } else {
        countdownSeconds--;
      }
    };
    tick();
    countdownTimer = setInterval(tick, 1000);
  };

  const startPolling = (txId, amount) => {
    clearInterval(pollTimer);
    pollTimer = setInterval(async () => {
      try {
        const res = await fetch(`/api/payment/status/${encodeURIComponent(txId)}`);
        if (!res.ok) return;
        const data = await res.json();
        if (data.status === 'paid' || data.status === 'confirmed') {
          clearInterval(pollTimer);
          clearInterval(countdownTimer);
          document.getElementById('upsellStepSelect').style.display = 'none';
          document.getElementById('upsellStepPix').style.display = 'none';
          document.getElementById('upsellStepSuccess').style.display = 'block';
          trackMeta('Purchase', {
            content_ids: campaign ? [String(campaign.id)] : [],
            content_name: campaign ? `${campaign.title} (Upsell)` : 'Upsell Solidario',
            currency: 'BRL',
            value: Number(amount) || 0
          });
        }
      } catch (e) {}
    }, 2500);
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
            campaignId: campaign ? campaign.id : 1,
            amount,
            openValue: true,
            payer: {
              name: 'Apoiador Anônimo',
              email: 'contato@vakbr.org',
              cpf: '',
              phone: ''
            },
            method: 'pix'
          })
        });

        if (!res.ok) throw new Error('Falha ao gerar Pix');
        const data = await res.json();

        document.getElementById('upsellPixAmount').textContent = formatBRL(amount);
        document.getElementById('upsellQrImg').src = data.qrCodeDataUrl;
        document.getElementById('upsellPixInput').value = data.pixCopiaECola;
        document.getElementById('upsellStatusText').textContent = 'Aguardando pagamento no app do seu banco...';

        document.getElementById('upsellStepSelect').style.display = 'none';
        document.getElementById('upsellStepPix').style.display = 'block';

        startCountdown();
        startPolling(data.transactionId, amount);

        trackMeta('AddPaymentInfo', {
          content_ids: campaign ? [String(campaign.id)] : [],
          currency: 'BRL',
          value: amount
        });
      } catch (err) {
        alert('Não foi possível gerar o código Pix agora. Tente novamente.');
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
      clearInterval(pollTimer);
      clearInterval(countdownTimer);
      document.getElementById('upsellStepPix').style.display = 'none';
      document.getElementById('upsellStepSelect').style.display = 'block';
    });
  }
});
