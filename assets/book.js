/* book.underscored.au — real client. Talks to the same engine as cal.nateterrence.net.
 *
 * Flow: load /availability.json (busy + held + free) → pick a block → POST /api/hold
 * (atomic Durable Object hold, expiry 120s, renewed while the form is open) →
 * fill name/email → Turnstile → POST /api/book. If the slot is gone we show the
 * reason and refresh availability; we never let a stale grid say a slot is free.
 */
(() => {
  'use strict';

  const SLOT = 30;             // bookable consultation length, minutes
  const STEP = 15;             // drag granularity, minutes
  const HOLD_TTL_MS = 120_000; // matches the server default
  const REFRESH_MS = 20_000;   // poll availability in the background
  const ROWS_PER_HOUR = 2;     // 30-min rows
  const ROW_H = 24;            // px per 30-min row → 48px/hour
  const TZ = 'Australia/Brisbane';

  const API = 'https://cal.nateterrence.net';
  const api = (p) => API + p;

  // Funnel beacon: tells us where people drop off. Fire-and-forget by design —
  // a lost metric must never interrupt a booking, so every error is swallowed.
  const once = new Set();
  function beacon(event) {
    if (once.has(event)) return;
    once.add(event);
    try {
      const body = JSON.stringify({ event });
      if (navigator.sendBeacon) navigator.sendBeacon(api('/api/beacon'), new Blob([body], { type: 'application/json' }));
      else fetch(api('/api/beacon'), { method: 'POST', headers: { 'Content-Type': 'application/json' }, body, keepalive: true }).catch(() => {});
    } catch { /* never let a metric break the page */ }
  }
  beacon('page_view');
  const $ = id => document.getElementById(id);
  const state = {
    rules: null,
    busy: [],     // {start,end} ms
    held: [],     // {start,end} ms (other people's holds)
    free: [],     // {start,end} ms
    weekStart: null,
    dayIdx: 0,
    sel: null,    // {start,end} ms
    holder: crypto.randomUUID(),
    holdExpires: 0,
    holdSlot: null,
    holdTimer: null,
    turnstile: null,
    turnstileToken: null,
    pollTimer: null,
    clockTimer: null,
    busyLookups: null,
  };

  const MIN = 60_000;
  const DAY = 86_400_000;

  // ---------- time helpers ----------
  const fmtTime = (ms) => new Intl.DateTimeFormat('en-AU', { timeZone: TZ, hour: 'numeric', minute: '2-digit' }).format(new Date(ms)).replace(/\s/g, '\u202f');
  const fmtDay = (ms) => new Intl.DateTimeFormat('en-AU', { timeZone: TZ, weekday: 'short', day: 'numeric', month: 'short' }).format(new Date(ms));
  const fmtDayLong = (ms) => new Intl.DateTimeFormat('en-AU', { timeZone: TZ, weekday: 'long', day: 'numeric', month: 'long' }).format(new Date(ms));
  const brisDateKey = (ms) => new Intl.DateTimeFormat('en-CA', { timeZone: TZ, year: 'numeric', month: '2-digit', day: '2-digit' }).format(new Date(ms)); // YYYY-MM-DD
  const brisMinutes = (ms) => {
    const p = Object.fromEntries(new Intl.DateTimeFormat('en-AU', { timeZone: TZ, hour: '2-digit', minute: '2-digit', hourCycle: 'h23' }).formatToParts(new Date(ms)).map(x => [x.type, x.value]));
    return +p.hour * 60 + +p.minute;
  };
  const dayStartMs = (key) => Date.parse(`${key}T00:00:00+10:00`);
  const iso = (ms) => new Date(ms).toISOString();
  const lenLabel = (ms) => { const m = Math.round(ms / MIN); return m >= 60 ? `${Math.floor(m / 60)} h${m % 60 ? ' ' + (m % 60) + ' min' : ''}` : `${m} min`; };
  const overlaps = (a1, a2, list) => list.some(b => a1 < b.end && a2 > b.start);
  const tzLabel = () => 'Brisbane (' + (new Intl.DateTimeFormat('en-AU', { timeZone: TZ, timeZoneName: 'shortOffset' }).format(new Date()).split(' ').pop() || 'UTC+10') + ')';

  // ---------- availability ----------
  async function loadAvailability(fresh = true) {
    // Send our own hold token so the server leaves our own hold out of "held" —
    // otherwise the slot we just picked comes back hatched as "being booked".
    const url = api('/availability.json') + '?holder=' + encodeURIComponent(state.holder);
    const res = await fetch(url, { headers: { Accept: 'application/json' }, cache: fresh ? 'no-store' : 'default' });
    if (!res.ok) throw new Error('Could not load times (' + res.status + ')');
    const d = await res.json();
    state.rules = d.rules;
    state.busy = d.busy.map(b => ({ start: Date.parse(b.start), end: Date.parse(b.end) }));
    state.held = (d.held || []).map(h => ({ start: Date.parse(h.start), end: Date.parse(h.end) }));
    state.free = d.free.map(f => ({ start: Date.parse(f.start), end: Date.parse(f.end) }));
    if (!state.weekStart) initWeek();
    redraw();
  }

  function initWeek() {
    // A rolling 7-day window that opens on the first day with free time (or
    // today, if today still has slots). Fixed Monday–Sunday weeks look empty on
    // a Sunday — the whole grid is past.
    const today = brisDateKey(Date.now());
    const firstFree = state.free.length ? brisDateKey(state.free[0].start) : today;
    state.weekStart = firstFree < today ? today : firstFree;
    state.dayIdx = 0;
  }

  const addDaysKey = (key, n) => {
    const d = dayStartMs(key) + n * DAY;
    return brisDateKey(d);
  };
  function weekStartKey(key) {
    const ms = dayStartMs(key);
    const dow = (new Date(ms).getUTCDay() + 6) % 7; // Monday=0 (offset +10, midnight UTCDay matches Brisbane weekday)
    return addDaysKey(key, -dow);
  }
  const daysOfWeek = (weekKey) => [0, 1, 2, 3, 4, 5, 6].map(i => addDaysKey(weekKey, i));
  // Rolling windows: each is 7 days from the first window start.
  const firstWindowStart = () => {
    const today = brisDateKey(Date.now());
    const firstFree = state.free.length ? brisDateKey(state.free[0].start) : today;
    return firstFree < today ? today : firstFree;
  };
  const weekKeys = () => {
    const last = state.free.length ? brisDateKey(state.free[state.free.length - 1].end - 1) : brisDateKey(Date.now() + 21 * DAY);
    const out = [];
    for (let k = firstWindowStart(); k <= last; k = addDaysKey(k, 7)) out.push(k);
    return out.length ? out : [firstWindowStart()];
  };

  function isBusy(k, a, b) {
    const ms = dayStartMs(k) + a * MIN;
    const me = dayStartMs(k) + b * MIN;
    return overlaps(ms, me, state.busy);
  }
  function isHeld(k, a, b) {
    const ms = dayStartMs(k) + a * MIN;
    const me = dayStartMs(k) + b * MIN;
    return overlaps(ms, me, state.held);
  }
  function isFree(k, a, b) {
    const ms = dayStartMs(k) + a * MIN;
    const me = dayStartMs(k) + b * MIN;
    return state.free.some(f => f.start <= ms && f.end >= me);
  }

  // visible day window: 8:00–18:00, or wider if free slots fall outside
  function windowFor(k) {
    let lo = 8 * 60, hi = 18 * 60;
    const dayA = dayStartMs(k), dayB = dayA + DAY;
    for (const f of state.free) {
      if (f.end <= dayA || f.start >= dayB) continue;
      const a = Math.max(dayA, f.start), b = Math.min(dayB, f.end);
      if (a >= dayB) continue;
      lo = Math.min(lo, brisMinutes(Math.max(a, dayA)));
      const endMin = brisMinutes(b - 1) + 1;
      hi = Math.max(hi, endMin);
    }
    lo = Math.floor(lo / 60) * 60;
    hi = Math.ceil(hi / 60) * 60;
    if (hi <= lo) hi = lo + 600;
    return { lo, hi };
  }

  // ---------- rendering ----------
  function redraw() {
    if (!state.rules) return;
    renderHead();
    renderWeek();
    renderMobile();
    renderNext();
    refreshSummary();
  }

  function renderHead() {
    const weeks = weekKeys();
    state.weekStart = weeks.includes(state.weekStart) ? state.weekStart : weeks[0];
    const w = state.weekStart;
    const today = brisDateKey(Date.now());
    const isThis = w === firstWindowStart();
    $('calTitle').textContent = isThis ? 'Next 7 days' : `${fmtDay(dayStartMs(w))} – ${fmtDay(dayStartMs(addDaysKey(w, 6)))}`;
    const i = weeks.indexOf(w);
    $('prevWeek').disabled = i <= 0;
    $('nextWeek').disabled = i >= weeks.length - 1;
    $('calSub').textContent = `Brisbane time · ${STEP}-minute grid`;
    $('tzLabel').textContent = tzLabel();
  }

  function renderWeek() {
    const week = $('week');
    week.innerHTML = '';
    const days = [0,1,2,3,4,5,6].map(i => addDaysKey(state.weekStart, i));
    const today = brisDateKey(Date.now());

    const corner = document.createElement('div');
    corner.className = 'bweek-col-head';
    corner.style.gridRow = '1'; corner.style.gridColumn = '1'; corner.style.borderBottom = '1px solid var(--rule)';
    corner.innerHTML = '<span style="font-size:10px">Brisbane</span>';
    week.append(corner);

    days.forEach((k, i) => {
      const h = document.createElement('div');
      h.className = 'bweek-col-head' + (k === today ? ' is-today' : '');
      h.style.gridRow = '1'; h.style.gridColumn = String(i + 2);
      const ms = dayStartMs(k);
      h.innerHTML = `${new Intl.DateTimeFormat('en-AU', { timeZone: TZ, weekday: 'short' }).format(new Date(ms))}<b>${new Intl.DateTimeFormat('en-AU', { timeZone: TZ, day: 'numeric' }).format(new Date(ms))}</b>`;
      week.append(h);
    });

    // time gutter uses the widest window across the week
    let lo = 24 * 60, hi = 0;
    days.forEach(k => { const w = windowFor(k); lo = Math.min(lo, w.lo); hi = Math.max(hi, w.hi); });
    const rows = (hi - lo) / SLOT;
    const colH = rows * ROW_H;

    const times = document.createElement('div');
    times.className = 'bweek-times';
    times.style.gridColumn = '1'; times.style.gridRow = '2'; times.style.position = 'relative';
    for (let m = Math.ceil(lo / 60) * 60; m < hi; m += 60) {
      const t = document.createElement('div');
      t.className = 'btime';
      t.style.position = 'absolute';
      t.style.right = '8px';
      t.style.left = '0';
      t.style.top = ((m - lo) / SLOT * ROW_H) + 'px';
      t.textContent = fmtTime(dayStartMs(state.weekStart) + m * MIN);
      times.append(t);
    }
    week.append(times);

    const nowMs = Date.now();
    days.forEach((k, i) => {
      const col = document.createElement('div');
      col.className = 'bcol';
      col.tabIndex = 0;
      col.dataset.key = k;
      col.style.gridColumn = String(i + 2); col.style.gridRow = '2';
      col.style.height = colH + 'px';
      col.setAttribute('role', 'gridcell');
      col.setAttribute('aria-label', fmtDayLong(dayStartMs(k)));

      for (let r = 0; r < rows; r++) {
        const b = document.createElement('div');
        b.className = 'bcol-hour';
        b.style.height = ROW_H + 'px';
        col.append(b);
      }
      // busy strips (from midnight)
      state.busy.forEach(b => {
        const dayA = dayStartMs(k), dayB = dayA + DAY;
        const s = Math.max(b.start, dayA), e = Math.min(b.end, dayB);
        if (e <= s) return;
        const el = document.createElement('div');
        el.className = 'bcol-busy';
        el.style.top = ((brisMinutes(s) - lo) / SLOT * ROW_H) + 'px';
        el.style.height = Math.max(2, ((e - s) / MIN / SLOT * ROW_H)) + 'px';
        col.append(el);
      });
      // other people's holds
      state.held.forEach(b => {
        const dayA = dayStartMs(k), dayB = dayA + DAY;
        const s = Math.max(b.start, dayA), e = Math.min(b.end, dayB);
        if (e <= s) return;
        const el = document.createElement('div');
        el.className = 'bcol-held';
        el.style.top = ((brisMinutes(s) - lo) / SLOT * ROW_H) + 'px';
        el.style.height = Math.max(2, ((e - s) / MIN / SLOT * ROW_H)) + 'px';
        col.append(el);
      });
      // selection
      if (state.sel && brisDateKey(state.sel.start) === k) {
        const el = document.createElement('div');
        el.className = 'bcol-sel';
        el.style.top = ((brisMinutes(state.sel.start) - lo) / SLOT * ROW_H) + 'px';
        el.style.height = Math.max(10, (state.sel.end - state.sel.start) / MIN / SLOT * ROW_H) + 'px';
        el.innerHTML = `${fmtTime(state.sel.start)}<small>${lenLabel(state.sel.end - state.sel.start)}</small>`;
        col.append(el);
      }
      // now line
      if (k === today) {
        const nm = brisMinutes(nowMs);
        if (nm >= lo && nm <= hi) {
          const el = document.createElement('div');
          el.className = 'bcol-now';
          el.style.top = ((nm - lo) / SLOT * ROW_H) + 'px';
          col.append(el);
        }
      }
      week.append(col);
    });
  }

  function renderMobile() {
    const days = [0,1,2,3,4,5,6].map(i => addDaysKey(state.weekStart, i));
    const k = days[state.dayIdx] || days[0];
    $('dayTitle').textContent = fmtDayLong(dayStartMs(k));
    $('prevDay').disabled = state.weekStart === weekKeys()[0] && state.dayIdx === 0;
    $('nextDay').disabled = state.weekStart === weekKeys()[weekKeys().length - 1] && state.dayIdx === 6;
    const slots = $('daySlots'); slots.innerHTML = '';
    const w = windowFor(k);
    for (let m = w.lo; m < w.hi; m += SLOT) {
      const b = document.createElement('button');
      b.type = 'button';
      b.className = 'bslot';
      b.textContent = fmtTime(dayStartMs(k) + m * MIN);
      const free = isFree(k, m, m + SLOT);
      const held = isHeld(k, m, m + SLOT);
      if (!free) { b.classList.add(fromBusy(k, m) ? 'is-busy' : 'is-held'); b.disabled = true; }
      else if (held) { b.classList.add('is-held'); b.disabled = true; }
      if (state.sel && brisDateKey(state.sel.start) === k && brisMinutes(state.sel.start) === m) b.classList.add('is-sel');
      b.addEventListener('click', () => { beacon('slot_selected'); pick(k, m, m + SLOT); });
      slots.append(b);
    }
  }
  function fromBusy(k, m) { return isBusy(k, m, m + SLOT); }

  function renderNext() {
    if (!state.free.length) { $('nextTime').textContent = 'No times'; $('nextSub').textContent = 'Nothing open in the next three weeks.'; return; }
    const f = state.free[0];
    const s = f.start;
    const e = Math.min(f.end, s + SLOT * MIN);
    const isToday = brisDateKey(s) === brisDateKey(Date.now());
    $('nextTime').textContent = `${isToday ? 'Today' : fmtDay(s)}, ${fmtTime(s)}`;
    $('nextSub').textContent = `${fmtDayLong(s)} · ${tzLabel()}`;
    const btn = $('jump');
    btn.disabled = false;
    btn.onclick = () => {
      // jump to its week, pick it (with the drag flow: 30 min)
      state.weekStart = firstWindowStart();
      state.dayIdx = [0,1,2,3,4,5,6].map(i => addDaysKey(state.weekStart, i)).indexOf(brisDateKey(s));
      if (state.dayIdx < 0) { state.weekStart = weekKeys().find(w => brisDateKey(s) >= w && brisDateKey(s) <= addDaysKey(w, 6)) || firstWindowStart(); state.dayIdx = [0,1,2,3,4,5,6].map(i => addDaysKey(state.weekStart, i)).indexOf(brisDateKey(s)); }
      pick(brisDateKey(s), brisMinutes(s), brisMinutes(s) + SLOT);
      $('booking').scrollIntoView({ behavior: 'smooth', block: 'start' });
    };
  }

  // ---------- selection + hold ----------
  async function pick(key, aMin, bMin) {
    const start = dayStartMs(key) + aMin * MIN;
    const end = dayStartMs(key) + bMin * MIN;
    if (!isFree(key, aMin, bMin) || isHeld(key, aMin, bMin)) {
      hint('That time is taken. Pick another.');
      return;
    }
    // Move, don't stack: drop the previous hold before taking the new one, or
    // every slot the booker clicks stays blocked for other people.
    if (state.holdSlot && (state.holdSlot.start !== start || state.holdSlot.end !== end)) {
      await releaseHold();
    }
    // extend up to a free run's end on drag, capped 3h
    state.sel = { start, end };
    redraw();
    setStep(2);
    $('confirm').disabled = true;
    $('formFoot').textContent = 'Holding your time…';
    $('status').textContent = '';
    $('status').className = 'bform-status';
    try {
      await acquireHold(start, end);
    } catch (err) {
      $('formFoot').textContent = 'Could not hold that time. Pick another.';
      return;
    }
  }

  async function acquireHold(start, end) {
    const res = await fetch(api('/api/hold'), {
      method: 'POST', headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ start: iso(start), end: iso(end), holder: state.holder, ttlMs: HOLD_TTL_MS }),
    });
    const out = await res.json().catch(() => ({}));
    if (!out.ok) {
      // someone else got there first
      state.sel = null;
      state.holdSlot = null;
      await refreshNow();
      throw new Error('taken');
    }
    state.holdSlot = { start, end };
    state.holdExpires = out.expires || (Date.now() + HOLD_TTL_MS);
    $('confirm').disabled = false;
    $('formFoot').textContent = 'Held for you. Fill in your details — the hold counts down and renews while you type.';
    showHoldNote();
    startClock();
  }

  function showHoldNote() {
    const el = $('holdNote');
    if (!state.holdSlot) { el.hidden = true; return; }
    el.hidden = false;
    const left = Math.max(0, Math.ceil((state.holdExpires - Date.now()) / 1000));
    el.className = 'bsum-hold' + (left < 20 ? ' is-expiring' : '');
    el.textContent = `Held for you · ${left}s`;
  }

  function startClock() {
    stopClock();
    state.clockTimer = setInterval(async () => {
      if (!state.holdSlot) return;
      const left = state.holdExpires - Date.now();
      if (left <= 0) {
        showHoldNote();
        // renew automatically while the form is still open
        await renewHold();
      } else {
        showHoldNote();
      }
    }, 1000);
  }
  function stopClock() { if (state.clockTimer) clearInterval(state.clockTimer); state.clockTimer = null; }

  async function renewHold() {
    if (!state.holdSlot) return;
    try {
      await acquireHold(state.holdSlot.start, state.holdSlot.end);
    } catch {
      state.holdSlot = null; state.sel = null; stopClock(); $('holdNote').hidden = true; $('confirm').disabled = true;
      $('formFoot').textContent = 'Your hold expired and the time was taken. Pick another.';
      redraw();
    }
  }

  async function releaseHold() {
    if (!state.holdSlot) return;
    const s = state.holdSlot;
    state.holdSlot = null;
    stopClock();
    $('holdNote').hidden = true;
    try {
      await fetch(api('/api/release'), { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ start: iso(s.start), end: iso(s.end), holder: state.holder }) });
    } catch {}
  }

  function refreshSummary() {
    const s = state.sel;
    if (!s) { $('sumWhen').textContent = 'Pick a time on the left'; $('sumMeta').textContent = `${SLOT} minutes · online or phone`; return; }
    $('sumWhen').textContent = `${fmtDayLong(s.start)}, ${fmtTime(s.start)}`;
    $('sumMeta').textContent = `${lenLabel(s.end - s.start)} · online or phone · ${tzLabel()}`;
  }

  function setStep(n) { [1, 2, 3].forEach(i => $('step' + i).classList.toggle('is-active', i === n)); }
  function hint(t) { $('calHint').innerHTML = t; }

  async function refreshNow() {
    try { await loadAvailability(true); } catch {}
  }

  // ---------- week drag on desktop ----------
  const weekEl = $('week');
  let drag = null;
  const yToMin = (col, clientY) => {
    const r = col.getBoundingClientRect();
    const days = [0,1,2,3,4,5,6].map(i => addDaysKey(state.weekStart, i));
    let lo = 24 * 60, hi = 0; days.forEach(k => { const w = windowFor(k); lo = Math.min(lo, w.lo); hi = Math.max(hi, w.hi); });
    const frac = Math.min(1, Math.max(0, (clientY - r.top) / r.height));
    return lo + frac * (hi - lo);
  };
  weekEl.addEventListener('pointerdown', e => {
    const col = e.target.closest('.bcol'); if (!col) return;
    const m = yToMin(col, e.clientY);
    drag = { col, key: col.dataset.key, anchor: Math.floor(m / STEP) * STEP, moved: false };
    col.setPointerCapture?.(e.pointerId);
    e.preventDefault();
  });
  weekEl.addEventListener('pointermove', e => {
    if (!drag) return;
    const m = yToMin(drag.col, e.clientY);
    const a = Math.min(drag.anchor, Math.floor(m / STEP) * STEP);
    const b = Math.max(drag.anchor + STEP, Math.ceil(m / STEP) * STEP);
    if (b - a > STEP) drag.moved = true;
    clearDrag(drag.col);
    showDragBlock(drag.col, a, b);
  });
  function endWeekDrag(e) {
    if (!drag) return;
    const d = drag; drag = null;
    clearDrag(d.col);
    let m = yToMin(d.col, e.clientY);
    let a, b;
    if (!d.moved) { a = Math.floor(m / STEP) * STEP; b = a + SLOT; }
    else { a = Math.min(d.anchor, Math.floor(m / STEP) * STEP); b = Math.max(d.anchor + STEP, Math.ceil(m / STEP) * STEP); }
    // clamp to a free run starting at a
    a = Math.max(a, 0); b = Math.min(b, 24 * 60);
    if (!isFree(d.key, a, Math.min(b, a + STEP))) {
      const n = nextFree(d.key, a);
      if (n === null) { hint('Nothing free there. Try another day.'); return; }
      a = n; b = a + SLOT;
    }
    while (b + STEP <= 24 * 60 && isFree(d.key, a, b + STEP) && b - a < 180) b += STEP;
    if (!isFree(d.key, a, b)) b = a + SLOT;
    pick(d.key, a, b);
  }
  weekEl.addEventListener('pointerup', endWeekDrag);
  weekEl.addEventListener('pointercancel', () => { if (drag) { clearDrag(drag.col); drag = null; } });
  weekEl.addEventListener('keydown', e => {
    const col = e.target.closest('.bcol'); if (!col || (e.key !== 'Enter' && e.key !== ' ')) return;
    e.preventDefault();
    const n = nextFree(col.dataset.key, 0);
    if (n !== null) pick(col.dataset.key, n, n + SLOT);
  });
  function nextFree(key, from) {
    for (let m = Math.max(0, from); m + SLOT <= 24 * 60; m += STEP) if (isFree(key, m, m + SLOT)) return Math.floor(m / STEP) * STEP;
    return null;
  }
  function showDragBlock(col, a, b) {
    const el = document.createElement('div');
    el.className = 'bcol-drag';
    const days = [0,1,2,3,4,5,6].map(i => addDaysKey(state.weekStart, i));
    let lo = 24 * 60, hi = 0; days.forEach(k => { const w = windowFor(k); lo = Math.min(lo, w.lo); hi = Math.max(hi, w.hi); });
    el.style.top = ((a - lo) / SLOT * ROW_H) + 'px';
    el.style.height = ((b - a) / SLOT * ROW_H) + 'px';
    el.dataset.drag = '1';
    col.append(el);
  }
  function clearDrag(col) { col.querySelectorAll('[data-drag]').forEach(x => x.remove()); }

  // ---------- Turnstile ----------
  // The widget is rendered once on page load (not lazily at confirm time) so the
  // human check is normally already solved by the time the booker clicks. That
  // removes the "Human check failed" dead end at the worst possible moment.
  const SITEKEY = '0x4AAAAAAG4WFSj_nTLwZ3-P'; // book.underscored.au widget
  function renderTurnstile() {
    if (!window.turnstile || state.turnstile !== null) return;
    try {
      state.turnstile = window.turnstile.render('#turnstile-box', {
        sitekey: SITEKEY, appearance: 'interaction-only', execution: 'execute',
        callback: t => { state.turnstileToken = t; state.turnstileAt = Date.now(); },
        'expired-callback': () => { state.turnstileToken = null; state.turnstileAt = 0; },
        'error-callback': () => { state.turnstileToken = null; state.turnstileAt = 0; },
      });
      window.turnstile.execute(state.turnstile);
    } catch { /* retried on confirm */ }
  }

  function solveTurnstile() {
    return new Promise((resolve, reject) => {
      if (!window.turnstile) return reject(new Error('Human check did not load. Refresh and try again.'));
      // A pre-solved token is only good for ~5 min and is single-use, so a token
      // from page load is stale by the time a slow booker clicks confirm.
      const fresh = state.turnstileToken && Date.now() - (state.turnstileAt || 0) < 240_000;
      if (fresh) return resolve(state.turnstileToken);
      renderTurnstile();
      let done = false;
      const finish = (fn, arg) => { if (done) return; done = true; fn(arg); };
      try {
        if (state.turnstile === null) return reject(new Error('Human check could not start. Refresh and try again.'));
        window.turnstile.reset(state.turnstile);
        const prev = state.turnstileToken;
        const t = setInterval(() => {
          if (state.turnstileToken && state.turnstileToken !== prev) { clearInterval(t); finish(resolve, state.turnstileToken); }
        }, 250);
        window.turnstile.execute(state.turnstile, { action: 'book' });
        // Invisible widgets usually resolve in under 2s; don't hang the form.
        setTimeout(() => { clearInterval(t); finish(reject, new Error('Human check timed out. Try again.')); }, 15000);
      } catch (err) { finish(reject, err); }
    });
  }


  // ---------- submit ----------
  const formEl = $('form');
  if (formEl) formEl.addEventListener('focusin', () => beacon('form_started'), { once: true });

  $('form').addEventListener('submit', async (e) => {
    e.preventDefault();
    if (!state.sel || !state.holdSlot) return;
    const name = $('fname').value.trim();
    const email = $('femail').value.trim();
    const company = $('fcompany').value.trim();
    const workflow = $('fworkflow').value.trim();
    if (!name) { $('fname').focus(); setStatus('Add your name.', true); return; }
    if (!/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email)) { $('femail').focus(); setStatus('Add a valid email.', true); return; }

    $('confirm').disabled = true;
    setStatus('Booking…', false);
    // Turnstile is best-effort: if it can't be solved we still submit, and the
    // server decides using its own proof (a live hold on this slot + rate limit).
    // A flaky bot check must never be the reason a real customer can't book.
    let token = null;
    try { token = await solveTurnstile(); } catch { token = null; }

    const note = [workflow && `Workflow: ${workflow}`, company && `Company: ${company}`].filter(Boolean).join('\n') || 'Consultation';
    const s = state.sel;
    try {
      const res = await fetch(api('/api/book'), {
        method: 'POST', headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ start: iso(s.start), end: iso(s.end), name, email, note, turnstileToken: token, holder: state.holder }),
      });
      const out = await res.json().catch(() => ({}));
      if (!res.ok || !out.ok) {
        const err = new Error(out.error || `HTTP ${res.status}`);
        err.status = res.status;
        throw err;
      }
      // success
      state.holdSlot = null; stopClock(); $('holdNote').hidden = true;
      setStep(3);
      $('doneWhen').textContent = `${fmtDayLong(s.start)}, ${fmtTime(s.start)} – ${fmtTime(s.end)} (${lenLabel(s.end - s.start)})`;
      $('doneEmail').textContent = email;
      $('doneLen').textContent = lenLabel(s.end - s.start);
      $('doneNote').textContent = out.emails && out.emails[0] && !out.emails[0].ok
        ? 'It is in our calendar, but the invite email did not send. We will follow up.'
        : 'Something changed? Reply to the invite. The time is in our calendar now.';
      document.querySelector('.bhero').hidden = true;
      $('booking').hidden = true;
      $('done').hidden = false;
      window.scrollTo({ top: 0 });
    } catch (err) {
      if (err.status === 409) {
        setStatus('That time was taken a moment ago. Pick another.', true);
        state.sel = null; state.holdSlot = null; stopClock(); $('holdNote').hidden = true;
        $('confirm').disabled = true;
        await refreshNow();
        setStep(1);
        return;
      }
      setStatus(err.message || 'Something went wrong. Try again.', true);
      $('confirm').disabled = false;
      state.turnstileToken = null;
      if (state.turnstile !== null && window.turnstile) window.turnstile.reset(state.turnstile);
    }
  });
  function setStatus(t, isErr) { const el = $('status'); el.textContent = t; el.className = 'bform-status' + (isErr ? ' is-error' : ''); }

  // ---------- nav + done ----------
  $('prevWeek').addEventListener('click', () => { const w = weekKeys(); const i = w.indexOf(state.weekStart); if (i > 0) { state.weekStart = w[i - 1]; renderHead(); redraw(); } });
  $('nextWeek').addEventListener('click', () => { const w = weekKeys(); const i = w.indexOf(state.weekStart); if (i < w.length - 1) { state.weekStart = w[i + 1]; renderHead(); redraw(); } });
  $('prevDay').addEventListener('click', () => { if (state.dayIdx > 0) { state.dayIdx--; renderMobile(); } });
  $('nextDay').addEventListener('click', () => {
    const w = weekKeys();
    if (state.dayIdx < 6) state.dayIdx++;
    else { const i = w.indexOf(state.weekStart); if (i < w.length - 1) { state.weekStart = w[i + 1]; state.dayIdx = 0; renderHead(); renderWeek(); } }
    renderMobile();
  });
  $('again').addEventListener('click', async () => {
    await releaseHold();
    state.sel = null;
    $('done').hidden = true;
    document.querySelector('.bhero').hidden = false;
    $('booking').hidden = false;
    setStep(1); $('confirm').disabled = true; $('formFoot').textContent = 'Pick a time above and the button wakes up.';
    $('calHint').textContent = 'Click a free block to pick it. Drag down to make it longer.';
    setStatus('', false);
    await refreshNow();
  });

  // release on unload
  window.addEventListener('pagehide', () => { if (state.holdSlot) navigator.sendBeacon(api('/api/release'), new Blob([JSON.stringify({ start: iso(state.holdSlot.start), end: iso(state.holdSlot.end), holder: state.holder })], { type: 'application/json' })); });

  // ---------- init ----------
  async function init() {
    try {
      const cfg = await fetch(api('/config.json')).then(r => r.json());
      state.config = cfg;
    } catch { state.config = {}; }
    await loadAvailability(false);
    // Solve the human check up front so confirming is never blocked on it.
    renderTurnstile();
    // background refresh so a slot someone else took disappears within seconds
    state.pollTimer = setInterval(async () => {
      if ($('done').hidden === false) return;
      try {
        const before = JSON.stringify({ b: state.busy, h: state.held, f: state.free });
        await loadAvailability(true);
        const after = JSON.stringify({ b: state.busy, h: state.held, f: state.free });
        if (before !== after) {
          // if our selection disappeared, tell the user
          if (state.sel && !state.holdSlot) {
            const k = brisDateKey(state.sel.start), a = brisMinutes(state.sel.start), b2 = a + Math.round((state.sel.end - state.sel.start) / MIN);
            if (!isFree(k, a, b2) && $('formFoot').textContent.includes('Held')) {
              state.sel = null; $('confirm').disabled = true; setStatus('Your time was taken. Pick another.', true);
            }
          }
        }
      } catch {}
    }, REFRESH_MS);
  }
  init();
})();
