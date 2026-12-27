/* ==========================================================================
   NeuKit - Phase 3: Image Lab (Core Tools)
   Pure HTML5 <canvas> + binary metadata parsers + zero external libraries.
   Sub-tabs: Bulk Resize/Compress, Interactive Crop, EXIF Stripper, BG Remover
   Low-RAM: Sequential processing, immediate canvas reset, URL revocation.
   ========================================================================== */

(function () {
  'use strict';

  const SUPPORTED_EXTS = ['png', 'jpg', 'jpeg', 'webp'];
  const MIME_BY_EXT = {
    png: 'image/png',
    jpg: 'image/jpeg',
    jpeg: 'image/jpeg',
    webp: 'image/webp'
  };

  const RATIO_PRESETS = [
    { id: 'free', label: 'Free', value: null },
    { id: '1:1', label: '1:1', value: 1 },
    { id: '16:9', label: '16:9', value: 16 / 9 },
    { id: '9:16', label: '9:16', value: 9 / 16 },
    { id: '4:3', label: '4:3', value: 4 / 3 },
    { id: '4:5', label: '4:5', value: 4 / 5 }
  ];

  const MIN_CROP_PX = 20;

  let shell = null;
  let rootEl = null;
  let activeSubTab = 'bulk';
  let moduleActive = false;
  let busy = false;
  let idCounter = 1;
  let refs = {};

  const activeObjectUrls = new Set();
  const activeCanvases = new Set();

  // Tool states
  const bulkState = {
    items: [], // { id, name, base, ext, size, file?, path?, status, afterSize, delta }
    maxWidth: '',
    maxHeight: '',
    lockAspect: true,
    format: 'original', // 'original' | 'jpg' | 'webp' | 'png'
    quality: 80,        // 20..95
    lastSummary: null   // { count, beforeTotal, afterTotal, targetLabel }
  };

  const cropState = {
    sourceBitmap: null,
    sourceImageEl: null,
    sourceName: '',
    sourceBase: '',
    sourceExt: '',
    sourceWidth: 0,
    sourceHeight: 0,
    rotation: 0,   // 0 | 90 | 180 | 270
    flipH: false,
    flipV: false,
    ratioId: 'free',
    ratioValue: null,
    // Normalized crop box relative to transformed image dimensions [0..1]
    rect: { x: 0.1, y: 0.1, w: 0.8, h: 0.8 },
    displayW: 0,
    displayH: 0,
    format: 'png',
    quality: 90,
    drag: null
  };

  const exifState = {
    items: [], // { id, name, base, ext, size, file?, path?, tags, hasMetadata, strippedSize, strippedBytes, status, mode }
    mode: 'lossless' // 'lossless' | 'reencode'
  };

  const BG_MODEL_SIZE = 320;
  const bgState = {
    sourceBitmap: null,
    sourceImageEl: null,
    sourceName: '',
    sourceBase: '',
    sourceExt: '',
    sourceWidth: 0,
    sourceHeight: 0,
    mask: null,          // 320x320 Uint8ClampedArray (102 KB)
    worker: null,
    running: false,
    statusText: 'Idle (model loads on demand)',
    statusTone: 'idle',  // 'idle' | 'working' | 'done' | 'error'
    backdrop: 'transparent', // 'transparent' | 'white' | 'black' | 'custom'
    customColor: '#1e293b',
    threshold: 110,      // 0..240
    smoothness: 24,      // 0..60
    exportFormat: 'png', // 'png' | 'jpg'
    splitPct: 50,
    displayW: 0,
    displayH: 0,
    draggingSplit: false,
    rafId: 0
  };

  // ========================================================================
  // Memory, Canvas & File Helpers
  // ========================================================================

  function nextId() {
    idCounter += 1;
    return idCounter;
  }

  function createTrackedUrl(blob) {
    const url = URL.createObjectURL(blob);
    activeObjectUrls.add(url);
    updateMemoryStatus();
    return url;
  }

  function revokeTrackedUrl(url) {
    if (!url) return;
    try {
      URL.revokeObjectURL(url);
    } catch (_) {
      // Ignore
    }
    activeObjectUrls.delete(url);
    updateMemoryStatus();
  }

  function createOffscreenCanvas(width, height) {
    const canvas = document.createElement('canvas');
    canvas.width = Math.max(1, Math.round(width));
    canvas.height = Math.max(1, Math.round(height));
    activeCanvases.add(canvas);
    return canvas;
  }

  function clearCanvas(canvas) {
    if (!canvas) return;
    try {
      const ctx = canvas.getContext('2d');
      if (ctx) ctx.clearRect(0, 0, canvas.width, canvas.height);
      canvas.width = 0;
      canvas.height = 0;
    } finally {
      activeCanvases.delete(canvas);
    }
  }

  function updateMemoryStatus() {
    if (!shell) return;
    const hasCrop = Boolean(cropState.sourceBitmap || cropState.sourceImageEl);
    const hasBg = Boolean(bgState.sourceBitmap || bgState.sourceImageEl);
    const urls = activeObjectUrls.size;
    const canvases = activeCanvases.size;
    const queued = bulkState.items.length + exifState.items.length;

    if (!hasCrop && !hasBg && !bgState.mask && !bgState.worker && urls === 0 && canvases === 0 && queued === 0) {
      shell.setMemoryStatus('Idle · 0 buffers');
      return;
    }
    const parts = [];
    if (queued) parts.push(queued + ' queued');
    if (hasCrop) parts.push('1 crop img');
    if (hasBg) parts.push('1 bg img');
    if (bgState.mask) parts.push('mask 100KB');
    if (bgState.worker) parts.push('worker');
    if (urls) parts.push(urls + ' URL');
    shell.setMemoryStatus(parts.join(' · '));
  }

  function formatBytes(bytes) {
    if (!Number.isFinite(bytes) || bytes <= 0) return '0 B';
    if (bytes < 1024) return bytes + ' B';
    const units = ['KB', 'MB', 'GB'];
    let val = bytes / 1024;
    let idx = 0;
    while (val >= 1024 && idx < units.length - 1) {
      val /= 1024;
      idx += 1;
    }
    return val.toFixed(val >= 100 ? 0 : val >= 10 ? 1 : 2) + ' ' + units[idx];
  }

  function formatDeltaText(beforeBytes, afterBytes) {
    if (!beforeBytes || !afterBytes) return '0%';
    const pct = ((afterBytes - beforeBytes) / beforeBytes) * 100;
    const sign = pct > 0 ? '+' : '';
    return sign + pct.toFixed(Math.abs(pct) >= 10 ? 0 : 1) + '%';
  }

  function getFileNameFromPath(filePath) {
    const normalized = String(filePath || '').replace(/\\/g, '/');
    const idx = normalized.lastIndexOf('/');
    return idx >= 0 ? normalized.slice(idx + 1) : normalized;
  }

  function splitFileName(fileName) {
    const dot = fileName.lastIndexOf('.');
    if (dot <= 0) return { base: fileName || 'image', ext: '' };
    return { base: fileName.slice(0, dot), ext: fileName.slice(dot + 1).toLowerCase() };
  }

  function ensureExtension(filePath, ext) {
    const cleanExt = '.' + ext.toLowerCase();
    return filePath.toLowerCase().endsWith(cleanExt) ? filePath : filePath + cleanExt;
  }

  function joinPath(dir, fileName) {
    const sep = dir.includes('\\') && !dir.includes('/') ? '\\' : '/';
    return dir.replace(/[\\/]+$/, '') + sep + fileName;
  }

  function isSupportedImage(name) {
    const { ext } = splitFileName(name);
    return SUPPORTED_EXTS.includes(ext);
  }

  function normalizeExt(ext) {
    return ext === 'jpeg' ? 'jpg' : ext;
  }

  function canvasToBlob(canvas, mime, quality) {
    return new Promise((resolve, reject) => {
      canvas.toBlob(
        (blob) => {
          if (blob) resolve(blob);
          else reject(new Error('Canvas encoding failed for ' + mime));
        },
        mime,
        quality
      );
    });
  }

  function toExactArrayBuffer(u8) {
    return u8.byteOffset === 0 && u8.byteLength === u8.buffer.byteLength
      ? u8.buffer
      : u8.slice().buffer;
  }

  async function pickImageRefs(multi, inputEl) {
    if (shell.isNeutralino()) {
      const paths = await window.Neutralino.os.showOpenDialog('Select images', {
        multiSelections: Boolean(multi),
        filters: [{ name: 'Images', extensions: SUPPORTED_EXTS }]
      });
      if (!paths || paths.length === 0) return [];
      const refsList = [];
      for (let i = 0; i < paths.length; i += 1) {
        const p = paths[i];
        const name = getFileNameFromPath(p);
        if (!isSupportedImage(name)) {
          shell.toast('Skipped unsupported file: ' + name, 'warning');
          continue;
        }
        let size = 0;
        try {
          const stats = await window.Neutralino.filesystem.getStats(p);
          size = stats.size || 0;
        } catch (_) {
          // Will know exact size on read
        }
        const { base, ext } = splitFileName(name);
        refsList.push({ id: nextId(), name, base, ext: normalizeExt(ext), size, path: p, file: null });
      }
      return refsList;
    }

    return new Promise((resolve) => {
      if (!inputEl) {
        resolve([]);
        return;
      }
      inputEl.value = '';
      inputEl.addEventListener(
        'change',
        () => {
          const list = inputEl.files ? Array.from(inputEl.files) : [];
          const out = [];
          for (let i = 0; i < list.length; i += 1) {
            const f = list[i];
            if (!isSupportedImage(f.name)) {
              shell.toast('Skipped unsupported file: ' + f.name, 'warning');
              continue;
            }
            const { base, ext } = splitFileName(f.name);
            out.push({ id: nextId(), name: f.name, base, ext: normalizeExt(ext), size: f.size, file: f, path: null });
          }
          resolve(out);
        },
        { once: true }
      );
      inputEl.click();
    });
  }

  async function readItemBytes(item) {
    if (item.path && shell.isNeutralino()) {
      const ab = await window.Neutralino.filesystem.readBinaryFile(item.path);
      return new Uint8Array(ab);
    }
    if (item.file) {
      const ab = await item.file.arrayBuffer();
      return new Uint8Array(ab);
    }
    throw new Error('File source unavailable for ' + item.name);
  }

  async function readItemBlob(item) {
    if (item.file) return item.file;
    const bytes = await readItemBytes(item);
    return new Blob([bytes], { type: MIME_BY_EXT[item.ext] || 'image/png' });
  }

  async function decodeImage(blob) {
    if (typeof window.createImageBitmap === 'function') {
      try {
        const bm = await window.createImageBitmap(blob);
        return { bitmap: bm, imageEl: null, width: bm.width, height: bm.height };
      } catch (_) {
        // Fallback below
      }
    }
    const tempUrl = createTrackedUrl(blob);
    try {
      const img = new Image();
      await new Promise((resolve, reject) => {
        img.addEventListener('load', () => resolve(), { once: true });
        img.addEventListener('error', () => reject(new Error('Could not decode image.')), { once: true });
        img.src = tempUrl;
      });
      return { bitmap: null, imageEl: img, width: img.naturalWidth, height: img.naturalHeight };
    } finally {
      revokeTrackedUrl(tempUrl);
    }
  }

  async function saveSingleFile(bytes, defaultName, ext) {
    const u8 = bytes instanceof Uint8Array ? bytes : new Uint8Array(bytes);
    if (shell.isNeutralino()) {
      const chosen = await window.Neutralino.os.showSaveDialog('Save image', {
        defaultPath: defaultName,
        filters: [{ name: ext.toUpperCase() + ' Image', extensions: [ext] }]
      });
      if (!chosen) return { saved: false, label: '' };
      const finalPath = ensureExtension(chosen, ext);
      await window.Neutralino.filesystem.writeBinaryFile(finalPath, toExactArrayBuffer(u8));
      return { saved: true, label: getFileNameFromPath(finalPath) };
    }

    const blob = new Blob([u8], { type: MIME_BY_EXT[ext] || 'application/octet-stream' });
    const url = createTrackedUrl(blob);
    const link = document.createElement('a');
    link.href = url;
    link.download = defaultName;
    link.hidden = true;
    document.body.appendChild(link);
    link.click();
    document.body.removeChild(link);
    setTimeout(() => revokeTrackedUrl(url), 120);
    return { saved: true, label: defaultName };
  }

  function triggerBrowserDownload(bytes, name, ext) {
    const blob = new Blob([bytes], { type: MIME_BY_EXT[ext] || 'application/octet-stream' });
    const url = createTrackedUrl(blob);
    const link = document.createElement('a');
    link.href = url;
    link.download = name;
    link.hidden = true;
    document.body.appendChild(link);
    link.click();
    document.body.removeChild(link);
    setTimeout(() => revokeTrackedUrl(url), 150);
  }

  function setBusy(isBusy, label) {
    busy = isBusy;
    if (shell) {
      shell.setStatus(isBusy ? (label || 'Processing...') : 'Offline Ready', isBusy ? 'working' : 'ready');
    }
    syncActionButtons();
  }

  function syncActionButtons() {
    if (refs.bulkRunBtn) refs.bulkRunBtn.disabled = busy || bulkState.items.length === 0;
    if (refs.bulkClearBtn) refs.bulkClearBtn.disabled = busy || bulkState.items.length === 0;
    if (refs.cropExportBtn) refs.cropExportBtn.disabled = busy || !hasCropImage();
    if (refs.exifRunBtn) refs.exifRunBtn.disabled = busy || exifState.items.length === 0;
    if (refs.exifClearBtn) refs.exifClearBtn.disabled = busy || exifState.items.length === 0;
    if (refs.bgRunBtn) refs.bgRunBtn.disabled = !hasBgImage();
    if (refs.bgSaveBtn) refs.bgSaveBtn.disabled = busy || bgState.running || !bgState.mask;
    if (refs.bgCloseBtn) refs.bgCloseBtn.disabled = !hasBgImage() && !bgState.running;
  }

  function makeIconBtn(title, kind, className) {
    const btn = document.createElement('button');
    btn.type = 'button';
    btn.className = className || 'icon-btn icon-btn-sm';
    btn.title = title;
    btn.setAttribute('aria-label', title);
    const paths = {
      close: '<line x1="18" y1="6" x2="6" y2="18"></line><line x1="6" y1="6" x2="18" y2="18"></line>'
    };
    btn.innerHTML =
      '<svg viewBox="0 0 24 24" width="14" height="14" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true">' +
      (paths[kind] || '') +
      '</svg>';
    return btn;
  }

  function bindDropZone(el, onFiles) {
    let depth = 0;
    el.addEventListener('dragenter', (e) => {
      e.preventDefault();
      depth += 1;
      el.classList.add('is-dragover');
    });
    el.addEventListener('dragover', (e) => {
      e.preventDefault();
      if (e.dataTransfer) e.dataTransfer.dropEffect = 'copy';
    });
    el.addEventListener('dragleave', (e) => {
      e.preventDefault();
      depth = Math.max(0, depth - 1);
      if (depth === 0) el.classList.remove('is-dragover');
    });
    el.addEventListener('drop', (e) => {
      e.preventDefault();
      depth = 0;
      el.classList.remove('is-dragover');
      const list = e.dataTransfer && e.dataTransfer.files ? Array.from(e.dataTransfer.files) : [];
      if (list.length === 0) return;
      const items = [];
      for (let i = 0; i < list.length; i += 1) {
        const f = list[i];
        if (!isSupportedImage(f.name)) {
          shell.toast('Skipped unsupported file: ' + f.name, 'warning');
          continue;
        }
        const { base, ext } = splitFileName(f.name);
        items.push({ id: nextId(), name: f.name, base, ext: normalizeExt(ext), size: f.size, file: f, path: null });
      }
      if (items.length > 0) onFiles(items);
    });
  }

  // ========================================================================
  // Pure-JS Binary Metadata Parsers & Lossless Strippers (JPEG / PNG / WebP)
  // ========================================================================

  function inspectJpegTiffForTags(view, tiffStart, maxEnd, tags) {
    if (tiffStart + 8 > maxEnd) return;
    const endian = view.getUint16(tiffStart, false);
    const le = endian === 0x4949;
    if (!le && endian !== 0x4d4d) return;
    if (view.getUint16(tiffStart + 2, le) !== 42) return;
    const ifdOffset = view.getUint32(tiffStart + 4, le);
    const ifdPos = tiffStart + ifdOffset;
    if (ifdPos + 2 > maxEnd) return;
    const count = view.getUint16(ifdPos, le);
    for (let i = 0; i < count; i += 1) {
      const entryPos = ifdPos + 2 + i * 12;
      if (entryPos + 12 > maxEnd) break;
      const tagId = view.getUint16(entryPos, le);
      if (tagId === 0x010f || tagId === 0x0110) tags.add('Camera');
      else if (tagId === 0x8825) tags.add('GPS');
      else if (tagId === 0x0132) tags.add('Date');
      else if (tagId === 0x0112) tags.add('Orientation');
    }
  }

  function processJpegMetadata(bytes, strip) {
    const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
    const len = bytes.byteLength;
    const tags = new Set();
    const keptParts = [];
    let strippedSegments = 0;

    if (len < 4 || view.getUint16(0, false) !== 0xffd8) {
      return { tags: [], strippedBytes: bytes, strippedCount: 0 };
    }

    if (strip) keptParts.push(bytes.subarray(0, 2)); // SOI
    let pos = 2;

    while (pos < len) {
      if (bytes[pos] !== 0xff) {
        if (strip) keptParts.push(bytes.subarray(pos));
        break;
      }
      const markerStart = pos;
      while (pos < len && bytes[pos] === 0xff) pos += 1;
      if (pos >= len) break;
      const marker = bytes[pos];
      pos += 1;

      if (marker === 0xd9 || marker === 0x01 || (marker >= 0xd0 && marker <= 0xd7)) {
        if (strip) keptParts.push(bytes.subarray(markerStart, pos));
        if (marker === 0xd9) break;
        continue;
      }

      if (marker === 0xda) {
        // Start of Scan: copy remaining entropy image stream untouched
        if (strip) keptParts.push(bytes.subarray(markerStart));
        break;
      }

      if (pos + 2 > len) {
        if (strip) keptParts.push(bytes.subarray(markerStart));
        break;
      }
      const segLen = view.getUint16(pos, false);
      const segEnd = pos + segLen;
      if (segLen < 2 || segEnd > len) {
        if (strip) keptParts.push(bytes.subarray(markerStart));
        break;
      }

      const payloadStart = pos + 2;
      let shouldStrip = false;

      if (marker === 0xe1) {
        // APP1: EXIF or XMP
        shouldStrip = true;
        if (
          payloadStart + 6 <= segEnd &&
          bytes[payloadStart] === 0x45 &&
          bytes[payloadStart + 1] === 0x78 &&
          bytes[payloadStart + 2] === 0x69 &&
          bytes[payloadStart + 3] === 0x66 &&
          bytes[payloadStart + 4] === 0x00 &&
          bytes[payloadStart + 5] === 0x00
        ) {
          tags.add('EXIF');
          inspectJpegTiffForTags(view, payloadStart + 6, segEnd, tags);
        } else if (
          payloadStart + 10 <= segEnd &&
          String.fromCharCode(...bytes.subarray(payloadStart, payloadStart + 10)) === 'http://ns.'
        ) {
          tags.add('XMP');
        } else {
          tags.add('APP1');
        }
      } else if (marker === 0xed) {
        shouldStrip = true;
        tags.add('IPTC');
      } else if (marker === 0xec) {
        shouldStrip = true;
        tags.add('APP12');
      } else if (marker === 0xfe) {
        shouldStrip = true;
        tags.add('Comment');
      }

      if (shouldStrip) {
        strippedSegments += 1;
      } else if (strip) {
        keptParts.push(bytes.subarray(markerStart, segEnd));
      }

      pos = segEnd;
    }

    if (!strip) {
      return { tags: Array.from(tags), strippedBytes: null, strippedCount: strippedSegments };
    }

    const totalLen = keptParts.reduce((s, p) => s + p.byteLength, 0);
    const out = new Uint8Array(totalLen);
    let offset = 0;
    for (let i = 0; i < keptParts.length; i += 1) {
      out.set(keptParts[i], offset);
      offset += keptParts[i].byteLength;
    }
    return { tags: Array.from(tags), strippedBytes: out, strippedCount: strippedSegments };
  }

  function processPngMetadata(bytes, strip) {
    const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
    const len = bytes.byteLength;
    const pngSig = [137, 80, 78, 71, 13, 10, 26, 10];
    if (len < 16) return { tags: [], strippedBytes: bytes, strippedCount: 0 };
    for (let i = 0; i < 8; i += 1) {
      if (bytes[i] !== pngSig[i]) return { tags: [], strippedBytes: bytes, strippedCount: 0 };
    }

    const stripChunks = new Set(['eXIf', 'tEXt', 'iTXt', 'zTXt', 'tIME']);
    const tags = new Set();
    const keptParts = [];
    let strippedCount = 0;

    if (strip) keptParts.push(bytes.subarray(0, 8));
    let pos = 8;

    while (pos + 12 <= len) {
      const dataLen = view.getUint32(pos, false);
      const type = String.fromCharCode(bytes[pos + 4], bytes[pos + 5], bytes[pos + 6], bytes[pos + 7]);
      const chunkEnd = pos + 12 + dataLen;
      if (chunkEnd > len) {
        if (strip) keptParts.push(bytes.subarray(pos));
        break;
      }

      if (stripChunks.has(type)) {
        strippedCount += 1;
        if (type === 'eXIf') tags.add('EXIF');
        else if (type === 'iTXt') tags.add('XMP/iTXt');
        else if (type === 'tIME') tags.add('Time');
        else tags.add(type);
      } else if (strip) {
        keptParts.push(bytes.subarray(pos, chunkEnd));
      }

      pos = chunkEnd;
      if (type === 'IEND') break;
    }

    if (!strip) return { tags: Array.from(tags), strippedBytes: null, strippedCount };

    const totalLen = keptParts.reduce((s, p) => s + p.byteLength, 0);
    const out = new Uint8Array(totalLen);
    let offset = 0;
    for (let i = 0; i < keptParts.length; i += 1) {
      out.set(keptParts[i], offset);
      offset += keptParts[i].byteLength;
    }
    return { tags: Array.from(tags), strippedBytes: out, strippedCount };
  }

  function processWebpMetadata(bytes, strip) {
    const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
    const len = bytes.byteLength;
    if (len < 12) return { tags: [], strippedBytes: bytes, strippedCount: 0 };
    const riff = String.fromCharCode(bytes[0], bytes[1], bytes[2], bytes[3]);
    const webp = String.fromCharCode(bytes[8], bytes[9], bytes[10], bytes[11]);
    if (riff !== 'RIFF' || webp !== 'WEBP') {
      return { tags: [], strippedBytes: bytes, strippedCount: 0 };
    }

    const tags = new Set();
    const keptParts = [];
    let strippedCount = 0;
    let pos = 12;

    while (pos + 8 <= len) {
      const type = String.fromCharCode(bytes[pos], bytes[pos + 1], bytes[pos + 2], bytes[pos + 3]);
      const dataLen = view.getUint32(pos + 4, true);
      const paddedLen = dataLen + (dataLen % 2);
      const chunkEnd = pos + 8 + paddedLen;
      if (chunkEnd > len) {
        if (strip) keptParts.push(bytes.subarray(pos));
        break;
      }

      if (type === 'EXIF' || type === 'XMP ') {
        strippedCount += 1;
        tags.add(type === 'EXIF' ? 'EXIF' : 'XMP');
      } else if (strip) {
        if (type === 'VP8X' && dataLen >= 10) {
          const vp8xCopy = bytes.slice(pos, chunkEnd);
          // Clear EXIF (bit 3 = 0x08) and XMP (bit 2 = 0x04) flags in VP8X payload byte 0
          vp8xCopy[8] = vp8xCopy[8] & ~0x0c;
          keptParts.push(vp8xCopy);
        } else {
          keptParts.push(bytes.subarray(pos, chunkEnd));
        }
      }

      pos = chunkEnd;
    }

    if (!strip) return { tags: Array.from(tags), strippedBytes: null, strippedCount };

    const bodyLen = keptParts.reduce((s, p) => s + p.byteLength, 0);
    const out = new Uint8Array(12 + bodyLen);
    out.set(bytes.subarray(0, 12), 0);
    const outView = new DataView(out.buffer);
    outView.setUint32(4, 4 + bodyLen, true); // RIFF payload size = 'WEBP' (4) + chunks
    let offset = 12;
    for (let i = 0; i < keptParts.length; i += 1) {
      out.set(keptParts[i], offset);
      offset += keptParts[i].byteLength;
    }
    return { tags: Array.from(tags), strippedBytes: out, strippedCount };
  }

  function inspectOrStripMetadata(bytes, ext, strip) {
    if (ext === 'jpg' || ext === 'jpeg') return processJpegMetadata(bytes, strip);
    if (ext === 'png') return processPngMetadata(bytes, strip);
    if (ext === 'webp') return processWebpMetadata(bytes, strip);
    return { tags: [], strippedBytes: strip ? bytes : null, strippedCount: 0 };
  }

  // ========================================================================
  // 1. Bulk Resize / Compress (Sequential Low-RAM Pipeline)
  // ========================================================================

  function computeFitDimensions(srcW, srcH, maxW, maxH, lockAspect) {
    const mw = maxW > 0 ? maxW : 0;
    const mh = maxH > 0 ? maxH : 0;
    if (!mw && !mh) return { width: srcW, height: srcH };

    if (!lockAspect) {
      return {
        width: mw ? Math.min(srcW, mw) : srcW,
        height: mh ? Math.min(srcH, mh) : srcH
      };
    }

    let scale = 1;
    if (mw && srcW > mw) scale = Math.min(scale, mw / srcW);
    if (mh && srcH > mh) scale = Math.min(scale, mh / srcH);
    return {
      width: Math.max(1, Math.round(srcW * scale)),
      height: Math.max(1, Math.round(srcH * scale))
    };
  }

  function renderBulkList() {
    const items = bulkState.items;
    refs.bulkDropZone.hidden = items.length > 0;
    refs.bulkToolbar.hidden = items.length === 0;
    refs.bulkQueueWrap.hidden = items.length === 0;

    const totalSize = items.reduce((s, it) => s + (it.size || 0), 0);
    refs.bulkSummary.textContent =
      items.length + ' image' + (items.length === 1 ? '' : 's') +
      (totalSize > 0 ? ' · ' + formatBytes(totalSize) : '');

    if (bulkState.lastSummary) {
      const s = bulkState.lastSummary;
      refs.bulkSummaryBanner.hidden = false;
      refs.bulkSummaryText.textContent =
        'Processed ' + s.count + ' file(s): ' +
        formatBytes(s.beforeTotal) + ' -> ' + formatBytes(s.afterTotal) +
        ' (' + formatDeltaText(s.beforeTotal, s.afterTotal) + ')';
      refs.bulkSummaryTarget.textContent = 'Saved to ' + s.targetLabel + ' · RAM cleared';
    } else {
      refs.bulkSummaryBanner.hidden = true;
    }

    refs.bulkList.innerHTML = '';
    items.forEach((item, index) => {
      const row = document.createElement('div');
      row.className = 'pdf-queue-item';

      const idxEl = document.createElement('span');
      idxEl.className = 'queue-index';
      idxEl.textContent = String(index + 1);

      const info = document.createElement('div');
      info.className = 'queue-info';
      const nameEl = document.createElement('div');
      nameEl.className = 'queue-name';
      nameEl.textContent = item.name;
      const metaEl = document.createElement('div');
      metaEl.className = 'queue-meta';
      metaEl.textContent =
        item.ext.toUpperCase() +
        (item.size ? ' · ' + formatBytes(item.size) : '') +
        (item.afterSize ? ' -> ' + formatBytes(item.afterSize) + ' (' + formatDeltaText(item.size, item.afterSize) + ')' : '');
      info.appendChild(nameEl);
      info.appendChild(metaEl);

      row.appendChild(idxEl);
      row.appendChild(info);

      if (item.status && item.status !== 'pending') {
        const badge = document.createElement('span');
        badge.className = 'queue-status-badge is-' + item.status;
        badge.textContent = item.status === 'done' ? 'Done' : item.status === 'working' ? 'Working' : 'Failed';
        row.appendChild(badge);
      }

      const delBtn = makeIconBtn('Remove', 'close');
      delBtn.disabled = busy;
      delBtn.addEventListener('click', () => {
        bulkState.items.splice(index, 1);
        renderBulkList();
        updateMemoryStatus();
      });
      row.appendChild(delBtn);

      refs.bulkList.appendChild(row);
    });

    syncActionButtons();
  }

  function clearBulkQueue() {
    bulkState.items = [];
    bulkState.lastSummary = null;
    renderBulkList();
    updateMemoryStatus();
  }

  async function runBulkBatch() {
    if (bulkState.items.length === 0 || busy) return;

    let targetDir = null;
    if (shell.isNeutralino()) {
      targetDir = await window.Neutralino.os.showFolderDialog('Choose output folder for resized images');
      if (!targetDir) return;
    }

    const maxW = Math.max(0, Math.round(Number(refs.bulkMaxW.value) || 0));
    const maxH = Math.max(0, Math.round(Number(refs.bulkMaxH.value) || 0));
    const lockAspect = bulkState.lockAspect;
    const formatSetting = bulkState.format;
    const qualityArg = Math.min(0.95, Math.max(0.2, bulkState.quality / 100));

    bulkState.lastSummary = null;
    setBusy(true, 'Processing batch...');
    refs.bulkProgressWrap.hidden = false;
    refs.bulkProgress.value = 0;

    let beforeTotal = 0;
    let afterTotal = 0;
    let okCount = 0;

    try {
      for (let i = 0; i < bulkState.items.length; i += 1) {
        const item = bulkState.items[i];
        item.status = 'working';
        refs.bulkProgressLabel.textContent = 'Processing ' + (i + 1) + ' / ' + bulkState.items.length + ': ' + item.name;
        refs.bulkProgress.value = Math.round((i / bulkState.items.length) * 100);
        renderBulkList();

        let blob = null;
        let decoded = null;
        let canvas = null;
        let outBlob = null;
        let outBytes = null;

        try {
          blob = await readItemBlob(item);
          const beforeSize = item.size || blob.size;
          item.size = beforeSize;

          decoded = await decodeImage(blob);
          const target = computeFitDimensions(decoded.width, decoded.height, maxW, maxH, lockAspect);
          const outExt = formatSetting === 'original' ? item.ext : formatSetting;
          const outMime = MIME_BY_EXT[outExt] || 'image/jpeg';

          canvas = createOffscreenCanvas(target.width, target.height);
          const ctx = canvas.getContext('2d', { alpha: outExt !== 'jpg' });
          ctx.imageSmoothingEnabled = true;
          ctx.imageSmoothingQuality = 'high';
          if (outExt === 'jpg') {
            ctx.fillStyle = '#ffffff';
            ctx.fillRect(0, 0, target.width, target.height);
          }
          ctx.drawImage(decoded.bitmap || decoded.imageEl, 0, 0, target.width, target.height);

          outBlob = await canvasToBlob(canvas, outMime, outExt === 'png' ? undefined : qualityArg);
          outBytes = new Uint8Array(await outBlob.arrayBuffer());

          const outName = item.base + (outExt === item.ext ? '-opt' : '') + '.' + outExt;
          if (targetDir && shell.isNeutralino()) {
            await window.Neutralino.filesystem.writeBinaryFile(joinPath(targetDir, outName), toExactArrayBuffer(outBytes));
          } else {
            triggerBrowserDownload(outBytes, outName, outExt);
          }

          item.afterSize = outBytes.byteLength;
          item.status = 'done';
          beforeTotal += beforeSize;
          afterTotal += outBytes.byteLength;
          okCount += 1;
        } catch (err) {
          console.error(err);
          item.status = 'error';
          shell.toast('Failed: ' + item.name, 'error');
        } finally {
          // Strict per-file cleanup so peak RAM stays flat across huge batches
          clearCanvas(canvas);
          if (decoded && decoded.bitmap) {
            try { decoded.bitmap.close(); } catch (_) { /* ignore */ }
          }
          if (decoded && decoded.imageEl) decoded.imageEl.removeAttribute('src');
          decoded = null;
          blob = null;
          outBlob = null;
          outBytes = null;
        }

        // Yield briefly to keep UI responsive and let GC reclaim buffers
        await new Promise((r) => setTimeout(r, 40));
      }

      refs.bulkProgress.value = 100;
      const targetLabel = targetDir ? getFileNameFromPath(targetDir) : 'Downloads';
      bulkState.lastSummary = { count: okCount, beforeTotal, afterTotal, targetLabel };
      shell.toast('Batch complete: ' + okCount + ' image(s) saved (' + formatDeltaText(beforeTotal, afterTotal) + ').', 'success');
    } finally {
      refs.bulkProgressWrap.hidden = true;
      setBusy(false);
      renderBulkList();
      updateMemoryStatus();
    }
  }

  // ========================================================================
  // 2. Interactive Crop (Canvas + Pointer Drag/Resize Overlay)
  // ========================================================================

  function hasCropImage() {
    return Boolean(cropState.sourceBitmap || cropState.sourceImageEl);
  }

  function getTransformedSize() {
    const swapped = cropState.rotation === 90 || cropState.rotation === 270;
    return {
      width: swapped ? cropState.sourceHeight : cropState.sourceWidth,
      height: swapped ? cropState.sourceWidth : cropState.sourceHeight
    };
  }

  function releaseCropImage() {
    if (cropState.sourceBitmap) {
      try { cropState.sourceBitmap.close(); } catch (_) { /* ignore */ }
      cropState.sourceBitmap = null;
    }
    if (cropState.sourceImageEl) {
      cropState.sourceImageEl.removeAttribute('src');
      cropState.sourceImageEl = null;
    }
    if (refs.cropCanvas) {
      clearCanvas(refs.cropCanvas);
    }
    cropState.sourceName = '';
    cropState.sourceBase = '';
    cropState.sourceExt = '';
    cropState.sourceWidth = 0;
    cropState.sourceHeight = 0;
    cropState.rotation = 0;
    cropState.flipH = false;
    cropState.flipV = false;
    cropState.displayW = 0;
    cropState.displayH = 0;
    syncCropUI();
    updateMemoryStatus();
  }

  async function loadCropItem(item) {
    shell.setStatus('Loading image...', 'working');
    try {
      const blob = await readItemBlob(item);
      const decoded = await decodeImage(blob);
      releaseCropImage();

      cropState.sourceBitmap = decoded.bitmap;
      cropState.sourceImageEl = decoded.imageEl;
      cropState.sourceName = item.name;
      cropState.sourceBase = item.base;
      cropState.sourceExt = item.ext;
      cropState.sourceWidth = decoded.width;
      cropState.sourceHeight = decoded.height;
      cropState.rotation = 0;
      cropState.flipH = false;
      cropState.flipV = false;
      cropState.format = item.ext === 'jpg' ? 'jpg' : item.ext === 'webp' ? 'webp' : 'png';

      applyRatioPreset(cropState.ratioId);
      syncCropUI();
      renderCropStage();
      shell.setStatus('Offline Ready', 'ready');
    } catch (err) {
      console.error(err);
      shell.setStatus('Failed to load image', 'error', 3000);
      shell.toast('Could not decode image for cropping.', 'error');
    }
  }

  function applyRatioPreset(ratioId) {
    const preset = RATIO_PRESETS.find((p) => p.id === ratioId) || RATIO_PRESETS[0];
    cropState.ratioId = preset.id;
    cropState.ratioValue = preset.value;

    if (!hasCropImage()) return;
    const t = getTransformedSize();

    if (!preset.value) {
      cropState.rect = { x: 0.08, y: 0.08, w: 0.84, h: 0.84 };
      return;
    }

    // Largest centered box matching target pixel aspect ratio
    const imgRatio = t.width / t.height;
    let wPx;
    let hPx;
    if (imgRatio > preset.value) {
      hPx = t.height * 0.86;
      wPx = hPx * preset.value;
    } else {
      wPx = t.width * 0.86;
      hPx = wPx / preset.value;
    }
    const w = Math.min(1, wPx / t.width);
    const h = Math.min(1, hPx / t.height);
    cropState.rect = {
      x: (1 - w) / 2,
      y: (1 - h) / 2,
      w,
      h
    };
  }

  function drawTransformedImage(ctx, targetW, targetH) {
    const drawable = cropState.sourceBitmap || cropState.sourceImageEl;
    if (!drawable) return;
    ctx.save();
    ctx.translate(targetW / 2, targetH / 2);
    ctx.rotate((cropState.rotation * Math.PI) / 180);
    ctx.scale(cropState.flipH ? -1 : 1, cropState.flipV ? -1 : 1);
    const drawW = cropState.rotation === 90 || cropState.rotation === 270 ? targetH : targetW;
    const drawH = cropState.rotation === 90 || cropState.rotation === 270 ? targetW : targetH;
    ctx.drawImage(drawable, -drawW / 2, -drawH / 2, drawW, drawH);
    ctx.restore();
  }

  function renderCropStage() {
    if (!hasCropImage() || !refs.cropCanvas || !refs.cropStageWrap) return;

    const t = getTransformedSize();
    const wrapW = Math.max(200, refs.cropStageWrap.clientWidth - 44);
    const wrapH = Math.max(200, refs.cropStageWrap.clientHeight - 44);
    const scale = Math.min(wrapW / t.width, wrapH / t.height, 1);

    const dispW = Math.max(120, Math.round(t.width * scale));
    const dispH = Math.max(90, Math.round(t.height * scale));
    cropState.displayW = dispW;
    cropState.displayH = dispH;

    const canvas = refs.cropCanvas;
    canvas.width = dispW;
    canvas.height = dispH;
    const ctx = canvas.getContext('2d');
    ctx.clearRect(0, 0, dispW, dispH);
    ctx.imageSmoothingEnabled = true;
    ctx.imageSmoothingQuality = 'high';
    drawTransformedImage(ctx, dispW, dispH);

    updateCropBoxOverlay();
  }

  function updateCropBoxOverlay() {
    if (!hasCropImage() || !refs.cropBox) return;
    const { x, y, w, h } = cropState.rect;
    const dw = cropState.displayW;
    const dh = cropState.displayH;

    refs.cropBox.style.left = (x * dw) + 'px';
    refs.cropBox.style.top = (y * dh) + 'px';
    refs.cropBox.style.width = (w * dw) + 'px';
    refs.cropBox.style.height = (h * dh) + 'px';

    const t = getTransformedSize();
    const outW = Math.max(1, Math.round(w * t.width));
    const outH = Math.max(1, Math.round(h * t.height));
    refs.cropOutputDims.textContent = outW + ' x ' + outH + ' px';
  }

  function syncCropUI() {
    const loaded = hasCropImage();
    refs.cropDropZone.hidden = loaded;
    refs.cropCanvasHost.hidden = !loaded;
    refs.cropToolbar.hidden = !loaded;
    refs.cropCloseBtn.disabled = !loaded;
    refs.cropRotateBtn.disabled = !loaded;
    refs.cropFlipHBtn.disabled = !loaded;
    refs.cropFlipVBtn.disabled = !loaded;

    refs.cropRatioBtns.forEach((btn) => {
      btn.classList.toggle('is-active', btn.dataset.ratio === cropState.ratioId);
    });
    refs.cropFormatBtns.forEach((btn) => {
      btn.classList.toggle('is-active', btn.dataset.cropFormat === cropState.format);
    });
    const hasQ = cropState.format !== 'png';
    refs.cropQualityGroup.hidden = !hasQ;
    refs.cropQualityValue.textContent = cropState.quality + '%';
    refs.cropQualitySlider.value = String(cropState.quality);

    if (loaded) {
      const t = getTransformedSize();
      refs.cropFileName.textContent = cropState.sourceName + ' (' + t.width + 'x' + t.height + ')';
    } else {
      refs.cropOutputDims.textContent = '--';
    }
    syncActionButtons();
  }

  function startCropDrag(event, mode) {
    if (!hasCropImage()) return;
    event.preventDefault();
    event.stopPropagation();
    const target = event.currentTarget;
    if (target && target.setPointerCapture) {
      target.setPointerCapture(event.pointerId);
    }
    cropState.drag = {
      mode,
      pointerId: event.pointerId,
      startX: event.clientX,
      startY: event.clientY,
      origRect: { ...cropState.rect }
    };
  }

  function onCropPointerMove(event) {
    const drag = cropState.drag;
    if (!drag || event.pointerId !== drag.pointerId) return;
    const dw = cropState.displayW;
    const dh = cropState.displayH;
    if (!dw || !dh) return;

    const dx = (event.clientX - drag.startX) / dw;
    const dy = (event.clientY - drag.startY) / dh;
    const r = drag.origRect;

    if (drag.mode === 'move') {
      cropState.rect = {
        x: Math.min(1 - r.w, Math.max(0, r.x + dx)),
        y: Math.min(1 - r.h, Math.max(0, r.y + dy)),
        w: r.w,
        h: r.h
      };
      updateCropBoxOverlay();
      return;
    }

    const minW = Math.min(1, MIN_CROP_PX / dw);
    const minH = Math.min(1, MIN_CROP_PX / dh);
    let left = r.x;
    let top = r.y;
    let right = r.x + r.w;
    let bottom = r.y + r.h;

    if (drag.mode.includes('w')) left = Math.max(0, Math.min(right - minW, r.x + dx));
    if (drag.mode.includes('e')) right = Math.min(1, Math.max(left + minW, r.x + r.w + dx));
    if (drag.mode.includes('n')) top = Math.max(0, Math.min(bottom - minH, r.y + dy));
    if (drag.mode.includes('s')) bottom = Math.min(1, Math.max(top + minH, r.y + r.h + dy));

    if (cropState.ratioValue) {
      const t = getTransformedSize();
      const targetRatio = cropState.ratioValue; // pixel w / h
      let boxW = (right - left) * t.width;
      let boxH = (bottom - top) * t.height;

      if (drag.mode === 'n' || drag.mode === 's') {
        boxW = boxH * targetRatio;
        const cx = (left + right) / 2;
        const nw = Math.min(1, boxW / t.width);
        left = Math.max(0, Math.min(1 - nw, cx - nw / 2));
        right = left + nw;
        boxH = (nw * t.width) / targetRatio;
        const nh = Math.min(1, boxH / t.height);
        if (drag.mode === 'n') top = bottom - nh;
        else bottom = top + nh;
      } else {
        boxH = boxW / targetRatio;
        let nh = boxH / t.height;
        if (drag.mode.includes('n')) {
          if (bottom - nh < 0) {
            nh = bottom;
            const nw = Math.min(1, (nh * t.height * targetRatio) / t.width);
            if (drag.mode.includes('w')) left = right - nw;
            else right = left + nw;
          }
          top = bottom - nh;
        } else {
          if (top + nh > 1) {
            nh = 1 - top;
            const nw = Math.min(1, (nh * t.height * targetRatio) / t.width);
            if (drag.mode.includes('w')) left = right - nw;
            else right = left + nw;
          }
          bottom = top + nh;
        }
      }
    }

    cropState.rect = {
      x: Math.max(0, left),
      y: Math.max(0, top),
      w: Math.min(1 - Math.max(0, left), Math.max(minW, right - left)),
      h: Math.min(1 - Math.max(0, top), Math.max(minH, bottom - top))
    };
    updateCropBoxOverlay();
  }

  function onCropPointerUp(event) {
    if (cropState.drag && event.pointerId === cropState.drag.pointerId) {
      cropState.drag = null;
    }
  }

  async function exportCrop() {
    if (!hasCropImage() || busy) return;
    setBusy(true, 'Exporting crop...');
    let outCanvas = null;
    let outBytes = null;

    try {
      const t = getTransformedSize();
      const sx = Math.round(cropState.rect.x * t.width);
      const sy = Math.round(cropState.rect.y * t.height);
      const sw = Math.max(1, Math.round(cropState.rect.w * t.width));
      const sh = Math.max(1, Math.round(cropState.rect.h * t.height));

      // Draw ONLY the cropped region directly onto a minimal offscreen canvas
      outCanvas = createOffscreenCanvas(sw, sh);
      const ctx = outCanvas.getContext('2d', { alpha: cropState.format !== 'jpg' });
      ctx.imageSmoothingEnabled = true;
      ctx.imageSmoothingQuality = 'high';
      if (cropState.format === 'jpg') {
        ctx.fillStyle = '#ffffff';
        ctx.fillRect(0, 0, sw, sh);
      }

      ctx.save();
      ctx.translate(-sx, -sy);
      drawTransformedImage(ctx, t.width, t.height);
      ctx.restore();

      const mime = MIME_BY_EXT[cropState.format];
      const quality = cropState.format === 'png' ? undefined : cropState.quality / 100;
      const blob = await canvasToBlob(outCanvas, mime, quality);
      outBytes = new Uint8Array(await blob.arrayBuffer());

      const defaultName = cropState.sourceBase + '-crop.' + cropState.format;
      const res = await saveSingleFile(outBytes, defaultName, cropState.format);
      if (res.saved) {
        shell.toast('Saved ' + res.label + ' (' + sw + 'x' + sh + ', ' + formatBytes(outBytes.byteLength) + ').', 'success');
      }
    } catch (err) {
      console.error(err);
      shell.toast('Crop export failed: ' + (err.message || 'Unknown error'), 'error');
    } finally {
      clearCanvas(outCanvas);
      outBytes = null;
      setBusy(false);
    }
  }

  // ========================================================================
  // 3. EXIF Metadata Stripper
  // ========================================================================

  async function addExifItems(items) {
    for (let i = 0; i < items.length; i += 1) {
      const item = items[i];
      try {
        let bytes = await readItemBytes(item);
        item.size = item.size || bytes.byteLength;
        const info = inspectOrStripMetadata(bytes, item.ext, false);
        item.tags = info.tags;
        item.hasMetadata = info.tags.length > 0;
        item.strippedSize = 0;
        item.status = 'pending';
        bytes = null; // Release bytes immediately after inspection
        exifState.items.push(item);
      } catch (err) {
        shell.toast('Could not inspect ' + item.name, 'error');
      }
    }
    renderExifList();
    updateMemoryStatus();
  }

  function renderExifList() {
    const items = exifState.items;
    refs.exifDropZone.hidden = items.length > 0;
    refs.exifToolbar.hidden = items.length === 0;
    refs.exifQueueWrap.hidden = items.length === 0;

    const flagged = items.filter((it) => it.hasMetadata).length;
    refs.exifSummary.textContent =
      items.length + ' image' + (items.length === 1 ? '' : 's') +
      ' · ' + flagged + ' with metadata';

    refs.exifModeBtns.forEach((b) => b.classList.toggle('is-active', b.dataset.exifMode === exifState.mode));
    refs.exifModeNote.textContent =
      exifState.mode === 'lossless'
        ? 'Binary segment stripping removes EXIF/GPS/XMP/IPTC/Comment tags with zero recompression loss.'
        : 'Canvas re-encode redraws fresh pixels to guarantee zero trailing or hidden metadata bytes.';

    refs.exifList.innerHTML = '';
    items.forEach((item, index) => {
      const row = document.createElement('div');
      row.className = 'pdf-queue-item';

      const idxEl = document.createElement('span');
      idxEl.className = 'queue-index';
      idxEl.textContent = String(index + 1);

      const info = document.createElement('div');
      info.className = 'queue-info';
      const nameEl = document.createElement('div');
      nameEl.className = 'queue-name';
      nameEl.textContent = item.name;
      const metaEl = document.createElement('div');
      metaEl.className = 'queue-meta';
      metaEl.textContent =
        item.ext.toUpperCase() + ' · ' + formatBytes(item.size) +
        (item.strippedSize ? ' -> ' + formatBytes(item.strippedSize) + ' (' + formatDeltaText(item.size, item.strippedSize) + ')' : '');

      const tagRow = document.createElement('div');
      tagRow.className = 'tag-row';
      if (item.status === 'done') {
        const cleanTag = document.createElement('span');
        cleanTag.className = 'meta-tag is-clean';
        cleanTag.textContent = 'Metadata Removed';
        tagRow.appendChild(cleanTag);
      } else if (item.tags && item.tags.length > 0) {
        item.tags.forEach((t) => {
          const badge = document.createElement('span');
          badge.className = 'meta-tag';
          badge.textContent = t;
          tagRow.appendChild(badge);
        });
      } else {
        const noneTag = document.createElement('span');
        noneTag.className = 'meta-tag is-info';
        noneTag.textContent = 'No metadata detected';
        tagRow.appendChild(noneTag);
      }

      info.appendChild(nameEl);
      info.appendChild(metaEl);
      info.appendChild(tagRow);

      const delBtn = makeIconBtn('Remove', 'close');
      delBtn.disabled = busy;
      delBtn.addEventListener('click', () => {
        exifState.items.splice(index, 1);
        renderExifList();
        updateMemoryStatus();
      });

      row.appendChild(idxEl);
      row.appendChild(info);
      row.appendChild(delBtn);
      refs.exifList.appendChild(row);
    });

    syncActionButtons();
  }

  function clearExifList() {
    exifState.items = [];
    renderExifList();
    updateMemoryStatus();
  }

  async function runExifStrip() {
    if (exifState.items.length === 0 || busy) return;

    let targetDir = null;
    if (exifState.items.length > 1 && shell.isNeutralino()) {
      targetDir = await window.Neutralino.os.showFolderDialog('Choose output folder for clean images');
      if (!targetDir) return;
    }

    setBusy(true, 'Stripping metadata...');
    let cleanedCount = 0;

    try {
      for (let i = 0; i < exifState.items.length; i += 1) {
        const item = exifState.items[i];
        let srcBytes = null;
        let outBytes = null;
        let canvas = null;
        let decoded = null;

        try {
          if (exifState.mode === 'lossless') {
            srcBytes = await readItemBytes(item);
            const stripped = inspectOrStripMetadata(srcBytes, item.ext, true);
            outBytes = stripped.strippedBytes;
          } else {
            const blob = await readItemBlob(item);
            decoded = await decodeImage(blob);
            canvas = createOffscreenCanvas(decoded.width, decoded.height);
            const ctx = canvas.getContext('2d', { alpha: item.ext !== 'jpg' });
            if (item.ext === 'jpg') {
              ctx.fillStyle = '#ffffff';
              ctx.fillRect(0, 0, decoded.width, decoded.height);
            }
            ctx.drawImage(decoded.bitmap || decoded.imageEl, 0, 0);
            const mime = MIME_BY_EXT[item.ext] || 'image/png';
            const cleanBlob = await canvasToBlob(canvas, mime, item.ext === 'png' ? undefined : 0.92);
            outBytes = new Uint8Array(await cleanBlob.arrayBuffer());
          }

          const outName = item.base + '-clean.' + item.ext;
          let saved = true;
          if (exifState.items.length === 1) {
            const res = await saveSingleFile(outBytes, outName, item.ext);
            saved = res.saved;
          } else if (targetDir && shell.isNeutralino()) {
            await window.Neutralino.filesystem.writeBinaryFile(joinPath(targetDir, outName), toExactArrayBuffer(outBytes));
          } else {
            triggerBrowserDownload(outBytes, outName, item.ext);
          }

          if (saved) {
            item.strippedSize = outBytes.byteLength;
            item.hasMetadata = false;
            item.tags = [];
            item.status = 'done';
            cleanedCount += 1;
          }
        } catch (err) {
          console.error(err);
          item.status = 'error';
          shell.toast('Failed to strip ' + item.name, 'error');
        } finally {
          clearCanvas(canvas);
          if (decoded && decoded.bitmap) {
            try { decoded.bitmap.close(); } catch (_) { /* ignore */ }
          }
          if (decoded && decoded.imageEl) decoded.imageEl.removeAttribute('src');
          srcBytes = null;
          outBytes = null;
          decoded = null;
        }
      }

      if (cleanedCount > 0) {
        shell.toast('Metadata removed from ' + cleanedCount + ' image(s).', 'success');
      }
    } finally {
      setBusy(false);
      renderExifList();
      updateMemoryStatus();
    }
  }

  // ========================================================================
  // 4. Offline AI Background Remover (Lazy Worker + Live Canvas Refine)
  // ========================================================================

  function hasBgImage() {
    return Boolean(bgState.sourceBitmap || bgState.sourceImageEl);
  }

  function terminateBgWorker() {
    if (bgState.worker) {
      try {
        bgState.worker.terminate();
      } catch (_) {
        // Ignore terminate errors
      }
      bgState.worker = null;
    }
    bgState.running = false;
    updateMemoryStatus();
  }

  function setBgStatus(text, tone) {
    bgState.statusText = text;
    bgState.statusTone = tone || 'idle';
    if (refs.bgStatusBox) {
      refs.bgStatusBox.className = 'bg-status-box' + (tone && tone !== 'idle' ? ' is-' + tone : '');
    }
    if (refs.bgStatusText) {
      refs.bgStatusText.textContent = text;
    }
  }

  function releaseBgResources() {
    if (bgState.rafId) {
      cancelAnimationFrame(bgState.rafId);
      bgState.rafId = 0;
    }
    terminateBgWorker();

    if (bgState.sourceBitmap) {
      try { bgState.sourceBitmap.close(); } catch (_) { /* ignore */ }
      bgState.sourceBitmap = null;
    }
    if (bgState.sourceImageEl) {
      bgState.sourceImageEl.removeAttribute('src');
      bgState.sourceImageEl = null;
    }
    bgState.mask = null;
    bgState.sourceName = '';
    bgState.sourceBase = '';
    bgState.sourceExt = '';
    bgState.sourceWidth = 0;
    bgState.sourceHeight = 0;
    bgState.displayW = 0;
    bgState.displayH = 0;
    bgState.splitPct = 50;

    if (refs.bgBeforeCanvas) clearCanvas(refs.bgBeforeCanvas);
    if (refs.bgAfterCanvas) clearCanvas(refs.bgAfterCanvas);

    setBgStatus('Idle (model loads on demand)', 'idle');
    syncBgUI();
    updateMemoryStatus();
  }

  async function loadBgItem(item) {
    shell.setStatus('Loading image...', 'working');
    try {
      const blob = await readItemBlob(item);
      const decoded = await decodeImage(blob);
      releaseBgResources();

      bgState.sourceBitmap = decoded.bitmap;
      bgState.sourceImageEl = decoded.imageEl;
      bgState.sourceName = item.name;
      bgState.sourceBase = item.base;
      bgState.sourceExt = item.ext;
      bgState.sourceWidth = decoded.width;
      bgState.sourceHeight = decoded.height;
      bgState.exportFormat = 'png';
      bgState.backdrop = 'transparent';
      bgState.splitPct = 50;

      setBgStatus('Ready. Click Remove Background.', 'idle');
      syncBgUI();
      renderBgPreview();
      shell.setStatus('Offline Ready', 'ready');
    } catch (err) {
      console.error(err);
      shell.setStatus('Failed to load image', 'error', 3000);
      shell.toast('Could not decode image for background removal.', 'error');
    }
  }

  function getBackdropColor() {
    if (bgState.backdrop === 'white') return '#ffffff';
    if (bgState.backdrop === 'black') return '#000000';
    if (bgState.backdrop === 'custom') return bgState.customColor || '#1e293b';
    return null;
  }

  function buildRefinedMaskCanvas() {
    const mask = bgState.mask;
    const canvas = createOffscreenCanvas(BG_MODEL_SIZE, BG_MODEL_SIZE);
    const ctx = canvas.getContext('2d');
    const imgData = ctx.createImageData(BG_MODEL_SIZE, BG_MODEL_SIZE);
    const out = imgData.data;

    const threshold = bgState.threshold;
    const smooth = bgState.smoothness;
    const low = threshold - smooth;
    const high = threshold + smooth;
    const range = high - low;

    for (let i = 0; i < mask.length; i += 1) {
      const raw = mask[i];
      let alpha = 0;
      if (smooth <= 0) {
        alpha = raw >= threshold ? 255 : 0;
      } else if (raw <= low) {
        alpha = 0;
      } else if (raw >= high) {
        alpha = 255;
      } else {
        const t = (raw - low) / range;
        // Smoothstep curve for natural edge feathering
        const s = t * t * (3 - 2 * t);
        alpha = Math.round(s * 255);
      }
      const p = i * 4;
      out[p] = 255;
      out[p + 1] = 255;
      out[p + 2] = 255;
      out[p + 3] = alpha;
    }

    ctx.putImageData(imgData, 0, 0);
    return canvas;
  }

  function compositeCutoutOntoCanvas(targetCanvas, targetW, targetH) {
    const drawable = bgState.sourceBitmap || bgState.sourceImageEl;
    if (!drawable || !bgState.mask) return;

    let maskCanvas = null;
    try {
      maskCanvas = buildRefinedMaskCanvas();
      targetCanvas.width = targetW;
      targetCanvas.height = targetH;
      const ctx = targetCanvas.getContext('2d');
      ctx.clearRect(0, 0, targetW, targetH);
      ctx.imageSmoothingEnabled = true;
      ctx.imageSmoothingQuality = 'high';

      // Draw smoothly upscaled alpha mask
      ctx.drawImage(maskCanvas, 0, 0, targetW, targetH);

      // Clip original image inside the alpha mask
      ctx.globalCompositeOperation = 'source-in';
      ctx.drawImage(drawable, 0, 0, targetW, targetH);

      // Optional solid backdrop color behind the cutout
      const bgHex = getBackdropColor();
      if (bgHex) {
        ctx.globalCompositeOperation = 'destination-over';
        ctx.fillStyle = bgHex;
        ctx.fillRect(0, 0, targetW, targetH);
      }
      ctx.globalCompositeOperation = 'source-over';
    } finally {
      clearCanvas(maskCanvas);
    }
  }

  function renderBgPreview() {
    if (!hasBgImage() || !refs.bgStageWrap || !refs.bgAfterCanvas || !refs.bgBeforeCanvas) return;

    const wrapW = Math.max(200, refs.bgStageWrap.clientWidth - 44);
    const wrapH = Math.max(200, refs.bgStageWrap.clientHeight - 44);
    const scale = Math.min(wrapW / bgState.sourceWidth, wrapH / bgState.sourceHeight, 1);
    const dispW = Math.max(120, Math.round(bgState.sourceWidth * scale));
    const dispH = Math.max(90, Math.round(bgState.sourceHeight * scale));
    bgState.displayW = dispW;
    bgState.displayH = dispH;

    const drawable = bgState.sourceBitmap || bgState.sourceImageEl;
    const beforeCanvas = refs.bgBeforeCanvas;
    beforeCanvas.width = dispW;
    beforeCanvas.height = dispH;
    const bCtx = beforeCanvas.getContext('2d');
    bCtx.clearRect(0, 0, dispW, dispH);
    bCtx.imageSmoothingEnabled = true;
    bCtx.imageSmoothingQuality = 'high';
    bCtx.drawImage(drawable, 0, 0, dispW, dispH);

    const afterCanvas = refs.bgAfterCanvas;
    if (bgState.mask) {
      compositeCutoutOntoCanvas(afterCanvas, dispW, dispH);
    } else {
      afterCanvas.width = dispW;
      afterCanvas.height = dispH;
      const aCtx = afterCanvas.getContext('2d');
      aCtx.clearRect(0, 0, dispW, dispH);
      aCtx.drawImage(drawable, 0, 0, dispW, dispH);
    }

    updateBgSplitUI();
  }

  function scheduleBgRefine() {
    if (!bgState.mask || bgState.rafId) return;
    bgState.rafId = requestAnimationFrame(() => {
      bgState.rafId = 0;
      if (hasBgImage() && bgState.mask && refs.bgAfterCanvas) {
        compositeCutoutOntoCanvas(refs.bgAfterCanvas, bgState.displayW, bgState.displayH);
      }
    });
  }

  function updateBgSplitUI() {
    const hasMask = Boolean(bgState.mask);
    const pct = Math.min(100, Math.max(0, bgState.splitPct));
    if (refs.bgSplitLine) {
      refs.bgSplitLine.hidden = !hasMask;
      refs.bgSplitLine.style.left = pct + '%';
    }
    if (refs.bgCornerBefore) refs.bgCornerBefore.hidden = !hasMask;
    if (refs.bgCornerAfter) refs.bgCornerAfter.hidden = !hasMask;
    if (refs.bgBeforeCanvas) {
      refs.bgBeforeCanvas.hidden = !hasMask;
      refs.bgBeforeCanvas.style.clipPath = hasMask ? 'inset(0 ' + (100 - pct) + '% 0 0)' : 'none';
    }
  }

  function syncBgUI() {
    const loaded = hasBgImage();
    const hasMask = Boolean(bgState.mask);
    const isTransparent = bgState.backdrop === 'transparent';

    if (isTransparent && bgState.exportFormat === 'jpg') {
      bgState.exportFormat = 'png';
    }

    refs.bgDropZone.hidden = loaded;
    refs.bgToolbar.hidden = !loaded;
    refs.bgStageWrap.hidden = !loaded;
    refs.bgCompareHost.hidden = !loaded;

    if (loaded) {
      refs.bgFileName.textContent = bgState.sourceName + ' (' + bgState.sourceWidth + 'x' + bgState.sourceHeight + ')';
    }

    refs.bgRunLabel.textContent = bgState.running ? 'Cancel' : hasMask ? 'Re-run Model' : 'Remove Background';
    refs.bgRunBtn.classList.toggle('btn-secondary', bgState.running);
    refs.bgRunBtn.classList.toggle('btn-primary', !bgState.running);

    refs.bgBackdropBtns.forEach((btn) => {
      btn.disabled = !hasMask;
      btn.classList.toggle('is-active', btn.dataset.backdrop === bgState.backdrop);
    });
    refs.bgCustomColorWrap.hidden = bgState.backdrop !== 'custom';
    refs.bgCustomColorInput.value = bgState.customColor;

    refs.bgThresholdSlider.disabled = !hasMask;
    refs.bgSmoothSlider.disabled = !hasMask;
    refs.bgResetRefineBtn.disabled = !hasMask;
    refs.bgThresholdSlider.value = String(bgState.threshold);
    refs.bgSmoothSlider.value = String(bgState.smoothness);
    refs.bgThresholdValue.textContent = String(bgState.threshold);
    refs.bgSmoothValue.textContent = String(bgState.smoothness);

    refs.bgExportFormatBtns.forEach((btn) => {
      const fmt = btn.dataset.bgFormat;
      btn.disabled = !hasMask || (fmt === 'jpg' && isTransparent);
      btn.classList.toggle('is-active', fmt === bgState.exportFormat);
    });

    updateBgSplitUI();
    syncActionButtons();
  }

  function runBgRemoval() {
    if (!hasBgImage()) return;

    // Allow cancelling an active inference run cleanly
    if (bgState.running) {
      terminateBgWorker();
      setBgStatus('Cancelled. Worker terminated.', 'idle');
      shell.setStatus('Offline Ready', 'ready');
      syncBgUI();
      return;
    }

    let prepCanvas = null;
    try {
      const drawable = bgState.sourceBitmap || bgState.sourceImageEl;
      prepCanvas = createOffscreenCanvas(BG_MODEL_SIZE, BG_MODEL_SIZE);
      const pCtx = prepCanvas.getContext('2d');
      pCtx.imageSmoothingEnabled = true;
      pCtx.imageSmoothingQuality = 'high';
      pCtx.drawImage(drawable, 0, 0, BG_MODEL_SIZE, BG_MODEL_SIZE);
      const rgbaBuffer = pCtx.getImageData(0, 0, BG_MODEL_SIZE, BG_MODEL_SIZE).data.buffer;
      clearCanvas(prepCanvas);
      prepCanvas = null;

      // Resolve absolute local URLs for worker scripts/WASM/model (works in Neutralino & web preview)
      const baseHref = window.location.href;
      const workerUrl = new URL('js/bg-worker.js', baseHref).href;
      const ortScriptUrl = new URL('libs/onnx/ort.min.js', baseHref).href;
      const wasmSimdUrl = new URL('libs/onnx/ort-wasm-simd.wasm', baseHref).href;
      const modelUrl = new URL('libs/onnx/u2netp.onnx', baseHref).href;

      const worker = new Worker(workerUrl);
      bgState.worker = worker;
      bgState.running = true;
      setBgStatus('Loading local model...', 'working');
      shell.setStatus('Loading local model...', 'working');
      syncBgUI();
      updateMemoryStatus();

      worker.addEventListener('message', (event) => {
        const msg = event.data;
        if (!msg) return;

        if (msg.type === 'status') {
          setBgStatus(msg.message, 'working');
          shell.setStatus(msg.message, 'working');
          return;
        }

        if (msg.type === 'done') {
          const maskBytes = new Uint8ClampedArray(msg.maskBuffer);
          // Immediately terminate worker so ONNX WASM heap is reclaimed right away
          terminateBgWorker();

          bgState.mask = maskBytes;
          setBgStatus('Done. RAM freed.', 'done');
          shell.setStatus('Offline Ready', 'ready');
          syncBgUI();
          renderBgPreview();
          updateMemoryStatus();
          shell.toast('Background removed. AI worker terminated, RAM freed.', 'success');
          return;
        }

        if (msg.type === 'error') {
          terminateBgWorker();
          setBgStatus('Error: ' + msg.message, 'error');
          shell.setStatus('BG removal failed', 'error', 4000);
          syncBgUI();
          shell.toast(msg.message, 'error');
        }
      });

      worker.addEventListener('error', (err) => {
        console.error('bg-worker error:', err);
        terminateBgWorker();
        const message = (err && err.message) ? err.message : 'Worker failed to start.';
        setBgStatus('Error: ' + message, 'error');
        shell.setStatus('BG removal failed', 'error', 4000);
        syncBgUI();
        shell.toast(message, 'error');
      });

      worker.postMessage(
        {
          type: 'run',
          ortScriptUrl,
          wasmSimdUrl,
          modelUrl,
          rgbaBuffer
        },
        [rgbaBuffer]
      );
    } catch (err) {
      clearCanvas(prepCanvas);
      terminateBgWorker();
      console.error(err);
      setBgStatus('Error: ' + (err.message || 'Failed to launch worker'), 'error');
      shell.setStatus('BG removal failed', 'error', 4000);
      syncBgUI();
      shell.toast(err.message || 'Failed to launch AI worker.', 'error');
    }
  }

  async function exportBgCutout() {
    if (!hasBgImage() || !bgState.mask || busy) return;
    setBusy(true, 'Exporting cutout...');
    let outCanvas = null;
    let outBytes = null;

    try {
      const ext = bgState.backdrop === 'transparent' ? 'png' : bgState.exportFormat;
      outCanvas = createOffscreenCanvas(bgState.sourceWidth, bgState.sourceHeight);
      compositeCutoutOntoCanvas(outCanvas, bgState.sourceWidth, bgState.sourceHeight);

      const mime = MIME_BY_EXT[ext] || 'image/png';
      const blob = await canvasToBlob(outCanvas, mime, ext === 'jpg' ? 0.92 : undefined);
      outBytes = new Uint8Array(await blob.arrayBuffer());

      const defaultName = bgState.sourceBase + '-nobg.' + ext;
      const res = await saveSingleFile(outBytes, defaultName, ext);
      if (res.saved) {
        shell.toast('Saved ' + res.label + ' (' + formatBytes(outBytes.byteLength) + ').', 'success');
      }
    } catch (err) {
      console.error(err);
      shell.toast('Export failed: ' + (err.message || 'Unknown error'), 'error');
    } finally {
      clearCanvas(outCanvas);
      outBytes = null;
      setBusy(false);
    }
  }

  function updateSplitFromPointer(clientX) {
    if (!refs.bgCompareHost) return;
    const rect = refs.bgCompareHost.getBoundingClientRect();
    if (rect.width <= 0) return;
    const pct = ((clientX - rect.left) / rect.width) * 100;
    bgState.splitPct = Math.min(100, Math.max(0, pct));
    updateBgSplitUI();
  }

  // ========================================================================
  // Cleanup & Sub-Tab Management
  // ========================================================================

  function releaseAllResources() {
    clearBulkQueue();
    releaseCropImage();
    clearExifList();
    releaseBgResources();
    Array.from(activeCanvases).forEach((c) => clearCanvas(c));
    Array.from(activeObjectUrls).forEach((u) => revokeTrackedUrl(u));
    updateMemoryStatus();
  }

  function switchSubTab(subTab) {
    if (activeSubTab === subTab) return;
    activeSubTab = subTab;
    refs.subTabBtns.forEach((btn) => {
      const active = btn.dataset.labTab === subTab;
      btn.classList.toggle('is-active', active);
      btn.setAttribute('aria-selected', active ? 'true' : 'false');
    });
    refs.subTabPanels.forEach((panel) => {
      panel.hidden = panel.dataset.labPanel !== subTab;
    });
    if (subTab === 'crop' && hasCropImage()) {
      renderCropStage();
    } else if (subTab === 'bg' && hasBgImage()) {
      renderBgPreview();
    }
  }

  // ========================================================================
  // Template (Zero Inline Styles, Zero Emojis, Inline SVGs Only)
  // ========================================================================

  function buildTemplate() {
    return `
      <header class="pdf-header">
        <div class="converter-heading">
          <h1 class="converter-title">Image Lab</h1>
          <p class="converter-subtitle">Batch resize, interactive crop, and lossless metadata stripping.</p>
        </div>
        <nav class="pdf-subtabs" role="tablist" aria-label="Image Lab tools">
          <button class="subtab-btn is-active" type="button" role="tab" aria-selected="true" data-lab-tab="bulk">
            <svg viewBox="0 0 24 24" width="14" height="14" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true">
              <rect x="3" y="3" width="12" height="12" rx="2"></rect>
              <path d="M19 9h2v10a2 2 0 0 1-2 2H9v-2"></path>
            </svg>
            <span>Bulk Resize / Compress</span>
          </button>
          <button class="subtab-btn" type="button" role="tab" aria-selected="false" data-lab-tab="crop">
            <svg viewBox="0 0 24 24" width="14" height="14" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true">
              <path d="M6.13 1 6 16a2 2 0 0 0 2 2h15"></path>
              <path d="M1 6.13 16 6a2 2 0 0 1 2 2v15"></path>
            </svg>
            <span>Crop</span>
          </button>
          <button class="subtab-btn" type="button" role="tab" aria-selected="false" data-lab-tab="exif">
            <svg viewBox="0 0 24 24" width="14" height="14" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true">
              <path d="M12 22s8-4 8-10V5l-8-3-8 3v7c0 6 8 10 8 10z"></path>
              <line x1="9" y1="12" x2="15" y2="12"></line>
            </svg>
            <span>EXIF Stripper</span>
          </button>
          <button class="subtab-btn" type="button" role="tab" aria-selected="false" data-lab-tab="bg">
            <svg viewBox="0 0 24 24" width="14" height="14" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true">
              <path d="m12 3 1.9 4.6L18.5 9.5l-4.6 1.9L12 16l-1.9-4.6L5.5 9.5l4.6-1.9z"></path>
            </svg>
            <span>BG Remover</span>
          </button>
        </nav>
      </header>

      <!-- Sub-tab 1: Bulk Resize / Compress -->
      <div class="pdf-panel" data-lab-panel="bulk" role="tabpanel">
        <div class="pdf-tool-grid">
          <section id="ib-stage" class="pdf-stage-card" aria-label="Bulk image queue">
            <input id="ib-file-input" type="file" accept=".png,.jpg,.jpeg,.webp,image/png,image/jpeg,image/webp" multiple hidden>
            <div id="ib-toolbar" class="pdf-stage-toolbar" hidden>
              <span id="ib-summary" class="pdf-stage-summary">0 images</span>
              <button id="ib-add-more" class="btn btn-secondary btn-sm" type="button">Add Images</button>
            </div>
            <div id="ib-drop-zone" class="drop-zone" role="button" tabindex="0" aria-label="Drop multiple images for bulk resize and compression">
              <div class="drop-icon" aria-hidden="true">
                <svg viewBox="0 0 24 24" width="26" height="26" fill="none" stroke="currentColor" stroke-width="1.7" stroke-linecap="round" stroke-linejoin="round">
                  <path d="M21 15v4a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2v-4"></path>
                  <polyline points="17 8 12 3 7 8"></polyline>
                  <line x1="12" y1="3" x2="12" y2="15"></line>
                </svg>
              </div>
              <h2 class="drop-title">Drop images to batch process</h2>
              <p class="drop-hint">Processed sequentially one file at a time for low RAM usage</p>
              <button id="ib-choose-btn" class="btn btn-primary" type="button">Select Images</button>
            </div>
            <div id="ib-queue-wrap" class="pdf-queue-wrap" hidden>
              <div id="ib-list"></div>
            </div>
            <div id="ib-summary-banner" class="lab-summary-banner is-success" hidden>
              <span id="ib-summary-text" class="success-text"></span>
              <span id="ib-summary-target" class="pdf-stage-summary"></span>
            </div>
          </section>

          <aside class="controls-panel" aria-label="Bulk controls">
            <div class="control-group">
              <div class="control-label-row">
                <span class="control-label">Max Dimensions</span>
              </div>
              <div class="resize-row">
                <div class="input-field">
                  <label for="ib-max-w">Max W</label>
                  <div class="num-input-wrap">
                    <input id="ib-max-w" class="num-input" type="number" min="1" max="8192" inputmode="numeric" placeholder="Auto">
                    <span class="num-unit">px</span>
                  </div>
                </div>
                <button id="ib-lock-btn" class="lock-btn is-locked" type="button" title="Lock Aspect Ratio" aria-label="Lock Aspect Ratio" aria-pressed="true">
                  <svg viewBox="0 0 24 24" width="14" height="14" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true">
                    <rect x="4" y="11" width="16" height="10" rx="2"></rect>
                    <path d="M8 11V7a4 4 0 0 1 8 0v4"></path>
                  </svg>
                </button>
                <div class="input-field">
                  <label for="ib-max-h">Max H</label>
                  <div class="num-input-wrap">
                    <input id="ib-max-h" class="num-input" type="number" min="1" max="8192" inputmode="numeric" placeholder="Auto">
                    <span class="num-unit">px</span>
                  </div>
                </div>
              </div>
              <p class="control-note">Only downscales images larger than max limits.</p>
            </div>

            <div class="control-group">
              <span class="control-label">Output Format</span>
              <div class="lab-format-row" role="group" aria-label="Batch output format">
                <button class="chip-btn is-active" type="button" data-bulk-format="original">Orig</button>
                <button class="chip-btn" type="button" data-bulk-format="jpg">JPG</button>
                <button class="chip-btn" type="button" data-bulk-format="webp">WebP</button>
                <button class="chip-btn" type="button" data-bulk-format="png">PNG</button>
              </div>
            </div>

            <div class="control-group">
              <div class="control-label-row">
                <label class="control-label" for="ib-quality-slider">Quality</label>
                <span id="ib-quality-value" class="control-value">80%</span>
              </div>
              <input id="ib-quality-slider" class="range-input" type="range" min="20" max="95" step="1" value="80">
              <p class="control-note">Applies to JPG and WebP outputs.</p>
            </div>

            <div id="ib-progress-wrap" class="control-group pdf-progress-wrap" hidden>
              <span id="ib-progress-label" class="pdf-progress-label">Preparing...</span>
              <progress id="ib-progress" class="pdf-progress" value="0" max="100"></progress>
            </div>

            <div class="export-actions">
              <button id="ib-run-btn" class="btn btn-primary btn-export" type="button" disabled>Process &amp; Save All</button>
              <button id="ib-clear-btn" class="btn btn-ghost btn-sm" type="button" disabled>Clear Queue</button>
            </div>
          </aside>
        </div>
      </div>

      <!-- Sub-tab 2: Interactive Crop -->
      <div class="pdf-panel" data-lab-panel="crop" role="tabpanel" hidden>
        <div class="pdf-tool-grid">
          <section id="ic-stage" class="pdf-stage-card" aria-label="Interactive crop stage">
            <input id="ic-file-input" type="file" accept=".png,.jpg,.jpeg,.webp,image/png,image/jpeg,image/webp" hidden>
            <div id="ic-toolbar" class="pdf-stage-toolbar" hidden>
              <span id="ic-file-name" class="pdf-stage-summary"></span>
              <span id="ic-output-dims" class="control-value">--</span>
            </div>
            <div id="ic-drop-zone" class="drop-zone" role="button" tabindex="0" aria-label="Drop an image here to crop">
              <div class="drop-icon" aria-hidden="true">
                <svg viewBox="0 0 24 24" width="26" height="26" fill="none" stroke="currentColor" stroke-width="1.7" stroke-linecap="round" stroke-linejoin="round">
                  <path d="M6.13 1 6 16a2 2 0 0 0 2 2h15"></path>
                  <path d="M1 6.13 16 6a2 2 0 0 1 2 2v15"></path>
                </svg>
              </div>
              <h2 class="drop-title">Drop an image to crop</h2>
              <p class="drop-hint">Drag to move, pull corners or edges to resize</p>
              <button id="ic-choose-btn" class="btn btn-primary" type="button">Choose Image</button>
            </div>
            <div id="ic-stage-wrap" class="crop-stage-wrap" hidden>
              <div id="ic-canvas-host" class="crop-canvas-host" hidden>
                <canvas id="ic-canvas" class="crop-display-canvas"></canvas>
                <div id="ic-crop-box" class="crop-box">
                  <span class="crop-grid-line crop-grid-h1"></span>
                  <span class="crop-grid-line crop-grid-h2"></span>
                  <span class="crop-grid-line crop-grid-v1"></span>
                  <span class="crop-grid-line crop-grid-v2"></span>
                  <span class="crop-handle crop-handle-nw" data-handle="nw"></span>
                  <span class="crop-handle crop-handle-ne" data-handle="ne"></span>
                  <span class="crop-handle crop-handle-sw" data-handle="sw"></span>
                  <span class="crop-handle crop-handle-se" data-handle="se"></span>
                  <span class="crop-handle crop-handle-n" data-handle="n"></span>
                  <span class="crop-handle crop-handle-s" data-handle="s"></span>
                  <span class="crop-handle crop-handle-w" data-handle="w"></span>
                  <span class="crop-handle crop-handle-e" data-handle="e"></span>
                </div>
              </div>
            </div>
          </section>

          <aside class="controls-panel" aria-label="Crop controls">
            <div class="control-group">
              <span class="control-label">Aspect Ratio</span>
              <div class="lab-ratio-grid" role="group" aria-label="Crop aspect ratios">
                ${RATIO_PRESETS.map((r) => `
                  <button class="chip-btn${r.id === 'free' ? ' is-active' : ''}" type="button" data-ratio="${r.id}">${r.label}</button>
                `).join('')}
              </div>
            </div>

            <div class="control-group">
              <span class="control-label">Transform</span>
              <div class="lab-transform-row">
                <button id="ic-rotate-btn" class="btn btn-secondary btn-sm" type="button" disabled>Rotate 90</button>
                <button id="ic-fliph-btn" class="btn btn-secondary btn-sm" type="button" disabled>Flip H</button>
                <button id="ic-flipv-btn" class="btn btn-secondary btn-sm" type="button" disabled>Flip V</button>
              </div>
            </div>

            <div class="control-group">
              <span class="control-label">Export Format</span>
              <div class="ico-size-grid" role="group" aria-label="Crop export format">
                <button class="chip-btn is-active" type="button" data-crop-format="png">PNG</button>
                <button class="chip-btn" type="button" data-crop-format="jpg">JPG</button>
                <button class="chip-btn" type="button" data-crop-format="webp">WebP</button>
              </div>
            </div>

            <div id="ic-quality-group" class="control-group" hidden>
              <div class="control-label-row">
                <label class="control-label" for="ic-quality-slider">Quality</label>
                <span id="ic-quality-value" class="control-value">90%</span>
              </div>
              <input id="ic-quality-slider" class="range-input" type="range" min="20" max="100" step="1" value="90">
            </div>

            <div class="export-actions">
              <button id="ic-export-btn" class="btn btn-primary btn-export" type="button" disabled>Export Cropped Image</button>
              <button id="ic-close-btn" class="btn btn-ghost btn-sm" type="button" disabled>Close Image</button>
            </div>
          </aside>
        </div>
      </div>

      <!-- Sub-tab 3: EXIF Stripper -->
      <div class="pdf-panel" data-lab-panel="exif" role="tabpanel" hidden>
        <div class="pdf-tool-grid">
          <section id="ie-stage" class="pdf-stage-card" aria-label="EXIF metadata stripper queue">
            <input id="ie-file-input" type="file" accept=".jpg,.jpeg,.png,.webp,image/jpeg,image/png,image/webp" multiple hidden>
            <div id="ie-toolbar" class="pdf-stage-toolbar" hidden>
              <span id="ie-summary" class="pdf-stage-summary">0 images</span>
              <button id="ie-add-more" class="btn btn-secondary btn-sm" type="button">Add Images</button>
            </div>
            <div id="ie-drop-zone" class="drop-zone" role="button" tabindex="0" aria-label="Drop images to inspect and strip EXIF metadata">
              <div class="drop-icon" aria-hidden="true">
                <svg viewBox="0 0 24 24" width="26" height="26" fill="none" stroke="currentColor" stroke-width="1.7" stroke-linecap="round" stroke-linejoin="round">
                  <path d="M12 22s8-4 8-10V5l-8-3-8 3v7c0 6 8 10 8 10z"></path>
                  <line x1="9" y1="12" x2="15" y2="12"></line>
                </svg>
              </div>
              <h2 class="drop-title">Drop images to strip metadata</h2>
              <p class="drop-hint">Detects &amp; removes EXIF, GPS, XMP, IPTC, comments, and PNG text chunks</p>
              <button id="ie-choose-btn" class="btn btn-primary" type="button">Select Images</button>
            </div>
            <div id="ie-queue-wrap" class="pdf-queue-wrap" hidden>
              <div id="ie-list"></div>
            </div>
          </section>

          <aside class="controls-panel" aria-label="EXIF stripping options">
            <div class="control-group">
              <span class="control-label">Strip Method</span>
              <div class="mode-toggle" role="group" aria-label="Metadata stripping method">
                <button class="segmented-btn is-active" type="button" data-exif-mode="lossless">Lossless</button>
                <button class="segmented-btn" type="button" data-exif-mode="reencode">Re-encode</button>
              </div>
              <p id="ie-mode-note" class="control-note">Binary segment stripping removes EXIF/GPS/XMP/IPTC/Comment tags with zero recompression loss.</p>
            </div>
            <div class="export-actions">
              <button id="ie-run-btn" class="btn btn-primary btn-export" type="button" disabled>Strip &amp; Save</button>
              <button id="ie-clear-btn" class="btn btn-ghost btn-sm" type="button" disabled>Clear List</button>
            </div>
          </aside>
        </div>
      </div>

      <!-- Sub-tab 4: Offline AI Background Remover -->
      <div class="pdf-panel" data-lab-panel="bg" role="tabpanel" hidden>
        <div class="pdf-tool-grid">
          <section id="bg-stage" class="pdf-stage-card" aria-label="AI background remover stage">
            <input id="bg-file-input" type="file" accept=".png,.jpg,.jpeg,.webp,image/png,image/jpeg,image/webp" hidden>
            <div id="bg-toolbar" class="pdf-stage-toolbar" hidden>
              <span id="bg-file-name" class="pdf-stage-summary"></span>
              <span class="pdf-stage-summary">u2netp.onnx · Local WASM</span>
            </div>
            <div id="bg-drop-zone" class="drop-zone" role="button" tabindex="0" aria-label="Drop an image here to remove its background offline">
              <div class="drop-icon" aria-hidden="true">
                <svg viewBox="0 0 24 24" width="26" height="26" fill="none" stroke="currentColor" stroke-width="1.7" stroke-linecap="round" stroke-linejoin="round">
                  <path d="m12 3 1.9 4.6L18.5 9.5l-4.6 1.9L12 16l-1.9-4.6L5.5 9.5l4.6-1.9z"></path>
                  <path d="M19 15v4M17 17h4"></path>
                </svg>
              </div>
              <h2 class="drop-title">Drop an image to remove background</h2>
              <p class="drop-hint">100% offline U2-Net portrait &amp; object segmentation</p>
              <button id="bg-choose-btn" class="btn btn-primary" type="button">Choose Image</button>
              <div class="format-pills" aria-label="Supported input formats">
                <span class="format-pill">PNG</span>
                <span class="format-pill">JPG</span>
                <span class="format-pill">WebP</span>
              </div>
            </div>
            <div id="bg-stage-wrap" class="bg-stage-wrap" hidden>
              <div id="bg-compare-host" class="bg-compare-host" hidden>
                <canvas id="bg-after-canvas" class="bg-layer-after"></canvas>
                <canvas id="bg-before-canvas" class="bg-layer-before" hidden></canvas>
                <span id="bg-corner-before" class="bg-corner-label bg-corner-before" hidden>Before</span>
                <span id="bg-corner-after" class="bg-corner-label bg-corner-after" hidden>After</span>
                <div id="bg-split-line" class="bg-split-line" role="slider" aria-label="Before and after comparison slider" hidden>
                  <span class="bg-split-handle" aria-hidden="true">
                    <svg viewBox="0 0 24 24" width="14" height="14" fill="none" stroke="currentColor" stroke-width="2.2" stroke-linecap="round" stroke-linejoin="round">
                      <polyline points="9 18 3 12 9 6"></polyline>
                      <polyline points="15 6 21 12 15 18"></polyline>
                    </svg>
                  </span>
                </div>
              </div>
            </div>
          </section>

          <aside class="controls-panel" aria-label="Background remover controls">
            <div class="control-group">
              <span class="control-label">Offline AI Engine</span>
              <button id="bg-run-btn" class="btn btn-primary btn-export" type="button" disabled>
                <span id="bg-run-label">Remove Background</span>
              </button>
              <div id="bg-status-box" class="bg-status-box">
                <span id="bg-status-text">Idle (model loads on demand)</span>
              </div>
            </div>

            <div class="control-group">
              <span class="control-label">Backdrop</span>
              <div class="bg-backdrop-grid" role="group" aria-label="Backdrop color">
                <button class="matte-btn is-active" type="button" data-backdrop="transparent" disabled>
                  <span class="swatch bg-swatch-checker" aria-hidden="true"></span>
                  <span>Transparent</span>
                </button>
                <button class="matte-btn" type="button" data-backdrop="white" disabled>
                  <span class="swatch swatch-white" aria-hidden="true"></span>
                  <span>White</span>
                </button>
                <button class="matte-btn" type="button" data-backdrop="black" disabled>
                  <span class="swatch swatch-black" aria-hidden="true"></span>
                  <span>Black</span>
                </button>
                <button class="matte-btn" type="button" data-backdrop="custom" disabled>
                  <span class="swatch" aria-hidden="true"></span>
                  <span>Custom</span>
                </button>
              </div>
              <div id="bg-custom-color-wrap" class="color-picker-row" hidden>
                <label class="control-note" for="bg-custom-color-input">Pick color</label>
                <input id="bg-custom-color-input" class="color-picker-input" type="color" value="#1e293b">
              </div>
            </div>

            <div class="control-group">
              <div class="control-label-row">
                <span class="control-label">Edge Refine</span>
                <button id="bg-reset-refine" class="inline-link-btn" type="button" disabled>Reset</button>
              </div>
              <div class="control-label-row">
                <label class="control-note" for="bg-threshold-slider">Alpha Threshold</label>
                <span id="bg-threshold-value" class="control-value">110</span>
              </div>
              <input id="bg-threshold-slider" class="range-input" type="range" min="0" max="240" step="1" value="110" disabled>
              <div class="control-label-row">
                <label class="control-note" for="bg-smooth-slider">Smoothness</label>
                <span id="bg-smooth-value" class="control-value">24</span>
              </div>
              <input id="bg-smooth-slider" class="range-input" type="range" min="0" max="60" step="1" value="24" disabled>
              <p class="control-note">Live canvas refinement with zero model re-run.</p>
            </div>

            <div class="export-actions">
              <div class="mode-toggle" role="group" aria-label="Export format">
                <button class="segmented-btn is-active" type="button" data-bg-format="png" disabled>PNG</button>
                <button class="segmented-btn" type="button" data-bg-format="jpg" disabled>JPG</button>
              </div>
              <button id="bg-save-btn" class="btn btn-primary btn-export" type="button" disabled>Save Cutout</button>
              <button id="bg-close-btn" class="btn btn-ghost btn-sm" type="button" disabled>Close Image</button>
            </div>
          </aside>
        </div>
      </div>
    `;
  }

  // ========================================================================
  // Event Binding
  // ========================================================================

  function bindEvents() {
    refs.subTabBtns.forEach((btn) => {
      btn.addEventListener('click', () => switchSubTab(btn.dataset.labTab));
    });

    // --- Bulk ---
    const openBulk = async () => {
      const items = await pickImageRefs(true, refs.bulkFileInput);
      if (items.length > 0) {
        bulkState.lastSummary = null;
        bulkState.items.push(...items);
        renderBulkList();
        updateMemoryStatus();
      }
    };
    refs.bulkChooseBtn.addEventListener('click', (e) => { e.stopPropagation(); openBulk(); });
    refs.bulkAddMoreBtn.addEventListener('click', openBulk);
    refs.bulkDropZone.addEventListener('click', openBulk);
    bindDropZone(refs.bulkStage, (items) => {
      bulkState.lastSummary = null;
      bulkState.items.push(...items);
      renderBulkList();
      updateMemoryStatus();
    });
    refs.bulkLockBtn.addEventListener('click', () => {
      bulkState.lockAspect = !bulkState.lockAspect;
      refs.bulkLockBtn.classList.toggle('is-locked', bulkState.lockAspect);
      refs.bulkLockBtn.setAttribute('aria-pressed', bulkState.lockAspect ? 'true' : 'false');
    });
    refs.bulkFormatBtns.forEach((btn) => {
      btn.addEventListener('click', () => {
        bulkState.format = btn.dataset.bulkFormat;
        refs.bulkFormatBtns.forEach((b) => b.classList.toggle('is-active', b.dataset.bulkFormat === bulkState.format));
      });
    });
    refs.bulkQualitySlider.addEventListener('input', () => {
      bulkState.quality = Number(refs.bulkQualitySlider.value);
      refs.bulkQualityValue.textContent = bulkState.quality + '%';
    });
    refs.bulkRunBtn.addEventListener('click', runBulkBatch);
    refs.bulkClearBtn.addEventListener('click', clearBulkQueue);

    // --- Crop ---
    const openCrop = async () => {
      const items = await pickImageRefs(false, refs.cropFileInput);
      if (items[0]) {
        refs.cropStageWrap.hidden = false;
        await loadCropItem(items[0]);
      }
    };
    refs.cropChooseBtn.addEventListener('click', (e) => { e.stopPropagation(); openCrop(); });
    refs.cropDropZone.addEventListener('click', openCrop);
    bindDropZone(refs.cropStage, async (items) => {
      if (items[0]) {
        refs.cropStageWrap.hidden = false;
        await loadCropItem(items[0]);
      }
    });
    refs.cropCloseBtn.addEventListener('click', () => {
      releaseCropImage();
      refs.cropStageWrap.hidden = true;
    });
    refs.cropRatioBtns.forEach((btn) => {
      btn.addEventListener('click', () => {
        applyRatioPreset(btn.dataset.ratio);
        syncCropUI();
        if (hasCropImage()) updateCropBoxOverlay();
      });
    });
    refs.cropRotateBtn.addEventListener('click', () => {
      if (!hasCropImage()) return;
      cropState.rotation = (cropState.rotation + 90) % 360;
      applyRatioPreset(cropState.ratioId);
      syncCropUI();
      renderCropStage();
    });
    refs.cropFlipHBtn.addEventListener('click', () => {
      if (!hasCropImage()) return;
      cropState.flipH = !cropState.flipH;
      renderCropStage();
    });
    refs.cropFlipVBtn.addEventListener('click', () => {
      if (!hasCropImage()) return;
      cropState.flipV = !cropState.flipV;
      renderCropStage();
    });
    refs.cropFormatBtns.forEach((btn) => {
      btn.addEventListener('click', () => {
        cropState.format = btn.dataset.cropFormat;
        syncCropUI();
      });
    });
    refs.cropQualitySlider.addEventListener('input', () => {
      cropState.quality = Number(refs.cropQualitySlider.value);
      refs.cropQualityValue.textContent = cropState.quality + '%';
    });
    refs.cropExportBtn.addEventListener('click', exportCrop);

    // Crop box drag/resize pointer events
    refs.cropBox.addEventListener('pointerdown', (e) => {
      if (e.target.dataset && e.target.dataset.handle) return;
      startCropDrag(e, 'move');
    });
    refs.cropHandles.forEach((h) => {
      h.addEventListener('pointerdown', (e) => startCropDrag(e, h.dataset.handle));
    });
    window.addEventListener('pointermove', onCropPointerMove);
    window.addEventListener('pointerup', onCropPointerUp);
    window.addEventListener('pointercancel', onCropPointerUp);
    window.addEventListener('resize', () => {
      if (moduleActive && activeSubTab === 'crop' && hasCropImage()) {
        renderCropStage();
      }
    });

    // --- EXIF ---
    const openExif = async () => {
      const items = await pickImageRefs(true, refs.exifFileInput);
      if (items.length > 0) await addExifItems(items);
    };
    refs.exifChooseBtn.addEventListener('click', (e) => { e.stopPropagation(); openExif(); });
    refs.exifAddMoreBtn.addEventListener('click', openExif);
    refs.exifDropZone.addEventListener('click', openExif);
    bindDropZone(refs.exifStage, addExifItems);
    refs.exifModeBtns.forEach((btn) => {
      btn.addEventListener('click', () => {
        exifState.mode = btn.dataset.exifMode;
        renderExifList();
      });
    });
    refs.exifRunBtn.addEventListener('click', runExifStrip);
    refs.exifClearBtn.addEventListener('click', clearExifList);

    // --- BG Remover ---
    const openBg = async () => {
      const items = await pickImageRefs(false, refs.bgFileInput);
      if (items[0]) await loadBgItem(items[0]);
    };
    refs.bgChooseBtn.addEventListener('click', (e) => { e.stopPropagation(); openBg(); });
    refs.bgDropZone.addEventListener('click', openBg);
    bindDropZone(refs.bgStage, async (items) => {
      if (items[0]) await loadBgItem(items[0]);
    });
    refs.bgRunBtn.addEventListener('click', runBgRemoval);
    refs.bgSaveBtn.addEventListener('click', exportBgCutout);
    refs.bgCloseBtn.addEventListener('click', releaseBgResources);

    refs.bgBackdropBtns.forEach((btn) => {
      btn.addEventListener('click', () => {
        if (btn.disabled) return;
        bgState.backdrop = btn.dataset.backdrop;
        syncBgUI();
        scheduleBgRefine();
      });
    });
    refs.bgCustomColorInput.addEventListener('input', () => {
      bgState.customColor = refs.bgCustomColorInput.value;
      scheduleBgRefine();
    });
    refs.bgThresholdSlider.addEventListener('input', () => {
      bgState.threshold = Number(refs.bgThresholdSlider.value);
      refs.bgThresholdValue.textContent = String(bgState.threshold);
      scheduleBgRefine();
    });
    refs.bgSmoothSlider.addEventListener('input', () => {
      bgState.smoothness = Number(refs.bgSmoothSlider.value);
      refs.bgSmoothValue.textContent = String(bgState.smoothness);
      scheduleBgRefine();
    });
    refs.bgResetRefineBtn.addEventListener('click', () => {
      bgState.threshold = 110;
      bgState.smoothness = 24;
      syncBgUI();
      scheduleBgRefine();
    });
    refs.bgExportFormatBtns.forEach((btn) => {
      btn.addEventListener('click', () => {
        if (btn.disabled) return;
        bgState.exportFormat = btn.dataset.bgFormat;
        syncBgUI();
      });
    });

    // Split comparison slider pointer events
    refs.bgSplitLine.addEventListener('pointerdown', (e) => {
      if (!bgState.mask) return;
      e.preventDefault();
      bgState.draggingSplit = true;
      if (refs.bgSplitLine.setPointerCapture) {
        refs.bgSplitLine.setPointerCapture(e.pointerId);
      }
      updateSplitFromPointer(e.clientX);
    });
    window.addEventListener('pointermove', (e) => {
      if (bgState.draggingSplit) updateSplitFromPointer(e.clientX);
    });
    window.addEventListener('pointerup', () => {
      bgState.draggingSplit = false;
    });
    window.addEventListener('resize', () => {
      if (moduleActive && activeSubTab === 'bg' && hasBgImage()) {
        renderBgPreview();
      }
    });
  }

  // ========================================================================
  // Module Registration & Lifecycle
  // ========================================================================

  function mount(container, appShell) {
    shell = appShell;
    rootEl = container;
    rootEl.innerHTML = buildTemplate();

    refs = {
      subTabBtns: Array.from(rootEl.querySelectorAll('[data-lab-tab]')),
      subTabPanels: Array.from(rootEl.querySelectorAll('[data-lab-panel]')),
      // Bulk
      bulkStage: rootEl.querySelector('#ib-stage'),
      bulkFileInput: rootEl.querySelector('#ib-file-input'),
      bulkToolbar: rootEl.querySelector('#ib-toolbar'),
      bulkSummary: rootEl.querySelector('#ib-summary'),
      bulkAddMoreBtn: rootEl.querySelector('#ib-add-more'),
      bulkDropZone: rootEl.querySelector('#ib-drop-zone'),
      bulkChooseBtn: rootEl.querySelector('#ib-choose-btn'),
      bulkQueueWrap: rootEl.querySelector('#ib-queue-wrap'),
      bulkList: rootEl.querySelector('#ib-list'),
      bulkSummaryBanner: rootEl.querySelector('#ib-summary-banner'),
      bulkSummaryText: rootEl.querySelector('#ib-summary-text'),
      bulkSummaryTarget: rootEl.querySelector('#ib-summary-target'),
      bulkMaxW: rootEl.querySelector('#ib-max-w'),
      bulkMaxH: rootEl.querySelector('#ib-max-h'),
      bulkLockBtn: rootEl.querySelector('#ib-lock-btn'),
      bulkFormatBtns: Array.from(rootEl.querySelectorAll('[data-bulk-format]')),
      bulkQualitySlider: rootEl.querySelector('#ib-quality-slider'),
      bulkQualityValue: rootEl.querySelector('#ib-quality-value'),
      bulkProgressWrap: rootEl.querySelector('#ib-progress-wrap'),
      bulkProgressLabel: rootEl.querySelector('#ib-progress-label'),
      bulkProgress: rootEl.querySelector('#ib-progress'),
      bulkRunBtn: rootEl.querySelector('#ib-run-btn'),
      bulkClearBtn: rootEl.querySelector('#ib-clear-btn'),
      // Crop
      cropStage: rootEl.querySelector('#ic-stage'),
      cropFileInput: rootEl.querySelector('#ic-file-input'),
      cropToolbar: rootEl.querySelector('#ic-toolbar'),
      cropFileName: rootEl.querySelector('#ic-file-name'),
      cropOutputDims: rootEl.querySelector('#ic-output-dims'),
      cropDropZone: rootEl.querySelector('#ic-drop-zone'),
      cropChooseBtn: rootEl.querySelector('#ic-choose-btn'),
      cropStageWrap: rootEl.querySelector('#ic-stage-wrap'),
      cropCanvasHost: rootEl.querySelector('#ic-canvas-host'),
      cropCanvas: rootEl.querySelector('#ic-canvas'),
      cropBox: rootEl.querySelector('#ic-crop-box'),
      cropHandles: Array.from(rootEl.querySelectorAll('.crop-handle')),
      cropRatioBtns: Array.from(rootEl.querySelectorAll('[data-ratio]')),
      cropRotateBtn: rootEl.querySelector('#ic-rotate-btn'),
      cropFlipHBtn: rootEl.querySelector('#ic-fliph-btn'),
      cropFlipVBtn: rootEl.querySelector('#ic-flipv-btn'),
      cropFormatBtns: Array.from(rootEl.querySelectorAll('[data-crop-format]')),
      cropQualityGroup: rootEl.querySelector('#ic-quality-group'),
      cropQualitySlider: rootEl.querySelector('#ic-quality-slider'),
      cropQualityValue: rootEl.querySelector('#ic-quality-value'),
      cropExportBtn: rootEl.querySelector('#ic-export-btn'),
      cropCloseBtn: rootEl.querySelector('#ic-close-btn'),
      // EXIF
      exifStage: rootEl.querySelector('#ie-stage'),
      exifFileInput: rootEl.querySelector('#ie-file-input'),
      exifToolbar: rootEl.querySelector('#ie-toolbar'),
      exifSummary: rootEl.querySelector('#ie-summary'),
      exifAddMoreBtn: rootEl.querySelector('#ie-add-more'),
      exifDropZone: rootEl.querySelector('#ie-drop-zone'),
      exifChooseBtn: rootEl.querySelector('#ie-choose-btn'),
      exifQueueWrap: rootEl.querySelector('#ie-queue-wrap'),
      exifList: rootEl.querySelector('#ie-list'),
      exifModeBtns: Array.from(rootEl.querySelectorAll('[data-exif-mode]')),
      exifModeNote: rootEl.querySelector('#ie-mode-note'),
      exifRunBtn: rootEl.querySelector('#ie-run-btn'),
      exifClearBtn: rootEl.querySelector('#ie-clear-btn'),
      // BG Remover
      bgStage: rootEl.querySelector('#bg-stage'),
      bgFileInput: rootEl.querySelector('#bg-file-input'),
      bgToolbar: rootEl.querySelector('#bg-toolbar'),
      bgFileName: rootEl.querySelector('#bg-file-name'),
      bgDropZone: rootEl.querySelector('#bg-drop-zone'),
      bgChooseBtn: rootEl.querySelector('#bg-choose-btn'),
      bgStageWrap: rootEl.querySelector('#bg-stage-wrap'),
      bgCompareHost: rootEl.querySelector('#bg-compare-host'),
      bgAfterCanvas: rootEl.querySelector('#bg-after-canvas'),
      bgBeforeCanvas: rootEl.querySelector('#bg-before-canvas'),
      bgCornerBefore: rootEl.querySelector('#bg-corner-before'),
      bgCornerAfter: rootEl.querySelector('#bg-corner-after'),
      bgSplitLine: rootEl.querySelector('#bg-split-line'),
      bgRunBtn: rootEl.querySelector('#bg-run-btn'),
      bgRunLabel: rootEl.querySelector('#bg-run-label'),
      bgStatusBox: rootEl.querySelector('#bg-status-box'),
      bgStatusText: rootEl.querySelector('#bg-status-text'),
      bgBackdropBtns: Array.from(rootEl.querySelectorAll('[data-backdrop]')),
      bgCustomColorWrap: rootEl.querySelector('#bg-custom-color-wrap'),
      bgCustomColorInput: rootEl.querySelector('#bg-custom-color-input'),
      bgThresholdSlider: rootEl.querySelector('#bg-threshold-slider'),
      bgThresholdValue: rootEl.querySelector('#bg-threshold-value'),
      bgSmoothSlider: rootEl.querySelector('#bg-smooth-slider'),
      bgSmoothValue: rootEl.querySelector('#bg-smooth-value'),
      bgResetRefineBtn: rootEl.querySelector('#bg-reset-refine'),
      bgExportFormatBtns: Array.from(rootEl.querySelectorAll('[data-bg-format]')),
      bgSaveBtn: rootEl.querySelector('#bg-save-btn'),
      bgCloseBtn: rootEl.querySelector('#bg-close-btn')
    };

    bindEvents();
    renderBulkList();
    syncCropUI();
    renderExifList();
    syncBgUI();
    updateMemoryStatus();
  }

  function onActivate() {
    moduleActive = true;
    updateMemoryStatus();
    if (activeSubTab === 'crop' && hasCropImage()) {
      renderCropStage();
    }
  }

  function onDeactivate() {
    moduleActive = false;
    releaseAllResources();
    if (refs.cropStageWrap) refs.cropStageWrap.hidden = true;
  }

  function cleanup() {
    moduleActive = false;
    window.removeEventListener('pointermove', onCropPointerMove);
    window.removeEventListener('pointerup', onCropPointerUp);
    window.removeEventListener('pointercancel', onCropPointerUp);
    releaseAllResources();
  }

  window.AppShell.registerModule('image-lab', {
    mount,
    onActivate,
    onDeactivate,
    cleanup
  });
})();
