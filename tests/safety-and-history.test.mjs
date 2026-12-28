import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { execFileSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';

import {
  MAX_DIAGNOSTIC_SNAPSHOTS
} from '../shared/constants.js';
import {
  computeScanDiff,
  evaluatePreSaveFilter,
  evaluateScanQuality,
  isChartSnapshot,
  isDiagnosticSnapshot,
  reconcileUserProfile,
  selectChartSnapshots,
  selectDiagnosticSnapshotsToPrune
} from '../shared/diff.js';
import {
  buildCsv,
  buildMarkdownReport,
  csvEscapeCell,
  formatBytes,
  formatDateTime,
  formatRelativeTime,
  formatSignedNumber,
  isValidHandle,
  makeCanonicalId,
  makeScanId,
  normalizeHandle,
  parseLocalizedCount,
  sanitizeAvatarUrl,
  sanitizeExternalUrl
} from '../shared/utils.js';
import { openImportModeDialog } from '../sidepanel/dialogs.js';

const ROOT_DIR = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');

/**
 * Create a lightweight in-memory IndexedDB + chrome.storage.local mock supporting
 * keyPath, composite index bounds (`byAccountAt`), put/get/getAll/count/delete/clear.
 */
function createInMemoryEnv() {
  const stores = new Map();
  const keyPaths = new Map();
  const localData = new Map();

  const getStore = (name) => {
    if (!stores.has(name)) stores.set(name, new Map());
    return stores.get(name);
  };

  const makeReq = (fn) => {
    const req = { result: undefined, error: null, onsuccess: null, onerror: null };
    queueMicrotask(() => {
      try {
        req.result = fn();
        req.onsuccess?.({ target: req });
      } catch (err) {
        req.error = err;
        req.onerror?.({ target: req });
      }
    });
    return req;
  };

  const matchRange = (item, indexName, range) => {
    if (!range) return true;
    if (range.kind === 'only') {
      return item?.accountKey === range.value;
    }
    if (range.kind === 'bound') {
      if (indexName === 'byAccountAt') {
        const key = item?.accountKey;
        const ts = item?.timestamp ?? item?.at ?? 0;
        const [minKey, minTs] = range.lower;
        const [maxKey, maxTs] = range.upper;
        return key >= minKey && key <= maxKey && ts >= minTs && ts <= maxTs;
      }
      if (indexName === 'byAccountScopeAt') {
        const key = item?.accountKey;
        const [minKey] = range.lower;
        const [maxKey] = range.upper;
        return key >= minKey && key <= maxKey;
      }
    }
    return true;
  };

  const IDBKeyRangeMock = {
    only: (value) => ({ kind: 'only', value }),
    bound: (lower, upper) => ({ kind: 'bound', lower, upper })
  };

  const indexedDBMock = {
    open: () => {
      const req = { result: null, error: null, onsuccess: null, onerror: null, onupgradeneeded: null };
      const db = {
        objectStoreNames: { contains: (name) => stores.has(name) },
        createObjectStore: (name, opts = {}) => {
          getStore(name);
          if (opts.keyPath) keyPaths.set(name, opts.keyPath);
          return { createIndex: () => {} };
        },
        close: () => {},
        transaction: () => {
          const tx = { oncomplete: null, onerror: null, onabort: null };
          let pending = 0;
          const finish = () => {
            setTimeout(() => {
              if (pending === 0) tx.oncomplete?.();
              else finish();
            }, 0);
          };
          const track = (fn) => {
            pending++;
            return makeReq(() => {
              try {
                return fn();
              } finally {
                pending--;
              }
            });
          };
          finish();
          tx.objectStore = (name) => {
            const map = getStore(name);
            const kp = keyPaths.get(name);
            return {
              get: (key) => track(() => map.get(key)),
              getAll: () => track(() => Array.from(map.values())),
              count: () => track(() => map.size),
              put: (val) => track(() => {
                const key = kp ? val?.[kp] : val?.id;
                map.set(key, structuredClone(val));
                return key;
              }),
              delete: (key) => track(() => {
                map.delete(key);
                return undefined;
              }),
              clear: () => track(() => {
                map.clear();
                return undefined;
              }),
              index: (indexName) => ({
                getAll: (range) => track(() => Array.from(map.values()).filter((item) => matchRange(item, indexName, range))),
                getAllKeys: (range) => track(() =>
                  Array.from(map.entries())
                    .filter(([, item]) => matchRange(item, indexName, range))
                    .map(([k]) => k)
                ),
                openCursor: () => {
                  const entries = Array.from(map.entries()).sort((a, b) => (a[1]?.at || 0) - (b[1]?.at || 0));
                  let idx = 0;
                  const cursorReq = { onsuccess: null, onerror: null };
                  const emit = () => {
                    queueMicrotask(() => {
                      if (idx >= entries.length) {
                        cursorReq.onsuccess?.({ target: { result: null } });
                        return;
                      }
                      const [key, value] = entries[idx];
                      cursorReq.onsuccess?.({
                        target: {
                          result: {
                            key,
                            value,
                            delete: () => map.delete(key),
                            continue: () => { idx++; emit(); }
                          }
                        }
                      });
                    });
                  };
                  emit();
                  return cursorReq;
                }
              })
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

  const chromeMock = {
    storage: {
      local: {
        get: async (keys) => {
          const out = {};
          for (const k of Array.isArray(keys) ? keys : [keys]) {
            if (localData.has(k)) out[k] = localData.get(k);
          }
          return out;
        },
        set: async (patch) => {
          for (const [k, v] of Object.entries(patch)) localData.set(k, v);
        },
        remove: async (keys) => {
          for (const k of Array.isArray(keys) ? keys : [keys]) localData.delete(k);
        }
      }
    }
  };

  return { stores, localData, IDBKeyRangeMock, indexedDBMock, chromeMock };
}

test('selectChartSnapshots excludes probes, failed scans, partial scans, and incomplete scans', () => {
  const snapshots = [
    { scanId: 's3', timestamp: 300, type: 'followers', status: 'verified_complete', isComplete: true, followersCount: 510 },
    { scanId: 'probe', timestamp: 250, type: 'followers_probe', followersCount: 505 },
    { scanId: 'partial-status', timestamp: 220, type: 'followers', status: 'partial', followersCount: 50 },
    { scanId: 'incomplete-flag', timestamp: 210, type: 'followers', status: 'complete', isComplete: false, followersCount: 40 },
    { scanId: 'failed', timestamp: 200, type: 'followers', status: 'failed', followersCount: 0 },
    { scanId: 's1', timestamp: 100, type: 'followers', status: 'complete', followersCount: 500 },
    { scanId: 's2', timestamp: 150, type: 'following', status: 'verified_complete', followingCount: 70 }
  ];

  assert.equal(isDiagnosticSnapshot(snapshots[1]), true);
  assert.equal(isDiagnosticSnapshot(snapshots[4]), true);
  assert.equal(isDiagnosticSnapshot(snapshots[2]), false);
  assert.equal(isChartSnapshot(snapshots[2]), false);
  assert.equal(isChartSnapshot(snapshots[3]), false);
  assert.equal(isChartSnapshot(snapshots[5]), true);

  const chartSnaps = selectChartSnapshots(snapshots);
  assert.deepEqual(chartSnaps.map((s) => s.scanId), ['s1', 's2', 's3']);
});

test('selectDiagnosticSnapshotsToPrune removes only oldest diagnostic rows and preserves real scans', () => {
  const snaps = [
    { scanId: 'real-old', timestamp: 1, type: 'followers', status: 'verified_complete' },
    { scanId: 'probe-1', timestamp: 10, type: 'followers_probe' },
    { scanId: 'failed-2', timestamp: 20, type: 'followers', status: 'failed' },
    { scanId: 'partial-real', timestamp: 25, type: 'followers', status: 'partial', isComplete: false },
    { scanId: 'probe-3', timestamp: 30, type: 'followers_probe' },
    { scanId: 'probe-4', timestamp: 40, type: 'followers_probe' }
  ];

  const toPrune = selectDiagnosticSnapshotsToPrune(snaps, 2);
  assert.deepEqual(toPrune, ['failed-2', 'probe-1']);
  assert.deepEqual(selectDiagnosticSnapshotsToPrune(snaps, 10), []);
});

test('IndexedDB diagnostic pruning keeps real scans and caps probes/failures per account', async (t) => {
  const env = createInMemoryEnv();
  const prevIDB = globalThis.indexedDB;
  const prevRange = globalThis.IDBKeyRange;
  const prevChrome = globalThis.chrome;
  globalThis.indexedDB = env.indexedDBMock;
  globalThis.IDBKeyRange = env.IDBKeyRangeMock;
  globalThis.chrome = env.chromeMock;
  t.after(() => {
    globalThis.indexedDB = prevIDB;
    globalThis.IDBKeyRange = prevRange;
    globalThis.chrome = prevChrome;
  });

  const db = await import('../shared/db.js?suite=prune');

  await db.upsertAccount('alice');
  await db.upsertAccount('bob');

  // Commit 1 real scan for alice
  await db.commitScanResult({
    accountKey: 'alice',
    scanType: 'followers',
    users: [{ restId: '1', username: 'fan1' }],
    expectedCount: 1,
    scanId: 'alice-real-1',
    now: 1000
  });

  // Insert 105 diagnostic probes for alice — auto-pruning should cap at MAX_DIAGNOSTIC_SNAPSHOTS
  for (let i = 1; i <= MAX_DIAGNOSTIC_SNAPSHOTS + 5; i++) {
    await db.appendDiagnosticSnapshot('alice', {
      scanId: `alice-probe-${i}`,
      type: 'followers_probe',
      timestamp: 2000 + i
    });
  }

  // Insert 3 diagnostic probes for bob — untouched by alice pruning
  for (let i = 1; i <= 3; i++) {
    await db.appendDiagnosticSnapshot('bob', {
      scanId: `bob-probe-${i}`,
      type: 'followers_probe',
      timestamp: 3000 + i
    });
  }

  const snapMap = env.stores.get('snapshots');
  const aliceSnaps = Array.from(snapMap.values()).filter((s) => s.accountKey === 'alice');
  const bobSnaps = Array.from(snapMap.values()).filter((s) => s.accountKey === 'bob');

  assert.ok(snapMap.has('alice-real-1'), 'real scan must never be pruned');
  assert.equal(aliceSnaps.filter(isDiagnosticSnapshot).length, MAX_DIAGNOSTIC_SNAPSHOTS);
  assert.equal(snapMap.has('alice-probe-1'), false, 'oldest alice probe must be pruned');
  assert.equal(snapMap.has(`alice-probe-${MAX_DIAGNOSTIC_SNAPSHOTS + 5}`), true, 'newest alice probe must remain');
  assert.equal(bobSnaps.length, 3, 'other accounts must remain untouched');

  // Manual global prune with lower cap
  const { deletedCount } = await db.pruneDiagnosticSnapshots(null, { maxDiagnostic: 2 });
  assert.equal(deletedCount, MAX_DIAGNOSTIC_SNAPSHOTS - 2 + 1);
  assert.ok(snapMap.has('alice-real-1'), 'real scan still preserved after manual prune');
  assert.equal(Array.from(snapMap.values()).filter((s) => s.accountKey === 'bob').length, 2);
});

test('importArchiveBundle supports safe Merge vs Replace and rejects malformed archives', async (t) => {
  const env = createInMemoryEnv();
  const prevIDB = globalThis.indexedDB;
  const prevRange = globalThis.IDBKeyRange;
  const prevChrome = globalThis.chrome;
  globalThis.indexedDB = env.indexedDBMock;
  globalThis.IDBKeyRange = env.IDBKeyRangeMock;
  globalThis.chrome = env.chromeMock;
  t.after(() => {
    globalThis.indexedDB = prevIDB;
    globalThis.IDBKeyRange = prevRange;
    globalThis.chrome = prevChrome;
  });

  const db = await import('../shared/db.js?suite=import');

  await assert.rejects(() => db.importArchiveBundle(null), /Unsupported backup format/);
  await assert.rejects(() => db.importArchiveBundle({ schemaVersion: 2, accounts: [] }), /Unsupported backup format/);
  await assert.rejects(() => db.importArchiveBundle({ schemaVersion: 3, accounts: 'bad' }), /Unsupported backup format/);

  await db.upsertAccount('existing');
  await env.chromeMock.storage.local.set({ currentUser: 'existing' });
  await db.commitScanResult({
    accountKey: 'existing',
    scanType: 'followers',
    users: [{ restId: '10', username: 'ten' }],
    expectedCount: 1,
    scanId: 'existing-s1',
    now: 1000
  });

  const singleBundle = {
    schemaVersion: 3,
    accounts: [db.createEmptyAccountRecord('imported')],
    profiles: [{ id: '20', username: 'twenty', name: 'Twenty' }],
    snapshots: [{ scanId: 'imp-s1', accountKey: 'imported', type: 'followers', status: 'complete', timestamp: 2000 }],
    events: [{ eventId: 'imported:2000:20:followed', accountKey: 'imported', targetId: '20', type: 'followed', at: 2000 }],
    captures: [{ captureId: 'cap-1', accountKey: 'imported', scope: 'feed', capturedAt: 2000 }]
  };

  // Merge must preserve existing account and currentUser
  const mergeResult = await db.importArchiveBundle(singleBundle, { replace: false });
  assert.equal(mergeResult.mode, 'merge');
  assert.equal(mergeResult.accountsImported, 1);
  assert.equal(mergeResult.eventsImported, 1);
  assert.equal(mergeResult.capturesImported, 1);
  assert.ok(env.stores.get('accounts').has('existing'));
  assert.ok(env.stores.get('accounts').has('imported'));
  assert.equal(env.localData.get('currentUser'), 'existing');

  // Replace must clear all stores and switch currentUser
  const replaceResult = await db.importArchiveBundle(singleBundle, { replace: true });
  assert.equal(replaceResult.mode, 'replace');
  assert.equal(env.stores.get('accounts').has('existing'), false);
  assert.equal(env.stores.get('accounts').has('imported'), true);
  assert.equal(env.localData.get('currentUser'), 'imported');

  // Export must round-trip cleanly
  const exported = await db.exportArchiveBundle('imported');
  assert.equal(exported.schemaVersion, 3);
  assert.equal(exported.accounts.length, 1);
  assert.equal(exported.snapshots.length, 1);
  assert.equal(exported.events.length, 1);
});

test('openImportModeDialog returns merge, replace, or null on cancel', async (t) => {
  const dlg = Object.assign(new EventTarget(), {
    returnValue: '',
    showModal() { this.open = true; },
    close(val) {
      this.open = false;
      if (val !== undefined) this.returnValue = val;
      this.dispatchEvent(new Event('close'));
    }
  });
  const summaryEl = { textContent: '' };
  const warningEl = { textContent: '' };
  const prevDoc = globalThis.document;
  globalThis.document = {
    getElementById: (id) => ({
      importModeDialog: dlg,
      importModeSummary: summaryEl,
      importModeWarning: warningEl
    }[id])
  };
  t.after(() => { globalThis.document = prevDoc; });

  const bundle = {
    schemaVersion: 3,
    accounts: [{ accountKey: 'alice' }],
    profiles: [{ id: '1' }, { id: '2' }],
    snapshots: [{ scanId: 's1' }]
  };

  const pMerge = openImportModeDialog({ fileName: 'b.json', bundle, existingAccountCount: 2 });
  assert.match(summaryEl.textContent, /@alice/);
  assert.match(warningEl.textContent, /2 existing local account/);
  dlg.close('merge');
  assert.equal(await pMerge, 'merge');

  const pReplace = openImportModeDialog({ fileName: 'b.json', bundle, existingAccountCount: 2 });
  dlg.close('replace');
  assert.equal(await pReplace, 'replace');

  const pCancel = openImportModeDialog({ fileName: 'b.json', bundle, existingAccountCount: 0 });
  dlg.close('');
  assert.equal(await pCancel, null);
});

test('computeScanDiff handles following scope, scoped slices, and repeat unfollow tracking', () => {
  const base = {
    accountKey: 'owner',
    username: 'owner',
    followerIds: ['1'],
    followingIds: ['1', '2'],
    verifiedFollowerIds: [],
    mutualFollowerIds: [],
    whitelistIds: [],
    activeUnfollowers: {},
    activeNewFollowers: {},
    refollowers: {},
    lastFollowersCheck: 100,
    lastFollowingCheck: 100
  };

  const followingOut = computeScanDiff({
    account: base,
    existingProfiles: {},
    incomingUsers: [{ restId: '1', username: 'u1' }, { restId: '3', username: 'u3' }],
    scanType: 'following',
    expectedCount: 2,
    now: 200,
    scanId: 'f1'
  });
  assert.deepEqual(followingOut.snapshot.delta.followingAdded, ['3']);
  assert.deepEqual(followingOut.snapshot.delta.followingRemoved, ['2']);
  assert.deepEqual(followingOut.account.notFollowingBackIds, ['3']);

  const verifiedOut = computeScanDiff({
    account: followingOut.account,
    existingProfiles: followingOut.profiles,
    incomingUsers: [{ restId: '1', username: 'u1', isBlueVerified: true }],
    scanType: 'verified_followers',
    expectedCount: 1,
    now: 300,
    scanId: 'vf1'
  });
  assert.deepEqual(verifiedOut.account.verifiedFollowerIds, ['1']);
  assert.equal(verifiedOut.account.followerIds.length, 1);

  const relostOut = computeScanDiff({
    account: verifiedOut.account,
    existingProfiles: verifiedOut.profiles,
    incomingUsers: [],
    scanType: 'followers',
    expectedCount: 0,
    now: 400,
    scanId: 'relost-1',
    priorLossIds: new Set(['1'])
  });
  assert.equal(relostOut.events[0].type, 'reunfollowed');
  assert.equal(relostOut.account.activeUnfollowers['1'].repeatUnfollow, true);
  assert.deepEqual(relostOut.snapshot.delta.relost, ['1']);
});

test('evaluatePreSaveFilter and reconcileUserProfile cover all modes and handle changes', () => {
  const user = {
    restId: '50',
    username: 'BlueUser',
    isBlueVerified: true,
    verified: true,
    defaultProfileImage: false,
    followersCount: 250,
    bio: 'Building tools'
  };

  assert.equal(evaluatePreSaveFilter(user, { verifiedMode: 'blue_only' }).pass, true);
  assert.equal(evaluatePreSaveFilter(user, { verifiedMode: 'non_verified' }).pass, false);
  assert.equal(evaluatePreSaveFilter(user, { minFollowers: 500 }).reason, 'below_min_followers');
  assert.equal(evaluatePreSaveFilter(user, { excludeBioKeywords: 'tools' }).reason, 'bio_keyword:tools');
  assert.equal(evaluatePreSaveFilter(user, { excludeBioKeywords: ['tools'] }, new Set(['handle:blueuser'])).pass, true);

  const { profile, renamedFrom } = reconcileUserProfile(
    { id: '50', restId: '50', username: 'old_blue', previousHandles: [] },
    user,
    5000
  );
  assert.equal(renamedFrom, 'old_blue');
  assert.deepEqual(profile.previousHandles, ['old_blue']);
  assert.equal(profile.profileUrl, 'https://x.com/blueuser');
});

test('evaluateScanQuality rejects zero-extraction and suspicious drops without baseline', () => {
  const emptyFail = evaluateScanQuality({ currentCount: 0, expectedCount: 25, previousCount: 25 });
  assert.equal(emptyFail.isValid, false);
  assert.equal(emptyFail.qualityStatus, 'failed');

  const dropFail = evaluateScanQuality({ currentCount: 10, expectedCount: null, previousCount: 500 });
  assert.equal(dropFail.isValid, false);
  assert.equal(dropFail.qualityStatus, 'failed');

  const unknownBaselineOk = evaluateScanQuality({ currentCount: 40, expectedCount: null, previousCount: 40 });
  assert.equal(unknownBaselineOk.isValid, true);
  assert.equal(unknownBaselineOk.qualityStatus, 'complete');
});

test('shared/utils formatting, validation, URL hardening, and CSV edge cases', () => {
  assert.equal(isValidHandle('@Valid_User15'), true);
  assert.equal(isValidHandle('too_long_username_16'), false);
  assert.equal(isValidHandle('bad-char!'), false);
  assert.equal(normalizeHandle('  @@Mixed_Case '), 'mixed_case');
  assert.equal(makeCanonicalId({ restId: ' 99 ', username: 'u' }), '99');
  assert.equal(parseLocalizedCount('1,234.5'), 1235);
  assert.equal(parseLocalizedCount('1.234,5'), 1235);
  assert.equal(parseLocalizedCount('not a count'), null);
  assert.equal(sanitizeAvatarUrl('https://pbs.twimg.com/a.jpg'), 'https://pbs.twimg.com/a.jpg');
  assert.equal(sanitizeExternalUrl('https://x.com/alice'), 'https://x.com/alice');
  assert.equal(sanitizeExternalUrl('javascript:alert(1)'), '');
  assert.equal(csvEscapeCell('+SUM(A1)'), "'+SUM(A1)");
  assert.equal(csvEscapeCell('line1\nline2'), '"line1\nline2"');
  assert.equal(formatSignedNumber(5), '+5');
  assert.equal(formatSignedNumber(-3), '-3');
  assert.equal(formatSignedNumber(null), 'N/A');
  assert.equal(formatBytes(512), '512 B');
  assert.equal(formatBytes(2048), '2.0 KB');
  assert.equal(formatBytes(2 * 1024 * 1024), '2.00 MB');
  assert.equal(formatRelativeTime(0), 'Never');
  assert.equal(formatRelativeTime(Date.now() - 10_000), 'Just now');
  assert.equal(formatDateTime(null), 'Unknown');
  assert.match(makeScanId('followers', 12345), /^followers-12345-[a-z0-9-]+$/i);

  const csv = buildCsv([{ a: '1', b: 'two' }], [{ key: 'a', header: 'A' }, { key: 'b', header: 'B' }]);
  assert.ok(csv.startsWith('\uFEFFA,B\r\n1,two\r\n'));

  const md = buildMarkdownReport({ accountHandle: 'alice', summary: { followersCount: 5, coverage: 1 } });
  assert.match(md, /\| Scan Coverage \| 100% \|/);
});

test('repository JS files pass syntax check, HTML references exist, and sidepanel avoids innerHTML', () => {
  const walkJs = (dir) => {
    const out = [];
    for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
      if (entry.name === 'node_modules' || entry.name === '.git' || entry.name === '.qodo') continue;
      const full = path.join(dir, entry.name);
      if (entry.isDirectory()) out.push(...walkJs(full));
      else if (/\.(mjs|js)$/.test(entry.name)) out.push(full);
    }
    return out;
  };

  const files = walkJs(ROOT_DIR);
  assert.ok(files.length >= 10);
  for (const file of files) {
    execFileSync(process.execPath, ['--check', file]);
  }

  // Ensure side panel code never assigns innerHTML
  const sidepanelFiles = files.filter((f) => f.includes(`${path.sep}sidepanel${path.sep}`));
  for (const file of sidepanelFiles) {
    const content = fs.readFileSync(file, 'utf8');
    assert.ok(!/\.innerHTML\s*=/.test(content), `unexpected innerHTML assignment in ${path.relative(ROOT_DIR, file)}`);
  }

  // Verify local CSS/JS references in sidepanel.html exist
  const html = fs.readFileSync(path.join(ROOT_DIR, 'sidepanel.html'), 'utf8');
  for (const m of html.matchAll(/(?:src|href)="([^"]+)"/g)) {
    const ref = m[1];
    if (/^(https?:|data:|#)/.test(ref)) continue;
    assert.ok(fs.existsSync(path.join(ROOT_DIR, ref)), `missing HTML asset: ${ref}`);
  }
  assert.ok(html.includes('id="importModeDialog"'), 'expected importModeDialog in sidepanel.html');
});

test('missing expectedCount NEVER corrupts baseline or emits false unfollows/refollows (496/515 regression)', () => {
  const baselineIds = Array.from({ length: 515 }, (_, i) => String(i + 1));
  const baselineAccount = {
    accountKey: 'rohit_dwivedi',
    username: 'rohit_dwivedi',
    followerIds: baselineIds,
    followingIds: [],
    verifiedFollowerIds: [],
    mutualFollowerIds: [],
    whitelistIds: [],
    activeUnfollowers: {},
    activeNewFollowers: {},
    refollowers: {},
    lastFollowersCount: 515,
    lastFollowersCheck: 1000,
    scanCount: 50
  };

  // Case 1: Scraper returns 496/515 (only 3.7% drop!) with expectedCount: null and partial: false
  const partialUsers496 = Array.from({ length: 496 }, (_, i) => ({ restId: String(i + 1), username: `u${i + 1}` }));
  const qDrop = evaluateScanQuality({
    currentCount: 496,
    expectedCount: null,
    previousCount: 515,
    partial: false
  });
  assert.equal(qDrop.qualityStatus, 'partial', 'even a small unverified drop must be demoted to partial');

  const diffDrop = computeScanDiff({
    account: baselineAccount,
    existingProfiles: {},
    incomingUsers: partialUsers496,
    scanType: 'followers',
    expectedCount: null,
    partial: false,
    requireExpectedCount: true,
    now: 2000,
    scanId: 'unverified-drop'
  });
  assert.equal(diffDrop.snapshot.isComplete, false);
  assert.equal(diffDrop.snapshot.status, 'partial');
  assert.equal(diffDrop.account.followerIds.length, 515, 'baseline must stay at 515');
  assert.equal(diffDrop.account.lastFollowersCount, 515, 'KPI count must stay at 515');
  assert.equal(diffDrop.events.length, 0, 'zero false unfollowed events emitted');
  assert.equal(Object.keys(diffDrop.account.activeUnfollowers).length, 0);

  // Case 2: Even when currentCount >= previousCount (515), missing expectedCount with requireExpectedCount: true refuses update
  const users515 = Array.from({ length: 515 }, (_, i) => ({ restId: String(i + 1), username: `u${i + 1}` }));
  const qUnverified = evaluateScanQuality({
    currentCount: 515,
    expectedCount: null,
    previousCount: 515,
    requireExpectedCount: true
  });
  assert.equal(qUnverified.qualityStatus, 'partial');

  const diffUnverified = computeScanDiff({
    account: baselineAccount,
    existingProfiles: {},
    incomingUsers: users515,
    scanType: 'followers',
    expectedCount: null,
    partial: false,
    requireExpectedCount: true,
    now: 3000,
    scanId: 'unverified-equal'
  });
  assert.equal(diffUnverified.snapshot.isComplete, false);
  assert.equal(diffUnverified.account.scanCount, 50, 'scanCount must not advance');

  // Case 3: With verified expectedCount === 515 and 515 collected, scan completes cleanly
  const diffVerified = computeScanDiff({
    account: baselineAccount,
    existingProfiles: {},
    incomingUsers: users515,
    scanType: 'followers',
    expectedCount: 515,
    partial: false,
    requireExpectedCount: true,
    now: 4000,
    scanId: 'verified-515'
  });
  assert.equal(diffVerified.snapshot.isComplete, true);
  assert.equal(diffVerified.snapshot.status, 'complete');
  assert.equal(diffVerified.account.followerIds.length, 515);
  assert.equal(diffVerified.account.scanCount, 51);

  // Case 4: Brand-new account with NO prior baseline can still establish initial baseline if expectedCount is null
  const emptyAcc = {
    accountKey: 'brand_new',
    username: 'brand_new',
    followerIds: [],
    followingIds: [],
    verifiedFollowerIds: [],
    mutualFollowerIds: [],
    whitelistIds: [],
    activeUnfollowers: {},
    activeNewFollowers: {},
    refollowers: {},
    scanCount: 0
  };
  const firstScan = computeScanDiff({
    account: emptyAcc,
    existingProfiles: {},
    incomingUsers: [{ restId: '1', username: 'first' }],
    scanType: 'followers',
    expectedCount: null,
    requireExpectedCount: true,
    now: 5000,
    scanId: 'first-no-exp'
  });
  assert.equal(firstScan.snapshot.isComplete, true);
  assert.equal(firstScan.account.followerIds.length, 1);
});

test('probeProfile waits for target scope count instead of stopping early when only following is present', async (t) => {
  const sessionStore = new Map();
  const localStore = new Map();
  let onMessage = null;
  let probeCalls = 0;
  let capturedExpectedCount = undefined;
  const onUpdatedListeners = new Set();
  const tabUrls = new Map();

  globalThis.chrome = {
    sidePanel: { setPanelBehavior: async () => {}, open: async () => {} },
    windows: { getLastFocused: async () => ({ id: 1 }) },
    alarms: { create: async () => {}, clear: async () => true, get: async () => null, onAlarm: { addListener: () => {} } },
    notifications: { create: async () => {}, onClicked: { addListener: () => {} } },
    scripting: { executeScript: async () => [] },
    runtime: {
      onInstalled: { addListener: () => {} },
      onStartup: { addListener: () => {} },
      onMessage: { addListener: (fn) => { onMessage = fn; } },
      getURL: (p) => p
    },
    tabs: {
      query: async () => [{ id: 1, url: 'https://x.com/home', status: 'complete' }],
      create: async ({ url }) => {
        tabUrls.set(2, url);
        return { id: 2, url, status: 'complete' };
      },
      get: async (id) => ({ id, url: tabUrls.get(id) || 'https://x.com/alice', status: 'complete' }),
      update: async (id, patch) => {
        if (patch?.url) {
          tabUrls.set(id, patch.url);
          setTimeout(() => {
            for (const fn of Array.from(onUpdatedListeners)) {
              fn(id, { status: 'loading' }, { id, url: patch.url, status: 'loading' });
              fn(id, { status: 'complete' }, { id, url: patch.url, status: 'complete' });
            }
          }, 0);
        }
        return { id, url: tabUrls.get(id) || 'https://x.com/alice', status: 'complete' };
      },
      remove: async () => {},
      sendMessage: async (_id, msg) => {
        if (msg.action === 'pingScraper') return { ok: true };
        if (msg.action === 'probeProfileDom') {
          probeCalls++;
          // First 2 attempts return only following (followers still null); 3rd returns both!
          if (probeCalls < 3) {
            return { followers: null, following: 74, source: 'dom' };
          }
          return { followers: 515, following: 74, source: 'graphql' };
        }
        if (msg.action === 'openProfileList') return { clicked: false };
        if (msg.action === 'runGuidedScan') {
          capturedExpectedCount = msg.config.expectedCount;
          return { ok: true, status: 'started' };
        }
        return { ok: true };
      },
      onRemoved: { addListener: () => {} },
      onUpdated: {
        addListener: (fn) => { onUpdatedListeners.add(fn); },
        removeListener: (fn) => { onUpdatedListeners.delete(fn); }
      }
    },
    storage: {
      session: {
        get: async (keys) => Object.fromEntries((Array.isArray(keys) ? keys : [keys]).map((k) => [k, sessionStore.get(k)])),
        set: async (obj) => Object.entries(obj).forEach(([k, v]) => sessionStore.set(k, v)),
        remove: async (k) => sessionStore.delete(k)
      },
      local: {
        get: async (keys) => Object.fromEntries((Array.isArray(keys) ? keys : [keys]).map((k) => [k, localStore.get(k)])),
        set: async (obj) => Object.entries(obj).forEach(([k, v]) => localStore.set(k, v)),
        remove: async (k) => localStore.delete(k)
      }
    }
  };
  const env = createInMemoryEnv();
  globalThis.indexedDB = env.indexedDBMock;
  globalThis.IDBKeyRange = env.IDBKeyRangeMock;
  t.after(() => {
    delete globalThis.chrome;
    delete globalThis.indexedDB;
    delete globalThis.IDBKeyRange;
  });

  await import('../background.js?suite=probe-wait');
  const dispatch = (msg) => new Promise((resolve) => onMessage(msg, {}, resolve));
  const res = await dispatch({ action: 'startScan', username: 'alice', scanType: 'followers' });
  assert.equal(res.status, 'scanning');
  assert.equal(probeCalls, 3, 'probeProfile must keep polling until followers count is resolved');
  assert.equal(capturedExpectedCount, 515, 'must wait for followers count before starting scan');
});

test('manifest.json version stays synced with APP_VERSION and renders in the sidepanel header', async () => {
  const manifest = JSON.parse(fs.readFileSync(path.join(ROOT_DIR, 'manifest.json'), 'utf8'));
  const { APP_VERSION } = await import('../shared/constants.js');
  const html = fs.readFileSync(path.join(ROOT_DIR, 'sidepanel.html'), 'utf8');

  assert.match(manifest.version, /^\d+\.\d+\.\d+$/, 'manifest version must be valid X.Y.Z semver');
  assert.equal(APP_VERSION, manifest.version, 'APP_VERSION must match manifest.json version');
  assert.match(
    html,
    /<div class="brand">[\s\S]*?<h1 class="brand-title">X Tracker<\/h1>[\s\S]*?id="appVersionBadge"/,
    'expected #appVersionBadge next to X Tracker title inside .brand'
  );
});
