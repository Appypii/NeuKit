/* ==========================================================================
   NeuKit - App Shell, Navigation & Lazy Module Loader
   Lightweight vanilla JS coordinator with zero external dependencies.
   ========================================================================== */

(function () {
  'use strict';

  const MODULE_MANIFEST = {
    converter: {
      viewId: 'view-converter',
      scripts: ['js/converter.js'],
      loaded: false,
      mounted: false,
      loadingPromise: null
    },
    pdf: {
      viewId: 'view-pdf',
      // Loaded strictly on demand when PDF Suite tab is opened
      scripts: [
        'libs/pdf/pdf-lib.min.js',
        'libs/pdf/pdf.min.js',
        'js/pdf-suite.js'
      ],
      loaded: false,
      mounted: false,
      loadingPromise: null
    },
    'image-lab': {
      viewId: 'view-image-lab',
      // Loaded strictly on demand when Image Lab tab is opened
      scripts: ['js/image-lab.js'],
      loaded: false,
      mounted: false,
      loadingPromise: null
    },
    'quick-extras': {
      viewId: 'view-quick-extras',
      // Loaded strictly on demand when Quick Extras tab is opened
      scripts: [
        'libs/extras/marked.min.js',
        'libs/extras/qrcode.min.js',
        'js/quick-extras.js'
      ],
      loaded: false,
      mounted: false,
      loadingPromise: null
    },
    'media-studio': {
      viewId: 'view-media-studio',
      // Only loads the lightweight UI shell; ffmpeg.wasm loads ONLY on Convert / Create GIF
      scripts: ['js/media-studio.js'],
      loaded: false,
      mounted: false,
      loadingPromise: null
    }
  };

  const loadedScripts = new Set();
  const registry = new Map();
  let activeTabId = 'converter';
  let neutralinoActive = false;
  let statusResetTimer = null;

  // Cache shell DOM references
  const statusDotEl = document.getElementById('status-dot');
  const statusTextEl = document.getElementById('status-text');
  const memoryStatusEl = document.getElementById('memory-status');
  const runtimeModeEl = document.getElementById('runtime-mode');
  const toastRegionEl = document.getElementById('toast-region');
  const navButtons = Array.from(document.querySelectorAll('.nav-item[data-tab]'));

  function initNeutralino() {
    const hasClient = typeof window.Neutralino !== 'undefined';
    const hasRuntimeVars = Boolean(window.NL_TOKEN || window.NL_PORT);

    if (hasClient && hasRuntimeVars) {
      try {
        window.Neutralino.init();
        neutralinoActive = true;
        runtimeModeEl.textContent = 'Desktop';

        window.Neutralino.events.on('windowClose', () => {
          cleanupAllModules();
          window.Neutralino.app.exit();
        });
        return;
      } catch (err) {
        console.warn('Neutralino init failed, falling back to web preview:', err);
      }
    }

    neutralinoActive = false;
    runtimeModeEl.textContent = 'Web Preview';
  }

  function setStatus(message, tone = 'ready', autoResetMs = 0) {
    if (statusResetTimer) {
      clearTimeout(statusResetTimer);
      statusResetTimer = null;
    }

    statusTextEl.textContent = message;
    statusDotEl.className = 'status-dot is-' + tone;

    if (autoResetMs > 0) {
      statusResetTimer = setTimeout(() => {
        statusTextEl.textContent = 'Offline Ready';
        statusDotEl.className = 'status-dot is-ready';
        statusResetTimer = null;
      }, autoResetMs);
    }
  }

  function setMemoryStatus(message) {
    if (memoryStatusEl) {
      memoryStatusEl.textContent = message;
    }
  }

  function toast(message, tone = 'info', durationMs = 3400) {
    if (!toastRegionEl) return;

    while (toastRegionEl.children.length >= 3) {
      toastRegionEl.removeChild(toastRegionEl.firstElementChild);
    }

    const item = document.createElement('div');
    item.className = 'toast is-' + tone;
    item.setAttribute('role', tone === 'error' ? 'alert' : 'status');

    const dot = document.createElement('span');
    dot.className = 'toast-dot';
    dot.setAttribute('aria-hidden', 'true');

    const text = document.createElement('span');
    text.textContent = message;

    item.appendChild(dot);
    item.appendChild(text);
    toastRegionEl.appendChild(item);

    setTimeout(() => {
      if (item.parentNode === toastRegionEl) {
        toastRegionEl.removeChild(item);
      }
    }, durationMs);
  }

  function registerModule(id, api) {
    registry.set(id, api);
  }

  function loadScriptOnce(src) {
    if (loadedScripts.has(src)) {
      return Promise.resolve();
    }
    return new Promise((resolve, reject) => {
      const script = document.createElement('script');
      script.src = src;
      script.async = false;
      script.addEventListener(
        'load',
        () => {
          loadedScripts.add(src);
          resolve();
        },
        { once: true }
      );
      script.addEventListener(
        'error',
        () => reject(new Error('Failed to load script: ' + src)),
        { once: true }
      );
      document.head.appendChild(script);
    });
  }

  async function ensureModuleReady(tabId) {
    const meta = MODULE_MANIFEST[tabId];
    if (!meta || !meta.scripts || meta.scripts.length === 0) return;

    if (!meta.loaded) {
      if (!meta.loadingPromise) {
        meta.loadingPromise = (async () => {
          if (meta.scripts.length > 1) {
            setStatus('Loading module...', 'working');
          }
          for (let i = 0; i < meta.scripts.length; i += 1) {
            await loadScriptOnce(meta.scripts[i]);
          }
          meta.loaded = true;
          setStatus('Offline Ready', 'ready');
        })().catch((err) => {
          meta.loadingPromise = null;
          throw err;
        });
      }
      await meta.loadingPromise;
    }

    const api = registry.get(tabId);
    if (api && !meta.mounted) {
      const container = document.getElementById(meta.viewId);
      if (container) {
        api.mount(container, AppShell);
        meta.mounted = true;
      }
    }
  }

  async function switchTab(tabId) {
    if (!MODULE_MANIFEST[tabId]) return;

    const prevApi = registry.get(activeTabId);
    if (prevApi && typeof prevApi.onDeactivate === 'function' && activeTabId !== tabId) {
      prevApi.onDeactivate();
    }

    activeTabId = tabId;

    navButtons.forEach((btn) => {
      const isCurrent = btn.dataset.tab === tabId;
      btn.classList.toggle('is-active', isCurrent);
      btn.setAttribute('aria-selected', isCurrent ? 'true' : 'false');
    });

    Object.keys(MODULE_MANIFEST).forEach((key) => {
      const view = document.getElementById(MODULE_MANIFEST[key].viewId);
      if (!view) return;
      const isCurrent = key === tabId;
      view.classList.toggle('is-active', isCurrent);
      view.hidden = !isCurrent;
    });

    try {
      await ensureModuleReady(tabId);
      const nextApi = registry.get(tabId);
      if (nextApi && typeof nextApi.onActivate === 'function') {
        nextApi.onActivate();
      }
    } catch (err) {
      console.error(err);
      setStatus('Module load failed', 'error');
      toast(err.message, 'error');
    }
  }

  function cleanupAllModules() {
    registry.forEach((api) => {
      if (api && typeof api.cleanup === 'function') {
        try {
          api.cleanup();
        } catch (err) {
          console.warn('Module cleanup error:', err);
        }
      }
    });
  }

  // Expose minimal shell API for lazy-loaded modules
  const AppShell = Object.freeze({
    isNeutralino: () => neutralinoActive,
    setStatus,
    setMemoryStatus,
    toast,
    registerModule,
    loadScript: loadScriptOnce
  });

  window.AppShell = AppShell;

  // Bind navigation tabs
  navButtons.forEach((btn) => {
    btn.addEventListener('click', () => {
      const targetTab = btn.dataset.tab;
      if (targetTab) switchTab(targetTab);
    });
  });

  // Prevent browser/webview from opening dropped files outside drop zones
  window.addEventListener('dragover', (event) => {
    event.preventDefault();
  });
  window.addEventListener('drop', (event) => {
    event.preventDefault();
  });

  // Ensure buffers are released if page unloads
  window.addEventListener('beforeunload', cleanupAllModules);

  function initDesktopDownloadModal() {
    const triggerBtn = document.getElementById('download-app-btn');
    const triggerLabel = document.getElementById('download-app-label');
    const modal = document.getElementById('download-modal');
    const closeBtn = document.getElementById('download-modal-close');
    if (!triggerBtn || !modal) return;

    if (neutralinoActive) {
      triggerBtn.hidden = true;
      return;
    }

    const platform = String(navigator.platform || '').toLowerCase();
    const ua = String(navigator.userAgent || '').toLowerCase();
    let detectedOs = 'windows';
    let label = 'Download Windows App';

    if (platform.includes('mac') || ua.includes('mac os') || ua.includes('macintosh')) {
      detectedOs = 'macos';
      label = 'Download for macOS';
    } else if (platform.includes('linux') || ua.includes('linux')) {
      detectedOs = 'linux';
      label = 'Download for Linux';
    } else if (platform.includes('win') || ua.includes('windows')) {
      detectedOs = 'windows';
      label = 'Download for Windows';
    }

    if (triggerLabel) triggerLabel.textContent = label;

    const cards = Array.from(modal.querySelectorAll('.dl-platform-card[data-os]'));
    cards.forEach((card) => {
      const isMatch = card.dataset.os === detectedOs;
      card.classList.toggle('is-detected', isMatch);
      const badge = card.querySelector('.dl-os-badge');
      if (badge) badge.hidden = !isMatch;
    });

    const openModal = () => {
      modal.hidden = false;
      if (closeBtn) closeBtn.focus();
    };
    const closeModal = () => {
      modal.hidden = true;
      triggerBtn.focus();
    };

    triggerBtn.addEventListener('click', openModal);
    if (closeBtn) closeBtn.addEventListener('click', closeModal);
    modal.addEventListener('click', (event) => {
      if (event.target === modal) closeModal();
    });
    window.addEventListener('keydown', (event) => {
      if (event.key === 'Escape' && !modal.hidden) closeModal();
    });
  }

  // Boot
  initNeutralino();
  initDesktopDownloadModal();
  if (neutralinoActive && window.NeuKitUpdater && typeof window.NeuKitUpdater.start === 'function') {
    window.NeuKitUpdater.start();
  }
  setStatus('Offline Ready', 'ready');
  setMemoryStatus('Idle');
  switchTab('converter');
})();
