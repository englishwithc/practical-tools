import {
  $, $$, fmtBytes, extOf, baseOf, safeFilename, withExt,
  readFile, downloadBlob, downloadMany, toast, progress, escapeHtml,
} from './util.js';
import { createPdfWorkspace } from './pdf.js';
import { inspectImage, cleanImage } from './media.js';
import { inspectAudio, cleanAudio } from './media.js';
import { inspectOffice, cleanOffice } from './office.js';

const state = {
  items: [],
  activeId: null,
  outputs: new Map(), // id -> {blob, filename}
};

const els = {
  dropzone: $('#dropzone'),
  fileInput: $('#fileInput'),
  addMore: $('#addMoreBtn'),
  shell: $('#appShell'),
  empty: $('#emptyState'),
  queue: $('#queueList'),
  workspaces: $('#workspaces'),
  downloadAll: $('#downloadAllBtn'),
};

function newId() {
  return `f${Date.now().toString(36)}${Math.random().toString(36).slice(2, 6)}`;
}

function kindOf(file) {
  const ext = extOf(file.name);
  if (file.type === 'application/pdf' || ext === 'pdf') return 'pdf';
  if (file.type.startsWith('image/') || ['jpg', 'jpeg', 'png', 'webp', 'gif', 'bmp', 'svg'].includes(ext)) return 'image';
  if (file.type.startsWith('audio/') || ['mp3', 'wav', 'flac', 'm4a', 'aac', 'ogg', 'oga', 'opus', 'aiff', 'aif'].includes(ext)) return 'audio';
  if (['pptx', 'pptm', 'ppsx', 'pps', 'docx', 'docm', 'xlsx', 'xlsm'].includes(ext)) return 'office';
  return 'unsupported';
}

function iconFor(kind, ext) {
  if (kind === 'pdf') return 'PDF';
  if (kind === 'image') return (ext || 'IMG').slice(0, 4).toUpperCase();
  if (kind === 'audio') return (ext || 'AUD').slice(0, 4).toUpperCase();
  if (kind === 'office') return (ext || 'DOC').slice(0, 4).toUpperCase();
  return '?';
}

function setActive(id) {
  state.activeId = id;
  for (const it of state.items) {
    if (!it.el) continue;
    it.el.hidden = it.id !== id;
    it.queueBtn?.classList.toggle('is-active', it.id === id);
  }
  els.empty.hidden = state.items.length > 0;
}

function refreshDownloadAll() {
  els.downloadAll.disabled = state.outputs.size === 0;
  els.downloadAll.textContent = state.outputs.size > 1
    ? `Download all cleaned (${state.outputs.size})`
    : 'Download all cleaned';
}

function buildQueueButton(item) {
  const btn = document.createElement('button');
  btn.type = 'button';
  btn.className = 'queue-item';
  btn.innerHTML = `
    <span class="queue-icon">${escapeHtml(iconFor(item.kind, item.ext))}</span>
    <span>
      <span class="queue-name" title="${escapeHtml(item.name)}">${escapeHtml(item.name)}</span>
      <span class="queue-meta"><span class="status-dot ${item.status || ''}"></span><span>${escapeHtml(item.metaText || 'Ready')}</span></span>
    </span>
    <span class="queue-x" role="button" tabindex="0" aria-label="Remove ${escapeHtml(item.name)}">×</span>
  `;
  btn.addEventListener('click', (e) => {
    if (e.target.closest('.queue-x')) {
      e.stopPropagation();
      removeItem(item);
      return;
    }
    setActive(item.id);
  });
  btn.querySelector('.queue-x').addEventListener('keydown', (e) => {
    if (e.key === 'Enter' || e.key === ' ') { e.preventDefault(); e.stopPropagation(); removeItem(item); }
  });
  return btn;
}

function status(item, kind) {
  item.status = kind;
  const dot = item.queueBtn?.querySelector('.status-dot');
  if (dot) dot.className = `status-dot ${kind}`;
}

function markExported(item, entry) {
  state.outputs.set(item.id, entry);
  item.output = entry;
  item.metaText = `Cleaned · ${fmtBytes(entry.blob.size)}`;
  status(item, 'done');
  refreshDownloadAll();
}

async function addFiles(files) {
  const list = [...files].filter(Boolean);
  if (!list.length) return;
  els.empty.hidden = true;
  els.shell.hidden = false;

  for (const file of list) {
    if (state.items.some((it) => it.file.name === file.name && it.file.size === file.size && it.file.lastModified === file.lastModified)) {
      toast(`${file.name} is already in the queue.`, 'info', 'Skipped duplicate');
      continue;
    }
    const kind = kindOf(file);
    const ext = extOf(file.name);
    const item = {
      id: newId(),
      file,
      kind,
      ext,
      name: file.name,
      size: file.size,
      status: '',
      metaText: 'Reading…',
      el: null,
      controller: null,
      queueBtn: null,
      originalMeta: null,
    };
    state.items.push(item);
    item.queueBtn = buildQueueButton(item);
    els.queue.append(item.queueBtn);
    setActive(item.id);

    if (kind === 'unsupported') {
      item.metaText = 'Unsupported type';
      status(item, 'error');
      toast('This file type is not supported yet. Use PDF, images, audio, or OOXML Office files.', 'error', file.name);
      renderUnsupported(item);
      continue;
    }

    const host = document.createElement('div');
    host.hidden = true;
    els.workspaces.append(host);
    try {
      if (kind === 'pdf') {
        const controller = await createPdfWorkspace(file, {
          onRemove: () => removeItem(item),
          onExported: (entry) => markExported(item, entry),
        });
        item.controller = controller;
        item.el = controller.el;
        host.replaceWith(controller.el);
        item.el = controller.el;
        item.metaText = `${controller.state.pages.length} pages · PDF`;
      } else {
        const controller = await createKindWorkspace(item, host);
        item.controller = controller;
        item.el = controller.el;
      }
    } catch (e) {
      console.error(e);
      item.metaText = 'Could not open';
      status(item, 'error');
      host.remove();
      renderError(item, e);
    }
    setActive(item.id);
  }
  refreshDownloadAll();
}

function removeItem(item) {
  if (!confirm(`Remove “${item.name}” from this session? Nothing has been uploaded anywhere.`)) return;
  try { item.controller?.destroy?.(); } catch { /* ignore */ }
  item.el?.remove();
  item.queueBtn?.remove();
  state.outputs.delete(item.id);
  state.items = state.items.filter((it) => it !== item);
  refreshDownloadAll();
  if (state.activeId === item.id) {
    const next = state.items[state.items.length - 1];
    setActive(next ? next.id : null);
  }
  els.empty.hidden = state.items.length > 0;
  els.shell.hidden = state.items.length === 0;
}

function renderUnsupported(item) {
  item.el = document.createElement('section');
  item.el.className = 'workspace';
  item.el.hidden = true;
  item.el.innerHTML = `
    <div class="workspace-head">
      <div class="workspace-title"><h2>${escapeHtml(item.name)}</h2><p>Unsupported file type</p></div>
      <button class="icon-btn" data-remove aria-label="Remove">×</button>
    </div>
    <div class="panel">
      <div class="danger-box">This file type is not handled by the browser tools.</div>
      <p class="hint">Supported: PDF, common raster images and SVG, MP3/WAV/FLAC/M4A/Ogg (lossless for the first four), and PPTX/PPTm/DOCX/DOCM/XLSX/XLSM. Convert older formats (DOC, PPT, XLS) to OOXML first.</p>
    </div>`;
  $('[data-remove]', item.el).addEventListener('click', () => removeItem(item));
  els.workspaces.append(item.el);
}

function renderError(item, error) {
  const host = document.createElement('section');
  host.className = 'workspace';
  host.hidden = true;
  host.innerHTML = `
    <div class="workspace-head">
      <div class="workspace-title"><h2>${escapeHtml(item.name)}</h2><p>Could not open</p></div>
      <button class="icon-btn" data-remove aria-label="Remove">×</button>
    </div>
    <div class="panel">
      <div class="danger-box">${escapeHtml(error.message || String(error))}</div>
      <p class="hint">Try saving the file again from its original app, or check that it is not password-protected.</p>
    </div>`;
  item.el = host;
  els.workspaces.append(host);
  $('[data-remove]', host).addEventListener('click', () => removeItem(item));
  setActive(item.id);
}

/* ===================== NON-PDF WORKSPACES ===================== */

function commonHead(item, label) {
  return `
    <div class="workspace-head">
      <div class="workspace-title">
        <h2>${escapeHtml(item.name)}</h2>
        <p><span class="kind-badge">${escapeHtml(label)}</span> ${fmtBytes(item.size)}</p>
      </div>
      <button class="icon-btn" data-remove title="Remove" aria-label="Remove this file">×</button>
    </div>`;
}

async function createKindWorkspace(item, host) {
  if (item.kind === 'image') return createImageWorkspace(item, host);
  if (item.kind === 'audio') return createAudioWorkspace(item, host);
  return createOfficeWorkspace(item, host);
}

async function createImageWorkspace(item, host) {
  const btnLabel = 'Image';
  const info = await inspectImage(item.file);
  item.metaText = `${info.width}×${info.height} · image`;
  const base = baseOf(item.file.name);
  host.innerHTML = `
    ${commonHead(item, btnLabel)}
    <div class="panel">
      <div class="split">
        <div class="card">
          <div class="card-head"><h3>Preview</h3></div>
          <div style="display:grid;place-items:center;background:#f0ece2;border-radius:8px;min-height:180px;padding:10px" id="imgPreview"></div>
          <p class="hint">${info.width} × ${info.height} px · ${escapeHtml(info.type.toUpperCase())}${info.lossless ? ' · lossless strip available' : ''}</p>
        </div>
        <div class="card">
          <div class="card-head"><h3>Metadata found</h3></div>
          ${info.tags.length ? `<table class="meta-table"><tbody>${info.tags.map((t) => `<tr><th>${escapeHtml(t.label)}</th><td>${escapeHtml(t.value)}</td></tr>`).join('')}</tbody></table>` : '<p class="badge badge-good">No readable identifying tags found</p>'}
          ${info.exifError ? `<p class="hint">EXIF reader note: ${escapeHtml(info.exifError)}</p>` : ''}
          <p class="hint">Reading metadata does not modify the file.</p>
        </div>
      </div>

      <div class="card">
        <div class="card-head"><h3>Cleanup mode</h3></div>
        <div class="segmented">
          <label><input type="radio" name="imgmode" value="lossless" ${info.lossless ? 'checked' : ''} ${info.lossless ? '' : 'disabled'}><span>Lossless strip</span></label>
          <label><input type="radio" name="imgmode" value="reencode" ${info.lossless ? '' : 'checked'}><span>Re-encode &amp; resize</span></label>
        </div>
        <p class="hint">Lossless removes metadata segments without touching pixels. Re-encoding also lets you resize and change format.</p>
        <div class="split" id="imgReencodeOpts" style="margin-top:12px">
          <div>
            <div class="field">
              <label class="lbl" for="imgMax">Longest edge</label>
              <select class="select" id="imgMax">
                <option value="0">Keep original dimensions</option>
                <option value="2400">2400 px</option>
                <option value="1920" selected>1920 px</option>
                <option value="1600">1600 px</option>
                <option value="1280">1280 px</option>
                <option value="1024">1024 px</option>
                <option value="800">800 px</option>
              </select>
            </div>
            <div class="field">
              <label class="lbl" for="imgFormat">Output format</label>
              <select class="select" id="imgFormat">
                <option value="auto">Auto (keep compatible)</option>
                <option value="jpeg">JPEG</option>
                <option value="png">PNG</option>
                <option value="webp">WebP</option>
              </select>
            </div>
          </div>
          <div>
            <div class="field">
              <label class="lbl" for="imgQ">Quality: <span id="imgQLabel">86</span>%</label>
              <input type="range" id="imgQ" min="0.5" max="0.95" step="0.01" value="0.86" style="width:100%;accent-color:#0f5d4a">
            </div>
            <p class="hint" id="imgModeHint">Re-encoding destroys EXIF, XMP, GPS, and comments.</p>
          </div>
        </div>
      </div>

      <div class="card">
        <div class="card-head"><h3>Export</h3></div>
        <div class="field">
          <label class="lbl" for="imgName">Output filename</label>
          <input class="input" id="imgName" value="${escapeHtml(`${base}-clean`)}">
          <p class="hint">Extension is added automatically.</p>
        </div>
        <button class="btn btn-primary" id="imgExport" type="button">Clean &amp; download image</button>
        <div class="output-box" id="imgOutput" hidden></div>
      </div>
    </div>`;

  const prevUrl = URL.createObjectURL(item.file);
  const prev = $('<img>');
  // Use DOM creation to avoid injecting the object URL into HTML.
  const imgEl = document.createElement('img');
  imgEl.src = prevUrl;
  imgEl.alt = `Preview of ${item.file.name}`;
  imgEl.style.maxHeight = '260px';
  imgEl.style.objectFit = 'contain';
  $('#imgPreview', host).append(imgEl);

  const setModeUI = () => {
    const mode = $('input[name="imgmode"]:checked', host)?.value || 'reencode';
    $('#imgReencodeOpts', host).style.opacity = mode === 'lossless' ? '.55' : '1';
    $$('#imgReencodeOpts input, #imgReencodeOpts select', host).forEach((x) => { x.disabled = mode === 'lossless'; });
    $('#imgModeHint', host).textContent = mode === 'lossless'
      ? 'Metadata blocks are removed without re-encoding. Dimensions and pixels are untouched.'
      : 'Re-encoding destroys EXIF, XMP, GPS, and comments.';
  };
  $$('input[name="imgmode"]', host).forEach((r) => r.addEventListener('change', setModeUI));
  setModeUI();
  $('#imgQ', host).addEventListener('input', () => { $('#imgQLabel', host).textContent = Math.round($('#imgQ', host).value * 100); });

  $('#imgExport', host).addEventListener('click', async () => {
    const btn = $('#imgExport', host);
    btn.disabled = true;
    const p = progress('Cleaning image…');
    try {
      const mode = $('input[name="imgmode"]:checked', host)?.value || 'reencode';
      const opts = {
        mode,
        maxEdge: Number($('#imgMax', host).value),
        format: $('#imgFormat', host).value,
        quality: Number($('#imgQ', host).value),
      };
      const res = await cleanImage(item.file, opts, info);
      const ext = res.ext;
      const filename = withExt($('#imgName', host).value || `${base}-clean`, ext);
      downloadBlob(res.blob, filename);
      markExported(item, { blob: res.blob, filename });
      const out = $('#imgOutput', host);
      out.hidden = false;
      out.innerHTML = `
        <div class="row-between">
          <strong class="filename-preview">${escapeHtml(filename)}</strong>
          <span class="size-line">${fmtBytes(res.blob.size)}</span>
        </div>
        <ul class="report">${res.actions.map((a) => `<li>${escapeHtml(a)}</li>`).join('')}</ul>`;
      toast(`Saved ${filename}`, 'success', 'Image cleaned');
    } catch (e) {
      console.error(e);
      toast(e.message || String(e), 'error', 'Image cleanup failed');
    } finally {
      p.done();
      btn.disabled = false;
    }
  });

  $('[data-remove]', host).addEventListener('click', () => removeItem(item));

  return {
    el: host,
    kind: 'image',
    destroy() { URL.revokeObjectURL(prevUrl); },
  };
}

async function createAudioWorkspace(item, host) {
  const info = await inspectAudio(item.file);
  item.metaText = `${info.container.toUpperCase()} · audio`;
  const base = baseOf(item.file.name);
  host.innerHTML = `
    ${commonHead(item, 'Audio')}
    <div class="panel">
      <div class="split">
        <div class="card">
          <div class="card-head"><h3>Listen</h3></div>
          <div id="audioPreview" style="margin-bottom:10px"></div>
          <p class="hint">${escapeHtml(info.container.toUpperCase())} container. ${info.lossless ? 'Lossless tag removal is available.' : 'This container needs re-encoding to remove tags.'}</p>
        </div>
        <div class="card">
          <div class="card-head"><h3>Tags found</h3></div>
          ${info.tags.length ? `<table class="meta-table"><tbody>${info.tags.map((t) => `<tr><th>${escapeHtml(t.label)}</th><td>${escapeHtml(t.value)}</td></tr>`).join('')}</tbody></table>` : '<p class="badge badge-good">No readable tags found</span>'}
          <p class="hint">Cover art, comments, encoder names, and custom fields are all treated as metadata.</p>
        </div>
      </div>

      <div class="card">
        <div class="card-head"><h3>Cleanup</h3></div>
        <div class="segmented">
          <label><input type="radio" name="audmode" value="lossless" ${info.lossless ? 'checked' : ''} ${info.lossless ? '' : 'disabled'}><span>Lossless strip</span></label>
          <label><input type="radio" name="audmode" value="wav" ${info.lossless ? '' : 'checked'}><span>Convert to WAV</span></label>
        </div>
        <p class="hint" id="audModeHint"></p>
        <div id="wavOpts" style="margin-top:10px">
          <div class="split">
            <div class="field"><label class="lbl" for="audStart">Start (seconds)</label><input class="input" id="audStart" type="number" min="0" step="0.1" value="0"></div>
            <div class="field"><label class="lbl" for="audEnd">End (seconds, blank = end)</label><input class="input" id="audEnd" type="number" min="0" step="0.1" placeholder="end"></div>
          </div>
          <p class="hint">WAV is uncompressed and metadata-free. Use lossless MP3/FLAC/M4A/WAV stripping when you do not need trimming.</p>
        </div>
      </div>

      <div class="card">
        <div class="card-head"><h3>Export</h3></div>
        <div class="field">
          <label class="lbl" for="audName">Output filename</label>
          <input class="input" id="audName" value="${escapeHtml(`${base}-clean`)}">
        </div>
        <button class="btn btn-primary" id="audExport" type="button">Clean &amp; download audio</button>
        <div class="output-box" id="audOutput" hidden></div>
      </div>
    </div>`;

  const url = URL.createObjectURL(item.file);
  const audio = document.createElement('audio');
  audio.controls = true;
  audio.preload = 'metadata';
  audio.src = url;
  audio.style.width = '100%';
  $('#audioPreview', host).append(audio);

  const modeHint = $('#audModeHint', host);
  const syncAudioUI = () => {
    const mode = $('input[name="audmode"]:checked', host)?.value || 'lossless';
    $('#wavOpts', host).hidden = mode !== 'wav';
    modeHint.textContent = mode === 'lossless'
      ? 'Tags are removed from the container without touching audio frames. No quality loss.'
      : 'The browser decodes the audio and writes a new WAV. This removes all container metadata but may produce a larger file.';
  };
  $$('input[name="audmode"]', host).forEach((r) => r.addEventListener('change', syncAudioUI));
  syncAudioUI();

  $('#audExport', host).addEventListener('click', async () => {
    const btn = $('#audExport', host);
    btn.disabled = true;
    const p = progress('Cleaning audio…');
    try {
      const mode = $('input[name="audmode"]:checked', host)?.value || 'lossless';
      const opts = {
        mode,
        start: Number($('#audStart', host).value) || 0,
        end: Number($('#audEnd', host).value) || 0,
      };
      const res = await cleanAudio(item.file, opts, info);
      const filename = withExt($('#audName', host).value || `${base}-clean`, res.ext);
      downloadBlob(res.blob, filename);
      markExported(item, { blob: res.blob, filename });
      const out = $('#audOutput', host);
      out.hidden = false;
      out.innerHTML = `
        <div class="row-between">
          <strong class="filename-preview">${escapeHtml(filename)}</strong>
          <span class="size-line">${fmtBytes(res.blob.size)}</span>
        </div>
        <ul class="report">${res.actions.map((a) => `<li>${escapeHtml(a)}</li>`).join('')}</ul>`;
      toast(`Saved ${filename}`, 'success', 'Audio cleaned');
    } catch (e) {
      console.error(e);
      toast(e.message || String(e), 'error', 'Audio cleanup failed');
    } finally {
      p.done();
      btn.disabled = false;
    }
  });

  $('[data-remove]', host).addEventListener('click', () => removeItem(item));
  return {
    el: host,
    kind: 'audio',
    destroy() { URL.revokeObjectURL(url); audio.removeAttribute('src'); },
  };
}

async function createOfficeWorkspace(item, host) {
  const info = await inspectOffice(item.file);
  item.metaText = `${info.kindLabel} · ${info.files} parts`;
  item.kindLabel = info.kindLabel;
  const base = baseOf(item.file.name);
  const meta = info.meta;
  const rows = [
    ['Author', meta.creator], ['Last modified by', meta.lastModifiedBy],
    ['Title', meta.title], ['Subject', meta.subject], ['Keywords', meta.keywords],
    ['Description', meta.description], ['Category', meta.category],
    ['Created', meta.created], ['Modified', meta.modified],
    ['Company', meta.company], ['Manager', meta.manager], ['Application', meta.application],
  ].filter(([, v]) => v);

  host.innerHTML = `
    ${commonHead(item, info.kindLabel)}
    <div class="panel">
      <div class="split">
        <div class="card">
          <div class="card-head"><h3>Metadata found</h3></div>
          ${rows.length ? `<table class="meta-table"><tbody>${rows.map(([k, v]) => `<tr><th>${k}</th><td>${escapeHtml(v)}</td></tr>`).join('')}</tbody></table>` : '<p class="badge badge-good">No populated core properties found</p>'}
          <p class="hint">This is what a recipient sees in File → Properties.</p>
        </div>
        <div class="card">
          <div class="card-head"><h3>Package contents</h3></div>
          <div class="badges">
            <span class="badge badge-neutral">${info.files} parts</span>
            ${info.notes ? `<span class="badge badge-warn">${info.notes} speaker-note part${info.notes === 1 ? '' : 's'}</span>` : ''}
            ${info.comments ? `<span class="badge badge-warn">${info.comments} comment part${info.comments === 1 ? '' : 's'}</span>` : ''}
            ${info.macros ? '<span class="badge badge-bad">Macros / ActiveX</span>' : '<span class="badge badge-good">No macros detected</span>'}
            ${info.embeddings ? `<span class="badge badge-warn">${info.embeddings} embedded object${info.embeddings === 1 ? '' : 's'}</span>` : ''}
            ${info.hasThumb ? '<span class="badge badge-warn">Thumbnail preview</span>' : ''}
          </div>
          <p class="hint">Speaker notes and comments are where teacher-only answers often hide.</p>
        </div>
      </div>

      <div class="card">
        <div class="card-head"><h3>What to remove</h3></div>
        <label class="check"><input type="checkbox" id="offNotes" ${info.notes ? 'checked' : ''}><span><strong>Remove speaker notes</strong><small>Deletes the notes pages from a presentation. Check that no planned explanation was only in the notes.</small></span></label>
        <label class="check"><input type="checkbox" id="offComments" ${info.comments ? 'checked' : ''}><span><strong>Remove comments (beta)</strong><small>Deletes comment parts. Word may leave empty comment anchors; open and verify.</small></span></label>
        <label class="check"><input type="checkbox" id="offMacros" ${info.macros ? 'checked' : ''}><span><strong>Remove macros and ActiveX</strong><small>Strongly recommended for files from the open internet. Macro-enabled extensions are kept, but the code is gone.</small></span></label>
        <label class="check"><input type="checkbox" id="offEmbeds" ${info.embeddings ? 'checked' : ''}><span><strong>Remove embedded OLE objects</strong><small>Extracted spreadsheets, PDFs, or objects inside slides. Some placeholders may remain.</small></span></label>
        <p class="hint">Author fields, company, manager, application name, dates, and the preview thumbnail are always removed.</p>
      </div>

      <div class="card">
        <div class="card-head"><h3>Export</h3></div>
        <div class="field">
          <label class="lbl" for="offName">Output filename</label>
          <input class="input" id="offName" value="${escapeHtml(`${base}-clean`)}">
        </div>
        <button class="btn btn-primary" id="offExport" type="button">Clean &amp; download file</button>
        <div class="output-box" id="offOutput" hidden></div>
      </div>
    </div>`;

  $('#offExport', host).addEventListener('click', async () => {
    const btn = $('#offExport', host);
    btn.disabled = true;
    const p = progress('Cleaning Office package…');
    try {
      const opts = {
        removeNotes: $('#offNotes', host).checked,
        removeComments: $('#offComments', host).checked,
        removeMacros: $('#offMacros', host).checked,
        removeEmbeddings: $('#offEmbeds', host).checked,
      };
      const res = await cleanOffice(item.file, opts, info);
      const filename = withExt($('#offName', host).value || `${base}-clean`, info.ext);
      downloadBlob(res.blob, filename);
      markExported(item, { blob: res.blob, filename });
      const out = $('#offOutput', host);
      out.hidden = false;
      out.innerHTML = `
        <div class="row-between">
          <strong class="filename-preview">${escapeHtml(filename)}</strong>
          <span class="size-line">${fmtBytes(res.blob.size)}</span>
        </div>
        <ul class="report">${res.actions.map((a) => `<li>${escapeHtml(a)}</li>`).join('')}</ul>`;
      toast(`Saved ${filename}. Open it once to verify.`, 'success', 'Office file cleaned');
    } catch (e) {
      console.error(e);
      toast(e.message || String(e), 'error', 'Office cleanup failed');
    } finally {
      p.done();
      btn.disabled = false;
    }
  });

  $('[data-remove]', host).addEventListener('click', () => removeItem(item));

  return {
    el: host,
    kind: 'office',
    destroy() {},
  };
}

/* ===================== BOOT ===================== */

const dz = els.dropzone;
dz.addEventListener('click', () => els.fileInput.click());
dz.addEventListener('keydown', (e) => {
  if (e.key === 'Enter' || e.key === ' ') { e.preventDefault(); els.fileInput.click(); }
});
els.fileInput.addEventListener('change', () => {
  addFiles(els.fileInput.files);
  els.fileInput.value = '';
});
els.addMore.addEventListener('click', () => els.fileInput.click());

for (const evt of ['dragenter', 'dragover']) {
  dz.addEventListener(evt, (e) => {
    e.preventDefault();
    dz.classList.add('is-dragging');
  });
}
for (const evt of ['dragleave', 'drop']) {
  dz.addEventListener(evt, (e) => {
    e.preventDefault();
    dz.classList.remove('is-dragging');
  });
}
dz.addEventListener('drop', (e) => {
  if (e.dataTransfer?.files?.length) addFiles(e.dataTransfer.files);
});
window.addEventListener('dragover', (e) => e.preventDefault());
window.addEventListener('drop', (e) => {
  if (e.target.closest?.('#dropzone')) return;
  e.preventDefault();
  if (e.dataTransfer?.files?.length) addFiles(e.dataTransfer.files);
});
document.addEventListener('paste', (e) => {
  const files = [...(e.clipboardData?.files || [])];
  if (files.length) addFiles(files);
});

$('#helpBtn').addEventListener('click', () => {
  $('#helpDialog').showModal();
});
$('#helpDialog').addEventListener('click', (e) => {
  if (e.target === $('#helpDialog')) $('#helpDialog').close();
});

els.downloadAll.addEventListener('click', async () => {
  const entries = [...state.outputs.values()];
  if (!entries.length) return;
  try {
    await downloadMany(entries, 'cleaned-handouts.zip');
  } catch (e) {
    toast(e.message || String(e), 'error', 'ZIP download failed');
  }
});

// Warm the PDF worker in the background without blocking first paint.
setTimeout(() => {
  import('./pdf.js').then((m) => m.createPdfWorkspace).catch(() => {});
}, 1200);

// Guard against an accidental tab close with outputs pending.
window.addEventListener('beforeunload', (e) => {
  if (state.outputs.size > 0) {
    e.preventDefault();
    e.returnValue = '';
  }
});
