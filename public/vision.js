// On-device object recognition. Runs entirely in the browser; frames never leave the phone.
// Model: DINOv2-small (quantized, ~25 MB, downloaded once and cached by the browser).
import { pipeline, RawImage, env } from 'https://cdn.jsdelivr.net/npm/@huggingface/transformers@3.8.1';

env.allowLocalModels = false;
const MODEL = 'Xenova/dinov2-small';
let extractor = null;

export async function loadModel(onProgress) {
  if (extractor) return extractor;
  extractor = await pipeline('image-feature-extraction', MODEL, {
    dtype: 'q8',
    progress_callback: p => {
      if (onProgress && p.status === 'progress' && p.total) onProgress(Math.round((p.loaded / p.total) * 100));
    }
  });
  return extractor;
}

// Crop the middle of the camera frame (where the user aims) to a square.
export function grabFrame(video, canvas, size = 224, crop = 0.7) {
  const vw = video.videoWidth, vh = video.videoHeight;
  const s = Math.min(vw, vh) * crop;
  canvas.width = size; canvas.height = size;
  canvas.getContext('2d').drawImage(video, (vw - s) / 2, (vh - s) / 2, s, s, 0, 0, size, size);
  return canvas;
}

export async function embed(canvas) {
  const image = RawImage.fromCanvas(canvas);
  let t;
  try {
    t = await extractor(image, { pool: true }); // pooled CLS embedding
  } catch {
    t = await extractor(image);                 // fall back to the first token of the last layer
  }
  const dims = t.dims, data = t.data;
  const width = dims[dims.length - 1];
  const v = Array.from(data.slice(0, width));
  const n = Math.hypot(...v) || 1;
  return v.map(x => x / n);
}

export const cosine = (a, b) => { let s = 0; for (let i = 0; i < a.length; i++) s += a[i] * b[i]; return s; };

// Score one frame against each object: its best match among the object's enrolled views.
export function rank(vec, objects) {
  return objects
    .map(o => ({ ...o, score: Math.max(...o.vectors.map(v => cosine(vec, v))) }))
    .sort((a, b) => b.score - a.score);
}

export async function startCamera(video) {
  const stream = await navigator.mediaDevices.getUserMedia({
    video: { facingMode: { ideal: 'environment' }, width: { ideal: 1280 }, height: { ideal: 720 } }, audio: false
  });
  video.srcObject = stream;
  video.setAttribute('playsinline', '');
  video.muted = true;
  await video.play();
  return () => stream.getTracks().forEach(t => t.stop());
}
