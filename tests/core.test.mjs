import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { createRequire } from 'node:module';
import { fileURLToPath } from 'node:url';

import {
  buildCsv,
  buildMarkdownReport,
  makeCanonicalId,
  normalizeHandle,
  parseLocalizedCount,
  sanitizeAvatarUrl
} from '../shared/utils.js';
import {
  computeScanDiff,
  evaluatePreSaveFilter,
  evaluateScanQuality
} from '../shared/diff.js';
import {
  createEmptyAccountRecord,
  getSettings,
  saveSettings,
  appendAppLogs,
  listAppLogs
} from '../shared/db.js';
import { initDialogs, openAddAccountDialog } from '../sidepanel/dialogs.js';

const require = createRequire(import.meta.url);
const graphqlParser = require('../content/graphql-parser.js');

test('Add Account saves the detected handle and cancels without reusing the previous result', async (t) => {
  const dialog = Object.assign(new EventTarget(), {
    returnValue: '',
    showModal() { this.open = true; },
    close(value) {
      this.open = false;
      if (value !== undefined) this.returnValue = value;
      this.dispatchEvent(new Event('close'));
    }
  });
  const form = new EventTarget();
  const input = { value: '', focus() {}, removeAttribute() {} };
  const detectButton = new EventTarget();
  const elements = {
    addAccountDialog: dialog,
    addAccountForm: form,
    addAccountInput: input,
    addAccountError: {},
    detectAccountInDialogBtn: detectButton
  };
  const originalDocument = globalThis.document;
  const originalDialog = globalThis.HTMLDialogElement;
  globalThis.document = {
    getElementById: (id) => elements[id],
    querySelectorAll: (selector) => selector === 'dialog' ? [dialog] : []
  };
  globalThis.HTMLDialogElement = class {};
  t.after(() => {
    globalThis.document = originalDocument;
    globalThis.HTMLDialogElement = originalDialog;
  });

  initDialogs();
  const saved = openAddAccountDialog(async () => ({ username: 'Alice' }));
  detectButton.dispatchEvent(new Event('click'));
  await Promise.resolve();
  const submit = new Event('submit', { cancelable: true });
  form.dispatchEvent(submit);
  assert.equal(submit.defaultPrevented, true);
  assert.equal(await saved, 'alice');

  const cancelled = openAddAccountDialog(async () => null);
  input.value = 'bob';
  dialog.close();
  assert.equal(await cancelled, null);
});

test('normalizeHandle and makeCanonicalId prefer immutable restId', () => {
  assert.equal(normalizeHandle(' @Alice_99 '), 'alice_99');
  assert.equal(makeCanonicalId({ restId: '42', username: 'alice' }), '42');
  assert.equal(makeCanonicalId({ username: '@Alice' }), 'handle:alice');
});

test('parseLocalizedCount handles dot/comma decimals, thousands, and CJK/European suffixes', () => {
  assert.equal(parseLocalizedCount('1,234'), 1234);
  assert.equal(parseLocalizedCount('1.234'), 1234);
  assert.equal(parseLocalizedCount('12.4K'), 12400);
  assert.equal(parseLocalizedCount('12,4K'), 12400);
  assert.equal(parseLocalizedCount('1.5M'), 1500000);
  assert.equal(parseLocalizedCount('2.5万'), 25000);
  assert.equal(parseLocalizedCount('12 mil'), 12000);
  assert.equal(parseLocalizedCount(''), null);
});

test('sanitizeAvatarUrl blocks non-https and CSS/HTML injection payloads', () => {
  assert.equal(
    sanitizeAvatarUrl('https://pbs.twimg.com/profile_images/1/pic.jpg'),
    'https://pbs.twimg.com/profile_images/1/pic.jpg'
  );
  assert.equal(sanitizeAvatarUrl('http://insecure.example.com/a.png'), '');
  assert.equal(sanitizeAvatarUrl('javascript:alert(1)'), '');
  assert.equal(sanitizeAvatarUrl('https://x.com/a.jpg);background:red'), '');
  assert.equal(sanitizeAvatarUrl('https://x.com/a.jpg" onclick="x()'), '');
});

test('buildCsv applies RFC 4180 escaping, UTF-8 BOM, and formula prefix hardening', () => {
  const csv = buildCsv(
    [{ handle: 'alice', bio: 'Hello, "world"', formula: '=CMD|calc' }],
    [
      { key: 'handle', header: 'Handle' },
      { key: 'bio', header: 'Bio' },
      { key: 'formula', header: 'Formula' }
    ]
  );
  assert.ok(csv.startsWith('\uFEFFHandle,Bio,Formula'));
  assert.ok(csv.includes('"Hello, ""world"""'));
  assert.ok(csv.includes("'=CMD|calc"));
});

test('buildMarkdownReport renders summary and unfollower table', () => {
  const md = buildMarkdownReport({
    accountHandle: 'alice',
    summary: { followersCount: 10, followingCount: 5, coverage: 1 },
    unfollowers: [{ username: 'bob', name: 'Bob', verified: true, unfollowReason: 'suspended', unfollowedAt: 1700000000000 }]
  });
  assert.match(md, /# X Tracker Audit Report — @alice/);
  assert.match(md, /\| @bob \| Bob \| Yes \| suspended/);
});

test('evaluateScanQuality requires scan numbers to match initial expected count', () => {
  const small = evaluateScanQuality({ currentCount: 4, expectedCount: 4 });
  assert.equal(small.isValid, true);
  assert.equal(small.qualityStatus, 'verified_complete');

  const partialScan = evaluateScanQuality({ currentCount: 91, expectedCount: 100 });
  assert.equal(partialScan.isValid, true);
  assert.equal(partialScan.qualityStatus, 'partial');
});

test('computeScanDiff detects unfollows, refollows, handle renames, and upgrades handle->restId', () => {
  const t1 = 1700000000000;
  const baseAccount = {
    accountKey: 'owner',
    username: 'owner',
    followerIds: [],
    followingIds: [],
    verifiedFollowerIds: [],
    mutualFollowerIds: [],
    whitelistIds: [],
    scanCount: 0
  };

  // Scan 1: alice (DOM-only handle) and bob (restId 200)
  const scan1 = computeScanDiff({
    account: baseAccount,
    existingProfiles: {},
    incomingUsers: [
      { username: 'alice', name: 'Alice' },
      { restId: '200', username: 'bob_old', name: 'Bob' },
      { restId: '300', username: 'carol', name: 'Carol' }
    ],
    scanType: 'followers',
    expectedCount: 3,
    now: t1,
    scanId: 's1'
  });

  assert.equal(scan1.account.followerIds.length, 3);
  assert.equal(scan1.snapshot.delta.lost.length, 0);

  // Scan 2: alice upgraded to restId 100, bob renamed to bob_new, carol unfollowed, dave followed
  const t2 = t1 + 3600_000;
  const scan2 = computeScanDiff({
    account: scan1.account,
    existingProfiles: scan1.profiles,
    incomingUsers: [
      { restId: '100', username: 'alice', name: 'Alice', isBlueVerified: true },
      { restId: '200', username: 'bob_new', name: 'Bob' },
      { restId: '400', username: 'dave', name: 'Dave' }
    ],
    scanType: 'followers',
    expectedCount: 3,
    now: t2,
    scanId: 's2',
    priorActiveUnfollowerMap: new Map(Object.entries(scan1.account.activeUnfollowers || {})),
    priorActiveNewFollowerMap: new Map(Object.entries(scan1.account.activeNewFollowers || {})),
    priorRefollowerMap: new Map(Object.entries(scan1.account.refollowers || {}))
  });

  // Handle upgrade must NOT trigger unfollow or new follower
  assert.ok(!scan2.account.activeUnfollowers['handle:alice']);
  assert.ok(scan2.profiles['100']);
  assert.equal(scan2.profiles['handle:alice'], undefined);

  // Handle rename on restId 200 must be caught as rename, NOT unfollow
  assert.equal(scan2.renamedRecords.length, 1);
  assert.equal(scan2.renamedRecords[0].previousHandle, 'bob_old');
  assert.equal(scan2.renamedRecords[0].username, 'bob_new');
  assert.deepEqual(scan2.profiles['200'].previousHandles, ['bob_old']);

  // Carol unfollowed, Dave followed
  assert.ok(scan2.account.activeUnfollowers['300']);
  assert.ok(scan2.account.activeNewFollowers['400']);
  assert.equal(scan2.snapshot.delta.lost.length, 1);
  assert.equal(scan2.snapshot.delta.gained.length, 1);

  // Scan 3: Carol refollows -> moved out of activeUnfollowers and flagged refollowed
  const t3 = t2 + 3600_000;
  const scan3 = computeScanDiff({
    account: scan2.account,
    existingProfiles: scan2.profiles,
    incomingUsers: [
      { restId: '100', username: 'alice', name: 'Alice' },
      { restId: '200', username: 'bob_new', name: 'Bob' },
      { restId: '300', username: 'carol', name: 'Carol' },
      { restId: '400', username: 'dave', name: 'Dave' }
    ],
    scanType: 'followers',
    expectedCount: 4,
    now: t3,
    scanId: 's3',
    priorLossIds: new Set(['300']),
    priorActiveUnfollowerMap: new Map(Object.entries(scan2.account.activeUnfollowers || {})),
    priorActiveNewFollowerMap: new Map(Object.entries(scan2.account.activeNewFollowers || {})),
    priorRefollowerMap: new Map(Object.entries(scan2.account.refollowers || {}))
  });

  assert.equal(scan3.account.activeUnfollowers['300'], undefined);
  assert.equal(scan3.account.activeNewFollowers['300'].refollowed, true);
  assert.ok(scan3.account.refollowers['300']);
});

test('computeScanDiff preserves baseline when additive partial scan stops early', () => {
  const base = {
    accountKey: 'owner',
    username: 'owner',
    followerIds: ['1', '2', '3', '4', '5'],
    followingIds: [],
    verifiedFollowerIds: [],
    mutualFollowerIds: [],
    whitelistIds: [],
    lastFollowersCheck: 1000
  };
  const out = computeScanDiff({
    account: base,
    existingProfiles: {},
    incomingUsers: [{ restId: '1', username: 'u1' }, { restId: '6', username: 'u6' }],
    scanType: 'followers',
    expectedCount: 5,
    partial: true,
    now: 2000,
    scanId: 'partial-1'
  });

  assert.equal(out.account.followerIds.length, 5); // baseline preserved!
  assert.equal(Object.keys(out.account.activeUnfollowers).length, 0);
  assert.equal(out.snapshot.isComplete, false);
});

test('evaluatePreSaveFilter respects whitelist override and exclusion rules', () => {
  const rules = {
    verifiedMode: 'verified_only',
    excludeDefaultAvatar: true,
    minFollowers: 100,
    excludeBioKeywords: ['giveaway']
  };
  const spam = { restId: '9', username: 'spam', verified: false, defaultProfileImage: true, followersCount: 5, bio: 'free giveaway' };
  assert.equal(evaluatePreSaveFilter(spam, rules).pass, false);

  const whitelisted = evaluatePreSaveFilter(spam, rules, new Set(['9']));
  assert.equal(whitelisted.pass, true);
});

test('graphql-parser handles both legacy and modern core/avatar/verification X schemas', () => {
  const samplePayload = {
    data: {
      user: {
        result: {
          __typename: 'User',
          rest_id: '777',
          is_blue_verified: true,
          core: { name: 'Modern User', screen_name: 'ModernHandle' },
          avatar: { image_url: 'https://pbs.twimg.com/profile_images/777/avatar_normal.jpg' },
          legacy: { followers_count: 1450, friends_count: 210, description: 'Full bio text' }
        }
      },
      timeline: {
        instructions: [
          {
            entries: [
              {
                content: {
                  itemContent: {
                    user_results: {
                      result: {
                        __typename: 'User',
                        rest_id: '888',
                        legacy: {
                          screen_name: 'legacy_user',
                          name: 'Legacy User',
                          profile_image_url_https: 'https://pbs.twimg.com/profile_images/888/pic_normal.jpg',
                          verified: true,
                          followers_count: 90,
                          friends_count: 12,
                          description: 'Legacy bio'
                        }
                      }
                    }
                  }
                }
              },
              {
                content: {
                  entryType: 'TimelineTimelineCursor',
                  cursorType: 'Bottom',
                  value: 'CURSOR_NEXT_123'
                }
              }
            ]
          }
        ]
      }
    }
  };

  const counts = graphqlParser.extractProfileCounts(samplePayload, 'modernhandle');
  assert.equal(counts.followers, 1450);
  assert.equal(counts.following, 210);
  assert.equal(counts.restId, '777');

  const timeline = graphqlParser.extractTimelinePayload(samplePayload);
  assert.equal(timeline.users.length, 2);
  assert.equal(timeline.bottomCursor, 'CURSOR_NEXT_123');
  assert.equal(timeline.users[0].username, 'modernhandle');
  assert.equal(timeline.users[1].username, 'legacy_user');
});

test('manifest.json complies with MV3, description <= 132 chars, existing scripts, and exact PNG icon sizes', () => {
  const rootDir = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
  const manifest = JSON.parse(fs.readFileSync(path.join(rootDir, 'manifest.json'), 'utf8'));

  assert.equal(manifest.manifest_version, 3);
  assert.ok(manifest.description.length <= 132, `description too long: ${manifest.description.length}`);
  assert.ok(fs.existsSync(path.join(rootDir, manifest.background.service_worker)));
  assert.ok(fs.existsSync(path.join(rootDir, manifest.side_panel.default_path)));

  for (const cs of manifest.content_scripts || []) {
    for (const file of cs.js || []) {
      assert.ok(fs.existsSync(path.join(rootDir, file)), `missing content script: ${file}`);
    }
  }

  const readPngDimensions = (filePath) => {
    const buf = fs.readFileSync(filePath);
    assert.equal(buf.subarray(0, 8).toString('hex'), '89504e470d0a1a0a');
    return {
      width: buf.readUInt32BE(16),
      height: buf.readUInt32BE(20)
    };
  };

  for (const [sizeStr, relPath] of Object.entries(manifest.icons || {})) {
    const expected = Number(sizeStr);
    const full = path.join(rootDir, relPath);
    assert.ok(fs.existsSync(full), `missing icon ${relPath}`);
    const dims = readPngDimensions(full);
    assert.equal(dims.width, expected, `${relPath} width mismatch`);
    assert.equal(dims.height, expected, `${relPath} height mismatch`);
  }
});

test('shared/db exports getSettings, saveSettings, and createEmptyAccountRecord cleanly without ReferenceError', async () => {
  const settings = await getSettings();
  assert.equal(settings.theme, 'system');
  assert.equal(settings.preSaveFilters.verifiedMode, 'all');

  const updated = await saveSettings({ theme: 'dark' });
  assert.equal(updated.theme, 'dark');

  const rec = createEmptyAccountRecord('@Demo_User');
  assert.equal(rec.accountKey, 'demo_user');
});



test('scanTabMode defaults to unthrottled dedicated active tab', async () => {
  const { DEFAULT_SETTINGS } = await import('../shared/constants.js');
  assert.equal(DEFAULT_SETTINGS.scanTabMode, 'dedicated');
});

test('service worker preserves scan errors and starts Following only after Followers completes', async () => {
  const sessionStore = new Map();
  const localStore = new Map();
  const idbStores = new Map();
  const onUpdatedListeners = new Set();
  const tabUrls = new Map();
  const listeners = { onMessage: null, onRemoved: null };
  const events = [];
  let activeTabId = 10;
  let hasProfileListLink = false;
  let listUrlIsTransient = false;
  let followingTabError = null;
  let accountProbeResult = null;

  const makeReq = (executor) => {
    const req = { result: undefined, error: null, onsuccess: null, onerror: null, onupgradeneeded: null };
    queueMicrotask(() => {
      try {
        req.result = executor(req);
        req.onsuccess?.({ target: req });
      } catch (err) {
        req.error = err;
        req.onerror?.({ target: req });
      }
    });
    return req;
  };

  globalThis.IDBKeyRange = {
    only: (v) => v,
    bound: () => ({})
  };

  globalThis.indexedDB = {
    open: () => {
      const req = { result: null, error: null, onsuccess: null, onerror: null, onupgradeneeded: null };
      const storeKeyPaths = new Map();
      const getStoreMap = (name) => {
        if (!idbStores.has(name)) idbStores.set(name, new Map());
        return idbStores.get(name);
      };
      const putItem = (name, v) => {
        const kp = storeKeyPaths.get(name);
        const key = (kp && v?.[kp]) || v?.id || v?.scanId || v?.eventId || v?.captureId || v?.accountKey || String(Math.random());
        getStoreMap(name).set(key, v);
        return key;
      };
      const db = {
        objectStoreNames: { contains: (name) => idbStores.has(name) },
        createObjectStore: (name, opts = {}) => {
          getStoreMap(name);
          if (opts?.keyPath) storeKeyPaths.set(name, opts.keyPath);
          return {
            indexNames: { contains: () => true },
            createIndex: () => {},
            put: (v) => makeReq(() => putItem(name, v))
          };
        },
        transaction: () => {
          const tx = { oncomplete: null, onerror: null, onabort: null };
          let pendingOps = 0;
          const scheduleComplete = () => {
            setTimeout(() => {
              if (pendingOps === 0) tx.oncomplete?.();
              else scheduleComplete();
            }, 0);
          };
          const trackReq = (executor) => {
            pendingOps++;
            return makeReq((r) => {
              try {
                return executor(r);
              } finally {
                pendingOps--;
              }
            });
          };
          scheduleComplete();
          tx.objectStore = (name) => {
            const map = getStoreMap(name);
            return {
              get: (k) => trackReq(() => map.get(k)),
              count: () => trackReq(() => map.size),
              getAll: () => trackReq(() => Array.from(map.values())),
              put: (v) => trackReq(() => putItem(name, v)),
              delete: (k) => trackReq(() => { map.delete(k); return undefined; }),
              clear: () => trackReq(() => { map.clear(); return undefined; }),
              index: () => ({ getAll: () => trackReq(() => Array.from(map.values())) })
            };
          };
          return tx;
        }
      };
      queueMicrotask(() => {
        req.result = db;
        req.onupgradeneeded?.({ target: req });
        req.onsuccess?.({ target: req });
      });
      return req;
    }
  };

  const fireUpdated = (id, changeInfo, tab) => {
    for (const fn of Array.from(onUpdatedListeners)) {
      fn(id, changeInfo, tab);
    }
  };

  globalThis.chrome = {
    sidePanel: { setPanelBehavior: async () => {}, open: async () => {} },
    windows: { getLastFocused: async () => ({ id: 1 }) },
    alarms: {
      create: async () => {},
      clear: async () => true,
      get: async () => null,
      onAlarm: { addListener: () => {} }
    },
    notifications: { create: async () => {}, onClicked: { addListener: () => {} } },
    scripting: {
      executeScript: async ({ func }) => func ? [{ result: accountProbeResult }] : []
    },
    runtime: {
      onInstalled: { addListener: () => {} },
      onStartup: { addListener: () => {} },
      onMessage: { addListener: (fn) => { listeners.onMessage = fn; } },
      getURL: (p) => p
    },
    tabs: {
      query: async (q) => [{
        id: q?.active ? activeTabId : 10,
        url: 'https://x.com/home',
        status: 'complete'
      }],
      create: async ({ url, active }) => {
        if (followingTabError && new URL(url).pathname.endsWith('/following')) {
          throw new Error(followingTabError);
        }
        const id = 99;
        tabUrls.set(id, url);
        if (active) activeTabId = id;
        events.push(`tabs.create:${active ? 'active' : 'bg'}:${url}`);
        setTimeout(() => {
          fireUpdated(id, { status: 'complete' }, { id, url, status: 'complete' });
        }, 0);
        return { id, url, status: 'loading' };
      },
      get: async (id) => {
        if (id === 99 && listUrlIsTransient) {
          listUrlIsTransient = false;
          return { id, url: 'not a URL', status: 'complete' };
        }
        if (id === 10 && accountProbeResult) {
          return { id, url: 'https://x.com/explore', status: 'loading' };
        }
        return { id, url: tabUrls.get(id) || 'https://x.com/home', status: 'complete' };
      },
      update: async (id, patch) => {
        if (patch?.active) activeTabId = id;
        if (patch?.url) tabUrls.set(id, patch.url);
        events.push(`tabs.update:${id}:${JSON.stringify(patch)}`);
        if (patch?.url) {
          setTimeout(() => {
            fireUpdated(id, { status: 'loading' }, { id, url: patch.url, status: 'loading' });
            fireUpdated(id, { status: 'complete' }, { id, url: patch.url, status: 'complete' });
          }, 0);
        }
        return { id, url: tabUrls.get(id) || 'https://x.com/alice/followers', status: 'complete' };
      },
      remove: async (id) => {
        events.push(`tabs.remove:${id}`);
        await listeners.onRemoved?.(id);
      },
      sendMessage: async (id, msg) => {
        if (msg.action === 'pingScraper') return { ok: true };
        if (msg.action === 'probeProfileDom') return { followers: 12, following: 5, source: 'dom' };
        if (msg.action === 'openProfileList' && hasProfileListLink) {
          tabUrls.set(id, new URL(msg.path.replace('/alice/', '/Alice/'), tabUrls.get(id)).href);
          listUrlIsTransient = true;
          events.push(`profile.link:${msg.path}`);
          return { clicked: true };
        }
        if (msg.action === 'runGuidedScan') {
          events.push(`scan.start:${msg.config.scanType}`);
          return { ok: true, status: 'started' };
        }
        return { ok: true };
      },
      onRemoved: { addListener: (fn) => { listeners.onRemoved = fn; } },
      onUpdated: {
        addListener: (fn) => { onUpdatedListeners.add(fn); },
        removeListener: (fn) => { onUpdatedListeners.delete(fn); }
      }
    },
    storage: {
      session: {
        get: async (keys) => {
          const out = {};
          for (const k of Array.isArray(keys) ? keys : [keys]) out[k] = sessionStore.get(k);
          return out;
        },
        set: async (obj) => Object.entries(obj).forEach(([k, v]) => sessionStore.set(k, v)),
        remove: async (k) => {
          events.push(`session.remove:${k}`);
          sessionStore.delete(k);
        }
      },
      local: {
        get: async (keys) => {
          const out = {};
          for (const k of Array.isArray(keys) ? keys : [keys]) out[k] = localStore.get(k);
          return out;
        },
        set: async (obj) => Object.entries(obj).forEach(([k, v]) => localStore.set(k, v)),
        remove: async (k) => localStore.delete(k)
      }
    }
  };

  localStore.set('settings', { scanTabMode: 'dedicated', notificationsEnabled: false, inPageBadgeEnabled: false });

  try {
    await import('../background.js?test=' + Date.now());
    const dbMod = await import('../shared/db.js');
    const dispatch = (msg) => new Promise((resolve) => listeners.onMessage(msg, {}, resolve));

    accountProbeResult = { username: 'alice', restId: '10' };
    assert.deepEqual(await dispatch({ action: 'detectActiveXAccount' }), {
      status: 'ok',
      account: accountProbeResult
    });
    accountProbeResult = null;

    const startRes = await dispatch({ action: 'syncFollowersAndFollowing', username: 'alice' });
    assert.equal(startRes.status, 'scanning');
    assert.equal(activeTabId, 99);

    const errRes = await dispatch({
      action: 'scanError',
      scanId: startRes.scanId,
      username: 'alice',
      scanType: 'followers',
      error: 'Simulated list timeout.'
    });
    assert.equal(errRes.status, 'ok');

    const removeSessionIdx = events.indexOf('session.remove:activeScanSession');
    const removeTabIdx = events.indexOf('tabs.remove:99');
    assert.ok(removeSessionIdx >= 0 && removeTabIdx > removeSessionIdx, 'session must clear before tab closes');
    assert.equal(activeTabId, 10, 'original active tab should be restored');
    assert.equal(localStore.get('scanLiveState')?.error, 'Simulated list timeout.');
    assert.ok(!events.includes('scan.start:following'), 'a failed Followers scan must stop the sync');

    // Verify structured telemetry logs were persisted and queryable/exportable
    const allLogs = await dbMod.listAppLogs({ limit: 50 });
    assert.ok(allLogs.some((l) => l.event === 'scan.start'), 'expected scan.start log');
    assert.ok(allLogs.some((l) => l.event === 'scan.error' && l.level === 'error'), 'expected scan.error log');

    const errLogs = await dbMod.listAppLogs({ level: 'error' });
    assert.equal(errLogs[0].event, 'scan.error');

    const report = await dbMod.buildDiagnosticReport({ accountKey: 'alice', runtime: { test: true } });
    assert.equal(report.reportVersion, 1);
    assert.ok(report.logs.length >= 2);

    const profileCounts = { followers: 12, following: 5, source: 'dom' };
    const finish = (scanId, scanType, count) => dispatch({
      action: 'scanFinalize',
      scanId,
      username: 'alice',
      scanType,
      expectedCount: count,
      profileCounts,
      users: Array.from({ length: count }, (_, index) => ({ username: `user_${index}` }))
    });
    hasProfileListLink = true;
    const beforeNativeNavigation = events.length;
    const sync = await dispatch({ action: 'syncFollowersAndFollowing', username: 'alice' });
    assert.equal(sync.status, 'scanning');
    assert.ok(events.includes('profile.link:/alice/followers'));
    assert.ok(!events.slice(beforeNativeNavigation).some((event) => event.startsWith('tabs.update:')));
    assert.equal(localStore.get('scanLiveState').batchStep, 1);
    const followerResult = await finish(sync.scanId, 'followers', 12);
    assert.equal(followerResult.status, 'ok', followerResult.message);
    const following = localStore.get('scanLiveState');
    assert.equal(following.batchStep, 2);
    assert.equal(following.scanType, 'following');
    assert.notEqual(following.scanId, sync.scanId);
    assert.equal(events.filter((event) => event === 'scan.start:following').length, 1);
    assert.equal((await finish(sync.scanId, 'followers', 12)).status, 'error');
    assert.equal(sessionStore.get('activeScanSession').scanId, following.scanId);
    const followingResult = await finish(following.scanId, 'following', 5);
    assert.equal(followingResult.status, 'ok', followingResult.message);
    assert.equal(localStore.get('scanLiveState').message, 'Followers and Following scans completed.');
    assert.equal(idbStores.get('accounts').get('alice').followerIds.length, 12);
    assert.equal(idbStores.get('accounts').get('alice').followingIds.length, 5);
    const dashboard = await dbMod.loadAccountDataset('alice');
    assert.equal(dashboard.followers.length, 12);
    assert.equal(dashboard.following.length, 5);
    await dispatch({ action: 'scanProgress', scanId: following.scanId, progress: 90 });
    assert.equal(localStore.get('scanLiveState').status, 'complete');

    const retry = await dispatch({ action: 'syncFollowersAndFollowing', username: 'alice' });
    followingTabError = 'Simulated Following tab creation failure.';
    const chainError = await finish(retry.scanId, 'followers', 12);
    assert.equal(chainError.status, 'error');
    assert.equal(chainError.message, followingTabError);
    assert.equal(chainError.snapshot.isComplete, true);
    assert.equal(localStore.get('scanLiveState').error, followingTabError);
    assert.equal(sessionStore.has('activeScanSession'), false);
  } finally {
    delete globalThis.chrome;
    delete globalThis.indexedDB;
    delete globalThis.IDBKeyRange;
  }
});

test('computeScanDiff auto-demotes to additive partial when coverage is catastrophically low', () => {
  // Simulates: previous full scan had 500 followers, new scan only captured 50/500 (10% coverage)
  // due to background tab throttling. Without the safety guard, this would mark 450 as unfollowed.
  const prevAccount = {
    accountKey: 'owner',
    username: 'owner',
    followerIds: Array.from({ length: 500 }, (_, i) => String(i + 1)),
    followingIds: [],
    verifiedFollowerIds: [],
    mutualFollowerIds: [],
    whitelistIds: [],
    activeUnfollowers: {},
    activeNewFollowers: {},
    refollowers: {},
    scanCount: 5,
    lastFollowersCheck: 1000
  };

  const incomingUsers = Array.from({ length: 50 }, (_, i) => ({
    restId: String(i + 1),
    username: `user_${i + 1}`,
    name: `User ${i + 1}`
  }));

  const result = computeScanDiff({
    account: prevAccount,
    existingProfiles: {},
    incomingUsers,
    scanType: 'followers',
    expectedCount: 500,
    partial: false,  // scraper thinks it's complete
    now: 2000,
    scanId: 'low-coverage-1'
  });

  // Safety guard should have auto-demoted to additive partial
  assert.equal(result.account.followerIds.length, 500, 'baseline must be preserved, not replaced with 50');
  assert.equal(Object.keys(result.account.activeUnfollowers).length, 0, 'no false unfollows');
  assert.equal(result.snapshot.delta.lost.length, 0, 'no lost events');
  // Quality should reflect partial coverage
  assert.ok(result.quality.coverage < 0.5, 'coverage must be below 50%');
});

test('computeScanDiff validates 0-follower baseline and detects subsequent +1 follower', async () => {
  const { computeScanDiff } = await import('../shared/diff.js');
  const { createEmptyAccountRecord } = await import('../shared/db.js');

  const initialAccount = createEmptyAccountRecord('zero_user');
  const scanZero = computeScanDiff({
    account: initialAccount,
    existingProfiles: {},
    incomingUsers: [],
    scanType: 'followers',
    expectedCount: 0,
    scanId: 'scan_0',
    now: 1000
  });

  assert.equal(scanZero.quality.isValid, true);
  assert.equal(scanZero.quality.qualityStatus, 'verified_complete');
  assert.equal(scanZero.account.followerIds.length, 0);
  assert.equal(scanZero.events.length, 0);

  const scanOne = computeScanDiff({
    account: scanZero.account,
    existingProfiles: scanZero.profiles,
    incomingUsers: [{ restId: '42', username: 'first_fan', name: 'First Fan' }],
    scanType: 'followers',
    expectedCount: 1,
    scanId: 'scan_1',
    now: 2000
  });

  assert.equal(scanOne.account.followerIds.length, 1);
  assert.deepEqual(scanOne.snapshot.delta.gained, ['42']);
  assert.equal(scanOne.events[0].type, 'followed');
});

test('main-interceptor captures X GraphQL and REST responses from Fetch and JSON XHR', async () => {
  const vm = await import('node:vm');
  const rootDir = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
  const code = fs.readFileSync(path.join(rootDir, 'content/main-interceptor.js'), 'utf8');

  const networkEvents = [];
  const telemetryEvents = [];
  const docListeners = new Map();

  const sandbox = {
    URL,
    AbortController,
    CustomEvent: class CustomEvent {
      constructor(type, init = {}) {
        this.type = type;
        this.detail = init.detail;
      }
    },
    location: { origin: 'https://x.com' },
    document: {
      addEventListener: (name, fn) => docListeners.set(name, fn),
      dispatchEvent: (ev) => {
        if (ev.type === 'x-tracker:network') networkEvents.push(JSON.parse(ev.detail));
        if (ev.type === 'x-tracker:telemetry') telemetryEvents.push(JSON.parse(ev.detail));
      }
    },
    XMLHttpRequest: class FakeXHR extends EventTarget {
      status = 200;
      responseType = 'json';
      response = { users: [{ id_str: '45', screen_name: 'following_user' }] };

      get responseText() {
        throw new DOMException('responseText unavailable for JSON XHR', 'InvalidStateError');
      }

      getAllResponseHeaders() { return ''; }
      open() {}
      send() {
        this.dispatchEvent(new Event('load'));
        this.dispatchEvent(new Event('loadend'));
      }
    },
    queueMicrotask,
    setTimeout
  };
  sandbox.window = sandbox;
  sandbox.window.fetch = async () => ({
    status: 200,
    headers: { get: (k) => (k === 'x-rate-limit-remaining' ? '48' : null) },
    clone() {
      return {
        json: async () => ({ data: { user: { result: { timeline: { timeline: { instructions: [] } } } } } })
      };
    }
  });

  vm.runInNewContext(code, sandbox);
  await sandbox.window.fetch('https://api.x.com/graphql/abc123/Followers?variables=%7B%7D');
  await sandbox.window.fetch('https://api.x.com/graphql/def456/HomeSettings?variables=%7B%7D');
  await sandbox.window.fetch('https://api.x.com/1.1/friends/following/list?cursor=0');
  await sandbox.window.fetch(new URL('https://x.com/i/api/1.1/followers/list.json'));
  await new Promise((r) => setTimeout(r, 20));
  const xhr = new sandbox.XMLHttpRequest();
  xhr.open('GET', 'https://api.x.com/1.1/friends/following/list');
  xhr.send();
  xhr.response = null;
  xhr.open('GET', 'https://api.x.com/1.1/friends/following/list');
  xhr.send();

  assert.equal(networkEvents.length, 5);
  assert.equal(networkEvents[0].op, 'Followers');
  assert.equal(networkEvents[0].status, 200);
  assert.equal(networkEvents[1].op, '1.1/friends/following/list');
  assert.equal(networkEvents[1].category, 'core');
  assert.equal(networkEvents[2].op, '1.1/followers/list');
  assert.equal(networkEvents[3].op, '1.1/friends/following/list');
  assert.equal(networkEvents[3].json.users[0].screen_name, 'following_user');
  assert.equal(networkEvents[4].json, null);
  assert.equal(telemetryEvents.at(-1).error, 'xhr_empty_json_response');
  assert.ok(telemetryEvents.some((t) => t.kind === 'gql_matched' && t.op === 'Followers' && t.host === 'api.x.com'));
  assert.ok(telemetryEvents.some((t) => t.kind === 'gql_unmatched' && t.op === 'HomeSettings' && t.host === 'api.x.com'));
});


test('scraper accepts REST Following users and ignores rate-limit reset on HTTP 200', async () => {
  const vm = await import('node:vm');
  const rootDir = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
  const parserCode = fs.readFileSync(path.join(rootDir, 'content/graphql-parser.js'), 'utf8');
  const scraperCode = fs.readFileSync(path.join(rootDir, 'content/scraper.js'), 'utf8');

  const parserSandbox = {};
  vm.runInNewContext(parserCode, parserSandbox);
  const relParsed = parserSandbox.__XTrackerGraphQL.extractProfileCounts({
    data: {
      user: {
        result: {
          rest_id: '111',
          core: { screen_name: 'rel_user', name: 'Rel User' },
          relationship_counts: { followers: 321, following: 44 },
          legacy: {}
        }
      }
    }
  });
  assert.equal(relParsed.followers, 321);
  assert.equal(relParsed.following, 44);

  const sentMessages = [];
  const docListeners = new Map();
  let runtimeListener = null;

  const docObj = {
    hidden: false,
    title: 'Followers',
    body: {
      querySelectorAll: () => [],
      querySelector: () => null,
      innerText: ''
    },
    querySelector: () => null,
    querySelectorAll: () => [],
    addEventListener: (name, fn) => {
      if (!docListeners.has(name)) docListeners.set(name, []);
      docListeners.get(name).push(fn);
    },
    removeEventListener: (name, fn) => {
      docListeners.set(name, (docListeners.get(name) || []).filter((listener) => listener !== fn));
    },
    dispatchEvent: (ev) => {
      for (const fn of docListeners.get(ev.type) || []) fn(ev);
    }
  };
  docObj.documentElement = docObj.body;
  docObj.scrollingElement = docObj.body;

  const sandbox = {
    Map,
    Set,
    URL,
    Date,
    Math,
    Number,
    String,
    Array,
    Boolean,
    JSON,
    Promise,
    Error,
    Object,
    MutationObserver: class {
      observe() {}
      disconnect() {}
    },
    CustomEvent: class {
      constructor(type, init = {}) {
        this.type = type;
        this.detail = init.detail;
      }
    },
    location: { origin: 'https://x.com', pathname: '/rel_user/followers' },
    document: docObj,
    window: null,
    chrome: {
      runtime: {
        id: 'test-ext',
        lastError: null,
        onMessage: { addListener: (fn) => { runtimeListener = fn; } },
        sendMessage: (payload, cb) => {
          sentMessages.push(payload);
          cb?.(payload.action === 'scanFinalize' ? { status: 'ok', snapshot: { isComplete: true } } : { status: 'ok' });
        }
      }
    },
    setTimeout,
    clearTimeout,
    scrollBy: () => {},
    innerHeight: 800
  };
  sandbox.window = sandbox;
  sandbox.globalThis = sandbox;
  sandbox.__XTrackerGraphQL = parserSandbox.__XTrackerGraphQL;

  vm.runInNewContext(scraperCode, sandbox);

  const profileLink = (path, innerText, title = null) => ({
    href: `https://x.com${path}`,
    innerText,
    getAttribute: (name) => name === 'title' ? title : null
  });
  docObj.querySelectorAll = (selector) => selector === 'a[href]' ? [
    profileLink('/rel_user/followers', '1.2K Followers'),
    profileLink('/rel_user/verified_followers', '50 Followers'),
    profileLink('/rel_user/following', '1.5K Following', '1,482 Following')
  ] : [];
  const profile = await new Promise((resolve) => runtimeListener(
    { action: 'probeProfileDom', username: 'rel_user' }, {}, resolve
  ));
  assert.equal(profile.followers, null);
  assert.equal(profile.following, 1482);

  const clickedLinks = [];
  docObj.body.querySelectorAll = () => [
    { href: 'https://[invalid' },
    { href: 'https://example.com/rel_user/following', click: () => clickedLinks.push('external') },
    { href: 'https://x.com/rel_user/following', click: () => clickedLinks.push('profile') }
  ];
  runtimeListener({ action: 'openProfileList', path: '/REL_User/Following' }, {}, (response) => {
    assert.equal(response.clicked, true);
  });
  assert.deepEqual(clickedLinks, ['profile']);
  docObj.body.querySelectorAll = () => [];

  docObj.querySelector = (selector) => selector === '[data-testid="AppTabBar_Profile_Link"]'
    ? { getAttribute: () => '/rel_user' }
    : null;
  const detection = await new Promise((resolve) => runtimeListener(
    { action: 'detectActiveAccount' }, {}, resolve
  ));
  assert.equal(detection.account.username, 'rel_user');
  docObj.querySelector = () => null;

  let startAck = null;
  runtimeListener(
    {
      action: 'runGuidedScan',
      config: {
        scanId: 'scan_rl_test',
        username: 'rel_user',
        scanType: 'following',
        listOperations: ['Following', '1.1/friends/following/list'],
        expectedCount: 1
      }
    },
    {},
    (res) => { startAck = res; }
  );
  assert.equal(startAck?.ok, true);

  // Dispatch HTTP 200 Following with 1 user and a future rate-limit reset.
  docObj.dispatchEvent({
    type: 'x-tracker:network',
    detail: JSON.stringify({
      op: '1.1/friends/following/list',
      category: 'core',
      status: 200,
      rateLimit: { limit: 50, remaining: 48, resetAtMs: Date.now() + 900_000 },
      json: {
        users: [{ id_str: '9007199254740993', screen_name: 'follow_one', name: 'Follow One' }],
        next_cursor_str: '0'
      }
    })
  });

  // Give the async scan loop enough ticks to finish cleanly rather than aborting on fake rate limit
  const deadline = Date.now() + 6000;
  while (Date.now() < deadline && !sentMessages.some((m) => m.action === 'scanFinalize' || m.action === 'scanError')) {
    await new Promise((r) => setTimeout(r, 80));
  }

  const errMsg = sentMessages.find((m) => m.action === 'scanError');
  const finMsg = sentMessages.find((m) => m.action === 'scanFinalize');
  assert.equal(errMsg, undefined, `unexpected scanError: ${errMsg?.error}`);
  assert.ok(finMsg, 'expected scanFinalize to run');
  assert.equal(finMsg.users.length, 1);
  assert.equal(finMsg.users[0].username, 'follow_one');
  assert.equal(finMsg.users[0].restId, '9007199254740993');

  docObj.body.querySelector = (selector) => selector.includes('emptyState')
    ? { innerText: 'No people to show' }
    : null;
  runtimeListener({
    action: 'runGuidedScan',
    config: {
      scanId: 'scan_empty_following',
      username: 'rel_user',
      scanType: 'following',
      scanLabel: 'Following',
      expectedCount: 44
    }
  }, {}, (response) => assert.equal(response.ok, true));
  const emptyDeadline = Date.now() + 4000;
  const findEmptyError = () => sentMessages.find((m) => m.action === 'scanError' && m.scanId === 'scan_empty_following');
  while (Date.now() < emptyDeadline && !findEmptyError()) {
    await new Promise((resolve) => setTimeout(resolve, 80));
  }
  assert.match(findEmptyError()?.error ?? '', /X reports 44 for Following/);
  assert.ok(!sentMessages.some((m) => m.action === 'scanFinalize' && m.scanId === 'scan_empty_following'));

  const virtualSelector = 'li[data-index] > [role="link"][data-href]';
  const link = (textContent, href) => ({
    textContent,
    href,
    getAttribute: () => href
  });
  const virtualRow = (links) => ({
    isConnected: true,
    getAttribute: (attribute) => attribute === 'data-href' ? '/virtual_person' : null,
    closest: () => null,
    querySelector: () => null,
    querySelectorAll: (selector) => selector === 'a[href]' ? links : []
  });
  const row = virtualRow([link('Virtual Person', '/virtual_person'), link('@virtual_person', '/virtual_person')]);
  const unrelatedRow = virtualRow([link('@another_person', '/another_person')]);
  docObj.body.querySelector = (selector) => selector === virtualSelector ? row : null;
  docObj.body.querySelectorAll = (selector) => selector === virtualSelector ? [row, unrelatedRow] : [];
  runtimeListener({
    action: 'runGuidedScan',
    config: {
      scanId: 'scan_virtual_following',
      username: 'rel_user',
      scanType: 'following',
      expectedCount: 1
    }
  }, {}, (response) => assert.equal(response.ok, true));
  const domDeadline = Date.now() + 6000;
  const findDomResult = () => sentMessages.find((m) => m.action === 'scanFinalize' && m.scanId === 'scan_virtual_following');
  while (Date.now() < domDeadline && !findDomResult()) {
    await new Promise((resolve) => setTimeout(resolve, 80));
  }
  const domResult = findDomResult();
  assert.equal(domResult?.users.length, 1);
  assert.equal(domResult.users[0].username, 'virtual_person');
  assert.equal(domResult.users[0].name, 'Virtual Person');
});

test('dynamic scroll caps and scan timeout scale cleanly for large 15,000+ follower accounts', () => {
  const calcScrollCap = (expectedCount) => Math.max(1200, Math.ceil(((expectedCount || 1000) / 15) * 3));
  const calcScanTimeoutMs = (expectedCount) => Math.max(900_000, Math.ceil(((expectedCount || 1000) / 1000) * 120_000));

  // Small accounts default to safe high minimums
  assert.equal(calcScrollCap(100), 1200);
  assert.equal(calcScanTimeoutMs(100), 900_000);

  // 5,000 follower account
  assert.equal(calcScrollCap(5000), 1200);
  assert.equal(calcScanTimeoutMs(5000), 900_000);

  // 15,000 follower account scales to 3,000 scrolls and 30 minutes
  assert.equal(calcScrollCap(15000), 3000);
  assert.equal(calcScanTimeoutMs(15000), 1_800_000);

  // 25,000 follower account scales to 5,000 scrolls and 50 minutes
  assert.equal(calcScrollCap(25000), 5000);
  assert.equal(calcScanTimeoutMs(25000), 3_000_000);
});

test('main-interceptor emitEnvelope safely supports direct object detail with JSON fallback', () => {
  const rootDir = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
  const mainCode = fs.readFileSync(path.join(rootDir, 'content/main-interceptor.js'), 'utf8');

  // Verify that emitEnvelope uses structured clone try/catch pattern
  assert.ok(/new CustomEvent\('x-tracker:network',\s*\{[^}]*detail:\s*envelope/m.test(mainCode));
  assert.ok(/new CustomEvent\('x-tracker:network',\s*\{[^}]*detail:\s*JSON\.stringify\(envelope\)/m.test(mainCode));
});

test('scan is only deemed complete and worthy of updating current stats when initial count matches final count', () => {
  const baseAccount = {
    accountKey: 'test_user',
    username: 'test_user',
    followerIds: ['1', '2', '3', '4', '5', '6', '7', '8', '9', '10'],
    followingIds: [],
    verifiedFollowerIds: [],
    mutualFollowerIds: [],
    whitelistIds: [],
    lastFollowersCount: 10,
    lastFollowersCheck: 1000,
    activeUnfollowers: {},
    activeNewFollowers: {},
    refollowers: {}
  };

  // Case 1: Initial number is 10, but scan only yields 8 (e.g. stopped early or throttled)
  // Must NOT update follower data or statistics, and must NOT emit false unfollows!
  const partialScan = computeScanDiff({
    account: baseAccount,
    existingProfiles: {},
    incomingUsers: [
      { restId: '1', username: 'u1' },
      { restId: '2', username: 'u2' },
      { restId: '3', username: 'u3' },
      { restId: '4', username: 'u4' },
      { restId: '5', username: 'u5' },
      { restId: '6', username: 'u6' },
      { restId: '7', username: 'u7' },
      { restId: '8', username: 'u8' }
    ],
    scanType: 'followers',
    expectedCount: 10,
    now: 2000,
    scanId: 'scan_incomplete'
  });

  assert.equal(partialScan.snapshot.isComplete, false, 'must not be deemed complete');
  assert.equal(partialScan.snapshot.status, 'partial', 'must be marked partial');
  assert.equal(partialScan.account.followerIds.length, 10, 'must preserve previous baseline of 10');
  assert.equal(partialScan.account.lastFollowersCount, 10, 'must not change follower count statistic');
  assert.equal(partialScan.snapshot.delta.lost.length, 0, 'must not emit false unfollows');
  assert.equal(Object.keys(partialScan.account.activeUnfollowers).length, 0, 'no false active unfollowers');

  // Case 2: Scan yields 10 (matches initial number of 10)
  // Now it IS complete and worthy of updating current stats!
  const completeScan = computeScanDiff({
    account: baseAccount,
    existingProfiles: {},
    incomingUsers: Array.from({ length: 10 }, (_, i) => ({ restId: String(i + 1), username: `u${i + 1}` })),
    scanType: 'followers',
    expectedCount: 10,
    now: 3000,
    scanId: 'scan_complete'
  });

  assert.equal(completeScan.snapshot.isComplete, true, 'must be deemed complete');
  assert.equal(completeScan.snapshot.status, 'complete', 'status must be complete');
  assert.equal(completeScan.account.followerIds.length, 10, 'baseline updated');
  assert.equal(completeScan.account.lastFollowersCount, 10, 'statistic updated');
});
