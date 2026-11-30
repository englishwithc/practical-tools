import {
  $, clamp, fmtBytes, escapeHtml, safeFilename, withExt,
  blobFromCanvas, loadImageElement, blobFromCanvas as toBlob,
} from './util.js';

/* ============================== IMAGES ============================== */

function sniffImage(bytes) {
  const b = bytes;
  if (b[0] === 0xFF && b[1] === 0xD8 && b[2] === 0xFF) return 'jpeg';
  if (b[0] === 0x89 && b[1] === 0x50 && b[2] === 0x4E && b[3] === 0x47) return 'png';
  if (b[0] === 0x47 && b[1] === 0x49 && b[2] === 0x46) return 'gif';
  if (b[0] === 0x52 && b[1] === 0x49 && b[2] === 0x46 && b[3] === 0x46 &&
      b[8] === 0x57 && b[9] === 0x45 && b[10] === 0x42 && b[11] === 0x50) return 'webp';
  if (b[0] === 0x42 && b[1] === 0x4D) return 'bmp';
  const head = new TextDecoder('utf-8', { fatal: false }).decode(b.slice(0, 600)).trim();
  if (/<svg[\s>]/i.test(head) || (/<\?xml/i.test(head) && /<svg/i.test(head))) return 'svg';
  return 'unknown';
}

function concatBytes(parts) {
  const total = parts.reduce((n, p) => n + p.length, 0);
  const out = new Uint8Array(total);
  let o = 0;
  for (const p of parts) { out.set(p, o); o += p.length; }
  return out;
}

// Lossless JPEG: drop APP1 (EXIF/XMP), APP3–APP13 (IPTC etc.), APP15, COM.
// Keeps APP0 (JFIF), APP2 (ICC), APP14 (Adobe colour transform).
export function stripJpeg(bytes) {
  if (!(bytes[0] === 0xFF && bytes[1] === 0xD8)) throw new Error('Not a JPEG.');
  const parts = [bytes.subarray(0, 2)];
  let i = 2;
  while (i < bytes.length - 1) {
    if (bytes[i] !== 0xFF) { parts.push(bytes.subarray(i)); break; }
    let j = i + 1;
    while (bytes[j] === 0xFF) j++;
    const marker = bytes[j];
    if (marker === 0xD9) { parts.push(bytes.subarray(i, j + 1)); break; }
    if (marker === 0xDA) {
      // SOS: copy entropy-coded data, stopping at the first EOI marker.
      let k = j + 1;
      while (k < bytes.length - 1) {
        if (bytes[k] === 0xFF && bytes[k + 1] === 0xD9) { k += 2; break; }
        k++;
      }
      parts.push(bytes.subarray(i, Math.min(k, bytes.length)));
      break;
    }
    if (marker === 0x01 || (marker >= 0xD0 && marker <= 0xD7)) {
      // Standalone markers.
      parts.push(bytes.subarray(i, j + 1));
      i = j + 1;
      continue;
    }
    const len = (bytes[j + 1] << 8) | bytes[j + 2];
    if (len < 2) break;
    const end = j + 1 + len;
    const strip = (marker === 0xE1) ||
      (marker >= 0xE3 && marker <= 0xED) ||
      marker === 0xEF || marker === 0xFE;
    if (!strip) parts.push(bytes.subarray(i, Math.min(end, bytes.length)));
    i = end;
    if (i >= bytes.length) break;
  }
  return concatBytes(parts);
}

// Lossless PNG: drop tEXt/zTXt/iTXt/eXIf/tIME, stop at IEND.
export function stripPng(bytes) {
  const sig = bytes.subarray(0, 8);
  const parts = [sig];
  let i = 8;
  const drop = new Set(['tEXt', 'zTXt', 'iTXt', 'eXIf', 'tIME']);
  while (i + 8 <= bytes.length) {
    const view = new DataView(bytes.buffer, bytes.byteOffset + i, 8);
    const len = view.getUint32(0);
    const type = new TextDecoder('latin1').decode(bytes.subarray(i + 4, i + 8));
    const end = i + 12 + len;
    if (end > bytes.length) break;
    if (!drop.has(type)) parts.push(bytes.subarray(i, end));
    if (type === 'IEND') break;
    i = end;
  }
  return concatBytes(parts);
}

// Lossless WebP: drop EXIF/XMP chunks and clear their VP8X flags.
export function stripWebp(bytes) {
  if (new TextDecoder('latin1').decode(bytes.subarray(0, 4)) !== 'RIFF') throw new Error('Not a WebP.');
  const parts = [];
  let i = 12;
  while (i + 8 <= bytes.length) {
    const type = new TextDecoder('latin1').decode(bytes.subarray(i, i + 4));
    const size = new DataView(bytes.buffer, bytes.byteOffset + i + 4, 4).getUint32(0, true);
    const end = i + 8 + size + (size % 2);
    if (end > bytes.length) break;
    if (type !== 'EXIF' && type !== 'XMP ') {
      const chunk = bytes.subarray(i, end);
      parts.push(chunk);
      if (type === 'VP8X' && size >= 1) {
        const copy = chunk.slice();
        copy[8] &= ~0x0C; // clear EXIF (0x08) and XMP (0x04) flags
        parts[parts.length - 1] = copy;
      }
    }
    i = end;
  }
  const body = concatBytes(parts);
  const out = new Uint8Array(12 + body.length);
  out.set(new TextEncoder().encode('RIFF'), 0);
  new DataView(out.buffer).setUint32(4, 4 + body.length, true);
  out.set(new TextEncoder().encode('WEBP'), 8);
  out.set(body, 12);
  return out;
}

function sanitizeSvg(text) {
  const parser = new DOMParser();
  const doc = parser.parseFromString(text, 'image/svg+xml');
  if (doc.querySelector('parsererror')) throw new Error('The SVG could not be parsed.');
  const svg = doc.documentElement;
  if (!svg || svg.localName.toLowerCase() !== 'svg') throw new Error('No <svg> root found.');
  for (const node of [...svg.querySelectorAll('script, metadata, title, desc, foreignObject')]) node.remove();
  for (const node of [...svg.querySelectorAll('*')]) {
    for (const attr of [...node.attributes]) {
      const name = attr.name.toLowerCase();
      const val = attr.value.trim();
      if (name.startsWith('on')) node.removeAttribute(attr.name);
      else if ((name === 'href' || name === 'xlink:href') && /^\s*(javascript:|data:text\/html|https?:)/i.test(val)) {
        node.removeAttribute(attr.name);
      }
      else if (name === 'style' && /(@import|url\s*\(\s*['"]?https?:)/i.test(val)) {
        node.removeAttribute(attr.name);
      }
    }
  }
  const style = svg.querySelector('style');
  if (style) {
    style.textContent = style.textContent
      .replace(/@import[^;]+;/gi, '')
      .replace(/url\s*\(\s*['"]?https?:[^)]*\)/gi, 'none');
  }
  for (const pi of [...doc.childNodes]) {
    if (pi.nodeType === 7) pi.remove();
  }
  const xml = new XMLSerializer().serializeToString(svg);
  return new XMLSerializer().serializeToString(doc);
}

const EXIF_LABELS = {
  Make: 'Camera make', Model: 'Camera model', LensModel: 'Lens',
  Software: 'Software', Artist: 'Artist', Copyright: 'Copyright',
  DateTimeOriginal: 'Taken', CreateDate: 'Created', ModifyDate: 'Modified',
  SerialNumber: 'Serial number', OwnerName: 'Owner',
  GPSLatitude: 'GPS latitude', GPSLongitude: 'GPS longitude', GPSAltitude: 'GPS altitude',
};

export async function inspectImage(file) {
  const bytes = new Uint8Array(await file.arrayBuffer());
  const type = sniffImage(bytes);
  let width = 0, height = 0, exif = null, exifError = '';
  let url;
  try {
    url = URL.createObjectURL(file);
    if (type === 'svg') {
      const text = new TextDecoder('utf-8').decode(bytes);
      const clean = sanitizeSvg(text);
      const cleanUrl = URL.createObjectURL(new Blob([clean], { type: 'image/svg+xml' }));
      const img = await loadImageElement(cleanUrl);
      width = img.naturalWidth || 0;
      height = img.naturalHeight || 0;
      URL.revokeObjectURL(cleanUrl);
    } else {
      const img = await loadImageElement(url);
      width = img.naturalWidth;
      height = img.naturalHeight;
    }
    if (type === 'jpeg' || type === 'png' || type === 'webp') {
      try {
        const exifr = await import('exifr');
        exif = await exifr.parse(bytes, { gps: true, tiff: true, xmp: true, iptc: true });
      } catch (e) { exifError = e.message || String(e); }
    }
  } finally {
    if (url) URL.revokeObjectURL(url);
  }
  const tags = [];
  if (exif) {
    for (const [k, label] of Object.entries(EXIF_LABELS)) {
      const v = exif[k];
      if (v != null && v !== '') tags.push({ key: k, label, value: formatExifValue(v) });
    }
    if (exif.latitude != null || exif.GPSLatitude != null) {
      tags.push({ key: 'gps', label: 'GPS coordinates', value: String(exif.latitude ?? exif.GPSLatitude) + ', ' + String(exif.longitude ?? exif.GPSLongitude) });
    }
  }
  const lossless = ['jpeg', 'png', 'webp'].includes(type);
  return { bytes, type, width, height, tags, exifError, lossless };
}

function formatExifValue(v) {
  if (v instanceof Date) return v.toLocaleString();
  if (Array.isArray(v)) return v.map(formatExifValue).join(', ');
  if (typeof v === 'object') {
    if (v.description) return String(v.description);
    if (v.value != null) return String(v.value);
    try { return JSON.stringify(v).slice(0, 160); } catch { return String(v); }
  }
  return String(v).slice(0, 180);
}

export async function cleanImage(file, opts, info) {
  const type = info?.type || sniffImage(new Uint8Array(await file.arrayBuffer()));
  const base = safeFilename(file.name.replace(/\.[^.]+$/, ''), 'image');
  const actions = [];

  if (opts.mode === 'lossless' && ['jpeg', 'png', 'webp'].includes(type)) {
    const bytes = info?.bytes || new Uint8Array(await file.arrayBuffer());
    let out;
    if (type === 'jpeg') out = stripJpeg(bytes);
    else if (type === 'png') out = stripPng(bytes);
    else out = stripWebp(bytes);
    if (out.length === bytes.length) actions.push('No removable metadata blocks were present.');
    else actions.push('Removed metadata without re-encoding the image.');
    actions.push('Pixel data, quality, and dimensions are unchanged.');
    const ext = type === 'jpeg' ? 'jpg' : type;
    const mime = type === 'jpeg' ? 'image/jpeg' : `image/${type}`;
    return { blob: new Blob([out], { type: mime }), ext, actions };
  }

  // Sanitize SVG then rasterize, or rasterize directly.
  let blobIn = file;
  if (type === 'svg') {
    const text = new TextDecoder('utf-8').decode(info?.bytes || new Uint8Array(await file.arrayBuffer()));
    const clean = sanitizeSvg(text);
    blobIn = new Blob([clean], { type: 'image/svg+xml' });
    actions.push('Removed scripts, foreignObject, embedded metadata, and external references from the SVG.');
  }

  const url = URL.createObjectURL(blobIn);
  let img;
  try { img = await loadImageElement(url); } finally { URL.revokeObjectURL(url); }
  const sw = img.naturalWidth || img.width;
  const sh = img.naturalHeight || img.height;

  const maxEdge = Number(opts.maxEdge) || 0;
  let tw = sw, th = sh;
  if (maxEdge > 0) {
    const s = Math.min(1, maxEdge / Math.max(sw, sh));
    tw = Math.max(1, Math.round(sw * s));
    th = Math.max(1, Math.round(sh * s));
  }
  const cap = 12000;
  if (Math.max(tw, th) > cap) {
    const s = cap / Math.max(tw, th);
    tw = Math.max(1, Math.round(tw * s));
    th = Math.max(1, Math.round(th * s));
  }

  const canvas = document.createElement('canvas');
  canvas.width = tw;
  canvas.height = th;
  const ctx = canvas.getContext('2d', { alpha: true });
  ctx.imageSmoothingEnabled = true;
  ctx.imageSmoothingQuality = 'high';

  let format = opts.format === 'auto' ? (type === 'png' || type === 'svg' ? 'png' : 'jpeg') : opts.format;
  if (format === 'jpeg') {
    ctx.fillStyle = opts.whiteBg === false ? '#fff' : '#fff';
    ctx.fillRect(0, 0, tw, th);
  }
  ctx.drawImage(img, 0, 0, tw, th);

  if (format === 'jpeg') {
    const b = await blobFromCanvas(canvas, 'image/jpeg', clamp(Number(opts.quality) || 0.86, 0.4, 0.98));
    actions.push('Re-encoded as JPEG, which discards EXIF/XMP/IPTC and other container metadata.');
    actions.push(`Resized from ${sw}×${sh} to ${tw}×${th}.`);
    return { blob: b, ext: 'jpg', actions };
  }
  if (format === 'webp') {
    const b = await blobFromCanvas(canvas, 'image/webp', clamp(Number(opts.quality) || 0.86, 0.4, 0.98));
    actions.push('Re-encoded as WebP; metadata is rebuilt from scratch.');
    actions.push(`Resized from ${sw}×${sh} to ${tw}×${th}.`);
    return { blob: b, ext: 'webp', actions };
  }
  const b = await blobFromCanvas(canvas, 'image/png', 1);
  actions.push('Re-encoded as PNG, which discards EXIF/XMP/IPTC and other container metadata.');
  actions.push(`Dimensions: ${tw}×${th}${tw === sw && th === sh ? ' (unchanged)' : ` (from ${sw}×${sh})`}.`);
  return { blob: b, ext: 'png', actions };
}

/* ============================== AUDIO ============================== */

function u32be(b, o) { return ((b[o] << 24) >>> 0) + (b[o + 1] << 16) + (b[o + 2] << 8) + b[o + 3]; }
function u32le(b, o) { return (b[o] | (b[o + 1] << 8) | (b[o + 2] << 16) | (b[o + 3] << 24)) >>> 0; }
function u16le(b, o) { return b[o] | (b[o + 1] << 8); }

function decodeTextPayload(bytes, encoding) {
  try {
    if (encoding === 0) return new TextDecoder('latin1').decode(bytes).replace(/\0+$/g, '').trim();
    if (encoding === 1) return new TextDecoder('utf-16').decode(bytes).replace(/\0+$/g, '').trim();
    if (encoding === 2) return new TextDecoder('utf-16be').decode(bytes).replace(/\0+$/g, '').trim();
    return new TextDecoder('utf-8').decode(bytes).replace(/\0+$/g, '').trim();
  } catch { return ''; }
}

function synchsafe(b, o) {
  return ((b[o] & 0x7f) << 21) | ((b[o + 1] & 0x7f) << 14) | ((b[o + 2] & 0x7f) << 7) | (b[o + 3] & 0x7f);
}

function parseId3v2(bytes) {
  if (new TextDecoder('latin1').decode(bytes.subarray(0, 3)) !== 'ID3') return null;
  const major = bytes[3];
  const size = synchsafe(bytes, 6);
  const tags = [];
  let i = 10;
  const end = Math.min(bytes.length, 10 + size);
  const frameMap = {
    TIT2: 'Title', TPE1: 'Artist', TALB: 'Album', TCON: 'Genre',
    TSSE: 'Encoder', TENC: 'Encoded by', TPOS: 'Disc', TRCK: 'Track',
    TDRC: 'Year', TYER: 'Year', TCOM: 'Composer', COMM: 'Comment',
    TXXX: 'Custom', APIC: 'Cover art', USLT: 'Lyrics', WXXX: 'URL',
  };
  while (i + 10 <= end) {
    const id = new TextDecoder('latin1').decode(bytes.subarray(i, i + 4));
    if (!/^[A-Z0-9]{4}$/.test(id)) break;
    const fsize = major >= 4 ? synchsafe(bytes, i + 4) : u32be(bytes, i + 4);
    if (fsize <= 0 || i + 10 + fsize > end) break;
    const payload = bytes.subarray(i + 10, i + 10 + fsize);
    const label = frameMap[id];
    if (label === 'Cover art') {
      tags.push({ key: id, label, value: 'Embedded image present' });
    } else if (label === 'Comment' && payload.length > 4) {
      const enc = payload[0];
      let p = 4;
      while (p < payload.length && payload[p] !== 0) p++;
      const text = decodeTextPayload(payload.subarray(p + 1), enc);
      if (text) tags.push({ key: id, label, value: text });
    } else if (label === 'Custom' && payload.length > 1) {
      const enc = payload[0];
      let p = 1;
      while (p < payload.length && payload[p] !== 0) p++;
      const desc = decodeTextPayload(payload.subarray(1, Math.max(1, p)), enc);
      const val = decodeTextPayload(payload.subarray(p + 1), enc);
      if (desc || val) tags.push({ key: id, label: desc || 'Custom', value: val });
    } else if (label) {
      const val = decodeTextPayload(payload, payload[0]);
      if (val) tags.push({ key: id, label, value: val });
    }
    i += 10 + fsize;
  }
  let v1 = null;
  if (bytes.length >= 128) {
    const tail = bytes.subarray(bytes.length - 128);
    if (new TextDecoder('latin1').decode(tail.subarray(0, 3)) === 'TAG') {
      v1 = {
        title: new TextDecoder('latin1').decode(tail.subarray(3, 33)).replace(/\0+$/g, '').trim(),
        artist: new TextDecoder('latin1').decode(tail.subarray(33, 63)).replace(/\0+$/g, '').trim(),
        album: new TextDecoder('latin1').decode(tail.subarray(63, 93)).replace(/\0+$/g, '').trim(),
      };
      if (v1.title) tags.push({ key: 'v1title', label: 'Title (ID3v1)', value: v1.title });
      if (v1.artist) tags.push({ key: 'v1artist', label: 'Artist (ID3v1)', value: v1.artist });
      if (v1.album) tags.push({ key: 'v1album', label: 'Album (ID3v1)', value: v1.album });
    }
  }
  return { version: major, tags };
}

function parseFlac(bytes) {
  if (new TextDecoder('latin1').decode(bytes.subarray(0, 4)) !== 'fLaC') return null;
  let i = 4;
  const tags = [];
  let pictures = 0;
  while (i + 4 <= bytes.length) {
    const header = bytes[i];
    const last = header & 0x80;
    const type = header & 0x7f;
    const len = (bytes[i + 1] << 16) | (bytes[i + 2] << 8) | bytes[i + 3];
    const dataStart = i + 4;
    const dataEnd = dataStart + len;
    if (dataEnd > bytes.length) break;
    if (type === 4) {
      const d = bytes.subarray(dataStart, dataEnd);
      let p = 0;
      const vendorLen = u32le(d, p); p += 4;
      p += vendorLen;
      if (p + 4 <= d.length) {
        const count = u32le(d, p); p += 4;
        for (let n = 0; n < count && p + 4 <= d.length; n++) {
          const l = u32le(d, p); p += 4;
          const val = new TextDecoder('utf-8').decode(d.subarray(p, p + l));
          p += l;
          const eq = val.indexOf('=');
          if (eq > 0) tags.push({ key: val.slice(0, eq), label: val.slice(0, eq).toUpperCase(), value: val.slice(eq + 1) });
        }
      }
    }
    if (type === 6) pictures++;
    i = dataEnd;
    if (last) break;
  }
  if (pictures) tags.push({ key: 'picture', label: 'Embedded pictures', value: `${pictures} image${pictures === 1 ? '' : 's'}` });
  return { tags };
}

function parseWavTags(bytes) {
  if (new TextDecoder('latin1').decode(bytes.subarray(0, 4)) !== 'RIFF') return null;
  const tags = [];
  let i = 12;
  while (i + 8 <= bytes.length) {
    const id = new TextDecoder('latin1').decode(bytes.subarray(i, i + 4));
    const size = u32le(bytes, i + 4);
    const end = i + 8 + size + (size % 2);
    if (end > bytes.length) break;
    if (id === 'LIST' && size > 4) {
      const d = bytes.subarray(i + 8, i + 8 + size);
      const sub = new TextDecoder('latin1').decode(d.subarray(0, 4));
      if (sub === 'INFO') {
        let p = 4;
        while (p + 8 <= d.length) {
          const sid = new TextDecoder('latin1').decode(d.subarray(p, p + 4));
          const slen = u32le(d, p + 4);
          const sval = new TextDecoder('latin1').decode(d.subarray(p + 8, p + 8 + slen)).replace(/\0+$/g, '').trim();
          if (sval) tags.push({ key: sid, label: sidLabel(sid), value: sval });
          p += 8 + slen + (slen % 2);
        }
      }
    }
    if (id === 'id3 ' || id === 'ID3 ') tags.push({ key: 'id3', label: 'Embedded ID3 tag', value: `${size} bytes` });
    if (id === 'bext') tags.push({ key: 'bext', label: 'Broadcast metadata (BWF)', value: `${size} bytes` });
    i = end;
  }
  return { tags };
}

function sidLabel(id) {
  return ({
    IART: 'Artist', INAM: 'Title', ICMT: 'Comment', ISFT: 'Software',
    ICRD: 'Date', IENG: 'Engineer', IPRD: 'Product', ISBJ: 'Subject',
    ICOP: 'Copyright', IGNR: 'Genre',
  })[id] || id;
}

function parseMp4(bytes) {
  const type = new TextDecoder('latin1');
  if (type.decode(bytes.subarray(4, 8)) !== 'ftyp') return null;
  const tags = [];
  const data = bytes;
  function walk(start, end, depth) {
    let i = start;
    while (i + 8 <= end) {
      let size = u32be(data, i);
      const typ = type.decode(data.subarray(i + 4, i + 8));
      let header = 8;
      if (size === 1 && i + 16 <= end) {
        const hi = u32be(data, i + 8), lo = u32be(data, i + 12);
        size = hi * 2 ** 32 + lo;
        header = 16;
      }
      if (size === 0) size = end - i;
      if (size < header || i + size > end) break;
      const cstart = i + header;
      const cend = i + size;
      if (depth < 5 && ['moov', 'trak', 'udta'].includes(typ)) {
        walk(cstart, cend, depth + 1);
      } else if (typ === 'meta') {
        walk(cstart + 4, cend, depth + 1);
      } else if (typ === 'ilst') {
        let j = cstart;
        while (j + 8 <= cend) {
          let isize = u32be(data, j);
          const ityp = type.decode(data.subarray(j + 4, j + 8));
          if (isize < 8 || j + isize > cend) break;
          let k = j + 8;
          while (k + 8 <= j + isize) {
            const dsize = u32be(data, k);
            const dtyp = type.decode(data.subarray(k + 4, k + 8));
            if (dsize < 8 || k + dsize > j + isize) break;
            if (dtyp === 'data' && dsize > 8) {
              const payload = data.subarray(k + 8 + 8, k + dsize);
              const val = new TextDecoder('utf-8', { fatal: false }).decode(payload).replace(/\0+$/g, '').trim();
              const label = ({
                '\u00a9nam': 'Title', '\u00a9ART': 'Artist', '\u00a9alb': 'Album',
                '\u00a9too': 'Encoder', '\u00a9day': 'Year', '\u00a9cmt': 'Comment',
                '\u00a9gen': 'Genre', '\u00a9wrt': 'Composer', 'aART': 'Album artist',
                '\u00a9xyz': 'Location', 'desc': 'Description', 'ldes': 'Long description',
              })[ityp];
              if (label && val) tags.push({ key: ityp, label, value: val });
            }
            k += dsize;
          }
          j += isize;
        }
      }
      i += size;
    }
  }
  walk(0, data.length, 0);
  return { tags };
}

function detectAudio(bytes) {
  const s = new TextDecoder('latin1').decode(bytes.subarray(0, 12));
  if (s.startsWith('ID3') || (bytes[0] === 0xFF && (bytes[1] & 0xE0) === 0xE0)) return 'mp3';
  if (s.startsWith('fLaC')) return 'flac';
  if (s.startsWith('OggS')) return 'ogg';
  if (s.startsWith('RIFF') && s.slice(8, 12) === 'WAVE') return 'wav';
  if (s.slice(4, 8) === 'ftyp') {
    if (s.includes('M4A') || s.includes('mp42') || s.includes('isom') || s.includes('iso2')) return 'm4a';
    return 'mp4';
  }
  if (s.startsWith('FORM') && /AIFF|AIFC/.test(s)) return 'aiff';
  if (bytes[0] === 0xFF && (bytes[1] & 0xF6) === 0xF0) return 'aac';
  return 'unknown';
}

export async function inspectAudio(file) {
  const bytes = new Uint8Array(await file.arrayBuffer());
  const container = detectAudio(bytes);
  let parsed = null;
  if (container === 'mp3') parsed = parseId3v2(bytes);
  else if (container === 'flac') parsed = parseFlac(bytes);
  else if (container === 'wav') parsed = parseWavTags(bytes);
  else if (container === 'm4a' || container === 'mp4') parsed = parseMp4(bytes);
  const tags = parsed?.tags || [];
  const lossless = ['mp3', 'flac', 'm4a', 'wav'].includes(container);
  return { bytes, container, tags, lossless };
}

function stripMp3(bytes) {
  let start = 0;
  while (bytes.length - start > 10) {
    if (new TextDecoder('latin1').decode(bytes.subarray(start, start + 3)) !== 'ID3') break;
    const flags = bytes[start + 5];
    const size = synchsafe(bytes, start + 6);
    let total = 10 + size + ((flags & 0x10) ? 10 : 0);
    if (total < 10) break;
    start += total;
  }
  let end = bytes.length;
  if (end - start >= 128) {
    const tail = bytes.subarray(end - 128, end);
    if (new TextDecoder('latin1').decode(tail.subarray(0, 3)) === 'TAG') end -= 128;
  }
  // APE tag footer at end
  if (end - start >= 32) {
    const foot = bytes.subarray(end - 32, end);
    if (new TextDecoder('latin1').decode(foot.subarray(0, 8)) === 'APETAGEX') {
      const tagSize = u32le(foot, 12) || 0;
      end = Math.max(start, end - tagSize);
    }
  }
  return bytes.slice(start, end);
}

function stripFlac(bytes) {
  if (new TextDecoder('latin1').decode(bytes.subarray(0, 4)) !== 'fLaC') throw new Error('Not FLAC.');
  const blocks = [];
  let i = 4;
  while (i + 4 <= bytes.length) {
    const header = bytes[i];
    const last = header & 0x80;
    const type = header & 0x7f;
    const len = (bytes[i + 1] << 16) | (bytes[i + 2] << 8) | bytes[i + 3];
    const data = bytes.subarray(i + 4, i + 4 + len);
    if (i + 4 + len > bytes.length) break;
    if (type === 0 || type === 3 || type === 5) {
      blocks.push({ type, data });
    }
    i += 4 + len;
    if (last) break;
  }
  const audio = bytes.subarray(i);
  const parts = [new TextEncoder().encode('fLaC')];
  blocks.forEach((b, idx) => {
    const header = new Uint8Array(4);
    header[0] = (idx === blocks.length - 1 ? 0x80 : 0) | b.type;
    header[1] = (b.data.length >> 16) & 0xff;
    header[2] = (b.data.length >> 8) & 0xff;
    header[3] = b.data.length & 0xff;
    parts.push(header, b.data);
  });
  parts.push(audio);
  return concatBytes(parts);
}

function stripWav(bytes) {
  if (new TextDecoder('latin1').decode(bytes.subarray(0, 4)) !== 'RIFF') throw new Error('Not WAV.');
  const keep = new Set(['fmt ', 'data', 'fact', 'cue ', 'smpl', 'inst', 'plst', 'labl', 'note', 'ltxt']);
  const parts = [];
  let i = 12;
  while (i + 8 <= bytes.length) {
    const id = new TextDecoder('latin1').decode(bytes.subarray(i, i + 4));
    const size = u32le(bytes, i + 4);
    const end = i + 8 + size + (size % 2);
    if (end > bytes.length) break;
    if (keep.has(id)) parts.push(bytes.subarray(i, end));
    i = end;
  }
  const body = concatBytes(parts);
  const out = new Uint8Array(12 + body.length);
  out.set(new TextEncoder().encode('RIFF'), 0);
  new DataView(out.buffer).setUint32(4, 4 + body.length, true);
  out.set(new TextEncoder().encode('WAVE'), 8);
  out.set(body, 12);
  return out;
}

function stripMp4(bytes) {
  const type = new TextDecoder('latin1');
  const data = bytes;
  const dropTop = new Set(['uuid', 'meta', 'free', 'skip', 'wide']);
  const dropAny = new Set(['udta']);
  const containers = new Set(['moov', 'trak', 'mdia', 'minf', 'stbl', 'edts', 'dinf', 'mvex', 'moof', 'traf', 'mfra']);
  function rebuild(start, end, depth) {
    const chunks = [];
    let i = start;
    while (i + 8 <= end) {
      let size = u32be(data, i);
      const typ = type.decode(data.subarray(i + 4, i + 8));
      let header = 8;
      if (size === 1 && i + 16 <= end) {
        const hi = u32be(data, i + 8), lo = u32be(data, i + 12);
        size = hi * 2 ** 32 + lo;
        header = 16;
        if (size > 0xffffffff) throw new Error('This MP4/M4A file is too large for in-browser rewriting.');
      }
      if (size === 0) size = end - i;
      if (size < header || i + size > end) throw new Error('Unexpected MP4 box structure.');
      const typSafe = typ;
      if (depth === 0 && dropTop.has(typSafe)) { i += size; continue; }
      if (dropAny.has(typSafe)) { i += size; continue; }
      if (header === 16) throw new Error('64-bit MP4 box headers are not supported.');
      if (containers.has(typSafe) && depth < 8) {
        const inner = rebuild(i + header, i + size, depth + 1);
        chunks.push(makeBox(typSafe, inner));
      } else if (typSafe === 'meta') {
        const inner = rebuild(i + header + 4, i + size, depth + 1);
        const prefix = data.subarray(i + header, i + header + 4);
        chunks.push(makeBox('meta', concatBytes([prefix, inner])));
      } else {
        chunks.push(data.subarray(i, i + size));
      }
      i += size;
    }
    return concatBytes(chunks);
  }
  function makeBox(typ, payload) {
    const out = new Uint8Array(8 + payload.length);
    new DataView(out.buffer).setUint32(0, out.length);
    out.set(type.encode(typ), 4);
    out.set(payload, 8);
    return out;
  }
  return rebuild(0, data.length, 0);
}

export async function cleanAudio(file, opts, info) {
  const bytes = info?.bytes || new Uint8Array(await file.arrayBuffer());
  const base = safeFilename(file.name.replace(/\.[^.]+$/, ''), 'audio');
  const actions = [];
  if (opts.mode === 'wav') {
    const ac = new (window.AudioContext || window.webkitAudioContext)();
    let decoded;
    try {
      decoded = await ac.decodeAudioData(bytes.slice().buffer);
    } finally {
      await ac.close().catch(() => {});
    }
    const start = clamp(Number(opts.start) || 0, 0, decoded.duration);
    const end = clamp(Number(opts.end) || decoded.duration, start + 0.01, decoded.duration);
    const length = Math.max(1, Math.floor((end - start) * decoded.sampleRate));
    const out = new AudioBuffer({
      length,
      numberOfChannels: Math.min(2, decoded.numberOfChannels),
      sampleRate: decoded.sampleRate,
    });
    for (let ch = 0; ch < out.numberOfChannels; ch++) {
      const src = decoded.getChannelData(ch);
      const dst = out.getChannelData(ch);
      dst.set(src.subarray(Math.floor(start * decoded.sampleRate), Math.floor(start * decoded.sampleRate) + length));
    }
    const wav = encodeWav(out);
    actions.push('Decoded the audio and re-encoded it as uncompressed WAV — all container metadata is gone.');
    actions.push(`Duration: ${(end - start).toFixed(2)} seconds.`);
    actions.push('WAV files are larger than MP3/AAC. This is a metadata-free, editable fallback.');
    return { blob: new Blob([wav], { type: 'audio/wav' }), ext: 'wav', actions };
  }

  const container = info?.container || detectAudio(bytes);
  let out;
  if (container === 'mp3') { out = stripMp3(bytes); actions.push('Removed ID3v2, ID3v1, and APE tags from the MP3 without touching the audio frames.'); }
  else if (container === 'flac') { out = stripFlac(bytes); actions.push('Removed Vorbis comments and embedded pictures from the FLAC metadata blocks; audio frames are untouched.'); }
  else if (container === 'wav') { out = stripWav(bytes); actions.push('Removed LIST/INFO, ID3, BWF, and other non-audio chunks from the WAV; audio samples are untouched.'); }
  else if (container === 'm4a' || container === 'mp4') { out = stripMp4(bytes); actions.push('Removed the MP4 user-data (udta/meta/ilst) boxes and free space; audio samples are untouched.'); }
  else throw new Error('This audio container needs re-encoding. Choose the WAV option.');
  if (out.length === bytes.length) actions.push('No removable metadata blocks were present.');
  actions.push('No audio was re-encoded, so quality is unchanged.');
  const ext = container === 'm4a' ? 'm4a' : container;
  const mime = ({ mp3: 'audio/mpeg', flac: 'audio/flac', m4a: 'audio/mp4', wav: 'audio/wav' })[container] || 'application/octet-stream';
  return { blob: new Blob([out], { type: mime }), ext, actions };
}

function encodeWav(buffer) {
  const channels = buffer.numberOfChannels;
  const rate = buffer.sampleRate;
  const samples = buffer.length;
  const dataBytes = samples * channels * 2;
  const out = new ArrayBuffer(44 + dataBytes);
  const v = new DataView(out);
  const str = (o, s) => { for (let i = 0; i < s.length; i++) v.setUint8(o + i, s.charCodeAt(i)); };
  str(0, 'RIFF');
  v.setUint32(4, 36 + dataBytes, true);
  str(8, 'WAVE');
  str(12, 'fmt ');
  v.setUint32(16, 16, true);
  v.setUint16(20, 1, true);
  v.setUint16(22, channels, true);
  v.setUint32(24, rate, true);
  v.setUint32(28, rate * channels * 2, true);
  v.setUint16(32, channels * 2, true);
  v.setUint16(34, 16, true);
  str(36, 'data');
  v.setUint32(40, dataBytes, true);
  let o = 44;
  const chans = [];
  for (let c = 0; c < channels; c++) chans.push(buffer.getChannelData(c));
  for (let i = 0; i < samples; i++) {
    for (let c = 0; c < channels; c++) {
      const s = clamp(chans[c][i], -1, 1);
      v.setInt16(o, s < 0 ? s * 0x8000 : s * 0x7fff, true);
      o += 2;
    }
  }
  return out;
}
