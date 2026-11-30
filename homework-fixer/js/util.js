export const $ = (sel, root = document) => root.querySelector(sel);
export const $$ = (sel, root = document) => [...root.querySelectorAll(sel)];

export const clamp = (n, min, max) => Math.max(min, Math.min(max, n));
export const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

export function escapeHtml(s) {
  return String(s ?? '').replace(/[&<>"']/g, (c) => ({
    '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;',
  }[c]));
}

export function fmtBytes(n) {
  if (!Number.isFinite(n) || n < 0) return '—';
  if (n < 1024) return `${n} B`;
  const units = ['KB', 'MB', 'GB'];
  let v = n / 1024;
  let i = 0;
  while (v >= 1024 && i < units.length - 1) { v /= 1024; i++; }
  return `${v.toFixed(v >= 10 ? 1 : 2)} ${units[i]}`;
}

export function extOf(name = '') {
  const m = /\.([a-z0-9]+)$/i.exec(name);
  return m ? m[1].toLowerCase() : '';
}

export function baseOf(name = '') {
  return name.replace(/\.[^.]+$/, '') || 'file';
}

export function safeFilename(name, fallback = 'clean-file') {
  let s = String(name || '')
    .replace(/[\\/:*?"<>|\u0000-\u001f]/g, '-')
    .replace(/\s+/g, ' ')
    .replace(/^\.+/, '')
    .trim()
    .slice(0, 160);
  return s || fallback;
}

export function withExt(name, ext) {
  const clean = safeFilename(name);
  const want = ext.replace(/^\./, '').toLowerCase();
  const have = extOf(clean);
  if (have === want) return clean;
  if (have) return clean.replace(/\.[^.]+$/, `.${want}`);
  return `${clean}.${want}`;
}

export function readFile(file) {
  return new Promise((resolve, reject) => {
    const r = new FileReader();
    r.onload = () => resolve(new Uint8Array(r.result));
    r.onerror = () => reject(r.error || new Error('Could not read file'));
    r.readAsArrayBuffer(file);
  });
}

export function blobFromCanvas(canvas, type = 'image/jpeg', quality = 0.85) {
  return new Promise((resolve, reject) => {
    canvas.toBlob((blob) => {
      if (blob) resolve(blob);
      else reject(new Error('The browser could not encode this image.'));
    }, type, quality);
  });
}

export function loadImageElement(src) {
  return new Promise((resolve, reject) => {
    const img = new Image();
    img.decoding = 'async';
    img.onload = () => resolve(img);
    img.onerror = () => reject(new Error('The browser could not decode this image.'));
    img.src = src;
  });
}

export function downloadBlob(blob, filename) {
  const url = URL.createObjectURL(blob);
  const a = document.createElement('a');
  a.href = url;
  a.download = filename;
  a.rel = 'noopener';
  document.body.append(a);
  a.click();
  a.remove();
  setTimeout(() => URL.revokeObjectURL(url), 60_000);
}

export async function downloadMany(entries, zipName = 'cleaned-handouts.zip') {
  if (!entries.length) return;
  if (entries.length === 1) {
    downloadBlob(entries[0].blob, entries[0].filename);
    return;
  }
  const { zipSync } = await import('fflate');
  const files = {};
  const used = new Set();
  for (const entry of entries) {
    let name = safeFilename(entry.filename);
    let i = 2;
    while (used.has(name)) {
      const dot = name.lastIndexOf('.');
      name = dot > 0
        ? `${name.slice(0, dot)}-${i}${name.slice(dot)}`
        : `${name}-${i}`;
      i++;
    }
    used.add(name);
    files[name] = new Uint8Array(await entry.blob.arrayBuffer());
  }
  const zipped = zipSync(files, { level: 6 });
  downloadBlob(new Blob([zipped], { type: 'application/zip' }), zipName);
}

let toastTimer = 0;
export function toast(message, kind = 'info', title = '') {
  const host = document.getElementById('toasts');
  if (!host) return;
  const wrap = document.createElement('div');
  wrap.className = `toast ${kind}`;
  wrap.innerHTML = `
    <div>
      ${title ? `<strong>${escapeHtml(title)}</strong>` : ''}
      <p>${escapeHtml(message)}</p>
    </div>`;
  host.append(wrap);
  clearTimeout(toastTimer);
  setTimeout(() => {
    wrap.style.opacity = '0';
    wrap.style.transform = 'translateY(6px)';
    wrap.style.transition = 'opacity .2s, transform .2s';
    setTimeout(() => wrap.remove(), 220);
  }, 5200);
}

let progressEls = null;
export function progress(label = 'Working…') {
  const overlay = document.getElementById('progressOverlay');
  const labelEl = document.getElementById('progressLabel');
  const fill = document.getElementById('progressFill');
  const detail = document.getElementById('progressDetail');
  if (labelEl) labelEl.textContent = label;
  if (fill) fill.style.width = '2%';
  if (detail) detail.textContent = 'Files stay on this device.';
  if (overlay) overlay.hidden = false;
  progressEls = { overlay, fill, detail };
  return {
    update(pct, text) {
      if (fill) fill.style.width = `${clamp(pct, 0, 100)}%`;
      if (text && detail) detail.textContent = text;
    },
    done() {
      if (overlay) overlay.hidden = true;
      if (fill) fill.style.width = '0%';
      progressEls = null;
    },
  };
}

export function el(tag, attrs = {}, ...children) {
  const node = document.createElement(tag);
  for (const [k, v] of Object.entries(attrs)) {
    if (v == null || v === false) continue;
    if (k === 'class') node.className = v;
    else if (k === 'html') node.innerHTML = v;
    else if (k === 'text') node.textContent = v;
    else if (k.startsWith('on') && typeof v === 'function') node.addEventListener(k.slice(2), v);
    else if (v === true) node.setAttribute(k, '');
    else node.setAttribute(k, v);
  }
  for (const child of children.flat()) {
    if (child == null) continue;
    node.append(child instanceof Node ? child : document.createTextNode(String(child)));
  }
  return node;
}
