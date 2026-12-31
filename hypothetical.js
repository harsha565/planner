/*
 * Today's Hypothetical Question add-on.
 * Reads ./questions.txt (100 questions), serves one question per day under
 * the "Type your day in one sentence" box, tracks completion (1..100), shows
 * a "Completed" state once all 100 are done, and syncs progress via Firestore.
 */
(function () {
  'use strict';

  var WP = window.WP;
  if (!WP || !WP.app || !WP.dates) {
    console.warn('[hypothetical] Planner runtime not found.');
    return;
  }

  var A = WP.app, D = WP.dates, h = A.h, icon = A.icon, ui = A.ui;
  var LS_KEY = 'ambitiousPlanner.v2.hypothetical';
  var DOC_ID = 'hypothetical__main';

  var questions = [];
  var loaded = false;
  var loadFailed = false;
  var answering = false;
  var draftAns = '';

  var cloudCtx = { fb: null, db: null, user: null };
  var unsub = null;
  var syncRun = 0;

  var state = loadLocal();

  function loadLocal() {
    try {
      var raw = localStorage.getItem(LS_KEY);
      if (raw) {
        var parsed = JSON.parse(raw);
        if (parsed && typeof parsed === 'object') {
          return {
            completed: parsed.completed && typeof parsed.completed === 'object' ? parsed.completed : {},
            assigned: parsed.assigned && typeof parsed.assigned === 'object' ? parsed.assigned : {},
            updatedAt: Number(parsed.updatedAt) || 0
          };
        }
      }
    } catch (e) { }
    return { completed: {}, assigned: {}, updatedAt: 0 };
  }

  function saveLocal() {
    try { localStorage.setItem(LS_KEY, JSON.stringify(state)); } catch (e) { }
  }

  // ---- Parse questions.txt ----
  function parseQuestions(text) {
    var out = [];
    String(text || '').split(/\r?\n/).forEach(function (line) {
      var m = /^(\d+)\.\s+(.+)$/.exec(line.trim());
      if (m) out.push({ num: parseInt(m[1], 10), text: m[2].trim() });
    });
    return out;
  }

  function loadQuestions() {
    return fetch('./questions.txt')
      .then(function (r) {
        if (!r.ok) throw new Error('HTTP ' + r.status);
        return r.text();
      })
      .then(function (txt) {
        questions = parseQuestions(txt);
        loaded = true;
        loadFailed = !questions.length;
        refreshToday();
      })
      .catch(function (e) {
        console.warn('[hypothetical] Could not load questions.txt:', e);
        loaded = true;
        loadFailed = true;
        refreshToday();
      });
  }

  // ---- Progress logic ----
  function totalCount() {
    return questions.length || 100;
  }

  function completedCount() {
    var n = 0, total = totalCount();
    for (var i = 1; i <= total; i++) {
      if (state.completed[String(i)]) n++;
    }
    return n;
  }

  function isAllCompleted() {
    return totalCount() > 0 && completedCount() >= totalCount();
  }

  function pickQuestionForDay(day) {
    if (!questions.length || isAllCompleted()) return null;
    var existing = state.assigned[day];
    if (existing) {
      var found = questions.filter(function (q) { return q.num === existing; })[0];
      if (found) return found;
    }
    // Pick the next unanswered question in order (1..100)
    for (var i = 0; i < questions.length; i++) {
      var q = questions[i];
      if (!state.completed[String(q.num)]) {
        state.assigned[day] = q.num;
        state.updatedAt = Date.now();
        saveLocal();
        pushCloud();
        return q;
      }
    }
    return null;
  }

  function toggleComplete(qNum, day, answerText) {
    var k = String(qNum);
    if (state.completed[k]) {
      delete state.completed[k];
      answering = false;
    } else {
      state.completed[k] = {
        date: day,
        answer: (answerText || '').trim().slice(0, 1000),
        at: Date.now()
      };
      answering = false;
      draftAns = '';
    }
    state.updatedAt = Date.now();
    saveLocal();
    pushCloud();
    refreshToday();
  }

  function saveAnswerOnly(qNum, day, answerText) {
    var k = String(qNum);
    var ans = (answerText || '').trim().slice(0, 1000);
    state.completed[k] = {
      date: (state.completed[k] && state.completed[k].date) || day,
      answer: ans,
      at: Date.now()
    };
    state.updatedAt = Date.now();
    answering = false;
    draftAns = '';
    saveLocal();
    pushCloud();
    refreshToday();
    A.toast(completedCount() >= totalCount() ? 'All 100 hypothetical questions completed!' : 'Answer saved');
  }

  function nextQuestionEarly(day) {
    if (!questions.length || isAllCompleted()) return;
    for (var i = 0; i < questions.length; i++) {
      var q = questions[i];
      if (!state.completed[String(q.num)] && state.assigned[day] !== q.num) {
        state.assigned[day] = q.num;
        state.updatedAt = Date.now();
        answering = false;
        draftAns = '';
        saveLocal();
        pushCloud();
        refreshToday();
        return;
      }
    }
  }

  // ---- Firestore sync (reuses users/{uid}/records/hypothetical__main) ----
  function canCloud() {
    return !!(cloudCtx.fb && cloudCtx.db && cloudCtx.user);
  }

  function docRef() {
    return cloudCtx.fb.doc(cloudCtx.fb.collection(cloudCtx.db, 'users', cloudCtx.user.uid, 'records'), DOC_ID);
  }

  async function pushCloud() {
    if (!canCloud() || !navigator.onLine) return;
    try {
      var batch = cloudCtx.fb.writeBatch(cloudCtx.db);
      batch.set(docRef(), {
        bucket: 'hypothetical',
        recId: 'main',
        data: state,
        deleted: false,
        pos: 0,
        updatedAt: state.updatedAt || Date.now(),
        updatedAtServer: cloudCtx.fb.serverTimestamp()
      });
      await batch.commit();
    } catch (e) {
      console.warn('[hypothetical] push error:', e);
    }
  }

  function mergeStates(local, remote) {
    if (!remote || typeof remote !== 'object') return local;
    var mergedCompleted = {};
    var lComp = local.completed || {};
    var rComp = remote.completed || {};
    Object.keys(lComp).forEach(function (k) { mergedCompleted[k] = lComp[k]; });
    Object.keys(rComp).forEach(function (k) {
      if (!mergedCompleted[k] || (rComp[k].at || 0) > (mergedCompleted[k].at || 0)) {
        mergedCompleted[k] = rComp[k];
      }
    });
    var mergedAssigned = Object.assign({}, remote.assigned || {}, local.assigned || {});
    if ((remote.updatedAt || 0) > (local.updatedAt || 0)) {
      mergedAssigned = Object.assign({}, local.assigned || {}, remote.assigned || {});
    }
    return {
      completed: mergedCompleted,
      assigned: mergedAssigned,
      updatedAt: Math.max(local.updatedAt || 0, remote.updatedAt || 0)
    };
  }

  function stopSync() {
    syncRun++;
    if (unsub) { try { unsub(); } catch (e) { } unsub = null; }
  }

  function startSync() {
    stopSync();
    if (!canCloud()) return;
    var myRun = syncRun;
    try {
      unsub = cloudCtx.fb.onSnapshot(docRef(), function (snap) {
        if (myRun !== syncRun) return;
        if (!snap.exists()) {
          if (Object.keys(state.completed).length || Object.keys(state.assigned).length) pushCloud();
          return;
        }
        if (snap.metadata && snap.metadata.hasPendingWrites) return;
        var docData = snap.data();
        var remote = docData && docData.data;
        if (!remote) return;
        var rTs = Number(remote.updatedAt || docData.updatedAt || 0);
        if (rTs > (state.updatedAt || 0)) {
          state = mergeStates(state, remote);
          saveLocal();
          refreshToday();
        } else if ((state.updatedAt || 0) > rTs) {
          state = mergeStates(state, remote);
          saveLocal();
          pushCloud();
        }
      }, function (err) {
        console.warn('[hypothetical] snapshot error:', err);
      });
    } catch (e) {
      console.warn('[hypothetical] startSync error:', e);
    }
  }

  // ---- UI Rendering inside Today view ----
  function refreshToday() {
    if (ui.view === 'today') A.render();
  }

  function buildCard() {
    var day = ui.day || A.today();
    var total = totalCount();
    var doneCount = completedCount();

    if (!loaded) {
      return h('section.panel.glass.lens.hypo-card', { key: 'hypo', 'aria-label': "Today's hypothetical question" },
        h('div.hypo-head', null,
          h('span.hypo-label', { text: "Today's hypothetical question" })),
        h('p.dim', { text: 'Loading questions…' }));
    }

    if (loadFailed) {
      return h('section.panel.glass.lens.hypo-card', { key: 'hypo', 'aria-label': "Today's hypothetical question" },
        h('div.hypo-head', null,
          h('span.hypo-label', { text: "Today's hypothetical question" })),
        h('p.dim', { text: 'Could not load questions.txt.' }));
    }

    if (isAllCompleted()) {
      return h('section.panel.glass.lens.hypo-card.done', { key: 'hypo', 'aria-label': "Today's hypothetical question" },
        h('div.hypo-head', null,
          h('span.hypo-label', { text: "Today's hypothetical question" }),
          h('span.hypo-count', { text: total + ' / ' + total + ' · Completed' })),
        h('div.hypo-complete', null,
          icon('check'),
          h('span', { text: 'Completed! You answered all ' + total + ' hypothetical questions.' })));
    }

    var q = pickQuestionForDay(day);
    if (!q) return null;
    var entry = state.completed[String(q.num)];
    var isDone = !!entry;

    var card = h('section.panel.glass.lens.hypo-card' + (isDone ? '.done' : ''), {
      key: 'hypo',
      'aria-label': "Today's hypothetical question"
    },
      h('div.hypo-head', null,
        h('span.hypo-label', { text: "Today's hypothetical question" }),
        h('span.hypo-count', { text: '#' + q.num + ' · ' + doneCount + ' / ' + total + ' done' })),
      h('div.hypo-body', null,
        h('button.tick', {
          type: 'button',
          role: 'checkbox',
          'aria-checked': String(isDone),
          'aria-label': isDone ? 'Mark question not done' : 'Mark question completed',
          onclick: function () { toggleComplete(q.num, day, draftAns); }
        }, icon('check')),
        h('p.hypo-q', { text: q.text })),
      entry && entry.answer && !answering ? h('p.hypo-saved-ans', { text: '“' + entry.answer + '”' }) : null,
      answering ? h('form.hypo-ans-form', {
        onsubmit: function (e) {
          e.preventDefault();
          var inp = this.querySelector('input');
          saveAnswerOnly(q.num, day, inp.value);
        }
      },
        h('input.field', {
          type: 'text',
          value: draftAns || (entry && entry.answer) || '',
          placeholder: 'Type a quick spontaneous answer…',
          'aria-label': 'Your answer',
          maxlength: 1000,
          dir: 'auto',
          oninput: function () { draftAns = this.value; },
          onkeydown: function (e) {
            if (e.key === 'Escape') { e.preventDefault(); answering = false; refreshToday(); }
            e.stopPropagation();
          }
        }),
        h('button.btn.small.solid', { type: 'submit', text: 'Save' }),
        h('button.btn.small.ghost', { type: 'button', text: 'Cancel', onclick: function () { answering = false; refreshToday(); } }))
      : h('div.hypo-actions', null,
        h('button.link', {
          type: 'button',
          text: entry && entry.answer ? 'Edit answer' : 'Write an answer',
          onclick: function () {
            answering = true;
            draftAns = (entry && entry.answer) || '';
            refreshToday();
            setTimeout(function () {
              var inp = document.querySelector('.hypo-ans-form input');
              if (inp) inp.focus();
            }, 20);
          }
        }),
        isDone ? h('button.link', {
          type: 'button',
          text: 'Next question',
          onclick: function () { nextQuestionEarly(day); }
        }) : null));

    return card;
  }

  // Hook Today view render to place the card right under the "Type your day" box (#note)
  var origTodayRender = A.views.today.render;
  A.views.today.render = function (box) {
    origTodayRender(box);
    var top = box.querySelector('.top');
    if (!top) return;
    var existing = top.querySelector('.hypo-card');
    var card = buildCard();
    if (!card) {
      if (existing) existing.remove();
      return;
    }
    if (existing) A.patch(existing, Array.prototype.slice.call(card.childNodes));
    else top.appendChild(card);
    if (existing) existing.className = card.className;
    if (WP.glass && WP.glass.refresh) WP.glass.refresh();
  };

  // ---- Boot ----
  refreshToday();
  loadQuestions();
  if (WP.cloud && WP.cloud.onAuth) {
    WP.cloud.onAuth(function (ctx) {
      cloudCtx = ctx || { fb: null, db: null, user: null };
      if (cloudCtx.user && cloudCtx.db && cloudCtx.fb) startSync();
      else stopSync();
    });
  }
})();
