/* KuroCat Workshop — Xiaohongshu-style Community Comments (Supabase RPC) */
(function () {
  'use strict';

  const SUPABASE_URL = 'https://ztpcfmnczmsbfgqwpama.supabase.co';
  const SUPABASE_ANON_KEY = 'sb_publishable_Sty7kXT4cqus54Gw1R3tYw_pt60NS1G';

  const STORAGE_TOKEN_KEY = 'kurocat.commentClientToken';
  const STORAGE_NICK_KEY = 'kurocat.commentNickname';
  const DEFAULT_NICKNAME = '路过小猫';
  const EMOJIS = ['🐱', '🐾', '❤️', '✨', '😍', '🔥', '👏', '😂', '🥹', '👍', '🎀', '💤'];
  const AVATAR_PALETTE = [
    '#D97706', '#E11D48', '#0D9488', '#2563EB', '#7C3AED',
    '#DB2777', '#059669', '#EA580C', '#4F46E5', '#0284C7'
  ];

  const ERROR_MAP = {
    RATE_LIMIT_COOLDOWN: '发送太快啦，休息 5 秒再发吧',
    RATE_LIMIT_WINDOW: '10 分钟内发言次数已达上限，请稍后再试',
    INVALID_PARENT: '目标评论已不存在，请刷新后再回复',
    COMMENT_NOT_FOUND: '这条评论已被删除',
    INVALID_NICKNAME: '昵称长度需在 1–24 字之间',
    INVALID_CONTENT: '评论内容不能为空且不超过 500 字',
    INVALID_ITEM_SLUG: '无效的作品标识',
    INVALID_ITEM_TYPE: '无效的作品分类',
    INVALID_CLIENT_TOKEN: '客户端标识异常，请刷新页面后重试'
  };

  let memoryToken = '';
  let memoryNick = '';
  let memoryAvatarSeed = '';
  let memoryAvatarSeedToken = '';

  const commentCounts = Object.create(null); // `${type}:${slug}` -> number
  const expandedThreads = new Set();
  const likeInFlight = new Set();
  const deleteInFlight = new Set();

  let currentItem = null; // { type, slug, title, author }
  let rawComments = [];
  let totalCount = 0;
  let initialLoaded = false;
  let sortMode = 'hot'; // 'hot' | 'latest'
  let replyTarget = null; // { parentId, replyToNickname }
  let pendingDeleteId = null;
  let pendingDeleteTimer = 0;
  let justPostedId = null;
  let requestSeq = 0;
  let submitSeq = 0;
  let submitting = false;
  let initialized = false;

  // DOM refs (resolved lazily on init)
  let sectionEl = null;
  let scrollEl = null;
  let totalLabelEl = null;
  let listEl = null;
  let sortBtns = [];
  let replyBannerEl = null;
  let replyLabelEl = null;
  let cancelReplyBtn = null;
  let myAvatarEl = null;
  let nickInput = null;
  let contentInput = null;
  let charCountEl = null;
  let emojiBtn = null;
  let emojiPopover = null;
  let submitBtn = null;

  function toast(msg) {
    if (window.KuroWorkshopAPI && typeof window.KuroWorkshopAPI.showToast === 'function') {
      window.KuroWorkshopAPI.showToast(msg);
    }
  }

  function escapeHtml(str) {
    return String(str || '')
      .replace(/&/g, '&amp;')
      .replace(/</g, '&lt;')
      .replace(/>/g, '&gt;')
      .replace(/"/g, '&quot;')
      .replace(/'/g, '&#39;');
  }

  function isConfigured() {
    return Boolean(SUPABASE_URL && SUPABASE_ANON_KEY && !SUPABASE_ANON_KEY.includes('REPLACE_ME'));
  }

  function isJwtLike(key) {
    return typeof key === 'string' && key.split('.').length === 3 && key.startsWith('eyJ');
  }

  function generateHexToken() {
    const bytes = new Uint8Array(16);
    if (window.crypto && typeof window.crypto.getRandomValues === 'function') {
      window.crypto.getRandomValues(bytes);
    } else {
      for (let i = 0; i < bytes.length; i++) {
        bytes[i] = Math.floor(Math.random() * 256);
      }
    }
    return Array.from(bytes, (b) => b.toString(16).padStart(2, '0')).join('');
  }

  function getClientToken() {
    if (memoryToken && memoryToken.length >= 16) return memoryToken;
    try {
      const saved = localStorage.getItem(STORAGE_TOKEN_KEY);
      if (saved && saved.length >= 16 && saved.length <= 128) {
        memoryToken = saved;
        return saved;
      }
    } catch (_) {}
    const fresh = generateHexToken();
    memoryToken = fresh;
    try {
      localStorage.setItem(STORAGE_TOKEN_KEY, fresh);
    } catch (_) {}
    return fresh;
  }

  function getSavedNickname() {
    if (memoryNick) return memoryNick;
    try {
      const saved = localStorage.getItem(STORAGE_NICK_KEY);
      if (saved) {
        memoryNick = saved;
        return saved;
      }
    } catch (_) {}
    return '';
  }

  function saveNickname(nick) {
    const clean = Array.from(String(nick || '').trim()).slice(0, 24).join('');
    memoryNick = clean;
    try {
      if (clean) localStorage.setItem(STORAGE_NICK_KEY, clean);
      else localStorage.removeItem(STORAGE_NICK_KEY);
    } catch (_) {}
  }

  function ensureComposerAvatarSeed(token) {
    if (!token || (memoryAvatarSeedToken === token && memoryAvatarSeed)) return;
    if (!(window.crypto && window.crypto.subtle && typeof TextEncoder === 'function')) return;
    memoryAvatarSeedToken = token;
    window.crypto.subtle
      .digest('SHA-256', new TextEncoder().encode(`${token}:kurocat-v1`))
      .then((buf) => {
        if (memoryAvatarSeedToken !== token) return;
        memoryAvatarSeed = Array.from(new Uint8Array(buf), (b) => b.toString(16).padStart(2, '0')).join('').slice(0, 12);
        syncComposerAvatar();
      })
      .catch(() => {});
  }

  function hashString(str) {
    let h = 2166136261;
    const s = String(str || '');
    for (let i = 0; i < s.length; i++) {
      h ^= s.charCodeAt(i);
      h = Math.imul(h, 16777619);
    }
    return h >>> 0;
  }

  function avatarColor(seed, name) {
    const idx = hashString(seed || name || 'kurocat') % AVATAR_PALETTE.length;
    return AVATAR_PALETTE[idx];
  }

  function avatarInitial(name) {
    const chars = Array.from(String(name || '').trim());
    if (!chars.length) return '猫';
    const first = chars[0];
    return /[a-z]/i.test(first) ? first.toUpperCase() : first;
  }

  function setAvatarEl(el, seed, name) {
    if (!el) return;
    const display = String(name || '').trim() || DEFAULT_NICKNAME;
    el.style.background = avatarColor(seed, display);
    el.textContent = avatarInitial(display);
  }

  function formatCount(n) {
    const num = Number(n) || 0;
    if (num >= 10000) return `${(num / 10000).toFixed(1).replace(/\.0$/, '')}w`;
    if (num >= 1000) return `${(num / 1000).toFixed(1).replace(/\.0$/, '')}k`;
    return String(num);
  }

  function formatRelativeTime(iso) {
    const ts = Date.parse(iso);
    if (!Number.isFinite(ts)) return '';
    const diffSec = Math.max(0, Math.floor((Date.now() - ts) / 1000));
    if (diffSec < 60) return '刚刚';
    if (diffSec < 3600) return `${Math.floor(diffSec / 60)} 分钟前`;
    if (diffSec < 86400) return `${Math.floor(diffSec / 3600)} 小时前`;
    if (diffSec < 86400 * 7) return `${Math.floor(diffSec / 86400)} 天前`;
    const d = new Date(ts);
    const y = d.getFullYear();
    const m = String(d.getMonth() + 1).padStart(2, '0');
    const day = String(d.getDate()).padStart(2, '0');
    if (y === new Date().getFullYear()) return `${m}-${day}`;
    return `${y}-${m}-${day}`;
  }

  function mapServerError(rawMessage) {
    const msg = String(rawMessage || '').trim();
    for (const key of Object.keys(ERROR_MAP)) {
      if (msg.includes(key)) return ERROR_MAP[key];
    }
    return '网络异常，请稍后重试';
  }

  async function rpc(fnName, params, { timeoutMs = 8000 } = {}) {
    if (!isConfigured()) {
      throw new Error('评论服务尚未配置');
    }
    const ctrl = new AbortController();
    const timer = setTimeout(() => ctrl.abort(), timeoutMs);
    const headers = {
      'Content-Type': 'application/json',
      apikey: SUPABASE_ANON_KEY
    };
    if (isJwtLike(SUPABASE_ANON_KEY)) {
      headers.Authorization = `Bearer ${SUPABASE_ANON_KEY}`;
    }
    try {
      const res = await fetch(`${SUPABASE_URL}/rest/v1/rpc/${encodeURIComponent(fnName)}`, {
        method: 'POST',
        headers,
        body: JSON.stringify(params || {}),
        cache: 'no-store',
        signal: ctrl.signal
      });
      const text = await res.text();
      let payload = null;
      try {
        payload = text ? JSON.parse(text) : null;
      } catch (_) {
        payload = null;
      }
      if (!res.ok) {
        const errMsg = (payload && (payload.message || payload.error || payload.hint)) || `HTTP ${res.status}`;
        throw new Error(mapServerError(errMsg));
      }
      return payload;
    } catch (err) {
      if (err && err.name === 'AbortError') {
        throw new Error('请求超时，请检查网络后重试');
      }
      if (err instanceof Error) throw err;
      throw new Error('网络异常，请稍后重试');
    } finally {
      clearTimeout(timer);
    }
  }

  function getCount(itemType, slug) {
    return Number(commentCounts[`${itemType}:${slug}`]) || 0;
  }

  function syncBadgeDom(key, count) {
    const safeVal = Math.max(0, Number(count) || 0);
    document.querySelectorAll(`.plaza-comment-badge[data-comment-key="${CSS.escape(key)}"]`).forEach((el) => {
      el.title = `累计评论 ${safeVal} 条`;
      el.setAttribute('aria-label', `评论 ${safeVal} 条`);
      const numEl = el.querySelector('.plaza-comment-num');
      if (numEl) numEl.textContent = formatCount(safeVal);
    });
  }

  function setCount(itemType, slug, count) {
    const key = `${itemType}:${slug}`;
    const safeVal = Math.max(0, Number(count) || 0);
    commentCounts[key] = safeVal;
    syncBadgeDom(key, safeVal);
  }

  function renderBadgeHtml(itemType, slug) {
    const key = `${itemType}:${slug}`;
    const count = getCount(itemType, slug);
    return (
      `<button type="button" class="plaza-comment-badge" data-act="comments" data-comment-key="${escapeHtml(key)}" title="累计评论 ${count} 条" aria-label="评论 ${count} 条">` +
      `<svg viewBox="0 0 16 16" width="12" height="12" aria-hidden="true">` +
      `<path d="M2.5 3.2h11a1.3 1.3 0 0 1 1.3 1.3v6.2a1.3 1.3 0 0 1-1.3 1.3H6.7L3.5 14.3V12H2.5a1.3 1.3 0 0 1-1.3-1.3V4.5a1.3 1.3 0 0 1 1.3-1.3Z" fill="none" stroke="currentColor" stroke-width="1.35" stroke-linejoin="round"/>` +
      `</svg>` +
      `<span class="plaza-comment-num">${formatCount(count)}</span>` +
      `</button>`
    );
  }

  async function fetchCounts(itemType = 'skin') {
    if (!isConfigured()) return;
    try {
      const rows = await rpc('get_skin_comment_counts', { p_item_type: itemType }, { timeoutMs: 5000 });
      const prefix = `${itemType}:`;
      for (const k of Object.keys(commentCounts)) {
        if (k.startsWith(prefix)) delete commentCounts[k];
      }
      if (Array.isArray(rows)) {
        for (const row of rows) {
          if (row && row.item_slug) {
            commentCounts[`${itemType}:${row.item_slug}`] = Number(row.comment_count) || 0;
          }
        }
      }
      document.querySelectorAll('.plaza-comment-badge[data-comment-key]').forEach((el) => {
        const key = el.getAttribute('data-comment-key') || '';
        if (key.startsWith(prefix)) {
          syncBadgeDom(key, commentCounts[key] || 0);
        }
      });
    } catch (_) {
      // Gracefully ignore counts failure so plaza remains responsive
    }
  }

  function autoResizeTextarea() {
    if (!contentInput) return;
    contentInput.style.height = 'auto';
    const next = Math.min(104, Math.max(36, contentInput.scrollHeight));
    contentInput.style.height = `${next}px`;
  }

  function updateCharCounter() {
    if (!charCountEl || !contentInput) return;
    const len = Array.from(contentInput.value || '').length;
    charCountEl.textContent = `${len}/500`;
    charCountEl.classList.toggle('near-limit', len >= 460);
  }

  function syncComposerAvatar() {
    if (!myAvatarEl) return;
    const token = getClientToken();
    ensureComposerAvatarSeed(token);
    const nick = (nickInput && nickInput.value.trim()) || DEFAULT_NICKNAME;
    setAvatarEl(myAvatarEl, memoryAvatarSeed || token, nick);
  }

  function setReplyTarget(target) {
    replyTarget = target || null;
    if (!replyBannerEl || !replyLabelEl) return;
    if (replyTarget) {
      replyBannerEl.hidden = false;
      replyLabelEl.innerHTML = `回复 <span data-no-i18n>@${escapeHtml(replyTarget.replyToNickname)}</span>`;
      if (contentInput) {
        contentInput.placeholder = `回复 @${replyTarget.replyToNickname}…`;
        contentInput.focus({ preventScroll: true });
      }
    } else {
      replyBannerEl.hidden = true;
      replyLabelEl.textContent = '';
      if (contentInput) {
        contentInput.placeholder = '说点什么…';
      }
    }
  }

  function closeEmojiPopover() {
    if (!emojiPopover || !emojiBtn) return;
    emojiPopover.hidden = true;
    emojiBtn.setAttribute('aria-expanded', 'false');
  }

  function toggleEmojiPopover() {
    if (!emojiPopover || !emojiBtn) return;
    const nextOpen = emojiPopover.hidden;
    emojiPopover.hidden = !nextOpen;
    emojiBtn.setAttribute('aria-expanded', nextOpen ? 'true' : 'false');
  }

  function insertEmoji(emoji) {
    if (!contentInput) return;
    const start = typeof contentInput.selectionStart === 'number' ? contentInput.selectionStart : contentInput.value.length;
    const end = typeof contentInput.selectionEnd === 'number' ? contentInput.selectionEnd : contentInput.value.length;
    const before = contentInput.value.slice(0, start);
    const after = contentInput.value.slice(end);
    const nextVal = before + emoji + after;
    if (Array.from(nextVal).length > 500) {
      toast('评论不能超过 500 字');
      return;
    }
    contentInput.value = nextVal;
    const cursor = start + emoji.length;
    contentInput.focus({ preventScroll: true });
    if (typeof contentInput.setSelectionRange === 'function') {
      contentInput.setSelectionRange(cursor, cursor);
    }
    autoResizeTextarea();
    updateCharCounter();
    closeEmojiPopover();
  }

  function renderHeaderCount() {
    if (!totalLabelEl) return;
    totalLabelEl.textContent = `共 ${totalCount} 条评论`;
  }

  function renderSortButtons() {
    sortBtns.forEach((btn) => {
      const mode = btn.dataset.commentSort || 'hot';
      const active = mode === sortMode;
      btn.classList.toggle('active', active);
      btn.setAttribute('aria-pressed', active ? 'true' : 'false');
    });
  }

  function renderSkeleton() {
    if (!listEl) return;
    listEl.innerHTML = [1, 2, 3]
      .map(
        () =>
          '<div class="xhs-comment-skeleton" aria-hidden="true">' +
          '<span class="xhs-skel-avatar"></span>' +
          '<div class="xhs-skel-lines"><span class="xhs-skel-line short"></span><span class="xhs-skel-line"></span><span class="xhs-skel-line mid"></span></div>' +
          '</div>'
      )
      .join('');
  }

  function buildThreadList() {
    const byId = new Map();
    const roots = [];
    for (const c of rawComments) {
      if (!c || !c.id) continue;
      if (!c.parentId) {
        const node = { ...c, replies: [] };
        byId.set(c.id, node);
        roots.push(node);
      }
    }
    for (const c of rawComments) {
      if (c && c.parentId) {
        const parent = byId.get(c.parentId);
        if (parent) parent.replies.push(c);
      }
    }
    for (const r of roots) {
      r.replies.sort((a, b) => Date.parse(a.createdAt) - Date.parse(b.createdAt));
    }
    roots.sort((a, b) => {
      const aPin = justPostedId && a.id === justPostedId ? 1 : 0;
      const bPin = justPostedId && b.id === justPostedId ? 1 : 0;
      if (aPin !== bPin) return bPin - aPin;
      if (sortMode === 'hot') {
        const likeDiff = (Number(b.likeCount) || 0) - (Number(a.likeCount) || 0);
        if (likeDiff !== 0) return likeDiff;
      }
      return Date.parse(b.createdAt) - Date.parse(a.createdAt);
    });
    return roots;
  }

  function renderHeartSvg(liked) {
    return liked
      ? '<svg viewBox="0 0 20 20" width="15" height="15" aria-hidden="true"><path d="M10 17.2s-6.8-4.2-6.8-9.1A3.9 3.9 0 0 1 10 5.4a3.9 3.9 0 0 1 6.8 2.7c0 4.9-6.8 9.1-6.8 9.1Z" fill="currentColor"/></svg>'
      : '<svg viewBox="0 0 20 20" width="15" height="15" aria-hidden="true"><path d="M10 16.6s-6.4-4-6.4-8.5A3.6 3.6 0 0 1 10 5.6a3.6 3.6 0 0 1 6.4 2.5c0 4.5-6.4 8.5-6.4 8.5Z" fill="none" stroke="currentColor" stroke-width="1.6" stroke-linejoin="round"/></svg>';
  }

  function renderDeleteBtnHtml(commentId) {
    if (pendingDeleteId === commentId) {
      return `<button type="button" class="xhs-action-link danger confirm" data-act="delete-confirm" data-id="${escapeHtml(commentId)}">确认删除</button>`;
    }
    return `<button type="button" class="xhs-action-link danger" data-act="delete-arm" data-id="${escapeHtml(commentId)}">删除</button>`;
  }

  function renderCommentRowHtml(item, isReply, rootId) {
    const color = avatarColor(item.avatarSeed, item.nickname);
    const initial = escapeHtml(avatarInitial(item.nickname));
    const liked = Boolean(item.likedByMe);
    const likeCount = Number(item.likeCount) || 0;
    const mineBadge = item.isMine ? '<span class="xhs-mine-tag">我</span>' : '';
    const deleteBtn = item.isMine ? renderDeleteBtnHtml(item.id) : '';
    const replyTargetAttr = isReply ? escapeHtml(rootId) : escapeHtml(item.id);
    const replyPrefix =
      isReply && item.replyToNickname
        ? `<span class="xhs-reply-to">回复 <span data-no-i18n>@${escapeHtml(item.replyToNickname)}</span>: </span>`
        : '';

    return `
      <div class="${isReply ? 'xhs-reply-item' : 'xhs-comment-main'}" data-comment-id="${escapeHtml(item.id)}">
        <span class="xhs-avatar ${isReply ? 'sm' : ''}" data-no-i18n style="background:${color}" aria-hidden="true">${initial}</span>
        <div class="xhs-comment-body">
          <div class="xhs-comment-author-row">
            <span class="xhs-comment-author" data-no-i18n>${escapeHtml(item.nickname)}</span>
            ${mineBadge}
          </div>
          <p class="xhs-comment-text">${replyPrefix}<span data-no-i18n>${escapeHtml(item.content)}</span></p>
          <div class="xhs-comment-meta">
            <span class="xhs-comment-time">${escapeHtml(formatRelativeTime(item.createdAt))}</span>
            <button type="button" class="xhs-action-link" data-act="reply" data-id="${escapeHtml(item.id)}" data-parent-id="${replyTargetAttr}" data-nick="${escapeHtml(item.nickname)}">回复</button>
            ${deleteBtn}
          </div>
        </div>
        <button type="button" class="xhs-like-btn ${liked ? 'liked' : ''}" data-act="like" data-id="${escapeHtml(item.id)}" aria-pressed="${liked ? 'true' : 'false'}" aria-label="点赞">
          ${renderHeartSvg(liked)}
          <span class="xhs-like-num tabular">${likeCount > 0 ? formatCount(likeCount) : ''}</span>
        </button>
      </div>
    `;
  }

  function renderComments() {
    if (!listEl) return;
    renderHeaderCount();
    renderSortButtons();

    const roots = buildThreadList();
    if (!roots.length) {
      listEl.innerHTML = `
        <div class="xhs-comments-empty">
          <svg viewBox="0 0 24 24" width="28" height="28" fill="none" stroke="currentColor" stroke-width="1.5" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true">
            <path d="M4 5.5h16a1.5 1.5 0 0 1 1.5 1.5v8.5A1.5 1.5 0 0 1 20 17H9l-4.5 3.2V17H4a1.5 1.5 0 0 1-1.5-1.5V7A1.5 1.5 0 0 1 4 5.5Z"/>
          </svg>
          <p>还没有评论，来抢第一个沙发吧 ~</p>
        </div>
      `;
      return;
    }

    const parts = [];
    for (const root of roots) {
      let repliesHtml = '';
      if (root.replies.length > 0) {
        const isExpanded = expandedThreads.has(root.id);
        const shouldCollapse = root.replies.length > 2 && !isExpanded;
        const visibleReplies = shouldCollapse ? root.replies.slice(0, 1) : root.replies;
        const replyRows = visibleReplies.map((r) => renderCommentRowHtml(r, true, root.id)).join('');
        let toggleHtml = '';
        if (shouldCollapse) {
          const hiddenCount = root.replies.length - 1;
          toggleHtml = `<button type="button" class="xhs-expand-replies" data-act="expand" data-id="${escapeHtml(root.id)}">展开 ${hiddenCount} 条回复</button>`;
        } else if (root.replies.length > 2 && isExpanded) {
          toggleHtml = `<button type="button" class="xhs-expand-replies" data-act="collapse" data-id="${escapeHtml(root.id)}">收起回复</button>`;
        }
        repliesHtml = `<div class="xhs-reply-list">${replyRows}${toggleHtml}</div>`;
      }
      parts.push(`<article class="xhs-comment-item">${renderCommentRowHtml(root, false, root.id)}${repliesHtml}</article>`);
    }

    listEl.innerHTML = parts.join('');
  }

  function renderError(msg) {
    if (!listEl) return;
    listEl.innerHTML = `
      <div class="xhs-comments-error">
        <p>${escapeHtml(msg || '评论加载失败')}</p>
        <button type="button" class="mini-btn" data-act="retry">重试</button>
      </div>
    `;
  }

  async function loadCurrentComments() {
    if (!currentItem) return;
    const seq = ++requestSeq;
    initialLoaded = false;
    const target = { ...currentItem };
    renderSkeleton();
    try {
      const data = await rpc('get_skin_comments', {
        p_item_type: target.type,
        p_item_slug: target.slug,
        p_client_token: getClientToken(),
        p_limit: 200
      });
      if (seq !== requestSeq || !currentItem || currentItem.slug !== target.slug || currentItem.type !== target.type) {
        return;
      }
      initialLoaded = true;
      rawComments = Array.isArray(data && data.comments) ? data.comments : [];
      totalCount = Number(data && data.totalCount) || rawComments.length;
      setCount(target.type, target.slug, totalCount);
      renderComments();
    } catch (err) {
      if (seq !== requestSeq) return;
      renderError((err && err.message) || '评论加载失败');
    }
  }

  async function handleLike(commentId, btnEl) {
    if (!commentId || likeInFlight.has(commentId)) return;
    const item = rawComments.find((c) => c.id === commentId);
    if (!item) return;

    const prevLiked = Boolean(item.likedByMe);
    const prevCount = Number(item.likeCount) || 0;
    const nextLiked = !prevLiked;
    const nextCount = Math.max(0, prevCount + (nextLiked ? 1 : -1));

    item.likedByMe = nextLiked;
    item.likeCount = nextCount;
    likeInFlight.add(commentId);

    const applyDom = (liked, count, animate) => {
      const targetBtn = btnEl && btnEl.isConnected
        ? btnEl
        : listEl && listEl.querySelector(`.xhs-like-btn[data-id="${CSS.escape(commentId)}"]`);
      if (!targetBtn) return;
      targetBtn.classList.toggle('liked', liked);
      targetBtn.setAttribute('aria-pressed', liked ? 'true' : 'false');
      if (animate) {
        targetBtn.classList.remove('is-popping');
        void targetBtn.offsetWidth;
        targetBtn.classList.add('is-popping');
        setTimeout(() => targetBtn.classList.remove('is-popping'), 320);
      }
      targetBtn.innerHTML = `${renderHeartSvg(liked)}<span class="xhs-like-num tabular">${count > 0 ? formatCount(count) : ''}</span>`;
    };

    applyDom(nextLiked, nextCount, true);

    try {
      const res = await rpc('toggle_comment_like', {
        p_comment_id: commentId,
        p_client_token: getClientToken()
      });
      if (res && typeof res.liked === 'boolean') {
        item.likedByMe = res.liked;
        item.likeCount = Number(res.likeCount) || 0;
        applyDom(item.likedByMe, item.likeCount, false);
      }
    } catch (err) {
      item.likedByMe = prevLiked;
      item.likeCount = prevCount;
      applyDom(prevLiked, prevCount, false);
      toast((err && err.message) || '点赞失败');
    } finally {
      likeInFlight.delete(commentId);
    }
  }

  function armDelete(commentId) {
    clearTimeout(pendingDeleteTimer);
    pendingDeleteId = commentId;
    renderComments();
    pendingDeleteTimer = setTimeout(() => {
      if (pendingDeleteId === commentId) {
        pendingDeleteId = null;
        renderComments();
      }
    }, 3500);
  }

  async function confirmDelete(commentId) {
    if (!currentItem || !commentId || deleteInFlight.has(commentId)) return;
    clearTimeout(pendingDeleteTimer);
    pendingDeleteId = null;
    deleteInFlight.add(commentId);
    const seq = requestSeq;
    const target = { ...currentItem };

    try {
      const res = await rpc('delete_skin_comment', {
        p_comment_id: commentId,
        p_client_token: getClientToken()
      });
      if (seq !== requestSeq || !currentItem || currentItem.slug !== target.slug || currentItem.type !== target.type) {
        return;
      }
      if (!res || !res.deleted) {
        toast('删除失败或无权限');
        await loadCurrentComments();
        return;
      }
      const deletedCount = Number(res.deletedCount) || 1;
      rawComments = rawComments.filter((c) => c.id !== commentId && c.parentId !== commentId);
      totalCount = Math.max(0, totalCount - deletedCount);
      setCount(target.type, target.slug, totalCount);
      if (replyTarget && replyTarget.parentId === commentId) {
        setReplyTarget(null);
      }
      if (justPostedId === commentId) justPostedId = null;
      renderComments();
      toast('已删除评论');
    } catch (err) {
      if (seq === requestSeq) {
        toast((err && err.message) || '删除失败');
      }
    } finally {
      deleteInFlight.delete(commentId);
    }
  }

  async function handleSubmit() {
    if (submitting || !currentItem) return;
    const rawNick = nickInput ? nickInput.value.trim() : '';
    const nickname = Array.from(rawNick || DEFAULT_NICKNAME).slice(0, 24).join('');
    const content = contentInput ? contentInput.value.trim() : '';

    if (!content) {
      toast('写点评论再发送吧');
      if (contentInput) contentInput.focus({ preventScroll: true });
      return;
    }
    if (Array.from(content).length > 500) {
      toast('评论不能超过 500 字');
      return;
    }
    if (rawNick) saveNickname(rawNick);

    submitting = true;
    const mySubmitSeq = ++submitSeq;
    if (submitBtn) {
      submitBtn.disabled = true;
      submitBtn.textContent = '发送中…';
    }

    const seq = requestSeq;
    const target = { ...currentItem };
    const activeReply = replyTarget ? { ...replyTarget } : null;

    try {
      const created = await rpc('create_skin_comment', {
        p_item_type: target.type,
        p_item_slug: target.slug,
        p_nickname: nickname,
        p_content: content,
        p_client_token: getClientToken(),
        p_parent_id: activeReply ? activeReply.parentId : null,
        p_reply_to_nickname: activeReply ? activeReply.replyToNickname : null
      });

      const nextBadgeCount = getCount(target.type, target.slug) + 1;
      setCount(target.type, target.slug, nextBadgeCount);

      if (seq === requestSeq && currentItem && currentItem.slug === target.slug && currentItem.type === target.type) {
        if (contentInput) {
          contentInput.value = '';
          autoResizeTextarea();
          updateCharCounter();
        }
        setReplyTarget(null);
        closeEmojiPopover();

        if (!initialLoaded) {
          if (activeReply && activeReply.parentId) expandedThreads.add(activeReply.parentId);
          else if (created && created.id) justPostedId = created.id;
          await loadCurrentComments();
        } else {
          if (created && created.id) {
            rawComments.push(created);
            totalCount += 1;
            setCount(target.type, target.slug, totalCount);
            if (activeReply && activeReply.parentId) {
              expandedThreads.add(activeReply.parentId);
            } else {
              justPostedId = created.id;
            }
          }
          renderComments();
        }

        if (created && created.id && listEl) {
          const newNode = listEl.querySelector(`[data-comment-id="${CSS.escape(created.id)}"]`);
          if (newNode && typeof newNode.scrollIntoView === 'function') {
            newNode.scrollIntoView({ behavior: 'smooth', block: 'nearest' });
          }
        }
      }
    } catch (err) {
      if (mySubmitSeq === submitSeq) {
        toast((err && err.message) || '发送失败，请稍后重试');
      }
    } finally {
      if (mySubmitSeq === submitSeq) {
        submitting = false;
        if (submitBtn) {
          submitBtn.disabled = false;
          submitBtn.textContent = '发送';
        }
      }
    }
  }

  function ensureInit() {
    if (initialized) return;
    initialized = true;

    sectionEl = document.getElementById('skin-comments-section');
    scrollEl = document.getElementById('play-detail-scroll');
    totalLabelEl = document.getElementById('comments-total-label');
    listEl = document.getElementById('comments-list');
    sortBtns = Array.from(document.querySelectorAll('[data-comment-sort]'));
    replyBannerEl = document.getElementById('comment-reply-banner');
    replyLabelEl = document.getElementById('comment-reply-label');
    cancelReplyBtn = document.getElementById('btn-cancel-reply');
    myAvatarEl = document.getElementById('comment-my-avatar');
    nickInput = document.getElementById('comment-nickname-input');
    contentInput = document.getElementById('comment-content-input');
    charCountEl = document.getElementById('comment-char-count');
    emojiBtn = document.getElementById('btn-comment-emoji');
    emojiPopover = document.getElementById('comment-emoji-popover');
    submitBtn = document.getElementById('btn-comment-submit');

    if (emojiPopover) {
      emojiPopover.innerHTML = EMOJIS.map(
        (em) => `<button type="button" class="xhs-emoji-opt" role="option" data-emoji="${em}" aria-label="${em}">${em}</button>`
      ).join('');
      emojiPopover.addEventListener('click', (e) => {
        const btn = e.target.closest('[data-emoji]');
        if (!btn) return;
        insertEmoji(btn.dataset.emoji);
      });
    }

    if (emojiBtn) {
      emojiBtn.addEventListener('click', (e) => {
        e.stopPropagation();
        toggleEmojiPopover();
      });
    }

    document.addEventListener('click', (e) => {
      if (emojiPopover && !emojiPopover.hidden && !emojiPopover.contains(e.target) && e.target !== emojiBtn) {
        closeEmojiPopover();
      }
    });

    sortBtns.forEach((btn) => {
      btn.addEventListener('click', () => {
        const nextMode = btn.dataset.commentSort === 'latest' ? 'latest' : 'hot';
        if (nextMode === sortMode) return;
        sortMode = nextMode;
        justPostedId = null;
        renderComments();
      });
    });

    if (cancelReplyBtn) {
      cancelReplyBtn.addEventListener('click', () => setReplyTarget(null));
    }

    if (nickInput) {
      nickInput.addEventListener('input', () => {
        saveNickname(nickInput.value);
        syncComposerAvatar();
      });
    }

    if (contentInput) {
      contentInput.addEventListener('input', () => {
        autoResizeTextarea();
        updateCharCounter();
      });
      contentInput.addEventListener('keydown', (e) => {
        if ((e.ctrlKey || e.metaKey) && e.key === 'Enter') {
          e.preventDefault();
          handleSubmit();
        }
      });
    }

    if (submitBtn) {
      submitBtn.addEventListener('click', handleSubmit);
    }

    if (listEl) {
      listEl.addEventListener('click', (e) => {
        const btn = e.target.closest('[data-act]');
        if (!btn) return;
        const act = btn.dataset.act;
        const id = btn.dataset.id;
        if (act === 'like') {
          handleLike(id, btn);
        } else if (act === 'reply') {
          setReplyTarget({
            parentId: btn.dataset.parentId || id,
            replyToNickname: btn.dataset.nick || DEFAULT_NICKNAME
          });
        } else if (act === 'delete-arm') {
          armDelete(id);
        } else if (act === 'delete-confirm') {
          confirmDelete(id);
        } else if (act === 'expand') {
          if (id) expandedThreads.add(id);
          renderComments();
        } else if (act === 'collapse') {
          if (id) expandedThreads.delete(id);
          renderComments();
        } else if (act === 'retry') {
          loadCurrentComments();
        }
      });
    }
  }

  function mount(item, options) {
    ensureInit();
    if (!item || !item.slug) return;

    currentItem = {
      type: item.type || 'skin',
      slug: item.slug,
      title: item.title || '',
      author: item.author || ''
    };
    rawComments = [];
    totalCount = getCount(currentItem.type, currentItem.slug);
    initialLoaded = false;
    submitSeq += 1;
    submitting = false;
    if (submitBtn) {
      submitBtn.disabled = false;
      submitBtn.textContent = '发送';
    }
    sortMode = 'hot';
    justPostedId = null;
    pendingDeleteId = null;
    clearTimeout(pendingDeleteTimer);
    expandedThreads.clear();
    setReplyTarget(null);
    closeEmojiPopover();

    if (nickInput) {
      nickInput.value = getSavedNickname();
    }
    if (contentInput) {
      contentInput.value = '';
      autoResizeTextarea();
      updateCharCounter();
    }
    syncComposerAvatar();
    renderHeaderCount();
    renderSortButtons();

    if (scrollEl) {
      scrollEl.scrollTop = 0;
    }

    loadCurrentComments();

    if (options && options.focusComments) {
      setTimeout(() => {
        if (sectionEl && typeof sectionEl.scrollIntoView === 'function') {
          sectionEl.scrollIntoView({ behavior: 'smooth', block: 'start' });
        }
        if (contentInput) contentInput.focus({ preventScroll: true });
      }, 60);
    }
  }

  function unmount() {
    requestSeq += 1;
    submitSeq += 1;
    submitting = false;
    initialLoaded = false;
    if (submitBtn) {
      submitBtn.disabled = false;
      submitBtn.textContent = '发送';
    }
    currentItem = null;
    rawComments = [];
    totalCount = 0;
    justPostedId = null;
    pendingDeleteId = null;
    clearTimeout(pendingDeleteTimer);
    expandedThreads.clear();
    setReplyTarget(null);
    closeEmojiPopover();
  }

  function isComposerFocused() {
    const active = document.activeElement;
    return Boolean(active && (active === contentInput || active === nickInput));
  }

  function handleEscape() {
    if (emojiPopover && !emojiPopover.hidden) {
      closeEmojiPopover();
      return true;
    }
    if (replyTarget) {
      setReplyTarget(null);
      return true;
    }
    if (isComposerFocused() && document.activeElement) {
      document.activeElement.blur();
      return true;
    }
    return false;
  }

  window.KuroComments = {
    fetchCounts,
    getCount,
    setCount,
    formatCount,
    renderBadgeHtml,
    setAvatarEl,
    mount,
    unmount,
    isComposerFocused,
    handleEscape
  };
})();
