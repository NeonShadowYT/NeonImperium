// js/features/ui-feedback.js – с локализацией, обновление при смене языка
// cacheGet/cacheSet теперь асинхронные (шифрование через CacheCrypto).
//
// ВАЖНО: файл грузится ДО js/lang.js, поэтому t() должен быть динамическим:
// проверять window.I18n.translate в момент вызова, а не при init модуля.
(function() {
  const {
    createElement, escapeHtml, renderMarkdown, loadModule,
    performAction, isActionStillValid,
    cacheRemoveByPrefix, CONFIG, getPlainTextLength, containsGitHubToken,
    cacheGet, cacheSet, sanitizeHtml
  } = window.GithubCore;
  const { getCurrentUser, isAdmin, hasScope, getToken } = window.GithubAuth;
  const { showToast, createModal, saveDraft, loadDraft, clearDraft } = window.UIUtils;

  const REACTIONS_CACHE_TTL = 5 * 60 * 1000;
  const COMMENTS_CACHE_TTL = 10 * 60 * 1000;
  const COMMENTS_ERROR_COOLDOWN = 5 * 60 * 1000;

  const reactionsCache = new Map();
  const commentsCache = new Map();
  const pendingCommentsRequests = new Map();
  const commentsErrorTimestamps = new Map();

  let reactionsListCache = new Map();
  const CACHE_TTL = 5 * 60 * 1000;

  const LAST_COMMENT_KEY = 'last_comment_time';
  const COMMENT_COOLDOWN = 10000;

  const markdownCache = new Map();

  const MIN_COMMENT_LENGTH = 10;
  const MIN_POST_BODY_LENGTH = 20;
  const MIN_POST_TITLE_LENGTH = 3;

  let currentModalAbortController = null;
  let currentModalLoading = null;

  // ---------- Локальные (оптимистичные) данные: комментарии, посты, реакции ----------
  const OPT_COMMENTS_KEY = 'optimistic_comments_v1';
  const OPT_POSTS_KEY = 'optimistic_posts_v1';
  const LOCAL_ID_MAP_KEY = 'local_post_id_map';

  function readLocalJson(key, fallback) {
    try {
      const raw = localStorage.getItem(key);
      return raw ? JSON.parse(raw) : fallback;
    } catch (e) { return fallback; }
  }
  function writeLocalJson(key, value) {
    try { localStorage.setItem(key, JSON.stringify(value)); } catch (e) { /* noop */ }
  }
  function getLocalComments(issueNumber) {
    const map = readLocalJson(OPT_COMMENTS_KEY, {});
    return Array.isArray(map[String(issueNumber)]) ? map[String(issueNumber)] : [];
  }
  function saveLocalComment(issueNumber, comment) {
    const map = readLocalJson(OPT_COMMENTS_KEY, {});
    const key = String(issueNumber);
    const list = Array.isArray(map[key]) ? map[key] : [];
    if (!list.some(c => c.id === comment.id)) list.push(comment);
    map[key] = list;
    writeLocalJson(OPT_COMMENTS_KEY, map);
  }
  function updateLocalComment(issueNumber, commentId, patch) {
    const map = readLocalJson(OPT_COMMENTS_KEY, {});
    const key = String(issueNumber);
    const list = Array.isArray(map[key]) ? map[key] : [];
    const item = list.find(c => c.id === commentId);
    if (item) Object.assign(item, patch);
    map[key] = list;
    writeLocalJson(OPT_COMMENTS_KEY, map);
  }
  function removeLocalComment(issueNumber, commentId) {
    const map = readLocalJson(OPT_COMMENTS_KEY, {});
    const key = String(issueNumber);
    const list = (Array.isArray(map[key]) ? map[key] : []).filter(c => c.id !== commentId);
    if (list.length) map[key] = list; else delete map[key];
    writeLocalJson(OPT_COMMENTS_KEY, map);
  }
  function getLocalPosts() {
    const list = readLocalJson(OPT_POSTS_KEY, []);
    return Array.isArray(list) ? list : [];
  }
  function addLocalPost(post) {
    const list = getLocalPosts().filter(p => p.id !== post.id);
    list.unshift(post);
    writeLocalJson(OPT_POSTS_KEY, list);
  }
  function removeLocalPost(localId) {
    writeLocalJson(OPT_POSTS_KEY, getLocalPosts().filter(p => p.id !== localId));
  }
  function mergeComments(serverComments, issueNumber) {
    const base = Array.isArray(serverComments) ? serverComments : [];
    const local = getLocalComments(issueNumber);
    const seen = new Set(base.map(c => c.id));
    return [...base, ...local.filter(c => !seen.has(c.id))];
  }
  function extractThumbFromBody(body) {
    if (!body) return null;
    const md = String(body).match(/!\[[^\]]*\]\(\s*(https?:\/\/[^)\s]+)/);
    if (md) return md[1];
    const img = String(body).match(/<img[^>]+src=["'](https?:\/\/[^"']+)["']/i);
    return img ? img[1] : null;
  }
  function isLocalPostId(id) { return String(id || '').startsWith('local-'); }
  function isPendingLocalComment(c) { return !!(c && (c._pending || c._failed)); }

  // Реакции: накладываем ожидающие из очереди поверх серверных (без отката)
  async function overlayPendingReactions(container, issueNumber, reactions, currentUser, onAddHeart, onRemoveHeart) {
    if (!container || !window.RateLimits?.getPendingActions) return;
    try {
      const pending = await window.RateLimits.getPendingActions();
      const mine = (pending || []).filter(a => a.action === 'reactions' && String(a.data?.issueNumber) === String(issueNumber));
      if (!mine.length) return;
      if (!document.body.contains(container)) return;
      const merged = reactions.slice();
      const existing = new Set(merged.filter(r => r.user && r.user.login === currentUser).map(r => r.content));
      mine.forEach(a => {
        const content = a.data?.content;
        if (!content || existing.has(content)) return;
        existing.add(content);
        merged.push({ content, user: { login: currentUser }, _pending: true });
      });
      renderReactionsBase(container, issueNumber, merged, currentUser, onAddHeart, onRemoveHeart, true);
    } catch (e) { /* noop */ }
  }

  function handleQueueReplayEvent(e) {
    const detail = e.detail || {};
    const action = detail.action;
    const data = detail.data || {};
    if (action === 'comments') {
      const issueKey = String(data.issueNumber || '');
      if (data.localId) {
        removeLocalComment(issueKey, data.localId);
        // Если пост был локальным, переносим локальные комменты на серверный номер
        if (detail.resolvedIssueNumber && String(detail.resolvedIssueNumber) !== issueKey) {
          const map = readLocalJson(OPT_COMMENTS_KEY, {});
          const list = map[issueKey] || [];
          if (list.length) {
            const target = String(detail.resolvedIssueNumber);
            map[target] = [...(map[target] || []), ...list];
            delete map[issueKey];
            writeLocalJson(OPT_COMMENTS_KEY, map);
          }
        }
      }
      if (activeFullModal && String(activeFullModal.item.id) === issueKey) {
        const container = activeFullModal.modal.querySelector('#modal-comments-list');
        if (container) loadComments(activeFullModal.item.id, container, () => {});
      }
    }
    if (action === 'posts' && data.localId) {
      if (detail.resolvedIssueNumber) {
        const map = readLocalJson(LOCAL_ID_MAP_KEY, {});
        map[data.localId] = detail.resolvedIssueNumber;
        writeLocalJson(LOCAL_ID_MAP_KEY, map);
      }
      removeLocalPost(data.localId);
      window.dispatchEvent(new CustomEvent('neon-local-post-resolved', { detail: { localId: data.localId, issue: detail.result } }));
    }
    if (action === 'reactions' && activeFullModal && String(activeFullModal.item.id) === String(data.issueNumber)) {
      const container = activeFullModal.modal.querySelector('#modal-reactions');
      if (container) {
        const cached = reactionsCache.get(data.issueNumber);
        if (cached) renderReactions(container, data.issueNumber, cached, getCurrentUser());
      }
    }
  }
  window.addEventListener('neon-action-completed', handleQueueReplayEvent);
  window.addEventListener('neon-action-failed', handleQueueReplayEvent);
  window.addEventListener('neon-action-cancelled', (e) => {
    const detail = e.detail || {};
    const action = detail.action;
    const data = detail.data || {};
    if (action === 'posts' && data.localId) {
      removeLocalPost(data.localId);
      window.dispatchEvent(new CustomEvent('neon-local-post-resolved', { detail: { localId: data.localId, issue: null } }));
    }
    if (action === 'comments' && data.localId) {
      removeLocalComment(String(data.issueNumber || ''), data.localId);
      if (activeFullModal && String(activeFullModal.item.id) === String(data.issueNumber)) {
        const container = activeFullModal.modal.querySelector('#modal-comments-list');
        if (container) loadComments(activeFullModal.item.id, container, () => {});
      }
    }
    if (action === 'reactions' && activeFullModal && String(activeFullModal.item.id) === String(data.issueNumber)) {
      const container = activeFullModal.modal.querySelector('#modal-reactions');
      const cached = reactionsCache.get(data.issueNumber);
      if (container && cached) renderReactions(container, data.issueNumber, cached, getCurrentUser());
    }
  });

  // Динамический переводчик: смотрит на window.I18n в момент вызова.
  // Fallback на встроенные русские тексты для критичных ключей.
  function t(key) {
    if (window.I18n && typeof window.I18n.translate === 'function') {
      const val = window.I18n.translate(key);
      if (val && val !== key) return val;
    }
    switch (key) {
      case 'noComments': return 'Нет комментариев';
      case 'loginToComment': return 'Войдите, чтобы комментировать';
      case 'comments': return 'Комментарии';
      case 'send': return 'Отправить';
      case 'enterText': return 'Введите текст';
      case 'postsRemaining': return 'Осталось постов';
      case 'title': return 'Заголовок';
      case 'createPost': return 'Создать пост';
      case 'editPost': return 'Редактировать пост';
      case 'update': return 'Обновить';
      case 'publish': return 'Опубликовать';
      case 'viewsLabel': return 'Просмотры';
      default: return key;
    }
  }

  function validateTextContent(text, minLength, fieldName = 'Текст') {
    if (containsGitHubToken(text)) {
      showToast(t('githubTokenDetected'), 'error');
      return false;
    }
    const plainLength = getPlainTextLength(text);
    if (plainLength < minLength) {
      showToast(`${fieldName} ${t('commentTooShort')}`, 'error');
      return false;
    }
    return true;
  }

  async function renderMarkdownWithEditor(text, targetElement, cacheKey = null) {
    if (!text) { targetElement.innerHTML = ''; return; }
    if (cacheKey && markdownCache.has(cacheKey)) {
      targetElement.innerHTML = markdownCache.get(cacheKey);
      return;
    }
    try {
      let html;
      if (window.marked) {
        if (typeof marked.setOptions === 'function') marked.setOptions({ gfm: true, breaks: true, headerIds: false, mangle: false });
        if (typeof marked.parse === 'function') html = await marked.parse(text);
        else if (typeof marked === 'function') html = marked(text);
        else throw new Error('marked not callable');
      } else {
        html = text.replace(/\n/g, '<br>');
      }
      const clean = sanitizeHtml(html);
      if (cacheKey) markdownCache.set(cacheKey, clean);
      targetElement.innerHTML = clean;
    } catch (e) {
      console.warn('Markdown error:', e);
      targetElement.textContent = text;
    }
  }

  function renderReactions(container, issueNumber, reactions, currentUser, onAddHeart, onRemoveHeart) {
    if (!container) return;
    reactionsCache.set(issueNumber, reactions);
    renderReactionsBase(container, issueNumber, reactions, currentUser, onAddHeart, onRemoveHeart, false);
    overlayPendingReactions(container, issueNumber, reactions, currentUser, onAddHeart, onRemoveHeart);
  }

  function renderReactionsBase(container, issueNumber, reactions, currentUser, onAddHeart, onRemoveHeart, fromPending) {
    if (!container) return;
    const filtered = reactions.filter(r => r.content === 'heart' || r.content === 'eyes');
    const counts = new Map();
    const userReactions = new Set();
    filtered.forEach(r => {
      counts.set(r.content, (counts.get(r.content) || 0) + 1);
      if (r.user && r.user.login === currentUser) userReactions.add(r.content);
    });

    container.innerHTML = '';
    const btnsDiv = createElement('div', 'reactions-buttons', { display: 'flex', gap: '6px', flexWrap: 'wrap' });

    const heartCount = counts.get('heart') || 0;
    const isHeartActive = userReactions.has('heart');
    const heartBtn = createElement('button', 'reaction-button' + (isHeartActive ? ' active' : ''), {
      display: 'inline-flex', alignItems: 'center', gap: '4px',
      padding: '4px 10px',
      borderRadius: '30px',
      fontSize: '13px',
      cursor: isHeartActive ? 'default' : 'pointer',
      border: '1px solid var(--border)',
      background: isHeartActive ? 'var(--accent-strong)' : 'var(--bg-primary)',
      color: isHeartActive ? '#fff' : 'var(--text-secondary)',
      transition: 'background 0.15s, border-color 0.15s, color 0.15s, transform 0.1s',
      opacity: isHeartActive ? '1' : '0.8'
    }, { type: 'button', 'aria-pressed': isHeartActive ? 'true' : 'false' });
    if (isHeartActive) heartBtn.disabled = true;
    heartBtn.innerHTML = sanitizeHtml(`<span class="reaction-emoji">❤️</span><span class="reaction-count">${heartCount || ''}</span>`);

    if (!isHeartActive) {
      heartBtn.addEventListener('click', (e) => {
        e.stopPropagation();
        if (!currentUser) { showToast(t('loginToGitHub'), 'error'); return; }
        // Оптимистично: сразу показываем лайк, не дожидаясь сервера и не откатываем при ошибке
        heartBtn.disabled = true;
        heartBtn.classList.add('active');
        heartBtn.setAttribute('aria-pressed', 'true');
        heartBtn.style.pointerEvents = 'none';
        heartBtn.style.background = 'linear-gradient(135deg, var(--accent-strong), #0f7f9e 60%, var(--accent-strong-2))';
        heartBtn.style.color = '#fff';
        heartBtn.style.opacity = '1';
        const countSpan = heartBtn.querySelector('.reaction-count');
        if (countSpan) {
          const current = parseInt(countSpan.textContent) || 0;
          countSpan.textContent = current + 1;
        }
        // Добавляем в кэш реакций, чтобы состояние не терялось при перерисовке
        const cachedList = (reactionsCache.get(issueNumber) || reactions).slice();
        cachedList.push({ content: 'heart', user: { login: currentUser }, _pending: true });
        reactionsCache.set(issueNumber, cachedList);
        performAction('reactions', { issueNumber, content: 'heart' }, () => window.GithubAPI.addReaction(issueNumber, 'heart'))
          .then(async result => {
            if (result.queued) showToast(t('heartQueued'), 'info');
            else {
              const list = reactionsCache.get(issueNumber) || cachedList;
              const pending = list.find(r => r.content === 'heart' && r.user && r.user.login === currentUser && r._pending);
              if (pending) pending._pending = false;
              try { await cacheSet(`reactions_${issueNumber}`, list); } catch (e) { /* noop */ }
              showToast(t('heartAdded'), 'success');
            }
          })
          .catch(err => {
            // Не откатываем: лайк уже сохранён локально и попадёт в очередь
            try {
              if (window.RateLimits?.enqueueAction) window.RateLimits.enqueueAction('reactions', { issueNumber, content: 'heart' });
            } catch (e2) { /* noop */ }
            showToast(t('loadError') + ': ' + err.message, 'error');
          });
      });
    }
    btnsDiv.appendChild(heartBtn);

    const eyesCount = counts.get('eyes') || 0;
    const hasEyes = userReactions.has('eyes');
    const eyesSpan = createElement('span', 'reaction-static', {
      display: 'inline-flex', alignItems: 'center', gap: '4px',
      padding: '4px 10px', background: 'var(--bg-primary)', border: '1px solid var(--border)',
      borderRadius: '30px', fontSize: '13px', color: 'var(--text-secondary)', cursor: 'default'
    }, { title: t('viewsLabel'), 'aria-label': `${t('viewsLabel')}: ${eyesCount}` });
    eyesSpan.innerHTML = sanitizeHtml(`<span class="reaction-emoji" aria-hidden="true">👀</span><span class="reaction-count">${eyesCount || ''}</span>`);
    btnsDiv.appendChild(eyesSpan);

    // 👀 — только автоматический счётчик просмотров для авторизованного пользователя.
    if (currentUser && !hasEyes && !fromPending && !isLocalPostId(issueNumber)) {
      const eyesKey = `eyes_${issueNumber}`;
      if (!sessionStorage.getItem(eyesKey)) {
        sessionStorage.setItem(eyesKey, '1');
        const countSpan = eyesSpan.querySelector('.reaction-count');
        if (countSpan) {
          const current = parseInt(countSpan.textContent) || 0;
          countSpan.textContent = current + 1;
        }
        performAction('reactions', { issueNumber, content: 'eyes' }, () => window.GithubAPI.addReaction(issueNumber, 'eyes'))
          .then(async result => {
            console.log(result.queued ? '[👀] Реакция поставлена в очередь' : '[👀] Реакция успешно добавлена');
            if (!result.queued) {
              const baseList = (reactionsCache.get(issueNumber) || []).slice();
              baseList.push({ content: 'eyes', user: { login: currentUser } });
              reactionsCache.set(issueNumber, baseList);
              try { await cacheSet(`reactions_${issueNumber}`, baseList); } catch (e) { /* noop */ }
            } else {
              const baseList = (reactionsCache.get(issueNumber) || []).slice();
              baseList.push({ content: 'eyes', user: { login: currentUser }, _pending: true });
              reactionsCache.set(issueNumber, baseList);
            }
          })
          .catch(err => console.warn('Ошибка при добавлении 👀:', err));
      }
    }

    container.appendChild(btnsDiv);
  }

  async function loadComments(issueNumber, container, onUpdate, signal) {
    if (isLocalPostId(issueNumber)) {
      if (!signal?.aborted) renderComments(getLocalComments(issueNumber), container);
      return;
    }
    if (!window.GithubAPI) await loadModule('js/core/github-api.js');

    const lastErrorTime = commentsErrorTimestamps.get(issueNumber);
    if (lastErrorTime && (Date.now() - lastErrorTime < COMMENTS_ERROR_COOLDOWN)) {
      const localOnly = getLocalComments(issueNumber);
      if (localOnly.length) renderComments(localOnly, container);
      else container.innerHTML = '<p class="text-secondary" style="text-align:center;">Комментарии временно недоступны</p>';
      return;
    }

    const cacheKey = `comments_${issueNumber}`;
    const cached = await cacheGet(cacheKey, COMMENTS_CACHE_TTL);
    if (cached && !signal?.aborted) {
      renderComments(mergeComments(cached, issueNumber), container);
      return;
    }

    if (pendingCommentsRequests.has(issueNumber)) {
      try {
        const comments = await pendingCommentsRequests.get(issueNumber);
        if (!signal?.aborted) renderComments(mergeComments(comments, issueNumber), container);
      } catch (err) {
        if (err.name === 'AbortError') return;
        commentsErrorTimestamps.set(issueNumber, Date.now());
        const localOnly = getLocalComments(issueNumber);
        if (localOnly.length) renderComments(localOnly, container);
        else container.innerHTML = '<p class="error-message">Ошибка загрузки комментариев</p>';
      }
      return;
    }

    let attempts = 0;
    const maxAttempts = 2;
    const promise = (async () => {
      while (attempts < maxAttempts) {
        try {
          const comments = await window.GithubAPI.loadComments(issueNumber, signal);
          if (signal && signal.aborted) throw new Error('Aborted');
          await cacheSet(cacheKey, comments);
          commentsErrorTimestamps.delete(issueNumber);
          return comments;
        } catch (err) {
          attempts++;
          if (err.name === 'AbortError' || err.message === 'Aborted') throw err;
          if (attempts < maxAttempts) {
            await new Promise(r => setTimeout(r, 1000 * attempts));
          } else {
            commentsErrorTimestamps.set(issueNumber, Date.now());
            throw err;
          }
        }
      }
    })();

    pendingCommentsRequests.set(issueNumber, promise);

    try {
      const comments = await promise;
      if (!signal?.aborted) {
        renderComments(mergeComments(comments, issueNumber), container);
      }
    } catch (err) {
      if (err.name === 'AbortError' || err.message === 'Aborted') return;
      const localOnly = getLocalComments(issueNumber);
      if (localOnly.length) renderComments(localOnly, container);
      else container.innerHTML = '<p class="error-message">Ошибка загрузки комментариев</p>';
    } finally {
      setTimeout(() => {
        pendingCommentsRequests.delete(issueNumber);
      }, 100);
    }
  }

  function renderComments(comments, container) {
    container.innerHTML = '';
    if (comments.length === 0) {
      const ncText = t('noComments');
      const finalText = (ncText && ncText !== 'noComments') ? ncText : 'Нет комментариев';
      container.innerHTML = sanitizeHtml(`<p class="text-secondary" style="text-align:center;">${finalText}</p>`);
      return;
    }
    const currentUser = getCurrentUser();
    const fragment = document.createDocumentFragment();
    for (const c of comments) {
      const pending = isPendingLocalComment(c);
      const failed = !!c._failed;
      const commentDiv = createElement('div', 'comment' + (pending ? ' comment--pending' : '') + (failed ? ' comment--failed' : ''), { marginBottom: '8px', padding: '12px', background: 'var(--bg-primary)', borderRadius: '16px', position: 'relative', opacity: pending ? '0.82' : '1' });
      commentDiv.dataset.id = c.id;
      const header = createElement('div', 'comment-meta', { display: 'flex', justifyContent: 'space-between', fontSize: '12px', marginBottom: '4px', gap: '8px', flexWrap: 'wrap' });
      const statusBadge = failed
        ? '<span class="comment-status comment-status--failed">не отправлено — попробуем позже</span>'
        : (pending ? '<span class="comment-status">ожидает отправки</span>' : '');
      header.innerHTML = sanitizeHtml(`<span class="comment-author">${escapeHtml(c.user?.login || 'вы')}</span><span>${new Date(c.created_at).toLocaleString()} ${statusBadge}</span>`);
      const body = createElement('div', 'comment-body', { marginTop: '4px' });
      renderMarkdownWithEditor(c.body, body);
      commentDiv.appendChild(header);
      commentDiv.appendChild(body);
      if (!pending && (currentUser === c.user?.login || isAdmin())) {
        const actions = createElement('div', 'comment-actions', { position: 'absolute', top: '8px', right: '8px', display: 'flex', gap: '4px', opacity: '0', transition: 'opacity 0.2s' });
        const editBtn = createElement('button', '', {}, { title: t('edit') });
        editBtn.innerHTML = '<i class="fas fa-pen"></i>';
        editBtn.addEventListener('click', (e) => { e.stopPropagation(); editCommentWithEditor(c.id, c.body, () => {}); });
        const delBtn = createElement('button', '', {}, { title: t('delete') });
        delBtn.innerHTML = '<i class="fas fa-trash-alt"></i>';
        delBtn.addEventListener('click', (e) => { e.stopPropagation(); deleteComment(c.id, () => {}); });
        actions.appendChild(editBtn);
        actions.appendChild(delBtn);
        commentDiv.appendChild(actions);
        commentDiv.addEventListener('mouseenter', () => actions.style.opacity = '1');
        commentDiv.addEventListener('mouseleave', () => actions.style.opacity = '0');
      }
      fragment.appendChild(commentDiv);
    }
    container.appendChild(fragment);
  }

  async function editCommentWithEditor(commentId, oldBody, onUpdate) {
    if (!window.Editor) await loadModule('js/features/editor.js');
    const newBody = prompt(t('edit'), oldBody);
    if (!newBody || newBody === oldBody) return;
    if (newBody.length > 400) {
      showToast(t('commentTooLong'), 'error');
      return;
    }
    if (!validateTextContent(newBody, MIN_COMMENT_LENGTH, t('comment'))) return;

    try {
      await window.GithubAPI.updateComment(commentId, newBody);
      showToast(t('updated'), 'success');
      if (onUpdate) onUpdate();
    } catch (err) { showToast(t('loadError'), 'error'); }
  }

  async function addComment(issueNumber, body, onUpdate) {
    if (!body.trim()) return showToast(t('enterText'), 'error');
    if (body.length > 400) {
      showToast(t('commentTooLong'), 'error');
      return;
    }
    if (!validateTextContent(body, MIN_COMMENT_LENGTH, t('comment'))) return;

    const currentUser = getCurrentUser();
    if (!currentUser) return showToast(t('loginToGitHub'), 'error');

    // Оптимистично: сразу показываем комментарий и сохраняем локально
    const tempId = 'local-' + Date.now() + '-' + Math.random().toString(36).slice(2, 7);
    const tempComment = {
      id: tempId,
      body,
      user: { login: currentUser },
      created_at: new Date().toISOString(),
      _pending: true
    };
    saveLocalComment(issueNumber, tempComment);
    const container = document.getElementById('modal-comments-list');
    if (container) renderComments(mergeComments([], issueNumber), container);

    performAction('comments', { issueNumber, body, localId: tempId }, () => window.GithubAPI.addComment(issueNumber, body))
      .then(result => {
        if (result.queued) {
          showToast(t('commentQueued'), 'info');
        } else {
          removeLocalComment(issueNumber, tempId);
          showToast(t('commentAdded'), 'success');
          localStorage.setItem(LAST_COMMENT_KEY, Date.now().toString());
          if (onUpdate) onUpdate();
        }
      })
      .catch(err => {
        updateLocalComment(issueNumber, tempId, { _pending: false, _failed: true });
        try {
          if (window.RateLimits?.enqueueAction) window.RateLimits.enqueueAction('comments', { issueNumber, body, localId: tempId });
        } catch (e2) { /* noop */ }
        showToast(t('loadError') + ': ' + err.message, 'error');
        if (container) renderComments(mergeComments([], issueNumber), container);
      });
  }

  async function deleteComment(commentId, onUpdate) {
    if (!confirm(t('deletePostConfirm'))) return;
    try {
      await window.GithubAPI.deleteComment(commentId);
      showToast(t('deleted'), 'success');
      if (onUpdate) onUpdate();
    } catch (err) { showToast(t('loadError'), 'error'); }
  }

  async function sharePost(title, url) {
    if (navigator.share) {
      try { await navigator.share({ title, url }); } catch(e) {}
    } else {
      navigator.clipboard.writeText(url);
      showToast(t('share') + ' ' + t('updated'), 'success');
    }
  }

  async function addToBookmarks(postData) {
    if (!window.BookmarkStorage) {
      try {
        if (window.loadStorageModules) {
          await window.loadStorageModules();
        } else {
          const modules = [
            'js/features/storage/core.js',
            'js/features/storage/metadata.js',
            'js/features/storage/manager.js',
            'js/features/storage/ui.js',
            'js/features/storage/index.js'
          ];
          for (const src of modules) {
            await window.Utils.loadModule(src);
          }
          if (typeof window._StorageEnsure === 'function') {
            await window._StorageEnsure();
          }
        }
      } catch (e) {
        showToast(t('loadModulesError'), 'error');
        return;
      }
    }
    if (!window.BookmarkStorage) {
      showToast(t('loadModulesError'), 'error');
      return;
    }
    const currentUser = getCurrentUser();
    if (!currentUser) {
      showToast(t('loginToGitHub'), 'error');
      return;
    }
    if (!hasScope('gist')) {
      showToast(t('needGistScope'), 'error');
      return;
    }
    try {
      await window.BookmarkStorage.addBookmark({
        url: `${location.origin}${location.pathname}?post=${postData.id}`,
        title: postData.title,
        type: 'post',
        thumbnail: postData.thumbnail || extractThumbFromBody(postData.body) || null,
        author: postData.author,
        date: postData.date,
        postData: postData
      });
      showToast(t('addToFavorites'), 'success');
    } catch(e) {
      if (e.message !== 'duplicate') showToast(t('loadError') + ': ' + e.message, 'error');
    }
  }

  async function editPost(id, currentTitle, currentBody, game, labels) {
    if (!hasScope('repo')) return showToast(t('noPermission'), 'error');
    await openEditorModal('edit', { game, title: currentTitle, body: currentBody }, 'post', id);
  }

  async function deletePost(id) {
    if (!hasScope('repo')) return showToast(t('noPermission'), 'error');
    if (!confirm(t('deletePostConfirm'))) return;
    try {
      await window.GithubAPI.closeIssue(id);
      showToast(t('postDeleted'), 'success');
      setTimeout(() => location.reload(), 1000);
    } catch(e) { showToast(t('loadError') + ': ' + e.message, 'error'); }
  }

  let activeFullModal = null;

  async function openFullModal(item) {
    const { id, title, body, author, date, game, labels } = item;
    const currentUser = getCurrentUser();
    const displayBody = body;

    const isLocal = isLocalPostId(id);
    const isOwner = author === currentUser;
    const canEdit = !isLocal && (isOwner || isAdmin());
    const canDelete = !isLocal && (isOwner || isAdmin());
    const canBookmark = !isLocal && currentUser && hasScope('gist');

    // Защищённый перевод для loginToComment
    const ltcRaw = t('loginToComment');
    const loginPromptText = (ltcRaw && ltcRaw !== 'loginToComment') ? ltcRaw : 'Войдите, чтобы комментировать';
    const commentsHeaderText = (() => {
      const v = t('comments');
      return (v && v !== 'comments') ? v : 'Комментарии';
    })();

    const html = sanitizeHtml(`
      <div style="margin-bottom: 16px;">
        <div style="display:flex; justify-content:space-between; margin-bottom:8px;">
          <span><i class="fas fa-user"></i> ${escapeHtml(author)}</span>
          <span><i class="fas fa-calendar"></i> ${new Date(date).toLocaleDateString()}</span>
        </div>
        ${game ? `<div><i class="fas fa-gamepad"></i> ${escapeHtml(game)}</div>` : ''}
      </div>
      <div class="markdown-body post-content" style="margin-bottom: 24px;"></div>
      <div class="reactions-container" id="modal-reactions"></div>
      <div class="comments-section">
        <h3>${commentsHeaderText}</h3>
        <div id="modal-comments-list" class="comments-list"></div>
        ${currentUser ? `<div class="comment-form" style="display:flex; gap:8px; margin-top:16px; align-items:center; flex-wrap:wrap;">
          <input type="text" id="new-comment-input" placeholder="${t('enterText')}" class="comment-input-field" style="flex:1; padding:8px 16px; border-radius:40px; background:var(--bg-primary); border:1px solid var(--border); min-width:150px;">
          <button id="submit-comment-btn" class="button small">${t('send')}</button>
          <span style="font-size:12px; color:var(--text-secondary); margin-left:4px;" id="comment-counter">0/400</span>
          <span class="rate-indicator-wrapper" style="font-size:12px; color:var(--text-secondary); margin-left:8px;">
            ${t('postsRemaining')}: <span class="rate-indicator" data-action="comments">${window.RateLimits ? window.RateLimits.getRemaining('comments') : '?'}</span>
          </span>
        </div>` : `<p class="text-secondary">${loginPromptText}</p>`}
      </div>
    `);

    const { modal, closeModal } = createModal(title, html, { size: 'full' });
    activeFullModal = { modal, closeModal, item };

    if (currentModalAbortController) {
      currentModalAbortController.abort();
      currentModalAbortController = null;
    }
    currentModalAbortController = new AbortController();
    const abortSignal = currentModalAbortController.signal;

    const originalClose = closeModal;
    const newClose = () => {
      if (currentModalAbortController) {
        currentModalAbortController.abort();
        currentModalAbortController = null;
      }
      currentModalLoading = null;
      activeFullModal = null;
      originalClose();
    };
    modal.querySelector('.modal-close').removeEventListener('click', closeModal);
    modal.querySelector('.modal-close').addEventListener('click', newClose);
    modal.addEventListener('click', (e) => {
      if (e.target === modal) newClose();
    });

    const headerDiv = modal.querySelector('.modal-header');
    if (headerDiv) {
      const actionsDiv = createElement('div', 'modal-header-actions', { display: 'flex', gap: '8px', marginLeft: 'auto', marginRight: '8px' });
      if (canBookmark) {
        const bookmarkBtn = createElement('button', 'action-btn', {}, { title: t('bookmark') });
        bookmarkBtn.innerHTML = '<i class="fas fa-bookmark"></i>';
        bookmarkBtn.addEventListener('click', () => addToBookmarks({ id, title, body, author, date, game, labels, thumbnail: extractThumbFromBody(body) }));
        actionsDiv.appendChild(bookmarkBtn);
      }
      const shareBtn = createElement('button', 'action-btn', {}, { title: t('share') });
      shareBtn.innerHTML = '<i class="fas fa-share-alt"></i>';
      shareBtn.addEventListener('click', () => sharePost(title, `${location.origin}${location.pathname}?post=${id}`));
      actionsDiv.appendChild(shareBtn);
      if (canEdit) {
        const editBtn = createElement('button', 'action-btn', {}, { title: t('edit') });
        editBtn.innerHTML = '<i class="fas fa-pen"></i>';
        editBtn.addEventListener('click', () => editPost(id, title, body, game, labels));
        actionsDiv.appendChild(editBtn);
      }
      if (canDelete) {
        const deleteBtn = createElement('button', 'action-btn', {}, { title: t('delete') });
        deleteBtn.innerHTML = '<i class="fas fa-trash-alt"></i>';
        deleteBtn.addEventListener('click', () => deletePost(id));
        actionsDiv.appendChild(deleteBtn);
      }
      const closeBtn = headerDiv.querySelector('.modal-close');
      headerDiv.insertBefore(actionsDiv, closeBtn);
    }

    const contentDiv = modal.querySelector('.post-content');
    const cacheKey = `post_${id}_${currentUser || 'anon'}`;
    await renderMarkdownWithEditor(displayBody, contentDiv, cacheKey);

    const reactionsContainer = modal.querySelector('#modal-reactions');
    const commentsContainer = modal.querySelector('#modal-comments-list');

    async function refreshComments() {
      if (abortSignal.aborted) return;
      await loadComments(id, commentsContainer, refreshComments, abortSignal);
    }

    if (window.GithubAPI && !isLocal) {
      try {
        if (abortSignal.aborted) return;
        const reactionsCacheKey = `reactions_${id}`;
        let reactions = await cacheGet(reactionsCacheKey, REACTIONS_CACHE_TTL);
        if (!reactions) {
          reactions = await window.GithubAPI.loadReactions(id, abortSignal);
          if (!abortSignal.aborted) await cacheSet(reactionsCacheKey, reactions);
        }
        if (abortSignal.aborted) return;
        renderReactions(reactionsContainer, id, reactions, currentUser,
          async (num, cont) => { await window.GithubAPI.addReaction(num, cont); },
          async (num, rid) => { await window.GithubAPI.removeReaction(num, rid); }
        );
      } catch(e) {
        if (e.name === 'AbortError') return;
        console.warn('Reactions error:', e);
        // Офлайн: показываем ожидающие реакции из очереди
        renderReactions(reactionsContainer, id, [], currentUser);
      }
    }

    await refreshComments();

    const submitBtn = modal.querySelector('#submit-comment-btn');
    const commentInput = modal.querySelector('#new-comment-input');
    const counterEl = modal.querySelector('#comment-counter');
    if (submitBtn && commentInput) {
      if (counterEl) {
        commentInput.addEventListener('input', () => {
          const len = commentInput.value.length;
          counterEl.textContent = `${len}/400`;
          counterEl.style.color = len > 400 ? '#f44336' : 'var(--text-secondary)';
        });
      }
      const debouncedSubmit = window.GithubCore.debounce(async () => {
        const text = commentInput.value.trim();
        if (!text) return;
        if (text.length > 400) {
          showToast(t('commentTooLong'), 'error');
          return;
        }
        await addComment(id, text, refreshComments);
        commentInput.value = '';
        if (counterEl) { counterEl.textContent = '0/400'; counterEl.style.color = 'var(--text-secondary)'; }
        const indicator = modal.querySelector('.rate-indicator[data-action="comments"]');
        if (indicator && window.RateLimits) indicator.textContent = window.RateLimits.getRemaining('comments');
      }, 1000);
      submitBtn.addEventListener('click', debouncedSubmit);
    }

    const langHandler = () => {
      if (!activeFullModal || activeFullModal.modal !== modal) return;
      const headerTitle = modal.querySelector('.modal-header h2');
      if (headerTitle) headerTitle.textContent = title;
      const commentsHeader = modal.querySelector('.comments-section h3');
      if (commentsHeader) {
        const v = t('comments');
        commentsHeader.textContent = (v && v !== 'comments') ? v : 'Комментарии';
      }
      const inputField = modal.querySelector('#new-comment-input');
      if (inputField) inputField.placeholder = t('enterText');
      const sendBtn = modal.querySelector('#submit-comment-btn');
      if (sendBtn) sendBtn.textContent = t('send');
      const indicator = modal.querySelector('.rate-indicator-wrapper');
      if (indicator) {
        const span = indicator.querySelector('.rate-indicator');
        if (span && window.RateLimits) span.textContent = window.RateLimits.getRemaining('comments');
      }
    };
    window.addEventListener('languageChanged', langHandler);
    const closeWithCleanup = () => {
      window.removeEventListener('languageChanged', langHandler);
      newClose();
    };
    modal.querySelector('.modal-close').removeEventListener('click', newClose);
    modal.querySelector('.modal-close').addEventListener('click', closeWithCleanup);
    modal.addEventListener('click', (e) => {
      if (e.target === modal) closeWithCleanup();
    });
  }

  let activeEditorModal = null;

  async function openEditorModal(mode, initialData, context, existingId = null) {
    if (!hasScope('repo')) {
      showToast(t('noPermission'), 'error');
      return;
    }
    const { game, title: initTitle, body: initBody } = initialData || {};
    const draftKey = `editor_draft_${context}`;
    const draft = loadDraft(draftKey);
    const savedTitle = draft?.title || initTitle || '';
    const savedBody = draft?.body || initBody || '';

    let currentTitle = savedTitle;
    let currentBody = savedBody;

    const { modal, closeModal } = createModal(
      mode === 'new' ? t('createPost') : t('editPost'),
      '<div class="editor-container"></div>',
      { size: 'full' }
    );
    activeEditorModal = { modal, closeModal, mode, context, existingId };

    const container = modal.querySelector('.editor-container');
    container.style.display = 'flex';
    container.style.flexDirection = 'column';
    container.style.gap = '12px';

    const titleRow = createElement('div', 'editor-title-row', {
      display: 'flex',
      gap: '12px',
      alignItems: 'center',
      flexWrap: 'wrap'
    });
    const titleInput = createElement('input', 'editor-title-input', {
      flex: '1',
      padding: '10px 16px',
      borderRadius: '40px',
      background: 'var(--bg-primary)',
      border: '1px solid var(--border)',
      color: 'var(--text-primary)',
      fontFamily: 'var(--font-family)',
      minWidth: '150px'
    });
    titleInput.type = 'text';
    titleInput.placeholder = t('title');
    titleInput.value = currentTitle;
    const titleCounter = createElement('span', 'title-counter', {
      fontSize: '12px',
      color: 'var(--text-secondary)',
      marginLeft: '4px'
    });
    titleCounter.textContent = `${currentTitle.length}/100`;
    titleRow.appendChild(titleInput);
    titleRow.appendChild(titleCounter);
    container.appendChild(titleRow);

    const textarea = createElement('textarea', 'editor-textarea', {
      width: '100%',
      height: '100%',
      resize: 'vertical',
      border: 'none',
      background: 'transparent',
      color: 'var(--text-primary)',
      fontFamily: 'monospace',
      fontSize: '14px',
      lineHeight: '1.5',
      padding: '12px',
      boxSizing: 'border-box',
      outline: 'none'
    });
    textarea.value = currentBody;

    const preview = createElement('div', 'editor-preview markdown-body', {
      padding: '16px',
      wordWrap: 'break-word',
      overflowY: 'auto',
      height: '100%',
      boxSizing: 'border-box'
    });
    await renderMarkdownWithEditor(currentBody, preview);

    const splitContainer = createElement('div', 'editor-split', {
      display: 'flex',
      gap: '16px',
      alignItems: 'stretch',
      flex: '1',
      minHeight: '300px',
      marginTop: '4px'
    });
    const leftCol = createElement('div', 'editor-split-left', {
      flex: '1',
      display: 'flex',
      flexDirection: 'column',
      borderRadius: '16px',
      border: '1px solid var(--border)',
      background: 'var(--bg-primary)',
      overflow: 'hidden'
    });
    leftCol.appendChild(textarea);
    const rightCol = createElement('div', 'editor-split-right', {
      flex: '1',
      borderRadius: '16px',
      border: '1px solid var(--border)',
      background: 'var(--bg-primary)',
      overflow: 'auto',
      padding: '0'
    });
    rightCol.appendChild(preview);
    splitContainer.appendChild(leftCol);
    splitContainer.appendChild(rightCol);

    let toolbar = null;
    if (window.Editor) {
      toolbar = window.Editor.createEditorToolbar(textarea);
    } else {
      await loadModule('js/features/editor.js');
      if (window.Editor) {
        toolbar = window.Editor.createEditorToolbar(textarea);
      }
    }
    if (toolbar) {
      const hostBtn = window.Editor.createImageServicesMenu ? window.Editor.createImageServicesMenu() : null;
      if (hostBtn) {
        toolbar.appendChild(hostBtn);
      }
      container.appendChild(toolbar);
    }
    container.appendChild(splitContainer);

    const submitRow = createElement('div', 'submit-row', {
      display: 'flex',
      gap: '12px',
      alignItems: 'center',
      flexWrap: 'wrap',
      marginTop: '8px'
    });
    const submitBtn = createElement('button', 'button wide', {
      background: 'var(--accent)',
      color: '#fff',
      padding: '10px 30px',
      borderRadius: '40px',
      border: 'none',
      cursor: 'pointer',
      fontFamily: 'var(--font-family)'
    });
    submitBtn.textContent = mode === 'edit' ? t('update') : t('publish');
    const rateIndicator = createElement('span', 'rate-indicator-wrapper', {
      fontSize: '12px',
      color: 'var(--text-secondary)',
      marginLeft: '8px'
    });
    rateIndicator.innerHTML = sanitizeHtml(`${t('postsRemaining')}: <span class="rate-indicator" data-action="posts">${window.RateLimits ? window.RateLimits.getRemaining('posts') : '?'}</span>`);
    submitRow.appendChild(submitBtn);
    submitRow.appendChild(rateIndicator);
    container.appendChild(submitRow);

    textarea.addEventListener('input', async () => {
      currentBody = textarea.value;
      await renderMarkdownWithEditor(currentBody, preview);
      saveDraft(draftKey, { title: titleInput.value, body: currentBody });
    });

    titleInput.addEventListener('input', () => {
      const val = titleInput.value;
      if (val.length > 100) {
        showToast(t('title') + ' ' + t('commentTooLong'), 'error');
        titleInput.value = val.slice(0, 100);
        return;
      }
      currentTitle = titleInput.value;
      titleCounter.textContent = `${currentTitle.length}/100`;
      titleCounter.style.color = currentTitle.length > 100 ? '#f44336' : 'var(--text-secondary)';
      saveDraft(draftKey, { title: currentTitle, body: currentBody });
    });

    const debouncedSubmit = window.GithubCore.debounce(async () => {
      const title = titleInput.value.trim();
      const body = currentBody;

      if (!title) return showToast(t('enterTitle'), 'error');
      if (title.length > 100) return showToast(t('title') + ' ' + t('commentTooLong'), 'error');
      if (containsGitHubToken(title)) {
        showToast(t('githubTokenDetected'), 'error');
        return;
      }
      if (getPlainTextLength(title) < MIN_POST_TITLE_LENGTH) {
        showToast(`${t('title')} ${t('commentTooShort')}`, 'error');
        return;
      }

      if (body.length > 10000) return showToast(t('postTooLong'), 'error');
      if (!validateTextContent(body, MIN_POST_BODY_LENGTH, t('postBody'))) return;

      const finalBody = body;
      const labels = [`game:${game}`];
      if (context === 'news') labels.push('type:news');
      else if (context === 'update') labels.push('type:update');
      else labels.push('type:idea');

      const localId = mode === 'edit' ? null : 'local-' + Date.now() + '-' + Math.random().toString(36).slice(2, 7);
      const actionPayload = mode === 'edit'
        ? { mode: 'edit', id: existingId, title, body: finalBody }
        : { title, body: finalBody, labels, localId };

      // Оптимистично: новый пост сразу появляется в ленте и открывается для комментариев
      if (localId) {
        const localPost = {
          id: localId,
          type: 'post',
          title,
          body: finalBody,
          author: getCurrentUser(),
          date: new Date().toISOString(),
          game,
          labels,
          context,
          _local: true
        };
        addLocalPost(localPost);
        window.dispatchEvent(new CustomEvent('neon-local-post', { detail: localPost }));
      }

      clearDraft(draftKey);
      closeModal();

      performAction('posts', actionPayload, () => {
        if (mode === 'edit' && existingId) {
          return window.GithubAPI.updateIssue(existingId, { title, body: finalBody });
        } else {
          return window.GithubAPI.createIssue(title, finalBody, labels);
        }
      }).then(result => {
        if (result.queued) {
          showToast(t('postQueued'), 'info');
        } else {
          showToast(mode === 'edit' ? t('postUpdated') : t('postCreated'), 'success');
          if (localId) removeLocalPost(localId);
          window.dispatchEvent(new CustomEvent('neon-post-published', { detail: { localId, result: result.result } }));
        }
      }).catch(err => {
        // Не удаляем локальный пост: он остаётся в ленте как ожидающий
        showToast(t('loadError') + ': ' + err.message, 'error');
        if (localId) {
          try {
            if (window.RateLimits?.enqueueAction) window.RateLimits.enqueueAction('posts', actionPayload);
          } catch (e2) { /* noop */ }
        }
      });
    }, 1000);
    submitBtn.addEventListener('click', debouncedSubmit);

    if (draft && draft.body !== undefined) {
      await renderMarkdownWithEditor(draft.body, preview);
      textarea.value = draft.body;
      currentBody = draft.body;
    }

    const langHandler = () => {
      if (!activeEditorModal || activeEditorModal.modal !== modal) return;
      const headerTitle = modal.querySelector('.modal-header h2');
      if (headerTitle) headerTitle.textContent = mode === 'new' ? t('createPost') : t('editPost');
      titleInput.placeholder = t('title');
      submitBtn.textContent = mode === 'edit' ? t('update') : t('publish');
      const indicator = modal.querySelector('.rate-indicator-wrapper');
      if (indicator) {
        const span = indicator.querySelector('.rate-indicator');
        if (span && window.RateLimits) span.textContent = window.RateLimits.getRemaining('posts');
      }
    };
    window.addEventListener('languageChanged', langHandler);
    const closeWithCleanup = () => {
      window.removeEventListener('languageChanged', langHandler);
      activeEditorModal = null;
      closeModal();
    };
    modal.querySelector('.modal-close').removeEventListener('click', closeModal);
    modal.querySelector('.modal-close').addEventListener('click', closeWithCleanup);
    modal.addEventListener('click', (e) => {
      if (e.target === modal) closeWithCleanup();
    });
  }

  window.UIFeedback = {
    renderReactions,
    loadComments,
    addComment,
    editComment: editCommentWithEditor,
    deleteComment,
    openFullModal,
    openEditorModal,
    addToBookmarks,
    getLocalPosts,
    removeLocalPost,
    extractThumbFromBody,
    invalidateCache: (num) => { cacheRemoveByPrefix(`gh_api_/repos/${CONFIG.REPO_OWNER}/${CONFIG.REPO_NAME}/issues/${num}/reactions`); }
  };
})();