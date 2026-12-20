/* Cancel page client. Lives on book.underscored.au so the page looks like
 * Underscored; talks to the booking engine cross-origin.
 *
 * The signed (r, t) pair comes from the email link, so the page never needs a
 * credential of its own — the API just checks the signature.
 */
(() => {
  'use strict';

  const API = 'https://cal.nateterrence.net';
  const api = (p) => API + p;
  const $ = (id) => document.getElementById(id);

  // GitHub Pages serves /cancel from cancel.html, so the booking id rides in the
  // query string rather than the path (there is no /cancel/<id> directory).
  const qs = new URLSearchParams(location.search);
  const id = (qs.get('id') || '').toUpperCase();
  const r = qs.get('r') || '';
  const t = qs.get('t') || '';

  const show = (which) => {
    ['loading', 'invalid', 'confirm', 'done', 'already'].forEach((s) => {
      $(s).hidden = s !== which;
    });
  };

  function fail(msg) {
    $('invalid').querySelector('.bcancel-sub').textContent = msg;
    show('invalid');
  }

  function fmtWhen(ms, endMs) {
    const d = new Intl.DateTimeFormat('en-AU', { timeZone: 'Australia/Brisbane', weekday: 'long', day: 'numeric', month: 'long' }).format(new Date(ms));
    const tm = new Intl.DateTimeFormat('en-AU', { timeZone: 'Australia/Brisbane', hour: 'numeric', minute: '2-digit' }).format(new Date(ms));
    const te = new Intl.DateTimeFormat('en-AU', { timeZone: 'Australia/Brisbane', hour: 'numeric', minute: '2-digit' }).format(new Date(endMs));
    return `${d}, ${tm} – ${te} Brisbane time`;
  }

  async function load() {
    if (!id || !/^[0-9A-F-]{36}$/.test(id) || !r || !t) {
      return fail('This link is missing part of its address. Copy the whole link from the invite email, or reply to it and we\u2019ll cancel for you.');
    }
    let out;
    try {
      const res = await fetch(api(`/api/cancel/${id}?r=${encodeURIComponent(r)}&t=${encodeURIComponent(t)}`), { headers: { Accept: 'application/json' } });
      out = await res.json();
    } catch {
      return fail('We couldn\u2019t reach the calendar just now. Try again in a moment.');
    }
    if (!out.ok) return fail('That link doesn\u2019t work \u2014 it may have expired, or the consultation was already removed. Reply to the invite email and we\u2019ll sort it.');

    const b = out.booking;
    $('when').textContent = b.when;
    $('what').textContent = `${b.title} with ${b.withName}`;
    if (b.status === 'cancelled') {
      $('alreadyWhen').textContent = b.when;
      return show('already');
    }
    show('confirm');
  }

  $('doCancel').addEventListener('click', async () => {
    const btn = $('doCancel');
    const status = $('status');
    btn.disabled = true;
    status.className = 'bform-status';
    status.textContent = 'Cancelling\u2026';
    try {
      const res = await fetch(api(`/api/cancel/${id}`), {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ r, t }),
      });
      const out = await res.json();
      if (!out.ok) throw new Error(out.error || 'Could not cancel');
      $('doneWhen').textContent = fmtWhen(Date.parse(out.booking.start), Date.parse(out.booking.end));
      show('done');
      window.scrollTo({ top: 0, behavior: 'smooth' });
    } catch (err) {
      btn.disabled = false;
      status.className = 'bform-status is-error';
      status.textContent = err.message || 'That didn\u2019t go through. Try again, or reply to the invite email.';
    }
  });

  load();
})();
