// Fast photo uploads: shrink each photo on the phone before sending it, and send several at once.
// The photo's date and location are read first, because the shrunken copy no longer carries them.
import { parse as readExif, gps as readGps } from '/vendor/exifr-lite.js';

const MAX = 2000;       // the server keeps a 2000-pixel copy, so sending more is wasted data
const QUALITY = 0.86;

async function readMeta(file) {
  const meta = {};
  try {
    const tags = await readExif(file, { tiff: true, exif: true, gps: false, xmp: false, reviveValues: false });
    const raw = tags?.DateTimeOriginal || tags?.CreateDate;
    if (typeof raw === 'string') meta.taken = raw;           // "2027:04:02 10:00:00", read on the server like before
  } catch {}
  try {
    const g = await readGps(file);
    if (g && Number.isFinite(g.latitude) && Number.isFinite(g.longitude)) { meta.lat = g.latitude; meta.lng = g.longitude; }
  } catch {}
  return meta;
}

async function shrink(file) {
  // createImageBitmap applies the photo's rotation (the default in current browsers).
  const bmp = await createImageBitmap(file, { imageOrientation: 'from-image' });
  const scale = Math.min(1, MAX / Math.max(bmp.width, bmp.height));
  const w = Math.round(bmp.width * scale), h = Math.round(bmp.height * scale);
  const canvas = document.createElement('canvas');
  canvas.width = w; canvas.height = h;
  canvas.getContext('2d').drawImage(bmp, 0, 0, w, h);
  bmp.close?.();
  const blob = await new Promise(r => canvas.toBlob(r, 'image/jpeg', QUALITY));
  canvas.width = canvas.height = 0; // free memory on phones
  if (!blob) throw new Error('encode failed');
  return blob;
}

// Returns { blob, name, meta }. If the browser can't decode the file, the original is sent and the server handles it.
export async function preparePhoto(file) {
  const meta = await readMeta(file);
  try {
    const blob = await shrink(file);
    return { blob: blob.size < file.size ? blob : file, name: (file.name || 'photo').replace(/\.[^.]+$/, '') + '.jpg', meta };
  } catch {
    return { blob: file, name: file.name || 'photo', meta };
  }
}

// Shrinks and uploads files with a few requests in flight at once.
// onProgress({ prepared, uploaded, total }) is called as things move.
export async function uploadPhotos(url, files, onProgress, { perRequest = 4, parallel = 3 } = {}) {
  const total = files.length;
  let next = 0, prepared = 0, uploaded = 0, added = 0, failed = 0;
  const report = () => onProgress?.({ prepared, uploaded, total });
  async function worker() {
    while (next < total) {
      const batch = files.slice(next, next + perRequest); next += batch.length;
      const ready = [];
      for (const f of batch) { ready.push(await preparePhoto(f)); prepared++; report(); }
      const fd = new FormData();
      fd.append('meta', JSON.stringify(ready.map(r => r.meta)));
      for (const r of ready) fd.append('photos', r.blob, r.name);
      try {
        const res = await fetch(url, { method: 'POST', body: fd });
        const j = await res.json().catch(() => ({}));
        if (!res.ok) throw new Error(j.error || 'Upload failed');
        added += j.added; failed += j.failed.length;
      } catch { failed += batch.length; }
      uploaded += batch.length; report();
    }
  }
  await Promise.all(Array.from({ length: Math.min(parallel, Math.ceil(total / perRequest)) }, worker));
  return { added, failed };
}
