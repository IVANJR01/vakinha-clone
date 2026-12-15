// VK Solidária Platform Application Logic
document.addEventListener('DOMContentLoaded', () => {
  // App State
  let campaigns = typeof PLATFORM_CAMPAIGNS !== 'undefined' ? [...PLATFORM_CAMPAIGNS] : [];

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

  const refreshCampaignsFromServer = async () => {
    try {
      const res = await fetch('/api/campaigns');
      if (!res.ok) return;
      const serverList = await res.json();
      if (Array.isArray(serverList) && serverList.length > 0) {
        campaigns = serverList;
        applyFilters();
      }
    } catch (e) {}
  };
  let filteredCampaigns = [...campaigns];
  let currentPage = 1;
  const itemsPerPage = 9;
  let activeCategory = 'all';
  let searchQuery = '';
  let activeSort = 'spotlight';
  let activeState = 'all';
  const likedCampaigns = new Set();
  let currentDonationCampaign = null;
  let selectedDonationAmount = 50;

  // DOM Elements
  const grid = document.getElementById('campaignsGrid');
  const countBadge = document.getElementById('campaignsCountBadge');
  const loadMoreBtn = document.getElementById('loadMoreBtn');
  const searchInput = document.getElementById('searchInput');
  const clearSearchBtn = document.getElementById('clearSearchBtn');
  const sortSelect = document.getElementById('sortSelect');
  const chipsContainer = document.getElementById('categoryChips');
  const toastContainer = document.getElementById('toastContainer');

  // Modals
  const donationModal = document.getElementById('donationModal');
  const detailModal = document.getElementById('detailModal');
  const createModal = document.getElementById('createModal');
  const filterModal = document.getElementById('filterModal');
  const mobileDrawer = document.getElementById('mobileDrawer');
  const mobileOverlay = document.getElementById('mobileDrawerOverlay');

  // Formatting utilities
  const formatCurrency = (val) => {
    return new Intl.NumberFormat('pt-BR', {
      style: 'currency',
      currency: 'BRL',
      minimumFractionDigits: 2,
      maximumFractionDigits: 2
    }).format(val);
  };

  const formatShortValue = (val) => {
    if (val >= 1000000) {
      const millions = (val / 1000000).toLocaleString('pt-BR', { maximumFractionDigits: 1 });
      return `${millions} mi`;
    }
    return formatCurrency(val);
  };

  // Security & HTML sanitization helpers
  const escapeHtml = (val) => {
    return String(val ?? '')
      .replace(/&/g, '&amp;')
      .replace(/</g, '&lt;')
      .replace(/>/g, '&gt;')
      .replace(/"/g, '&quot;')
      .replace(/'/g, '&#39;');
  };

  const sanitizeUrl = (url, fallback = '') => {
    const raw = String(url ?? '').trim();
    if (!raw) return fallback;
    if (/^(https?:\/\/|\/|assets\/|data:image\/(?:png|jpeg|jpg|gif|webp|svg\+xml);)/i.test(raw)) {
      return escapeHtml(raw);
    }
    return fallback;
  };

  const sanitizeHtmlFragment = (html) => {
    const tpl = document.createElement('template');
    tpl.innerHTML = String(html ?? '');
    const blockedTags = tpl.content.querySelectorAll('script, style, iframe, object, embed, link, meta, base, form');
    blockedTags.forEach((el) => el.remove());
    tpl.content.querySelectorAll('*').forEach((el) => {
      Array.from(el.attributes).forEach((attr) => {
        const name = attr.name.toLowerCase();
        const value = (attr.value || '').trim();
        if (name.startsWith('on') || name === 'srcdoc') {
          el.removeAttribute(attr.name);
        } else if ((name === 'href' || name === 'src' || name === 'xlink:href') && /^(javascript:|vbscript:|data:text)/i.test(value)) {
          el.removeAttribute(attr.name);
        }
      });
    });
    return tpl.innerHTML;
  };

  const trackMetaEvent = (eventName, params) => {
    try {
      if (typeof window.fbq === 'function') {
        if (params && params.eventID) {
          const { eventID, ...cleanParams } = params;
          window.fbq('track', eventName, cleanParams, { eventID });
        } else if (params) {
          window.fbq('track', eventName, params);
        } else {
          window.fbq('track', eventName);
        }
      }
    } catch (e) {}
  };

  const showToast = (message, type = 'info') => {
    const toast = document.createElement('div');
    toast.className = `toast ${type}`;
    toast.innerHTML = `
      <span>${type === 'success' ? '✓' : 'ℹ'}</span>
      <span>${escapeHtml(message)}</span>
    `;
    toastContainer.appendChild(toast);
    setTimeout(() => {
      toast.style.opacity = '0';
      toast.style.transform = 'translateY(20px)';
      toast.style.transition = 'all 0.3s ease';
      setTimeout(() => toast.remove(), 300);
    }, 3500);
  };

  // Filter & Sort Logic
  const applyFilters = () => {
    filteredCampaigns = campaigns.filter(c => {
      // Category filter
      if (activeCategory !== 'all' && c.categoryName !== activeCategory) {
        return false;
      }
      // State filter
      if (activeState !== 'all' && c.state !== activeState) {
        return false;
      }
      // Search query
      if (searchQuery.trim() !== '') {
        const q = searchQuery.toLowerCase();
        const matchesTitle = c.title.toLowerCase().includes(q);
        const matchesDesc = c.description.toLowerCase().includes(q);
        const matchesCreator = c.creator.toLowerCase().includes(q);
        const matchesId = c.id.toString().includes(q);
        if (!matchesTitle && !matchesDesc && !matchesCreator && !matchesId) {
          return false;
        }
      }
      return true;
    });

    // Sorting
    filteredCampaigns.sort((a, b) => {
      switch (activeSort) {
        case 'most_backed':
          return (b.donorsCount || 0) - (a.donorsCount || 0);
        case 'highest_collected':
          return b.collectedValue - a.collectedValue;
        case 'lowest_collected':
          return a.collectedValue - b.collectedValue;
        case 'highest_percent':
          return (b.collectedPercentValue || 0) - (a.collectedPercentValue || 0);
        case 'recent':
          return b.id - a.id;
        default: // spotlight
          return 0; // keeps initial spotlight curated order
      }
    });

    currentPage = 1;
    renderGrid();
  };

  // Render Campaign Cards
  const renderGrid = () => {
    const visibleCount = currentPage * itemsPerPage;
    const itemsToDisplay = filteredCampaigns.slice(0, visibleCount);

    countBadge.textContent = `${filteredCampaigns.length} campanhas encontradas`;

    if (itemsToDisplay.length === 0) {
      grid.innerHTML = `
        <div class="empty-state">
          <div class="empty-state-icon">🔍</div>
          <h3>Nenhuma campanha encontrada</h3>
          <p>Tente ajustar a sua busca ou remover alguns filtros para encontrar mais causas.</p>
          <button class="btn-create-campaign" onclick="resetFilters()">Limpar filtros</button>
        </div>
      `;
      loadMoreBtn.style.display = 'none';
      return;
    }

    grid.innerHTML = itemsToDisplay.map(c => {
      const isLiked = likedCampaigns.has(c.id);
      const percent = Math.min(100, Math.max(0, c.collectedPercentValue || 0)).toFixed(1);
      const formattedCollected = formatCurrency(c.collectedValue);
      const formattedGoal = formatShortValue(c.goal);
      const safeId = Number(c.id) || 0;
      const safeTitle = escapeHtml(c.title);
      const safeCategory = escapeHtml(c.categoryName);
      const safeCreator = escapeHtml(c.creator);
      const safeCity = escapeHtml(c.city);
      const safeState = escapeHtml(c.state);
      const safeImage = sanitizeUrl(c.image, 'assets/cover-padrao.svg');
      const safeCreatorAvatar = sanitizeUrl(c.creatorAvatar, 'assets/avatar-1.svg');

      return `
        <article class="campaign-card" data-id="${safeId}">
          <div class="card-image-wrap">
            <span class="card-category-tag">${safeCategory}</span>
            <img 
              src="${safeImage}" 
              alt="${safeTitle}" 
              loading="lazy" 
              onerror="this.onerror=null; this.src='assets/cover-padrao.svg';"
            />
            <button 
              type="button" 
              class="card-heart-btn ${isLiked ? 'liked' : ''}" 
              title="Apoiar com coração" 
              onclick="window.toggleLike(event, ${safeId})"
            >
              <svg width="20" height="20" viewBox="0 0 24 24" fill="${isLiked ? '#ff385c' : 'none'}" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round">
                <path d="M20.84 4.61a5.5 5.5 0 0 0-7.78 0L12 5.67l-1.06-1.06a5.5 5.5 0 0 0-7.78 7.78l1.06 1.06L12 21.23l7.78-7.78 1.06-1.06a5.5 5.5 0 0 0 0-7.78z"></path>
              </svg>
            </button>
          </div>

          <div class="card-body">
            <div class="card-id-row">
              <span class="card-id-badge">ID: ${safeId}</span>
              <span>${c.city ? `${safeCity}${c.state ? ' / ' + safeState : ''}` : ''}</span>
            </div>

            <h2 class="card-title" onclick="window.openDetailModal(${safeId})" title="${safeTitle}">
              ${safeTitle}
            </h2>

            <div class="card-creator-row">
              <img class="card-creator-avatar" src="${safeCreatorAvatar}" alt="${safeCreator}" onerror="this.src='assets/avatar-1.svg';" />
              <span class="card-creator-info">Por <strong>${safeCreator}</strong></span>
            </div>

            <div class="card-progress-section">
              <div class="card-values-row">
                <span class="collected-value">${formattedCollected}</span>
                <span class="goal-value">de ${formattedGoal}</span>
              </div>
              <div class="progress-track" title="${percent}% da meta alcançada">
                <div class="progress-fill" style="width: ${percent}%;"></div>
              </div>
            </div>

            <div class="card-stats-footer">
              <div class="donor-avatars-group" title="${Number(c.donorsCount) || 0} pessoas já ajudaram">
                ${(c.donorAvatars || []).slice(0, 3).map(avatar => `
                  <img src="${sanitizeUrl(avatar, 'assets/avatar-2.svg')}" alt="Doador" onerror="this.src='assets/avatar-2.svg';" />
                `).join('')}
                <span class="donors-count-text">${(Number(c.donorsCount) || 0).toLocaleString('pt-BR')} doações</span>
              </div>
              <button type="button" class="card-action-btn" onclick="window.openDonationModal(${safeId})">
                Ajudar com Pix
              </button>
            </div>
          </div>
        </article>
      `;
    }).join('');

    // Toggle Load More button
    if (visibleCount >= filteredCampaigns.length) {
      loadMoreBtn.style.display = 'none';
    } else {
      loadMoreBtn.style.display = 'inline-flex';
      loadMoreBtn.textContent = `Carregar mais campanhas (${filteredCampaigns.length - visibleCount} restantes)`;
    }
  };

  // Interactive Hearts / Likes
  window.toggleLike = (event, id) => {
    event.stopPropagation();
    const c = campaigns.find(item => item.id === id);
    if (!c) return;

    if (likedCampaigns.has(id)) {
      likedCampaigns.delete(id);
      c.stickersCount = Math.max(0, (c.stickersCount || 1) - 1);
      showToast('Coração removido da campanha.');
    } else {
      likedCampaigns.add(id);
      c.stickersCount = (c.stickersCount || 0) + 1;
      showToast(`Você enviou um coração para "${c.title}"! ❤️`, 'success');
    }
    renderGrid();
  };

  // Reset Filters
  window.resetFilters = () => {
    activeCategory = 'all';
    searchQuery = '';
    activeSort = 'spotlight';
    activeState = 'all';
    searchInput.value = '';
    clearSearchBtn.style.display = 'none';
    sortSelect.value = 'spotlight';
    
    document.querySelectorAll('.category-chip').forEach(chip => {
      chip.classList.toggle('active', chip.dataset.cat === 'all');
    });

    applyFilters();
  };

  // Event Listeners for Search
  searchInput.addEventListener('input', (e) => {
    searchQuery = e.target.value;
    clearSearchBtn.style.display = searchQuery ? 'block' : 'none';
    applyFilters();
  });

  clearSearchBtn.addEventListener('click', () => {
    searchInput.value = '';
    searchQuery = '';
    clearSearchBtn.style.display = 'none';
    applyFilters();
  });

  // Category Chips
  chipsContainer.addEventListener('click', (e) => {
    const chip = e.target.closest('.category-chip');
    if (!chip) return;
    
    document.querySelectorAll('.category-chip').forEach(c => c.classList.remove('active'));
    chip.classList.add('active');
    activeCategory = chip.dataset.cat;
    applyFilters();
  });

  // Sort Select
  sortSelect.addEventListener('change', (e) => {
    activeSort = e.target.value;
    applyFilters();
  });

  // Load More Button
  loadMoreBtn.addEventListener('click', () => {
    loadMoreBtn.classList.add('loading');
    loadMoreBtn.textContent = 'Carregando campanhas...';
    setTimeout(() => {
      currentPage++;
      renderGrid();
      loadMoreBtn.classList.remove('loading');
    }, 350);
  });

  // Detail Modal
  window.openDetailModal = (id) => {
    const c = campaigns.find(item => item.id === id);
    if (!c) return;

    const percent = Math.min(100, Math.max(0, c.collectedPercentValue || 0)).toFixed(1);

    document.getElementById('detailModalImage').src = c.image;
    document.getElementById('detailModalTag').textContent = c.categoryName;
    document.getElementById('detailModalTitle').textContent = c.title;
    document.getElementById('detailModalId').textContent = `ID: ${c.id}`;
    document.getElementById('detailModalLocation').textContent = `${c.city || ''} ${c.state ? '- ' + c.state : ''}`;
    document.getElementById('detailModalCreator').textContent = c.creator;
    document.getElementById('detailModalCreatorAvatar').src = c.creatorAvatar;
    document.getElementById('detailModalCollected').textContent = formatCurrency(c.collectedValue);
    document.getElementById('detailModalGoal').textContent = `Meta: ${formatCurrency(c.goal)}`;
    document.getElementById('detailModalProgress').style.width = `${percent}%`;
    document.getElementById('detailModalPercent').textContent = `${percent}%`;
    document.getElementById('detailModalDonors').textContent = `${c.donorsCount.toLocaleString('pt-BR')} apoiadores`;
    document.getElementById('detailModalDescription').innerHTML = sanitizeHtmlFragment(c.fullDescription || `<p>${escapeHtml(c.description)}</p>`);

    document.getElementById('detailModalDonateBtn').onclick = () => {
      closeAllModals();
      window.openDonationModal(c.id);
    };

    document.getElementById('detailModalShareBtn').onclick = () => {
      const shareUrl = `${window.location.origin}${window.location.pathname}?v=${c.id}`;
      if (navigator.share) {
        navigator.share({
          title: c.title,
          text: `Ajude nesta causa: ${c.title}`,
          url: shareUrl
        }).catch(() => {
          navigator.clipboard.writeText(shareUrl);
          showToast('Link da campanha copiado com sucesso! 📋', 'success');
        });
      } else {
        navigator.clipboard.writeText(shareUrl);
        showToast('Link da campanha copiado com sucesso! 📋', 'success');
      }
    };

    detailModal.classList.add('active');
    trackMetaEvent('ViewContent', {
      content_ids: [String(c.id)],
      content_name: c.title,
      content_category: c.categoryName,
      content_type: 'product'
    });
  };

  // Estado da transação Pix
  let activeVizionpayTxId = null;
  let vizionpayPollTimer = null;
  let vizionpayCountdownTimer = null;
  let vizionpayCountdownSeconds = 900; // 15 minutos
  let vizionpayExpiresAtMs = 0;
  let stopStatusPolling = null;
  let selectedMethod = 'pix';

  // Alternância de Método de Pagamento
  document.querySelectorAll('.payment-method-card').forEach(card => {
    card.addEventListener('click', () => {
      document.querySelectorAll('.payment-method-card').forEach(c => c.classList.remove('active'));
      card.classList.add('active');
      const radio = card.querySelector('input[type="radio"]');
      if (radio) radio.checked = true;
      selectedMethod = card.dataset.method || 'pix';
    });
  });

  // Atualizar preview do valor e transparência pré-pagamento
  const updateAmountDisplays = (val) => {
    const safeVal = Number(val) > 0 ? Number(val) : 0;
    const preview = document.getElementById('btnAmountPreview');
    if (preview) {
      preview.textContent = `Total: ${formatCurrency(safeVal)}`;
    }
    const feeBps = Number(currentDonationCampaign?.organization?.platformFeeBps ?? 699);
    const grossCents = Math.round(safeVal * 100);
    const feeCents = Math.round((grossCents * feeBps) / 10000);
    const netCents = Math.max(0, grossCents - feeCents);

    const tpGross = document.getElementById('tpGross');
    const tpFeePct = document.getElementById('tpFeePct');
    const tpFee = document.getElementById('tpFee');
    const tpNet = document.getElementById('tpNet');
    const tpOperator = document.getElementById('tpOperator');
    const tpBeneficiary = document.getElementById('tpBeneficiary');
    const tpPayoutTerms = document.getElementById('tpPayoutTerms');

    if (tpGross) tpGross.textContent = formatCurrency(grossCents / 100);
    if (tpFeePct) tpFeePct.textContent = `${(feeBps / 100).toFixed(2).replace('.', ',')}%`;
    if (tpFee) tpFee.textContent = formatCurrency(feeCents / 100);
    if (tpNet) tpNet.textContent = formatCurrency(netCents / 100);

    const org = currentDonationCampaign?.organization || {};
    if (tpOperator) {
      tpOperator.textContent = org.legalName
        ? `${org.legalName}${org.cnpj ? ' (CNPJ ' + org.cnpj + ')' : ''}`
        : (org.tradeName || 'VK Solidária');
    }
    if (tpBeneficiary && currentDonationCampaign) {
      tpBeneficiary.textContent = currentDonationCampaign.beneficiaryName || currentDonationCampaign.creator || '-';
    }
    if (tpPayoutTerms && org.payoutTerms) {
      tpPayoutTerms.textContent = org.payoutTerms;
    }
  };

  // Abrir Checkout VizionPay
  window.openDonationModal = (id) => {
    const c = campaigns.find(item => item.id === id);
    if (!c) return;
    currentDonationCampaign = c;
    selectedDonationAmount = 50;
    selectedMethod = 'pix';

    // Reseta etapas
    document.getElementById('vizionpayStep1').style.display = 'block';
    document.getElementById('vizionpayStepPix').style.display = 'none';
    document.getElementById('vizionpayStepSuccess').style.display = 'none';

    // Limpa timers anteriores
    clearInterval(vizionpayPollTimer);
    clearInterval(vizionpayCountdownTimer);

    // Preenche dados da campanha no modal
    document.getElementById('donationModalTitle').textContent = c.title;
    const thumb = document.getElementById('donationCampaignThumb');
    if (thumb) thumb.src = c.image;

    // Reset valor padrão (R$ 25)
    selectedDonationAmount = 25;
    document.getElementById('customAmountInput').value = '25';
    updateAmountDisplays(25);

    // Reset presets
    document.querySelectorAll('.donation-preset-btn').forEach(btn => {
      btn.classList.toggle('active', btn.dataset.val === '25');
    });

    // Reset método para Pix
    document.querySelectorAll('.payment-method-card').forEach(card => {
      const isPix = card.dataset.method === 'pix';
      card.classList.toggle('active', isPix);
      const radio = card.querySelector('input[type="radio"]');
      if (radio) radio.checked = isPix;
    });

    donationModal.classList.add('active');
    trackMetaEvent('InitiateCheckout', {
      content_ids: [String(c.id)],
      content_name: c.title,
      currency: 'BRL',
      value: 25
    });
  };

  // Presets de Doação
  document.querySelectorAll('.donation-preset-btn').forEach(btn => {
    btn.addEventListener('click', () => {
      document.querySelectorAll('.donation-preset-btn').forEach(b => b.classList.remove('active'));
      btn.classList.add('active');
      const val = parseFloat(btn.dataset.val);
      selectedDonationAmount = val;
      document.getElementById('customAmountInput').value = val;
      updateAmountDisplays(val);
    });
  });

  const customAmountInput = document.getElementById('customAmountInput');
  if (customAmountInput) {
    customAmountInput.addEventListener('input', (e) => {
      document.querySelectorAll('.donation-preset-btn').forEach(b => b.classList.remove('active'));
      const val = parseFloat(e.target.value) || 0;
      selectedDonationAmount = val;
      
      // Destaca o preset caso o valor digitado coincida
      document.querySelectorAll('.donation-preset-btn').forEach(b => {
        if (parseFloat(b.dataset.val) === val) {
          b.classList.add('active');
        }
      });
      updateAmountDisplays(val);
    });
  }

  // Timer Regressivo do Pix (sincronizado com relógio real Date.now() e expiresAt do provedor)
  const startVizionpayCountdown = (expiresAtIso = null) => {
    clearInterval(vizionpayCountdownTimer);
    let targetMs = Date.now() + 15 * 60 * 1000;
    if (expiresAtIso) {
      const parsedMs = new Date(expiresAtIso).getTime();
      if (Number.isFinite(parsedMs) && parsedMs > Date.now()) {
        targetMs = parsedMs;
      }
    }
    vizionpayExpiresAtMs = targetMs;
    const countdownEl = document.getElementById('vizionpayCountdown');

    const updateTimer = () => {
      vizionpayCountdownSeconds = Math.max(0, Math.floor((vizionpayExpiresAtMs - Date.now()) / 1000));
      const hours = Math.floor(vizionpayCountdownSeconds / 3600);
      const minutes = Math.floor((vizionpayCountdownSeconds % 3600) / 60);
      const seconds = vizionpayCountdownSeconds % 60;
      if (countdownEl) {
        countdownEl.textContent = hours > 0
          ? `${String(hours).padStart(2, '0')}:${String(minutes).padStart(2, '0')}:${String(seconds).padStart(2, '0')}`
          : `${String(minutes).padStart(2, '0')}:${String(seconds).padStart(2, '0')}`;
      }
      if (vizionpayCountdownSeconds <= 0) {
        clearInterval(vizionpayCountdownTimer);
        if (typeof stopStatusPolling === 'function') stopStatusPolling();
        const statusText = document.getElementById('vizionpayStatusText');
        if (statusText) statusText.textContent = 'Tempo expirado. Gere uma nova doação.';
      }
    };

    updateTimer();
    vizionpayCountdownTimer = setInterval(updateTimer, 1000);
  };

  // Polling de Status do Pagamento (com verificação instantânea ao retornar do app do banco)
  const startStatusPolling = (txId, statusToken = '') => {
    if (typeof stopStatusPolling === 'function') stopStatusPolling();
    clearInterval(vizionpayPollTimer);

    let handledTerminal = false;
    let inFlight = false;
    const tokenQuery = statusToken ? `?token=${encodeURIComponent(statusToken)}` : '';

    const PENDING_PIX_KEY = 'vk_pending_pix_tx';
    const savePendingPixSession = (payload) => {
      try { sessionStorage.setItem(PENDING_PIX_KEY, JSON.stringify(payload)); } catch (e) {}
    };
    const clearPendingPixSession = () => {
      try { sessionStorage.removeItem(PENDING_PIX_KEY); } catch (e) {}
    };

    const pollNow = async () => {
      if (handledTerminal || inFlight) return;
      inFlight = true;
      try {
        const res = await fetch(`/api/payment/status/${encodeURIComponent(txId)}${tokenQuery}`);
        if (!res.ok) return;
        const data = await res.json();
        if (data.status === 'paid' && !handledTerminal) {
          handledTerminal = true;
          clearPendingPixSession();
          if (typeof stopStatusPolling === 'function') stopStatusPolling();
          clearInterval(vizionpayCountdownTimer);
          handleVizionpayPaymentSuccess(data);
        } else if (data.status === 'processing') {
          const statusText = document.getElementById('vizionpayStatusText');
          if (statusText) {
            statusText.textContent = 'Pagamento identificado! Finalizando confirmação...';
          }
        } else if ((data.status === 'canceled' || data.status === 'amount_mismatch') && !handledTerminal) {
          handledTerminal = true;
          clearPendingPixSession();
          if (typeof stopStatusPolling === 'function') stopStatusPolling();
          clearInterval(vizionpayCountdownTimer);
          const statusText = document.getElementById('vizionpayStatusText');
          if (statusText) {
            statusText.textContent = 'Este código Pix expirou ou foi cancelado. Gere um novo código.';
          }
        }
      } catch (err) {
        console.warn('Erro ao consultar status do pagamento:', err);
      } finally {
        inFlight = false;
      }
    };

    const onVisibilityOrFocus = () => {
      if (!document.hidden) {
        pollNow();
      }
    };

    document.addEventListener('visibilitychange', onVisibilityOrFocus);
    window.addEventListener('focus', onVisibilityOrFocus);
    vizionpayPollTimer = setInterval(pollNow, 2500);

    stopStatusPolling = () => {
      clearInterval(vizionpayPollTimer);
      vizionpayPollTimer = null;
      document.removeEventListener('visibilitychange', onVisibilityOrFocus);
      window.removeEventListener('focus', onVisibilityOrFocus);
    };
  };

  // Sucesso na Confirmação (exibe exclusivamente dados confirmados pelo servidor)
  const handleVizionpayPaymentSuccess = async (txData) => {
    const grossVal = Number(txData.grossCents || 0) / 100;
    const feeVal = Number(txData.feeCents || 0) / 100;
    const netVal = Number(txData.netCents || 0) / 100;

    const receiptAmountEl = document.getElementById('receiptAmount');
    if (receiptAmountEl) receiptAmountEl.textContent = formatCurrency(grossVal);

    const receiptSplitEl = document.getElementById('receiptSplitInfo');
    if (receiptSplitEl) {
      receiptSplitEl.textContent = `Taxa: ${formatCurrency(feeVal)} | Líquido campanha: ${formatCurrency(netVal)}`;
    }

    const receiptPartiesEl = document.getElementById('receiptPartiesInfo');
    if (receiptPartiesEl) {
      const op = txData.operatorLegalName || txData.operatorTradeName || 'VK Solidária';
      const ben = txData.beneficiaryName || currentDonationCampaign?.creator || '-';
      receiptPartiesEl.textContent = `${ben} (Op.: ${op})`;
    }

    const receiptTxEl = document.getElementById('receiptTxId');
    if (receiptTxEl) {
      const code = txData.publicCode || txData.transactionId || activeVizionpayTxId || '000000';
      receiptTxEl.textContent = txData.pixE2eId ? `${code} / E2E: ${txData.pixE2eId}` : code;
    }

    const upsellLink = document.getElementById('upsellOfferLink');
    if (upsellLink) {
      const campIdParam = currentDonationCampaign ? `?v=${encodeURIComponent(currentDonationCampaign.id)}` : '';
      upsellLink.href = `/upsell${campIdParam}`;
    }

    document.getElementById('vizionpayStep1').style.display = 'none';
    document.getElementById('vizionpayStepPix').style.display = 'none';
    document.getElementById('vizionpayStepSuccess').style.display = 'block';

    showToast(`Doação de ${formatCurrency(grossVal)} confirmada com sucesso! 🎉`, 'success');
    trackMetaEvent('Purchase', {
      content_ids: currentDonationCampaign ? [String(currentDonationCampaign.id)] : [],
      content_name: currentDonationCampaign ? currentDonationCampaign.title : 'Contribuicao VK',
      currency: 'BRL',
      value: grossVal,
      eventID: txData.metaEventId || undefined
    });
    await refreshCampaignsFromServer();
  };

  // Botão: Continuar para Doação (Etapa 1 -> Etapa 2)
  const btnProceedVizionpay = document.getElementById('btnProceedVizionpay');
  if (btnProceedVizionpay) {
    btnProceedVizionpay.addEventListener('click', async () => {
      let amount = selectedDonationAmount > 0 ? selectedDonationAmount : 25;

      if (amount < 1) {
        showToast('O valor mínimo para doação é de R$ 1,00', 'warning');
        selectedDonationAmount = 1;
        document.getElementById('customAmountInput').value = '1';
        updateAmountDisplays(1);
        document.querySelectorAll('.donation-preset-btn').forEach(b => {
          b.classList.toggle('active', b.dataset.val === '1');
        });
        return;
      }

      // Feedback de carregamento
      btnProceedVizionpay.disabled = true;
      btnProceedVizionpay.querySelector('.btn-text').textContent = 'Gerando código Pix...';

      try {
        const response = await fetch('/api/payment/create-payment', {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({
            campaignId: currentDonationCampaign ? currentDonationCampaign.id : null,
            amount: amount,
            openValue: false,
            payer: {},
            method: selectedMethod
          })
        });

        const data = await response.json();
        if (!response.ok) {
          throw new Error(data.error || 'Falha ao processar pagamento');
        }

        activeVizionpayTxId = data.transactionId;

        // Preenche dados da tela Pix
        document.getElementById('vizionpayCheckoutAmount').textContent = formatCurrency(
          (data.transparency?.grossCents || Math.round(amount * 100)) / 100
        );
        document.getElementById('vizionpayQrCodeImg').src = data.qrCodeDataUrl;
        document.getElementById('pixKeyInput').value = data.pixCopiaECola;

        const statusText = document.getElementById('vizionpayStatusText');
        if (statusText) statusText.textContent = 'Aguardando pagamento no app do seu banco...';

        // Alterna para tela de QR Code
        document.getElementById('vizionpayStep1').style.display = 'none';
        document.getElementById('vizionpayStepPix').style.display = 'block';

        // Salva referência em sessionStorage para retomada após recarregar se pago no app bancário
        try {
          sessionStorage.setItem('vk_pending_pix_tx', JSON.stringify({
            txId: data.transactionId,
            statusToken: data.statusToken || '',
            campaignId: currentDonationCampaign ? currentDonationCampaign.id : null,
            expiresAt: data.expiresAt || null
          }));
        } catch (e) {}

        // Inicia cronômetro e polling
        startVizionpayCountdown(data.expiresAt || null);
        startStatusPolling(data.transactionId, data.statusToken || '');

        trackMetaEvent('AddPaymentInfo', {
          content_ids: currentDonationCampaign ? [String(currentDonationCampaign.id)] : [],
          content_name: currentDonationCampaign ? currentDonationCampaign.title : 'Contribuicao VK',
          currency: 'BRL',
          value: Number(amount) || 0
        });

        showToast('Código Pix com valor exato gerado! Escaneie o QR Code ou copie o código.', 'success');
      } catch (err) {
        console.error('Erro no checkout:', err);
        showToast(err.message || 'Erro ao gerar código Pix. Tente novamente.', 'error');
      } finally {
        btnProceedVizionpay.disabled = false;
        btnProceedVizionpay.querySelector('.btn-text').textContent = 'Continuar para Doação Pix';
      }
    });
  }

  // Copiar Chave Pix Copia e Cola (Suporte unificado Mobile & Desktop)
  const executeCopyPix = () => {
    const input = document.getElementById('pixKeyInput');
    if (!input || !input.value) return;

    input.select();
    input.setSelectionRange(0, 99999);

    if (navigator.clipboard && navigator.clipboard.writeText) {
      navigator.clipboard.writeText(input.value).catch(() => {
        document.execCommand('copy');
      });
    } else {
      document.execCommand('copy');
    }

    try { navigator.vibrate?.(50); } catch (e) {}

    const btnCta = document.getElementById('copyPixBtnCta');
    const btnText = document.getElementById('copyPixBtnText');
    if (btnCta) {
      btnCta.classList.add('copied');
      if (btnText) btnText.textContent = '✅ CÓDIGO COPIADO! ABRA SEU BANCO';
    }

    const btnCopy = document.getElementById('copyPixBtn');
    if (btnCopy) {
      btnCopy.classList.add('copied');
      btnCopy.innerHTML = `
        <svg width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.5">
          <polyline points="20 6 9 17 4 12"></polyline>
        </svg>
        <span>Copiado!</span>
      `;
    }

    showToast('Código Pix copiado! Abra o app do seu banco e escolha Pix Copia e Cola 💰', 'success');

    setTimeout(() => {
      if (btnCta) {
        btnCta.classList.remove('copied');
        if (btnText) btnText.textContent = 'COPIAR CÓDIGO PIX';
      }
      if (btnCopy) {
        btnCopy.classList.remove('copied');
        btnCopy.innerHTML = `
          <svg width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2">
            <rect x="9" y="9" width="13" height="13" rx="2" ry="2"></rect>
            <path d="M5 15H4a2 2 0 0 1-2-2V4a2 2 0 0 1 2-2h9a2 2 0 0 1 2 2v1"></path>
          </svg>
          <span>Copiar</span>
        `;
      }
    }, 4000);
  };

  const copyPixBtn = document.getElementById('copyPixBtn');
  if (copyPixBtn) {
    copyPixBtn.addEventListener('click', executeCopyPix);
  }

  const copyPixBtnCta = document.getElementById('copyPixBtnCta');
  if (copyPixBtnCta) {
    copyPixBtnCta.addEventListener('click', executeCopyPix);
  }

  // Voltar da tela de QR Code para a Etapa 1
  const btnBackToStep1 = document.getElementById('btnBackToStep1');
  if (btnBackToStep1) {
    btnBackToStep1.addEventListener('click', () => {
      if (typeof stopStatusPolling === 'function') stopStatusPolling();
      clearInterval(vizionpayCountdownTimer);
      document.getElementById('vizionpayStepPix').style.display = 'none';
      document.getElementById('vizionpayStep1').style.display = 'block';
    });
  }

  // Finalizar e Fechar Modal
  const btnFinishDonation = document.getElementById('btnFinishDonation');
  if (btnFinishDonation) {
    btnFinishDonation.addEventListener('click', () => {
      closeAllModals();
    });
  }

  // Create Campaign Modal
  document.getElementById('btnCreateCampaignHeader').addEventListener('click', (e) => {
    e.preventDefault();
    createModal.classList.add('active');
  });

  document.getElementById('btnCreateCampaignHero').addEventListener('click', (e) => {
    e.preventDefault();
    createModal.classList.add('active');
  });

  document.getElementById('createCampaignForm').addEventListener('submit', async (e) => {
    e.preventDefault();
    const title = document.getElementById('newTitle').value.trim();
    const goal = parseFloat(document.getElementById('newGoal').value) || 5000;
    const categoryName = document.getElementById('newCategory').value;
    const city = document.getElementById('newCity').value.trim() || 'São Paulo';
    const state = document.getElementById('newState').value || 'SP';
    const description = document.getElementById('newDescription').value.trim();
    const creator = document.getElementById('newCreator').value.trim() || 'Organizador';

    try {
      const res = await fetch('/api/contact', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          name: creator,
          email: 'contato@vakbr.org',
          topic: 'Solicitação de nova campanha',
          message: `Título: ${title} | Categoria: ${categoryName} | Meta: R$ ${goal} | Local: ${city}/${state} | Descrição: ${description}`
        })
      });
      if (!res.ok) throw new Error('Falha ao registrar solicitação');
      closeAllModals();
      showToast('Solicitação registrada para análise cadastral antes da publicação!', 'success');
    } catch {
      showToast('Envie os documentos da campanha pelo formulário Fale Conosco (/contato.html).', 'warning');
    }
  });

  // Filter Drawer / Dialog
  document.getElementById('btnFilterTrigger').addEventListener('click', () => {
    filterModal.classList.add('active');
  });

  document.getElementById('applyFilterBtn').addEventListener('click', () => {
    activeState = document.getElementById('filterStateSelect').value;
    closeAllModals();
    applyFilters();
    showToast('Filtros aplicados com sucesso.');
  });

  // Close Modals Helper
  const closeAllModals = () => {
    if (typeof stopStatusPolling === 'function') stopStatusPolling();
    clearInterval(vizionpayCountdownTimer);
    document.querySelectorAll('.modal-overlay').forEach(m => m.classList.remove('active'));
    mobileDrawer.classList.remove('open');
    mobileOverlay.classList.remove('active');
  };

  document.querySelectorAll('.modal-close-btn').forEach(btn => {
    btn.addEventListener('click', closeAllModals);
  });

  document.querySelectorAll('.modal-overlay').forEach(modal => {
    modal.addEventListener('click', (e) => {
      if (e.target === modal) closeAllModals();
    });
  });

  // Mobile Menu
  document.getElementById('mobileMenuBtn').addEventListener('click', () => {
    mobileDrawer.classList.add('open');
    mobileOverlay.classList.add('active');
  });

  mobileOverlay.addEventListener('click', closeAllModals);

  // Conteúdo institucional e legal (Modal #infoModal)
  const INFO_PAGES = {
    sobre: {
      title: 'Sobre a VK Solidária',
      html: '<p>A <strong>VK Solidária</strong> (vakbr.org) é uma plataforma online independente dedicada à divulgação de campanhas solidárias e projetos sociais, facilitando contribuições rápidas e diretas via Pix com transparência de taxas e repasses.</p>'
    },
    'como-funciona': {
      title: 'Como funciona',
      html: '<p><strong>1. Escolha uma campanha:</strong> navegue pelas categorias, filtre por estado ou pesquise pelo nome da causa.</p><p><strong>2. Defina o valor:</strong> clique em <em>Ajudar com Pix</em>, escolha uma quantia sugerida ou digite qualquer valor a partir de R$ 1,00.</p><p><strong>3. Pague pelo seu banco:</strong> utilize o QR Code ou o código Pix Copia e Cola diretamente no aplicativo do seu banco.</p>'
    },
    transparencia: {
      title: 'Transparência nas campanhas',
      html: '<p>Cada campanha exibe sua descrição completa, localização, criador responsável, meta financeira e progresso de arrecadação.</p><p>Em caso de dúvidas sobre qualquer campanha listada ou solicitação de revisão de conteúdo, entre em contato pelo e-mail <strong>contato@vakbr.org</strong>.</p>'
    },
    contato: {
      title: 'Fale conosco',
      html: '<p>Precisa de atendimento, suporte sobre alguma doação ou envio de documentação?</p><p><strong>E-mail oficial:</strong> contato@vakbr.org</p><p><strong>Horário de atendimento:</strong> segunda a sexta-feira, das 9h às 18h (horário de Brasília).</p>'
    },
    ajuda: {
      title: 'Central de Ajuda',
      html: '<p>Se você teve dificuldade para copiar o código Pix ou concluir uma doação no aplicativo do seu banco, confira os passos abaixo:</p><p>• Verifique se o aplicativo bancário está atualizado.<br>• Utilize o botão verde <strong>Copiar Código Pix</strong> e cole na área <em>Pix Copia e Cola</em> do seu banco.<br>• Caso precise de auxílio adicional, escreva para <strong>contato@vakbr.org</strong>.</p>'
    },
    faq: {
      title: 'Dúvidas frequentes',
      html: '<p><strong>Qual é o valor mínimo para doar?</strong><br>A partir de R$ 1,00 via Pix.</p><p><strong>Preciso criar conta para apoiar?</strong><br>Não. Você pode selecionar a campanha, gerar o QR Code Pix e pagar direto no app do seu banco.</p><p><strong>Como acompanhar a confirmação?</strong><br>Após o pagamento no banco, a tela do checkout atualiza automaticamente com o comprovante da doação.</p>'
    },
    termos: {
      title: 'Termos de Uso',
      html: '<p>Ao acessar e utilizar a <strong>VK Solidária</strong> (vakbr.org), você concorda em utilizar a plataforma de forma lícita e transparente.</p><p>As campanhas publicadas devem conter informações verdadeiras sobre seus objetivos e beneficiários. O checkout informa previamente o valor bruto, comissão da plataforma, valor líquido, operador e prazo de repasse.</p>'
    },
    privacidade: {
      title: 'Política de Privacidade',
      html: '<p>A <strong>VK Solidária</strong> respeita sua privacidade em conformidade com a Lei Geral de Proteção de Dados (LGPD - Lei nº 13.709/2018).</p><p><strong>Dados coletados:</strong> apenas informações estritamente necessárias para gerar e confirmar cobranças Pix e métricas agregadas de acesso e conversão.</p><p><strong>Compartilhamento:</strong> não vendemos nem comercializamos dados pessoais. Dúvidas ou remoção de dados: <strong>contato@vakbr.org</strong>.</p>'
    },
    seguranca: {
      title: 'Segurança nas doações',
      html: '<p>Todas as comunicações do site utilizam criptografia HTTPS/TLS e cabeçalhos de proteção contra adulteração de conteúdo.</p><p>Antes de confirmar o Pix no seu banco, sempre confira os dados exibidos na tela de confirmação do seu aplicativo financeiro.</p>'
    }
  };

  const infoModal = document.getElementById('infoModal');
  const openInfoModal = (key) => {
    const page = INFO_PAGES[key];
    if (!page || !infoModal) return;
    closeAllModals();
    document.getElementById('infoModalTitle').textContent = page.title;
    document.getElementById('infoModalContent').innerHTML = page.html;
    infoModal.classList.add('active');
    try {
      if (window.location.hash !== `#${key}`) {
        history.replaceState(null, '', `#${key}`);
      }
    } catch (e) {}
  };

  document.querySelectorAll('[data-info-modal]').forEach(link => {
    link.addEventListener('click', (e) => {
      e.preventDefault();
      openInfoModal(link.getAttribute('data-info-modal'));
    });
  });

  document.querySelectorAll('[data-discover-filter]').forEach(link => {
    link.addEventListener('click', (e) => {
      e.preventDefault();
      const cat = link.getAttribute('data-discover-filter');
      activeCategory = cat || 'all';
      activeSort = 'spotlight';
      sortSelect.value = 'spotlight';
      document.querySelectorAll('.category-chip').forEach(chip => {
        chip.classList.toggle('active', chip.dataset.cat === activeCategory);
      });
      applyFilters();
      grid.scrollIntoView({ behavior: 'smooth', block: 'start' });
    });
  });

  document.querySelectorAll('[data-discover-sort]').forEach(link => {
    link.addEventListener('click', (e) => {
      e.preventDefault();
      const sort = link.getAttribute('data-discover-sort') || 'spotlight';
      activeCategory = 'all';
      activeSort = sort;
      sortSelect.value = sort;
      document.querySelectorAll('.category-chip').forEach(chip => {
        chip.classList.toggle('active', chip.dataset.cat === 'all');
      });
      applyFilters();
      grid.scrollIntoView({ behavior: 'smooth', block: 'start' });
    });
  });

  const initialHash = (window.location.hash || '').replace(/^#/, '');
  if (INFO_PAGES[initialHash]) {
    openInfoModal(initialHash);
  }

  const toSlug = (str) => String(str || '')
    .normalize('NFD')
    .replace(/[\u0300-\u036f]/g, '')
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, '-')
    .replace(/^-+|-+$/g, '');

  const findCampaignByPath = () => {
    try {
      const rawSeg = decodeURIComponent(window.location.pathname).replace(/^\/+|\/+$/g, '');
      if (!rawSeg || /^(home|index\.html|upsell|upsell\.html|privacidade|privacidade\.html|termos|termos\.html|contato|contato\.html)$/i.test(rawSeg)) return null;
      const segSlug = toSlug(rawSeg);
      return campaigns.find(
        (c) => toSlug(c.slug) === segSlug || toSlug(c.title) === segSlug || String(c.id) === rawSeg
      ) || null;
    } catch (e) {
      return null;
    }
  };

  const matchedPathCampaign = findCampaignByPath();
  const urlParamsInit = new URLSearchParams(window.location.search);

  // Initial Render & sync com dados oficiais do servidor
  applyFilters();
  refreshCampaignsFromServer();

  // Retomar confirmação caso o usuário tenha recarregado a página logo após pagar no app bancário
  try {
    const rawSavedPix = sessionStorage.getItem('vk_pending_pix_tx');
    if (rawSavedPix) {
      const savedPix = JSON.parse(rawSavedPix);
      const notExpired = !savedPix.expiresAt || new Date(savedPix.expiresAt).getTime() > Date.now();
      if (savedPix.txId && notExpired) {
        const q = savedPix.statusToken ? `?token=${encodeURIComponent(savedPix.statusToken)}` : '';
        fetch(`/api/payment/status/${encodeURIComponent(savedPix.txId)}${q}`)
          .then((r) => (r.ok ? r.json() : null))
          .then((st) => {
            if (!st) return;
            if (st.status === 'paid') {
              sessionStorage.removeItem('vk_pending_pix_tx');
              if (savedPix.campaignId) {
                currentDonationCampaign = campaigns.find((c) => c.id === Number(savedPix.campaignId)) || null;
              }
              closeAllModals();
              donationModal.classList.add('active');
              handleVizionpayPaymentSuccess(st);
            } else if (st.status === 'canceled' || st.status === 'amount_mismatch') {
              sessionStorage.removeItem('vk_pending_pix_tx');
            }
          })
          .catch(() => {});
      } else {
        sessionStorage.removeItem('vk_pending_pix_tx');
      }
    }
  } catch (e) {}

  // Abrir campanha automaticamente por caminho (slug) ou ?v=ID
  try {
    const sharedId = urlParamsInit.get('v') || urlParamsInit.get('campanha');
    if (matchedPathCampaign) {
      document.title = `${matchedPathCampaign.title} | VK Solidária`;
      setTimeout(() => {
        window.openDetailModal(matchedPathCampaign.id);
      }, 150);
    } else if (sharedId) {
      const campIdNum = parseInt(sharedId, 10);
      if (!isNaN(campIdNum)) {
        setTimeout(() => {
          window.openDetailModal(campIdNum);
        }, 150);
      }
    }
  } catch (e) {
    console.warn('Erro ao processar URL de compartilhamento:', e);
  }
});
