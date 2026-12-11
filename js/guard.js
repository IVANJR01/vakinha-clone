(function () {
  'use strict';

  var isLocalHost = /^(localhost|127\.0\.0\.1)$/i.test(window.location.hostname);

  // Protecao contra clickjacking
  if (window.top !== window.self) {
    try {
      window.top.location = window.self.location;
    } catch (e) {
      document.documentElement.innerHTML = '';
    }
  }

  // Silenciar logs de depuracao fora do ambiente local
  if (!isLocalHost && window.console) {
    var noop = function () {};
    try {
      console.log = noop;
      console.info = noop;
      console.debug = noop;
      console.warn = noop;
    } catch (e) {}
  }

  var isEditableTarget = function (el) {
    if (!el || !el.tagName) return false;
    var tag = el.tagName.toUpperCase();
    return tag === 'INPUT' || tag === 'TEXTAREA' || tag === 'SELECT' || el.isContentEditable;
  };

  // Bloquear clique com botao direito fora de campos editaveis
  document.addEventListener(
    'contextmenu',
    function (e) {
      if (!isEditableTarget(e.target)) {
        e.preventDefault();
        return false;
      }
    },
    true
  );

  // Bloquear atalhos de inspecao, codigo-fonte e salvamento
  document.addEventListener(
    'keydown',
    function (e) {
      var key = (e.key || '').toUpperCase();
      var code = e.keyCode || e.which || 0;
      var ctrlOrMeta = e.ctrlKey || e.metaKey;

      if (key === 'F12' || code === 123) {
        e.preventDefault();
        e.stopPropagation();
        return false;
      }

      if (ctrlOrMeta && e.shiftKey && (key === 'I' || key === 'J' || key === 'C' || key === 'K')) {
        e.preventDefault();
        e.stopPropagation();
        return false;
      }

      if (e.metaKey && e.altKey && (key === 'I' || key === 'J' || key === 'C' || key === 'U')) {
        e.preventDefault();
        e.stopPropagation();
        return false;
      }

      if (ctrlOrMeta && (key === 'U' || key === 'S')) {
        e.preventDefault();
        e.stopPropagation();
        return false;
      }
    },
    true
  );

  // Bloquear selecao de texto e arraste fora de inputs
  document.addEventListener(
    'selectstart',
    function (e) {
      if (!isEditableTarget(e.target)) {
        e.preventDefault();
      }
    },
    true
  );

  document.addEventListener(
    'dragstart',
    function (e) {
      if (!isEditableTarget(e.target)) {
        e.preventDefault();
      }
    },
    true
  );

  // Deteccao ativa de DevTools acoplado (desktop)
  var shieldEl = null;
  var isShieldActive = false;
  var isMobileUA = /Android|webOS|iPhone|iPad|iPod|BlackBerry|IEMobile|Opera Mini/i.test(navigator.userAgent);

  var setPageVisibility = function (hidden) {
    if (!document.body) return;
    var children = document.body.children;
    for (var i = 0; i < children.length; i++) {
      var node = children[i];
      if (node && node.id !== 'vkSecurityShield') {
        node.style.visibility = hidden ? 'hidden' : '';
      }
    }
  };

  var showShield = function () {
    if (isShieldActive || !document.body) return;
    isShieldActive = true;
    setPageVisibility(true);
    if (!shieldEl) {
      shieldEl = document.createElement('div');
      shieldEl.id = 'vkSecurityShield';
      shieldEl.setAttribute(
        'style',
        'position:fixed;inset:0;z-index:2147483647;background:#0f172a;color:#f8fafc;display:flex;flex-direction:column;align-items:center;justify-content:center;text-align:center;padding:24px;font-family:Montserrat,sans-serif;'
      );
      var title = document.createElement('h2');
      title.textContent = 'Conteúdo protegido';
      title.setAttribute('style', 'margin:0 0 10px;font-size:22px;font-weight:800;color:#24ca68;');
      var desc = document.createElement('p');
      desc.textContent = 'Feche as ferramentas de desenvolvedor do navegador para continuar navegando com segurança.';
      desc.setAttribute('style', 'margin:0;max-width:420px;font-size:14px;line-height:1.6;color:#cbd5e1;');
      shieldEl.appendChild(title);
      shieldEl.appendChild(desc);
    }
    if (!shieldEl.parentNode) {
      document.body.appendChild(shieldEl);
    }
  };

  var hideShield = function () {
    if (!isShieldActive) return;
    isShieldActive = false;
    setPageVisibility(false);
    if (shieldEl && shieldEl.parentNode) {
      shieldEl.parentNode.removeChild(shieldEl);
    }
  };

  var checkDevTools = function () {
    if (isMobileUA || window.outerWidth < 640) return;
    var widthDelta = window.outerWidth - window.innerWidth;
    var heightDelta = window.outerHeight - window.innerHeight;
    if (widthDelta > 260 || heightDelta > 260) {
      showShield();
    } else {
      hideShield();
    }
  };

  window.addEventListener('resize', checkDevTools);
  window.addEventListener('DOMContentLoaded', checkDevTools);
  setInterval(checkDevTools, 800);
})();
