/**
 * X Tracker - ISOLATED-World Extraction & Passive Capture Engine
 * Combines passive MAIN-world GraphQL/REST payloads with a virtual-scroll-aware
 * semantic DOM fallback, human-like jittered pacing, rate-limit pause/recovery,
 * incremental checkpoints, and Shadow DOM HUD feedback.
 */
(function initXTrackerScraper() {
  if (window.__xTrackerScraperInstalled) {
    return;
  }
  window.__xTrackerScraperInstalled = true;

  const RESERVED_PATHS = new Set([
    'i', 'home', 'search', 'hashtag', 'explore', 'notifications', 'messages',
    'settings', 'compose', 'login', 'signup', 'logout', 'tos', 'privacy',
    'about', 'intent', 'share', 'account', 'topics', 'lists', 'bookmarks',
    'communities', 'grok', 'jobs', 'spaces', 'articles', 'premium', 'verified',
    'downloads', 'help', 'ads', 'analytics', 'directory'
  ]);

  const USERNAME_REGEX = /^[a-zA-Z0-9_]{1,15}$/;
  const CHECKPOINT_BATCH_SIZE = 250;
  const BASE_SCROLL_DELAY_MS = 380;
  const JITTER_MS = 220;
  const MAX_SCROLL_DELAY_MS = 2200;
  const PAUSE_EVERY_N_SCROLLS = 36;
  const PAUSE_DURATION_MS = 1200;
  const DEFAULT_MAX_SCROLLS = 1200;
  const BASE_MAX_SCAN_TIME_MS = 900_000; // 15 minutes base

  const networkBatchResolvers = new Set();

  function notifyNetworkBatchReceived() {
    for (const resolver of networkBatchResolvers) {
      try {
        resolver();
      } catch {
        // Ignore resolver failure
      }
    }
    networkBatchResolvers.clear();
  }

  function waitForNetworkBatchOrTimeout(timeoutMs) {
    return new Promise((resolve) => {
      let timer = null;
      const onBatch = () => {
        if (timer) clearTimeout(timer);
        resolve(true);
      };
      networkBatchResolvers.add(onBatch);
      timer = setTimeout(() => {
        networkBatchResolvers.delete(onBatch);
        resolve(false);
      }, timeoutMs);
    });
  }

  const state = {
    running: false,
    paused: false,
    shouldStop: false,
    stopMode: 'save', // 'save' | 'abort'
    activeScanId: null,
    activeAccountKey: null,
    listOperations: null,
    passiveScopes: new Set(),
    gqlUsers: new Map(), // canonicalKey -> user
    gqlProfileCounts: null,
    gqlViewer: null,
    gqlBottomCursor: null,
    gqlPayloadsReceived: 0,
    rateLimitResetAtMs: 0,
    rateLimitRemaining: null,
    lastNetworkAt: 0,
    observedOps: new Map(),
    logBuffer: [],
    logFlushTimer: null
  };

  function summarizeOps() {
    const out = {};
    for (const [op, info] of state.observedOps.entries()) {
      out[op] = `${info.status}x${info.count}@${info.host}`;
    }
    return out;
  }

  function flushLogs() {
    if (state.logFlushTimer) {
      clearTimeout(state.logFlushTimer);
      state.logFlushTimer = null;
    }
    if (!state.logBuffer.length) return Promise.resolve();
    const entries = state.logBuffer.splice(0, state.logBuffer.length);
    return safeSendMessage({ action: 'appendAppLogs', entries });
  }

  function queueLog(level, event, message, meta = null, extra = {}) {
    state.logBuffer.push({
      at: Date.now(),
      level,
      source: extra.source || 'scraper',
      event,
      scanId: extra.scanId ?? state.activeScanId ?? null,
      accountKey: extra.accountKey ?? state.activeAccountKey ?? null,
      message,
      meta
    });
    if (state.logBuffer.length > 50) {
      state.logBuffer.shift();
    }
    if (level === 'error' || level === 'warn' || state.logBuffer.length >= 12) {
      void flushLogs();
    } else if (!state.logFlushTimer) {
      state.logFlushTimer = setTimeout(() => {
        state.logFlushTimer = null;
        void flushLogs();
      }, 1200);
    }
  }

  function sleep(ms) {
    return new Promise((resolve) => setTimeout(resolve, ms));
  }

  function jitteredDelay(baseMs, spreadMs = JITTER_MS) {
    return Math.round(baseMs + Math.random() * spreadMs);
  }

  function normalizeHandle(value) {
    return String(value || '').trim().replace(/^@+/, '').trim().toLowerCase();
  }

  function canonicalUserKey(user) {
    if (user?.restId) return String(user.restId).trim();
    const h = normalizeHandle(user?.username);
    return h ? `handle:${h}` : '';
  }

  function parseExactProfileCount(raw) {
    if (typeof raw === 'number') return Number.isFinite(raw) ? Math.round(raw) : null;
    if (!raw) return null;
    const text = String(raw).trim();
    const match = text.match(/(\d[\d\s.,\u00A0\u202F]*)\s*(?:(mil|mio|тыс\.?|млн|mrd|K|M|B|T)(?!\p{L})|([万萬亿億]))?/iu);
    if (!match) return null;
    if (match[2] || match[3]) return null;
    const token = match[1].trim();
    if (!/^\d+$|^\d{1,3}(?:[.,\s]\d{3})+$/.test(token)) return null;
    const count = Number(token.replace(/[.,\s]/g, ''));
    return Number.isSafeInteger(count) ? count : null;
  }

  function safeSendMessage(payload) {
    return new Promise((resolve) => {
      try {
        if (!chrome?.runtime?.id) {
          resolve(null);
          return;
        }
        chrome.runtime.sendMessage(payload, (response) => {
          if (chrome.runtime.lastError) {
            resolve(null);
            return;
          }
          resolve(response || null);
        });
      } catch {
        resolve(null);
      }
    });
  }

  function mergeRichUser(existing, incoming) {
    if (!existing) return { ...incoming };
    return {
      ...existing,
      ...incoming,
      restId: incoming.restId || existing.restId || null,
      username: normalizeHandle(incoming.username || existing.username),
      name: incoming.name || existing.name,
      bio: incoming.bio !== undefined && incoming.bio !== '' ? incoming.bio : (existing.bio || ''),
      avatar: incoming.avatar || existing.avatar || '',
      verified: Boolean(incoming.verified ?? existing.verified),
      isBlueVerified: Boolean(incoming.isBlueVerified ?? existing.isBlueVerified),
      verifiedType: incoming.verifiedType ?? existing.verifiedType ?? null,
      followersCount: Number.isFinite(incoming.followersCount) ? incoming.followersCount : existing.followersCount,
      followingCount: Number.isFinite(incoming.followingCount) ? incoming.followingCount : existing.followingCount,
      statusesCount: Number.isFinite(incoming.statusesCount) ? incoming.statusesCount : existing.statusesCount,
      defaultProfileImage: Boolean(incoming.defaultProfileImage ?? existing.defaultProfileImage),
      protected: Boolean(incoming.protected ?? existing.protected),
      followedBy: typeof incoming.followedBy === 'boolean' ? incoming.followedBy : existing.followedBy,
      following: typeof incoming.following === 'boolean' ? incoming.following : existing.following,
      createdAt: incoming.createdAt || existing.createdAt || null
    };
  }

  // Listen to MAIN-world telemetry (ALL GraphQL/REST ops on allowed X origins)
  document.addEventListener('x-tracker:telemetry', (event) => {
    let tel;
    try {
      tel = typeof event.detail === 'string' ? JSON.parse(event.detail) : event.detail;
    } catch {
      return;
    }
    if (!tel?.op) return;

    const prev = state.observedOps.get(tel.op) || { count: 0, status: tel.status, host: tel.host };
    state.observedOps.set(tel.op, {
      count: prev.count + 1,
      status: tel.status ?? prev.status,
      host: tel.host || prev.host,
      responseError: tel.kind === 'gql_matched' ? tel.error || null : null
    });

    if (tel.kind === 'http_error' || (Number.isFinite(tel.status) && tel.status >= 400)) {
      queueLog('warn', 'main.http_error', `${tel.op} HTTP ${tel.status}`, tel, { source: 'main' });
    } else if (tel.kind === 'gql_unmatched' && state.running && prev.count === 0) {
      queueLog('debug', 'main.gql_unmatched', `Observed unmatched op ${tel.op}`, {
        op: tel.op,
        host: tel.host,
        status: tel.status,
        durationMs: tel.durationMs
      }, { source: 'main' });
    }
  });

  // Listen to MAIN-world network observer envelopes
  document.addEventListener('x-tracker:network', (event) => {
    const parser = globalThis.__XTrackerGraphQL;
    if (!parser) return;

    let envelope;
    try {
      envelope = typeof event.detail === 'string' ? JSON.parse(event.detail) : event.detail;
    } catch {
      return;
    }
    if (!envelope) return;

    state.lastNetworkAt = Date.now();

    if (envelope.rateLimit) {
      if (Number.isFinite(envelope.rateLimit.remaining)) {
        state.rateLimitRemaining = envelope.rateLimit.remaining;
        if (envelope.status >= 200 && envelope.status < 300 && envelope.rateLimit.remaining > 0) {
          state.rateLimitResetAtMs = 0;
        }
      }
    }

    if (envelope.status === 429) {
      const resetMs = envelope.rateLimit?.resetAtMs || Date.now() + 60_000;
      state.rateLimitResetAtMs = resetMs;
      state.rateLimitRemaining = 0;
      queueLog('warn', 'main.rate_limit', `${envelope.op} hit HTTP 429 rate limit`, {
        op: envelope.op,
        resetAtMs: resetMs,
        limit: envelope.rateLimit?.limit ?? null
      }, { source: 'main' });
      return;
    }

    if (!envelope.json) return;

    if (envelope.op === 'Viewer') {
      const extracted = parser.extractTimelinePayload(envelope.json);
      if (extracted.users.length > 0) {
        state.gqlViewer = extracted.users[0];
      }
      return;
    }

    if (envelope.op === 'UserByScreenName' || envelope.op === 'UserByRestId') {
      const counts = parser.extractProfileCounts(envelope.json);
      if (counts) {
        const prev = state.gqlProfileCounts;
        state.gqlProfileCounts =
          prev && prev.username === counts.username && !counts.unavailable
            ? {
                ...prev,
                ...counts,
                followers: Number.isFinite(counts.followers) ? counts.followers : prev.followers,
                following: Number.isFinite(counts.following) ? counts.following : prev.following
              }
            : counts;
        queueLog('info', 'gql.profile_counts', `Parsed ${envelope.op} profile counts`, {
          username: state.gqlProfileCounts.username || null,
          followers: state.gqlProfileCounts.followers ?? null,
          following: state.gqlProfileCounts.following ?? null,
          unavailable: Boolean(state.gqlProfileCounts.unavailable)
        });
      }
      return;
    }

    const restUserList = /^1\.1\/(?:followers\/list|friends\/(?:following\/)?list)$/.test(envelope.op);
    if (
      envelope.op === 'Followers' ||
      envelope.op === 'BlueVerifiedFollowers' ||
      envelope.op === 'Following' ||
      envelope.op === 'FollowersYouKnow' ||
      restUserList
    ) {
      if (state.listOperations && !state.listOperations.includes(envelope.op)) return;
      const extracted = parser.extractTimelinePayload(envelope.json, { restUserList });
      state.gqlPayloadsReceived++;
      if (extracted.bottomCursor) {
        state.gqlBottomCursor = extracted.bottomCursor;
      }
      for (const u of extracted.users) {
        const key = canonicalUserKey(u);
        if (!key) continue;
        // If handle:<name> already exists in gqlUsers and now we got restId, upgrade cleanly
        const handleKey = u.username ? `handle:${u.username}` : '';
        if (u.restId && handleKey && state.gqlUsers.has(handleKey)) {
          const prev = state.gqlUsers.get(handleKey);
          state.gqlUsers.delete(handleKey);
          state.gqlUsers.set(key, mergeRichUser(prev, u));
        } else {
          state.gqlUsers.set(key, mergeRichUser(state.gqlUsers.get(key), u));
        }
      }
      queueLog('info', 'gql.list_payload', `${envelope.op} yielded ${extracted.users.length} users`, {
        op: envelope.op,
        batchUsers: extracted.users.length,
        totalGqlUsers: state.gqlUsers.size,
        hasBottomCursor: Boolean(extracted.bottomCursor),
        payloadsReceived: state.gqlPayloadsReceived,
        rateLimitRemaining: envelope.rateLimit?.remaining ?? null,
        rateLimitLimit: envelope.rateLimit?.limit ?? null
      });
      notifyNetworkBatchReceived();
      return;
    }

    // Passive session captures (thread, search, bookmarks, feed, profile)
    if (envelope.category && envelope.category !== 'core' && state.passiveScopes.has(envelope.category)) {
      const extracted = parser.extractTimelinePayload(envelope.json);
      if (extracted.tweets.length > 0 || extracted.users.length > 0) {
        const items = extracted.tweets.length
          ? extracted.tweets
          : extracted.users.map((u) => ({
              captureId: `user:${u.restId || u.username}:${envelope.category}`,
              author: u,
              text: u.bio || '',
              url: u.profileUrl
            }));
        safeSendMessage({
          action: 'savePassiveCapture',
          scope: envelope.category,
          items
        });
      }
    }
  });

  function requestMainHandshake() {
    document.dispatchEvent(new CustomEvent('x-tracker:handshake'));
  }

  function syncMainConfig() {
    document.dispatchEvent(
      new CustomEvent('x-tracker:config', {
        detail: JSON.stringify({ captureScopes: Array.from(state.passiveScopes) })
      })
    );
  }

  // ================== Scoped DOM Helpers (Fallback & Page Diagnostics) ==================

  const VIRTUAL_PROFILE_ROW = 'li[data-index] > [role="link"][data-href]';

  function getPrimaryColumn() {
    return (
      document.querySelector('[data-testid="primaryColumn"]') ||
      document.querySelector('main[role="main"]') ||
      document.querySelector('main') ||
      document.body
    );
  }

  function getScrollContainer() {
    const primary = getPrimaryColumn();
    const row = primary?.querySelector(VIRTUAL_PROFILE_ROW);
    for (let node = row?.parentElement || primary; node && node !== document.body; node = node.parentElement) {
      if (node.scrollHeight <= node.clientHeight + 40 || !node.clientHeight) continue;
      const overflow = getComputedStyle(node).overflowY;
      if (overflow === 'auto' || overflow === 'scroll') return node;
    }
    return document.scrollingElement || document.documentElement;
  }

  function detectScopedPageIssue() {
    const path = window.location.pathname || '';
    if (path.startsWith('/i/flow/login') || path.startsWith('/login')) {
      return { code: 'not_logged_in', message: 'You are not logged in to X. Please sign in and retry.' };
    }
    if (path.startsWith('/account/access') || path.startsWith('/i/flow/consent')) {
      return {
        code: 'challenge',
        message: 'X requested an interactive account verification check in browser. Open X and resolve it, then retry.'
      };
    }

    // Inspect ONLY dedicated error/alert nodes rather than follower bios
    const alertNodes = Array.from(
      document.querySelectorAll('[data-testid="error-detail"], [data-testid="toast"], [role="alert"]')
    );
    const alertText = alertNodes
      .map((n) => (n.innerText || '').toLowerCase())
      .join('\n')
      .replace(/\u2019/g, "'");

    if (alertText.includes('rate limit') || alertText.includes('too many requests')) {
      return { code: 'rate_limit', message: 'X rate limit detected.' };
    }
    if (alertText.includes('something went wrong') || alertText.includes('try again')) {
      return { code: 'x_error', message: 'X returned a temporary page error.' };
    }

    // Empty/protected state inside primary column (exclude UserCell bios!)
    const primary = getPrimaryColumn();
    const emptyState = primary?.querySelector('[data-testid="emptyState"], [data-testid="empty-state"]');
    if (emptyState) {
      const text = (emptyState.innerText || '').toLowerCase().replace(/\u2019/g, "'");
      if (text.includes('protected') || text.includes('only approved followers')) {
        return { code: 'protected', message: 'This account is protected and its lists cannot be viewed.' };
      }
      if (text.includes("doesn't exist") || text.includes('does not exist')) {
        return { code: 'not_found', message: 'This X account does not exist.' };
      }
      if (text.includes('suspended')) {
        return { code: 'suspended', message: 'This X account is suspended.' };
      }
    }

    return null;
  }

  function isEmptyListState(root) {
    if (getUserCells(document).length > 0) return false;
    const scope = root || getPrimaryColumn();
    if (!scope) return false;

    const empty = scope.querySelector(
      '[data-testid="emptyState"], [data-testid="empty-state"], [data-testid^="empty_state"]'
    );
    if (empty) {
      const text = (empty.innerText || '').toLowerCase().replace(/\u2019/g, "'");
      if (text.includes('protected') || text.includes("doesn't exist") || text.includes('suspended')) {
        return false;
      }
      return true;
    }

    if (scope.querySelector('[role="progressbar"]')) {
      return false;
    }

    const text = (scope.innerText || '').toLowerCase().replace(/\u2019/g, "'");
    if (
      text.includes('protected') ||
      text.includes("doesn't exist") ||
      text.includes('does not exist') ||
      text.includes('suspended')
    ) {
      return false;
    }

    // X uses many possible empty-state messages across locales and feature variants
    const emptyPatterns = [
      'looking for followers',
      'when someone follows this account',
      "doesn't have any followers",
      "isn't following anyone",
      'not following anyone',
      'no followers yet',
      'be the first to follow',
      "doesn't have any verified followers",
      'no verified followers',
      // Additional patterns for newer X UI variants
      'no one is here yet',
      'no results',
      'no people to show',
      'this list is empty',
      "hasn't followed anyone",
      "doesn't follow anyone",
      'no followers to show'
    ];
    return emptyPatterns.some((pattern) => text.includes(pattern));
  }

  function getUserCells(root) {
    const scope = root || getPrimaryColumn();
    const allCells = new Set([
      ...scope.querySelectorAll('[data-testid="UserCell"]'),
      ...(scope === document ? getPrimaryColumn() : scope).querySelectorAll(VIRTUAL_PROFILE_ROW)
    ]);
    const valid = [];
    for (const cell of allCells) {
      if (!cell || !cell.isConnected) continue;
      if (cell.closest('aside') || cell.closest('[data-testid="sidebarColumn"]')) continue;
      if (
        cell.closest(
          '[aria-label*="Who to follow"], [aria-label*="Relevant people"], [aria-label*="You might like"], [aria-label*="Similar accounts"]'
        )
      ) {
        continue;
      }
      const virtualHref = cell.getAttribute('data-href');
      if (virtualHref && !getVirtualProfileLinks(cell, virtualHref).some(
        (link) => link.textContent?.trim().toLowerCase() === `@${normalizeHandle(virtualHref.slice(1))}`
      )) continue;
      valid.push(cell);
    }
    return valid;
  }

  function extractUsernameFromHref(href) {
    if (!href) return null;
    let path = href;
    try {
      if (href.startsWith('http')) path = new URL(href).pathname || '';
    } catch {
      path = href;
    }
    path = path.split('?')[0];
    const parts = path.split('/').filter(Boolean);
    if (!parts.length) return null;
    const candidate = normalizeHandle(parts[0]);
    if (!candidate || !USERNAME_REGEX.test(candidate) || RESERVED_PATHS.has(candidate)) {
      return null;
    }
    return candidate;
  }

  function getVirtualProfileLinks(cell, href) {
    if (!/^\/[a-zA-Z0-9_]{1,15}$/.test(href) || !extractUsernameFromHref(href)) return [];
    return Array.from(cell.querySelectorAll('a[href]')).filter(
      (link) => link.getAttribute('href')?.toLowerCase() === href.toLowerCase()
    );
  }

  function extractUserFromDomCell(cell) {
    try {
      let profileHandle = null;
      let profileHref = '';
      const virtualHref = cell.getAttribute('data-href');
      const links = virtualHref ? getVirtualProfileLinks(cell, virtualHref) : cell.querySelectorAll('a[href]');
      for (const link of links) {
        const candidate = extractUsernameFromHref(link.getAttribute('href'));
        if (candidate) {
          profileHandle = candidate;
          profileHref = link.href || `https://x.com/${candidate}`;
          break;
        }
      }
      const nameContainer = cell.querySelector('[data-testid="User-Name"]');
      if (!profileHandle) {
        const handle = (nameContainer?.textContent || '').match(/@([a-zA-Z0-9_]{1,15})(?![a-zA-Z0-9_])/);
        if (handle) profileHandle = normalizeHandle(handle[1]);
      }
      if (!profileHandle) return null;

      let name = profileHandle;
      if (virtualHref) {
        name = links.map((link) => link.textContent?.trim()).find((label) => label && !label.startsWith('@')) || name;
      }
      if (nameContainer) {
        for (const span of nameContainer.querySelectorAll('span')) {
          const t = (span.textContent || '').trim();
          if (!t || t.startsWith('@')) continue;
          if (t.toLowerCase() === 'follows you') continue;
          name = t;
          break;
        }
      }

      const desc = cell.querySelector('[data-testid="UserDescription"]');
      const bio = desc ? (desc.textContent || '').trim() : '';

      const img = cell.querySelector('img[src*="profile_images"]');
      const avatar = img?.src || '';

      const verified = Boolean(
        cell.querySelector('[data-testid="icon-verified"], svg[aria-label*="Verified"], [aria-label*="Verified"]')
      );

      return {
        restId: null,
        username: profileHandle,
        name,
        bio,
        avatar,
        verified,
        isBlueVerified: verified,
        profileUrl: profileHref,
        timestamp: Date.now()
      };
    } catch {
      return null;
    }
  }

  /**
   * Read profile counts from GraphQL first, then DOM links/headers as fallback.
   */
  function readProfileCountsFromPage(targetHandle) {
    const clean = normalizeHandle(targetHandle);
    if (
      state.gqlProfileCounts &&
      (!clean || state.gqlProfileCounts.username === clean || state.gqlProfileCounts.unavailable)
    ) {
      if (state.gqlProfileCounts.unavailable) {
        return { error: `Account is unavailable (${state.gqlProfileCounts.reason}).` };
      }
      if (
        Number.isFinite(state.gqlProfileCounts.followers) &&
        Number.isFinite(state.gqlProfileCounts.following)
      ) {
        return {
          ...state.gqlProfileCounts,
          source: 'graphql'
        };
      }
    }

    const issue = detectScopedPageIssue();
    if (issue) {
      return { error: issue.message };
    }

    const readLinkCount = (type) => {
      const candidates = [];
      for (const link of document.querySelectorAll('a[href]')) {
        const path = new URL(link.href, location.origin).pathname.toLowerCase().replace(/\/$/, '');
        if (path !== `/${clean}/${type}`) continue;

        const titleAttr = link.getAttribute('title');
        const aria = link.getAttribute('aria-label');
        const text = (link.innerText || link.textContent || '').trim();
        for (const raw of [titleAttr, aria, text]) {
          const parsed = parseExactProfileCount(raw);
          if (parsed !== null) {
            candidates.push(parsed);
            break;
          }
        }
      }
      return candidates.length ? Math.max(...candidates) : null;
    };

    const matchingCounts = state.gqlProfileCounts?.username === clean ? state.gqlProfileCounts : null;
    const followers = matchingCounts?.followers ?? readLinkCount('followers');
    const following = matchingCounts?.following ?? readLinkCount('following');

    return {
      restId: state.gqlProfileCounts?.restId || null,
      username: clean,
      name: state.gqlProfileCounts?.name || clean,
      avatar: state.gqlProfileCounts?.avatar || '',
      followers,
      following,
      source: 'dom',
      error: null
    };
  }

  /**
   * Detect the currently logged-in X user from Viewer GraphQL, sidebar switcher,
   * profile links, or React hydration (polling briefly for SPA mount).
   */
  function tryReadDomActiveAccount() {
    if (state.gqlViewer?.username) {
      return {
        username: state.gqlViewer.username,
        restId: state.gqlViewer.restId || null,
        name: state.gqlViewer.name || state.gqlViewer.username,
        avatar: state.gqlViewer.avatar || ''
      };
    }

    // 1. Primary left rail Profile link
    const profileLink =
      document.querySelector('[data-testid="AppTabBar_Profile_Link"]') ||
      document.querySelector('[data-testid="DashButton_ProfileIcon_Link"]') ||
      document.querySelector('nav a[aria-label="Profile"]') ||
      document.querySelector('a[data-testid="AppTabBar_Profile_Link"]');
    let handle = profileLink ? extractUsernameFromHref(profileLink.getAttribute('href')) : null;

    // 2. Bottom-left Account Switcher button always contains @handle text when signed in
    const switcher = document.querySelector('[data-testid="SideNav_AccountSwitcher_Button"]');
    if (!handle && switcher) {
      const textMatch = (switcher.innerText || switcher.textContent || '').match(/@([a-zA-Z0-9_]{1,15})/);
      if (textMatch) {
        handle = normalizeHandle(textMatch[1]);
      }
    }

    // 3. Fallback: avatar img alt or primary nav links
    if (!handle) {
      const navLinks = document.querySelectorAll('header nav a[href^="/"]');
      for (const link of navLinks) {
        const label = (link.getAttribute('aria-label') || '').toLowerCase();
        if (label.includes('profile')) {
          const candidate = extractUsernameFromHref(link.getAttribute('href'));
          if (candidate) {
            handle = candidate;
            break;
          }
        }
      }
    }

    if (!handle) {
      return null;
    }

    const accountBtnImg = switcher?.querySelector('img');
    const switcherName = switcher?.querySelector('span')?.textContent?.trim();
    return {
      username: handle,
      restId: null,
      name: switcherName && !switcherName.startsWith('@') ? switcherName : handle,
      avatar: accountBtnImg?.src || ''
    };
  }

  async function detectActiveAccount() {
    requestMainHandshake();
    for (let attempt = 0; attempt < 20; attempt++) {
      const detected = tryReadDomActiveAccount();
      if (detected) {
        return { account: detected };
      }
      await sleep(250);
    }
    const signedOut = /^(?:\/i\/flow)?\/login(?:\/|$)/.test(location.pathname) ||
      Boolean(document.querySelector('a[href="/login"], a[href="/i/flow/login"]'));
    return { account: null, signedOut };
  }

  // ================== Guided Scroll + Hybrid Collection Loop ==================

  async function waitForListReady(config) {
    const maxWaitMs = document.hidden ? 55_000 : 35_000;
    const startedAt = Date.now();
    let lastHandshakeAt = 0;
    let lastHeartbeatAt = 0;
    let nudgedScroll = 0;
    let retriedAt = null;

    queueLog('info', 'scan.wait_start', `Waiting for X user list on ${window.location.pathname}`, {
      expectedCount: config?.expectedCount ?? null,
      hidden: document.hidden
    });

    while (Date.now() - startedAt < maxWaitMs) {
      if (state.shouldStop) throw new Error('Scan stopped by user');
      const elapsed = Date.now() - startedAt;
      const primary = getPrimaryColumn();
      const issue = detectScopedPageIssue();
      if (issue) {
        if (issue.code !== 'x_error' || (retriedAt !== null && elapsed - retriedAt >= 3500)) {
          queueLog('warn', 'scan.page_issue', issue.message, {
            code: issue.code,
            path: window.location.pathname
          });
          throw new Error(issue.message);
        }
      }

      const cells = getUserCells(document);
      const hasSpinner = Boolean(primary?.querySelector('[role="progressbar"]'));

      let readyReason = null;
      if (state.gqlUsers.size > 0) {
        readyReason = 'gql_users';
      } else if (cells.length > 0) {
        readyReason = 'dom_cells';
      } else if (!issue && isEmptyListState(primary)) {
        readyReason = 'empty_state';
      } else if (state.gqlPayloadsReceived > 0 && elapsed > 1200) {
        readyReason = 'gql_list_payload';
      } else if (config?.expectedCount === 0 && elapsed > 3000 && primary && !hasSpinner && cells.length === 0) {
        readyReason = 'expected_zero_settled';
      }

      if (readyReason) {
        queueLog('info', 'scan.wait_ready', `List ready (${readyReason}) in ${elapsed}ms`, {
          reason: readyReason,
          elapsedMs: elapsed,
          gqlPayloadsReceived: state.gqlPayloadsReceived,
          gqlUsers: state.gqlUsers.size,
          cells: cells.length,
          ops: summarizeOps()
        });
        return readyReason;
      }

      if (elapsed - lastHandshakeAt >= 2000) {
        lastHandshakeAt = elapsed;
        requestMainHandshake();
      }

      if (elapsed - lastHeartbeatAt >= 4500 && config?.scanId) {
        lastHeartbeatAt = elapsed;
        await safeSendMessage({
          action: 'scanProgress',
          scanId: config.scanId,
          phase: 'loading',
          progress: Math.min(12, 7 + Math.floor(elapsed / 5000)),
          count: 0,
          expected: config.expectedCount ?? null
        });
      }

      if (retriedAt === null && elapsed > 3000 && primary) {
        for (const btn of primary.querySelectorAll('button, [role="button"]')) {
          const label = (btn.innerText || '').trim().toLowerCase();
          if (label === 'retry' || label === 'try again') {
            retriedAt = elapsed;
            queueLog('warn', 'scan.retry_click', 'Clicked inline X Retry button', { elapsedMs: elapsed });
            btn.click();
            break;
          }
        }
      }
      if (issue?.code === 'x_error' && elapsed > 3500 && retriedAt === null) {
        throw new Error(issue.message);
      }

      if ((nudgedScroll === 0 && elapsed > 4000) || (nudgedScroll === 1 && elapsed > 10_000)) {
        nudgedScroll++;
        window.scrollBy(0, 120);
      }

      await sleep(300);
    }

    const opsSummary = summarizeOps();
    const diag = `path=${window.location.pathname}, gql=${state.gqlPayloadsReceived}, users=${state.gqlUsers.size}, cells=${getUserCells(document).length}, hidden=${document.hidden}, ops=${Object.keys(opsSummary).length}`;
    const primaryPreview = (getPrimaryColumn()?.innerText || '').replace(/\s+/g, ' ').trim().slice(0, 140);
    queueLog('error', 'scan.wait_timeout', `Timed out waiting for X list (${diag})`, {
      path: window.location.pathname,
      title: document.title || '',
      hidden: document.hidden,
      gqlPayloadsReceived: state.gqlPayloadsReceived,
      gqlUsers: state.gqlUsers.size,
      cells: getUserCells(document).length,
      ops: opsSummary,
      primaryPreview
    });
    await flushLogs();
    const label = config.scanLabel || 'account list';
    const listRequests = (config.listOperations || []).map((op) => state.observedOps.get(op));
    const statuses = listRequests.map((request) => request?.status);
    if (statuses.includes(0)) {
      throw new Error(`The X ${label} request failed before receiving a response. Reload the list on X and try again.`);
    }
    if (statuses.includes(401) || statuses.includes(403)) {
      throw new Error(`X denied access to the ${label} list. Open the list on X and confirm you can view it while signed in.`);
    }
    if (statuses.includes(429)) {
      throw new Error(`X rate-limited the ${label} list. Wait before retrying.`);
    }
    if (listRequests.some((request) => request?.responseError)) {
      throw new Error(`X returned the ${label} response, but X Tracker could not read it. Export a diagnostic report from Captures & Logs.`);
    }
    throw new Error(`X did not load the ${label} list in time. Open this account’s ${label} list on X while signed in and check whether the accounts appear.`);
  }

  async function runGuidedScan(config) {
    if (state.running) {
      return { status: 'busy' };
    }

    state.running = true;
    state.paused = false;
    state.shouldStop = false;
    state.stopMode = 'save';
    state.activeScanId = config.scanId;
    state.activeAccountKey = normalizeHandle(config.username) || null;
    state.listOperations = config.listOperations || null;
    state.gqlUsers.clear();
    state.gqlPayloadsReceived = 0;
    state.gqlBottomCursor = config.resumeCursor || null;
    state.rateLimitResetAtMs = 0;

    const hud = globalThis.__XTrackerHud;
    const collected = new Map(); // canonicalKey -> user
    const handleLookup = new Map(); // normalizedHandle -> canonicalKey
    let unsentBatch = [];
    let lastProgressSentAt = 0;

    const ingestUser = (rawUser) => {
      const handle = normalizeHandle(rawUser?.username);
      if (!handle) return false;
      const incomingKey = canonicalUserKey(rawUser);
      if (!incomingKey) return false;

      // Upgrade handle:<name> -> restId seamlessly if both seen
      let key = incomingKey;
      const legacyKey = `handle:${handle}`;
      if (rawUser.restId && collected.has(legacyKey)) {
        const prev = collected.get(legacyKey);
        collected.delete(legacyKey);
        const merged = mergeRichUser(prev, rawUser);
        collected.set(key, merged);
        handleLookup.set(handle, key);
        unsentBatch.push(merged);
        return false; // upgraded existing record
      }

      if (!rawUser.restId && handleLookup.has(handle)) {
        key = handleLookup.get(handle);
      }

      const existed = collected.has(key);
      const merged = mergeRichUser(collected.get(key), rawUser);
      collected.set(key, merged);
      handleLookup.set(handle, key);

      if (!existed) {
        unsentBatch.push(merged);
        return true;
      }
      return false;
    };

    // Seed from resume checkpoint if provided
    if (Array.isArray(config.resumeUsers)) {
      for (const u of config.resumeUsers) {
        ingestUser(u);
      }
      unsentBatch = []; // Already saved in checkpoint
    }

    const flushCheckpoint = async (force = false) => {
      if (!unsentBatch.length && !force) return;
      const batch = unsentBatch.splice(0, unsentBatch.length);
      if (!batch.length) return;
      await safeSendMessage({
        action: 'scanCheckpoint',
        scanId: config.scanId,
        username: config.username,
        scanType: config.scanType,
        users: batch,
        cursor: state.gqlBottomCursor,
        totalCount: collected.size
      });
    };

    try {
      hud?.mountHud({
        title: `@${config.username} · ${config.scanLabel || config.scanType}`,
        source: 'GraphQL + DOM',
        onPauseToggle: () => {
          state.paused = !state.paused;
          hud?.updateHud({
            tone: state.paused ? 'paused' : 'scanning',
            pauseLabel: state.paused ? 'Resume' : 'Pause',
            status: state.paused ? 'Paused by user' : `Resuming (${collected.size} found)...`
          });
          void safeSendMessage({
            action: 'scanProgress',
            scanId: config.scanId,
            phase: state.paused ? 'paused' : 'scanning',
            count: collected.size,
            expected: config.expectedCount
          });
        },
        onStop: () => {
          state.shouldStop = true;
          state.stopMode = 'save';
          state.paused = false;
        }
      });

      requestMainHandshake();
      const readyReason = await waitForListReady(config);

      const primary = getPrimaryColumn();
      const scrollEl = getScrollContainer();
      const scanStartedAt = Date.now();
      let scrollCount = 0;
      let noNewCycles = 0;
      let scrollDelay = BASE_SCROLL_DELAY_MS;
      let lastGqlSeenCount = 0;
      let stopReason = 'loop_exit';

      const maxScrolls = Math.max(
        DEFAULT_MAX_SCROLLS,
        Math.ceil(((config.expectedCount || 1000) / 15) * 3)
      );
      const maxScanTimeMs = Math.max(
        BASE_MAX_SCAN_TIME_MS,
        Math.ceil(((config.expectedCount || 1000) / 1000) * 120_000)
      );

      // Observe DOM mutations only as a debounced fallback when GraphQL payloads are absent, saving 90%+ CPU
      let domObserverDebounce = null;
      const observer = new MutationObserver(() => {
        if (state.gqlPayloadsReceived > 0) return;
        if (domObserverDebounce) clearTimeout(domObserverDebounce);
        domObserverDebounce = setTimeout(() => {
          for (const cell of getUserCells(primary)) {
            const domUser = extractUserFromDomCell(cell);
            if (domUser) ingestUser(domUser);
          }
        }, 300);
      });
      observer.observe(primary, { childList: true, subtree: true });

      const drainSources = () => {
        let added = 0;
        for (const u of state.gqlUsers.values()) {
          if (ingestUser(u)) added++;
        }
        for (const cell of getUserCells(primary)) {
          const domUser = extractUserFromDomCell(cell);
          if (domUser && ingestUser(domUser)) added++;
        }
        return added;
      };

      drainSources();

      // Confirm 0-follower/empty list without wasting unnecessary scroll retries
      let skipScrollLoop = false;
      if (
        collected.size === 0 &&
        !state.gqlBottomCursor &&
        (readyReason === 'empty_state' ||
          readyReason === 'expected_zero_settled')
      ) {
        await sleep(350);
        drainSources();
        if (collected.size === 0 && !detectScopedPageIssue()) {
          skipScrollLoop = true;
          stopReason = `empty_${readyReason}`;
        }
      }

      let lastCheckpointAt = Date.now();
      let stallRecoveryAttempts = 0;

      const resolveExpectedCount = () => {
        if (Number.isFinite(config.expectedCount) && config.expectedCount >= 0) {
          return { count: config.expectedCount, source: config.expectedSource || 'profile' };
        }
        const match =
          state.gqlProfileCounts &&
          (!state.activeAccountKey || state.gqlProfileCounts.username === state.activeAccountKey)
            ? state.gqlProfileCounts
            : null;
        if (match) {
          const val = config.scanType === 'following'
            ? match.following
            : (config.scanType === 'followers' ? match.followers : null);
          if (Number.isFinite(val) && val >= 0) {
            return { count: val, source: 'graphql_late' };
          }
        }
        return { count: null, source: config.expectedSource || 'unknown' };
      };

      const initialResolved = resolveExpectedCount();
      let expected = initialResolved.count !== null && initialResolved.count > 0 ? initialResolved.count : null;

      while (!skipScrollLoop && !state.shouldStop && scrollCount < maxScrolls) {
        if (Date.now() - scanStartedAt > maxScanTimeMs) {
          stopReason = 'max_time';
          break;
        }

        // Handle user pause
        while (state.paused && !state.shouldStop) {
          await sleep(400);
        }
        if (state.shouldStop) {
          stopReason = 'user_stop';
          break;
        }

        // Handle HTTP 429 rate-limit pause & auto-recovery
        if (state.rateLimitResetAtMs > Date.now()) {
          const waitRemainingMs = state.rateLimitResetAtMs - Date.now();
          await flushCheckpoint(true);
          if (waitRemainingMs <= 180_000) {
            while (Date.now() < state.rateLimitResetAtMs && !state.shouldStop) {
              const sec = Math.ceil((state.rateLimitResetAtMs - Date.now()) / 1000);
              hud?.updateHud({
                tone: 'paused',
                status: `Rate limited — resuming in ${sec}s (${collected.size} saved)`,
                pauseLabel: 'Resume'
              });
              await safeSendMessage({
                action: 'scanProgress',
                scanId: config.scanId,
                phase: 'rate_limited',
                count: collected.size,
                expected: config.expectedCount,
                rateLimitResetAt: state.rateLimitResetAtMs
              });
              await sleep(1000);
            }
            state.rateLimitResetAtMs = 0;
            if (state.shouldStop) {
              stopReason = 'user_stop';
              break;
            }
          } else {
            throw Object.assign(
              new Error(`Rate limit cooldown until ${new Date(state.rateLimitResetAtMs).toLocaleTimeString()}. Checkpoint saved (${collected.size} users).`),
              { code: 'rate_limit', resetAtMs: state.rateLimitResetAtMs, partialCount: collected.size }
            );
          }
        }

        scrollCount++;
        const beforeCount = collected.size;
        const beforeGqlPayloads = state.gqlPayloadsReceived;

        // Virtual lists only retain nearby rows, so consecutive viewports must overlap.
        const viewport = scrollEl.clientHeight || window.innerHeight || 800;
        const stepPx = primary.querySelector(VIRTUAL_PROFILE_ROW)
          ? Math.max(1, Math.floor(viewport * 0.75))
          : Math.max(850, Math.round(viewport * 1.75));
        const scrollBehavior = document.hidden ? 'instant' : 'smooth';
        if (scrollEl === document.scrollingElement || scrollEl === document.documentElement) {
          window.scrollBy({ top: stepPx, behavior: scrollBehavior });
        } else {
          scrollEl.scrollBy({ top: stepPx, behavior: scrollBehavior });
        }

        // State-of-the-art event-driven network synchronization
        // If GraphQL is active and we still need more users, await the next batch event directly
        if (
          (!expected || beforeCount < expected) &&
          (state.gqlPayloadsReceived > 0 || readyReason === 'gql_list_payload')
        ) {
          const networkWaitMs = Math.min(600, scrollDelay);
          await waitForNetworkBatchOrTimeout(networkWaitMs);
        }

        // Adaptive natural pacing delay
        const rateSlowdown =
          Number.isFinite(state.rateLimitRemaining) && state.rateLimitRemaining <= 6 ? 900 : 0;
        await sleep(jitteredDelay(rateSlowdown > 0 ? rateSlowdown : BASE_SCROLL_DELAY_MS, JITTER_MS));

        const addedFromDrain = drainSources();
        const afterCount = collected.size;
        const hadGqlGrowth =
          state.gqlPayloadsReceived > beforeGqlPayloads || state.gqlUsers.size > lastGqlSeenCount;
        lastGqlSeenCount = state.gqlUsers.size;

        const atScrollBottom =
          scrollEl.scrollTop + scrollEl.clientHeight >= scrollEl.scrollHeight - 32;

        if (afterCount === beforeCount && addedFromDrain === 0 && !hadGqlGrowth) {
          noNewCycles += atScrollBottom ? 1 : 0.5;
          scrollDelay = Math.min(MAX_SCROLL_DELAY_MS, Math.round(scrollDelay * 1.15));
        } else {
          noNewCycles = 0;
          scrollDelay = Math.max(BASE_SCROLL_DELAY_MS, Math.round(scrollDelay * 0.94));
        }

        if (
          unsentBatch.length >= CHECKPOINT_BATCH_SIZE ||
          (unsentBatch.length >= 50 && Date.now() - lastCheckpointAt > 12_000)
        ) {
          lastCheckpointAt = Date.now();
          await flushCheckpoint();
        }

        const latestExpected = resolveExpectedCount();
        if (latestExpected.count !== null && latestExpected.count > 0) {
          expected = latestExpected.count;
        }
        const expectedCountTarget = expected;
        const pct = expectedCountTarget
          ? Math.min(97, Math.round((afterCount / expectedCountTarget) * 100))
          : Math.min(95, Math.round((scrollCount / 40) * 100));
        const sourceLabel = state.gqlPayloadsReceived > 0 ? 'GraphQL + DOM' : 'DOM Fallback';
        const statusText = expectedCountTarget
          ? `${afterCount.toLocaleString()} / ${expectedCountTarget.toLocaleString()} collected (${pct}%)`
          : `${afterCount.toLocaleString()} collected`;

        hud?.updateHud({
          tone: 'scanning',
          source: sourceLabel,
          status: statusText,
          progress: pct
        });

        if (Date.now() - lastProgressSentAt >= 750) {
          lastProgressSentAt = Date.now();
          await safeSendMessage({
            action: 'scanProgress',
            scanId: config.scanId,
            phase: 'scanning',
            progress: pct,
            count: afterCount,
            expected: expectedCountTarget,
            sourceMode: sourceLabel
          });
        }

        // Stop early if we matched expected count cleanly, hit confirmed empty list, or hit bottom repeatedly
        if (noNewCycles >= 2 && collected.size === 0 && (isEmptyListState(primary) || config.expectedCount === 0)) {
          stopReason = 'empty_list_confirmed';
          break;
        }
        if (expected && afterCount >= expected && noNewCycles >= 1) {
          stopReason = 'expected_matched';
          break;
        }
        if (noNewCycles >= 6 && atScrollBottom) {
          // Before declaring bottom_stalled when short of expected count, bounce slightly up & back
          // to re-trigger virtualized IntersectionObserver pagination that occasionally misses a tick.
          if (expected && afterCount < expected && stallRecoveryAttempts < 2 && !document.hidden) {
            stallRecoveryAttempts++;
            noNewCycles = 2;
            const nudgePx = Math.max(400, Math.round((scrollEl.clientHeight || window.innerHeight || 800) * 0.8));
            if (scrollEl === document.scrollingElement || scrollEl === document.documentElement) {
              if (typeof window.scrollBy === 'function') window.scrollBy({ top: -nudgePx, behavior: 'instant' });
            } else if (typeof scrollEl.scrollBy === 'function') {
              scrollEl.scrollBy({ top: -nudgePx, behavior: 'instant' });
            }
            await sleep(750);
            continue;
          }
          stopReason = 'bottom_stalled';
          // Detect background-tab throttling: if we have an expected count, received very few
          // GraphQL pages, and coverage is catastrophically low, this is a throttling failure,
          // not a genuine end of list. Throw an error so the scan is NOT committed as complete.
          if (
            document.hidden &&
            expected &&
            afterCount < expected * 0.50 &&
            state.gqlPayloadsReceived <= 2
          ) {
            throw new Error(
              `Background tab throttled: only ${afterCount}/${expected} users captured in ${state.gqlPayloadsReceived} pages. ` +
              `Please use a foreground (dedicated) tab. Checkpoint saved (${afterCount} users).`
            );
          }
          break;
        }

        // Human-like periodic pause
        if (scrollCount % PAUSE_EVERY_N_SCROLLS === 0) {
          await sleep(jitteredDelay(PAUSE_DURATION_MS, 500));
        }

        // Check scoped errors (do not treat user bios as errors!)
        const issue = detectScopedPageIssue();
        if (issue?.code === 'rate_limit') {
          state.rateLimitResetAtMs = Date.now() + 60_000;
          queueLog('warn', 'scan.rate_limit_dom', issue.message, { collected: collected.size });
        } else if (issue && collected.size === 0) {
          throw new Error(issue.message);
        }
      }

      if (state.shouldStop && stopReason === 'loop_exit') {
        stopReason = 'user_stop';
      } else if (scrollCount >= maxScrolls && stopReason === 'loop_exit') {
        stopReason = 'max_scrolls';
      }

      observer.disconnect();
      drainSources();
      await flushCheckpoint(true);

      const finalUsers = Array.from(collected.values());
      const wasManualStop = state.shouldStop;

      queueLog('info', 'scan.scroll_done', `Collection finished (${stopReason}): ${finalUsers.length} users`, {
        stopReason,
        scrollCount,
        collected: finalUsers.length,
        gqlPayloadsReceived: state.gqlPayloadsReceived,
        gqlUsers: state.gqlUsers.size,
        ops: summarizeOps()
      });
      await flushLogs();

      if (wasManualStop && finalUsers.length === 0) {
        hud?.updateHud({
          tone: 'paused',
          status: 'Scan cancelled (0 collected).',
          showActions: false
        });
        hud?.removeHud(1600);
        await safeSendMessage({
          action: 'scanCancelled',
          scanId: config.scanId
        });
        return { status: 'cancelled', count: 0 };
      }

      hud?.updateHud({
        tone: 'scanning',
        status: `Saving ${finalUsers.length.toLocaleString()} accounts...`,
        progress: 99,
        showActions: false
      });

      const resolvedFinal = resolveExpectedCount();
      const finalExpectedCount = resolvedFinal.count;
      const finalExpectedSource = resolvedFinal.source;
      const hasExpectedCount = Number.isFinite(finalExpectedCount) && finalExpectedCount >= 0;
      const isCountMatched = hasExpectedCount && finalUsers.length >= finalExpectedCount;
      const confirmedEmpty = stopReason.startsWith('empty_');
      if (!finalUsers.length && finalExpectedCount > 0) {
        const label = config.scanLabel || 'account list';
        throw new Error(detectScopedPageIssue()?.message ||
          `X reports ${finalExpectedCount.toLocaleString()} for ${label}, but the scan could not read any entries. Open that list on X while signed in and confirm the list loads.`);
      }
      if (!finalUsers.length && !confirmedEmpty && !hasExpectedCount) {
        throw new Error('X returned no readable accounts and the list could not be verified as empty.');
      }
      const reachedLimit = stopReason === 'max_time' || stopReason === 'max_scrolls';
      const isPartial = wasManualStop || (!confirmedEmpty && !isCountMatched) || reachedLimit;

      const finalResponse = await safeSendMessage({
        action: 'scanFinalize',
        scanId: config.scanId,
        username: config.username,
        scanType: config.scanType,
        users: finalUsers,
        expectedCount: finalExpectedCount,
        expectedSource: finalExpectedSource,
        profileCounts: config.profileCounts,
        partial: isPartial
      });

      if (finalResponse?.status !== 'ok' || !finalResponse.snapshot) {
        throw new Error(finalResponse?.message || 'Could not verify that the scan was saved.');
      }

      const savedComplete = finalResponse.snapshot.isComplete;
      if (savedComplete) {
        hud?.updateHud({
          tone: 'success',
          status: `Complete · ${finalUsers.length.toLocaleString()} accounts synced`,
          progress: 100,
          showActions: false
        });
      } else {
        hud?.updateHud({
          tone: 'paused',
          status: `Partial scan (${finalUsers.length.toLocaleString()}/${finalExpectedCount ?? '?'}) · Baseline preserved`,
          progress: hasExpectedCount && finalExpectedCount > 0 ? Math.min(99, Math.round((finalUsers.length / finalExpectedCount) * 100)) : 100,
          showActions: false
        });
      }
      hud?.removeHud(2600);

      return { status: savedComplete ? 'complete' : 'partial', count: finalUsers.length };
    } catch (error) {
      queueLog('error', 'scan.run_error', error?.message || 'Scan failed', {
        collected: collected.size,
        gqlPayloadsReceived: state.gqlPayloadsReceived,
        ops: summarizeOps()
      });
      await flushLogs();
      await flushCheckpoint(true);
      hud?.updateHud({
        tone: 'error',
        status: error.message || 'Scan failed',
        showActions: false
      });
      hud?.removeHud(4000);

      await safeSendMessage({
        action: 'scanError',
        scanId: config.scanId,
        username: config.username,
        scanType: config.scanType,
        error: error.message || 'Scan failed',
        code: error.code || null,
        resetAtMs: error.resetAtMs || null,
        partialCount: collected.size
      });
      return { status: 'error', message: error.message };
    } finally {
      await flushLogs();
      state.running = false;
      state.paused = false;
      state.shouldStop = false;
      state.activeScanId = null;
      state.activeAccountKey = null;
      state.listOperations = null;
    }
  }

  // Listen for commands from Service Worker
  chrome.runtime.onMessage.addListener((message, _sender, sendResponse) => {
    switch (message?.action) {
      case 'pingScraper':
        sendResponse({ ok: true, running: state.running });
        return false;

      case 'detectActiveAccount':
        detectActiveAccount()
          .then(sendResponse)
          .catch(() => sendResponse({ error: true }));
        return true;

      case 'probeProfileDom':
        requestMainHandshake();
        setTimeout(() => {
          sendResponse(readProfileCountsFromPage(message.username));
        }, 250);
        return true;

      case 'openProfileList': {
        const targetPath = typeof message.path === 'string' ? message.path.toLowerCase() : '';
        const links = getPrimaryColumn().querySelectorAll('a[href]');
        const link = [...links].find((anchor) => {
          try {
            const url = new URL(anchor.href, location.origin);
            return url.origin === location.origin && url.pathname.toLowerCase() === targetPath;
          } catch {
            return false;
          }
        });
        sendResponse({ clicked: Boolean(link) });
        link?.click();
        return false;
      }

      case 'runGuidedScan':
        if (state.running) {
          sendResponse({ ok: false, status: 'busy' });
          return false;
        }
        void runGuidedScan(message.config || {});
        sendResponse({ ok: true, status: 'started' });
        return false;

      case 'pauseScan':
        if (state.running) {
          state.paused = true;
          globalThis.__XTrackerHud?.updateHud({
            tone: 'paused',
            pauseLabel: 'Resume',
            status: 'Paused from Side Panel'
          });
        }
        sendResponse({ ok: true });
        return false;

      case 'resumeScan':
        if (state.running) {
          state.paused = false;
          globalThis.__XTrackerHud?.updateHud({
            tone: 'scanning',
            pauseLabel: 'Pause',
            status: 'Resumed...'
          });
        }
        sendResponse({ ok: true });
        return false;

      case 'stopScan':
        if (state.running) {
          state.shouldStop = true;
          state.paused = false;
          state.stopMode = 'save';
        }
        sendResponse({ ok: true });
        return false;

      case 'setPassiveCapture':
        state.passiveScopes = new Set(Array.isArray(message.scopes) ? message.scopes : []);
        syncMainConfig();
        if (state.passiveScopes.size > 0) {
          requestMainHandshake();
        }
        sendResponse({ ok: true, scopes: Array.from(state.passiveScopes) });
        return false;

      case 'showProfileBadge':
        if (message.badgeText) {
          globalThis.__XTrackerHud?.showProfilePill(message);
        } else {
          globalThis.__XTrackerHud?.removeProfilePill();
        }
        sendResponse({ ok: true });
        return false;

      default:
        return false;
    }
  });
})();
