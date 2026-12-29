/* ============================================================
   Flow — app.js
   A three column task board. No build step, no framework.

   Two data modes:
     LIVE  — Supabase URL + anon key set in index.html.
             Real accounts, real Postgres, RLS keeps users apart.
     DEMO  — no keys. Everything lives in this browser's
             localStorage so the app is usable straight away.
   ============================================================ */
(function () {
  'use strict';

  /* ---------- config ---------- */
  var CFG = window.TASKMATE_CONFIG || window.FLOW_CONFIG || {};
  var SB_URL = String(CFG.SUPABASE_URL || '').trim();
  var SB_KEY = String(CFG.SUPABASE_ANON_KEY || '').trim();
  var LIVE = /^https?:\/\//i.test(SB_URL) && SB_KEY.length > 20;

  var COLUMNS = ['todo', 'doing', 'done'];
  var LABEL = { todo: 'To do', doing: 'Doing', done: 'Done' };

  var LS = {
    session: 'flow.session',
    items: function (email) { return 'flow.items:' + String(email).toLowerCase(); },
    theme: 'flow.theme',
    banner: 'flow.banner.dismissed'
  };

  var state = {
    mode: LIVE ? 'live' : 'demo',
    user: null,          // { email, id }
    items: [],
    activeCol: 'todo',
    selectedKind: 'task',
    reminderOn: false,
    dueTime: '00:00',
    authMode: 'signin',
    loading: true,
    busy: false
  };

  /* ---------- tiny dom helpers ---------- */
  function $(id) { return document.getElementById(id); }
  function el(sel) { return document.querySelector(sel); }
  function all(sel) { return Array.prototype.slice.call(document.querySelectorAll(sel)); }
  function on(node, ev, fn) { if (node) node.addEventListener(ev, fn); }

  function escapeHtml(s) {
    return String(s).replace(/[&<>"']/g, function (c) {
      return { '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c];
    });
  }

  function uid() {
    if (window.crypto && crypto.randomUUID) return crypto.randomUUID();
    return 'id-' + Date.now().toString(36) + '-' + Math.random().toString(36).slice(2, 10);
  }

  function reduceMotion() {
    return window.matchMedia && window.matchMedia('(prefers-reduced-motion: reduce)').matches;
  }

  function store(key, value) {
    try {
      if (value === undefined) return localStorage.getItem(key);
      localStorage.setItem(key, value);
      return value;
    } catch (e) {
      return null;
    }
  }
  function storeJSON(key, fallback) {
    var raw = store(key);
    if (!raw) return fallback;
    try { return JSON.parse(raw); } catch (e) { return fallback; }
  }

  /* ---------- dates ---------- */
  var MONTHS = ['January', 'February', 'March', 'April', 'May', 'June', 'July',
    'August', 'September', 'October', 'November', 'December'];
  var DAYS = ['Sunday', 'Monday', 'Tuesday', 'Wednesday', 'Thursday', 'Friday', 'Saturday'];

  function relTime(iso) {
    var t = new Date(iso).getTime();
    if (isNaN(t)) return '';
    var diff = Date.now() - t;
    var min = Math.round(diff / 60000);
    if (min < 1) return 'just now';
    if (min < 60) return min + ' min ago';
    var hrs = Math.round(min / 60);
    if (hrs < 24) return hrs + (hrs === 1 ? ' hour ago' : ' hours ago');
    var days = Math.round(hrs / 24);
    if (days === 1) return 'yesterday';
    if (days < 7) return days + ' days ago';
    var d = new Date(t);
    return d.getDate() + ' ' + MONTHS[d.getMonth()].slice(0, 3);
  }

  function csvDate(iso) {
    if (!iso) return '';
    var d = new Date(iso);
    if (isNaN(d.getTime())) return '';
    function p(n) { return (n < 10 ? '0' : '') + n; }
    return d.getFullYear() + '-' + p(d.getMonth() + 1) + '-' + p(d.getDate()) +
      ' ' + p(d.getHours()) + ':' + p(d.getMinutes());
  }

  function todayKey() {
    var d = new Date();
    return d.getFullYear() + '-' + (d.getMonth() + 1) + '-' + d.getDate();
  }

  function isSameLocalDay(iso, refDate) {
    if (!iso) return false;
    var d = new Date(iso);
    if (isNaN(d.getTime())) return false;
    return d.getFullYear() === refDate.getFullYear() &&
      d.getMonth() === refDate.getMonth() &&
      d.getDate() === refDate.getDate();
  }

  function formatDueTime(dueTime) {
    if (!dueTime || !/^\d{2}:\d{2}$/.test(dueTime)) return '';
    var parts = dueTime.split(':');
    var h = parseInt(parts[0], 10);
    var m = parts[1];
    var ampm = h >= 12 ? 'PM' : 'AM';
    var h12 = h % 12 || 12;
    return h12 + ':' + m + ' ' + ampm;
  }

  function dueTargetForItem(item) {
    if (!item || !item.due_time || !/^\d{2}:\d{2}$/.test(item.due_time)) return null;
    var parts = item.due_time.split(':');
    var h = parseInt(parts[0], 10);
    var m = parseInt(parts[1], 10);
    var now = new Date();
    if (item.kind === 'daily') {
      var d = new Date(now.getFullYear(), now.getMonth(), now.getDate(), h, m, 0, 0);
      if (h === 0 && m === 0) d.setDate(d.getDate() + 1);
      return d;
    }
    var base = item.created_at ? new Date(item.created_at) : now;
    if (isNaN(base.getTime())) base = now;
    var target = new Date(base.getFullYear(), base.getMonth(), base.getDate(), h, m, 0, 0);
    if (target.getTime() <= base.getTime()) {
      target.setDate(target.getDate() + 1);
    }
    return target;
  }

  function isTimePastToday(dueTime) {
    if (!dueTime || dueTime === '00:00' || !/^\d{2}:\d{2}$/.test(dueTime)) return false;
    var parts = dueTime.split(':');
    var now = new Date();
    var t = new Date(now.getFullYear(), now.getMonth(), now.getDate(), parseInt(parts[0], 10), parseInt(parts[1], 10), 0, 0);
    return t.getTime() <= now.getTime();
  }

  function todayLabel() {
    var d = new Date();
    return DAYS[d.getDay()] + ', ' + d.getDate() + ' ' + MONTHS[d.getMonth()];
  }

  /* ---------- toasts ---------- */
  var toastHost = $('toasts');

  function toast(message, opts) {
    opts = opts || {};
    var node = document.createElement('div');
    node.className = 'toast' + (opts.error ? ' error' : '');
    var icon = opts.error
      ? '<svg viewBox="0 0 24 24" fill="none"><path d="M12 8v5m0 3.5v.5" stroke="currentColor" stroke-width="2" stroke-linecap="round"/><circle cx="12" cy="12" r="9" stroke="currentColor" stroke-width="1.7"/></svg>'
      : '<svg viewBox="0 0 24 24" fill="none"><path d="m5 13 4.5 4.5L19 7.5" stroke="currentColor" stroke-width="2.2" stroke-linecap="round" stroke-linejoin="round"/></svg>';
    node.innerHTML = '<span class="t-ic">' + icon + '</span><span>' + escapeHtml(message) + '</span>';
    if (opts.action && opts.onAction) {
      var b = document.createElement('button');
      b.type = 'button';
      b.textContent = opts.action;
      b.addEventListener('click', function () {
        dismiss();
        opts.onAction();
      });
      node.appendChild(b);
    }
    toastHost.appendChild(node);

    var timer = setTimeout(dismiss, opts.duration || 3400);
    function dismiss() {
      clearTimeout(timer);
      if (!node.parentNode) return;
      node.classList.add('out');
      setTimeout(function () { if (node.parentNode) node.parentNode.removeChild(node); }, 260);
    }
    while (toastHost.children.length > 3) toastHost.removeChild(toastHost.firstChild);
    return dismiss;
  }

  /* ---------- view transitions ---------- */
  var board = $('board');

  function morph(mutate) {
    if (!document.startViewTransition || reduceMotion()) {
      mutate();
      return;
    }
    board.classList.add('is-morphing');
    var t = document.startViewTransition(function () { mutate(); });
    var done = function () { board.classList.remove('is-morphing'); };
    if (t.finished && t.finished.then) t.finished.then(done, done);
    else setTimeout(done, 420);
  }

  /* ---------- theme ---------- */
  var THEME_KEY = LS.theme;

  function systemTheme() {
    return window.matchMedia && window.matchMedia('(prefers-color-scheme: dark)').matches ? 'dark' : 'light';
  }

  function paintTheme(theme) {
    document.documentElement.setAttribute('data-theme', theme);
    var meta = document.querySelector('meta[name="theme-color"]');
    if (meta) meta.setAttribute('content', theme === 'dark' ? '#0a0b0f' : '#f7f6f3');
    var btn = $('themeBtn');
    if (btn) btn.setAttribute('aria-label', theme === 'dark' ? 'Switch to light theme' : 'Switch to dark theme');
  }

  function toggleTheme() {
    var next = document.documentElement.getAttribute('data-theme') === 'dark' ? 'light' : 'dark';
    var btn = $('themeBtn');
    var rect = btn ? btn.getBoundingClientRect() : { left: innerWidth / 2, top: 40, width: 0, height: 0 };
    var x = rect.left + rect.width / 2;
    var y = rect.top + rect.height / 2;
    var far = Math.hypot(Math.max(x, innerWidth - x), Math.max(y, innerHeight - y));
    var root = document.documentElement;
    root.style.setProperty('--tx', x + 'px');
    root.style.setProperty('--ty', y + 'px');
    root.style.setProperty('--tr', Math.ceil(far) + 'px');

    function apply() { paintTheme(next); store(THEME_KEY, next); }

    if (!document.startViewTransition || reduceMotion()) {
      apply();
      return;
    }
    root.classList.add('theme-switching');
    var t = document.startViewTransition(apply);
    var clear = function () { root.classList.remove('theme-switching'); };
    if (t.finished && t.finished.then) t.finished.then(clear, clear);
    else setTimeout(clear, 600);
  }

  function initTheme() {
    var saved = store(THEME_KEY);
    paintTheme(saved === 'dark' || saved === 'light' ? saved : systemTheme());
  }

  /* ============================================================
     DATA — live (Supabase)
     ============================================================ */
  var Live = {
    sb: null,

    connect: function () {
      return new Promise(function (resolve, reject) {
        if (window.supabase && window.supabase.createClient) return resolve(window.supabase);
        var s = document.createElement('script');
        s.src = 'https://cdn.jsdelivr.net/npm/@supabase/supabase-js@2';
        s.async = true;
        s.onload = function () { resolve(window.supabase); };
        s.onerror = function () {
          reject(new Error('Could not load the Supabase library. Check your internet connection and reload.'));
        };
        document.head.appendChild(s);
      }).then(function (lib) {
        if (!lib || !lib.createClient) throw new Error('Supabase library did not load correctly.');
        Live.sb = lib.createClient(SB_URL, SB_KEY, {
          auth: { persistSession: true, autoRefreshToken: true, detectSessionInUrl: true }
        });
        return Live.sb;
      });
    },

    session: function () {
      return Live.sb.auth.getSession().then(function (res) {
        if (res.error) throw res.error;
        return res.data.session || null;
      });
    },

    signIn: function (email, password) {
      return Live.sb.auth.signInWithPassword({ email: email, password: password }).then(function (res) {
        if (res.error) throw res.error;
        return res.data.session;
      });
    },

    signUp: function (email, password) {
      return Live.sb.auth.signUp({ email: email, password: password }).then(function (res) {
        if (res.error) throw res.error;
        return res.data;
      });
    },

    signOut: function () {
      return Live.sb.auth.signOut().then(function (res) {
        if (res.error) throw res.error;
      });
    },

    list: function () {
      return Live.sb.from('items').select('*').order('created_at', { ascending: true }).then(function (res) {
        if (res.error) throw res.error;
        return res.data || [];
      });
    },

    add: function (row) {
      return Live.sb.from('items').insert(row).select().single().then(function (res) {
        if (res.error) throw res.error;
        return res.data;
      });
    },

    setStatus: function (id, status) {
      var now = new Date().toISOString();
      var patch = { status: status, updated_at: now, done_at: status === 'done' ? now : null };
      return Live.sb.from('items').update(patch).eq('id', id).select().single().then(function (res) {
        if (res.error) throw res.error;
        return res.data;
      });
    },

    update: function (id, patch) {
      patch = Object.assign({ updated_at: new Date().toISOString() }, patch);
      return Live.sb.from('items').update(patch).eq('id', id).select().single().then(function (res) {
        if (res.error) throw res.error;
        return res.data;
      });
    },

    remove: function (id) {
      return Live.sb.from('items').delete().eq('id', id).then(function (res) {
        if (res.error) throw res.error;
      });
    }
  };

  /* ============================================================
     DATA — demo (localStorage)
     ============================================================ */
  var Demo = {
    session: function () {
      return Promise.resolve(storeJSON(LS.session, null));
    },

    signIn: function (email) {
      var session = { email: String(email).toLowerCase(), id: 'local' };
      store(LS.session, JSON.stringify(session));
      return Promise.resolve(session);
    },

    signUp: function (email) {
      return Demo.signIn(email);
    },

    signOut: function () {
      store(LS.session, '');
      return Promise.resolve();
    },

    read: function () {
      if (!state.user) return [];
      return storeJSON(LS.items(state.user.email), null);
    },

    write: function (items) {
      store(LS.items(state.user.email), JSON.stringify(items));
      return items;
    },

    list: function () {
      var items = Demo.read();
      if (items) return Promise.resolve(items);
      var seeded = Demo.seed();
      Demo.write(seeded);
      return Promise.resolve(seeded);
    },

    add: function (row) {
      var items = Demo.read() || [];
      var item = {
        id: row.id || uid(),
        user_id: 'local',
        title: row.title,
        status: row.status,
        kind: row.kind === 'daily' ? 'daily' : 'task',
        due_time: row.due_time || null,
        created_at: row.created_at || new Date().toISOString(),
        updated_at: new Date().toISOString(),
        done_at: row.done_at || (row.status === 'done' ? new Date().toISOString() : null)
      };
      items.push(item);
      Demo.write(items);
      return Promise.resolve(item);
    },

    setStatus: function (id, status) {
      var items = Demo.read() || [];
      var now = new Date().toISOString();
      var found = null;
      items.forEach(function (i) {
        if (i.id === id) {
          i.status = status;
          i.updated_at = now;
          i.done_at = status === 'done' ? now : null;
          found = i;
        }
      });
      Demo.write(items);
      return Promise.resolve(found);
    },

    update: function (id, patch) {
      var items = Demo.read() || [];
      var now = new Date().toISOString();
      var found = null;
      items.forEach(function (i) {
        if (i.id === id) {
          Object.assign(i, patch, { updated_at: now });
          found = i;
        }
      });
      Demo.write(items);
      return Promise.resolve(found);
    },

    remove: function (id) {
      var items = (Demo.read() || []).filter(function (i) { return i.id !== id; });
      Demo.write(items);
      return Promise.resolve();
    },

    seed: function () {
      var now = Date.now();
      var H = 3600000, D = 86400000;
      function ago(ms) { return new Date(now - ms).toISOString(); }
      var rows = [
        ['Finish the README for the tracker', 'todo', 2 * H],
        ['Reply to the recruiter email', 'todo', 5 * H],
        ['Prep five SQL questions for tomorrow', 'todo', 1 * D],
        ['Book the train ticket home', 'todo', 2 * D],
        ['Polish the dashboard charts', 'doing', 3 * H],
        ['Write the one page project summary', 'doing', 26 * H],
        ['Push the repo to GitHub', 'done', 3 * D],
        ['Update the resume PDF', 'done', 4 * D],
        ['Set up the Supabase project', 'done', 6 * D]
      ];
      return rows.map(function (r) {
        return {
          id: uid(),
          user_id: 'local',
          title: r[0],
          status: r[1],
          created_at: ago(r[2]),
          updated_at: ago(r[2]),
          done_at: r[1] === 'done' ? ago(r[2] / 2) : null
        };
      });
    }
  };

  var db = LIVE ? Live : Demo;

  /* ============================================================
     RENDER
     ============================================================ */
  var prevCounts = { todo: 0, doing: 0, done: 0 };
  var hasRendered = false;

  function itemsFor(col) {
    var list = state.items.filter(function (i) { return i.status === col; });
    if (col === 'done') {
      list.sort(function (a, b) {
        return new Date(b.done_at || b.updated_at || b.created_at) - new Date(a.done_at || a.updated_at || a.created_at);
      });
    } else {
      list.sort(function (a, b) { return new Date(a.created_at) - new Date(b.created_at); });
    }
    return list;
  }

  var ICONS = {
    back: '<svg viewBox="0 0 24 24" fill="none"><path d="M19 12H5m0 0 6-6m-6 6 6 6" stroke="currentColor" stroke-width="1.9" stroke-linecap="round" stroke-linejoin="round"/></svg>',
    next: '<svg viewBox="0 0 24 24" fill="none"><path d="M5 12h14m0 0-6-6m6 6-6 6" stroke="currentColor" stroke-width="1.9" stroke-linecap="round" stroke-linejoin="round"/></svg>',
    check: '<svg viewBox="0 0 24 24" fill="none"><path d="m5 12.5 4.5 4.5L19 7" stroke="currentColor" stroke-width="2.2" stroke-linecap="round" stroke-linejoin="round"/></svg>',
    edit: '<svg viewBox="0 0 24 24" fill="none"><path d="M12 20h9M16.5 3.5a2.1 2.1 0 0 1 3 3L7 19l-4 1 1-4L16.5 3.5Z" stroke="currentColor" stroke-width="1.7" stroke-linecap="round" stroke-linejoin="round"/></svg>',
    bell: '<svg viewBox="0 0 24 24" fill="none"><path d="M18 8a6 6 0 1 0-12 0c0 7-3 9-3 9h18s-3-2-3-9M13.73 21a2 2 0 0 1-3.46 0" stroke="currentColor" stroke-width="1.7" stroke-linecap="round" stroke-linejoin="round"/></svg>',
    del: '<svg viewBox="0 0 24 24" fill="none"><path d="M6 7h12M9.5 7V5.5A1.5 1.5 0 0 1 11 4h2a1.5 1.5 0 0 1 1.5 1.5V7M8 7l.8 12a1.5 1.5 0 0 0 1.5 1.4h3.4A1.5 1.5 0 0 0 15.2 19L16 7" stroke="currentColor" stroke-width="1.6" stroke-linecap="round" stroke-linejoin="round"/></svg>'
  };

  var EMPTY = {
    todo: {
      icon: '<svg viewBox="0 0 24 24" fill="none"><rect x="3.5" y="4.5" width="17" height="15" rx="3" stroke="currentColor" stroke-width="1.6"/><path d="M8 10h8M8 14h5" stroke="currentColor" stroke-width="1.6" stroke-linecap="round"/></svg>',
      text: 'Nothing waiting. Type below and press Enter.'
    },
    doing: {
      icon: '<svg viewBox="0 0 24 24" fill="none"><circle cx="12" cy="12" r="8.5" stroke="currentColor" stroke-width="1.6"/><path d="M12 7.5V12l3 2" stroke="currentColor" stroke-width="1.6" stroke-linecap="round"/></svg>',
      text: 'Nothing in motion. Move a task here when you start it.'
    },
    done: {
      icon: '<svg viewBox="0 0 24 24" fill="none"><circle cx="12" cy="12" r="8.5" stroke="currentColor" stroke-width="1.6"/><path d="m8.5 12.2 2.4 2.4 4.6-4.9" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round"/></svg>',
      text: 'Nothing finished yet. One click moves a task here.'
    }
  };

  function cardHTML(item, index) {
    var vtName = 'vt-' + String(item.id).replace(/[^a-zA-Z0-9_-]/g, '');
    var isDaily = item.kind === 'daily';
    var doneToday = item.status === 'done' && isSameLocalDay(item.done_at, new Date());
    var meta = item.status === 'done' && item.done_at
      ? (isDaily && doneToday ? 'today completed' : 'done ' + relTime(item.done_at))
      : 'added ' + relTime(item.created_at);

    var badges = '';
    if (isDaily) {
      badges += doneToday
        ? '<span class="badge daily-done">Today completed</span>'
        : '<span class="badge">Daily</span>';
    }
    if (item.due_time && item.status !== 'done') {
      var target = dueTargetForItem(item);
      var urgent = target && (target.getTime() - Date.now() <= 3600000);
      badges += '<span class="badge ' + (urgent ? 'urgent' : 'due') + '">Due ' + escapeHtml(formatDueTime(item.due_time)) + '</span>';
    }

    var actions = '';
    actions += '<button class="act" type="button" data-act="edit" title="Edit task" aria-label="Edit task">' + ICONS.edit + '</button>';
    if (item.status !== 'done') {
      var remLabel = item.due_time ? 'Turn off reminder' : 'Turn on reminder (12:00 AM)';
      actions += '<button class="act' + (item.due_time ? ' rem-on' : '') + '" type="button" data-act="rem" title="' + remLabel + '" aria-label="' + remLabel + '">' + ICONS.bell + '</button>';
    }
    if (item.status !== 'todo') {
      actions += '<button class="act back" type="button" data-act="back" title="Move back" aria-label="Move back">' + ICONS.back + '</button>';
    }
    if (item.status !== 'done') {
      var label = item.status === 'todo' ? 'Move to Doing' : 'Mark as done';
      actions += '<button class="act next' + (item.status === 'doing' ? ' final' : '') + '" type="button" data-act="next" title="' + label + '" aria-label="' + label + '">' +
        (item.status === 'doing' ? ICONS.check : ICONS.next) + '</button>';
    }
    actions += '<button class="act del" type="button" data-act="del" title="Delete" aria-label="Delete task">' + ICONS.del + '</button>';

    return '<article class="card" data-id="' + escapeHtml(item.id) + '" data-status="' + item.status + '"' +
      ' style="--i:' + index + ';view-transition-name:' + vtName + '">' +
      '<div class="card-main">' +
      '<p class="card-title">' + escapeHtml(item.title) + '</p>' +
      '<p class="card-meta">' + badges + '<span>' + escapeHtml(meta) + '</span></p>' +
      '</div>' +
      '<div class="card-actions">' + actions + '</div>' +
      '</article>';
  }

  function skeletonHTML() {
    return '<div class="skeleton"><div class="sk"></div><div class="sk"></div><div class="sk"></div></div>';
  }

  var staggerTimer = null;

  function renderBoard(animate) {
    if (animate) {
      board.classList.add('stagger');
      clearTimeout(staggerTimer);
      staggerTimer = setTimeout(function () { board.classList.remove('stagger'); }, 1200);
    }
    COLUMNS.forEach(function (col) {
      var host = $('list-' + col);
      if (!host) return;
      if (state.loading) { host.innerHTML = skeletonHTML(); return; }
      var items = itemsFor(col);
      host.classList.toggle('is-empty', !items.length);
      if (!items.length) {
        host.innerHTML = '<div class="empty">' + EMPTY[col].icon + '<span>' + EMPTY[col].text + '</span></div>';
        return;
      }
      host.innerHTML = items.map(function (item, i) { return cardHTML(item, i); }).join('');
    });
  }

  function bump(node) {
    if (!node) return;
    node.classList.remove('bump');
    void node.offsetWidth;
    node.classList.add('bump');
    setTimeout(function () { node.classList.remove('bump'); }, 420);
  }

  function renderStats() {
    var counts = { todo: 0, doing: 0, done: 0 };
    state.items.forEach(function (i) { if (counts[i.status] !== undefined) counts[i.status] += 1; });
    var total = counts.todo + counts.doing + counts.done;
    var pct = total ? Math.round((counts.done / total) * 100) : 0;

    COLUMNS.forEach(function (col) {
      var c = $('count-' + col);
      var s = $('seg-' + col);
      if (c) c.textContent = counts[col];
      if (s) s.textContent = counts[col];
      if (hasRendered && prevCounts[col] !== counts[col]) bump($('count-' + col));
    });

    var ring = $('ringFill');
    if (ring) {
      var C = 163.4;
      ring.style.strokeDashoffset = String(C - (C * pct) / 100);
      ring.style.stroke = pct === 100 && total ? 'var(--done)' : 'var(--brand)';
    }
    var pctNode = $('ringPct');
    if (pctNode) pctNode.textContent = pct + '%';

    var sub = $('heroSub');
    if (sub) {
      if (!total) {
        sub.innerHTML = 'An empty board. Add your first task below.';
      } else {
        sub.innerHTML = '<b>' + counts.todo + '</b> to do &nbsp;·&nbsp; <b>' + counts.doing + '</b> doing &nbsp;·&nbsp; <b>' + counts.done + '</b> done';
      }
    }

    var status = $('footStatus');
    if (status) {
      status.textContent = total
        ? total + (total === 1 ? ' task' : ' tasks') + ' in this board' + (state.mode === 'demo' ? ' · saved in this browser' : ' · synced')
        : 'Everything saved.';
    }

    prevCounts = counts;
    hasRendered = true;
  }

  function displayName() {
    if (!state.user) return 'there';
    var local = String(state.user.email || '').split('@')[0];
    local = local.replace(/[._-]+/g, ' ').trim();
    if (!local) return 'there';
    return local.replace(/\b\w/g, function (c) { return c.toUpperCase(); });
  }

  var lastHeroKey = '';

  function renderHero() {
    var t = $('todayLabel');
    if (t) t.textContent = todayLabel();
    var g = $('greeting');
    var hour = new Date().getHours();
    var part = hour < 12 ? 'Morning' : hour < 17 ? 'Afternoon' : 'Evening';
    lastHeroKey = todayKey() + ':' + part;
    if (!g) return;
    g.textContent = part + ', ' + displayName();
  }

  function renderActiveColumn() {
    all('.col').forEach(function (c) {
      c.classList.toggle('active', c.getAttribute('data-col') === state.activeCol);
    });
    all('.seg').forEach(function (b) {
      b.setAttribute('aria-selected', b.getAttribute('data-col') === state.activeCol ? 'true' : 'false');
    });
    var thumb = $('segThumb');
    if (thumb) {
      var i = COLUMNS.indexOf(state.activeCol);
      thumb.style.transform = 'translateX(calc(' + i + ' * (100% + 2px)))';
    }
  }

  function renderAll(animate) {
    renderHero();
    renderBoard(animate);
    renderStats();
    renderActiveColumn();
  }

  /* ============================================================
     VIEWS
     ============================================================ */
  function showAuth() {
    $('appView').hidden = true;
    $('authView').hidden = false;
    document.body.classList.add('on-auth');
    var first = $('authUsername');
    if (first && window.matchMedia('(min-width: 901px)').matches) setTimeout(function () { first.focus(); }, 350);
  }

  function showApp() {
    $('authView').hidden = true;
    $('appView').hidden = false;
    document.body.classList.remove('on-auth');
  }

  function usernameToEmail(username) {
    var u = String(username || '').trim().toLowerCase();
    return u.indexOf('@') > -1 ? u : u + '@flowapp.com';
  }

  function emailToUsername(email) {
    var s = String(email || '').trim();
    return s.replace(/@(flowapp\.com|flow\.local)$/i, '');
  }

  function setUser(user) {
    if (!user) { state.user = null; return; }
    var uname = emailToUsername(user.email || '');
    state.user = { email: uname, id: user.id || 'local' };
    var letter = $('avatarLetter');
    if (letter) letter.textContent = (uname[0] || 'T').toUpperCase();
    var mail = $('menuEmail');
    if (mail) mail.textContent = uname;
    var pill = $('modePill');
    if (pill) pill.textContent = state.mode === 'live' ? 'live' : 'demo';
    var modeText = $('modeText');
    if (modeText) modeText.textContent = state.mode === 'live' ? 'Account synced' : 'Saved in this browser';
  }

  function applyModeCopy() {
    var note = $('authNote');
    var demoOr = $('demoOr');
    var demoBtn = $('demoEnter');
    var banner = $('demoBanner');
    var bannerDismissed = store(LS.banner) === '1';

    if (LIVE) {
      if (note) note.hidden = true;
      if (demoOr) demoOr.hidden = true;
      if (demoBtn) demoBtn.hidden = true;
      if (banner) banner.hidden = true;
    } else {
      if (note) note.textContent = 'No Supabase keys yet, so this runs on your own browser. Tasks stay on this device.';
      if (demoOr) demoOr.hidden = false;
      if (demoBtn) demoBtn.hidden = false;
      if (banner) banner.hidden = bannerDismissed;
    }
  }

  function setAuthMode(mode) {
    state.authMode = mode;
    var signup = mode === 'signup';
    $('authEyebrow').textContent = signup ? 'Create your account' : 'Welcome back';
    $('authSub').textContent = signup
      ? 'One username, one 6-digit code. Your tasks stay yours.'
      : 'Sign in to pick up where you left off.';
    el('.auth-title').innerHTML = signup
      ? 'A calm place for<br><em>everything pending.</em>'
      : 'Everything you have to do,<br><em>in three columns.</em>';
    el('#authSubmit .btn-label').textContent = signup ? 'Create account' : 'Sign in';
    $('authSwitchText').textContent = signup ? 'Already have an account?' : 'New here?';
    $('authToggle').textContent = signup ? 'Sign in' : 'Create an account';
    $('authPassword').setAttribute('autocomplete', signup ? 'new-password' : 'current-password');
    hideAuthError();
  }

  function showAuthError(msg) {
    var node = $('authError');
    node.textContent = msg;
    node.hidden = false;
    node.style.animation = 'none';
    void node.offsetWidth;
    node.style.animation = '';
  }
  function hideAuthError() {
    var node = $('authError');
    node.hidden = true;
    node.textContent = '';
  }

  function setAuthBusy(busy) {
    state.busy = busy;
    var btn = $('authSubmit');
    btn.classList.toggle('loading', busy);
    btn.disabled = busy;
  }

  function friendlyError(err) {
    var msg = (err && err.message) ? err.message : 'Something went wrong.';
    var low = msg.toLowerCase();
    if (low.indexOf('invalid login credentials') > -1) return 'That username and 6-digit code do not match an account.';
    if (low.indexOf('email not confirmed') > -1) return 'Turn off "Confirm email" in Supabase Authentication -> Providers -> Email.';
    if (low.indexOf('already registered') > -1 || low.indexOf('already been registered') > -1) return 'That username already has an account. Try signing in.';
    if (low.indexOf('password should be at least') > -1) return 'Supabase minimum password length is higher than 6. Set it to 6 in Supabase Auth settings.';
    if (low.indexOf('failed to fetch') > -1 || low.indexOf('networkerror') > -1) return 'Could not reach Supabase. Check the URL and anon key in index.html.';
    if (low.indexOf('invalid url') > -1) return 'The Supabase URL in index.html is not valid.';
    return msg;
  }

  function validUsername(v) {
    return /^[a-zA-Z0-9._-]{2,32}$/.test(v);
  }

  function validCode(v) {
    return /^\d{6}$/.test(v);
  }

  /* ============================================================
     ACTIONS
     ============================================================ */
  function findItem(id) {
    for (var i = 0; i < state.items.length; i++) if (state.items[i].id === id) return state.items[i];
    return null;
  }

  var pendingAdds = {};

  function runAfterPendingAdd(id, fn) {
    if (pendingAdds[id]) return pendingAdds[id].then(fn);
    return fn();
  }

  function addItem(title, status, kind, dueTime, restoreInput) {
    title = String(title || '').replace(/\s+/g, ' ').trim();
    if (!title) return;
    status = COLUMNS.indexOf(status) > -1 ? status : 'todo';
    kind = kind === 'daily' ? 'daily' : 'task';
    dueTime = dueTime && /^\d{2}:\d{2}$/.test(dueTime) ? dueTime : null;
    var now = new Date().toISOString();
    var temp = {
      id: uid(),
      user_id: state.user ? state.user.id : 'local',
      title: title,
      status: status,
      kind: kind,
      due_time: dueTime,
      created_at: now,
      updated_at: now,
      done_at: status === 'done' ? now : null,
      _dirty: false
    };
    state.items.push(temp);
    renderBoard(true);
    renderStats();

    var req = db.add({
      id: temp.id,
      title: temp.title,
      status: temp.status,
      kind: temp.kind,
      due_time: temp.due_time,
      created_at: temp.created_at,
      user_id: temp.user_id
    })
      .then(function (row) {
        delete pendingAdds[temp.id];
        if (!row) return;
        state.items = state.items.map(function (i) {
          if (i.id !== temp.id) return i;
          if (i._dirty) return i;
          return Object.assign({}, i, row);
        });
        renderStats();
        checkReminders();
      })
      .catch(function (e) {
        delete pendingAdds[temp.id];
        state.items = state.items.filter(function (i) { return i.id !== temp.id; });
        renderBoard();
        renderStats();
        if (restoreInput && !restoreInput.value) {
          restoreInput.value = title;
          restoreInput.focus();
        }
        toast('Could not save that task. ' + friendlyError(e), { error: true });
        throw e;
      });
    pendingAdds[temp.id] = req;
    req.catch(function () {});
  }

  function moveItem(id, dir) {
    var item = findItem(id);
    if (!item) return;
    var idx = COLUMNS.indexOf(item.status);
    var next = COLUMNS[idx + dir];
    if (!next) return;
    var was = item.status;
    var wasDoneAt = item.done_at;
    item._dirty = true;

    morph(function () {
      item.status = next;
      item.updated_at = new Date().toISOString();
      item.done_at = next === 'done' ? item.updated_at : null;
      renderBoard();
      renderStats();
    });

    if (next === 'done') toast('Marked as done. That felt good.', { duration: 2200 });
    else toast('Moved to ' + LABEL[next], { duration: 1600 });

    runAfterPendingAdd(id, function () {
      return db.setStatus(id, next);
    })
      .then(function (row) { if (row) Object.assign(item, row); })
      .catch(function (e) {
        item.status = was;
        item.done_at = wasDoneAt;
        renderBoard();
        renderStats();
        toast('Could not move that task. ' + friendlyError(e), { error: true });
      });
  }

  function editItemTitle(id, nextTitle) {
    var item = findItem(id);
    if (!item) return;
    nextTitle = String(nextTitle || '').replace(/\s+/g, ' ').trim();
    if (!nextTitle || nextTitle === item.title) {
      renderBoard();
      return;
    }
    var was = item.title;
    item._dirty = true;
    item.title = nextTitle;
    item.updated_at = new Date().toISOString();
    renderBoard();

    runAfterPendingAdd(id, function () {
      return db.update(id, { title: nextTitle });
    })
      .then(function (row) { if (row) Object.assign(item, row); })
      .catch(function (e) {
        item.title = was;
        renderBoard();
        toast('Could not rename that task. ' + friendlyError(e), { error: true });
      });
  }

  function startEdit(id) {
    var item = findItem(id);
    if (!item) return;
    var card = board.querySelector('.card[data-id="' + id + '"]');
    if (!card) return;
    var titleEl = card.querySelector('.card-title');
    if (!titleEl || card.querySelector('.card-edit-input')) return;

    var input = document.createElement('input');
    input.type = 'text';
    input.className = 'card-edit-input';
    input.maxLength = 200;
    input.value = item.title;
    titleEl.replaceWith(input);
    input.focus();
    input.select();

    var done = false;
    function finish(save) {
      if (done) return;
      done = true;
      if (save) editItemTitle(id, input.value);
      else renderBoard();
    }
    input.addEventListener('keydown', function (e) {
      if (e.key === 'Enter') { e.preventDefault(); finish(true); }
      else if (e.key === 'Escape') { e.preventDefault(); finish(false); }
    });
    input.addEventListener('blur', function () { finish(true); });
  }

  function restoreItem(item, index) {
    state.items.splice(Math.min(index, state.items.length), 0, item);
    renderBoard();
    renderStats();
    db.add({
      id: item.id,
      title: item.title,
      status: item.status,
      kind: item.kind || 'task',
      due_time: item.due_time || null,
      created_at: item.created_at,
      done_at: item.done_at,
      user_id: item.user_id
    }).catch(function (e) {
      state.items = state.items.filter(function (i) { return i.id !== item.id; });
      renderBoard();
      renderStats();
      toast('Could not restore that task. ' + friendlyError(e), { error: true });
    });
  }

  function toggleReminder(id) {
    var item = findItem(id);
    if (!item || item.status === 'done') return;
    var was = item.due_time || null;
    var next = was ? null : '00:00';
    item._dirty = true;
    item.due_time = next;
    renderBoard();
    toast(next ? 'Reminder turned on (12:00 AM).' : 'Reminder turned off.');

    runAfterPendingAdd(id, function () {
      return db.update(id, { due_time: next });
    })
      .then(function (row) { if (row) Object.assign(item, row); })
      .catch(function (e) {
        item.due_time = was;
        renderBoard();
        toast('Could not update reminder. ' + friendlyError(e), { error: true });
      });
  }

  function deleteItem(id) {
    var item = findItem(id);
    if (!item) return;
    var index = state.items.indexOf(item);

    morph(function () {
      state.items = state.items.filter(function (i) { return i.id !== id; });
      renderBoard();
      renderStats();
    });

    runAfterPendingAdd(id, function () {
      return db.remove(id);
    }).then(function () {
      toast('Task deleted', {
        action: 'Undo',
        duration: 5000,
        onAction: function () { restoreItem(item, index); }
      });
    }).catch(function (e) {
      state.items.splice(Math.min(index, state.items.length), 0, item);
      renderBoard();
      renderStats();
      toast('Could not delete that task. ' + friendlyError(e), { error: true });
    });
  }

  function clearDone() {
    var gone = state.items.filter(function (i) { return i.status === 'done' && i.kind !== 'daily'; });
    if (!gone.length) { toast('No regular done tasks to clear (daily tasks reset tomorrow).'); return; }
    var positions = gone.map(function (i) { return state.items.indexOf(i); });

    morph(function () {
      state.items = state.items.filter(function (i) { return !(i.status === 'done' && i.kind !== 'daily'); });
      renderBoard();
      renderStats();
    });

    var failed = [];
    Promise.all(gone.map(function (i, n) {
      return runAfterPendingAdd(i.id, function () { return db.remove(i.id); })
        .catch(function () { failed.push({ item: i, pos: positions[n] }); });
    })).then(function () {
      if (failed.length) {
        failed.forEach(function (f) {
          state.items.splice(Math.min(f.pos, state.items.length), 0, f.item);
        });
        renderBoard();
        renderStats();
        toast('Could not clear ' + failed.length + (failed.length === 1 ? ' task.' : ' tasks.'), { error: true });
        return;
      }
      toast(gone.length + (gone.length === 1 ? ' task' : ' tasks') + ' cleared from done', {
        action: 'Undo',
        duration: 6000,
        onAction: function () {
          gone.forEach(function (item, n) { restoreItem(item, positions[n]); });
        }
      });
    });
  }

  /* ---------- CSV export ---------- */
  function csvCell(v) {
    var s = v === null || v === undefined ? '' : String(v);
    if (/[",\r\n]/.test(s)) return '"' + s.replace(/"/g, '""') + '"';
    return s;
  }

  function exportCSV() {
    if (!state.items.length) {
      toast('Nothing to export yet. Add a task first.', { error: true });
      return;
    }
    var rows = [['Task', 'Type', 'Status', 'Remind', 'Created', 'Completed', 'ID']];
    var order = { todo: 0, doing: 1, done: 2 };
    state.items.slice().sort(function (a, b) {
      if (order[a.status] !== order[b.status]) return order[a.status] - order[b.status];
      return new Date(a.created_at) - new Date(b.created_at);
    }).forEach(function (i) {
      rows.push([
        i.title,
        i.kind === 'daily' ? 'Daily' : 'Task',
        LABEL[i.status] || i.status,
        i.due_time ? formatDueTime(i.due_time) : '',
        csvDate(i.created_at),
        csvDate(i.done_at),
        i.id
      ]);
    });

    var csv = '\ufeff' + rows.map(function (r) { return r.map(csvCell).join(','); }).join('\r\n') + '\r\n';
    var blob = new Blob([csv], { type: 'text/csv;charset=utf-8;' });
    var url = URL.createObjectURL(blob);
    var a = document.createElement('a');
    var d = new Date();
    function p(n) { return (n < 10 ? '0' : '') + n; }
    a.href = url;
    a.download = 'taskmate-tasks-' + d.getFullYear() + '-' + p(d.getMonth() + 1) + '-' + p(d.getDate()) + '.csv';
    document.body.appendChild(a);
    a.click();
    a.remove();
    setTimeout(function () { URL.revokeObjectURL(url); }, 5000);
    toast('CSV saved. Double click it and Excel opens it.', { duration: 4000 });
  }

  /* ---------- daily reset & reminders ---------- */
  var reminderLog = storeJSON('taskmate.reminders', {});

  function resetDailyTasks() {
    if (!state.items.length) return false;
    var now = new Date();
    var changed = false;
    state.items.forEach(function (item) {
      if (item.kind === 'daily' && item.status === 'done' && !isSameLocalDay(item.done_at, now)) {
        item.status = 'todo';
        item.done_at = null;
        item.updated_at = now.toISOString();
        changed = true;
        db.setStatus(item.id, 'todo').catch(function () {});
      }
    });
    return changed;
  }

  var swRegistration = null;

  function registerSW() {
    if (!('serviceWorker' in navigator)) return;
    if (location.protocol !== 'https:' && location.hostname !== 'localhost' && location.hostname !== '127.0.0.1') return;
    navigator.serviceWorker.register('sw.js').then(function (reg) {
      swRegistration = reg;
    }).catch(function () {});
  }

  function updateNotifLabel() {
    var lbl = $('notifLabel');
    if (!lbl || !('Notification' in window)) return;
    lbl.textContent = Notification.permission === 'granted' ? 'Alerts on' : 'Alerts';
  }

  function requestNotifPermission() {
    if (!('Notification' in window)) {
      toast('On iPhone, tap Share -> Add to Home Screen first to enable alerts.', { duration: 5500 });
      return;
    }
    if (Notification.permission === 'granted') {
      toast('Reminder notifications are already enabled.');
      return;
    }
    Notification.requestPermission().then(function (perm) {
      updateNotifLabel();
      if (perm === 'granted') toast('Reminder notifications enabled.');
      else toast('Notifications blocked. In-app alerts will still show.', { duration: 4000 });
    });
  }

  function sendReminder(item, body) {
    toast(item.title + ' — ' + body, { duration: 6500 });
    if (navigator.vibrate) {
      try { navigator.vibrate([180, 80, 180]); } catch (e) {}
    }
    if ('Notification' in window && Notification.permission === 'granted') {
      var opts = { body: item.title + ' (' + body + ')', tag: 'taskmate-' + item.id, renotify: true };
      if (swRegistration && swRegistration.showNotification) {
        swRegistration.showNotification('TaskMate Reminder', opts).catch(function () {});
        return;
      }
      if ('serviceWorker' in navigator && navigator.serviceWorker.ready) {
        navigator.serviceWorker.ready.then(function (reg) {
          if (reg && reg.showNotification) return reg.showNotification('TaskMate Reminder', opts);
        }).catch(function () {});
        return;
      }
      try {
        new Notification('TaskMate Reminder', opts);
      } catch (e) {}
    }
  }

  function checkReminders() {
    if (!state.user) return;
    var hour = new Date().getHours();
    var part = hour < 12 ? 'Morning' : hour < 17 ? 'Afternoon' : 'Evening';
    if (lastHeroKey !== todayKey() + ':' + part) renderHero();
    if (!state.items.length) return;
    if (resetDailyTasks()) {
      renderBoard();
      renderStats();
    }
    var now = Date.now();
    var updated = false;

    state.items.forEach(function (item) {
      if (item.status === 'done' || !item.due_time) return;
      var target = dueTargetForItem(item);
      if (!target) return;
      var targetDay = target.getFullYear() + '-' + (target.getMonth() + 1) + '-' + target.getDate();
      var msLeft = target.getTime() - now;
      var key = item.id + ':' + targetDay + ':' + item.due_time;
      var last = reminderLog[key] || 0;

      if (msLeft <= 0) {
        if (msLeft > -15 * 60000 && (!last || now - last >= 15 * 60000)) {
          reminderLog[key] = now;
          updated = true;
          sendReminder(item, 'Due now (' + formatDueTime(item.due_time) + ')');
        }
        return;
      }

      var isLastHour = msLeft <= 60 * 60000;
      var interval = isLastHour ? 10 * 60000 : 60 * 60000;
      if (!last || now - last >= interval) {
        reminderLog[key] = now;
        updated = true;
        var minsLeft = Math.ceil(msLeft / 60000);
        var msg = minsLeft <= 60
          ? minsLeft + ' min left (due ' + formatDueTime(item.due_time) + ')'
          : Math.ceil(minsLeft / 60) + ' hr left (due ' + formatDueTime(item.due_time) + ')';
        sendReminder(item, msg);
      }
    });

    if (updated) store('taskmate.reminders', JSON.stringify(reminderLog));
  }

  /* ---------- loading ---------- */
  function loadItems() {
    state.loading = true;
    renderBoard();
    return db.list().then(function (items) {
      state.items = items || [];
      resetDailyTasks();
      state.loading = false;
      renderAll(true);
      checkReminders();
    }).catch(function (e) {
      state.loading = false;
      state.items = [];
      renderAll();
      toast('Could not load your tasks. ' + friendlyError(e), { error: true, duration: 6000 });
    });
  }

  /* ============================================================
     AUTH FLOW
     ============================================================ */
  function afterSignIn() {
    showApp();
    renderHero();
    loadItems();
  }

  function handleAuthSubmit(e) {
    e.preventDefault();
    if (state.busy) return;
    var username = $('authUsername').value.trim();
    var pass = $('authPassword').value.trim();
    var signup = state.authMode === 'signup';

    if (!validUsername(username)) {
      showAuthError('Username must be 2–32 characters (letters, numbers, . _ -).');
      $('authUsername').focus();
      return;
    }
    if (!validCode(pass)) {
      showAuthError('Enter a 6-digit numeric code.');
      $('authPassword').focus();
      return;
    }

    var authId = LIVE ? usernameToEmail(username) : username.toLowerCase();

    hideAuthError();
    setAuthBusy(true);

    var run = signup ? db.signUp(authId, pass) : db.signIn(authId, pass);
    Promise.resolve(run).then(function (res) {
      if (signup && LIVE) {
        if (!res || !res.session) {
          setAuthBusy(false);
          setAuthMode('signin');
          showAuthError('Turn off "Confirm email" in Supabase Authentication settings, then try signing in.');
          return;
        }
        setUser(res.session.user);
        toast('Account created. Welcome in.');
        afterSignIn();
        setAuthBusy(false);
        return;
      }
      var session = res && res.session ? res.session : res;
      var user = session && session.user ? session.user : session;
      setUser(user);
      setAuthBusy(false);
      if (!LIVE) toast(signup ? 'Account created. Your board is ready.' : 'Welcome back.');
      afterSignIn();
    }).catch(function (err) {
      setAuthBusy(false);
      showAuthError(friendlyError(err));
    });
  }

  function signOut() {
    closeMenu();
    Promise.resolve(db.signOut()).catch(function () {}).then(function () {
      state.user = null;
      state.items = [];
      hasRendered = false;
      $('authPassword').value = '';
      setAuthMode('signin');
      showAuth();
      toast(LIVE ? 'Signed out.' : 'Left the demo board.');
    });
  }

  /* ---------- account menu ---------- */
  function openMenu() {
    var m = $('accountMenu');
    m.hidden = false;
    $('accountBtn').setAttribute('aria-expanded', 'true');
  }
  function closeMenu() {
    var m = $('accountMenu');
    if (!m || m.hidden) return;
    m.hidden = true;
    $('accountBtn').setAttribute('aria-expanded', 'false');
  }
  function toggleMenu() {
    var m = $('accountMenu');
    if (m.hidden) openMenu(); else closeMenu();
  }

  /* ============================================================
     WIRING
     ============================================================ */
  function wire() {
    on($('themeBtn'), 'click', toggleTheme);
    on($('accountBtn'), 'click', function (e) { e.stopPropagation(); toggleMenu(); });
    on($('signOutBtn'), 'click', signOut);
    on(document, 'click', function (e) {
      var menu = $('accountMenu');
      if (menu && !menu.hidden && !menu.contains(e.target) && !$('accountBtn').contains(e.target)) closeMenu();
      var remPop = $('remPop');
      var remWrap = $('remWrap');
      if (remPop && !remPop.hidden && remWrap && !remWrap.contains(e.target)) {
        remPop.hidden = true;
        $('remToggle').setAttribute('aria-expanded', 'false');
      }
    });
    on(document, 'keydown', function (e) {
      if (e.key === 'Escape') {
        closeMenu();
        var remPop = $('remPop');
        if (remPop && !remPop.hidden) {
          remPop.hidden = true;
          $('remToggle').setAttribute('aria-expanded', 'false');
        }
      }
    });

    on($('bannerClose'), 'click', function () {
      store(LS.banner, '1');
      $('demoBanner').hidden = true;
    });

    on($('notifBtn'), 'click', requestNotifPermission);
    on($('exportBtn'), 'click', exportCSV);
    on($('clearDone'), 'click', clearDone);

    all('.kind-btn').forEach(function (btn) {
      btn.addEventListener('click', function () {
        state.selectedKind = btn.getAttribute('data-kind') || 'task';
        all('.kind-btn').forEach(function (b) {
          b.classList.toggle('active', b === btn);
        });
      });
    });

    function pad2(n) { return (n < 10 ? '0' : '') + n; }

    var customH12 = 12;
    var customMin = 0;
    var customAMPM = 'AM';

    function syncReminderUI() {
      var pill = $('remToggle');
      var text = $('remPillText');
      var sw = $('remSwitch');
      if (pill) pill.classList.toggle('on', state.reminderOn);
      if (sw) sw.setAttribute('aria-checked', state.reminderOn ? 'true' : 'false');
      if (text) text.textContent = state.reminderOn ? 'Remind: ' + formatDueTime(state.dueTime) : 'Remind: Off';

      all('.rem-chip').forEach(function (c) {
        var t = c.getAttribute('data-time');
        c.classList.toggle('active', Boolean(state.reminderOn && t && t === state.dueTime));
      });

      var parts = (state.dueTime || '00:00').split(':');
      var h24 = parseInt(parts[0], 10);
      var mNum = parseInt(parts[1] || '0', 10);
      customAMPM = h24 >= 12 ? 'PM' : 'AM';
      customH12 = h24 % 12 || 12;
      customMin = mNum;

      if ($('remHourVal')) $('remHourVal').textContent = pad2(customH12);
      if ($('remMinVal')) $('remMinVal').textContent = pad2(customMin);
      all('.ampm-btn').forEach(function (b) {
        b.classList.toggle('active', b.getAttribute('data-ampm') === customAMPM);
      });

      var warn = $('remWarn');
      if (warn) {
        if (state.reminderOn && isTimePastToday(state.dueTime)) {
          warn.textContent = formatDueTime(state.dueTime) + ' already passed today — will remind tomorrow.';
          warn.hidden = false;
        } else {
          warn.hidden = true;
          warn.textContent = '';
        }
      }
    }

    function setReminderOn(on) {
      state.reminderOn = Boolean(on);
      if (state.reminderOn && !state.dueTime) state.dueTime = '00:00';
      if (state.reminderOn && 'Notification' in window && Notification.permission === 'default') {
        Notification.requestPermission().then(updateNotifLabel);
      }
      syncReminderUI();
    }

    function applyCustomTime() {
      var h24 = customAMPM === 'PM'
        ? (customH12 === 12 ? 12 : customH12 + 12)
        : (customH12 === 12 ? 0 : customH12);
      state.dueTime = pad2(h24) + ':' + pad2(customMin);
      setReminderOn(true);
    }

    function openReminderPop() {
      var pop = $('remPop');
      if (!pop) return;
      pop.hidden = false;
      $('remToggle').setAttribute('aria-expanded', 'true');
    }

    syncReminderUI();

    var remTapTimer = null;
    on($('remToggle'), 'click', function (e) {
      e.stopPropagation();
      if (remTapTimer) {
        clearTimeout(remTapTimer);
        remTapTimer = null;
        var pop = $('remPop');
        if (pop && !pop.hidden) {
          pop.hidden = true;
          $('remToggle').setAttribute('aria-expanded', 'false');
        } else {
          openReminderPop();
        }
        return;
      }
      remTapTimer = setTimeout(function () {
        remTapTimer = null;
        setReminderOn(!state.reminderOn);
      }, 220);
    });

    on($('remSwitch'), 'click', function () {
      setReminderOn(!state.reminderOn);
    });

    all('.rem-chip').forEach(function (chip) {
      chip.addEventListener('click', function () {
        var preset = chip.getAttribute('data-preset');
        var t = chip.getAttribute('data-time');
        if (preset) {
          var hrs = preset === '+2h' ? 2 : 1;
          var d = new Date(Date.now() + hrs * 3600000);
          var m = Math.round(d.getMinutes() / 5) * 5;
          if (m === 60) { d.setHours(d.getHours() + 1); m = 0; }
          state.dueTime = pad2(d.getHours()) + ':' + pad2(m);
        } else if (t) {
          state.dueTime = t;
        }
        setReminderOn(true);
      });
    });

    on($('remHourUp'), 'click', function () {
      customH12 = customH12 >= 12 ? 1 : customH12 + 1;
      applyCustomTime();
    });
    on($('remHourDown'), 'click', function () {
      customH12 = customH12 <= 1 ? 12 : customH12 - 1;
      applyCustomTime();
    });
    on($('remMinUp'), 'click', function () {
      customMin = (customMin + 5) % 60;
      applyCustomTime();
    });
    on($('remMinDown'), 'click', function () {
      customMin = (customMin - 5 + 60) % 60;
      applyCustomTime();
    });
    all('.ampm-btn').forEach(function (b) {
      b.addEventListener('click', function () {
        customAMPM = b.getAttribute('data-ampm') || 'AM';
        applyCustomTime();
      });
    });

    on(board, 'click', function (e) {
      var btn = e.target.closest ? e.target.closest('.act') : null;
      if (!btn) return;
      var card = btn.closest('.card');
      if (!card) return;
      var id = card.getAttribute('data-id');
      var act = btn.getAttribute('data-act');
      if (act === 'next') moveItem(id, 1);
      else if (act === 'back') moveItem(id, -1);
      else if (act === 'edit') startEdit(id);
      else if (act === 'rem') toggleReminder(id);
      else if (act === 'del') deleteItem(id);
    });

    on(board, 'dblclick', function (e) {
      var titleEl = e.target.closest ? e.target.closest('.card-title') : null;
      if (!titleEl) return;
      var card = titleEl.closest('.card');
      if (card) startEdit(card.getAttribute('data-id'));
    });

    all('.composer').forEach(function (form) {
      form.addEventListener('submit', function (e) {
        e.preventDefault();
        var input = form.querySelector('input[type="text"]');
        var dueTime = state.reminderOn ? (state.dueTime || '00:00') : null;
        if (dueTime && 'Notification' in window && Notification.permission === 'default') {
          Notification.requestPermission().then(updateNotifLabel);
        }
        if (dueTime && isTimePastToday(dueTime)) {
          toast(formatDueTime(dueTime) + ' already passed today — scheduled for tomorrow.', { duration: 4000 });
        }
        addItem(input.value, 'todo', state.selectedKind, dueTime, input);
        input.value = '';
        if ($('remPop')) {
          $('remPop').hidden = true;
          $('remToggle').setAttribute('aria-expanded', 'false');
        }
        input.focus();
      });
    });

    all('.seg').forEach(function (btn) {
      btn.addEventListener('click', function () {
        var col = btn.getAttribute('data-col');
        if (col === state.activeCol) return;
        state.activeCol = col;
        renderActiveColumn();
      });
    });

    on($('authForm'), 'submit', handleAuthSubmit);
    on($('authToggle'), 'click', function () {
      setAuthMode(state.authMode === 'signup' ? 'signin' : 'signup');
      $('authUsername').focus();
    });
    on($('demoEnter'), 'click', function () {
      Demo.signIn('demo').then(function (s) {
        setUser(s);
        toast('Demo board ready. Add, move, export — it all works.');
        afterSignIn();
      });
    });
    on($('revealBtn'), 'click', function () {
      var input = $('authPassword');
      var show = input.type === 'password';
      input.type = show ? 'text' : 'password';
      $('revealBtn').textContent = show ? 'Hide' : 'Show';
      $('revealBtn').setAttribute('aria-label', show ? 'Hide code' : 'Show code');
    });
  }

  /* ============================================================
     BOOT
     ============================================================ */
  function boot() {
    initTheme();
    applyModeCopy();
    setAuthMode('signin');
    registerSW();
    updateNotifLabel();
    wire();
    setInterval(checkReminders, 30000);
    document.addEventListener('visibilitychange', function () {
      if (!document.hidden) checkReminders();
    });

    if (LIVE) {
      Live.connect()
        .then(function () { return Live.session(); })
        .then(function (session) {
          if (session && session.user) {
            setUser(session.user);
            afterSignIn();
          } else {
            state.loading = false;
            showAuth();
          }
        })
        .catch(function (e) {
          state.loading = false;
          showAuth();
          toast(friendlyError(e), { error: true, duration: 7000 });
        });
      return;
    }

    Demo.session().then(function (session) {
      if (session && session.email) {
        setUser(session);
        afterSignIn();
      } else {
        state.loading = false;
        showAuth();
      }
    });
  }

  if (document.readyState === 'loading') document.addEventListener('DOMContentLoaded', boot);
  else boot();
})();
