/*
 * Daily Photos add-on for Ambitious Planner 2027 (Cloud Sync Edition).
 *
 * - Adds a "Photos" icon/view in the navigation rail (and shortcut key 8).
 * - Adds a quick camera icon button inside Journal and the Day sheet to jump
 *   straight to that day's photos.
 * - Compresses photos client-side (JPEG, <= ~550 KB) so they store cleanly in:
 *     1. IndexedDB locally (never hits the 5 MB localStorage limit!)
 *     2. Cloud Firestore at users/{uid}/photos/{photoId} (works on FREE Spark tier,
 *        no paid Firebase Storage required!) with real-time multi-device sync.
 */
(function () {
  'use strict';

  var WP = window.WP;
  if (!WP || !WP.app || !WP.dates) {
    console.warn('[photos] Planner runtime not found.');
    return;
  }

  var A = WP.app, D = WP.dates, h = A.h, icon = A.icon, ui = A.ui;

  var PHOTO_ICON = 'M4 8.5A2 2 0 0 1 6 6.5h2l1.2-2h5.6l1.2 2h2a2 2 0 0 1 2 2v9a2 2 0 0 1-2 2H6a2 2 0 0 1-2-2z M12 10.2a3.3 3.3 0 1 0 0 6.6a3.3 3.3 0 0 0 0-6.6z';
  var CAMERA_PLUS = 'M3.5 8.5A2 2 0 0 1 5.5 6.5h2l1.2-2h5.6l1.2 2h2a2 2 0 0 1 2 2v8.5a2 2 0 0 1-2 2h-12a2 2 0 0 1-2-2z M12 10a3 3 0 1 0 0 6a3 3 0 0 0 0-6z';
  var DOWNLOAD_ICON = 'M12 4v11 M7.5 11.5L12 16l4.5-4.5 M5 20h14';
  var TAGS = ['Result', 'Progress', 'Workout', 'Meal', 'Memory'];
  var MAX_DATAURL_CHARS = 760000; // ~560 KB binary — safely under Firestore's 1 MB doc limit

  var IDB_NAME = 'ambitiousPlannerPhotos';
  var IDB_STORE = 'photos';
  var idb = null;

  // In-memory cache of all photos keyed by id
  var photos = {};        // { id: { id, date, dataUrl, caption, tag, createdAt, updatedAt, deleted, pending, width, height } }
  var loadedIDB = false;
  var lbEl = null;
  var lbId = null;
  var lbList = [];
  var uploading = false;

  // Cloud sync context from cloud-sync.js
  var cloudCtx = { fb: null, db: null, user: null };
  var unsubPhotos = null;
  var photoSyncRun = 0;

  if (ui.photoDay === undefined) ui.photoDay = null;

  // ---- IndexedDB persistence ----
  function openIDB() {
    if (idb) return Promise.resolve(idb);
    return new Promise(function (resolve, reject) {
      if (!('indexedDB' in window)) { reject(new Error('No IndexedDB')); return; }
      var req = indexedDB.open(IDB_NAME, 1);
      req.onupgradeneeded = function (e) {
        var db = e.target.result;
        if (!db.objectStoreNames.contains(IDB_STORE)) {
          db.createObjectStore(IDB_STORE, { keyPath: 'id' });
        }
      };
      req.onsuccess = function (e) { idb = e.target.result; resolve(idb); };
      req.onerror = function () { reject(req.error || new Error('IndexedDB open failed')); };
    });
  }

  function idbPut(rec) {
    return openIDB().then(function (db) {
      return new Promise(function (resolve, reject) {
        var tx = db.transaction(IDB_STORE, 'readwrite');
        tx.objectStore(IDB_STORE).put(rec);
        tx.oncomplete = resolve;
        tx.onerror = function () { reject(tx.error); };
      });
    }).catch(function (e) { console.warn('[photos] idbPut error:', e); });
  }

  function idbLoadAll() {
    return openIDB().then(function (db) {
      return new Promise(function (resolve, reject) {
        var tx = db.transaction(IDB_STORE, 'readonly');
        var req = tx.objectStore(IDB_STORE).getAll();
        req.onsuccess = function () { resolve(req.result || []); };
        req.onerror = function () { reject(req.error); };
      });
    }).then(function (rows) {
      rows.forEach(function (r) { if (r && r.id) photos[r.id] = r; });
      loadedIDB = true;
      refreshIfVisible();
      updateQuickBadges();
      flushPendingPhotos();
    }).catch(function (e) {
      loadedIDB = true;
      console.warn('[photos] idbLoadAll error:', e);
    });
  }

  // ---- Helpers ----
  function uid() {
    return 'p_' + Date.now().toString(36) + '_' + Math.random().toString(36).slice(2, 8);
  }
  function currentDay() {
    return ui.photoDay || A.today();
  }
  function livePhotos() {
    return Object.keys(photos).map(function (k) { return photos[k]; }).filter(function (p) { return p && !p.deleted && p.dataUrl; });
  }
  function photosOn(date) {
    return livePhotos().filter(function (p) { return p.date === date; }).sort(function (a, b) { return (a.createdAt || 0) - (b.createdAt || 0); });
  }
  function countOn(date) {
    var n = 0;
    Object.keys(photos).forEach(function (k) { var p = photos[k]; if (p && !p.deleted && p.dataUrl && p.date === date) n++; });
    return n;
  }
  function daysWithPhotos() {
    var byDay = {};
    livePhotos().forEach(function (p) {
      (byDay[p.date] = byDay[p.date] || []).push(p);
    });
    return Object.keys(byDay).sort().reverse().map(function (d) {
      var list = byDay[d].sort(function (a, b) { return (a.createdAt || 0) - (b.createdAt || 0); });
      return { date: d, list: list };
    });
  }

  // ---- Client-side image compression ----
  function loadBitmap(file) {
    if (window.createImageBitmap) {
      return createImageBitmap(file, { imageOrientation: 'from-image' }).catch(function () {
        return loadImageEl(file);
      });
    }
    return loadImageEl(file);
  }
  function loadImageEl(file) {
    return new Promise(function (resolve, reject) {
      var url = URL.createObjectURL(file);
      var img = new Image();
      img.onload = function () { URL.revokeObjectURL(url); resolve(img); };
      img.onerror = function () { URL.revokeObjectURL(url); reject(new Error('Could not read image.')); };
      img.src = url;
    });
  }

  async function compressImage(file) {
    var bmp = await loadBitmap(file);
    var srcW = bmp.width || bmp.naturalWidth;
    var srcH = bmp.height || bmp.naturalHeight;
    if (!srcW || !srcH) throw new Error('Invalid image dimensions.');

    var attempts = [
      [1280, 0.78],
      [1100, 0.72],
      [960, 0.65],
      [800, 0.58],
      [680, 0.52]
    ];
    var canvas = document.createElement('canvas');
    var ctx = canvas.getContext('2d');
    var best = null;

    for (var i = 0; i < attempts.length; i++) {
      var maxSide = attempts[i][0], q = attempts[i][1];
      var scale = Math.min(1, maxSide / Math.max(srcW, srcH));
      var w = Math.max(1, Math.round(srcW * scale));
      var hgt = Math.max(1, Math.round(srcH * scale));
      canvas.width = w;
      canvas.height = hgt;
      ctx.fillStyle = '#000';
      ctx.fillRect(0, 0, w, hgt);
      ctx.drawImage(bmp, 0, 0, w, hgt);
      var dataUrl = canvas.toDataURL('image/jpeg', q);
      best = { dataUrl: dataUrl, width: w, height: hgt };
      if (dataUrl.length <= MAX_DATAURL_CHARS) break;
    }

    if (bmp.close) { try { bmp.close(); } catch (e) { } }
    if (!best || best.dataUrl.length > 960000) {
      throw new Error('That photo is too complex to compress for cloud sync.');
    }
    return best;
  }

  // ---- Firestore real-time sync (users/{uid}/photos/{photoId}) ----
  function photosCol() {
    return cloudCtx.fb.collection(cloudCtx.db, 'users', cloudCtx.user.uid, 'photos');
  }
  function canCloud() {
    return !!(cloudCtx.fb && cloudCtx.db && cloudCtx.user);
  }

  async function pushPhoto(rec) {
    if (!canCloud() || !navigator.onLine) return false;
    try {
      var batch = cloudCtx.fb.writeBatch(cloudCtx.db);
      var ref = cloudCtx.fb.doc(photosCol(), rec.id);
      batch.set(ref, {
        id: rec.id,
        date: rec.date,
        dataUrl: rec.deleted ? null : rec.dataUrl,
        caption: rec.caption || '',
        tag: rec.tag || '',
        width: rec.width || 0,
        height: rec.height || 0,
        createdAt: rec.createdAt || Date.now(),
        updatedAt: rec.updatedAt || Date.now(),
        deleted: !!rec.deleted,
        updatedAtServer: cloudCtx.fb.serverTimestamp()
      });
      await batch.commit();
      if (photos[rec.id] && photos[rec.id].updatedAt === rec.updatedAt) {
        photos[rec.id].pending = false;
        idbPut(photos[rec.id]);
        refreshIfVisible();
      }
      return true;
    } catch (e) {
      console.warn('[photos] pushPhoto error:', e);
      return false;
    }
  }

  async function flushPendingPhotos() {
    if (!canCloud() || !navigator.onLine) return;
    var pending = Object.keys(photos).map(function (k) { return photos[k]; }).filter(function (p) { return p && p.pending; });
    for (var i = 0; i < pending.length; i++) {
      await pushPhoto(pending[i]);
    }
  }

  function stopPhotoSync() {
    photoSyncRun++;
    if (unsubPhotos) { try { unsubPhotos(); } catch (e) { } unsubPhotos = null; }
  }

  function startPhotoSync() {
    stopPhotoSync();
    if (!canCloud()) return;
    var myRun = photoSyncRun;
    flushPendingPhotos();
    try {
      unsubPhotos = cloudCtx.fb.onSnapshot(photosCol(), function (snap) {
        if (myRun !== photoSyncRun) return;
        var changed = false;
        snap.docChanges().forEach(function (ch) {
          if (ch.doc.metadata && ch.doc.metadata.hasPendingWrites) return;
          var r = ch.doc.data();
          if (!r || !r.id) return;
          var local = photos[r.id];
          var rTs = typeof r.updatedAt === 'number' ? r.updatedAt : 0;
          var lTs = local ? (local.updatedAt || 0) : 0;
          if (local && local.pending && lTs >= rTs) return;
          if (!local || rTs > lTs || !!r.deleted !== !!local.deleted || (r.caption || '') !== (local.caption || '') || (r.tag || '') !== (local.tag || '')) {
            var merged = {
              id: r.id,
              date: r.date,
              dataUrl: r.deleted ? null : r.dataUrl,
              caption: r.caption || '',
              tag: r.tag || '',
              width: r.width || 0,
              height: r.height || 0,
              createdAt: r.createdAt || rTs,
              updatedAt: rTs,
              deleted: !!r.deleted,
              pending: false
            };
            photos[r.id] = merged;
            idbPut(merged);
            changed = true;
          }
        });
        if (changed) {
          refreshIfVisible();
          updateQuickBadges();
          if (lbEl && lbId && (!photos[lbId] || photos[lbId].deleted)) closeLightbox();
        }
      }, function (err) {
        console.warn('[photos] snapshot error:', err);
      });
    } catch (e) {
      console.warn('[photos] startPhotoSync error:', e);
    }
  }

  // ---- CRUD ----
  async function addFiles(fileList, date) {
    var files = Array.prototype.slice.call(fileList || []).filter(function (f) { return f && /^image\//i.test(f.type); });
    if (!files.length) { A.toast('Choose an image file.'); return; }
    uploading = true;
    refreshIfVisible();
    var added = 0, failed = 0;
    for (var i = 0; i < files.length; i++) {
      try {
        var c = await compressImage(files[i]);
        var now = Date.now() + i;
        var rec = {
          id: uid(),
          date: date,
          dataUrl: c.dataUrl,
          caption: '',
          tag: '',
          width: c.width,
          height: c.height,
          createdAt: now,
          updatedAt: now,
          deleted: false,
          pending: true
        };
        photos[rec.id] = rec;
        await idbPut(rec);
        pushPhoto(rec);
        added++;
      } catch (e) {
        failed++;
        console.warn('[photos] compress failed:', e);
      }
    }
    uploading = false;
    refreshIfVisible();
    updateQuickBadges();
    if (added) A.toast(added === 1 ? 'Photo added to ' + D.label(date, A.today()) : added + ' photos added');
    else if (failed) A.toast('Could not process that image.');
  }

  function updatePhoto(id, patch) {
    var p = photos[id];
    if (!p || p.deleted) return;
    if ('caption' in patch) p.caption = String(patch.caption || '').slice(0, 500);
    if ('tag' in patch) p.tag = String(patch.tag || '').slice(0, 40);
    p.updatedAt = Date.now();
    p.pending = true;
    idbPut(p);
    pushPhoto(p);
    refreshIfVisible();
  }

  function deletePhoto(id) {
    var p = photos[id];
    if (!p || p.deleted) return;
    var backup = Object.assign({}, p);
    p.deleted = true;
    p.dataUrl = null;
    p.updatedAt = Date.now();
    p.pending = true;
    idbPut(p);
    pushPhoto(p);
    closeLightbox();
    refreshIfVisible();
    updateQuickBadges();
    A.toast('Photo deleted', function () {
      backup.deleted = false;
      backup.updatedAt = Date.now();
      backup.pending = true;
      photos[backup.id] = backup;
      idbPut(backup);
      pushPhoto(backup);
      refreshIfVisible();
      updateQuickBadges();
    });
  }

  function pickFiles(date, useCamera) {
    var input = h('input', {
      type: 'file',
      accept: 'image/*',
      multiple: !useCamera,
      capture: useCamera ? 'environment' : null,
      hidden: true,
      onchange: function () {
        var files = input.files;
        input.remove();
        if (files && files.length) addFiles(files, date);
      }
    });
    document.body.appendChild(input);
    input.click();
  }

  function downloadPhoto(p) {
    if (!p || !p.dataUrl) return;
    var a = h('a', { href: p.dataUrl, download: 'planner-' + p.date + '-' + p.id + '.jpg' });
    document.body.appendChild(a);
    a.click();
    a.remove();
  }

  // ---- Lightbox viewer ----
  function closeLightbox() {
    if (lbEl) { lbEl.remove(); lbEl = null; }
    lbId = null;
    lbList = [];
  }

  function renderLightbox() {
    if (!lbId || !photos[lbId] || photos[lbId].deleted) { closeLightbox(); return; }
    var p = photos[lbId];
    var idx = lbList.indexOf(lbId);
    var hasPrev = idx > 0;
    var hasNext = idx >= 0 && idx < lbList.length - 1;

    var capInput = h('input.field', {
      type: 'text',
      value: p.caption || '',
      placeholder: 'Add a caption or result note…',
      'aria-label': 'Photo caption',
      maxlength: 500,
      dir: 'auto',
      onchange: function () { updatePhoto(p.id, { caption: this.value.trim() }); },
      onkeydown: function (e) { if (e.key === 'Enter') { e.preventDefault(); this.blur(); } e.stopPropagation(); }
    });

    var content = [
      h('div.photo-lb-top', null,
        h('b', { text: D.label(p.date, A.today(), { long: true }) }),
        p.pending ? h('span.dim', { text: '· Saving…' }) : null,
        h('span.grow'),
        h('button.icon-btn', { type: 'button', title: 'Download photo', 'aria-label': 'Download photo', onclick: function () { downloadPhoto(p); } }, icon(DOWNLOAD_ICON)),
        h('button.icon-btn', { type: 'button', title: 'Delete photo', 'aria-label': 'Delete photo', onclick: function () { deletePhoto(p.id); } }, icon('trash')),
        h('button.icon-btn', { type: 'button', title: 'Close', 'aria-label': 'Close', onclick: closeLightbox }, icon('x'))),
      h('div.photo-lb-stage', { onclick: function (e) { if (e.target === this) closeLightbox(); } },
        hasPrev ? h('button.icon-btn.photo-lb-arrow.prev', { type: 'button', 'aria-label': 'Previous photo', onclick: function () { lbId = lbList[idx - 1]; renderLightbox(); } }, icon('left')) : null,
        h('img', { src: p.dataUrl, alt: p.caption || ('Photo from ' + p.date) }),
        hasNext ? h('button.icon-btn.photo-lb-arrow.next', { type: 'button', 'aria-label': 'Next photo', onclick: function () { lbId = lbList[idx + 1]; renderLightbox(); } }, icon('right')) : null),
      h('div.photo-lb-foot', null,
        h('div.photo-lb-tags', { role: 'group', 'aria-label': 'Tag' }, TAGS.map(function (tg) {
          var on = p.tag === tg;
          return h('button.btn.small', {
            type: 'button',
            text: tg,
            'aria-pressed': String(on),
            onclick: function () { updatePhoto(p.id, { tag: on ? '' : tg }); renderLightbox(); }
          });
        })),
        h('div.photo-lb-row', null, capInput))
    ];

    if (!lbEl) {
      lbEl = h('div.photo-lightbox', { role: 'dialog', 'aria-modal': 'true', 'aria-label': 'Photo viewer' });
      document.body.appendChild(lbEl);
    }
    A.patch(lbEl, content);
  }

  function openLightbox(id, list) {
    lbId = id;
    lbList = list.map(function (x) { return x.id; });
    renderLightbox();
  }

  // ---- Photos View ----
  function refreshIfVisible() {
    if (ui.view === 'photos') A.render();
    else updateQuickBadges();
  }

  function openPhotosForDay(date) {
    ui.photoDay = date >= A.today() ? (date === A.today() ? null : date) : date;
    A.closeSheet();
    A.go('photos');
  }

  A.views.photos = {
    render: function (box) {
      var t = A.today(), day = currentDay(), list = photosOn(day), days = daysWithPhotos(), total = livePhotos().length;
      function goDay(d) { ui.photoDay = d === t ? null : d; A.render(); }
      var head = D.label(day, t, { long: true }) + (day === t || Math.abs(D.diffDays(day, t)) === 1 ? ', ' + D.label(day, null, { plain: true }).replace(/^\w+, /, '') : '');

      var mainPanel = h('section.panel.glass.lens.tall.photos-drop', {
        'aria-label': 'Photos for ' + head,
        ondragover: function (e) { e.preventDefault(); this.classList.add('drag-over'); },
        ondragleave: function (e) { if (!this.contains(e.relatedTarget)) this.classList.remove('drag-over'); },
        ondrop: function (e) {
          e.preventDefault();
          this.classList.remove('drag-over');
          if (e.dataTransfer && e.dataTransfer.files && e.dataTransfer.files.length) addFiles(e.dataTransfer.files, day);
        }
      },
        h('div.photos-nav', null,
          h('button.icon-btn', { type: 'button', 'aria-label': 'Day before', onclick: function () { goDay(D.addDays(day, -1)); } }, icon('left')),
          h('h2', null, A.dayButton({ fk: 'ph-date', date: day, text: head, title: 'Go to a day', pick: function (d) { if (d) goDay(d); } })),
          h('button.icon-btn', { type: 'button', 'aria-label': 'Day after', onclick: function () { goDay(D.addDays(day, 1)); } }, icon('right')),
          h('span.grow'),
          day !== t ? h('button.btn.small', { type: 'button', text: 'Today', onclick: function () { goDay(t); } }) : null,
          h('button.btn.small.photo-camera-btn', { type: 'button', onclick: function () { pickFiles(day, true); } }, icon(CAMERA_PLUS), 'Camera'),
          h('button.btn.small.solid', { type: 'button', disabled: uploading, onclick: function () { pickFiles(day, false); } }, icon('plus'), uploading ? 'Saving…' : 'Add photos')),
        list.length ? h('div.photos-grid.scroll', null, list.map(function (p) {
          return h('button.photo-tile', {
            type: 'button',
            key: 'pt-' + p.id,
            onclick: function () { openLightbox(p.id, list); }
          },
            h('div.photo-tile-img', null,
              h('img', { src: p.dataUrl, alt: p.caption || ('Photo from ' + p.date), loading: 'lazy' }),
              p.pending ? h('i.photo-pending', { title: 'Waiting to sync' }) : null,
              p.tag ? h('span.photo-tag-pill', { text: p.tag }) : null),
            h('div.photo-tile-meta', null,
              h('span.photo-tile-cap' + (p.caption ? '' : '.empty'), { text: p.caption || 'Tap to add a note', dir: 'auto' })));
        })) : h('div.photo-empty', null,
          icon(PHOTO_ICON),
          h('p', { text: loadedIDB ? 'No photos for this day yet. Add a result, progress shot, meal, or memory — syncs live to your phone and laptop.' : 'Loading photos…' }),
          h('div.photo-upload-row', null,
            h('button.btn.photo-camera-btn', { type: 'button', onclick: function () { pickFiles(day, true); } }, icon(CAMERA_PLUS), 'Take photo'),
            h('button.btn.solid', { type: 'button', onclick: function () { pickFiles(day, false); } }, icon('plus'), 'Choose photos'))));

      var sidePanel = h('section.panel.glass.lens.past', { 'aria-label': 'Days with photos' },
        h('div.head', null, h('h2', { text: 'Recent days' }), h('span.meta', { text: total ? total + (total === 1 ? ' photo' : ' photos') : '' })),
        days.length ? h('div.photo-days.scroll', null, days.slice(0, 90).map(function (grp) {
          return h('button.photo-day-row' + (grp.date === day ? '.cur' : ''), {
            type: 'button',
            key: 'pd-' + grp.date,
            onclick: function () { goDay(grp.date); }
          },
            h('div.photo-day-thumbs', null, grp.list.slice(0, 2).map(function (p) {
              return h('img', { src: p.dataUrl, alt: '', loading: 'lazy' });
            })),
            h('div.photo-day-info', null,
              h('b', { text: D.label(grp.date, t) }),
              h('span', { text: grp.list.length + (grp.list.length === 1 ? ' photo' : ' photos') })));
        })) : h('div.empty', null, h('p', { text: 'Days where you add photos will appear here.' })));

      A.patch(box, h('div.pageview.photosview', null,
        h('div.bar', null, h('h1.title.fadein', { text: 'Photos' })),
        h('div.two', null, mainPanel, sidePanel)));
    },
    escape: function () { if (lbEl) closeLightbox(); }
  };

  // ---- Add "Photos" tab icon to navigation rail ----
  function ensureNavButton() {
    var railMain = document.querySelector('#rail .rail-main');
    if (!railMain || railMain.querySelector('button[data-view="photos"]')) return;
    var btn = h('button', {
      type: 'button',
      'data-view': 'photos',
      title: 'Photos (8)',
      onclick: function () { A.go('photos'); }
    }, icon(PHOTO_ICON), h('span', { text: 'Photos' }));
    railMain.appendChild(btn);
  }

  // Shortcut key "8" jumps to Photos (when not typing)
  document.addEventListener('keydown', function (e) {
    if (lbEl) {
      if (e.key === 'Escape') { e.preventDefault(); e.stopPropagation(); closeLightbox(); }
      else if (e.key === 'ArrowLeft' && lbList.indexOf(lbId) > 0) { lbId = lbList[lbList.indexOf(lbId) - 1]; renderLightbox(); }
      else if (e.key === 'ArrowRight' && lbList.indexOf(lbId) < lbList.length - 1) { lbId = lbList[lbList.indexOf(lbId) + 1]; renderLightbox(); }
      return;
    }
    var tag = e.target && e.target.nodeName;
    if (tag === 'INPUT' || tag === 'TEXTAREA' || tag === 'SELECT' || (e.target && e.target.isContentEditable)) return;
    if (e.ctrlKey || e.metaKey || e.altKey || e.isComposing) return;
    var sheet = document.getElementById('sheet');
    if (sheet && sheet.open) return;
    if (e.key === '8') A.go('photos', { quiet: true });
  }, true);

  // ---- Quick camera button inside Journal view ----
  function makeQuickBtn(date, fk) {
    var n = countOn(date);
    return h('button.icon-btn.photo-quick-btn', {
      type: 'button',
      'data-fk': fk,
      'data-photo-day': date,
      title: n ? n + (n === 1 ? ' photo' : ' photos') + ' for this day' : 'Add photos for this day',
      'aria-label': n ? 'Open ' + n + ' photos for this day' : 'Add photos for this day',
      onclick: function () { openPhotosForDay(date); }
    }, icon(PHOTO_ICON), n ? h('span.photo-badge', { text: String(n) }) : null);
  }

  function updateQuickBadges() {
    Array.prototype.forEach.call(document.querySelectorAll('.photo-quick-btn[data-photo-day]'), function (btn) {
      var d = btn.getAttribute('data-photo-day');
      var n = countOn(d);
      var badge = btn.querySelector('.photo-badge');
      if (n && !badge) btn.appendChild(h('span.photo-badge', { text: String(n) }));
      else if (n && badge) badge.textContent = String(n);
      else if (!n && badge) badge.remove();
      btn.title = n ? n + (n === 1 ? ' photo' : ' photos') + ' for this day' : 'Add photos for this day';
    });
  }

  var origJournalRender = A.views.journal.render;
  A.views.journal.render = function (box) {
    origJournalRender(box);
    var nav = box.querySelector('.jnav');
    var ta = box.querySelector('[data-fk="j-text"]');
    if (!nav || !ta) return;
    var day = ta.getAttribute('data-day');
    var old = nav.querySelector('.photo-quick-btn');
    if (old && old.getAttribute('data-photo-day') === day) { updateQuickBadges(); return; }
    if (old) old.remove();
    var pick = nav.querySelector('[data-fk="j-pick"]');
    nav.insertBefore(makeQuickBtn(day, 'j-photos'), pick || null);
  };

  // ---- Quick camera button inside Open Day sheet ----
  var origOpenDay = A.openDay;
  A.openDay = function (date) {
    origOpenDay(date);
    setTimeout(function () {
      var head = document.querySelector('#sheet .daysheet .head');
      if (!head) return;
      var old = head.querySelector('.photo-quick-btn');
      if (old) old.remove();
      var closeBtn = head.querySelector('[data-fk="day-close"]');
      head.insertBefore(makeQuickBtn(date, 'day-photos'), closeBtn || null);
    }, 0);
  };

  // ---- Re-flush pending photos when connectivity returns ----
  window.addEventListener('online', function () { flushPendingPhotos(); });

  // ---- Boot ----
  ensureNavButton();
  idbLoadAll();
  if (WP.cloud && WP.cloud.onAuth) {
    WP.cloud.onAuth(function (ctx) {
      cloudCtx = ctx || { fb: null, db: null, user: null };
      if (cloudCtx.user && cloudCtx.db && cloudCtx.fb) startPhotoSync();
      else stopPhotoSync();
    });
  }

  WP.photos = {
    openDay: openPhotosForDay,
    countOn: countOn,
    addFiles: addFiles
  };
})();
