import { PDFDocument, PDFName, PDFDict, degrees, rgb } from 'pdf-lib';
import * as pdfjs from 'pdfjs-dist';
import {
  $, $$, clamp, fmtBytes, escapeHtml, safeFilename, withExt,
  downloadBlob, progress, toast, blobFromCanvas,
} from './util.js';

const PDFJS_VERSION = '4.10.38';
const CDN = `https://cdn.jsdelivr.net/npm/pdfjs-dist@${PDFJS_VERSION}`;
let workerReady = null;

async function ensureWorker() {
  if (workerReady) return workerReady;
  workerReady = (async () => {
    const workerUrl = `${CDN}/build/pdf.worker.min.mjs`;
    try {
      const res = await fetch(workerUrl, { mode: 'cors' });
      if (!res.ok) throw new Error(`worker ${res.status}`);
      const code = await res.text();
      const blobUrl = URL.createObjectURL(new Blob([code], { type: 'text/javascript' }));
      pdfjs.GlobalWorkerOptions.workerSrc = blobUrl;
    } catch {
      pdfjs.GlobalWorkerOptions.workerSrc = workerUrl;
    }
  })();
  return workerReady;
}

const DOC_PARAMS = {
  cMapUrl: `${CDN}/cmaps/`,
  cMapPacked: true,
  standardFontDataUrl: `${CDN}/standard_fonts/`,
  wasmUrl: `${CDN}/wasm/`,
  iccUrl: `${CDN}/icc/`,
};

const INFO_KEYS = [
  ['title', 'Title'], ['author', 'Author'], ['subject', 'Subject'],
  ['keywords', 'Keywords'], ['creator', 'Creator'], ['producer', 'Producer'],
  ['created', 'Created'], ['modified', 'Modified'],
];

function dateStr(d) {
  if (!d) return '';
  try {
    const date = d instanceof Date ? d : new Date(d);
    if (Number.isNaN(date.getTime())) return '';
    return date.toLocaleString(undefined, { dateStyle: 'medium', timeStyle: 'short' });
  } catch { return ''; }
}

function pdfVersion(bytes) {
  const head = new TextDecoder('latin1').decode(bytes.slice(0, 1024));
  const m = /%PDF-(\d+\.\d+)/.exec(head);
  return m ? m[1] : 'unknown';
}

function latin1(bytes, start = 0, end = bytes.length) {
  return new TextDecoder('latin1').decode(bytes.slice(start, end));
}

function countEof(bytes) {
  const s = latin1(bytes);
  return (s.match(/%%EOF/g) || []).length;
}

async function inspectWithPdfLib(bytes) {
  const out = { info: {}, hasXmp: false, xmp: '', encrypted: false, libError: '' };
  try {
    const doc = await PDFDocument.load(bytes.slice(0), { updateMetadata: false });
    const info = {
      title: doc.getTitle() || '',
      author: doc.getAuthor() || '',
      subject: doc.getSubject() || '',
      keywords: (doc.getKeywords() || '') + '',
      creator: doc.getCreator() || '',
      producer: doc.getProducer() || '',
      created: dateStr(doc.getCreationDate()),
      modified: dateStr(doc.getModificationDate()),
    };
    out.info = info;
    out.hasXmp = !!doc.catalog.lookup(PDFName.of('Metadata'));
    if (out.hasXmp) {
      const raw = latin1(bytes);
      const m = /<x:xmpmeta[\s\S]{0,12000}?<\/x:xmpmeta>/i.exec(raw);
      out.xmp = m ? m[0].slice(0, 2600) : 'XMP metadata stream present';
    }
  } catch (e) {
    const msg = String(e?.message || e);
    if (/encrypt/i.test(msg)) out.encrypted = true;
    else out.libError = msg;
  }
  return out;
}

async function inspectWithPdfJs(bytes) {
  await ensureWorker();
  const task = pdfjs.getDocument({ data: bytes.slice(0), ...DOC_PARAMS });
  const doc = await task.promise;
  let attachments = [];
  let jsActions = [];
  let fields = 0;
  try {
    const att = await doc.getAttachments();
    if (att instanceof Map) attachments = [...att.keys()];
    else if (att && typeof att === 'object') attachments = Object.keys(att);
  } catch { /* ignore */ }
  try {
    const js = await doc.getJSActions();
    if (js instanceof Map) jsActions = [...js.keys()];
    else if (js && typeof js === 'object') jsActions = Object.keys(js);
  } catch { /* ignore */ }
  try {
    const f = await doc.getFieldObjects();
    if (f) fields = Object.keys(f).length;
  } catch { /* ignore */ }
  return { doc, task, attachments, jsActions, fields, pages: doc.numPages };
}

export async function createPdfWorkspace(file, { onRemove, onExported } = {}) {
  const bytes = new Uint8Array(await file.arrayBuffer());
  const base = safeFilename(file.name.replace(/\.pdf$/i, ''), 'handout');

  const metaLib = await inspectWithPdfLib(bytes);
  let pdfjsInfo;
  try {
    pdfjsInfo = await inspectWithPdfJs(bytes);
  } catch (e) {
    throw new Error(metaLib.encrypted
      ? 'This PDF is password-protected. Open it in a PDF app, save an unlocked copy, then try again.'
      : `This PDF could not be opened: ${e.message || e}`);
  }

  const state = {
    bytes,
    doc: pdfjsInfo.doc,
    task: pdfjsInfo.task,
    pages: Array.from({ length: pdfjsInfo.pages }, (_, i) => ({
      uid: `p${i}-${Math.random().toString(36).slice(2, 7)}`,
      srcIndex: i,
      rotation: 0,
      deleted: false,
      selected: false,
      marks: [],
      thumbnailDone: false,
    })),
    activeTab: 'inspect',
    flagsByPage: new Map(),
    output: null,
    settings: {
      mode: 'mixed',
      autoTrim: false,
      trimMargin: 12,
      pageSize: 'keep',
      dpi: 150,
      quality: 0.82,
      grayscale: false,
      removeAnnotations: true,
      removeForms: true,
      removeAttachments: true,
      removeBookmarks: true,
      filename: `${base}-clean.pdf`,
    },
  };

  const info = metaLib.info;
  const risky = [];
  if (metaLib.hasXmp) risky.push(['XMP metadata', 'warn']);
  if (pdfjsInfo.jsActions.length) risky.push([`JavaScript (${pdfjsInfo.jsActions.length})`, 'bad']);
  if (pdfjsInfo.attachments.length) risky.push([`Embedded files (${pdfjsInfo.attachments.length})`, 'bad']);
  if (pdfjsInfo.fields) risky.push([`Form fields (${pdfjsInfo.fields})`, 'warn']);
  if (countEof(bytes) > 1) risky.push(['Prior revisions may survive in the file', 'warn']);
  if (!Object.values(info).some(Boolean) && !metaLib.hasXmp) risky.push(['No standard metadata found', 'good']);

  const root = document.createElement('section');
  root.className = 'workspace';
  root.dataset.kind = 'pdf';
  root.innerHTML = `
    <div class="workspace-head">
      <div class="workspace-title">
        <h2>${escapeHtml(file.name)}</h2>
        <p><span class="kind-badge">PDF</span> ${fmtBytes(file.size)} · ${pdfjsInfo.pages} pages · PDF ${escapeHtml(pdfVersion(bytes))}</p>
      </div>
      <button class="icon-btn" data-remove title="Remove this file" aria-label="Remove this file">×</button>
    </div>
    <nav class="tabs" aria-label="PDF tools">
      <button class="tab-btn is-active" data-tab="inspect">Inspect</button>
      <button class="tab-btn" data-tab="pages">Pages &amp; layout</button>
      <button class="tab-btn" data-tab="security">Security</button>
      <button class="tab-btn" data-tab="export">Export</button>
    </nav>

    <section class="panel" data-panel="inspect">
      ${metaLib.encrypted ? `<div class="danger-box"><strong>Password-protected PDF.</strong> Unlock and re-save it before using this tool.</div>` : ''}
      <div class="split">
        <div class="card">
          <div class="card-head"><h3>What the file says about itself</h3></div>
          <table class="meta-table"><tbody>
            ${INFO_KEYS.map(([k, label]) => `<tr><th>${label}</th><td>${info[k] ? escapeHtml(info[k]) : '<span class="meta-empty">not set</span>'}</td></tr>`).join('')}
            <tr><th>XMP packet</th><td>${metaLib.hasXmp ? 'Present (will be removed)' : '<span class="meta-empty">none found</span>'}</td></tr>
          </tbody></table>
          <p class="hint">These fields are only the standard ones. Visible page text, comments, and scanned marks are not metadata.</p>
        </div>
        <div class="card">
          <div class="card-head"><h3>Privacy scan</h3></div>
          <div class="badges">
            ${risky.length ? risky.map(([label, kind]) => `<span class="badge badge-${kind}">${escapeHtml(label)}</span>`).join('') : '<span class="badge badge-good">Nothing obvious found</span>'}
          </div>
          <ul class="report">
            ${pdfjsInfo.jsActions.length ? '<li>Document JavaScript will be removed in every export.</li>' : ''}
            ${pdfjsInfo.attachments.length ? '<li>Embedded attachments will not be copied to the output.</li>' : ''}
            ${pdfjsInfo.fields ? '<li>Form widgets are removed by default.</li>' : ''}
            <li>Metadata is always stripped; there is no “keep metadata” switch.</li>
            <li>Rebuilding the PDF also drops old revisions and orphaned objects.</li>
          </ul>
          ${metaLib.xmp ? `<details style="margin-top:8px"><summary class="tiny">Show XMP excerpt</summary><pre style="white-space:pre-wrap;font-size:.68rem;max-height:180px;overflow:auto;background:#f4eee2;padding:8px;border-radius:6px">${escapeHtml(metaLib.xmp)}</pre></details>` : ''}
        </div>
      </div>

      <div class="card">
        <div class="card-head"><h3>Answer-key finder</h3></div>
        <p class="card-note">Scans the PDF's text layer for likely answer pages. It cannot see handwriting in scans, and it will produce false positives.</p>
        <div class="row">
          <input class="input" id="kwInput" style="flex:1;min-width:220px" value="answer key, answers, solutions, marking scheme, rubric, teacher copy">
          <button class="btn" id="scanBtn" type="button">Scan pages</button>
        </div>
        <div class="scan-results" id="scanResults"></div>
      </div>
    </section>

    <section class="panel" data-panel="pages" hidden>
      <div class="page-toolbar">
        <button class="btn btn-sm" data-bulk="all" type="button">Select all</button>
        <button class="btn btn-sm" data-bulk="none" type="button">Select none</button>
        <button class="btn btn-sm" data-bulk="delete" type="button">Remove selected</button>
        <button class="btn btn-sm" data-bulk="restore" type="button">Restore selected</button>
        <button class="btn btn-sm" data-bulk="rotate" type="button">Rotate 90°</button>
        <button class="btn btn-sm" data-bulk="keep" type="button">Keep only selected</button>
        <span class="spacer"></span>
        <span class="page-summary" data-summary></span>
      </div>

      <div class="card">
        <div class="split">
          <div>
            <label class="check"><input type="checkbox" data-set="autoTrim"><span><strong>Trim white margins automatically</strong><small>Finds the printed area on each page and crops the excess paper. Best for scans and worksheets.</small></span></label>
            <div class="field" style="max-width:190px">
              <label class="lbl" for="trimMargin">Margin to keep (points)</label>
              <input class="input" id="trimMargin" data-set="trimMargin" type="number" min="0" max="72" step="2" value="12">
            </div>
          </div>
          <div>
            <div class="field">
              <label class="lbl" for="pageSize">Standard page size on export</label>
              <select class="select" id="pageSize" data-set="pageSize">
                <option value="keep">Keep original size</option>
                <option value="a4">A4 (210 × 297 mm)</option>
                <option value="letter">US Letter (8.5 × 11 in)</option>
              </select>
              <p class="hint">Keeping text? A4/Letter works best on simple or scanned pages. Complex layouts may shift; check the output.</p>
            </div>
          </div>
        </div>
      </div>

      <div class="page-grid" id="pageGrid"></div>
    </section>

    <section class="panel" data-panel="security" hidden>
      <div class="card">
        <div class="card-head"><h3>How much should be flattened?</h3></div>
        <div class="segmented" role="group" aria-label="Flattening mode">
          <label><input type="radio" name="mode" value="mixed" checked><span>Keep text, flatten redactions</span></label>
          <label><input type="radio" name="mode" value="secure"><span>Flatten every page</span></label>
        </div>
        <p class="hint" id="modeHint"></p>
      </div>

      <div class="card">
        <div class="card-head"><h3>Removal checklist</h3><span class="badge badge-good">Metadata always removed</span></div>
        <label class="check"><input type="checkbox" checked disabled><span><strong>Info dictionary and XMP</strong><small>Author, title, software, dates, custom properties, XMP packets.</small></span></label>
        <label class="check"><input type="checkbox" checked disabled><span><strong>JavaScript, launch actions, and document IDs</strong><small>Active content and tracking identifiers do not survive the rebuild.</small></span></label>
        <label class="check"><input type="checkbox" data-set="removeAttachments" checked><span><strong>Embedded files and attachments</strong><small>Portfolio attachments, embedded spreadsheets, and similar extra files.</small></span></label>
        <label class="check"><input type="checkbox" data-set="removeAnnotations" checked><span><strong>Annotations, links, and comments</strong><small>Includes sticky notes and markup comments. Hyperlinks are removed too.</small></span></label>
        <label class="check"><input type="checkbox" data-set="removeForms" checked><span><strong>Form fields</strong><small>Widgets are removed. Filled values disappear and fields become blank areas.</small></span></label>
        <label class="check"><input type="checkbox" data-set="removeBookmarks" checked><span><strong>Bookmarks and page labels</strong><small>Outlines can leak teacher notes, section names, or answer hints.</small></span></label>
      </div>

      <div class="card" id="rasterCard">
        <div class="card-head"><h3>Image quality for flattened pages</h3></div>
        <div class="segmented" role="group" aria-label="Compression preset">
          <label><input type="radio" name="preset" value="strong"><span>Smaller</span></label>
          <label><input type="radio" name="preset" value="balanced" checked><span>Balanced</span></label>
          <label><input type="radio" name="preset" value="high"><span>Sharper</span></label>
        </div>
        <div class="split" style="margin-top:12px">
          <div class="field">
            <label class="lbl" for="dpi">Resolution: <span id="dpiLabel">150</span> DPI</label>
            <input type="range" id="dpi" data-set="dpi" min="96" max="300" step="6" value="150" style="width:100%;accent-color:#0f5d4a">
          </div>
          <div class="field">
            <label class="lbl" for="quality">JPEG quality: <span id="qualityLabel">82</span>%</label>
            <input type="range" id="quality" data-set="quality" min="0.5" max="0.95" step="0.01" value="0.82" style="width:100%;accent-color:#0f5d4a">
          </div>
        </div>
        <label class="check"><input type="checkbox" data-set="grayscale"><span><strong>Grayscale</strong><small>Smaller files for text worksheets; not suitable for color diagrams.</small></span></label>
        <p class="hint">Flattening removes the text layer. Pages will look like clean images and cannot be searched or copied. This is what makes redactions irreversible.</p>
      </div>
    </section>

    <section class="panel" data-panel="export" hidden>
      <div class="card">
        <div class="card-head"><h3>Name the file students will see</h3></div>
        <div class="field">
          <label class="lbl" for="pdfFilename">Output filename</label>
          <input class="input" id="pdfFilename" data-set="filename" value="${escapeHtml(state.settings.filename)}">
          <p class="hint filename-preview" id="pdfNamePreview">${escapeHtml(state.settings.filename)}</p>
        </div>
      </div>

      <div class="card">
        <div class="card-head"><h3>Export</h3></div>
        <p class="card-note" id="exportSummary"></p>
        <div class="row">
          <button class="btn btn-primary" id="exportPdfBtn" type="button">Build &amp; download PDF</button>
          <button class="btn btn-ghost" id="quickCleanBtn" type="button" title="Strip metadata and active content, keep your current page selection, using default settings">Quick clean</button>
        </div>
        <p class="hint">Large files and high DPI can take a while. The page may pause while the browser works.</p>
        <div class="output-box" id="pdfOutput" hidden></div>
      </div>
    </section>
  `;

  const refs = {
    grid: $('#pageGrid', root),
    summary: $('[data-summary]', root),
    scanResults: $('#scanResults', root),
    output: $('#pdfOutput', root),
    exportBtn: $('#exportPdfBtn', root),
    quickBtn: $('#quickCleanBtn', root),
    exportSummary: $('#exportSummary', root),
    modeHint: $('#modeHint', root),
    dpi: $('#dpi', root),
    quality: $('#quality', root),
    dpiLabel: $('#dpiLabel', root),
    qualityLabel: $('#qualityLabel', root),
    filename: $('#pdfFilename', root),
    namePreview: $('#pdfNamePreview', root),
    rasterCard: $('#rasterCard', root),
  };

  function setTab(name) {
    state.activeTab = name;
    $$('.tab-btn', root).forEach((b) => b.classList.toggle('is-active', b.dataset.tab === name));
    $$('[data-panel]', root).forEach((p) => { p.hidden = p.dataset.panel !== name; });
    if (name === 'pages') scheduleVisibleThumbs();
    if (name === 'export') updateSummary();
  }

  $$('.tab-btn', root).forEach((b) => b.addEventListener('click', () => setTab(b.dataset.tab)));

  $('[data-remove]', root).addEventListener('click', () => {
    if (onRemove) onRemove();
  });

  $$('[data-set]', root).forEach((input) => {
    input.addEventListener('input', () => {
      const key = input.dataset.set;
      let value = input.type === 'checkbox' ? input.checked : input.value;
      if (input.type === 'number' || input.type === 'range') value = Number(value);
      state.settings[key] = value;
      if (key === 'filename') {
        refs.namePreview.textContent = value || '—';
      }
      updateSummary();
    });
  });

  $$('input[name="mode"]', root).forEach((r) => r.addEventListener('change', () => {
    state.settings.mode = r.value;
    updateSummary();
  }));
  $$('input[name="preset"]', root).forEach((r) => r.addEventListener('change', () => {
    const preset = r.value;
    const map = { strong: [110, 0.66], balanced: [150, 0.82], high: [200, 0.88] };
    const [dpi, q] = map[preset] || map.balanced;
    state.settings.dpi = dpi;
    state.settings.quality = q;
    refs.dpi.value = dpi;
    refs.quality.value = q;
    refs.dpiLabel.textContent = dpi;
    refs.qualityLabel.textContent = Math.round(q * 100);
    updateSummary();
  }));
  refs.dpi.addEventListener('input', () => { refs.dpiLabel.textContent = refs.dpi.value; });
  refs.quality.addEventListener('input', () => { refs.qualityLabel.textContent = Math.round(refs.quality.value * 100); });

  const thumbQueue = [];
  let activeThumbs = 0;
  const thumbObserver = 'IntersectionObserver' in window
    ? new IntersectionObserver((entries) => {
        for (const ent of entries) {
          if (ent.isIntersecting) {
            thumbObserver.unobserve(ent.target);
            const card = ent.target.closest('.page-card');
            if (card) thumbQueue.push(card);
            pumpThumbs();
          }
        }
      }, { rootMargin: '300px' })
    : null;

  function pumpThumbs() {
    while (activeThumbs < 2 && thumbQueue.length) {
      const card = thumbQueue.shift();
      activeThumbs++;
      renderThumb(card)
        .catch(() => {})
        .finally(() => { activeThumbs--; pumpThumbs(); });
    }
  }

  function scheduleVisibleThumbs() {
    $$('.page-card', refs.grid).forEach((card) => {
      if (thumbObserver) thumbObserver.observe(card);
      else thumbQueue.push(card);
    });
    pumpThumbs();
  }

  async function renderThumb(card) {
    const entry = state.pages.find((p) => p.uid === card.dataset.uid);
    if (!entry || entry.thumbnailDone) return;
    const holder = $('.thumb-wrap', card);
    const canvas = document.createElement('canvas');
    const page = await state.doc.getPage(entry.srcIndex + 1);
    const base = page.getViewport({ scale: 1 });
    const scale = 190 / Math.max(base.width, 1);
    const rotation = (page.rotate + entry.rotation) % 360;
    const viewport = page.getViewport({ scale, rotation });
    const dpr = Math.min(2, window.devicePixelRatio || 1);
    canvas.width = Math.max(1, Math.floor(viewport.width * dpr));
    canvas.height = Math.max(1, Math.floor(viewport.height * dpr));
    const ctx = canvas.getContext('2d', { alpha: false });
    ctx.fillStyle = '#fff';
    ctx.fillRect(0, 0, canvas.width, canvas.height);
    await page.render({
      canvasContext: ctx,
      viewport,
      transform: dpr !== 1 ? [dpr, 0, 0, dpr, 0, 0] : undefined,
    }).promise;
    holder.innerHTML = '';
    holder.append(canvas);
    entry.thumbnailDone = true;
  }

  function rerenderThumb(entry) {
    entry.thumbnailDone = false;
    const card = refs.grid.querySelector(`[data-uid="${entry.uid}"]`);
    if (!card) return;
    $('.thumb-wrap', card).innerHTML = '<div class="thumb-loading">Redrawing…</div>';
    renderThumb(card).catch(() => {});
  }

  function makeCard(entry) {
    const card = document.createElement('div');
    card.className = 'page-card';
    card.dataset.uid = entry.uid;
    card.innerHTML = `
      <div class="page-top">
        <input type="checkbox" aria-label="Select page ${entry.srcIndex + 1}">
        <span class="pnum">p. ${entry.srcIndex + 1}</span>
        <span class="flag" hidden>answer?</span>
      </div>
      <div class="thumb-wrap"><div class="thumb-loading">Loading…</div></div>
      <div class="page-actions">
        <button data-act="left" title="Move earlier" aria-label="Move page earlier">←</button>
        <button data-act="mark" title="Mark up this page" aria-label="Mark up page">Mark</button>
        <button data-act="rotate" title="Rotate 90°" aria-label="Rotate page">↻</button>
        <button data-act="right" title="Move later" aria-label="Move page later">→</button>
        <button data-act="delete" title="Remove from export" aria-label="Remove page from export">×</button>
      </div>
      <span class="mark-count" hidden></span>
    `;
    const cb = $('input', card);
    cb.addEventListener('change', () => {
      entry.selected = cb.checked;
      card.classList.toggle('is-selected', cb.checked);
      updateSummary();
    });
    $('[data-act="left"]', card).addEventListener('click', () => movePage(entry, -1));
    $('[data-act="right"]', card).addEventListener('click', () => movePage(entry, 1));
    $('[data-act="rotate"]', card).addEventListener('click', () => rotatePage(entry));
    $('[data-act="delete"]', card).addEventListener('click', () => {
      entry.deleted = !entry.deleted;
      card.classList.toggle('is-deleted', entry.deleted);
      updateSummary();
    });
    $('[data-act="mark"]', card).addEventListener('click', () => openMarker(entry, card));
    return card;
  }

  function paintCardMeta(entry) {
    const card = refs.grid.querySelector(`[data-uid="${entry.uid}"]`);
    if (!card) return;
    card.classList.toggle('is-deleted', entry.deleted);
    card.classList.toggle('is-selected', entry.selected);
    const cb = $('input', card);
    if (cb) cb.checked = entry.selected;
    const count = $('.mark-count', card);
    if (count) {
      const n = entry.marks.length;
      count.hidden = n === 0;
      count.textContent = `${n} mark${n === 1 ? '' : 's'}`;
    }
    const flag = $('.flag', card);
    if (flag) {
      const hits = state.flagsByPage.get(entry.srcIndex);
      flag.hidden = !hits;
      if (hits) flag.title = hits.join(', ');
    }
  }

  function renderGrid() {
    refs.grid.innerHTML = '';
    for (const entry of state.pages) {
      const card = makeCard(entry);
      refs.grid.append(card);
      paintCardMeta(entry);
    }
    scheduleVisibleThumbs();
    updateSummary();
  }

  function movePage(entry, dir) {
    const i = state.pages.indexOf(entry);
    const j = i + dir;
    if (j < 0 || j >= state.pages.length) return;
    [state.pages[i], state.pages[j]] = [state.pages[j], state.pages[i]];
    const card = refs.grid.querySelector(`[data-uid="${entry.uid}"]`);
    const other = refs.grid.querySelector(`[data-uid="${state.pages[i].uid}"]`);
    if (card && other) {
      if (dir < 0) refs.grid.insertBefore(card, other);
      else refs.grid.insertBefore(other, card);
    }
    updateSummary();
  }

  function rotatePage(entry) {
    entry.rotation = (entry.rotation + 90) % 360;
    for (const m of entry.marks) {
      const { x, y, w, h } = m;
      m.x = clamp(1 - (y + h), 0, 1);
      m.y = clamp(x, 0, 1);
      m.w = clamp(h, 0, 1);
      m.h = clamp(w, 0, 1);
    }
    paintCardMeta(entry);
    rerenderThumb(entry);
  }

  function updateSummary() {
    const kept = state.pages.filter((p) => !p.deleted).length;
    const selected = state.pages.filter((p) => p.selected).length;
    const marks = state.pages.reduce((n, p) => n + p.marks.length, 0);
    refs.summary.textContent = `${kept} of ${state.pages.length} pages kept · ${selected} selected · ${marks} marks`;
    refs.exportSummary.textContent = buildExportSentence(kept);
    refs.modeHint.textContent = state.settings.mode === 'secure'
      ? 'Every page becomes an image. Hidden text, links, scripts, and structure are destroyed. Best for answer-key material; text is no longer selectable.'
      : 'Pages stay as text unless they contain a redaction or blur. Those pages are automatically flattened so the covered text cannot be copied.';
    const rasterOn = state.settings.mode === 'secure' || state.pages.some((p) => !p.deleted && p.marks.some((m) => m.type === 'redact' || m.type === 'blur'));
    refs.rasterCard.hidden = !rasterOn;
  }

  function buildExportSentence(kept) {
    const bits = [`${kept} page${kept === 1 ? '' : 's'}`];
    if (state.settings.autoTrim) bits.push('auto-trimmed margins');
    if (state.settings.pageSize !== 'keep') bits.push(state.settings.pageSize === 'a4' ? 'A4' : 'US Letter');
    bits.push(state.settings.mode === 'secure' ? 'flattened to images' : 'text preserved where safe');
    return bits.join(' · ');
  }

  $$('[data-bulk]', root).forEach((b) => b.addEventListener('click', () => {
    const action = b.dataset.bulk;
    if (action === 'all') state.pages.forEach((p) => { p.selected = true; });
    if (action === 'none') state.pages.forEach((p) => { p.selected = false; });
    if (action === 'delete') state.pages.forEach((p) => { if (p.selected) p.deleted = true; });
    if (action === 'restore') state.pages.forEach((p) => { if (p.selected) p.deleted = false; });
    if (action === 'rotate') state.pages.forEach((p) => { if (p.selected) rotatePage(p); });
    if (action === 'keep') state.pages.forEach((p) => { p.deleted = !p.selected; });
    state.pages.forEach(paintCardMeta);
    updateSummary();
  }));

  let markerDialog = null;
  async function openMarker(entry, card) {
    if (!markerDialog) {
      markerDialog = document.createElement('dialog');
      markerDialog.className = 'dialog mark-dialog';
      document.body.append(markerDialog);
    }
    const page = await state.doc.getPage(entry.srcIndex + 1);
    const base = page.getViewport({ scale: 1 });
    const rotation = (page.rotate + entry.rotation) % 360;
    const widthTarget = Math.min(900, Math.max(300, window.innerWidth - 80));
    const scale = widthTarget / base.width;
    const viewport = page.getViewport({ scale, rotation });
    const dpr = Math.min(2, window.devicePixelRatio || 1);
    const canvas = document.createElement('canvas');
    canvas.width = Math.floor(viewport.width * dpr);
    canvas.height = Math.floor(viewport.height * dpr);
    canvas.style.width = `${viewport.width}px`;
    const ctx = canvas.getContext('2d', { alpha: false });
    ctx.fillStyle = '#fff';
    ctx.fillRect(0, 0, canvas.width, canvas.height);
    await page.render({
      canvasContext: ctx, viewport,
      transform: dpr !== 1 ? [dpr, 0, 0, dpr, 0, 0] : undefined,
    }).promise;

    let tool = 'highlight';
    const working = entry.marks.map((m) => ({ ...m }));
    markerDialog.innerHTML = `
      <div class="dialog-head">
        <h2>Mark up page ${entry.srcIndex + 1}</h2>
        <button class="icon-btn" data-close aria-label="Close">×</button>
      </div>
      <div class="mark-toolbar" role="toolbar" aria-label="Markup tools">
        <button class="tool-btn is-active" data-tool="highlight"><span class="tool-swatch" style="background:#f4c81f"></span>Highlight</button>
        <button class="tool-btn" data-tool="redact"><span class="tool-swatch" style="background:#101512"></span>Redact</button>
        <button class="tool-btn" data-tool="blur"><span class="tool-swatch" style="background:#9aa39d"></span>Blur</button>
        <button class="tool-btn" data-tool="erase">Erase</button>
        <span style="flex:1"></span>
        <button class="tool-btn" data-undo>Undo</button>
        <button class="tool-btn" data-clear>Clear page</button>
      </div>
      <div class="mark-body">
        <p class="mark-help" data-help>Drag a rectangle. Highlight keeps the text layer; Redact and Blur force this page to be flattened on export.</p>
        <div class="mark-canvas-wrap">
          <canvas></canvas>
          <div class="mark-layer"></div>
        </div>
      </div>
      <div class="mark-foot">
        <span class="tiny">Coordinates are stored relative to the page, so resizing the browser is safe.</span>
        <span class="spacer"></span>
        <button class="btn" data-cancel>Cancel</button>
        <button class="btn btn-primary" data-save>Apply marks</button>
      </div>
    `;
    const canvasHost = $('.mark-canvas-wrap', markerDialog);
    $('canvas', markerDialog).replaceWith(canvas);
    canvasHost.prepend(canvas);
    const layer = $('.mark-layer', markerDialog);

    function drawMarks() {
      layer.innerHTML = '';
      for (const m of working) {
        const d = document.createElement('div');
        d.className = `mark ${m.type}`;
        d.style.left = `${m.x * 100}%`;
        d.style.top = `${m.y * 100}%`;
        d.style.width = `${m.w * 100}%`;
        d.style.height = `${m.h * 100}%`;
        d.title = tool === 'erase' ? 'Click to erase this mark' : m.type;
        if (tool === 'erase') {
          d.addEventListener('click', (ev) => {
            ev.stopPropagation();
            const idx = working.indexOf(m);
            if (idx >= 0) working.splice(idx, 1);
            drawMarks();
          });
        }
        layer.append(d);
      }
      layer.classList.toggle('is-erasing', tool === 'erase');
    }
    drawMarks();

    $$('[data-tool]', markerDialog).forEach((b) => b.addEventListener('click', () => {
      tool = b.dataset.tool;
      $$('[data-tool]', markerDialog).forEach((x) => x.classList.toggle('is-active', x === b));
      $('[data-help]', markerDialog).textContent = tool === 'erase'
        ? 'Click an existing mark to remove it.'
        : 'Drag a rectangle. Highlight keeps the text layer; Redact and Blur force this page to be flattened on export.';
      drawMarks();
    }));
    $('[data-undo]', markerDialog).addEventListener('click', () => { working.pop(); drawMarks(); });
    $('[data-clear]', markerDialog).addEventListener('click', () => { working.length = 0; drawMarks(); });
    $('[data-save]', markerDialog).addEventListener('click', () => {
      entry.marks = working.map((m) => ({
        type: m.type,
        x: clamp(m.x, 0, 1), y: clamp(m.y, 0, 1),
        w: clamp(m.w, 0, 1 - clamp(m.x, 0, 1)),
        h: clamp(m.h, 0, 1 - clamp(m.y, 0, 1)),
      })).filter((m) => m.w > 0.004 && m.h > 0.004);
      paintCardMeta(entry);
      updateSummary();
      markerDialog.close();
    });
    $('[data-close]', markerDialog).addEventListener('click', () => markerDialog.close());
    $('[data-cancel]', markerDialog).addEventListener('click', () => markerDialog.close());

    let drag = null;
    let ghost = null;
    layer.onpointerdown = (ev) => {
      if (tool === 'erase') return;
      if (ev.button != null && ev.button !== 0) return;
      const r = layer.getBoundingClientRect();
      drag = {
        x: clamp((ev.clientX - r.left) / r.width, 0, 1),
        y: clamp((ev.clientY - r.top) / r.height, 0, 1),
      };
      ghost = document.createElement('div');
      ghost.className = `mark ${tool}`;
      layer.append(ghost);
      layer.setPointerCapture(ev.pointerId);
      ev.preventDefault();
    };
    layer.onpointermove = (ev) => {
      if (!drag || !ghost) return;
      const r = layer.getBoundingClientRect();
      const x = clamp((ev.clientX - r.left) / r.width, 0, 1);
      const y = clamp((ev.clientY - r.top) / r.height, 0, 1);
      const m = {
        type: tool,
        x: Math.min(drag.x, x), y: Math.min(drag.y, y),
        w: Math.abs(x - drag.x), h: Math.abs(y - drag.y),
      };
      ghost.style.left = `${m.x * 100}%`;
      ghost.style.top = `${m.y * 100}%`;
      ghost.style.width = `${m.w * 100}%`;
      ghost.style.height = `${m.h * 100}%`;
    };
    layer.onpointerup = (ev) => {
      if (!drag || !ghost) return;
      const r = layer.getBoundingClientRect();
      const x = clamp((ev.clientX - r.left) / r.width, 0, 1);
      const y = clamp((ev.clientY - r.top) / r.height, 0, 1);
      const m = {
        type: tool,
        x: Math.min(drag.x, x), y: Math.min(drag.y, y),
        w: Math.abs(x - drag.x), h: Math.abs(y - drag.y),
      };
      drag = null;
      ghost.remove();
      ghost = null;
      if (m.w > 0.004 && m.h > 0.004) {
        working.push(m);
        drawMarks();
      }
    };

    markerDialog.showModal();
  }

  $('#scanBtn', root).addEventListener('click', async () => {
    const raw = $('#kwInput', root).value.trim();
    const keywords = raw.split(',').map((s) => s.trim()).filter(Boolean);
    if (!keywords.length) return toast('Add at least one keyword to scan for.');
    const btn = $('#scanBtn', root);
    btn.disabled = true;
    btn.textContent = 'Scanning…';
    refs.scanResults.innerHTML = '';
    const found = [];
    try {
      for (let i = 0; i < state.pages.length; i++) {
        const entry = state.pages[i];
        const page = await state.doc.getPage(entry.srcIndex + 1);
        const tc = await page.getTextContent();
        const text = tc.items.map((it) => it.str || '').join(' ');
        const hits = [];
        for (const kw of keywords) {
          if (text.toLowerCase().includes(kw.toLowerCase())) hits.push(kw);
        }
        if (hits.length) {
          state.flagsByPage.set(entry.srcIndex, hits);
          paintCardMeta(entry);
          found.push({ entry, hits, excerpt: makeExcerpt(text, hits) });
        }
        if (i % 8 === 0 && (i < 80 || i % 40 === 0)) {
          refs.scanResults.innerHTML = `<p class="tiny">Scanned ${i + 1} of ${state.pages.length} pages…</p>`;
          await new Promise((r) => setTimeout(r, 0));
        }
      }
      if (!found.length) {
        refs.scanResults.innerHTML = '<div class="ok-box">No matching text found. Scanned handwriting and images are invisible to this check.</div>';
      } else {
        refs.scanResults.innerHTML = `
          <div class="warn-box">Found ${found.length} page${found.length === 1 ? '' : 's'} with matching text. Review each one before deleting — false positives are common.</div>
          ${found.map(({ entry, hits, excerpt }) => `
            <div class="scan-hit">
              <button data-jump="${entry.uid}">Page ${entry.srcIndex + 1}</button>
              <span class="tiny"> · matched: ${escapeHtml(hits.join(', '))}</span>
              <p>${escapeHtml(excerpt)}</p>
            </div>`).join('')}
          <div class="row" style="margin-top:4px">
            <button class="btn btn-sm" data-scan-select type="button">Select flagged pages</button>
            <button class="btn btn-sm" data-scan-delete type="button">Remove flagged pages from export</button>
          </div>
        `;
        $$('[data-jump]', refs.scanResults).forEach((b) => b.addEventListener('click', () => {
          const card = refs.grid.querySelector(`[data-uid="${b.dataset.jump}"]`);
          if (card) {
            card.scrollIntoView({ behavior: 'smooth', block: 'center' });
            card.animate([{ outline: '3px solid #d29a2e' }, { outline: '3px solid transparent' }], { duration: 1400 });
          }
        }));
        $('[data-scan-select]', refs.scanResults).addEventListener('click', () => {
          found.forEach(({ entry }) => { entry.selected = true; paintCardMeta(entry); });
          updateSummary();
          setTab('pages');
        });
        $('[data-scan-delete]', refs.scanResults).addEventListener('click', () => {
          found.forEach(({ entry }) => { entry.deleted = true; entry.selected = false; paintCardMeta(entry); });
          updateSummary();
          setTab('pages');
        });
      }
    } catch (e) {
      refs.scanResults.innerHTML = `<div class="danger-box">The scan failed: ${escapeHtml(e.message || e)}</div>`;
    } finally {
      btn.disabled = false;
      btn.textContent = 'Scan pages';
    }
  });

  function makeExcerpt(text, hits) {
    const lower = text.toLowerCase();
    let idx = -1;
    for (const h of hits) {
      const found = lower.indexOf(h.toLowerCase());
      if (found >= 0 && (idx < 0 || found < idx)) idx = found;
    }
    if (idx < 0) return text.slice(0, 180);
    const start = Math.max(0, idx - 60);
    return `${start > 0 ? '…' : ''}${text.slice(start, start + 200).trim()}…`;
  }

  refs.exportBtn.addEventListener('click', () => runExport(false));
  refs.quickBtn.addEventListener('click', () => runExport(true));

  async function runExport(quick) {
    const kept = state.pages.filter((p) => !p.deleted);
    if (!kept.length) return toast('Keep at least one page before exporting.', 'error');
    if (metaLib.encrypted) return toast('Unlock the PDF first, then reload it.', 'error', 'Encrypted PDF');
    if (quick) {
      state.settings.mode = 'mixed';
      state.settings.autoTrim = false;
      state.settings.pageSize = 'keep';
      state.settings.filename = `${base}-clean.pdf`;
      refs.filename.value = state.settings.filename;
      refs.namePreview.textContent = state.settings.filename;
      updateSummary();
      toast('Quick clean keeps your current page selection and removes metadata only.', 'info');
    }
    const filename = withExt(refs.filename.value.trim() || state.settings.filename, 'pdf');
    if (!filename.toLowerCase().endsWith('.pdf')) return toast('Filename must end in .pdf');

    const p = progress(quick ? 'Quick-cleaning PDF…' : 'Building clean PDF…');
    refs.exportBtn.disabled = true;
    refs.quickBtn.disabled = true;
    try {
      const result = await buildPdf(state, {
        quick,
        onProgress: (done, total, label) => p.update((done / total) * 100, label),
      });
      const blob = new Blob([result.bytes], { type: 'application/pdf' });
      state.output = { blob, filename, report: result.report };
      downloadBlob(blob, filename);
      renderOutput(filename, blob, result.report);
      if (onExported) onExported({ blob, filename });
      toast(`Saved ${filename}`, 'success', 'PDF exported');
    } catch (e) {
      console.error(e);
      toast(e.message || String(e), 'error', 'Export failed');
    } finally {
      p.done();
      refs.exportBtn.disabled = false;
      refs.quickBtn.disabled = false;
    }
  }

  function renderOutput(filename, blob, report) {
    refs.output.hidden = false;
    refs.output.innerHTML = `
      <div class="row-between">
        <div>
          <strong class="filename-preview">${escapeHtml(filename)}</strong>
          <div class="size-line">${fmtBytes(blob.size)} · ${Math.round(blob.size / Math.max(file.size, 1) * 100)}% of original</div>
        </div>
        <button class="btn btn-sm" data-again type="button">Download again</button>
      </div>
      <ul class="report">${report.map((r) => `<li>${escapeHtml(r)}</li>`).join('')}</ul>
    `;
    $('[data-again]', refs.output).addEventListener('click', () => downloadBlob(blob, filename));
  }

  renderGrid();
  updateSummary();
  setTab('inspect');

  return {
    el: root,
    kind: 'pdf',
    name: file.name,
    size: file.size,
    state,
    destroy() {
      try { state.doc.destroy(); } catch { /* ignore */ }
      try { state.task?.destroy(); } catch { /* ignore */ }
      if (markerDialog) markerDialog.remove();
    },
  };
}

/* ================= PDF BUILD PIPELINE ================= */

const PAGE_SIZES = {
  a4: [595.28, 841.89],
  letter: [612, 792],
};

function normalizeAngle(a) {
  return ((a % 360) + 360) % 360;
}

async function canvasFromViewport(page, viewport, dpr = 1) {
  const canvas = document.createElement('canvas');
  canvas.width = Math.max(1, Math.floor(viewport.width * dpr));
  canvas.height = Math.max(1, Math.floor(viewport.height * dpr));
  const ctx = canvas.getContext('2d', { alpha: false });
  ctx.fillStyle = '#fff';
  ctx.fillRect(0, 0, canvas.width, canvas.height);
  await page.render({
    canvasContext: ctx,
    viewport,
    transform: dpr !== 1 ? [dpr, 0, 0, dpr, 0, 0] : undefined,
  }).promise;
  return canvas;
}

/* CanvasRenderingContext2D.filter is missing in older Safari. Without a
   fallback the blur mark renders as nothing, leaving the region legible. */
function supportsCanvasFilter(ctx) {
  return typeof ctx.filter === 'string';
}

function pixelateRegion(ctx, source, x, y, w, h, block) {
  const sw = Math.max(1, Math.floor(w));
  const sh = Math.max(1, Math.floor(h));
  const tw = Math.max(1, Math.round(sw / block));
  const th = Math.max(1, Math.round(sh / block));
  const tmp = document.createElement('canvas');
  tmp.width = tw;
  tmp.height = th;
  const tctx = tmp.getContext('2d');
  tctx.imageSmoothingEnabled = true;
  tctx.drawImage(source, x, y, sw, sh, 0, 0, tw, th);
  ctx.save();
  ctx.imageSmoothingEnabled = false;
  ctx.drawImage(tmp, 0, 0, tw, th, x, y, sw, sh);
  ctx.imageSmoothingEnabled = true;
  ctx.restore();
}

function applyMarksToCanvas(canvas, marks) {
  const w = canvas.width;
  const h = canvas.height;
  const ctx = canvas.getContext('2d');
  const canFilter = supportsCanvasFilter(ctx);
  for (const m of marks) {
    const x = m.x * w;
    const y = m.y * h;
    const mw = m.w * w;
    const mh = m.h * h;
    if (mw < 2 || mh < 2) continue;
    if (m.type === 'highlight') {
      ctx.save();
      ctx.fillStyle = 'rgba(255, 218, 42, 0.38)';
      ctx.fillRect(x, y, mw, mh);
      ctx.restore();
    } else if (m.type === 'redact') {
      ctx.save();
      ctx.fillStyle = '#0b0f0d';
      ctx.fillRect(x, y, mw, mh);
      ctx.restore();
    } else if (m.type === 'blur') {
      if (!canFilter) {
        pixelateRegion(ctx, canvas, x, y, mw, mh, Math.max(6, Math.round(w / 120)));
        continue;
      }
      const pad = Math.max(4, Math.round(w / 180));
      const sx = Math.max(0, Math.floor(x) - pad);
      const sy = Math.max(0, Math.floor(y) - pad);
      const sw = Math.min(w - sx, Math.ceil(mw) + pad * 2);
      const sh = Math.min(h - sy, Math.ceil(mh) + pad * 2);
      if (sw <= 0 || sh <= 0) continue;
      const tmp = document.createElement('canvas');
      tmp.width = sw;
      tmp.height = sh;
      const tctx = tmp.getContext('2d');
      tctx.drawImage(canvas, sx, sy, sw, sh, 0, 0, sw, sh);
      ctx.save();
      ctx.beginPath();
      ctx.rect(x, y, mw, mh);
      ctx.clip();
      ctx.filter = `blur(${Math.max(8, Math.round(w / 90))}px)`;
      ctx.drawImage(tmp, 0, 0, sw, sh, sx, sy, sw, sh);
      ctx.filter = 'none';
      ctx.restore();
    }
  }
}

function contentBox(canvas, threshold = 247) {
  const ctx = canvas.getContext('2d');
  const { width: w, height: h } = canvas;
  const data = ctx.getImageData(0, 0, w, h).data;
  let minX = w, minY = h, maxX = -1, maxY = -1;
  const step = Math.max(1, Math.floor(Math.max(w, h) / 1600));
  for (let y = 0; y < h; y += step) {
    for (let x = 0; x < w; x += step) {
      const i = (y * w + x) * 4;
      const a = data[i + 3];
      if (a < 12) continue;
      const r = data[i], g = data[i + 1], b = data[i + 2];
      if (r < threshold || g < threshold || b < threshold) {
        if (x < minX) minX = x;
        if (y < minY) minY = y;
        if (x > maxX) maxX = x;
        if (y > maxY) maxY = y;
      }
    }
  }
  if (maxX < 0) return null;
  return { x: minX, y: minY, w: maxX - minX + 1, h: maxY - minY + 1 };
}

function cropCanvas(canvas, box) {
  const out = document.createElement('canvas');
  out.width = Math.max(1, Math.round(box.w));
  out.height = Math.max(1, Math.round(box.h));
  const ctx = out.getContext('2d', { alpha: false });
  ctx.fillStyle = '#fff';
  ctx.fillRect(0, 0, out.width, out.height);
  ctx.drawImage(canvas, box.x, box.y, box.w, box.h, 0, 0, out.width, out.height);
  return out;
}

function grayscaleCanvas(canvas) {
  const out = document.createElement('canvas');
  out.width = canvas.width;
  out.height = canvas.height;
  const ctx = out.getContext('2d', { alpha: false });
  ctx.filter = 'grayscale(1)';
  ctx.drawImage(canvas, 0, 0);
  ctx.filter = 'none';
  return out;
}

async function detectCropBox(page, marginPt) {
  const base = page.getViewport({ scale: 1, rotation: 0 });
  const scale = Math.min(1.4, 1500 / Math.max(base.width, base.height));
  const viewport = page.getViewport({ scale, rotation: 0 });
  const canvas = await canvasFromViewport(page, viewport, 1);
  const box = contentBox(canvas);
  if (!box) return null;
  const m = marginPt * scale;
  const x = Math.max(0, box.x - m);
  const y = Math.max(0, box.y - m);
  const right = Math.min(canvas.width, box.x + box.w + m);
  const bottom = Math.min(canvas.height, box.y + box.h + m);
  const w = right - x;
  const h = bottom - y;
  if (w < 20 || h < 20) return null;
  return {
    x: x / scale,
    y: (canvas.height - bottom) / scale,
    width: w / scale,
    height: h / scale,
  };
}

/* Applied to SOURCE pages before copying. Anything removed here is never
   pulled into the output, so annotation text cannot survive as orphans. */
function stripPageNode(page, { keepAnnotations = false } = {}) {
  const keys = ['AA', 'Metadata', 'PieceInfo', 'Thumb', 'B', 'Dur', 'Trans'];
  if (!keepAnnotations) keys.push('Annots');
  for (const key of keys) {
    try { page.node.delete(PDFName.of(key)); } catch { /* ignore */ }
  }
}

function stripCatalog(doc, settings) {
  const drop = [
    'Metadata', 'PieceInfo', 'OpenAction', 'AA', 'Names', 'Outlines',
    'PageLabels', 'Collection', 'SpiderInfo', 'MarkInfo', 'StructTreeRoot',
    'Perms', 'Legal',
  ];
  if (settings.removeForms) drop.push('AcroForm');
  for (const key of drop) {
    try { doc.catalog.delete(PDFName.of(key)); } catch { /* ignore */ }
  }
}

function clearDocumentInfo(doc) {
  try {
    const ref = doc.context.trailerInfo.Info;
    if (ref) {
      const info = doc.context.lookup(ref);
      if (info instanceof PDFDict) {
        for (const key of info.keys()) info.delete(key);
      }
    }
  } catch { /* ignore */ }
  try { delete doc.context.trailerInfo.ID; } catch { /* ignore */ }
}

function fitImageOnPage(page, imgW, imgH, pageW, pageH, margin) {
  const availW = Math.max(1, pageW - margin * 2);
  const availH = Math.max(1, pageH - margin * 2);
  const s = Math.min(availW / imgW, availH / imgH);
  const w = imgW * s;
  const h = imgH * s;
  return { x: (pageW - w) / 2, y: (pageH - h) / 2, width: w, height: h };
}

export async function buildPdf(state, { quick = false, onProgress = () => {} } = {}) {
  const settings = state.settings;
  const all = state.pages;
  const kept = all.filter((p) => !p.deleted);
  if (!kept.length) throw new Error('No pages are left in the export.');
  if (kept.length > 600) throw new Error('Please export at most 600 pages at a time.');

  /* Declared once, at function scope, because the report at the bottom of
     this function reads them after the loop has finished. */
  const mode = quick ? 'mixed' : settings.mode;
  const doAutoTrim = quick ? false : !!settings.autoTrim;
  const targetSize = settings.pageSize !== 'keep' ? PAGE_SIZES[settings.pageSize] : null;
  const keepAnnotations = settings.removeAnnotations === false;

  const out = await PDFDocument.create({ updateMetadata: false });
  const report = [];
  const src = await PDFDocument.load(state.bytes.slice(0), {
    updateMetadata: false,
    ignoreEncryption: false,
  });

  for (const srcPage of src.getPages()) stripPageNode(srcPage, { keepAnnotations });

  const hasRedaction = (entry) => entry.marks.some((m) => m.type === 'redact' || m.type === 'blur');
  const totalWork = kept.length;
  let done = 0;
  let rasterCount = 0;

  for (const entry of kept) {
    const jsPage = await state.doc.getPage(entry.srcIndex + 1);
    const baseRotation = jsPage.rotate || 0;
    const totalRotation = normalizeAngle(baseRotation + entry.rotation);

    const needsRaster = mode === 'secure' || hasRedaction(entry) ||
      (entry.marks.length > 0 && totalRotation !== 0) ||
      (targetSize && totalRotation !== 0);

    if (needsRaster) {
      const dprScale = clamp((settings.dpi || 150) / 72, 0.5, 6);
      let viewport = jsPage.getViewport({ scale: dprScale, rotation: totalRotation });
      const capPx = 28_000_000;
      const px = viewport.width * viewport.height;
      if (px > capPx) {
        viewport = jsPage.getViewport({
          scale: dprScale * Math.sqrt(capPx / px),
          rotation: totalRotation,
        });
      }

      let canvas = await canvasFromViewport(jsPage, viewport, 1);
      applyMarksToCanvas(canvas, entry.marks);

      if (doAutoTrim) {
        const box = contentBox(canvas);
        if (box) {
          const m = (settings.trimMargin || 0) * (viewport.scale || 1);
          const bx = Math.max(0, box.x - m);
          const by = Math.max(0, box.y - m);
          const br = Math.min(canvas.width, box.x + box.w + m);
          const bb = Math.min(canvas.height, box.y + box.h + m);
          if (br - bx > 8 && bb - by > 8) {
            canvas = cropCanvas(canvas, { x: bx, y: by, w: br - bx, h: bb - by });
          }
        }
      }
      if (settings.grayscale) canvas = grayscaleCanvas(canvas);

      let pageW;
      let pageH;
      if (targetSize) {
        [pageW, pageH] = targetSize;
      } else {
        const scale = viewport.scale || 1;
        pageW = (canvas.width / viewport.width) * (viewport.width / scale);
        pageH = (canvas.height / viewport.height) * (viewport.height / scale);
      }
      if (!Number.isFinite(pageW) || pageW < 10) pageW = 595.28;
      if (!Number.isFinite(pageH) || pageH < 10) pageH = 841.89;

      const jpg = await blobFromCanvas(canvas, 'image/jpeg', settings.quality || 0.82);
      const embedded = await out.embedJpg(new Uint8Array(await jpg.arrayBuffer()));
      const page = out.addPage([pageW, pageH]);
      const margin = targetSize ? 18 : 0;
      page.drawImage(embedded, fitImageOnPage(page, canvas.width, canvas.height, pageW, pageH, margin));
      stripPageNode(page);
      rasterCount++;
    } else {
      const pdfLibPage = (await out.copyPages(src, [entry.srcIndex]))[0];
      pdfLibPage.setRotation(degrees(totalRotation));

      let crop = null;
      if (doAutoTrim) {
        try { crop = await detectCropBox(jsPage, settings.trimMargin || 0); } catch { crop = null; }
      }
      if (crop) {
        try { pdfLibPage.setCropBox(crop.x, crop.y, crop.width, crop.height); } catch { crop = null; }
      }

      if (targetSize && totalRotation === 0) {
        const [W, H] = targetSize;
        let cx = 0;
        let cy = 0;
        let cw = pdfLibPage.getWidth();
        let ch = pdfLibPage.getHeight();
        try {
          const cb = pdfLibPage.getCropBox();
          cx = cb.x; cy = cb.y; cw = cb.width; ch = cb.height;
        } catch { /* ignore */ }
        const s = Math.min(W / cw, H / ch);
        pdfLibPage.translateContent(-cx, -cy);
        pdfLibPage.scaleContent(s, s);
        pdfLibPage.translateContent((W - cw * s) / 2, (H - ch * s) / 2);
        pdfLibPage.setMediaBox(0, 0, W, H);
        pdfLibPage.setCropBox(0, 0, W, H);
      }

      if (entry.marks.length && totalRotation === 0) {
        let bx = 0;
        let by = 0;
        let bw = pdfLibPage.getWidth();
        let bh = pdfLibPage.getHeight();
        try {
          const cb = pdfLibPage.getCropBox();
          bx = cb.x; by = cb.y; bw = cb.width; bh = cb.height;
        } catch { /* ignore */ }
        for (const m of entry.marks.filter((x) => x.type === 'highlight')) {
          pdfLibPage.drawRectangle({
            x: bx + m.x * bw,
            y: by + (1 - m.y - m.h) * bh,
            width: m.w * bw,
            height: m.h * bh,
            color: rgb(1, 0.86, 0.18),
            opacity: 0.36,
            borderWidth: 0,
          });
        }
      }

      stripPageNode(pdfLibPage, { keepAnnotations });
      out.addPage(pdfLibPage);
    }

    done++;
    onProgress(done, totalWork, `Page ${done} of ${totalWork}`);
  }

  stripCatalog(out, settings);
  clearDocumentInfo(out);

  const bytes = await out.save({
    useObjectStreams: true,
    addDefaultPage: false,
    updateFieldAppearances: false,
  });

  report.push(`Kept ${kept.length} of ${all.length} page${all.length === 1 ? '' : 's'}.`);
  if (rasterCount) report.push(`Flattened ${rasterCount} page${rasterCount === 1 ? '' : 's'} to images — hidden text on those pages is destroyed.`);
  else report.push('Text layer preserved. Pages with redactions or blurs would be flattened automatically.');
  report.push('Removed document metadata, XMP, JavaScript, launch actions, and document IDs.');
  if (settings.removeAttachments !== false) report.push('Did not copy embedded files or attachments.');
  if (settings.removeAnnotations !== false) report.push('Removed page annotations, comments, and links.');
  if (settings.removeForms !== false) report.push('Removed form fields.');
  if (settings.removeBookmarks !== false) report.push('Removed bookmarks/outlines and page labels.');
  if (doAutoTrim) report.push(`Auto-trimmed white margins (${settings.trimMargin || 0} pt kept).`);
  if (targetSize) report.push(`Standardized page size to ${settings.pageSize === 'a4' ? 'A4' : 'US Letter'}.`);
  report.push('Rebuilt from selected pages in a fresh document, dropping old revisions and unreferenced objects.');

  return { bytes, report };
}
