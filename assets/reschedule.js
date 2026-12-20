/* Reschedule page client. Sits beside cancel.js so a booking can be MOVED
 * rather than destroyed — cancelling and rebooking loses the slot and reads
 * as a worse outcome for both sides.
 *
 * Same signed (r, t) pair as the cancel link: the link is the credential.
 */
(() => {
  'use strict';

  const API = 'https://cal.nateterrence.net';
  const api = (p) => API + p;
  const $ = (id) => document.getElementById(id);

  const qs = new URLSearchParams(location.search);
  const id = (qs.get('id') || '').toUpperCase();
  const r = qs.get('r') || '';
  const t = qs.get('t') || '';

  const show = (which) => {
    ['loading', 'invalid', 'pick', 'done'].forEach((s) => {
      $(s).hidden = s !== which;
    });
  };

  function fmtWhen(ms, endMs) {
    const d = new Intl.DateTimeFormat('en-AU', { timeZone: 'Australia/Brisbane', weekday: 'long', day: 'numeric', month: 'long' }).format(new Date(ms));
    const tm = new Intl.DateTimeFormat('en-AU', { timeZone: 'Australia/Brisbane', hour: 'numeric', minute: '2-digit' }).format(new Date(ms));
    const te = new Intl.DateTimeFormat('en-AU', { timeZone: 'Australia/Brisbane', hour: 'numeric', minute: '2-digit' }).format(new Date(endMs));
    return `${d}, ${tm} – ${te} Brisbane time`;
  }

  const fmtDay = (ms) =>
    new Intl.DateTimeFormat('en-AU', { timeZone: 'Australia/Brisbane', weekday: 'short', day: 'numeric', month: 'short' }).format(new Date(ms));
  const fmtTime = (ms) =>
    new Intl.DateTimeFormat('en-AU', { timeZone: 'Australia/Brisbane', hour: 'numeric', minute: '2-digit' }).format(new Date(ms));

  let chosen = null;
  let booking = null;
  let lengthMin = 30;

  function pick(btn, start, end) {
    chosen = { start, end };
    [...$('reschedGrid').querySelectorAll('.resched-slot')].forEach((b) => b.classList.remove('is-picked'));
    btn.classList.add('is-picked');
    $('doMove').disabled = false;
    $('status').textContent = '';
    $('status').className = 'bform-status';
  }

  function renderSlots(free) {
    const grid = $('reschedGrid');
    grid.textContent = '';
    if (!free.length) {
      grid.innerHTML = '<p class="resched-empty">No times free in the next fortnight. Reply to the invite email and we&rsquo;ll find one.</p>';
      return;
    }
    let lastDay = '';
    for (const s of free) {
      const day = fmtDay(s.start);
      if (day !== lastDay) {
        lastDay = day;
        const h = document.createElement('p');
        h.className = 'resched-day';
        h.textContent = day;
        grid.appendChild(h);
      }
      const b = document.createElement('button');
      b.type = 'button';
      b.className = 'resched-slot';
      b.textContent = fmtTime(s.start);
      b.addEventListener('click', () => pick(b, s.start, s.end));
      grid.appendChild(b);
    }
  }

  async function load() {
    if (!id || !/^[0-9A-F-]{36}$/.test(id) || !r || !t) {
      show('invalid');
      return;
    }
    let out;
    try {
      const res = await fetch(api(`/api/cancel/${id}?r=${encodeURIComponent(r)}&t=${encodeURIComponent(t)}`), { headers: { Accept: 'application/json' }, cache: 'no-store' });
      out = await res.json();
    } catch {
      $('invalid').querySelector('.bcancel-sub').textContent = 'We couldn’t reach the calendar just now. Try again in a moment.';
      show('invalid');
      return;
    }
    if (!out.ok) {
      show('invalid');
      return;
    }
    if (out.booking.status === 'cancelled') {
      $('invalid').querySelector('.bcancel-sub').textContent = 'This consultation was already cancelled. Book a new time at book.underscored.au.';
      show('invalid');
      return;
    }

    booking = out.booking;
    const start = Date.parse(booking.start);
    const end = Date.parse(booking.end);
    lengthMin = Math.round((end - start) / 60000) || 30;

    $('currentWhen').textContent = `Currently ${fmtWhen(start, end)}.`;
    $('keepLink').href = `https://book.underscored.au/`;
    show('pick');

    // Availability for the next fortnight, so a move is never a leap of faith.
    const from = new Date(Date.now() + 60 * 60 * 1000).toISOString();
    const to = new Date(Date.now() + 14 * 24 * 60 * 60 * 1000).toISOString();
    try {
      const res = await fetch(api(`/availability.json?from=${encodeURIComponent(from)}&to=${encodeURIComponent(to)}`), { headers: { Accept: 'application/json' }, cache: 'no-store' });
      const avail = await res.json();
      const free = (avail.free || []).filter((s) => {
        const st = Date.parse(s.start);
        const en = Date.parse(s.end);
        // Only show slots that fit the existing meeting length.
        return Math.round((en - st) / 60000) >= lengthMin && st !== start;
      });
      renderSlots(free);
    } catch {
      $('reschedGrid').innerHTML = '<p class="resched-empty">Couldn’t load times just now. Try again in a moment.</p>';
    }
  }

  $('doMove').addEventListener('click', async () => {
    if (!chosen) return;
    const btn = $('doMove');
    const status = $('status');
    btn.disabled = true;
    status.className = 'bform-status';
    status.textContent = 'Moving…';
    try {
      const res = await fetch(api(`/api/reschedule/${id}`), {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ r, t, start: chosen.start, end: chosen.end }),
      });
      const out = await res.json();
      if (!out.ok) throw new Error(out.error || 'Could not move');
      $('doneWhen').textContent = fmtWhen(Date.parse(out.booking.start), Date.parse(out.booking.end));
      $('doneStatus').textContent = '';
      show('done');
      window.scrollTo({ top: 0, behavior: 'smooth' });
    } catch (err) {
      btn.disabled = false;
      status.className = 'bform-status is-error';
      status.textContent = err.message || 'That didn’t go through. Try again, or reply to the invite email.';
    }
  });

  load();
})();
