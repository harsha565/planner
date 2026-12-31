/* Time-aware greeting add-on for Today view */
(function () {
  'use strict';

  var WP = window.WP;
  if (!WP || !WP.app || !WP.app.views || !WP.app.views.today) return;

  var A = WP.app;
  var ui = A.ui;

  function getGreeting(hr) {
    if (hr >= 5 && hr < 12) return 'Good morning';
    if (hr >= 12 && hr < 17) return 'Good afternoon';
    if (hr >= 17 && hr < 21) return 'Good evening';
    return 'Good night';
  }

  function formatClock(now) {
    var hr = now.getHours();
    var min = now.getMinutes();
    var padMin = min < 10 ? '0' + min : String(min);
    var clock24 = A.profile && A.profile().clock === 24;
    if (clock24) {
      return (hr < 10 ? '0' + hr : String(hr)) + ':' + padMin;
    }
    var ampm = hr >= 12 ? 'PM' : 'AM';
    var h12 = hr % 12 || 12;
    return h12 + ':' + padMin + ' ' + ampm;
  }

  function applyGreeting(box) {
    if (!box) return;
    var top = box.querySelector('.todayview .top') || box.querySelector('.top');
    if (!top) return;

    var now = new Date();
    var hr = now.getHours();
    var greeting = getGreeting(hr);
    var name = (A.profile && A.profile().name ? A.profile().name : '').trim();

    var hi = top.querySelector('h1');
    if (hi) {
      var prefix = greeting + (name ? ', ' : '');
      if (hi.firstChild && hi.firstChild.nodeType === 3) {
        if (hi.firstChild.nodeValue !== prefix) {
          hi.firstChild.nodeValue = prefix;
        }
      } else if (!hi.firstChild) {
        hi.textContent = prefix;
      }
    }

    var dateEl = top.querySelector('p.date');
    if (dateEl) {
      var baseDate = (dateEl.textContent || '').split(' \u00b7 ')[0];
      var nextDateText = baseDate + ' \u00b7 ' + formatClock(now);
      if (dateEl.textContent !== nextDateText) {
        dateEl.textContent = nextDateText;
      }
    }
  }

  var todayView = A.views.today;
  var origRender = todayView.render;
  var origMinute = todayView.minute;
  var origResize = todayView.resize;

  todayView.render = function (box) {
    origRender(box);
    applyGreeting(box);
  };

  todayView.minute = function () {
    if (origMinute) origMinute();
    applyGreeting(A.$('view'));
  };

  todayView.resize = function () {
    if (origResize) origResize();
    applyGreeting(A.$('view'));
  };

  if (ui.view === 'today') {
    applyGreeting(A.$('view'));
  }
})();
