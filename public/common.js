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
