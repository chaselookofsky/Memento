// Shared "teach the camera" sheet, used when creating a memento and when re-teaching one at home.
import { $ } from '/common.js';

let vision = null;

// Opens the camera, captures several views, and resolves with { vectors, photo } (photo: a JPEG Blob),
// or null if the person cancels.
export function teachObject({ title = 'Teach the camera', intro = 'Fill the dashed box with the object, press Start, then slowly move around it for a few seconds.' } = {}) {
  return new Promise(resolve => {
    const wrap = document.createElement('div');
    wrap.className = 'modal';
    wrap.innerHTML = `<div class="card">
      <h2>${title}</h2>
      <p class="muted small">${intro}</p>
      <div class="aim"><video class="cam" playsinline muted></video></div>
      <div class="progress" style="margin:10px 0"><div data-prog></div></div>
      <div class="muted small" data-status>Loading the recognition model (about 25 MB, first time only)…</div>
      <div class="row actions"><button class="primary" data-start disabled>Start</button><button data-cancel>Cancel</button></div>
    </div>`;
    document.body.appendChild(wrap);
    const video = wrap.querySelector('video'), status = wrap.querySelector('[data-status]'), start = wrap.querySelector('[data-start]');
    let stop = null, done = false;
    const finish = result => { if (done) return; done = true; stop?.(); wrap.remove(); resolve(result); };
    wrap.querySelector('[data-cancel]').onclick = () => finish(null);

    (async () => {
      try {
        vision = vision || await import('/vision.js');
        stop = await vision.startCamera(video);
        await vision.loadModel(p => { status.textContent = `Loading the recognition model… ${p}%`; });
        status.textContent = 'Ready. Fill the box with the object and press Start.';
        start.disabled = false;
      } catch (err) {
        status.textContent = 'Could not start the camera or model: ' + err.message;
      }
    })();

    start.onclick = async () => {
      start.disabled = true;
      const snap = document.createElement('canvas');
      vision.grabFrame(video, snap, 800, 0.85);
      const photo = await new Promise(r => snap.toBlob(r, 'image/jpeg', 0.85));
      const canvas = document.createElement('canvas'), vectors = [], N = 14;
      for (let i = 0; i < N; i++) {
        status.textContent = `Capturing view ${i + 1} of ${N}… keep moving slowly around it.`;
        vectors.push(await vision.embed(vision.grabFrame(video, canvas)));
        wrap.querySelector('[data-prog]').style.width = `${Math.round((i + 1) / N * 100)}%`;
        await new Promise(r => setTimeout(r, 250));
      }
      finish({ vectors, photo });
    };
  });
}

export async function shareLink(url, title) {
  if (navigator.share) {
    try { await navigator.share({ title, text: title, url }); return 'shared'; } catch (e) { if (e.name === 'AbortError') return 'cancelled'; }
  }
  await navigator.clipboard.writeText(url);
  return 'copied';
}
