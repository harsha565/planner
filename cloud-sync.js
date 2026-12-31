/*
 * Real-time Cloud Sync (Firebase Auth + Cloud Firestore) & PWA bridge
 * for Ambitious Planner 2027.
 *
 * Syncs per-record under users/{uid}/records/{docId}, matching the planner's
 * own snap() model so edits on phone and laptop merge cleanly in real time
 * without overwriting unrelated sections.
 */
(function () {
  'use strict';

  var WP = window.WP;
  if (!WP || !WP.store || !WP.app) {
    console.warn('[cloud-sync] Planner runtime not found.');
    return;
  }

  var S = WP.store;
  var A = WP.app;
  var h = A.h;

  var FIREBASE_VER = '11.1.0';
  var CFG_KEY = 'ambitiousPlanner.v2.fbConfig';
  var DEV_KEY = 'ambitiousPlanner.v2.deviceId';
  var META_KEY = 'ambitiousPlanner.v2.syncMeta';
  var OUTBOX_KEY = 'ambitiousPlanner.v2.outbox';
  var LAST_KEY = 'ambitiousPlanner.v2.lastSyncAt';

  // ---- persistent device identity & local sync metadata ----
  var deviceId = loadStr(DEV_KEY);
  if (!deviceId) {
    deviceId = 'd_' + Date.now().toString(36) + '_' + Math.random().toString(36).slice(2, 10);
    saveStr(DEV_KEY, deviceId);
  }

  var meta = loadJSON(META_KEY, {});       // { docId: updatedAtMs }
  var outbox = loadJSON(OUTBOX_KEY, {});   // { docId: { bucket, recId, data, deleted, pos, ts } }
  var lastSyncAt = Number(loadStr(LAST_KEY) || 0);

  // ---- runtime state ----
  var fb = null;             // loaded Firebase SDK functions
  var app = null;
  var auth = null;
  var db = null;
  var user = null;
  var unsubSnap = null;
  var applyingRemote = false;
  var syncingNow = false;
  var flushTimer = 0;
  var ready = false;
  var initialDone = false;
  var syncRunId = 0;
  var cloudCardEl = null;
  var authListeners = [];
  var lastSnap = snapshotState(S.get());

  function notifyAuth() {
    var ctx = { fb: fb, db: db, user: user };
    authListeners.forEach(function (fn) { try { fn(ctx); } catch (e) { console.error(e); } });
  }

  // UI state: 'unconfigured' | 'signed_out' | 'connecting' | 'syncing' | 'synced' | 'pending' | 'offline' | 'error'
  var status = {
    state: 'connecting',
    msg: 'Starting…',
    error: '',
    notice: '',
    noticeType: ''
  };

  function loadStr(k) { try { return localStorage.getItem(k); } catch (e) { return null; } }
  function saveStr(k, v) { try { if (v == null) localStorage.removeItem(k); else localStorage.setItem(k, String(v)); } catch (e) { } }
  function loadJSON(k, fallback) {
    try {
      var raw = localStorage.getItem(k);
      if (!raw) return fallback;
      var parsed = JSON.parse(raw);
      return parsed && typeof parsed === 'object' ? parsed : fallback;
    } catch (e) { return fallback; }
  }
  function saveMeta() { saveStr(META_KEY, JSON.stringify(meta)); }
  function saveOutbox() { saveStr(OUTBOX_KEY, JSON.stringify(outbox)); }

  // ---- Firebase config resolution ----
  function isValidConfig(c) {
    return !!(c && typeof c === 'object' && c.apiKey && c.projectId && c.authDomain);
  }
  function getSavedConfig() {
    var fromFile = window.WP_FIREBASE_CONFIG;
    if (isValidConfig(fromFile)) return { cfg: fromFile, source: 'file' };
    var fromLocal = loadJSON(CFG_KEY, null);
    if (isValidConfig(fromLocal)) return { cfg: fromLocal, source: 'local' };
    return null;
  }
  function parseConfigInput(raw) {
    raw = String(raw || '').trim();
    if (!raw) return null;
    try {
      var j = JSON.parse(raw);
      if (isValidConfig(j)) return j;
    } catch (e) { }
    // Forgiving extraction so users can paste the raw JS object straight from Firebase Console
    var keys = ['apiKey', 'authDomain', 'projectId', 'storageBucket', 'messagingSenderId', 'appId', 'measurementId'];
    var out = {};
    keys.forEach(function (k) {
      var re = new RegExp('["\']?' + k + '["\']?\\s*:\\s*["\']([^"\']+)["\']');
      var m = re.exec(raw);
      if (m) out[k] = m[1].trim();
    });
    return isValidConfig(out) ? out : null;
  }

  // ---- Doc ID encoding (safe for Firestore document IDs) ----
  function safeId(s) { return String(s).replace(/\//g, '_s_').replace(/__/g, '_u_').slice(0, 400); }
  function makeDocId(bucket, recId) { return bucket + '__' + safeId(recId); }

  // ---- State <-> Record map (mirrors WP.app snap() exactly) ----
  function snapshotState(s) {
    var map = {};
    function put(bucket, recId, data, pos) {
      var id = makeDocId(bucket, recId);
      var clean = data == null ? null : JSON.parse(JSON.stringify(data));
      map[id] = { bucket: bucket, recId: String(recId), data: clean, pos: pos == null ? 0 : pos, json: JSON.stringify(clean) };
    }
    put('profile', 'main', s.profile, 0);
    ['items', 'goals', 'habits'].forEach(function (k) {
      (s[k] || []).forEach(function (x, i) { if (x && x.id) put(k, x.id, x, i); });
    });
    ((s.focus && s.focus.sessions) || []).forEach(function (x, i) { if (x && x.id) put('focus_sessions', x.id, x, i); });
    if (s.focus && s.focus.active) put('focus_active', 'main', s.focus.active, 0);
    ['water', 'journal'].forEach(function (k) {
      Object.keys(s[k] || {}).forEach(function (d) { put(k, d, s[k][d], 0); });
    });
    var w = s.workout || {};
    ['exercises', 'plans', 'sessions'].forEach(function (k) {
      (w[k] || []).forEach(function (x, i) { if (x && x.id) put('w_' + k, x.id, x, i); });
    });
    ['week', 'dates', 'rests', 'timer'].forEach(function (k) {
      put('w_meta', k, w[k] == null ? (k === 'timer' ? null : {}) : w[k], 0);
    });
    return map;
  }

  function hasUserData(s) {
    if (!s) return false;
    return !!(
      (s.items && s.items.length) ||
      (s.goals && s.goals.length) ||
      (s.habits && s.habits.length) ||
      (s.focus && s.focus.sessions && s.focus.sessions.length) ||
      (s.water && Object.keys(s.water).length) ||
      (s.journal && Object.keys(s.journal).length) ||
      (s.workout && ((s.workout.plans && s.workout.plans.length) || (s.workout.sessions && s.workout.sessions.length) || (s.workout.exercises && s.workout.exercises.length))) ||
      (s.profile && s.profile.setup && s.profile.name)
    );
  }

  function upsertInList(list, item, pos) {
    var idx = -1;
    for (var i = 0; i < list.length; i++) if (list[i].id === item.id) { idx = i; break; }
    if (idx >= 0) list[idx] = item;
    else if (typeof pos === 'number' && pos >= 0 && pos <= list.length) list.splice(pos, 0, item);
    else list.push(item);
  }
  function removeFromList(list, id) {
    for (var i = list.length - 1; i >= 0; i--) if (list[i].id === id) list.splice(i, 1);
  }

  function applyRecordToState(s, rec) {
    var b = rec.bucket, id = rec.recId, del = !!rec.deleted || rec.data == null;
    if (b === 'profile') {
      if (!del && rec.data && typeof rec.data === 'object') s.profile = rec.data;
    } else if (b === 'items' || b === 'goals' || b === 'habits') {
      if (del) removeFromList(s[b], id);
      else upsertInList(s[b], rec.data, rec.pos);
    } else if (b === 'focus_sessions') {
      if (del) removeFromList(s.focus.sessions, id);
      else upsertInList(s.focus.sessions, rec.data, rec.pos);
    } else if (b === 'focus_active') {
      s.focus.active = del ? null : rec.data;
    } else if (b === 'water' || b === 'journal') {
      if (del) delete s[b][id];
      else s[b][id] = rec.data;
    } else if (b === 'w_exercises' || b === 'w_plans' || b === 'w_sessions') {
      var wk = b.slice(2);
      if (del) removeFromList(s.workout[wk], id);
      else upsertInList(s.workout[wk], rec.data, rec.pos);
    } else if (b === 'w_meta') {
      if (id === 'timer') s.workout.timer = del ? null : rec.data;
      else if (id === 'week' || id === 'dates' || id === 'rests') s.workout[id] = del ? {} : (rec.data || {});
    }
  }

  function sanitizeWithNormalize(s) {
    var norm = S.normalize(s);
    Object.keys(s).forEach(function (k) { delete s[k]; });
    Object.keys(norm).forEach(function (k) { s[k] = norm[k]; });
  }

  // ---- Wrap WP.store mutation methods so every change syncs ----
  var origChange = S.change.bind(S);
  var origImport = S.importText.bind(S);
  var origErase = S.erase.bind(S);

  function requestBackgroundSync() {
    try {
      if ('serviceWorker' in navigator && 'SyncManager' in window) {
        navigator.serviceWorker.ready.then(function (reg) {
          if (reg && reg.sync) return reg.sync.register('planner-sync');
        }).catch(function () { });
      }
    } catch (e) { }
  }

  function captureLocalDiff(prevSnap, nextSnap, opts) {
    var ts = Date.now(), changed = 0;
    Object.keys(nextSnap).forEach(function (id) {
      var n = nextSnap[id], p = prevSnap[id];
      if (!p || p.json !== n.json || p.pos !== n.pos) {
        outbox[id] = { bucket: n.bucket, recId: n.recId, data: n.data, deleted: n.data == null, pos: n.pos, ts: ts };
        meta[id] = ts;
        changed++;
      }
    });
    Object.keys(prevSnap).forEach(function (id) {
      if (!nextSnap[id]) {
        var p = prevSnap[id];
        outbox[id] = { bucket: p.bucket, recId: p.recId, data: null, deleted: true, pos: 0, ts: ts };
        meta[id] = ts;
        changed++;
      }
    });
    lastSnap = nextSnap;
    if (changed) {
      saveMeta();
      saveOutbox();
      if (!navigator.onLine) requestBackgroundSync();
      if (user) scheduleFlush(opts && opts.silent ? 750 : 220);
      else updateStatusUI();
    }
  }

  S.change = function (fn, opts) {
    if (applyingRemote) return origChange(fn, opts);
    var out = origChange(fn, opts);
    captureLocalDiff(lastSnap, snapshotState(S.get()), opts);
    return out;
  };

  S.importText = function (text) {
    var prev = lastSnap;
    var res = origImport(text);
    captureLocalDiff(prev, snapshotState(S.get()), { silent: false });
    return res;
  };

  S.erase = function () {
    var prev = lastSnap;
    var res = origErase();
    // If signed in, mark previous cloud records as deleted tombstones
    if (user) captureLocalDiff(prev, snapshotState(S.get()), { silent: false });
    else {
      lastSnap = snapshotState(S.get());
      outbox = {};
      meta = {};
      saveOutbox();
      saveMeta();
    }
    return res;
  };

  // ---- Dynamic Firebase SDK loader ----
  async function loadFirebaseSDK() {
    if (fb) return fb;
    var base = 'https://www.gstatic.com/firebasejs/' + FIREBASE_VER + '/';
    var mods = await Promise.all([
      import(base + 'firebase-app.js'),
      import(base + 'firebase-auth.js'),
      import(base + 'firebase-firestore.js')
    ]);
    fb = {
      initializeApp: mods[0].initializeApp,
      deleteApp: mods[0].deleteApp,
      getAuth: mods[1].getAuth,
      onAuthStateChanged: mods[1].onAuthStateChanged,
      signInWithEmailAndPassword: mods[1].signInWithEmailAndPassword,
      createUserWithEmailAndPassword: mods[1].createUserWithEmailAndPassword,
      sendPasswordResetEmail: mods[1].sendPasswordResetEmail,
      signOut: mods[1].signOut,
      initializeFirestore: mods[2].initializeFirestore,
      getFirestore: mods[2].getFirestore,
      persistentLocalCache: mods[2].persistentLocalCache,
      persistentMultipleTabManager: mods[2].persistentMultipleTabManager,
      memoryLocalCache: mods[2].memoryLocalCache,
      collection: mods[2].collection,
      doc: mods[2].doc,
      getDocs: mods[2].getDocs,
      onSnapshot: mods[2].onSnapshot,
      writeBatch: mods[2].writeBatch,
      serverTimestamp: mods[2].serverTimestamp
    };
    return fb;
  }

  function recordsCol(uid) {
    return fb.collection(db, 'users', uid, 'records');
  }

  function teardownListeners() {
    syncRunId++;
    if (unsubSnap) { try { unsubSnap(); } catch (e) { } unsubSnap = null; }
    initialDone = false;
  }

  // ---- Status helpers ----
  function pendingCount() { return Object.keys(outbox).length; }
  function setStatus(state, msg, err) {
    status.state = state;
    status.msg = msg || '';
    status.error = err || '';
    updateStatusUI();
  }
  function fmtSyncTime(ts) {
    if (!ts) return 'Not synced yet';
    var diff = Math.round((Date.now() - ts) / 1000);
    if (diff < 8) return 'Just now';
    if (diff < 60) return diff + 's ago';
    if (diff < 3600) return Math.round(diff / 60) + 'm ago';
    var d = new Date(ts);
    return WP.dates.fmtTime(d.getHours() * 60 + d.getMinutes(), A.profile().clock);
  }
  function pillText() {
    var p = pendingCount();
    if (status.state === 'unconfigured') return 'Cloud';
    if (status.state === 'signed_out') return 'Sign in';
    if (status.state === 'connecting') return 'Syncing';
    if (status.state === 'syncing') return 'Syncing';
    if (status.state === 'offline') return p ? p + ' saved' : 'Offline';
    if (status.state === 'pending') return p + ' queued';
    if (status.state === 'error') return 'Sync err';
    return 'Synced';
  }
  function friendlyAuthError(e) {
    var code = (e && e.code) || '';
    if (code === 'auth/invalid-email') return 'That email address does not look valid.';
    if (code === 'auth/missing-password') return 'Enter your password first.';
    if (code === 'auth/weak-password') return 'Use a password with at least 6 characters.';
    if (code === 'auth/email-already-in-use') return 'An account with this email already exists. Try signing in.';
    if (code === 'auth/invalid-credential' || code === 'auth/wrong-password' || code === 'auth/user-not-found') return 'Wrong email or password.';
    if (code === 'auth/too-many-requests') return 'Too many attempts. Wait a minute and try again.';
    if (code === 'auth/network-request-failed') return 'No internet connection right now.';
    if (code === 'auth/operation-not-allowed') return 'Enable Email/Password sign-in in Firebase Console -> Authentication -> Sign-in method.';
    return (e && e.message) ? e.message.replace(/^Firebase:\s*/i, '') : 'Could not connect to Firebase.';
  }

  // ---- Flushing local outbox -> Firestore ----
  function scheduleFlush(ms) {
    clearTimeout(flushTimer);
    flushTimer = setTimeout(function () { flushOutbox(); }, ms == null ? 250 : ms);
  }

  async function flushOutbox() {
    if (!user || !db || !fb) return;
    if (!navigator.onLine) {
      setStatus('offline', 'Offline — changes stay queued on this device.');
      return;
    }
    var keys = Object.keys(outbox);
    if (!keys.length) {
      if (initialDone) setStatus('synced', 'Synced ' + fmtSyncTime(lastSyncAt));
      return;
    }
    if (syncingNow) { scheduleFlush(400); return; }
    syncingNow = true;
    setStatus('syncing', 'Syncing ' + keys.length + (keys.length === 1 ? ' change…' : ' changes…'));

    // Snapshot the batch we are sending so concurrent edits stay in outbox
    var sent = {};
    var chunks = [];
    var col = recordsCol(user.uid);
    for (var i = 0; i < keys.length; i += 400) chunks.push(keys.slice(i, i + 400));

    try {
      for (var c = 0; c < chunks.length; c++) {
        var batch = fb.writeBatch(db);
        chunks[c].forEach(function (docId) {
          var entry = outbox[docId];
          if (!entry) return;
          sent[docId] = entry.ts;
          batch.set(fb.doc(col, docId), {
            bucket: entry.bucket,
            recId: entry.recId,
            data: entry.deleted ? null : entry.data,
            deleted: !!entry.deleted,
            pos: entry.pos || 0,
            updatedAt: entry.ts,
            updatedAtServer: fb.serverTimestamp(),
            deviceId: deviceId
          });
        });
        await batch.commit();
      }
      // Remove only entries that weren't modified again while committing
      Object.keys(sent).forEach(function (docId) {
        if (outbox[docId] && outbox[docId].ts === sent[docId]) delete outbox[docId];
      });
      saveOutbox();
      lastSyncAt = Date.now();
      saveStr(LAST_KEY, lastSyncAt);
      syncingNow = false;
      if (Object.keys(outbox).length) scheduleFlush(250);
      else setStatus('synced', 'Synced ' + fmtSyncTime(lastSyncAt));
    } catch (e) {
      syncingNow = false;
      if (!navigator.onLine || (e && /offline|unavailable|network/i.test(e.code + ' ' + e.message))) {
        setStatus('offline', 'Offline — will sync when back online.');
      } else {
        console.error('[cloud-sync] flush error:', e);
        setStatus('error', 'Sync error — check Firestore rules & connection.', (e && e.message) || 'Write failed');
      }
    }
  }

  // ---- Merge helpers ----
  function mergeJournalText(localText, remoteText) {
    if (!localText) return remoteText || '';
    if (!remoteText) return localText || '';
    if (localText === remoteText) return localText;
    return WP.parse.joinTexts('', localText, remoteText).slice(0, 50000);
  }

  function applyRemoteBatch(records) {
    if (!records.length) return false;
    var didChange = false;
    applyingRemote = true;
    try {
      origChange(function (s) {
        records.forEach(function (rec) {
          applyRecordToState(s, rec);
          didChange = true;
        });
        sanitizeWithNormalize(s);
      }, { silent: false });
    } finally {
      applyingRemote = false;
    }
    if (didChange) {
      lastSnap = snapshotState(S.get());
      // If a fresh device pulled an existing profile, skip the welcome screen automatically
      var welcomeEl = document.getElementById('welcome');
      if (welcomeEl && !welcomeEl.hidden && S.get().profile && S.get().profile.setup) {
        A.begin();
      }
    }
    return didChange;
  }

  // ---- Initial merge + realtime listener ----
  async function startSyncForUser(u) {
    teardownListeners();
    var myRun = syncRunId;
    user = u;
    notifyAuth();
    if (!u) {
      setStatus('signed_out', 'Sign in to sync across phone and laptop.');
      return;
    }

    setStatus('syncing', 'Connecting to cloud database…');
    try {
      var col = recordsCol(u.uid);
      var snap = await fb.getDocs(col);
      if (myRun !== syncRunId) return;
      var remoteMap = {};
      var remoteLiveCount = 0;
      snap.forEach(function (d) {
        var data = d.data();
        if (!data || !data.bucket || data.recId == null) return;
        remoteMap[d.id] = data;
        if (!data.deleted) remoteLiveCount++;
      });

      var localSnap = snapshotState(S.get());
      var localHasData = hasUserData(S.get());
      var ts = Date.now();
      var toApply = [];

      if (remoteLiveCount === 0 && localHasData) {
        // First time connecting laptop/device with existing data -> upload everything
        Object.keys(localSnap).forEach(function (docId) {
          var l = localSnap[docId];
          outbox[docId] = { bucket: l.bucket, recId: l.recId, data: l.data, deleted: l.data == null, pos: l.pos, ts: ts };
          meta[docId] = ts;
        });
        saveMeta();
        saveOutbox();
      } else {
        // Merge record-by-record
        Object.keys(remoteMap).forEach(function (docId) {
          var r = remoteMap[docId];
          var l = localSnap[docId];
          var pend = outbox[docId];
          var rTs = typeof r.updatedAt === 'number' ? r.updatedAt : 0;
          var lTs = meta[docId] || 0;

          if (pend) {
            if (r.bucket === 'journal' && !r.deleted && !pend.deleted && r.data && pend.data) {
              var merged = mergeJournalText(pend.data.text, r.data.text);
              if (merged !== r.data.text) {
                pend.data = { text: merged, mood: pend.data.mood || r.data.mood || null };
                pend.ts = Math.max(ts, rTs + 1);
                toApply.push({ bucket: 'journal', recId: r.recId, data: pend.data, deleted: false, pos: 0 });
                meta[docId] = pend.ts;
                return;
              }
            }
            if (pend.ts >= rTs) return; // local pending edit is newer
            delete outbox[docId];
          }

          if (r.deleted) {
            if (l && lTs <= rTs) {
              toApply.push({ bucket: r.bucket, recId: r.recId, data: null, deleted: true, pos: 0 });
              meta[docId] = rTs;
            }
            return;
          }

          var rJson = JSON.stringify(r.data);
          if (!l || l.json !== rJson || l.pos !== (r.pos || 0)) {
            if (!l || rTs >= lTs || !lTs) {
              toApply.push({ bucket: r.bucket, recId: r.recId, data: r.data, deleted: false, pos: r.pos || 0 });
              meta[docId] = rTs || ts;
            } else {
              // Local has a newer timestamp that wasn't in outbox -> push it
              outbox[docId] = { bucket: l.bucket, recId: l.recId, data: l.data, deleted: l.data == null, pos: l.pos, ts: lTs };
            }
          } else if (rTs > lTs) {
            meta[docId] = rTs;
          }
        });

        // Upload any local-only records that don't exist in cloud yet
        if (localHasData) {
          Object.keys(localSnap).forEach(function (docId) {
            if (remoteMap[docId] || outbox[docId]) return;
            var l = localSnap[docId];
            if (l.data == null) return;
            // Skip empty default metadata maps on a brand-new device
            if ((l.bucket === 'w_meta' && l.json === '{}') || (l.bucket === 'profile' && !l.data.setup)) return;
            outbox[docId] = { bucket: l.bucket, recId: l.recId, data: l.data, deleted: false, pos: l.pos, ts: meta[docId] || ts };
            meta[docId] = outbox[docId].ts;
          });
        }

        saveMeta();
        saveOutbox();
      }

      if (toApply.length) {
        // Keep ordered lists deterministic by sorting by pos before applying
        toApply.sort(function (a, b) { return (a.pos || 0) - (b.pos || 0); });
        applyRemoteBatch(toApply);
      } else {
        lastSnap = snapshotState(S.get());
      }

      // Attach live realtime listener
      unsubSnap = fb.onSnapshot(col, { includeMetadataChanges: false }, function (snapshot) {
        if (myRun !== syncRunId) return;
        var changes = snapshot.docChanges();
        if (!changes.length) return;
        var incoming = [];
        var touched = false;

        changes.forEach(function (ch) {
          if (ch.doc.metadata && ch.doc.metadata.hasPendingWrites) return;
          var d = ch.doc.data();
          var docId = ch.doc.id;
          if (!d || !d.bucket || d.recId == null) return;
          var rTs = typeof d.updatedAt === 'number' ? d.updatedAt : Date.now();
          if (d.deviceId === deviceId && !outbox[docId]) {
            if (rTs > (meta[docId] || 0)) { meta[docId] = rTs; touched = true; }
            return;
          }

          var pend = outbox[docId];
          if (pend) {
            if (d.bucket === 'journal' && !d.deleted && !pend.deleted && d.data && pend.data) {
              var merged = mergeJournalText(pend.data.text, d.data.text);
              if (merged !== d.data.text) {
                pend.data = { text: merged, mood: pend.data.mood || d.data.mood || null };
                pend.ts = Math.max(Date.now(), rTs + 1);
                incoming.push({ bucket: 'journal', recId: d.recId, data: pend.data, deleted: false, pos: 0 });
                meta[docId] = pend.ts;
                touched = true;
                scheduleFlush(400);
                return;
              }
            }
            if (pend.ts >= rTs) return;
            delete outbox[docId];
            saveOutbox();
          }

          var cur = lastSnap[docId];
          var rJson = JSON.stringify(d.deleted ? null : d.data);
          if (d.deleted) {
            if (cur) {
              incoming.push({ bucket: d.bucket, recId: d.recId, data: null, deleted: true, pos: 0 });
              meta[docId] = rTs;
              touched = true;
            }
          } else if (!cur || cur.json !== rJson || cur.pos !== (d.pos || 0)) {
            incoming.push({ bucket: d.bucket, recId: d.recId, data: d.data, deleted: false, pos: d.pos || 0 });
            meta[docId] = rTs;
            touched = true;
          }
        });

        if (touched) saveMeta();
        if (incoming.length) {
          incoming.sort(function (a, b) { return (a.pos || 0) - (b.pos || 0); });
          applyRemoteBatch(incoming);
          lastSyncAt = Date.now();
          saveStr(LAST_KEY, lastSyncAt);
          if (!pendingCount()) setStatus('synced', 'Live · updated ' + fmtSyncTime(lastSyncAt));
        }
      }, function (err) {
        if (!navigator.onLine) setStatus('offline', 'Offline — using local copy.');
        else {
          console.error('[cloud-sync] snapshot error:', err);
          setStatus('error', 'Live listener disconnected.', (err && err.message) || 'Listener error');
        }
      });

      initialDone = true;
      lastSyncAt = Date.now();
      saveStr(LAST_KEY, lastSyncAt);
      if (pendingCount()) await flushOutbox();
      else setStatus('synced', 'Live sync active');
    } catch (e) {
      if (myRun !== syncRunId) return;
      console.error('[cloud-sync] initial sync error:', e);
      if (!navigator.onLine || (e && /offline|unavailable|network/i.test(e.code + ' ' + e.message))) {
        setStatus('offline', 'Offline — local changes will sync when back online.');
      } else {
        setStatus('error', 'Could not sync yet. Check Firestore rules.', (e && e.message) || 'Sync failed');
      }
    }
  }

  // ---- Force push / pull helpers ----
  async function forcePushAll() {
    if (!user || !db) return;
    var snap = snapshotState(S.get());
    var ts = Date.now();
    // Mark any remote docs missing locally as deleted tombstones
    setStatus('syncing', 'Uploading this device to cloud…');
    try {
      var remoteSnap = await fb.getDocs(recordsCol(user.uid));
      remoteSnap.forEach(function (d) {
        var r = d.data();
        if (r && !r.deleted && !snap[d.id]) {
          outbox[d.id] = { bucket: r.bucket, recId: r.recId, data: null, deleted: true, pos: 0, ts: ts };
          meta[d.id] = ts;
        }
      });
    } catch (e) { }
    Object.keys(snap).forEach(function (docId) {
      var l = snap[docId];
      outbox[docId] = { bucket: l.bucket, recId: l.recId, data: l.data, deleted: l.data == null, pos: l.pos, ts: ts };
      meta[docId] = ts;
    });
    saveMeta();
    saveOutbox();
    await flushOutbox();
    A.toast('Uploaded this device to cloud.');
  }

  async function forcePullAll() {
    if (!user || !db) return;
    setStatus('syncing', 'Downloading from cloud…');
    try {
      var beforeText = S.exportText();
      var remoteSnap = await fb.getDocs(recordsCol(user.uid));
      var fresh = S.normalize({});
      var records = [];
      var newMeta = {};
      remoteSnap.forEach(function (d) {
        var r = d.data();
        if (!r || !r.bucket || r.recId == null) return;
        newMeta[d.id] = typeof r.updatedAt === 'number' ? r.updatedAt : Date.now();
        if (!r.deleted) records.push(r);
      });
      if (!records.length) {
        setStatus('synced', 'Cloud is empty — nothing downloaded.');
        A.toast('Cloud database is empty.');
        return;
      }
      records.sort(function (a, b) { return (a.pos || 0) - (b.pos || 0); });
      records.forEach(function (rec) { applyRecordToState(fresh, rec); });
      fresh.profile.setup = true;
      sanitizeWithNormalize(fresh);
      applyingRemote = true;
      try {
        origChange(function (s) {
          Object.keys(s).forEach(function (k) { delete s[k]; });
          Object.keys(fresh).forEach(function (k) { s[k] = fresh[k]; });
        }, { silent: false });
      } finally {
        applyingRemote = false;
      }
      lastSnap = snapshotState(S.get());
      outbox = {};
      meta = newMeta;
      saveOutbox();
      saveMeta();
      lastSyncAt = Date.now();
      saveStr(LAST_KEY, lastSyncAt);
      setStatus('synced', 'Downloaded latest from cloud');
      A.toast('Loaded latest planner from cloud.', function () {
        S.importText(beforeText);
      });
    } catch (e) {
      setStatus('error', 'Download failed.', (e && e.message) || 'Error');
      A.toast('Could not download from cloud.');
    }
  }

  // ---- Initialize Firebase ----
  async function initFirebase(overrideCfg) {
    teardownListeners();
    user = null;
    var found = overrideCfg ? { cfg: overrideCfg, source: 'local' } : getSavedConfig();
    if (!found) {
      ready = true;
      setStatus('unconfigured', 'Paste your Firebase config to enable real-time sync.');
      return;
    }

    setStatus('connecting', 'Connecting to Firebase…');
    try {
      await loadFirebaseSDK();
      if (app) {
        try { await fb.deleteApp(app); } catch (e) { }
      }
      app = fb.initializeApp(found.cfg, 'planner-cloud');
      auth = fb.getAuth(app);
      try {
        db = fb.initializeFirestore(app, {
          localCache: fb.persistentLocalCache({ tabManager: fb.persistentMultipleTabManager() })
        });
      } catch (e) {
        try {
          db = fb.getFirestore(app);
        } catch (e2) {
          db = fb.initializeFirestore(app, { localCache: fb.memoryLocalCache() });
        }
      }
      ready = true;
      fb.onAuthStateChanged(auth, function (u) {
        status.notice = '';
        startSyncForUser(u);
      });
    } catch (e) {
      ready = true;
      console.error('[cloud-sync] init error:', e);
      setStatus(navigator.onLine ? 'error' : 'offline',
        navigator.onLine ? 'Could not load Firebase SDK.' : 'Offline — changes are saved locally.',
        (e && e.message) || '');
    }
  }

  // ---- Auth actions ----
  async function signIn(email, password, isSignUp) {
    status.notice = ''; status.noticeType = '';
    if (!auth) {
      status.notice = 'Add your Firebase config first.'; status.noticeType = 'err';
      updateStatusUI(); return false;
    }
    try {
      setStatus('connecting', isSignUp ? 'Creating account…' : 'Signing in…');
      if (isSignUp) await fb.createUserWithEmailAndPassword(auth, email.trim(), password);
      else await fb.signInWithEmailAndPassword(auth, email.trim(), password);
      status.notice = '';
      return true;
    } catch (e) {
      status.notice = friendlyAuthError(e);
      status.noticeType = 'err';
      setStatus('signed_out', 'Sign in to sync across phone and laptop.');
      return false;
    }
  }

  async function resetPassword(email) {
    if (!auth) return;
    if (!email || !email.trim()) {
      status.notice = 'Type your email address first, then press Reset password.';
      status.noticeType = 'err';
      updateStatusUI();
      return;
    }
    try {
      await fb.sendPasswordResetEmail(auth, email.trim());
      status.notice = 'Password reset email sent to ' + email.trim() + '.';
      status.noticeType = 'ok';
      updateStatusUI();
    } catch (e) {
      status.notice = friendlyAuthError(e);
      status.noticeType = 'err';
      updateStatusUI();
    }
  }

  async function doSignOut() {
    teardownListeners();
    user = null;
    notifyAuth();
    if (auth) { try { await fb.signOut(auth); } catch (e) { } }
    setStatus('signed_out', 'Signed out. Data remains saved locally on this device.');
    A.toast('Signed out of cloud sync');
  }

  // ---- UI: Rail sync pill ----
  var pillEl = null;
  function isMobileLayout() {
    return window.innerWidth <= 760 || document.documentElement.classList.contains('phone');
  }
  function ensurePill() {
    var rail = document.getElementById('rail');
    if (!rail && !isMobileLayout()) return;
    if (!pillEl) {
      pillEl = h('button.sync-pill', {
        type: 'button',
        'data-state': status.state,
        title: 'Cloud Sync status',
        'aria-label': 'Cloud Sync',
        onclick: function () { openCloudSheet(); }
      }, h('i.sync-dot'), h('span', { text: pillText() }));
    }
    if (isMobileLayout()) {
      // Attach to body on mobile so position:fixed anchors to the top of the viewport, not the bottom #rail
      if (pillEl.parentNode !== document.body) {
        document.body.appendChild(pillEl);
      }
      return;
    }
    var settingsBtn = rail.querySelector('.rail-settings');
    if (pillEl.parentNode !== rail) {
      if (settingsBtn) rail.insertBefore(pillEl, settingsBtn);
      else rail.appendChild(pillEl);
    }
  }
  window.addEventListener('resize', ensurePill);

  function updatePill() {
    ensurePill();
    if (!pillEl) return;
    pillEl.setAttribute('data-state', status.state);
    var label = pillText();
    var span = pillEl.querySelector('span');
    if (span && span.textContent !== label) span.textContent = label;
    pillEl.title = status.msg || 'Cloud Sync';
  }

  // ---- UI: Shared Cloud Sync panel (rendered in Settings and in modal sheet) ----
  var draftEmail = '';
  var draftPass = '';
  var draftConfig = '';
  var sheetOpen = false;

  function buildCloudBody(inSheet) {
    var found = getSavedConfig();
    var savedCfgText = found ? JSON.stringify(found.cfg, null, 2) : '';
    var pCount = pendingCount();
    var detail = '';
    if (status.error) detail = status.error;
    else if (user && pCount) detail = pCount + ' pending';
    else if (user && lastSyncAt) detail = fmtSyncTime(lastSyncAt);

    var stateLabel = {
      unconfigured: 'Not configured',
      signed_out: 'Not signed in',
      connecting: 'Connecting…',
      syncing: 'Syncing…',
      synced: 'Synced',
      pending: 'Pending sync',
      offline: 'Offline',
      error: 'Needs attention'
    }[status.state] || 'Cloud Sync';

    var statusBar = h('div.cloud-status', { 'data-state': status.state },
      h('i.sync-dot'),
      h('b', { text: stateLabel }),
      h('span.dim', { text: user ? (user.email + (detail ? ' · ' + detail : '')) : (status.msg || detail) }));

    var configEditor = function (openByDefault) {
      var ta = h('textarea.field.cloud-config-box', {
        placeholder: '{\n  "apiKey": "...",\n  "authDomain": "...firebaseapp.com",\n  "projectId": "...",\n  "appId": "..."\n}',
        'aria-label': 'Firebase configuration',
        value: draftConfig || savedCfgText,
        oninput: function () { draftConfig = this.value; }
      });
      var saveBtn = h('button.btn.solid', {
        type: 'button',
        text: 'Save & connect',
        onclick: function () {
          var parsed = parseConfigInput(ta.value);
          if (!parsed) {
            status.notice = 'Could not read Firebase config. Make sure apiKey, authDomain, and projectId are included.';
            status.noticeType = 'err';
            refreshCloudUI();
            return;
          }
          saveStr(CFG_KEY, JSON.stringify(parsed));
          draftConfig = '';
          status.notice = 'Firebase config saved.';
          status.noticeType = 'ok';
          initFirebase(parsed);
          refreshCloudUI();
        }
      });
      var clearBtn = (!found || found.source === 'file') ? null : h('button.btn.ghost', {
        type: 'button',
        text: 'Clear saved config',
        onclick: function () {
          saveStr(CFG_KEY, null);
          draftConfig = '';
          status.notice = '';
          initFirebase();
          refreshCloudUI();
        }
      });
      var inner = h('div.cloud-form', null,
        h('p.help', { text: found && found.source === 'file'
          ? 'Loaded from firebase-config.js (pre-configured for every device).'
          : 'Paste the firebaseConfig object from Firebase Console -> Project settings -> Your apps.' }),
        ta,
        h('div.cloud-actions', null, saveBtn, clearBtn));
      if (openByDefault) return inner;
      return h('details.cloud-details', null, h('summary', { text: 'Firebase project config' }), inner);
    };

    var content;
    if (!found) {
      content = [
        statusBar,
        status.notice ? h('p.cloud-msg' + (status.noticeType ? '.' + status.noticeType : ''), { text: status.notice }) : null,
        configEditor(true)
      ];
    } else if (user) {
      content = [
        statusBar,
        h('p.help', { text: 'Every change syncs automatically in real time between your phone and laptop. Offline edits queue and upload as soon as you reconnect.' }),
        status.notice ? h('p.cloud-msg' + (status.noticeType ? '.' + status.noticeType : ''), { text: status.notice }) : null,
        h('div.cloud-actions', null,
          h('button.btn.solid', { type: 'button', text: 'Sync now', onclick: function () { if (pendingCount()) flushOutbox(); else startSyncForUser(user); } }),
          h('button.btn', { type: 'button', text: 'Upload device → cloud', onclick: forcePushAll }),
          h('button.btn', { type: 'button', text: 'Download cloud → device', onclick: forcePullAll }),
          h('span.grow'),
          h('button.btn.ghost.danger', { type: 'button', text: 'Sign out', onclick: doSignOut })),
        h('div.cloud-divider'),
        configEditor(false)
      ];
    } else {
      var emailI = h('input.field', {
        type: 'email', autocomplete: 'email', placeholder: 'you@example.com',
        'aria-label': 'Email', value: draftEmail,
        oninput: function () { draftEmail = this.value; }
      });
      var passI = h('input.field', {
        type: 'password', autocomplete: 'current-password', placeholder: 'Password (6+ chars)',
        'aria-label': 'Password', value: draftPass,
        oninput: function () { draftPass = this.value; }
      });
      var busy = false;
      function submitAuth(isSignUp) {
        if (busy) return;
        if (!emailI.value.trim() || !passI.value) {
          status.notice = 'Enter both your email and password.';
          status.noticeType = 'err';
          refreshCloudUI();
          return;
        }
        busy = true;
        signIn(emailI.value, passI.value, isSignUp).then(function (ok) {
          busy = false;
          if (ok) {
            draftPass = '';
            if (inSheet) A.closeSheet();
            A.toast(isSignUp ? 'Account created & syncing!' : 'Signed in & syncing!');
          }
          refreshCloudUI();
        });
      }
      content = [
        statusBar,
        h('p.help', { text: 'Sign in with the same email and password on your phone and laptop to keep everything synced in real time.' }),
        h('form.cloud-form', { onsubmit: function (e) { e.preventDefault(); submitAuth(false); } },
          h('div.cloud-fields', null,
            h('label', null, h('span', { text: 'Email' }), emailI),
            h('label', null, h('span', { text: 'Password' }), passI)),
          status.notice ? h('p.cloud-msg' + (status.noticeType ? '.' + status.noticeType : ''), { text: status.notice }) : null,
          h('div.cloud-actions', null,
            h('button.btn.solid', { type: 'submit', text: 'Sign in' }),
            h('button.btn', { type: 'button', text: 'Create account', onclick: function () { submitAuth(true); } }),
            h('button.btn.ghost', { type: 'button', text: 'Reset password', onclick: function () { resetPassword(emailI.value); } }))),
        h('div.cloud-divider'),
        configEditor(false)
      ];
    }

    return content;
  }

  function refreshCloudUI() {
    updatePill();
    var active = document.activeElement;
    // Refresh in-page Settings cloud card if visible (preserve focus when typing inside it)
    var card = cloudCardEl && cloudCardEl.isConnected ? cloudCardEl : document.querySelector('.cloud-card');
    if (card && A.ui.view === 'settings') {
      if (!card.contains(active)) A.patch(card, h('h2', { text: 'Cloud Sync (Firebase)' }), buildCloudBody(false));
      else {
        var bar = card.querySelector('.cloud-status');
        if (bar) {
          var stLabel = { unconfigured: 'Not configured', signed_out: 'Not signed in', connecting: 'Connecting…', syncing: 'Syncing…', synced: 'Synced', pending: 'Pending sync', offline: 'Offline', error: 'Needs attention' }[status.state] || 'Cloud Sync';
          bar.setAttribute('data-state', status.state);
          var b = bar.querySelector('b'); if (b) b.textContent = stLabel;
        }
      }
    }
    // Refresh modal sheet if open (preserve focus when typing inside it)
    var sheet = document.getElementById('sheet');
    if (sheetOpen && sheet && sheet.open && sheet._kind === 'cloud-sync') {
      var body = sheet.querySelector('.cloud-sheet-body');
      if (body && !body.contains(active)) A.patch(body, buildCloudBody(true));
      else if (body) {
        var sbar = body.querySelector('.cloud-status');
        if (sbar) {
          var sLabel = { unconfigured: 'Not configured', signed_out: 'Not signed in', connecting: 'Connecting…', syncing: 'Syncing…', synced: 'Synced', pending: 'Pending sync', offline: 'Offline', error: 'Needs attention' }[status.state] || 'Cloud Sync';
          sbar.setAttribute('data-state', status.state);
          var sb = sbar.querySelector('b'); if (sb) sb.textContent = sLabel;
        }
      }
    }
  }

  function updateStatusUI() {
    updatePill();
    refreshCloudUI();
  }

  function openCloudSheet() {
    sheetOpen = true;
    A.openSheet('Cloud Sync', function (box) {
      box.appendChild(h('div.cloud-sheet', null,
        h('div.head', null,
          h('h2', { text: 'Cloud Sync' }),
          h('button.icon-btn', { type: 'button', 'aria-label': 'Close', onclick: function () { sheetOpen = false; A.closeSheet(); } }, A.icon('x'))),
        h('div.cloud-sheet-body.cloud-form', null, buildCloudBody(true))));
    }, 'cloud-sync');
  }

  // ---- Hook Settings view to include the Cloud Sync card at the top ----
  var origSettingsRender = A.views.settings.render;
  A.views.settings.render = function (box) {
    var active = document.activeElement;
    if (cloudCardEl && cloudCardEl.isConnected && cloudCardEl.contains(active)) {
      return;
    }
    origSettingsRender(box);
    var grid = box.querySelector('.set-grid');
    if (!grid) return;
    if (!cloudCardEl) cloudCardEl = h('section.panel.glass.lens.cloud-card', { 'aria-label': 'Cloud Sync' });
    A.patch(cloudCardEl, h('h2', { text: 'Cloud Sync (Firebase)' }), buildCloudBody(false));
    if (cloudCardEl.parentNode !== grid || grid.firstChild !== cloudCardEl) {
      grid.insertBefore(cloudCardEl, grid.firstChild);
    }
    if (WP.glass && WP.glass.refresh) WP.glass.refresh();
  };

  // ---- Hook Welcome screen so a new phone can sign in immediately ----
  function injectWelcomeSignIn() {
    var w = document.getElementById('welcome');
    if (!w || w.hidden) return;
    var foot = w.querySelector('.welcome-foot');
    if (!foot || foot.querySelector('.cloud-welcome-link')) return;
    foot.insertBefore(
      h('button.btn.ghost.cloud-welcome-link', {
        type: 'button',
        text: 'Already syncing? Sign in',
        onclick: function () { openCloudSheet(); }
      }),
      foot.firstChild
    );
  }
  var origWelcome = WP.welcome;
  if (typeof origWelcome === 'function') {
    WP.welcome = function () {
      var res = origWelcome.apply(this, arguments);
      injectWelcomeSignIn();
      return res;
    };
  }

  function resumeSyncIfOnline() {
    if (!navigator.onLine) return;
    if (!fb || !auth || !db) {
      initFirebase();
      return;
    }
    if (user) {
      if (!initialDone || !unsubSnap) startSyncForUser(user);
      else if (pendingCount()) flushOutbox();
    } else {
      updateStatusUI();
    }
  }

  // ---- Connectivity & lifecycle hooks ----
  window.addEventListener('online', resumeSyncIfOnline);
  window.addEventListener('offline', function () {
    if (pendingCount()) requestBackgroundSync();
    if (user) setStatus('offline', 'Offline — changes stay saved locally and sync later.');
  });
  document.addEventListener('visibilitychange', function () {
    if (!document.hidden) resumeSyncIfOnline();
  });
  window.addEventListener('focus', resumeSyncIfOnline);
  window.addEventListener('pageshow', resumeSyncIfOnline);
  window.addEventListener('beforeunload', function () {
    if (pendingCount()) {
      saveOutbox();
      requestBackgroundSync();
    }
  });

  // ---- Track sheet close cleanly ----
  var sheetEl = document.getElementById('sheet');
  if (sheetEl) {
    sheetEl.addEventListener('close', function () { sheetOpen = false; });
  }

  // ---- Register Service Worker for installable PWA (HTTPS / localhost only) ----
  if ('serviceWorker' in navigator && (location.protocol === 'https:' || location.hostname === 'localhost' || location.hostname === '127.0.0.1')) {
    navigator.serviceWorker.addEventListener('message', function (ev) {
      if (ev && ev.data && ev.data.type === 'BACKGROUND_SYNC') {
        resumeSyncIfOnline();
      }
    });
    window.addEventListener('load', function () {
      navigator.serviceWorker.register('./sw.js').then(function (reg) {
        if (pendingCount() && reg && reg.sync) {
          reg.sync.register('planner-sync').catch(function () { });
        }
      }).catch(function (e) {
        console.warn('[cloud-sync] SW registration skipped:', e.message);
      });
    });
  }

  // ---- Boot ----
  ensurePill();
  injectWelcomeSignIn();
  initFirebase();

  WP.cloud = {
    open: openCloudSheet,
    syncNow: function () { if (user) return pendingCount() ? flushOutbox() : startSyncForUser(user); },
    pushAll: forcePushAll,
    pullAll: forcePullAll,
    signOut: doSignOut,
    status: function () { return status; },
    getCtx: function () { return { fb: fb, db: db, user: user }; },
    onAuth: function (fn) {
      authListeners.push(fn);
      try { fn({ fb: fb, db: db, user: user }); } catch (e) { }
      return function () { authListeners = authListeners.filter(function (x) { return x !== fn; }); };
    }
  };
})();
