export const $ = (s, el = document) => el.querySelector(s);
export const esc = s => String(s ?? '').replace(/[&<>"']/g, c => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));

export async function api(url, opts = {}) {
  const o = { ...opts, headers: { ...(opts.body && !(opts.body instanceof FormData) ? { 'Content-Type': 'application/json' } : {}), ...(opts.headers || {}) } };
  if (o.body && !(o.body instanceof FormData) && typeof o.body !== 'string') o.body = JSON.stringify(o.body);
  const r = await fetch(url, o);
  const j = await r.json().catch(() => ({}));
  if (!r.ok) throw new Error(j.error || `Request failed (${r.status})`);
  return j;
}

export function toast(msg, ms = 2600) {
  const t = document.createElement('div');
  t.className = 'toast'; t.textContent = msg;
  document.body.appendChild(t);
  setTimeout(() => t.remove(), ms);
}

const fmt = new Intl.DateTimeFormat(undefined, { month: 'short', day: 'numeric', year: 'numeric' });
export function dateRange(a, b) {
  if (!a) return '';
  const A = new Date(a), B = new Date(b || a);
  if (A.toDateString() === B.toDateString()) return fmt.format(A);
  const sameYear = A.getFullYear() === B.getFullYear();
  const f1 = new Intl.DateTimeFormat(undefined, sameYear ? { month: 'short', day: 'numeric' } : { month: 'short', day: 'numeric', year: 'numeric' });
  return `${f1.format(A)} – ${fmt.format(B)}`;
}

export function recapStats(r) {
  const out = [];
  if (r.days) out.push([r.days, r.days === 1 ? 'day' : 'days']);
  if (r.places?.length) out.push([r.places.length, r.places.length === 1 ? 'place' : 'places']);
  if (r.km) out.push([`${r.km.toLocaleString()} km`, `${Math.round(r.km * 0.621).toLocaleString()} miles`]);
  if (r.photos) out.push([r.photos, 'photos']);
  return out.map(([b, s]) => `<div class="stat"><b>${esc(b)}</b><span>${esc(s)}</span></div>`).join('');
}

export function getLocation(timeout = 8000) {
  return new Promise(res => {
    if (!navigator.geolocation) return res(null);
    navigator.geolocation.getCurrentPosition(p => res({ lat: p.coords.latitude, lng: p.coords.longitude, acc: p.coords.accuracy }), () => res(null), { enableHighAccuracy: true, timeout, maximumAge: 60000 });
  });
}

// Shared header (Memento · Shelf · Albums · Account) and the camera-style Scan button at the bottom.
export function mountChrome(active, { scan = true } = {}) {
  const nav = document.getElementById('nav');
  if (nav) {
    const link = (href, label, key) => `<a href="${href}" class="${active === key ? 'on' : ''}">${label}</a>`;
    nav.className = 'top navbar';
    nav.innerHTML = `<a class="brand" href="/"><img src="/assets/mark-color.png" alt="">Memento</a>
      <nav class="tabs">${link('/shelf', 'Shelf', 'shelf')}${link('/albums', 'Albums', 'albums')}${link('/account', 'Account', 'account')}</nav>`;
  }
  if (scan && !document.querySelector('.scanbar')) {
    const bar = document.createElement('div');
    bar.className = 'scanbar';
    bar.innerHTML = `<a class="shutter" href="/scan" aria-label="Scan a memento"><span></span></a><div class="shutter-label">Scan memento</div>`;
    document.body.appendChild(bar);
    document.body.classList.add('has-scanbar');
  }
}
export const signInUrl = () => '/albums?next=' + encodeURIComponent(location.pathname + location.search);
