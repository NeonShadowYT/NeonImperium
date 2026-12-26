// js/features/rate-limits.js – с локализацией, обновление при смене языка
// Все confirm() заменены на кастомный Dialog.showConfirm.
// Экспортирует window.RateLimits — единый API управления лимитами и очередью.
// Ключи 'i18n_*' добавлены в исключения очистки кэша (совместимо с CacheCrypto).
(function() {
  const { escapeHtml, xorEncrypt, xorDecrypt } = window.Utils || {};
  const { getCurrentUser } = window.GithubAuth || {};

  const LIMITS = {
    posts: 4,
    comments: 16,
    storageAdds: 16,
    cacheClears: 5,
    reactions: 16
  };

  const STORAGE_KEY = 'rate_limits';
  const HISTORY_KEY = 'rate_history';
  const DB_NAME = 'NeonImperiumQueue';
  const DB_VERSION = 2;
  const STORE_NAME = 'queue';
  const HISTORY_SIZE = 100;
  const QUEUE_CACHE_TTL = 60000;

  const ENCRYPTION_SALT = 'neon-rate-limits-salt-2024';

  let db = null;
  let currentCounts = null;
  let today = null;
  let queueCache = null;
  let queueCacheTime = 0;
  let processQueueDebounced = null;
  let processingQueue = false;

  const LOCAL_POSTS_KEY = 'optimistic_posts_v1';
  const LOCAL_MAP_KEY = 'local_post_id_map';

  function getLocalPostMap() {
    try {
      const m = JSON.parse(localStorage.getItem(LOCAL_MAP_KEY) || '{}');
      return m && typeof m === 'object' ? m : {};
    } catch (e) { return {}; }
  }

  function saveLocalPostMap(map) {
    try { localStorage.setItem(LOCAL_MAP_KEY, JSON.stringify(map)); } catch (e) {}
  }

  function resolveLocalIssueNumber(issueNumber) {
    if (typeof issueNumber === 'string' && issueNumber.startsWith('local-')) {
      return getLocalPostMap()[issueNumber] || null;
    }
    return issueNumber;
  }

  function emitActionEvent(name, detail) {
    try {
      window.dispatchEvent(new CustomEvent(name, { detail }));
    } catch (e) {}
  }

  function isPermanentError(err) {
    if (!err) return false;
    const msg = String(err.message || '').toLowerCase();
    if (msg.includes('rate limit') || msg.includes('secondary') || msg.includes('timeout') || msg.includes('offline')) return false;
    const status = Number(err.status) || 0;
    if (!status) return false;
    return status === 400 || status === 401 || status === 403 || status === 404 || status === 410 || status === 422;
  }

  let bc = null;
  try {
    bc = new BroadcastChannel('rate-limits');
    bc.onmessage = (event) => {
      if (event.data.type === 'counts-updated') {
        currentCounts = event.data.counts;
        today = event.data.date;
        updateIndicators();
        if (window._ratePanelOpen) refreshPanel();
      }
      if (event.data.type === 'queue-updated') {
        queueCache = null;
        if (window._ratePanelOpen) refreshPanel();
      }
    };
  } catch (e) {}

  function openDB() {
    return new Promise((resolve, reject) => {
      if (db) { resolve(db); return; }
      const request = indexedDB.open(DB_NAME, DB_VERSION);
      request.onupgradeneeded = (e) => {
        const db = e.target.result;
        if (!db.objectStoreNames.contains(STORE_NAME)) {
          const store = db.createObjectStore(STORE_NAME, { keyPath: 'id', autoIncrement: true });
          store.createIndex('status', 'status');
          store.createIndex('action', 'action');
          store.createIndex('timestamp', 'timestamp');
        }
      };
      request.onsuccess = (e) => { db = e.target.result; resolve(db); };
      request.onerror = (e) => { reject(e.target.error); };
    });
  }

  function getToday() {
    return new Date().toDateString();
  }

  function loadCounts() {
    try {
      const data = JSON.parse(localStorage.getItem(STORAGE_KEY));
      if (data && data.date === getToday()) {
        today = data.date;
        currentCounts = data.counts;
        return;
      }
    } catch {}
    today = getToday();
    currentCounts = { posts: 0, comments: 0, storageAdds: 0, cacheClears: 0, reactions: 0 };
    saveCounts();
  }

  function saveCounts() {
    localStorage.setItem(STORAGE_KEY, JSON.stringify({ date: today, counts: currentCounts }));
    try {
      if (bc) bc.postMessage({ type: 'counts-updated', counts: currentCounts, date: today });
    } catch (e) {}
  }

  window.addEventListener('storage', (e) => {
    if (e.key === STORAGE_KEY) {
      loadCounts();
      updateIndicators();
      if (window._ratePanelOpen) refreshPanel();
    }
  });

  function getRemaining(action) {
    const limit = LIMITS[action];
    if (limit === undefined) return Infinity;
    const used = currentCounts[action] || 0;
    return Math.max(0, limit - used);
  }

  function checkLimit(action) {
    return getRemaining(action) > 0;
  }

  function increment(action) {
    if (currentCounts[action] === undefined) currentCounts[action] = 0;
    currentCounts[action]++;
    saveCounts();
    updateIndicators();
    if (!processQueueDebounced) {
      processQueueDebounced = debounce(() => {
        processQueue().catch(console.warn);
      }, 5000);
    }
    processQueueDebounced();
    if (window._ratePanelOpen) refreshPanel();
  }

  function checkDayReset() {
    const newToday = getToday();
    if (newToday !== today) {
      today = newToday;
      currentCounts = { posts: 0, comments: 0, storageAdds: 0, cacheClears: 0, reactions: 0 };
      saveCounts();
      processQueue().catch(console.warn);
      updateIndicators();
      if (window._ratePanelOpen) refreshPanel();
    }
  }

  async function getPendingActions(forceRefresh = false) {
    if (!forceRefresh && queueCache && (Date.now() - queueCacheTime < QUEUE_CACHE_TTL)) {
      return queueCache;
    }
    try {
      const db = await openDB();
      const tx = db.transaction(STORE_NAME, 'readonly');
      const store = tx.objectStore(STORE_NAME);
      const index = store.index('status');
      const range = IDBKeyRange.only('pending');
      const items = await new Promise((resolve) => {
        const req = index.getAll(range);
        req.onsuccess = () => resolve(req.result);
        req.onerror = () => resolve([]);
      });
      await tx.done;
      queueCache = items || [];
      queueCacheTime = Date.now();
      return queueCache;
    } catch (e) {
      return [];
    }
  }

  async function getAllQueueItems(forceRefresh = false) {
    try {
      const db = await openDB();
      const tx = db.transaction(STORE_NAME, 'readonly');
      const store = tx.objectStore(STORE_NAME);
      const items = await new Promise((resolve) => {
        const req = store.getAll();
        req.onsuccess = () => resolve(req.result || []);
        req.onerror = () => resolve([]);
      });
      await tx.done;
      return items
        .filter(item => item.status === 'pending' || item.status === 'failed')
        .sort((a, b) => a.timestamp - b.timestamp);
    } catch (e) {
      return [];
    }
  }

  async function deleteQueueItem(id) {
    const db = await openDB();
    const tx = db.transaction(STORE_NAME, 'readwrite');
    const store = tx.objectStore(STORE_NAME);
    await new Promise((resolve, reject) => {
      const req = store.delete(id);
      req.onsuccess = resolve;
      req.onerror = reject;
    });
    await tx.done;
  }

  async function putQueueItem(item) {
    const db = await openDB();
    const tx = db.transaction(STORE_NAME, 'readwrite');
    const store = tx.objectStore(STORE_NAME);
    await new Promise((resolve, reject) => {
      const req = store.put(item);
      req.onsuccess = resolve;
      req.onerror = reject;
    });
    await tx.done;
  }

  async function enqueueAction(action, data) {
    checkDayReset();
    const db = await openDB();
    const tx = db.transaction(STORE_NAME, 'readwrite');
    const store = tx.objectStore(STORE_NAME);

    const existing = await new Promise((resolve) => {
      const index = store.index('action');
      const range = IDBKeyRange.only(action);
      const request = index.getAll(range);
      request.onsuccess = () => {
        const items = request.result.filter(item => item.status === 'pending' || item.status === 'failed');
        let duplicate = false;
        if (action === 'reactions') {
          duplicate = items.some(item => item.data.issueNumber === data.issueNumber && item.data.content === data.content);
        } else if (action === 'comments') {
          duplicate = items.some(item =>
            (data.localId && item.data.localId === data.localId) ||
            (item.data.issueNumber === data.issueNumber && item.data.body === data.body));
        } else if (action === 'posts') {
          if (data.mode === 'edit' && data.id) {
            duplicate = items.some(item => item.data.id === data.id);
          } else {
            duplicate = items.some(item =>
              (data.localId && item.data.localId === data.localId) ||
              (item.data.title === data.title && item.data.body === data.body));
          }
        } else if (action === 'storageAdds') {
          if (data.kind === 'sync' || (!data.bookmark && !data.bookmarks)) {
            duplicate = items.some(item => item.action === 'storageAdds');
          } else if (data.bookmark && data.bookmark.url) {
            duplicate = items.some(item => item.data.bookmark && item.data.bookmark.url === data.bookmark.url);
          }
        }
        resolve(duplicate);
      };
      request.onerror = () => resolve(false);
    });

    if (existing) {
      console.log('[RateLimits] Duplicate action skipped:', action);
      return null;
    }

    const entry = {
      action,
      data,
      timestamp: Date.now(),
      status: 'pending',
      retries: 0
    };
    const id = await new Promise((resolve, reject) => {
      const req = store.add(entry);
      req.onsuccess = () => resolve(req.result);
      req.onerror = () => reject(req.error);
    });
    await tx.done;
    queueCache = null;
    try { if (bc) bc.postMessage({ type: 'queue-updated' }); } catch (e) {}
    window.UIUtils?.showToast(`Действие "${actionLabels[action] || action}" сохранено в очередь`, 'info');
    if (window._ratePanelOpen) refreshPanel();
    updateIndicators();
    registerSync().catch(console.warn);
    return id;
  }

  async function cancelAction(actionId) {
    const db = await openDB();
    const tx = db.transaction(STORE_NAME, 'readwrite');
    const store = tx.objectStore(STORE_NAME);
    const item = await new Promise((resolve, reject) => {
      const req = store.get(actionId);
      req.onsuccess = () => resolve(req.result);
      req.onerror = () => reject(req.error);
    });
    if (item && (item.status === 'pending' || item.status === 'failed')) {
      await new Promise((resolve, reject) => {
        const req = store.delete(actionId);
        req.onsuccess = resolve;
        req.onerror = reject;
      });
      await tx.done;
      queueCache = null;
      try { if (bc) bc.postMessage({ type: 'queue-updated' }); } catch (e) {}
      emitActionEvent('neon-action-cancelled', { action: item.action, data: item.data });
      window.UIUtils?.showToast('Действие удалено из очереди', 'success');
      if (window._ratePanelOpen) refreshPanel();
      return true;
    }
    return false;
  }

  async function retryAction(actionId) {
    const db = await openDB();
    const tx = db.transaction(STORE_NAME, 'readwrite');
    const store = tx.objectStore(STORE_NAME);
    const item = await new Promise((resolve, reject) => {
      const req = store.get(actionId);
      req.onsuccess = () => resolve(req.result);
      req.onerror = () => reject(req.error);
    });
    if (item) {
      item.status = 'pending';
      item.retries = 0;
      item.nextRetryAt = 0;
      item.lastError = null;
      await new Promise((resolve, reject) => {
        const req = store.put(item);
        req.onsuccess = resolve;
        req.onerror = reject;
      });
      await tx.done;
      queueCache = null;
      if (window._ratePanelOpen) refreshPanel();
      processQueue().catch(console.warn);
      return true;
    }
    await tx.done;
    return false;
  }

  async function processQueue() {
    if (processingQueue) return;
    if (typeof navigator !== 'undefined' && navigator.onLine === false) return;
    processingQueue = true;
    try {
      checkDayReset();
      const pending = (await getAllQueueItems(true)).filter(i => i.status === 'pending');
      if (pending.length === 0) return;
      pending.sort((a, b) => a.timestamp - b.timestamp);

      for (const item of pending) {
        if (item.nextRetryAt && Date.now() < item.nextRetryAt) continue;

        let valid = true;
        if (window.GithubCore && typeof window.GithubCore.isActionStillValid === 'function') {
          try {
            valid = await window.GithubCore.isActionStillValid(item.action, item.data);
          } catch (e) { valid = true; }
        }
        if (!valid) {
          await deleteQueueItem(item.id);
          emitActionEvent('neon-action-cancelled', { action: item.action, data: item.data, reason: 'invalid' });
          continue;
        }

        if (!checkLimit(item.action)) continue;
        if (typeof navigator !== 'undefined' && navigator.onLine === false) break;

        try {
          const result = await executeAction(item.action, item.data);
          const resolvedIssueNumber = (item.action === 'comments' || item.action === 'reactions')
            ? resolveLocalIssueNumber(item.data.issueNumber) : item.data.issueNumber;

          if (item.action === 'posts' && item.data.localId && result && result.number) {
            const map = getLocalPostMap();
            map[item.data.localId] = result.number;
            saveLocalPostMap(map);
          }
          await deleteQueueItem(item.id);
          increment(item.action);
          addHistory(item.action, item.data, 'completed');
          emitActionEvent('neon-action-completed', {
            action: item.action, data: item.data, result, resolvedIssueNumber
          });
          await new Promise(r => setTimeout(r, 400));
        } catch (err) {
          console.warn('[RateLimits] Error executing queued action:', err);
          const permanent = isPermanentError(err);
          const retryable = !permanent;
          if (retryable && item.retries < 5) {
            item.retries = (item.retries || 0) + 1;
            item.nextRetryAt = Date.now() + Math.min(5 * 60 * 1000, 5000 * Math.pow(2, item.retries));
            item.status = 'pending';
            item.lastError = err.message || String(err);
            await putQueueItem(item);
          } else {
            item.status = 'failed';
            item.lastError = err.message || String(err);
            await putQueueItem(item);
            addHistory(item.action, item.data, 'failed');
            emitActionEvent('neon-action-failed', {
              action: item.action, data: item.data, error: item.lastError, permanent
            });
          }
        }
      }
    } finally {
      processingQueue = false;
      queueCache = null;
      try { if (bc) bc.postMessage({ type: 'queue-updated' }); } catch (e) {}
      updateIndicators();
      if (window._ratePanelOpen) refreshPanel();
    }
  }

  async function executeAction(action, data) {
    switch (action) {
      case 'posts':
        if (data.mode === 'edit' && data.id) {
          return await window.GithubAPI.updateIssue(data.id, { title: data.title, body: data.body });
        }
        return await window.GithubAPI.createIssue(data.title, data.body, data.labels);
      case 'comments': {
        const issueNumber = resolveLocalIssueNumber(data.issueNumber);
        if (!issueNumber) {
          const e = new Error('Пост ещё не опубликован — комментарий отправится после публикации');
          e.retryable = true;
          throw e;
        }
        return await window.GithubAPI.addComment(issueNumber, data.body);
      }
      case 'storageAdds':
        if (data.kind === 'sync' || (!data.bookmarks && !data.bookmark)) {
          if (window.BookmarkStorage && window.BookmarkStorage._doSave) {
            return await window.BookmarkStorage._doSave({});
          }
          return null;
        }
        if (data.bookmarks) {
          if (window.BookmarkStorage && window.BookmarkStorage._doSave) {
            return await window.BookmarkStorage._doSave(data);
          }
          for (const bm of data.bookmarks) {
            try { await window.BookmarkStorage.addBookmark(bm, { silent: true }); }
            catch (e) { if (e.message !== 'duplicate') throw e; }
          }
          return null;
        }
        if (data.bookmark) {
          try { return await window.BookmarkStorage.addBookmark(data.bookmark, { silent: true }); }
          catch (e) { if (e.message !== 'duplicate') throw e; }
          return null;
        }
        return null;
      case 'cacheClears':
        await clearAllCacheInternal();
        return null;
      case 'reactions': {
        const issueNumber = resolveLocalIssueNumber(data.issueNumber);
        if (!issueNumber) {
          const e = new Error('Пост ещё не опубликован');
          e.retryable = true;
          throw e;
        }
        return await window.GithubAPI.addReaction(issueNumber, data.content);
      }
      default:
        throw new Error('Unknown action');
    }
  }

  function addHistory(action, data, status) {
    let history = [];
    try {
      const encrypted = localStorage.getItem(HISTORY_KEY);
      if (encrypted) {
        const decrypted = xorDecrypt(encrypted, ENCRYPTION_SALT);
        if (decrypted) history = JSON.parse(decrypted);
      }
    } catch {}
    history.push({ action, data: JSON.stringify(data), status, timestamp: Date.now() });
    if (history.length > HISTORY_SIZE) {
      history = history.slice(-HISTORY_SIZE);
    }
    const encrypted = xorEncrypt(JSON.stringify(history), ENCRYPTION_SALT);
    localStorage.setItem(HISTORY_KEY, encrypted);
  }

  function getHistory() {
    try {
      const encrypted = localStorage.getItem(HISTORY_KEY);
      if (encrypted) {
        const decrypted = xorDecrypt(encrypted, ENCRYPTION_SALT);
        if (decrypted) return JSON.parse(decrypted);
      }
    } catch {}
    return [];
  }

  // ---- Очистка кэша ----
  // Исключения включают i18n_ (переводы перезагрузятся сами, экономим сеть).
  const PROTECTED_LOCAL_PREFIXES = [
    'rate_limits', 'rate_history', 'license_agreed_v1', 'license_version',
    'license_agreed_timestamp', 'preferredLanguage', 'github_token',
    'github_token_local', 'remember_me', 'last_cache_clear',
    'storage_gist_', 'bookmarks_', 'cache_encryption_key', 'storage_token_hash',
    'storage_password', 'i18n_', 'local_post_id_map', 'optimistic_posts_v1',
    'optimistic_comments_v1'
  ];
  const PROTECTED_SESSION_PREFIXES = [
    'preferredLanguage', 'github_token', 'encryption_',
    'cache_encryption_key', 'github_user', 'github_scopes',
    'storage_token_hash', 'storage_password', 'i18n_'
  ];

  async function clearAllCacheInternal() {
    // Cache Storage: удаляем только runtime-кэши, оставляя app-shell (static-*)
    if (typeof caches !== 'undefined') {
      try {
        const cacheNames = await caches.keys();
        for (const name of cacheNames) {
          if (String(name).startsWith('static-')) continue;
          await caches.delete(name);
        }
      } catch (e) {}
    }
    for (const key of Object.keys(localStorage)) {
      if (!PROTECTED_LOCAL_PREFIXES.some(ex => key.startsWith(ex))) {
        localStorage.removeItem(key);
      }
    }
    for (const key of Object.keys(sessionStorage)) {
      if (!PROTECTED_SESSION_PREFIXES.some(ex => key.startsWith(ex))) {
        sessionStorage.removeItem(key);
      }
    }
    if (window._cacheMap) window._cacheMap.clear();
    queueCache = null;
  }

  function clearStaleCache() {
    const now = Date.now();
    const ttl = window.NeonConfig?.CACHE_TTL || window.GithubCore?.CONFIG?.CACHE_TTL || 600000;
    const excludedKeys = [
      'rate_limits', 'rate_history', 'license_', 'preferredLanguage', 'github_',
      'remember_me', 'storage_gist_', 'bookmarks_', 'cache_encryption_key',
      'storage_token_hash', 'storage_password', 'i18n_', 'local_post_id_map',
      'optimistic_posts_v1', 'optimistic_comments_v1'
    ];
    for (let i = sessionStorage.length - 1; i >= 0; i--) {
      const key = sessionStorage.key(i);
      if (key && key.endsWith('_time')) {
        const time = parseInt(sessionStorage.getItem(key), 10);
        if (!isNaN(time) && now - time > ttl) {
          const dataKey = key.replace('_time', '');
          if (!excludedKeys.some(ex => dataKey.startsWith(ex))) {
            sessionStorage.removeItem(dataKey);
            sessionStorage.removeItem(key);
          }
        }
      }
    }
    for (let i = localStorage.length - 1; i >= 0; i--) {
      const key = localStorage.key(i);
      if (key && key.endsWith('_time')) {
        const time = parseInt(localStorage.getItem(key), 10);
        if (!isNaN(time) && now - time > ttl) {
          const dataKey = key.replace('_time', '');
          if (!excludedKeys.some(ex => dataKey.startsWith(ex))) {
            localStorage.removeItem(dataKey);
            localStorage.removeItem(key);
          }
        }
      }
    }
  }

  let activeRatePanel = null;
  let refreshPanel = () => {};

  function openRatePanel() {
    const t = window.I18n?.translate || (k => k);
    window._ratePanelOpen = true;
    const { modal, closeModal } = window.UIUtils.createModal(t('limitsAndCache'), buildPanelHTML(t), { size: 'full' });
    activeRatePanel = { modal, closeModal };
    modal.dataset.ratePanel = 'true';
    const originalClose = closeModal;
    const newClose = () => {
      window._ratePanelOpen = false;
      activeRatePanel = null;
      originalClose();
    };
    modal.querySelector('.modal-close').addEventListener('click', newClose);
    modal.addEventListener('click', (e) => {
      if (e.target === modal) newClose();
    });

    window._ratePanelRefresh = () => {
      const body = modal.querySelector('.modal-body');
      if (!body) return;
      const activeTab = modal.querySelector('.rate-tab.active')?.dataset.tab || 'queue';
      body.innerHTML = buildPanelHTML(t);
      bindPanelEvents(modal, t);
      const tabBtn = modal.querySelector(`.rate-tab[data-tab="${activeTab}"]`);
      if (tabBtn) tabBtn.click();
      else loadQueueItems(modal, t);
    };
    refreshPanel = () => {
      if (window._ratePanelRefresh) {
        requestAnimationFrame(() => window._ratePanelRefresh());
      }
    };

    bindPanelEvents(modal, t);
    updateTimerDisplay(modal);
    const timerInterval = setInterval(() => {
      if (!modal.parentNode) { clearInterval(timerInterval); return; }
      updateTimerDisplay(modal);
    }, 10000);
    const origClose = newClose;
    const newCloseWithClean = () => {
      clearInterval(timerInterval);
      origClose();
    };
    modal.querySelector('.modal-close').removeEventListener('click', newClose);
    modal.querySelector('.modal-close').addEventListener('click', newCloseWithClean);
    modal.addEventListener('click', (e) => {
      if (e.target === modal) newCloseWithClean();
    });

    const langHandler = () => {
      if (!activeRatePanel || activeRatePanel.modal !== modal) return;
      const t = window.I18n?.translate || (k => k);
      const headerTitle = modal.querySelector('.modal-header h2');
      if (headerTitle) headerTitle.textContent = t('limitsAndCache');
      const body = modal.querySelector('.modal-body');
      if (body) body.innerHTML = buildPanelHTML(t);
      bindPanelEvents(modal, t);
      const activeTab = modal.querySelector('.rate-tab.active')?.dataset.tab || 'queue';
      const tabBtn = modal.querySelector(`.rate-tab[data-tab="${activeTab}"]`);
      if (tabBtn) tabBtn.click();
      else loadQueueItems(modal, t);
    };
    window.addEventListener('languageChanged', langHandler);
    const closeWithCleanup = () => {
      window.removeEventListener('languageChanged', langHandler);
      newCloseWithClean();
    };
    modal.querySelector('.modal-close').removeEventListener('click', newCloseWithClean);
    modal.querySelector('.modal-close').addEventListener('click', closeWithCleanup);
    modal.addEventListener('click', (e) => {
      if (e.target === modal) closeWithCleanup();
    });

    loadQueueItems(modal, t);
    loadHistoryItems(modal, t);
    loadCacheItems(modal, t);
  }

  function buildPanelHTML(t) {
    const remaining = {};
    let totalRemaining = 0;
    for (const [action, limit] of Object.entries(LIMITS)) {
      const rem = getRemaining(action);
      remaining[action] = rem;
      totalRemaining += rem;
    }
    const now = new Date();
    const midnight = new Date(now);
    midnight.setHours(24, 0, 0, 0);
    const msToMidnight = midnight - now;
    const hours = Math.floor(msToMidnight / 3600000);
    const minutes = Math.floor((msToMidnight % 3600000) / 60000);

    return `
    <div class="rate-panel">
      <div class="rate-summary">
        <div class="rate-timer"><i class="fas fa-clock"></i> ${t('refreshIn')} <strong>${hours}ч ${minutes}м</strong></div>
        <div class="rate-total"><i class="fas fa-chart-bar"></i> ${t('totalRemaining')} <strong>${totalRemaining}</strong></div>
      </div>
      <div class="rate-limits-grid">
        ${Object.entries(remaining).map(([action, rem]) => {
          const limit = LIMITS[action];
          const used = limit - rem;
          const pct = limit ? (rem / limit) * 100 : 100;
          let color = '#4caf50';
          if (pct < 30) color = '#f44336';
          else if (pct < 60) color = '#ff9800';
          const label = t('action' + action.charAt(0).toUpperCase() + action.slice(1)) || actionLabels[action] || action;
          return `
            <div class="rate-limit-item">
              <span class="rate-label"><i class="fas ${actionIcons[action] || 'fa-circle'}"></i> ${label}</span>
              <div class="rate-bar"><div class="rate-fill" style="width:${pct}%;background:${color};"></div></div>
              <div class="rate-count">
                <span class="used">${used} / ${limit}</span>
                <span class="rem" style="color:${color};"><i class="fas fa-arrow-left"></i> ${rem}</span>
              </div>
            </div>
          `;
        }).join('')}
      </div>
      <div class="rate-info"><i class="fas fa-info-circle"></i> ${t('limitsInfo')}</div>
      <div class="rate-tabs">
        <button class="rate-tab active" data-tab="queue"><i class="fas fa-clock"></i> ${t('queue')} (<span id="queue-count">0</span>)</button>
        <button class="rate-tab" data-tab="history"><i class="fas fa-history"></i> ${t('history')}</button>
        <button class="rate-tab" data-tab="cache"><i class="fas fa-database"></i> ${t('cacheState')}</button>
      </div>
      <div class="rate-tab-content">
        <div id="rate-queue" class="rate-queue-list"><div class="loading-spinner"><i class="fas fa-circle-notch fa-spin"></i> ${t('loading')}</div></div>
        <div id="rate-history" style="display:none;" class="rate-history-list"></div>
        <div id="rate-cache" style="display:none;" class="rate-cache-actions">
          <div class="cache-description">
            <i class="fas fa-info-circle"></i> ${t('cacheDescription') || 'Здесь хранятся временные данные: ответы GitHub API, превью изображений, результаты парсинга видео.'}
          </div>
          <div class="cache-cards">
            <div class="cache-action-card">
              <span class="cache-action-icon"><i class="fas fa-broom"></i></span>
              <div class="cache-action-body">
                <h4>${t('clearStaleCache')}</h4>
                <p>Удаляет только устаревшие записи кэша. Свежие данные, лимиты, очередь и закладки остаются на месте.</p>
                <button id="clear-stale-cache" class="cache-action-btn"><i class="fas fa-broom"></i> ${t('clearStaleCache')}</button>
              </div>
            </div>
            <div class="cache-action-card cache-action-card--danger">
              <span class="cache-action-icon"><i class="fas fa-trash-alt"></i></span>
              <div class="cache-action-body">
                <h4>${t('clearAllCache')}</h4>
                <p>Очищает кэш API, ленту, превью и временные данные. Лимиты, очередь публикаций, история, закладки, черновики и оптимистичные посты сохраняются.</p>
                <button id="clear-all-cache" class="cache-action-btn cache-action-btn--danger"><i class="fas fa-trash-alt"></i> ${t('clearAllCache')}</button>
              </div>
            </div>
          </div>
          <div class="cache-keys-head">
            <i class="fas fa-database"></i>
            <span>Сохранённые данные кэша</span>
          </div>
          <div class="cache-keys-list"></div>
          <p class="cache-note"><i class="fas fa-shield-alt"></i> ${t('cacheNote') || 'Лимиты, история, лицензия, токены, закладки и очередь НЕ удаляются.'}</p>
        </div>
      </div>
    </div>
  `;
  }

  function bindPanelEvents(modal, t) {
    modal.querySelectorAll('.rate-tab').forEach(tab => {
      tab.addEventListener('click', () => {
        modal.querySelectorAll('.rate-tab').forEach(t => t.classList.remove('active'));
        tab.classList.add('active');
        const target = tab.dataset.tab;
        modal.querySelectorAll('.rate-tab-content > div').forEach(div => div.style.display = 'none');
        const map = {
          'queue': 'rate-queue',
          'history': 'rate-history',
          'cache': 'rate-cache'
        };
        const el = modal.querySelector('#' + map[target]);
        if (el) el.style.display = '';
        if (target === 'queue') loadQueueItems(modal, t);
        if (target === 'history') loadHistoryItems(modal, t);
        if (target === 'cache') loadCacheItems(modal, t);
      });
    });

    modal.querySelector('#clear-stale-cache')?.addEventListener('click', () => {
      clearStaleCache();
      window.UIUtils?.showToast(t('staleCacheCleared'), 'success');
      refreshPanel();
    });
    modal.querySelector('#clear-all-cache')?.addEventListener('click', async () => {
      const ok = await window.Dialog.showConfirm({
        title: t('clearAllCache') || 'Очистить весь кеш',
        message: 'Очистить кэш API, ленту, превью и временные данные? Лимиты, очередь публикаций, история, закладки и черновики останутся нетронутыми.',
        confirmText: 'Очистить',
        cancelText: t('feedbackCancel') || 'Отмена',
        danger: true
      });
      if (ok) {
        await clearAllCacheInternal();
        addHistory('cacheClears', {}, 'completed');
        if (checkLimit('cacheClears')) increment('cacheClears');
        window.UIUtils?.showToast(t('cacheCleared') || 'Кэш очищен', 'success');
        refreshPanel();
      }
    });

    modal.querySelectorAll('.cache-delete-btn').forEach(btn => {
      btn.addEventListener('click', async (e) => {
        const key = btn.dataset.key;
        if (!key) return;
        const ok = await window.Dialog.showConfirm({
          title: 'Удалить ключ',
          message: `Удалить ключ "${key}"?`,
          confirmText: 'Удалить',
          cancelText: t('feedbackCancel') || 'Отмена',
          danger: true
        });
        if (ok) {
          deleteCacheKey(key);
          window.UIUtils?.showToast(`Ключ "${key}" удален`, 'success');
          refreshPanel();
        }
      });
    });

    modal.addEventListener('click', async (e) => {
      const cancelBtn = e.target.closest('.queue-cancel-btn');
      if (cancelBtn) {
        const id = parseInt(cancelBtn.dataset.id, 10);
        if (!id) return;
        const ok = await window.Dialog.showConfirm({
          title: t('deleteConfirm') || 'Удалить действие из очереди?',
          message: t('deleteConfirm') || 'Удалить действие из очереди?',
          confirmText: 'Удалить',
          cancelText: t('feedbackCancel') || 'Отмена',
          danger: true
        });
        if (ok) {
          await cancelAction(id);
          refreshPanel();
        }
      }
      const retryBtn = e.target.closest('.queue-retry-btn');
      if (retryBtn) {
        const id = parseInt(retryBtn.dataset.id, 10);
        if (id) await retryAction(id);
      }
    });
  }

  function shortPreview(text, max = 160) {
    const s = String(text || '').replace(/\s+/g, ' ').trim();
    return s.length > max ? s.slice(0, max).trimEnd() + '…' : s;
  }

  function actionTitle(action, data, t) {
    const issue = data?.issueNumber && String(data.issueNumber).startsWith('local-')
      ? 'локальный пост' : '#' + (data?.issueNumber ?? '');
    switch (action) {
      case 'posts':
        if (data?.mode === 'edit') return `Правка поста #${data.id}`;
        return data?.title || 'Новый пост';
      case 'comments':
        return `Комментарий к посту ${issue}`;
      case 'reactions':
        return `${data?.content === 'eyes' ? '👀 Глаза' : '❤️ Сердце'} к посту ${issue}`;
      case 'storageAdds':
        if (data?.kind === 'sync' || (!data?.bookmark && !data?.bookmarks)) return 'Синхронизация закладок';
        if (data?.bookmark) return data.bookmark.title || data.bookmark.url || 'Новая закладка';
        if (data?.bookmarks) return `Сохранение закладок (${data.bookmarks.length})`;
        return 'Сохранение закладок';
      case 'cacheClears':
        return 'Очистка кеша';
      default:
        return actionLabels[action] || action;
    }
  }

  function actionSubtitle(action, data) {
    switch (action) {
      case 'posts': return shortPreview(data?.body, 180);
      case 'comments': return shortPreview(data?.body, 160);
      case 'storageAdds':
        if (data?.kind === 'sync' || (!data?.bookmark && !data?.bookmarks)) return 'Изменения закладок будут отправлены в GitHub Gist';
        if (data?.bookmark) return 'Добавление закладки в хранилище';
        return 'Синхронизация списка закладок с GitHub Gist';
      default: return '';
    }
  }

  function getLocalPostsSafe() {
    try {
      const arr = JSON.parse(localStorage.getItem(LOCAL_POSTS_KEY) || '[]');
      return Array.isArray(arr) ? arr : [];
    } catch (e) { return []; }
  }

  function formatBytes(n) {
    if (!n && n !== 0) return '';
    if (n < 1024) return n + ' Б';
    if (n < 1024 * 1024) return (n / 1024).toFixed(1) + ' КБ';
    return (n / 1024 / 1024).toFixed(2) + ' МБ';
  }

  function describeCacheKey(fullKey) {
    const idx = fullKey.indexOf(':');
    const storage = fullKey.slice(0, idx);
    const rawKey = fullKey.slice(idx + 1);
    const store = storage === 'session' ? sessionStorage : localStorage;
    let size = 0;
    try {
      const val = store.getItem(rawKey);
      size = val ? new Blob([val]).size : 0;
    } catch (e) {}
    let name = 'Временные данные';
    let detail = rawKey;
    if (rawKey.startsWith('news_feed_data')) { name = 'Лента новостей и постов'; detail = 'Кэш новостей, видео и обновлений'; }
    else if (rawKey.startsWith('gh_api_')) { name = 'Ответы GitHub API'; detail = rawKey.replace(/^gh_api_/, ''); }
    else if (rawKey.startsWith('video_preview_')) { name = 'Превью видео'; detail = rawKey.replace(/^video_preview_/, ''); }
    else if (rawKey.startsWith('video_download_')) { name = 'Ссылки на скачивание видео'; detail = rawKey.replace(/^video_download_/, ''); }
    else if (rawKey.startsWith('comments_')) { name = 'Кэш комментариев'; detail = rawKey; }
    else if (rawKey.startsWith('reactions_')) { name = 'Кэш реакций'; detail = rawKey; }
    else if (rawKey.startsWith('post_')) { name = 'Кэш просмотренных постов'; detail = rawKey; }
    else if (rawKey.startsWith('game_issues_')) { name = 'Кэш обращений'; detail = rawKey; }
    else if (rawKey.startsWith('github_all_releases')) { name = 'Список релизов GitHub'; detail = 'Все версии для загрузки'; }
    else if (/^(unified_)?(yt|itch|rss|twitch)/i.test(rawKey)) { name = 'Внешние ленты'; detail = rawKey; }
    else if (rawKey.startsWith('i18n_')) { name = 'Переводы'; detail = rawKey; }
    return { name, detail, rawKey, storage, size };
  }

  async function loadQueueItems(modal, t) {
    const container = modal?.querySelector('#rate-queue');
    if (!container) return;
    const items = await getAllQueueItems(true);
    const pending = items.filter(i => i.status === 'pending');
    const failed = items.filter(i => i.status === 'failed');
    const countEl = modal.querySelector('#queue-count');
    if (countEl) countEl.textContent = pending.length;

    const localPosts = getLocalPostsSafe();
    const pendingPosts = items.filter(i => i.action === 'posts' && i.data.mode !== 'edit');
    const cards = [];
    const seenLocal = new Set();
    for (const item of pendingPosts) {
      const localId = item.data.localId;
      if (localId) seenLocal.add(localId);
      cards.push({ item, data: item.data, status: item.status });
    }
    for (const lp of localPosts) {
      if (lp.id && seenLocal.has(lp.id)) continue;
      cards.push({ item: null, data: { title: lp.title, body: lp.body, labels: lp.labels || [], localId: lp.id, date: lp.date }, status: 'local' });
    }

    const otherItems = items.filter(i => !(i.action === 'posts' && i.data.mode !== 'edit'));

    let html = '';
    html += `<div class="rate-section-head"><i class="fas fa-paper-plane"></i> <div><h3>Посты, которые опубликуются позже</h3><span class="rate-section-hint">Они уже видны на сайте с пометкой ожидания и отправятся автоматически, когда появится лимит или связь.</span></div></div>`;
    if (cards.length === 0) {
      html += `<div class="rate-empty-inline"><i class="fas fa-inbox"></i> Нет отложенных постов — всё опубликовано.</div>`;
    } else {
      html += `<div class="queued-posts-grid">` + cards.map(({ item, data, status }) => {
        const isFailed = status === 'failed';
        const statusText = isFailed ? 'Не удалось — можно повторить' : (status === 'local' ? 'Ожидает очереди' : 'Опубликуется автоматически');
        const labels = Array.isArray(data.labels) ? data.labels : [];
        const time = item ? new Date(item.timestamp).toLocaleString() : (data.date ? new Date(data.date).toLocaleString() : 'сейчас');
        return `
          <div class="queued-post-card ${isFailed ? 'is-failed' : ''}">
            <div class="queued-post-head">
              <span class="queued-badge"><i class="fas ${isFailed ? 'fa-exclamation-triangle' : 'fa-clock'}"></i> ${escapeHtml(statusText)}</span>
              <span class="queued-time">${escapeHtml(time)}</span>
            </div>
            <h4>${escapeHtml(data.title || 'Без названия')}</h4>
            <p>${escapeHtml(shortPreview(data.body, 220))}</p>
            ${labels.length ? `<div class="queued-labels">${labels.map(l => `<span>${escapeHtml(l)}</span>`).join('')}</div>` : ''}
            ${isFailed && item.lastError ? `<div class="queued-error"><i class="fas fa-circle-exclamation"></i> ${escapeHtml(item.lastError)}</div>` : ''}
            <div class="queued-post-foot">
              ${item ? `<button class="queue-cancel-btn" data-id="${item.id}" title="Убрать из очереди"><i class="fas fa-trash-alt"></i> Убрать</button>` : ''}
              ${item && isFailed ? `<button class="queue-retry-btn" data-id="${item.id}"><i class="fas fa-rotate-right"></i> Повторить</button>` : ''}
            </div>
          </div>`;
      }).join('') + `</div>`;
    }

    html += `<div class="rate-section-head"><i class="fas fa-list-check"></i> <div><h3>Остальные действия в очереди</h3><span class="rate-section-hint">Комментарии, реакции, закладки и другие отложенные операции.</span></div></div>`;
    if (otherItems.length === 0) {
      html += `<div class="rate-empty-inline"><i class="fas fa-check-circle"></i> ${t('noPendingActions') || 'Нет отложенных действий'}</div>`;
    } else {
      html += `<div class="rate-queue-cards">` + otherItems.map(item => {
        const isFailed = item.status === 'failed';
        const title = actionTitle(item.action, item.data, t);
        const sub = actionSubtitle(item.action, item.data);
        const label = t('action' + item.action.charAt(0).toUpperCase() + item.action.slice(1)) || actionLabels[item.action] || item.action;
        return `
          <div class="rate-queue-card ${isFailed ? 'is-failed' : ''}">
            <span class="rate-queue-icon"><i class="fas ${actionIcons[item.action] || 'fa-circle'}"></i></span>
            <div class="rate-queue-info">
              <div class="rate-queue-top"><strong>${escapeHtml(title)}</strong><span class="rate-queue-type">${escapeHtml(label)}</span></div>
              ${sub ? `<p>${escapeHtml(sub)}</p>` : ''}
              <small>${escapeHtml(new Date(item.timestamp).toLocaleString())}${isFailed ? ' · не отправлено' : (item.retries ? ` · попыток: ${item.retries}` : '')}${isFailed && item.lastError ? ' · ' + escapeHtml(item.lastError) : ''}</small>
            </div>
            <div class="rate-queue-actions">
              ${isFailed ? `<button class="queue-retry-btn" data-id="${item.id}" title="Повторить"><i class="fas fa-rotate-right"></i></button>` : ''}
              <button class="queue-cancel-btn" data-id="${item.id}" title="Убрать из очереди"><i class="fas fa-times"></i></button>
            </div>
          </div>`;
      }).join('') + `</div>`;
    }
    container.innerHTML = html;
  }

  async function loadHistoryItems(modal, t) {
    const container = modal?.querySelector('#rate-history');
    if (!container) return;
    const history = getHistory().slice(-50).reverse();
    if (history.length === 0) {
      container.innerHTML = `<div class="empty-queue"><i class="fas fa-history"></i> История пока пуста</div>`;
      return;
    }
    container.innerHTML = `<div class="rate-history-cards">` + history.map(h => {
      let data = {};
      try { data = JSON.parse(h.data || '{}'); } catch (e) {}
      const title = actionTitle(h.action, data, t);
      const sub = actionSubtitle(h.action, data);
      const label = t('action' + h.action.charAt(0).toUpperCase() + h.action.slice(1)) || actionLabels[h.action] || h.action;
      return `
        <div class="rate-history-card ${h.status}">
          <span class="rate-history-status">${h.status === 'completed' ? '<i class="fas fa-check"></i>' : '<i class="fas fa-times"></i>'}</span>
          <div class="rate-history-info">
            <div class="rate-queue-top"><strong>${escapeHtml(title)}</strong><span class="rate-queue-type">${escapeHtml(label)}</span></div>
            ${sub ? `<p>${escapeHtml(sub)}</p>` : ''}
          </div>
          <span class="rate-time">${escapeHtml(new Date(h.timestamp).toLocaleString())}</span>
        </div>`;
    }).join('') + `</div>`;
  }

  function renderCacheKeysList(container, t) {
    const keys = getCacheKeys();
    if (keys.length === 0) {
      container.innerHTML = `<div class="empty-queue"><i class="fas fa-database"></i> Кэш пуст — сохранять и очищать нечего.</div>`;
      return;
    }
    container.innerHTML = keys.map(key => {
      const info = describeCacheKey(key);
      return `
        <div class="cache-key-item">
          <span class="cache-key-icon"><i class="fas fa-database"></i></span>
          <div class="cache-key-info">
            <strong>${escapeHtml(info.name)}</strong>
            <small title="${escapeHtml(info.detail)}">${escapeHtml(info.detail)}</small>
          </div>
          <span class="cache-key-meta">${info.storage === 'session' ? 'сессия' : 'локально'}${info.size ? ' · ' + formatBytes(info.size) : ''}</span>
          <button class="cache-delete-btn" data-key="${escapeHtml(key)}" title="Удалить запись"><i class="fas fa-times"></i></button>
        </div>`;
    }).join('');
    container.querySelectorAll('.cache-delete-btn').forEach(btn => {
      btn.addEventListener('click', async (e) => {
        const key = btn.dataset.key;
        if (!key) return;
        const info = describeCacheKey(key);
        const ok = await window.Dialog.showConfirm({
          title: 'Удалить запись кэша',
          message: `Удалить «${info.name}»? Это временные данные — лимиты, очередь и закладки не пострадают.`,
          confirmText: 'Удалить',
          cancelText: t('feedbackCancel') || 'Отмена',
          danger: true
        });
        if (ok) {
          deleteCacheKey(key);
          window.UIUtils?.showToast('Запись кэша удалена', 'success');
          refreshPanel();
        }
      });
    });
  }

  function loadCacheItems(modal, t) {
    const container = modal?.querySelector('.cache-keys-list');
    if (!container) return;
    renderCacheKeysList(container, t);
  }

  function getCacheKeys() {
    const keys = new Set();
    const sessionExclude = PROTECTED_SESSION_PREFIXES.concat(['last_comment_time']);
    for (let i = 0; i < sessionStorage.length; i++) {
      const key = sessionStorage.key(i);
      if (!key || key.endsWith('_time')) continue;
      if (!sessionExclude.some(ex => key.startsWith(ex))) {
        keys.add('session:' + key);
      }
    }
    for (let i = 0; i < localStorage.length; i++) {
      const key = localStorage.key(i);
      if (!key || key.endsWith('_time')) continue;
      if (!PROTECTED_LOCAL_PREFIXES.some(ex => key.startsWith(ex))) {
        keys.add('local:' + key);
      }
    }
    return Array.from(keys).sort();
  }

  function deleteCacheKey(fullKey) {
    const idx = String(fullKey).indexOf(':');
    if (idx === -1) return;
    const storage = fullKey.slice(0, idx);
    const key = fullKey.slice(idx + 1);
    if (!key) return;
    const store = storage === 'session' ? sessionStorage : storage === 'local' ? localStorage : null;
    if (!store) return;
    store.removeItem(key);
    store.removeItem(key + '_time');
  }

  function updateTimerDisplay(modal) {
    const timerEl = modal?.querySelector('.rate-timer strong');
    if (!timerEl) return;
    const now = new Date();
    const midnight = new Date(now);
    midnight.setHours(24, 0, 0, 0);
    const ms = midnight - now;
    const hours = Math.floor(ms / 3600000);
    const minutes = Math.floor((ms % 3600000) / 60000);
    timerEl.textContent = `${hours}ч ${minutes}м`;
  }

  function updateIndicators() {
    document.querySelectorAll('.rate-indicator').forEach(el => {
      const action = el.dataset.action;
      if (action && LIMITS[action] !== undefined) {
        el.textContent = getRemaining(action);
      }
    });
  }

  function addIndicator(parent, action, label) {
    const wrapper = document.createElement('span');
    wrapper.className = 'rate-indicator-wrapper';
    wrapper.style.cssText = 'font-size: 12px; color: var(--text-secondary); margin-left: 8px;';
    const text = document.createElement('span');
    text.textContent = label + ' ';
    wrapper.appendChild(text);
    const indicator = document.createElement('span');
    indicator.className = 'rate-indicator';
    indicator.dataset.action = action;
    indicator.textContent = getRemaining(action);
    wrapper.appendChild(indicator);
    parent.appendChild(wrapper);
    return indicator;
  }

  let syncRegistered = false;
  const SYNC_TAG = 'github-queue-sync';

  async function registerSync() {
    if (syncRegistered) return;
    if (!('serviceWorker' in navigator) || !('SyncManager' in window)) return;
    try {
      const registration = await navigator.serviceWorker.ready;
      await registration.sync.register(SYNC_TAG);
      syncRegistered = true;
      console.log('[RateLimits] Background sync registered');
    } catch (err) {
      console.warn('[RateLimits] Background sync registration failed:', err);
    }
  }

  if (navigator.serviceWorker) {
    navigator.serviceWorker.addEventListener('message', (event) => {
      if (event.data?.type === 'SYNC_TRIGGERED') {
        processQueue().catch(console.error);
      }
    });
  }

  async function waitForLimit(action, timeout = 30000) {
    const start = Date.now();
    while (Date.now() - start < timeout) {
      if (checkLimit(action)) {
        return true;
      }
      await new Promise(r => setTimeout(r, 1000));
    }
    return false;
  }

  function init() {
    loadCounts();
    setInterval(() => {
      checkDayReset();
    }, 60000);

    processQueue().catch(console.warn);

    // Повторяем очередь сразу при возвращении сети и периодически (для отложенных повторов)
    window.addEventListener('online', () => {
      syncRegistered = false;
      processQueue().catch(console.warn);
    });
    setInterval(() => {
      if (typeof navigator !== 'undefined' && navigator.onLine === false) return;
      getPendingActions().then(items => {
        if (items.some(i => !i.nextRetryAt || Date.now() >= i.nextRetryAt)) {
          processQueue().catch(console.warn);
        }
      }).catch(() => {});
    }, 30000);

    window.addEventListener('github-auth-ready', () => {
      const profile = document.querySelector('.nav-profile');
      if (profile) {
        const dropdown = profile.querySelector('.profile-dropdown');
        if (dropdown && !dropdown.querySelector('[data-action="rate-panel"]')) {
          const t = window.I18n?.translate || (k => k);
          const item = document.createElement('div');
          item.className = 'profile-dropdown-item';
          item.dataset.action = 'rate-panel';
          item.innerHTML = `<i class="fas fa-chart-bar"></i> ${t('ratePanel')}`;
          const divider = dropdown.querySelector('.profile-dropdown-divider');
          if (divider) {
            dropdown.insertBefore(item, divider);
          } else {
            dropdown.appendChild(item);
          }
        }
      }
    });

    window.addEventListener('open-rate-panel', () => {
      openRatePanel();
    });

    document.addEventListener('click', (e) => {
      const indicator = e.target.closest('.rate-indicator-wrapper, .rate-indicator');
      if (indicator) {
        openRatePanel();
      }
    });

    updateIndicators();
    console.log('[RateLimits] Инициализирован');
  }

  function debounce(fn, delay) {
    let timer;
    return function(...args) {
      clearTimeout(timer);
      timer = setTimeout(() => fn.apply(this, args), delay);
    };
  }

  const actionLabels = {
    posts: window.I18n?.translate('actionPosts') || 'Посты',
    comments: window.I18n?.translate('actionComments') || 'Комментарии',
    storageAdds: window.I18n?.translate('actionStorageAdds') || 'Добавления в хранилище',
    cacheClears: window.I18n?.translate('actionCacheClears') || 'Очистка кеша',
    reactions: window.I18n?.translate('actionReactions') || 'Реакции'
  };

  const actionIcons = {
    posts: 'fa-newspaper',
    comments: 'fa-comment',
    storageAdds: 'fa-box-archive',
    cacheClears: 'fa-broom',
    reactions: 'fa-heart'
  };

  window.RateLimits = {
    init,
    checkLimit,
    increment,
    getRemaining,
    enqueueAction,
    cancelAction,
    retryAction,
    getAllQueueItems,
    processQueue,
    openRatePanel,
    addIndicator,
    updateIndicators,
    getPendingActions,
    getHistory,
    addHistory,
    LIMITS,
    actionLabels,
    clearAllCache: clearAllCacheInternal,
    clearStaleCache,
    getCacheKeys,
    deleteCacheKey,
    waitForLimit
  };

  if (document.readyState === 'loading') {
    document.addEventListener('DOMContentLoaded', init);
  } else {
    init();
  }
})();