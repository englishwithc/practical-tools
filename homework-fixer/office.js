import { safeFilename, toast } from './util.js';

const REMOVE_RELS = /(?:notesSlide|comments|commentAuthors|vbaProject|activeX|embeddings|thumbnail|custom\.xml)/i;

async function fflate() {
  return import('fflate');
}

function parseXml(text) {
  if (!text) return null;
  try {
    const doc = new DOMParser().parseFromString(text, 'application/xml');
    if (doc.querySelector('parsererror')) return null;
    return doc;
  } catch { return null; }
}

function textOf(doc, localName) {
  if (!doc) return '';
  const nodes = doc.getElementsByTagName('*');
  for (const n of nodes) {
    if (n.localName === localName) return (n.textContent || '').trim();
  }
  return '';
}

export async function inspectOffice(file) {
  const { unzipSync, strFromU8 } = await fflate();
  const bytes = new Uint8Array(await file.arrayBuffer());
  let files;
  try { files = unzipSync(bytes); }
  catch (e) { throw new Error('This Office file could not be opened as a ZIP package.'); }
  const core = files['docProps/core.xml'] ? strFromU8(files['docProps/core.xml']) : '';
  const app = files['docProps/app.xml'] ? strFromU8(files['docProps/app.xml']) : '';
  const coreDoc = parseXml(core);
  const appDoc = parseXml(app);
  const names = Object.keys(files);
  const ext = (file.name.match(/\.([^.]+)$/) || [])[1]?.toLowerCase() || '';
  const isPpt = ['pptx', 'pptm', 'ppsx', 'pps'].includes(ext);
  const isDoc = ['docx', 'docm'].includes(ext);
  const notes = names.filter((n) => /notesSlides\/notesSlide\d+\.xml$/i.test(n)).length;
  const comments = names.filter((n) => /comments(\d+)?\.xml$/i.test(n) || /commentsExtended|commentsIds|commentAuthors/.test(n)).length;
  const macros = names.some((n) => /vbaProject\.bin$/i.test(n) || /activeX\//i.test(n));
  const embeddings = names.filter((n) => /\/embeddings\//i.test(n)).length;
  const hasThumb = names.some((n) => /^docProps\/thumbnail\./.test(n));
  const meta = {
    creator: textOf(coreDoc, 'creator'),
    lastModifiedBy: textOf(coreDoc, 'lastModifiedBy'),
    title: textOf(coreDoc, 'title'),
    subject: textOf(coreDoc, 'subject'),
    keywords: textOf(coreDoc, 'keywords'),
    description: textOf(coreDoc, 'description'),
    category: textOf(coreDoc, 'category'),
    created: textOf(coreDoc, 'created'),
    modified: textOf(coreDoc, 'modified'),
    company: textOf(appDoc, 'Company'),
    manager: textOf(appDoc, 'Manager'),
    application: textOf(appDoc, 'Application'),
  };
  return {
    bytes, files: names.length, ext, isPpt, isDoc, notes, comments, macros, embeddings,
    hasThumb, meta, kindLabel: isPpt ? 'Presentation' : isDoc ? 'Document' : 'Spreadsheet',
  };
}

function blankCoreXml(oldXml) {
  let xml = oldXml || '';
  const tags = [
    'dc:creator', 'cp:lastModifiedBy', 'dc:title', 'dc:subject',
    'dc:description', 'cp:keywords', 'cp:category', 'cp:contentStatus',
    'cp:revision', 'cp:lastPrinted', 'dcterms:created', 'dcterms:modified',
    'dcterms:language', 'cp:version',
  ];
  if (!xml) {
    return '<?xml version="1.0" encoding="UTF-8" standalone="yes"?>' +
      '<cp:coreProperties xmlns:cp="http://schemas.openxmlformats.org/package/2006/metadata/core-properties" ' +
      'xmlns:dc="http://purl.org/dc/elements/1.1/" xmlns:dcterms="http://purl.org/dc/terms/" ' +
      'xmlns:dcmitype="http://purl.org/dc/dcmitype/" xmlns:xsi="http://www.w3.org/2001/XMLSchema-instance"/>';
  }
  for (const tag of tags) {
    const esc = tag.replace(':', '\\:');
    xml = xml.replace(new RegExp(`<${esc}(?:\\s[^>]*)?>[\\s\\S]*?</${esc}>`, 'g'), '');
    xml = xml.replace(new RegExp(`<${esc}(?:\\s[^>]*)?/>`, 'g'), '');
  }
  return xml;
}

function blankAppXml(oldXml) {
  if (!oldXml) return oldXml;
  let xml = oldXml;
  for (const tag of ['Company', 'Manager', 'Application', 'AppVersion', 'Template', 'HyperlinkBase', 'TotalTime']) {
    xml = xml.replace(new RegExp(`<${tag}(?:\\s[^>]*)?>[\\s\\S]*?</${tag}>`, 'g'), '');
    xml = xml.replace(new RegExp(`<${tag}(?:\\s[^>]*)?/>`, 'g'), '');
  }
  return xml;
}

function filterRels(xml, testTarget) {
  return xml.replace(/<Relationship\b[^>]*\/>/g, (tag) => {
    const type = (/Type="([^"]*)"/.exec(tag) || [])[1] || '';
    const target = (/Target="([^"]*)"/.exec(tag) || [])[1] || '';
    if (REMOVE_RELS.test(type) || REMOVE_RELS.test(target) || testTarget(type, target)) return '';
    return tag;
  });
}

function filterContentTypes(xml, removedPaths) {
  if (!xml) return xml;
  let out = xml;
  for (const path of removedPaths) {
    const esc = path.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
    out = out.replace(new RegExp(`<Override[^>]*PartName="/${esc}"[^>]*/>`, 'gi'), '');
  }
  return out;
}

export async function cleanOffice(file, opts, info) {
  const { unzipSync, zipSync, strFromU8, strToU8 } = await fflate();
  const bytes = info?.bytes || new Uint8Array(await file.arrayBuffer());
  const all = unzipSync(bytes);
  const out = {};
  const removed = [];
  const actions = [];

  for (const [name, data] of Object.entries(all)) {
    const lower = name.toLowerCase();
    if (lower === 'docprops/custom.xml' || /^docprops\/thumbnail\./.test(lower)) {
      removed.push(name);
      continue;
    }
    if (opts.removeNotes && /notesSlides\//i.test(lower)) { removed.push(name); continue; }
    if (opts.removeComments && /(^|\/)comments(\d+)?\.xml$|commentsExtended|commentsIds|commentAuthors|people\.xml$/i.test(lower)) {
      removed.push(name);
      continue;
    }
    if (opts.removeMacros && (/vbaProject\.bin$/i.test(name) || /activeX\//i.test(lower) || /vbadata\.xml$/i.test(lower))) {
      removed.push(name);
      continue;
    }
    if (opts.removeEmbeddings && /\/embeddings\//i.test(lower)) { removed.push(name); continue; }
    out[name] = data;
  }

  if (out['docProps/core.xml']) {
    const xml = blankCoreXml(strFromU8(out['docProps/core.xml']));
    out['docProps/core.xml'] = strToU8(xml);
    actions.push('Cleared author, last-modified-by, title, subject, keywords, and dates in docProps/core.xml.');
  } else {
    out['docProps/core.xml'] = strToU8(blankCoreXml(''));
    actions.push('Added a blank core properties file.');
  }
  if (out['docProps/app.xml']) {
    out['docProps/app.xml'] = strToU8(blankAppXml(strFromU8(out['docProps/app.xml'])));
    actions.push('Cleared company, manager, and application fields in docProps/app.xml.');
  }

  // Remove relationships that point at deleted parts, and the parts themselves.
  for (const [name, data] of Object.entries(out)) {
    if (!name.endsWith('.rels')) continue;
    const xml = strFromU8(data);
    const filtered = filterRels(xml, () => false);
    if (filtered !== xml) out[name] = strToU8(filtered);
  }
  if (out['[Content_Types].xml']) {
    out['[Content_Types].xml'] = strToU8(filterContentTypes(strFromU8(out['[Content_Types].xml']), removed));
  }

  if (removed.length) actions.push(`Removed ${removed.length} non-content part${removed.length === 1 ? '' : 's'}: ${removed.slice(0, 6).join(', ')}${removed.length > 6 ? '…' : ''}.`);
  if (opts.removeNotes) actions.push('Removed slide-speaker notes (check that no teacher-only explanation was needed).');
  if (opts.removeComments) actions.push('Removed comments where present. Word may still show comment anchors in the text.');
  if (opts.removeMacros) actions.push('Removed VBA macros and ActiveX parts.');
  if (opts.removeEmbeddings) actions.push('Removed embedded OLE/package objects. Some slides may show a missing-object placeholder.');
  actions.push('Re-zipped the OOXML package. Verify it opens in PowerPoint/Word/Excel before class.');

  const ext = info?.ext || (file.name.match(/\.([^.]+)$/) || [])[1]?.toLowerCase() || 'pptx';
  const blob = new Blob([zipSync(out, { level: 6 })], { type: 'application/octet-stream' });
  return { blob, ext, actions };
}
