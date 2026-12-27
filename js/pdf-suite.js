/* ==========================================================================
   NeuKit - Phase 2: Offline PDF Suite
   Local libraries: pdf-lib.min.js (PDFLib) + pdf.min.js / pdf.worker.min.js
   Sub-tabs: Viewer, Merge, Split, Compress, PDF <-> Image
   Low-RAM: Single-page rendering, pdfDoc.destroy(), canvas reset, URL revoke.
   ========================================================================== */

(function () {
  'use strict';

  const A4_SHORT = 595.28;
  const A4_LONG = 841.89;
  const A4_MARGIN = 24;
  const MIN_ZOOM = 0.25;
  const MAX_ZOOM = 3.0;
  const ZOOM_STEP = 0.25;

  const IMG_EXTS = ['png', 'jpg', 'jpeg', 'webp'];
  const MIME_BY_EXT = {
    pdf: 'application/pdf',
    png: 'image/png',
    jpg: 'image/jpeg',
    jpeg: 'image/jpeg',
    webp: 'image/webp'
  };

  let shell = null;
  let rootEl = null;
  let activeSubTab = 'viewer';
  let moduleActive = false;
  let idCounter = 1;
  let busy = false;

  // Tracked Object URLs and offscreen canvases for immediate RAM cleanup
  const activeObjectUrls = new Set();
  const activeCanvases = new Set();

  // Per-tool isolated states
  const viewer = {
    pdfDoc: null,
    fileName: '',
    fileSize: 0,
    pageCount: 0,
    pageNum: 1,
    zoom: 1.0,
    fitMode: true,
    rotation: 0,
    renderTask: null,
    renderToken: 0
  };

  const mergeState = {
    items: [] // { id, name, bytes, size, pageCount }
  };

  const splitState = {
    file: null, // { name, baseName, bytes, size, pageCount }
    mode: 'range', // 'range' | 'all'
    rangeText: ''
  };

  const compressState = {
    file: null,        // { name, baseName, bytes, size, pageCount }
    mode: 'lossless',  // 'lossless' | 'raster'
    quality: 65,       // 40..85
    scale: 1.0,        // 0.75 | 1.0 | 1.25 | 1.5
    resultBytes: null, // Uint8Array after run
    resultSize: 0
  };

  const convertState = {
    direction: 'pdf2img', // 'pdf2img' | 'img2pdf'
    // PDF -> Image
    pdfFile: null,        // { name, baseName, bytes, size, pageCount }
    imgFormat: 'png',     // 'png' | 'jpg'
    imgQuality: 85,       // 40..95
    imgScale: 1.5,        // 1.0 | 1.5 | 2.0
    pageScope: 'all',     // 'all' | 'range'
    rangeText: '',
    // Image -> PDF
    images: [],           // { id, name, ext, bytes, size, width, height, thumbUrl }
    pageSizeMode: 'a4'    // 'a4' | 'original'
  };

  let refs = {};

  // ========================================================================
  // Shared Helpers (Memory, Canvas, Formatting, Dialogs, Ranges)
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
      // Ignore revoke error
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
      if (ctx) {
        ctx.clearRect(0, 0, canvas.width, canvas.height);
      }
      canvas.width = 0;
      canvas.height = 0;
    } finally {
      activeCanvases.delete(canvas);
    }
  }

  function updateMemoryStatus() {
    if (!shell) return;
    const docsOpen = viewer.pdfDoc ? 1 : 0;
    const buffers =
      mergeState.items.length +
      (splitState.file ? 1 : 0) +
      (compressState.file ? 1 : 0) +
      (convertState.pdfFile ? 1 : 0) +
      convertState.images.length +
      (compressState.resultBytes ? 1 : 0);

    if (docsOpen === 0 && buffers === 0 && activeObjectUrls.size === 0 && activeCanvases.size === 0) {
      shell.setMemoryStatus('Idle · 0 buffers');
    } else {
      const parts = [];
      if (docsOpen) parts.push(docsOpen + ' PDF view');
      if (buffers) parts.push(buffers + ' buf');
      if (activeObjectUrls.size) parts.push(activeObjectUrls.size + ' URL');
      shell.setMemoryStatus(parts.join(' · '));
    }
  }

  function formatBytes(bytes) {
    if (!Number.isFinite(bytes) || bytes <= 0) return '0 B';
    if (bytes < 1024) return bytes + ' B';
    const units = ['KB', 'MB', 'GB'];
    let value = bytes / 1024;
    let idx = 0;
    while (value >= 1024 && idx < units.length - 1) {
      value /= 1024;
      idx += 1;
    }
    return value.toFixed(value >= 100 ? 0 : value >= 10 ? 1 : 2) + ' ' + units[idx];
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
    if (dot <= 0) return { base: fileName || 'document', ext: '' };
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

  function padPage(num, total) {
    const width = Math.max(2, String(total).length);
    return String(num).padStart(width, '0');
  }

  /**
   * Parses custom page ranges like "1-3, 5, 7-9" into 1-based page numbers.
   */
  function parsePageRanges(raw, totalPages) {
    const text = String(raw || '').trim();
    if (!text) {
      return { pages: null, error: 'Enter at least one page or range (e.g. 1-3, 5).' };
    }
    const parts = text.split(',').map((p) => p.trim()).filter(Boolean);
    if (parts.length === 0) {
      return { pages: null, error: 'Enter at least one page or range (e.g. 1-3, 5).' };
    }
    const pages = [];
    for (let i = 0; i < parts.length; i += 1) {
      const token = parts[i];
      const match = token.match(/^(\d+)(?:\s*-\s*(\d+))?$/);
      if (!match) {
        return { pages: null, error: 'Invalid token "' + token + '". Use format like 1-3, 5, 7-9.' };
      }
      const start = Number(match[1]);
      const end = match[2] !== undefined ? Number(match[2]) : start;
      if (start < 1 || end < 1 || start > totalPages || end > totalPages) {
        return { pages: null, error: 'Page numbers must be between 1 and ' + totalPages + '.' };
      }
      if (end < start) {
        return { pages: null, error: 'Range "' + token + '" must go from smaller to larger.' };
      }
      for (let p = start; p <= end; p += 1) {
        pages.push(p);
      }
    }
    return { pages, error: '' };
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

  function setBusy(isBusy, label) {
    busy = isBusy;
    if (shell) {
      shell.setStatus(isBusy ? (label || 'Processing...') : 'Offline Ready', isBusy ? 'working' : 'ready');
    }
    syncActionButtons();
  }

  function syncActionButtons() {
    if (refs.mergeRunBtn) refs.mergeRunBtn.disabled = busy || mergeState.items.length < 2;
    if (refs.splitRunBtn) refs.splitRunBtn.disabled = busy || !splitState.file;
    if (refs.compressRunBtn) refs.compressRunBtn.disabled = busy || !compressState.file;
    if (refs.compressSaveBtn) refs.compressSaveBtn.disabled = busy || !compressState.resultBytes;
    if (refs.pdf2imgRunBtn) refs.pdf2imgRunBtn.disabled = busy || !convertState.pdfFile;
    if (refs.img2pdfRunBtn) refs.img2pdfRunBtn.disabled = busy || convertState.images.length === 0;
  }

  function isPdfFile(name, type) {
    const { ext } = splitFileName(name);
    return ext === 'pdf' || (type && type.toLowerCase() === 'application/pdf');
  }

  function isSupportedImageFile(name, type) {
    const { ext } = splitFileName(name);
    if (IMG_EXTS.includes(ext)) return true;
    if (type) {
      const lower = type.toLowerCase();
      return lower === 'image/png' || lower === 'image/jpeg' || lower === 'image/webp';
    }
    return false;
  }

  // Native file dialogs + browser fallback
  async function pickFiles({ title, extensions, multi, inputEl }) {
    if (shell.isNeutralino()) {
      const paths = await window.Neutralino.os.showOpenDialog(title, {
        multiSelections: Boolean(multi),
        filters: [{ name: title, extensions }]
      });
      if (!paths || paths.length === 0) return [];
      const results = [];
      for (let i = 0; i < paths.length; i += 1) {
        const filePath = paths[i];
        const name = getFileNameFromPath(filePath);
        const buffer = await window.Neutralino.filesystem.readBinaryFile(filePath);
        results.push({ name, bytes: new Uint8Array(buffer), size: buffer.byteLength });
      }
      return results;
    }

    return new Promise((resolve) => {
      if (!inputEl) {
        resolve([]);
        return;
      }
      inputEl.value = '';
      const onChange = async () => {
        const fileList = inputEl.files ? Array.from(inputEl.files) : [];
        const results = [];
        for (let i = 0; i < fileList.length; i += 1) {
          const f = fileList[i];
          const ab = await f.arrayBuffer();
          results.push({ name: f.name, bytes: new Uint8Array(ab), size: f.size });
        }
        resolve(results);
      };
      inputEl.addEventListener('change', onChange, { once: true });
      inputEl.click();
    });
  }

  async function saveBinaryFile(bytes, defaultName, filterName, ext) {
    const safeBytes = bytes instanceof Uint8Array ? bytes : new Uint8Array(bytes);
    const mime = MIME_BY_EXT[ext] || 'application/octet-stream';

    if (shell.isNeutralino()) {
      const chosenPath = await window.Neutralino.os.showSaveDialog('Save file', {
        defaultPath: defaultName,
        filters: [{ name: filterName, extensions: [ext] }]
      });
      if (!chosenPath) return { saved: false, label: '' };
      const finalPath = ensureExtension(chosenPath, ext);
      // Pass an exact sliced ArrayBuffer in case safeBytes is a view
      const outBuffer = safeBytes.byteOffset === 0 && safeBytes.byteLength === safeBytes.buffer.byteLength
        ? safeBytes.buffer
        : safeBytes.slice().buffer;
      await window.Neutralino.filesystem.writeBinaryFile(finalPath, outBuffer);
      return { saved: true, label: getFileNameFromPath(finalPath) };
    }

    // Browser download fallback
    const blob = new Blob([safeBytes], { type: mime });
    const url = createTrackedUrl(blob);
    const link = document.createElement('a');
    link.href = url;
    link.download = defaultName;
    link.hidden = true;
    document.body.appendChild(link);
    link.click();
    document.body.removeChild(link);
    setTimeout(() => revokeTrackedUrl(url), 0);
    return { saved: true, label: defaultName };
  }

  async function saveMultipleFiles(entries, folderTitle) {
    if (entries.length === 0) return { savedCount: 0, targetLabel: '' };

    if (shell.isNeutralino()) {
      const folderPath = await window.Neutralino.os.showFolderDialog(folderTitle);
      if (!folderPath) return { savedCount: 0, targetLabel: '' };
      for (let i = 0; i < entries.length; i += 1) {
        const item = entries[i];
        const fullPath = joinPath(folderPath, item.name);
        const buf = item.bytes.byteOffset === 0 && item.bytes.byteLength === item.bytes.buffer.byteLength
          ? item.bytes.buffer
          : item.bytes.slice().buffer;
        await window.Neutralino.filesystem.writeBinaryFile(fullPath, buf);
      }
      return { savedCount: entries.length, targetLabel: getFileNameFromPath(folderPath) };
    }

    // Browser download fallback with staggered micro-delay so browsers don't drop files
    for (let i = 0; i < entries.length; i += 1) {
      const item = entries[i];
      const { ext } = splitFileName(item.name);
      const blob = new Blob([item.bytes], { type: MIME_BY_EXT[ext] || 'application/octet-stream' });
      const url = createTrackedUrl(blob);
      const link = document.createElement('a');
      link.href = url;
      link.download = item.name;
      link.hidden = true;
      document.body.appendChild(link);
      link.click();
      document.body.removeChild(link);
      setTimeout(() => revokeTrackedUrl(url), 150);
      if (i < entries.length - 1) {
        await new Promise((r) => setTimeout(r, 120));
      }
    }
    return { savedCount: entries.length, targetLabel: 'Downloads' };
  }

  async function getPdfPageCount(bytes) {
    const doc = await window.PDFLib.PDFDocument.load(bytes, { ignoreEncryption: false });
    return doc.getPageCount();
  }

  async function openPdfJsDocument(bytes) {
    // Always pass a copied Uint8Array so PDF.js worker transfer doesn't detach caller's buffer
    const copy = bytes.slice();
    const loadingTask = window.pdfjsLib.getDocument({ data: copy });
    return loadingTask.promise;
  }

  async function decodeImageDimensions(blob) {
    if (typeof window.createImageBitmap === 'function') {
      try {
        const bm = await window.createImageBitmap(blob);
        const dims = { width: bm.width, height: bm.height };
        bm.close();
        return dims;
      } catch (_) {
        // Fallback below
      }
    }
    const url = createTrackedUrl(blob);
    try {
      const img = new Image();
      await new Promise((resolve, reject) => {
        img.addEventListener('load', () => resolve(), { once: true });
        img.addEventListener('error', () => reject(new Error('Could not decode image.')), { once: true });
        img.src = url;
      });
      return { width: img.naturalWidth, height: img.naturalHeight };
    } finally {
      revokeTrackedUrl(url);
    }
  }

  async function convertImageBytesToPng(bytes, mime) {
    const blob = new Blob([bytes], { type: mime });
    let drawable = null;
    let width = 0;
    let height = 0;
    let tempUrl = null;
    let canvas = null;
    try {
      if (typeof window.createImageBitmap === 'function') {
        drawable = await window.createImageBitmap(blob);
        width = drawable.width;
        height = drawable.height;
      } else {
        tempUrl = createTrackedUrl(blob);
        const img = new Image();
        await new Promise((resolve, reject) => {
          img.addEventListener('load', () => resolve(), { once: true });
          img.addEventListener('error', () => reject(new Error('Failed to decode WebP image.')), { once: true });
          img.src = tempUrl;
        });
        drawable = img;
        width = img.naturalWidth;
        height = img.naturalHeight;
      }
      canvas = createOffscreenCanvas(width, height);
      const ctx = canvas.getContext('2d');
      ctx.drawImage(drawable, 0, 0, width, height);
      const pngBlob = await canvasToBlob(canvas, 'image/png');
      return new Uint8Array(await pngBlob.arrayBuffer());
    } finally {
      clearCanvas(canvas);
      if (drawable && typeof drawable.close === 'function') {
        drawable.close();
      }
      if (tempUrl) revokeTrackedUrl(tempUrl);
    }
  }

  // ========================================================================
  // Cleanup Routines
  // ========================================================================

  async function closeViewerDoc() {
    viewer.renderToken += 1;
    if (viewer.renderTask) {
      try {
        viewer.renderTask.cancel();
      } catch (_) {
        // Ignore cancel errors
      }
      viewer.renderTask = null;
    }
    if (refs.viewerCanvas) {
      clearCanvas(refs.viewerCanvas);
    }
    if (viewer.pdfDoc) {
      const doc = viewer.pdfDoc;
      viewer.pdfDoc = null;
      try {
        await doc.destroy();
      } catch (_) {
        // Ignore destroy errors
      }
    }
    viewer.fileName = '';
    viewer.fileSize = 0;
    viewer.pageCount = 0;
    viewer.pageNum = 1;
    viewer.rotation = 0;
    viewer.zoom = 1.0;
    viewer.fitMode = true;
    syncViewerUI();
    updateMemoryStatus();
  }

  function clearMergeItems() {
    mergeState.items = [];
    renderMergeList();
    updateMemoryStatus();
  }

  function clearSplitFile() {
    splitState.file = null;
    splitState.rangeText = '';
    if (refs.splitRangeInput) refs.splitRangeInput.value = '';
    syncSplitUI();
    updateMemoryStatus();
  }

  function clearCompressState() {
    compressState.file = null;
    compressState.resultBytes = null;
    compressState.resultSize = 0;
    syncCompressUI();
    updateMemoryStatus();
  }

  function clearConvertPdfFile() {
    convertState.pdfFile = null;
    convertState.rangeText = '';
    if (refs.pdf2imgRangeInput) refs.pdf2imgRangeInput.value = '';
    syncConvertUI();
    updateMemoryStatus();
  }

  function clearConvertImages() {
    convertState.images.forEach((img) => revokeTrackedUrl(img.thumbUrl));
    convertState.images = [];
    renderImageQueue();
    syncConvertUI();
    updateMemoryStatus();
  }

  function releaseAllResources() {
    // Destroy PDF.js viewer doc and reset canvas
    closeViewerDoc();

    // Drop binary buffers and Object URLs across all sub-tabs
    mergeState.items = [];
    splitState.file = null;
    compressState.file = null;
    compressState.resultBytes = null;
    compressState.resultSize = 0;
    convertState.pdfFile = null;
    convertState.images.forEach((img) => revokeTrackedUrl(img.thumbUrl));
    convertState.images = [];

    Array.from(activeCanvases).forEach((c) => clearCanvas(c));
    Array.from(activeObjectUrls).forEach((u) => {
      try {
        URL.revokeObjectURL(u);
      } catch (_) {
        // Ignore
      }
      activeObjectUrls.delete(u);
    });

    if (refs.mergeList) renderMergeList();
    if (refs.splitFileInput) syncSplitUI();
    if (refs.compressFileInput) syncCompressUI();
    if (refs.imgQueueList) renderImageQueue();
    if (refs.pdf2imgRunBtn) syncConvertUI();
    updateMemoryStatus();
  }

  // ========================================================================
  // 1. Viewer (Single-Page PDF.js Renderer)
  // ========================================================================

  async function loadViewerFile(fileEntry) {
    if (!isPdfFile(fileEntry.name)) {
      shell.toast('Please select a valid PDF file.', 'warning');
      return;
    }
    shell.setStatus('Opening PDF...', 'working');
    try {
      await closeViewerDoc();
      const doc = await openPdfJsDocument(fileEntry.bytes);
      viewer.pdfDoc = doc;
      viewer.fileName = fileEntry.name;
      viewer.fileSize = fileEntry.size;
      viewer.pageCount = doc.numPages;
      viewer.pageNum = 1;
      viewer.rotation = 0;
      viewer.fitMode = true;
      syncViewerUI();
      await renderActiveViewerPage();
      shell.setStatus('Offline Ready', 'ready');
    } catch (err) {
      console.error(err);
      await closeViewerDoc();
      shell.setStatus('Failed to open PDF', 'error', 3500);
      shell.toast('Could not open PDF: ' + (err.message || 'Invalid or encrypted file.'), 'error');
    }
  }

  async function renderActiveViewerPage() {
    if (!viewer.pdfDoc || !refs.viewerCanvas) return;

    const token = ++viewer.renderToken;
    if (viewer.renderTask) {
      try {
        viewer.renderTask.cancel();
      } catch (_) {
        // Ignore
      }
      viewer.renderTask = null;
    }

    try {
      const page = await viewer.pdfDoc.getPage(viewer.pageNum);
      if (token !== viewer.renderToken || !viewer.pdfDoc) return;

      const totalRotation = (page.rotate + viewer.rotation) % 360;
      const baseViewport = page.getViewport({ scale: 1, rotation: totalRotation });

      if (viewer.fitMode && refs.viewerStage) {
        const availableW = Math.max(200, refs.viewerStage.clientWidth - 44);
        const fitScale = availableW / baseViewport.width;
        viewer.zoom = Math.min(MAX_ZOOM, Math.max(MIN_ZOOM, Math.round(fitScale * 100) / 100));
      }

      // Cap pixel ratio at 2 to avoid huge canvases on 4GB RAM systems
      const dpr = Math.min(window.devicePixelRatio || 1, 2);
      const viewport = page.getViewport({ scale: viewer.zoom, rotation: totalRotation });
      const canvas = refs.viewerCanvas;
      const ctx = canvas.getContext('2d', { alpha: false });

      canvas.width = Math.max(1, Math.floor(viewport.width * dpr));
      canvas.height = Math.max(1, Math.floor(viewport.height * dpr));
      canvas.style.width = Math.floor(viewport.width) + 'px';
      canvas.style.height = Math.floor(viewport.height) + 'px';

      ctx.setTransform(dpr, 0, 0, dpr, 0, 0);
      ctx.fillStyle = '#ffffff';
      ctx.fillRect(0, 0, viewport.width, viewport.height);

      const task = page.render({ canvasContext: ctx, viewport });
      viewer.renderTask = task;
      await task.promise;
      if (token !== viewer.renderToken) return;
      viewer.renderTask = null;

      if (typeof page.cleanup === 'function') {
        page.cleanup();
      }

      syncViewerUI();
      updateMemoryStatus();
    } catch (err) {
      if (err && err.name === 'RenderingCancelledException') return;
      console.error(err);
      shell.toast('Failed to render page ' + viewer.pageNum + '.', 'error');
    }
  }

  function syncViewerUI() {
    const loaded = Boolean(viewer.pdfDoc);
    refs.viewerDropZone.hidden = loaded;
    refs.viewerCanvas.hidden = !loaded;
    refs.viewerHint.hidden = !loaded;
    refs.viewerFileName.textContent = loaded ? viewer.fileName : 'No PDF loaded';
    refs.viewerPageTotal.textContent = loaded ? '/ ' + viewer.pageCount : '/ 0';
    refs.viewerPageInput.value = loaded ? String(viewer.pageNum) : '';
    refs.viewerPageInput.disabled = !loaded;
    refs.viewerPrevBtn.disabled = !loaded || viewer.pageNum <= 1;
    refs.viewerNextBtn.disabled = !loaded || viewer.pageNum >= viewer.pageCount;
    refs.viewerZoomOutBtn.disabled = !loaded || viewer.zoom <= MIN_ZOOM;
    refs.viewerZoomInBtn.disabled = !loaded || viewer.zoom >= MAX_ZOOM;
    refs.viewerZoomFitBtn.disabled = !loaded;
    refs.viewerRotateBtn.disabled = !loaded;
    refs.viewerCloseBtn.disabled = !loaded;
    refs.viewerZoomReadout.textContent = Math.round(viewer.zoom * 100) + '%';
    refs.viewerMeta.textContent = loaded
      ? formatBytes(viewer.fileSize) + ' · Rotation ' + viewer.rotation + ' deg'
      : '';
  }

  // ========================================================================
  // 2. Merge
  // ========================================================================

  async function addMergeFiles(fileEntries) {
    let added = 0;
    for (let i = 0; i < fileEntries.length; i += 1) {
      const entry = fileEntries[i];
      if (!isPdfFile(entry.name)) {
        shell.toast('Skipped non-PDF file: ' + entry.name, 'warning');
        continue;
      }
      try {
        const pageCount = await getPdfPageCount(entry.bytes);
        mergeState.items.push({
          id: nextId(),
          name: entry.name,
          bytes: entry.bytes,
          size: entry.size,
          pageCount
        });
        added += 1;
      } catch (err) {
        shell.toast('Could not read ' + entry.name + ' (encrypted or invalid).', 'error');
      }
    }
    if (added > 0) {
      renderMergeList();
      updateMemoryStatus();
    }
  }

  function renderMergeList() {
    const items = mergeState.items;
    refs.mergeDropZone.hidden = items.length > 0;
    refs.mergeQueueWrap.hidden = items.length === 0;
    refs.mergeToolbar.hidden = items.length === 0;
    refs.mergeClearBtn.disabled = items.length === 0;

    const totalPages = items.reduce((sum, item) => sum + item.pageCount, 0);
    const totalBytes = items.reduce((sum, item) => sum + item.size, 0);
    refs.mergeSummary.textContent =
      items.length + ' file' + (items.length === 1 ? '' : 's') +
      ' · ' + totalPages + ' page' + (totalPages === 1 ? '' : 's') +
      ' · ' + formatBytes(totalBytes);

    refs.mergeList.innerHTML = '';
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
      metaEl.textContent = item.pageCount + ' page' + (item.pageCount === 1 ? '' : 's') + ' · ' + formatBytes(item.size);
      info.appendChild(nameEl);
      info.appendChild(metaEl);

      const actions = document.createElement('div');
      actions.className = 'queue-actions';

      const upBtn = makeIconBtn('Move up', 'up', 'icon-btn icon-btn-sm');
      upBtn.disabled = index === 0;
      upBtn.addEventListener('click', () => {
        if (index === 0) return;
        const temp = mergeState.items[index - 1];
        mergeState.items[index - 1] = mergeState.items[index];
        mergeState.items[index] = temp;
        renderMergeList();
      });

      const downBtn = makeIconBtn('Move down', 'down', 'icon-btn icon-btn-sm');
      downBtn.disabled = index === items.length - 1;
      downBtn.addEventListener('click', () => {
        if (index >= mergeState.items.length - 1) return;
        const temp = mergeState.items[index + 1];
        mergeState.items[index + 1] = mergeState.items[index];
        mergeState.items[index] = temp;
        renderMergeList();
      });

      const delBtn = makeIconBtn('Remove', 'close', 'icon-btn icon-btn-sm icon-btn-danger');
      delBtn.addEventListener('click', () => {
        mergeState.items.splice(index, 1);
        renderMergeList();
        updateMemoryStatus();
      });

      actions.appendChild(upBtn);
      actions.appendChild(downBtn);
      actions.appendChild(delBtn);

      row.appendChild(idxEl);
      row.appendChild(info);
      row.appendChild(actions);
      refs.mergeList.appendChild(row);
    });

    syncActionButtons();
  }

  async function runMerge() {
    if (mergeState.items.length < 2 || busy) return;
    setBusy(true, 'Merging PDFs...');
    let outBytes = null;
    try {
      const mergedPdf = await window.PDFLib.PDFDocument.create();
      for (let i = 0; i < mergeState.items.length; i += 1) {
        const item = mergeState.items[i];
        const srcDoc = await window.PDFLib.PDFDocument.load(item.bytes, { ignoreEncryption: false });
        const copied = await mergedPdf.copyPages(srcDoc, srcDoc.getPageIndices());
        copied.forEach((p) => mergedPdf.addPage(p));
      }
      outBytes = await mergedPdf.save({ useObjectStreams: true });
      const res = await saveBinaryFile(outBytes, 'merged.pdf', 'PDF Document', 'pdf');
      if (res.saved) {
        shell.toast('Saved ' + res.label + ' (' + formatBytes(outBytes.byteLength) + ').', 'success');
        clearMergeItems();
      }
    } catch (err) {
      console.error(err);
      shell.toast('Merge failed: ' + (err.message || 'Unknown error'), 'error');
    } finally {
      outBytes = null;
      setBusy(false);
    }
  }

  // ========================================================================
  // 3. Split
  // ========================================================================

  async function loadSplitFile(fileEntry) {
    if (!isPdfFile(fileEntry.name)) {
      shell.toast('Please select a PDF file.', 'warning');
      return;
    }
    try {
      const pageCount = await getPdfPageCount(fileEntry.bytes);
      const { base } = splitFileName(fileEntry.name);
      splitState.file = { name: fileEntry.name, baseName: base, bytes: fileEntry.bytes, size: fileEntry.size, pageCount };
      refs.splitError.hidden = true;
      syncSplitUI();
      updateMemoryStatus();
    } catch (err) {
      shell.toast('Could not read PDF (invalid or encrypted).', 'error');
    }
  }

  function syncSplitUI() {
    const f = splitState.file;
    refs.splitDropZone.hidden = Boolean(f);
    refs.splitDocHero.hidden = !f;
    refs.splitClearBtn.disabled = !f;

    refs.splitModeBtns.forEach((b) => b.classList.toggle('is-active', b.dataset.splitMode === splitState.mode));
    const isRange = splitState.mode === 'range';
    refs.splitRangeGroup.hidden = !isRange;
    refs.splitAllNote.hidden = isRange;
    refs.splitRunLabel.textContent = isRange ? 'Extract & Save PDF' : 'Split All Pages';

    if (f) {
      refs.splitDocName.textContent = f.name;
      refs.splitDocPages.textContent = f.pageCount + ' page' + (f.pageCount === 1 ? '' : 's');
      refs.splitDocSize.textContent = formatBytes(f.size);
      refs.splitRangeInput.placeholder = 'e.g. 1-' + Math.min(3, f.pageCount) + (f.pageCount >= 5 ? ', 5' : '');
    }
    syncActionButtons();
  }

  async function runSplit() {
    const f = splitState.file;
    if (!f || busy) return;

    refs.splitError.hidden = true;
    setBusy(true, 'Splitting PDF...');

    try {
      const srcDoc = await window.PDFLib.PDFDocument.load(f.bytes, { ignoreEncryption: false });

      if (splitState.mode === 'range') {
        const parsed = parsePageRanges(refs.splitRangeInput.value, f.pageCount);
        if (parsed.error) {
          refs.splitError.textContent = parsed.error;
          refs.splitError.hidden = false;
          return;
        }
        const outDoc = await window.PDFLib.PDFDocument.create();
        const indices = parsed.pages.map((p) => p - 1);
        const copied = await outDoc.copyPages(srcDoc, indices);
        copied.forEach((p) => outDoc.addPage(p));
        const outBytes = await outDoc.save({ useObjectStreams: true });
        const res = await saveBinaryFile(outBytes, f.baseName + '-split.pdf', 'PDF Document', 'pdf');
        if (res.saved) {
          shell.toast('Extracted ' + parsed.pages.length + ' page(s) to ' + res.label + '.', 'success');
        }
      } else {
        const entries = [];
        for (let i = 0; i < f.pageCount; i += 1) {
          const singleDoc = await window.PDFLib.PDFDocument.create();
          const [page] = await singleDoc.copyPages(srcDoc, [i]);
          singleDoc.addPage(page);
          const pageBytes = await singleDoc.save({ useObjectStreams: true });
          entries.push({
            name: f.baseName + '-page-' + padPage(i + 1, f.pageCount) + '.pdf',
            bytes: pageBytes
          });
        }
        const saved = await saveMultipleFiles(entries, 'Choose folder for split PDFs');
        if (saved.savedCount > 0) {
          shell.toast('Saved ' + saved.savedCount + ' PDFs to ' + saved.targetLabel + '.', 'success');
        }
      }
    } catch (err) {
      console.error(err);
      shell.toast('Split failed: ' + (err.message || 'Unknown error'), 'error');
    } finally {
      setBusy(false);
    }
  }

  // ========================================================================
  // 4. Compress (Lossless + Strong Rasterize)
  // ========================================================================

  async function loadCompressFile(fileEntry) {
    if (!isPdfFile(fileEntry.name)) {
      shell.toast('Please select a PDF file.', 'warning');
      return;
    }
    try {
      const pageCount = await getPdfPageCount(fileEntry.bytes);
      const { base } = splitFileName(fileEntry.name);
      compressState.file = { name: fileEntry.name, baseName: base, bytes: fileEntry.bytes, size: fileEntry.size, pageCount };
      compressState.resultBytes = null;
      compressState.resultSize = 0;
      syncCompressUI();
      updateMemoryStatus();
    } catch (err) {
      shell.toast('Could not read PDF (invalid or encrypted).', 'error');
    }
  }

  function stripPdfMetadata(pdfDoc) {
    pdfDoc.setTitle('');
    pdfDoc.setAuthor('');
    pdfDoc.setSubject('');
    pdfDoc.setKeywords([]);
    pdfDoc.setProducer('');
    pdfDoc.setCreator('');
  }

  function syncCompressUI() {
    const f = compressState.file;
    refs.compressDropZone.hidden = Boolean(f);
    refs.compressDocHero.hidden = !f;
    refs.compressClearBtn.disabled = !f;

    const isRaster = compressState.mode === 'raster';
    refs.compressModeBtns.forEach((b) => b.classList.toggle('is-active', b.dataset.compressMode === compressState.mode));
    refs.compressRasterGroup.hidden = !isRaster;
    refs.compressLosslessNote.hidden = isRaster;
    refs.compressQualityValue.textContent = compressState.quality + '%';
    refs.compressQualitySlider.value = String(compressState.quality);
    refs.compressScaleSelect.value = String(compressState.scale);

    if (f) {
      refs.compressDocName.textContent = f.name;
      refs.compressDocPages.textContent = f.pageCount + ' page' + (f.pageCount === 1 ? '' : 's');
      refs.compressDocSize.textContent = formatBytes(f.size);
    }

    const hasResult = Boolean(compressState.resultBytes && f);
    refs.compressResultStrip.hidden = !hasResult;
    refs.compressSaveBtn.hidden = !hasResult;
    if (hasResult) {
      refs.compressBeforeSize.textContent = formatBytes(f.size);
      refs.compressAfterSize.textContent = formatBytes(compressState.resultSize);
      const pct = ((compressState.resultSize - f.size) / f.size) * 100;
      refs.compressDeltaBadge.textContent = formatDeltaText(f.size, compressState.resultSize);
      refs.compressDeltaBadge.className = 'delta-badge ' + (pct < -0.5 ? 'is-smaller' : pct > 0.5 ? 'is-larger' : 'is-neutral');
    }

    syncActionButtons();
  }

  async function runCompress() {
    const f = compressState.file;
    if (!f || busy) return;

    compressState.resultBytes = null;
    compressState.resultSize = 0;
    syncCompressUI();
    setBusy(true, 'Compressing PDF...');

    refs.compressProgressWrap.hidden = false;
    refs.compressProgress.value = 0;
    refs.compressProgressLabel.textContent = 'Preparing...';

    let pdfJsDoc = null;
    let offCanvas = null;

    try {
      let outBytes = null;

      if (compressState.mode === 'lossless') {
        refs.compressProgressLabel.textContent = 'Stripping metadata & compressing streams...';
        refs.compressProgress.value = 45;
        const doc = await window.PDFLib.PDFDocument.load(f.bytes, { ignoreEncryption: false });
        stripPdfMetadata(doc);
        outBytes = await doc.save({ useObjectStreams: true, addDefaultPage: false, updateFieldAppearances: false });
        refs.compressProgress.value = 100;
      } else {
        pdfJsDoc = await openPdfJsDocument(f.bytes);
        const outDoc = await window.PDFLib.PDFDocument.create();
        stripPdfMetadata(outDoc);
        const jpegQuality = Math.min(0.85, Math.max(0.4, compressState.quality / 100));
        const renderScale = compressState.scale;

        for (let i = 1; i <= pdfJsDoc.numPages; i += 1) {
          refs.compressProgressLabel.textContent = 'Rasterizing page ' + i + ' / ' + pdfJsDoc.numPages + '...';
          refs.compressProgress.value = Math.round(((i - 1) / pdfJsDoc.numPages) * 90);

          const page = await pdfJsDoc.getPage(i);
          const origVp = page.getViewport({ scale: 1 });
          const renderVp = page.getViewport({ scale: renderScale });

          offCanvas = createOffscreenCanvas(renderVp.width, renderVp.height);
          const ctx = offCanvas.getContext('2d', { alpha: false });
          ctx.fillStyle = '#ffffff';
          ctx.fillRect(0, 0, renderVp.width, renderVp.height);
          await page.render({ canvasContext: ctx, viewport: renderVp }).promise;

          const jpgBlob = await canvasToBlob(offCanvas, 'image/jpeg', jpegQuality);
          clearCanvas(offCanvas);
          offCanvas = null;

          if (typeof page.cleanup === 'function') page.cleanup();

          const jpgBytes = new Uint8Array(await jpgBlob.arrayBuffer());
          const jpgImage = await outDoc.embedJpg(jpgBytes);
          const outPage = outDoc.addPage([origVp.width, origVp.height]);
          outPage.drawImage(jpgImage, { x: 0, y: 0, width: origVp.width, height: origVp.height });
        }

        refs.compressProgressLabel.textContent = 'Saving compressed PDF...';
        refs.compressProgress.value = 95;
        outBytes = await outDoc.save({ useObjectStreams: true });
        refs.compressProgress.value = 100;
      }

      compressState.resultBytes = outBytes;
      compressState.resultSize = outBytes.byteLength;
      syncCompressUI();
      updateMemoryStatus();

      const delta = formatDeltaText(f.size, outBytes.byteLength);
      shell.toast('Compression complete: ' + formatBytes(outBytes.byteLength) + ' (' + delta + ').', 'success');
    } catch (err) {
      console.error(err);
      shell.toast('Compression failed: ' + (err.message || 'Unknown error'), 'error');
    } finally {
      clearCanvas(offCanvas);
      if (pdfJsDoc) {
        try {
          await pdfJsDoc.destroy();
        } catch (_) {
          // Ignore
        }
      }
      refs.compressProgressWrap.hidden = true;
      setBusy(false);
    }
  }

  async function saveCompressedPdf() {
    if (!compressState.resultBytes || !compressState.file) return;
    const defaultName = compressState.file.baseName + '-compressed.pdf';
    const res = await saveBinaryFile(compressState.resultBytes, defaultName, 'PDF Document', 'pdf');
    if (res.saved) {
      shell.toast('Saved ' + res.label + '. Buffer released.', 'success');
      compressState.resultBytes = null;
      compressState.resultSize = 0;
      syncCompressUI();
      updateMemoryStatus();
    }
  }

  // ========================================================================
  // 5. PDF <-> Image
  // ========================================================================

  async function loadConvertPdfFile(fileEntry) {
    if (!isPdfFile(fileEntry.name)) {
      shell.toast('Please select a PDF file.', 'warning');
      return;
    }
    try {
      const pageCount = await getPdfPageCount(fileEntry.bytes);
      const { base } = splitFileName(fileEntry.name);
      convertState.pdfFile = { name: fileEntry.name, baseName: base, bytes: fileEntry.bytes, size: fileEntry.size, pageCount };
      refs.pdf2imgError.hidden = true;
      syncConvertUI();
      updateMemoryStatus();
    } catch (err) {
      shell.toast('Could not read PDF (invalid or encrypted).', 'error');
    }
  }

  async function addConvertImages(fileEntries) {
    let added = 0;
    for (let i = 0; i < fileEntries.length; i += 1) {
      const entry = fileEntries[i];
      if (!isSupportedImageFile(entry.name)) {
        shell.toast('Skipped unsupported image: ' + entry.name + ' (use PNG, JPG, WebP).', 'warning');
        continue;
      }
      const { ext } = splitFileName(entry.name);
      const normalizedExt = ext === 'jpeg' ? 'jpg' : ext || 'png';
      const blob = new Blob([entry.bytes], { type: MIME_BY_EXT[normalizedExt] || 'image/png' });
      try {
        const dims = await decodeImageDimensions(blob);
        const thumbUrl = createTrackedUrl(blob);
        convertState.images.push({
          id: nextId(),
          name: entry.name,
          ext: normalizedExt,
          bytes: entry.bytes,
          size: entry.size,
          width: dims.width,
          height: dims.height,
          thumbUrl
        });
        added += 1;
      } catch (err) {
        shell.toast('Could not decode image: ' + entry.name, 'error');
      }
    }
    if (added > 0) {
      renderImageQueue();
      syncConvertUI();
      updateMemoryStatus();
    }
  }

  function renderImageQueue() {
    const imgs = convertState.images;
    refs.imgDropZone.hidden = imgs.length > 0;
    refs.imgQueueWrap.hidden = imgs.length === 0;
    refs.imgToolbar.hidden = imgs.length === 0;
    refs.imgClearBtn.disabled = imgs.length === 0;

    const totalBytes = imgs.reduce((sum, item) => sum + item.size, 0);
    refs.imgSummary.textContent = imgs.length + ' image' + (imgs.length === 1 ? '' : 's') + ' · ' + formatBytes(totalBytes);

    refs.imgQueueList.innerHTML = '';
    imgs.forEach((item, index) => {
      const row = document.createElement('div');
      row.className = 'pdf-queue-item';

      const thumb = document.createElement('img');
      thumb.className = 'queue-thumb';
      thumb.src = item.thumbUrl;
      thumb.alt = '';

      const info = document.createElement('div');
      info.className = 'queue-info';
      const nameEl = document.createElement('div');
      nameEl.className = 'queue-name';
      nameEl.textContent = item.name;
      const metaEl = document.createElement('div');
      metaEl.className = 'queue-meta';
      metaEl.textContent = item.ext.toUpperCase() + ' · ' + item.width + 'x' + item.height + ' · ' + formatBytes(item.size);
      info.appendChild(nameEl);
      info.appendChild(metaEl);

      const actions = document.createElement('div');
      actions.className = 'queue-actions';

      const upBtn = makeIconBtn('Move up', 'up', 'icon-btn icon-btn-sm');
      upBtn.disabled = index === 0;
      upBtn.addEventListener('click', () => {
        if (index === 0) return;
        const temp = convertState.images[index - 1];
        convertState.images[index - 1] = convertState.images[index];
        convertState.images[index] = temp;
        renderImageQueue();
      });

      const downBtn = makeIconBtn('Move down', 'down', 'icon-btn icon-btn-sm');
      downBtn.disabled = index === imgs.length - 1;
      downBtn.addEventListener('click', () => {
        if (index >= convertState.images.length - 1) return;
        const temp = convertState.images[index + 1];
        convertState.images[index + 1] = convertState.images[index];
        convertState.images[index] = temp;
        renderImageQueue();
      });

      const delBtn = makeIconBtn('Remove', 'close', 'icon-btn icon-btn-sm icon-btn-danger');
      delBtn.addEventListener('click', () => {
        const [removed] = convertState.images.splice(index, 1);
        if (removed) revokeTrackedUrl(removed.thumbUrl);
        renderImageQueue();
        syncConvertUI();
        updateMemoryStatus();
      });

      actions.appendChild(upBtn);
      actions.appendChild(downBtn);
      actions.appendChild(delBtn);

      row.appendChild(thumb);
      row.appendChild(info);
      row.appendChild(actions);
      refs.imgQueueList.appendChild(row);
    });
  }

  function syncConvertUI() {
    const isPdfToImg = convertState.direction === 'pdf2img';
    refs.convertDirBtns.forEach((b) => b.classList.toggle('is-active', b.dataset.direction === convertState.direction));
    refs.pdf2imgView.hidden = !isPdfToImg;
    refs.img2pdfView.hidden = isPdfToImg;

    // PDF -> Image state
    const f = convertState.pdfFile;
    refs.pdf2imgDropZone.hidden = Boolean(f);
    refs.pdf2imgDocHero.hidden = !f;
    refs.pdf2imgClearBtn.disabled = !f;
    refs.pdf2imgFormatBtns.forEach((b) => b.classList.toggle('is-active', b.dataset.imgFormat === convertState.imgFormat));
    refs.pdf2imgQualityGroup.hidden = convertState.imgFormat !== 'jpg';
    refs.pdf2imgQualityValue.textContent = convertState.imgQuality + '%';
    refs.pdf2imgScaleSelect.value = String(convertState.imgScale);
    refs.pdf2imgScopeBtns.forEach((b) => b.classList.toggle('is-active', b.dataset.pageScope === convertState.pageScope));
    refs.pdf2imgRangeWrap.hidden = convertState.pageScope !== 'range';
    if (f) {
      refs.pdf2imgDocName.textContent = f.name;
      refs.pdf2imgDocPages.textContent = f.pageCount + ' page' + (f.pageCount === 1 ? '' : 's');
      refs.pdf2imgDocSize.textContent = formatBytes(f.size);
    }

    // Image -> PDF state
    refs.imgPageSizeBtns.forEach((b) => b.classList.toggle('is-active', b.dataset.pageSize === convertState.pageSizeMode));
    syncActionButtons();
  }

  async function runPdfToImage() {
    const f = convertState.pdfFile;
    if (!f || busy) return;

    refs.pdf2imgError.hidden = true;
    let targetPages = [];
    if (convertState.pageScope === 'range') {
      const parsed = parsePageRanges(refs.pdf2imgRangeInput.value, f.pageCount);
      if (parsed.error) {
        refs.pdf2imgError.textContent = parsed.error;
        refs.pdf2imgError.hidden = false;
        return;
      }
      targetPages = parsed.pages;
    } else {
      for (let i = 1; i <= f.pageCount; i += 1) targetPages.push(i);
    }

    setBusy(true, 'Exporting images...');
    refs.pdf2imgProgressWrap.hidden = false;
    refs.pdf2imgProgress.value = 0;

    let pdfJsDoc = null;
    let offCanvas = null;

    try {
      pdfJsDoc = await openPdfJsDocument(f.bytes);
      const ext = convertState.imgFormat;
      const mime = MIME_BY_EXT[ext];
      const quality = ext === 'jpg' ? convertState.imgQuality / 100 : undefined;
      const scale = convertState.imgScale;
      const outputs = [];

      for (let idx = 0; idx < targetPages.length; idx += 1) {
        const pageNum = targetPages[idx];
        refs.pdf2imgProgressLabel.textContent = 'Rendering page ' + pageNum + ' (' + (idx + 1) + '/' + targetPages.length + ')...';
        refs.pdf2imgProgress.value = Math.round((idx / targetPages.length) * 90);

        const page = await pdfJsDoc.getPage(pageNum);
        const vp = page.getViewport({ scale });
        offCanvas = createOffscreenCanvas(vp.width, vp.height);
        const ctx = offCanvas.getContext('2d', { alpha: ext === 'png' });
        ctx.fillStyle = '#ffffff';
        ctx.fillRect(0, 0, vp.width, vp.height);
        await page.render({ canvasContext: ctx, viewport: vp }).promise;

        const blob = await canvasToBlob(offCanvas, mime, quality);
        clearCanvas(offCanvas);
        offCanvas = null;
        if (typeof page.cleanup === 'function') page.cleanup();

        outputs.push({
          name: f.baseName + '-page-' + padPage(pageNum, f.pageCount) + '.' + ext,
          bytes: new Uint8Array(await blob.arrayBuffer())
        });
      }

      refs.pdf2imgProgress.value = 100;
      if (outputs.length === 1) {
        const res = await saveBinaryFile(outputs[0].bytes, outputs[0].name, ext.toUpperCase() + ' Image', ext);
        if (res.saved) {
          shell.toast('Saved ' + res.label + '.', 'success');
        }
      } else {
        const res = await saveMultipleFiles(outputs, 'Choose folder for exported images');
        if (res.savedCount > 0) {
          shell.toast('Saved ' + res.savedCount + ' images to ' + res.targetLabel + '.', 'success');
        }
      }
    } catch (err) {
      console.error(err);
      shell.toast('Export failed: ' + (err.message || 'Unknown error'), 'error');
    } finally {
      clearCanvas(offCanvas);
      if (pdfJsDoc) {
        try {
          await pdfJsDoc.destroy();
        } catch (_) {
          // Ignore
        }
      }
      refs.pdf2imgProgressWrap.hidden = true;
      setBusy(false);
    }
  }

  async function runImageToPdf() {
    if (convertState.images.length === 0 || busy) return;
    setBusy(true, 'Building PDF...');
    let outBytes = null;

    try {
      const pdfDoc = await window.PDFLib.PDFDocument.create();
      for (let i = 0; i < convertState.images.length; i += 1) {
        const item = convertState.images[i];
        let embedded = null;

        if (item.ext === 'jpg') {
          embedded = await pdfDoc.embedJpg(item.bytes);
        } else if (item.ext === 'png') {
          embedded = await pdfDoc.embedPng(item.bytes);
        } else {
          // Convert WebP to PNG bytes once via temporary cleared canvas
          const pngBytes = await convertImageBytesToPng(item.bytes, MIME_BY_EXT[item.ext] || 'image/webp');
          embedded = await pdfDoc.embedPng(pngBytes);
        }

        const imgW = embedded.width;
        const imgH = embedded.height;

        if (convertState.pageSizeMode === 'a4') {
          const landscape = imgW > imgH;
          const pageW = landscape ? A4_LONG : A4_SHORT;
          const pageH = landscape ? A4_SHORT : A4_LONG;
          const maxW = pageW - A4_MARGIN * 2;
          const maxH = pageH - A4_MARGIN * 2;
          const scale = Math.min(maxW / imgW, maxH / imgH, 1);
          const drawW = imgW * scale;
          const drawH = imgH * scale;
          const page = pdfDoc.addPage([pageW, pageH]);
          page.drawImage(embedded, {
            x: (pageW - drawW) / 2,
            y: (pageH - drawH) / 2,
            width: drawW,
            height: drawH
          });
        } else {
          const page = pdfDoc.addPage([imgW, imgH]);
          page.drawImage(embedded, { x: 0, y: 0, width: imgW, height: imgH });
        }
      }

      outBytes = await pdfDoc.save({ useObjectStreams: true });
      const res = await saveBinaryFile(outBytes, 'images.pdf', 'PDF Document', 'pdf');
      if (res.saved) {
        shell.toast('Saved ' + res.label + ' (' + formatBytes(outBytes.byteLength) + ').', 'success');
        clearConvertImages();
      }
    } catch (err) {
      console.error(err);
      shell.toast('Image to PDF failed: ' + (err.message || 'Unknown error'), 'error');
    } finally {
      outBytes = null;
      setBusy(false);
    }
  }

  // ========================================================================
  // Small SVG Icon Factory
  // ========================================================================

  function makeIconBtn(title, kind, className) {
    const btn = document.createElement('button');
    btn.type = 'button';
    btn.className = className || 'icon-btn';
    btn.title = title;
    btn.setAttribute('aria-label', title);

    const paths = {
      up: '<polyline points="18 15 12 9 6 15"></polyline>',
      down: '<polyline points="6 9 12 15 18 9"></polyline>',
      close: '<line x1="18" y1="6" x2="6" y2="18"></line><line x1="6" y1="6" x2="18" y2="18"></line>'
    };
    btn.innerHTML =
      '<svg viewBox="0 0 24 24" width="14" height="14" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true">' +
      (paths[kind] || '') +
      '</svg>';
    return btn;
  }

  // ========================================================================
  // Drag & Drop Helper
  // ========================================================================

  function bindDropZone(containerEl, onDropFiles) {
    let depth = 0;
    containerEl.addEventListener('dragenter', (e) => {
      e.preventDefault();
      depth += 1;
      containerEl.classList.add('is-dragover');
    });
    containerEl.addEventListener('dragover', (e) => {
      e.preventDefault();
      if (e.dataTransfer) e.dataTransfer.dropEffect = 'copy';
    });
    containerEl.addEventListener('dragleave', (e) => {
      e.preventDefault();
      depth = Math.max(0, depth - 1);
      if (depth === 0) containerEl.classList.remove('is-dragover');
    });
    containerEl.addEventListener('drop', async (e) => {
      e.preventDefault();
      depth = 0;
      containerEl.classList.remove('is-dragover');
      const files = e.dataTransfer && e.dataTransfer.files ? Array.from(e.dataTransfer.files) : [];
      if (files.length === 0) return;
      const entries = [];
      for (let i = 0; i < files.length; i += 1) {
        const f = files[i];
        const ab = await f.arrayBuffer();
        entries.push({ name: f.name, bytes: new Uint8Array(ab), size: f.size });
      }
      await onDropFiles(entries);
    });
  }

  // ========================================================================
  // Sub-Tab Switching & Keyboard Navigation
  // ========================================================================

  function switchSubTab(subTab) {
    if (activeSubTab === subTab) return;
    activeSubTab = subTab;
    refs.subTabBtns.forEach((btn) => {
      const active = btn.dataset.subtab === subTab;
      btn.classList.toggle('is-active', active);
      btn.setAttribute('aria-selected', active ? 'true' : 'false');
    });
    refs.subTabPanels.forEach((panel) => {
      panel.hidden = panel.dataset.panel !== subTab;
    });
    if (subTab === 'viewer' && viewer.pdfDoc) {
      renderActiveViewerPage();
    }
  }

  function handleKeyDown(event) {
    if (!moduleActive || activeSubTab !== 'viewer' || !viewer.pdfDoc) return;
    const tag = event.target && event.target.tagName;
    if (tag === 'INPUT' || tag === 'TEXTAREA' || tag === 'SELECT') return;

    if (event.key === 'ArrowLeft' || event.key === 'PageUp') {
      if (viewer.pageNum > 1) {
        event.preventDefault();
        viewer.pageNum -= 1;
        renderActiveViewerPage();
      }
    } else if (event.key === 'ArrowRight' || event.key === 'PageDown') {
      if (viewer.pageNum < viewer.pageCount) {
        event.preventDefault();
        viewer.pageNum += 1;
        renderActiveViewerPage();
      }
    } else if (event.key === 'Home' && viewer.pageNum !== 1) {
      event.preventDefault();
      viewer.pageNum = 1;
      renderActiveViewerPage();
    } else if (event.key === 'End' && viewer.pageNum !== viewer.pageCount) {
      event.preventDefault();
      viewer.pageNum = viewer.pageCount;
      renderActiveViewerPage();
    } else if (event.key === '+' || event.key === '=') {
      event.preventDefault();
      viewer.fitMode = false;
      viewer.zoom = Math.min(MAX_ZOOM, Math.round((viewer.zoom + ZOOM_STEP) * 100) / 100);
      renderActiveViewerPage();
    } else if (event.key === '-') {
      event.preventDefault();
      viewer.fitMode = false;
      viewer.zoom = Math.max(MIN_ZOOM, Math.round((viewer.zoom - ZOOM_STEP) * 100) / 100);
      renderActiveViewerPage();
    }
  }

  // ========================================================================
  // Template (Zero Inline Styles, Zero Emojis, Inline SVGs Only)
  // ========================================================================

  function buildTemplate() {
    return `
      <header class="pdf-header">
        <div class="converter-heading">
          <h1 class="converter-title">PDF Suite</h1>
          <p class="converter-subtitle">View, merge, split, compress, and convert PDFs offline.</p>
        </div>
        <nav class="pdf-subtabs" role="tablist" aria-label="PDF Suite tools">
          <button class="subtab-btn is-active" type="button" role="tab" aria-selected="true" data-subtab="viewer">
            <svg viewBox="0 0 24 24" width="14" height="14" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true">
              <path d="M1 12s4-7 11-7 11 7 11 7-4 7-11 7-11-7-11-7z"></path>
              <circle cx="12" cy="12" r="3"></circle>
            </svg>
            <span>Viewer</span>
          </button>
          <button class="subtab-btn" type="button" role="tab" aria-selected="false" data-subtab="merge">
            <svg viewBox="0 0 24 24" width="14" height="14" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true">
              <path d="M8 3H5a2 2 0 0 0-2 2v14a2 2 0 0 0 2 2h3"></path>
              <path d="M16 3h3a2 2 0 0 1 2 2v14a2 2 0 0 1-2 2h-3"></path>
              <line x1="8" y1="12" x2="16" y2="12"></line>
            </svg>
            <span>Merge</span>
          </button>
          <button class="subtab-btn" type="button" role="tab" aria-selected="false" data-subtab="split">
            <svg viewBox="0 0 24 24" width="14" height="14" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true">
              <circle cx="6" cy="6" r="3"></circle>
              <circle cx="6" cy="18" r="3"></circle>
              <line x1="20" y1="4" x2="8.12" y2="15.88"></line>
              <line x1="14.47" y1="14.48" x2="20" y2="20"></line>
            </svg>
            <span>Split</span>
          </button>
          <button class="subtab-btn" type="button" role="tab" aria-selected="false" data-subtab="compress">
            <svg viewBox="0 0 24 24" width="14" height="14" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true">
              <polyline points="4 14 10 14 10 20"></polyline>
              <polyline points="20 10 14 10 14 4"></polyline>
              <line x1="14" y1="10" x2="21" y2="3"></line>
              <line x1="3" y1="21" x2="10" y2="14"></line>
            </svg>
            <span>Compress</span>
          </button>
          <button class="subtab-btn" type="button" role="tab" aria-selected="false" data-subtab="convert">
            <svg viewBox="0 0 24 24" width="14" height="14" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true">
              <polyline points="17 1 21 5 17 9"></polyline>
              <path d="M3 11V9a4 4 0 0 1 4-4h14"></path>
              <polyline points="7 23 3 19 7 15"></polyline>
              <path d="M21 13v2a4 4 0 0 1-4 4H3"></path>
            </svg>
            <span>PDF &harr; Image</span>
          </button>
        </nav>
      </header>

      <!-- Sub-tab 1: Viewer -->
      <div class="pdf-panel" data-panel="viewer" role="tabpanel">
        <div id="pv-shell" class="pdf-viewer-shell">
          <input id="pv-file-input" type="file" accept=".pdf,application/pdf" hidden>
          <div class="pdf-viewer-toolbar">
            <div class="pdf-toolbar-group">
              <span id="pv-file-name" class="pdf-toolbar-file">No PDF loaded</span>
            </div>

            <div class="pdf-toolbar-group">
              <button id="pv-prev" class="icon-btn" type="button" title="Previous page" aria-label="Previous page" disabled>
                <svg viewBox="0 0 24 24" width="15" height="15" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true">
                  <polyline points="15 18 9 12 15 6"></polyline>
                </svg>
              </button>
              <input id="pv-page-input" class="page-jump-input" type="number" min="1" inputmode="numeric" aria-label="Current page" disabled>
              <span id="pv-page-total" class="page-total-label">/ 0</span>
              <button id="pv-next" class="icon-btn" type="button" title="Next page" aria-label="Next page" disabled>
                <svg viewBox="0 0 24 24" width="15" height="15" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true">
                  <polyline points="9 18 15 12 9 6"></polyline>
                </svg>
              </button>

              <span class="pdf-toolbar-sep" aria-hidden="true"></span>

              <button id="pv-zoom-out" class="icon-btn" type="button" title="Zoom out" aria-label="Zoom out" disabled>
                <svg viewBox="0 0 24 24" width="15" height="15" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true">
                  <line x1="5" y1="12" x2="19" y2="12"></line>
                </svg>
              </button>
              <span id="pv-zoom-readout" class="zoom-readout">100%</span>
              <button id="pv-zoom-in" class="icon-btn" type="button" title="Zoom in" aria-label="Zoom in" disabled>
                <svg viewBox="0 0 24 24" width="15" height="15" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true">
                  <line x1="12" y1="5" x2="12" y2="19"></line>
                  <line x1="5" y1="12" x2="19" y2="12"></line>
                </svg>
              </button>
              <button id="pv-zoom-fit" class="btn btn-secondary btn-sm" type="button" disabled>Fit</button>
              <button id="pv-rotate" class="icon-btn" type="button" title="Rotate 90 degrees" aria-label="Rotate 90 degrees" disabled>
                <svg viewBox="0 0 24 24" width="15" height="15" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true">
                  <path d="M21 2v6h-6"></path>
                  <path d="M21 13a9 9 0 1 1-3-7.7L21 8"></path>
                </svg>
              </button>
            </div>

            <div class="pdf-toolbar-group">
              <button id="pv-open" class="btn btn-secondary btn-sm" type="button">Open</button>
              <button id="pv-close" class="btn btn-ghost btn-sm" type="button" disabled>Close</button>
            </div>
          </div>

          <div id="pv-stage" class="pdf-viewer-stage">
            <div id="pv-drop-zone" class="drop-zone" role="button" tabindex="0" aria-label="Drop a PDF here to view">
              <div class="drop-icon" aria-hidden="true">
                <svg viewBox="0 0 24 24" width="26" height="26" fill="none" stroke="currentColor" stroke-width="1.7" stroke-linecap="round" stroke-linejoin="round">
                  <path d="M14 2H7a2 2 0 0 0-2 2v16a2 2 0 0 0 2 2h10a2 2 0 0 0 2-2V7z"></path>
                  <path d="M14 2v5h5"></path>
                  <path d="M9 13h6M9 17h4"></path>
                </svg>
              </div>
              <h2 class="drop-title">Drop a PDF to view</h2>
              <p class="drop-hint">Single-page canvas renderer for minimal RAM usage</p>
              <button id="pv-choose-btn" class="btn btn-primary" type="button">Choose PDF</button>
            </div>
            <canvas id="pv-canvas" class="pdf-page-canvas" hidden></canvas>
          </div>

          <div id="pv-hint" class="pdf-viewer-hint" hidden>
            <span>Use Left / Right arrows to flip pages, + / - to zoom.</span>
            <span id="pv-meta"></span>
          </div>
        </div>
      </div>

      <!-- Sub-tab 2: Merge -->
      <div class="pdf-panel" data-panel="merge" role="tabpanel" hidden>
        <div class="pdf-tool-grid">
          <section id="pm-stage" class="pdf-stage-card" aria-label="PDF merge queue">
            <input id="pm-file-input" type="file" accept=".pdf,application/pdf" multiple hidden>
            <div id="pm-toolbar" class="pdf-stage-toolbar" hidden>
              <span id="pm-summary" class="pdf-stage-summary">0 files</span>
              <button id="pm-add-more" class="btn btn-secondary btn-sm" type="button">Add PDFs</button>
            </div>
            <div id="pm-drop-zone" class="drop-zone" role="button" tabindex="0" aria-label="Drop PDF files here to merge">
              <div class="drop-icon" aria-hidden="true">
                <svg viewBox="0 0 24 24" width="26" height="26" fill="none" stroke="currentColor" stroke-width="1.7" stroke-linecap="round" stroke-linejoin="round">
                  <path d="M14 2H7a2 2 0 0 0-2 2v16a2 2 0 0 0 2 2h10a2 2 0 0 0 2-2V7z"></path>
                  <path d="M14 2v5h5"></path>
                  <line x1="12" y1="11" x2="12" y2="17"></line>
                  <line x1="9" y1="14" x2="15" y2="14"></line>
                </svg>
              </div>
              <h2 class="drop-title">Drop PDF files to merge</h2>
              <p class="drop-hint">Add two or more PDFs and arrange them in order</p>
              <button id="pm-choose-btn" class="btn btn-primary" type="button">Select PDFs</button>
            </div>
            <div id="pm-queue-wrap" class="pdf-queue-wrap" hidden>
              <div id="pm-list"></div>
            </div>
          </section>

          <aside class="controls-panel" aria-label="Merge options">
            <div class="control-group">
              <span class="control-label">Merge Order</span>
              <p class="control-note">Use the Up and Down buttons beside each file to arrange the final page sequence. Output is saved with compressed object streams.</p>
            </div>
            <div class="export-actions">
              <button id="pm-run-btn" class="btn btn-primary btn-export" type="button" disabled>Merge &amp; Save PDF</button>
              <button id="pm-clear-btn" class="btn btn-ghost btn-sm" type="button" disabled>Clear List</button>
            </div>
          </aside>
        </div>
      </div>

      <!-- Sub-tab 3: Split -->
      <div class="pdf-panel" data-panel="split" role="tabpanel" hidden>
        <div class="pdf-tool-grid">
          <section id="ps-stage" class="pdf-stage-card" aria-label="PDF split input">
            <input id="ps-file-input" type="file" accept=".pdf,application/pdf" hidden>
            <div id="ps-drop-zone" class="drop-zone" role="button" tabindex="0" aria-label="Drop a PDF here to split">
              <div class="drop-icon" aria-hidden="true">
                <svg viewBox="0 0 24 24" width="26" height="26" fill="none" stroke="currentColor" stroke-width="1.7" stroke-linecap="round" stroke-linejoin="round">
                  <circle cx="6" cy="6" r="3"></circle>
                  <circle cx="6" cy="18" r="3"></circle>
                  <line x1="20" y1="4" x2="8.12" y2="15.88"></line>
                  <line x1="14.47" y1="14.48" x2="20" y2="20"></line>
                </svg>
              </div>
              <h2 class="drop-title">Drop a PDF to split</h2>
              <p class="drop-hint">Extract custom page ranges or split every page</p>
              <button id="ps-choose-btn" class="btn btn-primary" type="button">Choose PDF</button>
            </div>
            <div id="ps-doc-hero" class="pdf-doc-hero" hidden>
              <div class="pdf-doc-badge-icon" aria-hidden="true">
                <svg viewBox="0 0 24 24" width="26" height="26" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round">
                  <path d="M14 2H7a2 2 0 0 0-2 2v16a2 2 0 0 0 2 2h10a2 2 0 0 0 2-2V7z"></path>
                  <path d="M14 2v5h5"></path>
                </svg>
              </div>
              <h2 id="ps-doc-name" class="pdf-doc-name"></h2>
              <div class="pdf-doc-stats">
                <span id="ps-doc-pages" class="stat-chip"></span>
                <span id="ps-doc-size" class="stat-chip"></span>
              </div>
            </div>
          </section>

          <aside class="controls-panel" aria-label="Split options">
            <div class="control-group">
              <span class="control-label">Split Mode</span>
              <div class="mode-toggle" role="group" aria-label="Split mode">
                <button class="segmented-btn is-active" type="button" data-split-mode="range">Extract Range</button>
                <button class="segmented-btn" type="button" data-split-mode="all">All Pages</button>
              </div>
            </div>
            <div id="ps-range-group" class="control-group">
              <label class="control-label" for="ps-range-input">Page Ranges</label>
              <input id="ps-range-input" class="text-input" type="text" placeholder="e.g. 1-3, 5, 7-9">
              <p class="control-note">Combines selected pages in order into one new PDF.</p>
              <p id="ps-error" class="error-text" hidden></p>
            </div>
            <div id="ps-all-note" class="control-group" hidden>
              <p class="control-note">Saves each page as its own single-page PDF file. Choose an output folder in desktop mode (or downloads in web preview).</p>
            </div>
            <div class="export-actions">
              <button id="ps-run-btn" class="btn btn-primary btn-export" type="button" disabled>
                <span id="ps-run-label">Extract &amp; Save PDF</span>
              </button>
              <button id="ps-clear-btn" class="btn btn-ghost btn-sm" type="button" disabled>Close File</button>
            </div>
          </aside>
        </div>
      </div>

      <!-- Sub-tab 4: Compress -->
      <div class="pdf-panel" data-panel="compress" role="tabpanel" hidden>
        <div class="pdf-tool-grid">
          <section id="pc-stage" class="pdf-stage-card" aria-label="PDF compression input">
            <input id="pc-file-input" type="file" accept=".pdf,application/pdf" hidden>
            <div id="pc-drop-zone" class="drop-zone" role="button" tabindex="0" aria-label="Drop a PDF here to compress">
              <div class="drop-icon" aria-hidden="true">
                <svg viewBox="0 0 24 24" width="26" height="26" fill="none" stroke="currentColor" stroke-width="1.7" stroke-linecap="round" stroke-linejoin="round">
                  <polyline points="4 14 10 14 10 20"></polyline>
                  <polyline points="20 10 14 10 14 4"></polyline>
                  <line x1="14" y1="10" x2="21" y2="3"></line>
                  <line x1="3" y1="21" x2="10" y2="14"></line>
                </svg>
              </div>
              <h2 class="drop-title">Drop a PDF to compress</h2>
              <p class="drop-hint">Lossless metadata cleanup or strong JPEG rasterization</p>
              <button id="pc-choose-btn" class="btn btn-primary" type="button">Choose PDF</button>
            </div>
            <div id="pc-doc-hero" class="pdf-doc-hero" hidden>
              <div class="pdf-doc-badge-icon" aria-hidden="true">
                <svg viewBox="0 0 24 24" width="26" height="26" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round">
                  <path d="M14 2H7a2 2 0 0 0-2 2v16a2 2 0 0 0 2 2h10a2 2 0 0 0 2-2V7z"></path>
                  <path d="M14 2v5h5"></path>
                </svg>
              </div>
              <h2 id="pc-doc-name" class="pdf-doc-name"></h2>
              <div class="pdf-doc-stats">
                <span id="pc-doc-pages" class="stat-chip"></span>
                <span id="pc-doc-size" class="stat-chip"></span>
              </div>
              <div id="pc-result-strip" class="pdf-result-strip" hidden>
                <div class="compare-strip">
                  <div class="compare-card">
                    <span class="compare-label">Before</span>
                    <span id="pc-before-size" class="compare-size">--</span>
                  </div>
                  <div class="compare-arrow" aria-hidden="true">
                    <svg viewBox="0 0 24 24" width="14" height="14" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round">
                      <line x1="5" y1="12" x2="19" y2="12"></line>
                      <polyline points="12 5 19 12 12 19"></polyline>
                    </svg>
                  </div>
                  <div class="compare-card is-after">
                    <span class="compare-label">After</span>
                    <div class="compare-size-row">
                      <span id="pc-delta-badge" class="delta-badge is-neutral">--</span>
                      <span id="pc-after-size" class="compare-size">--</span>
                    </div>
                  </div>
                </div>
              </div>
            </div>
          </section>

          <aside class="controls-panel" aria-label="Compression options">
            <div class="control-group">
              <span class="control-label">Compression Mode</span>
              <div class="mode-toggle" role="group" aria-label="Compression mode">
                <button class="segmented-btn is-active" type="button" data-compress-mode="lossless">Lossless</button>
                <button class="segmented-btn" type="button" data-compress-mode="raster">Strong</button>
              </div>
              <p id="pc-lossless-note" class="control-note">Strips PDF metadata and re-saves with compressed object streams. Text remains selectable.</p>
            </div>

            <div id="pc-raster-group" class="control-group" hidden>
              <div class="control-label-row">
                <label class="control-label" for="pc-quality-slider">JPEG Quality</label>
                <span id="pc-quality-value" class="control-value">65%</span>
              </div>
              <input id="pc-quality-slider" class="range-input" type="range" min="40" max="85" step="1" value="65">
              <label class="control-label" for="pc-scale-select">Render Scale</label>
              <select id="pc-scale-select" class="select-input">
                <option value="0.75">0.75x (Smallest)</option>
                <option value="1" selected>1.0x (Balanced)</option>
                <option value="1.25">1.25x (Crisper)</option>
                <option value="1.5">1.5x (High detail)</option>
              </select>
              <p class="control-note">Renders each page to JPEG one at a time to keep RAM low. Text is flattened to images.</p>
            </div>

            <div id="pc-progress-wrap" class="control-group pdf-progress-wrap" hidden>
              <span id="pc-progress-label" class="pdf-progress-label">Preparing...</span>
              <progress id="pc-progress" class="pdf-progress" value="0" max="100"></progress>
            </div>

            <div class="export-actions">
              <button id="pc-run-btn" class="btn btn-primary btn-export" type="button" disabled>Compress PDF</button>
              <button id="pc-save-btn" class="btn btn-secondary btn-export" type="button" hidden disabled>Save Compressed PDF</button>
              <button id="pc-clear-btn" class="btn btn-ghost btn-sm" type="button" disabled>Close File</button>
            </div>
          </aside>
        </div>
      </div>

      <!-- Sub-tab 5: PDF <-> Image -->
      <div class="pdf-panel" data-panel="convert" role="tabpanel" hidden>
        <div class="pdf-tool-grid">
          <!-- Left Stage switches between PDF -> Image and Image -> PDF -->
          <section id="pi-stage" class="pdf-stage-card" aria-label="PDF and image converter stage">
            <!-- PDF -> Image view -->
            <div id="pi-pdf2img-view" class="preview-workspace">
              <input id="pi-pdf-input" type="file" accept=".pdf,application/pdf" hidden>
              <div id="pi-pdf-drop-zone" class="drop-zone" role="button" tabindex="0" aria-label="Drop a PDF here to export images">
                <div class="drop-icon" aria-hidden="true">
                  <svg viewBox="0 0 24 24" width="26" height="26" fill="none" stroke="currentColor" stroke-width="1.7" stroke-linecap="round" stroke-linejoin="round">
                    <rect x="3" y="4" width="18" height="16" rx="2.5"></rect>
                    <circle cx="8.5" cy="9.5" r="1.5"></circle>
                    <path d="m21 15-4.5-4.5L7 20"></path>
                  </svg>
                </div>
                <h2 class="drop-title">Drop a PDF to export images</h2>
                <p class="drop-hint">Render selected or all pages to PNG or JPG</p>
                <button id="pi-pdf-choose-btn" class="btn btn-primary" type="button">Choose PDF</button>
              </div>
              <div id="pi-pdf-doc-hero" class="pdf-doc-hero" hidden>
                <div class="pdf-doc-badge-icon" aria-hidden="true">
                  <svg viewBox="0 0 24 24" width="26" height="26" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round">
                    <path d="M14 2H7a2 2 0 0 0-2 2v16a2 2 0 0 0 2 2h10a2 2 0 0 0 2-2V7z"></path>
                    <path d="M14 2v5h5"></path>
                  </svg>
                </div>
                <h2 id="pi-pdf-doc-name" class="pdf-doc-name"></h2>
                <div class="pdf-doc-stats">
                  <span id="pi-pdf-doc-pages" class="stat-chip"></span>
                  <span id="pi-pdf-doc-size" class="stat-chip"></span>
                </div>
              </div>
            </div>

            <!-- Image -> PDF view -->
            <div id="pi-img2pdf-view" class="preview-workspace" hidden>
              <input id="pi-img-input" type="file" accept=".png,.jpg,.jpeg,.webp,image/png,image/jpeg,image/webp" multiple hidden>
              <div id="pi-img-toolbar" class="pdf-stage-toolbar" hidden>
                <span id="pi-img-summary" class="pdf-stage-summary">0 images</span>
                <button id="pi-img-add-more" class="btn btn-secondary btn-sm" type="button">Add Images</button>
              </div>
              <div id="pi-img-drop-zone" class="drop-zone" role="button" tabindex="0" aria-label="Drop images here to create a PDF">
                <div class="drop-icon" aria-hidden="true">
                  <svg viewBox="0 0 24 24" width="26" height="26" fill="none" stroke="currentColor" stroke-width="1.7" stroke-linecap="round" stroke-linejoin="round">
                    <rect x="3" y="4" width="18" height="16" rx="2.5"></rect>
                    <circle cx="8.5" cy="9.5" r="1.5"></circle>
                    <path d="m21 15-4.5-4.5L7 20"></path>
                  </svg>
                </div>
                <h2 class="drop-title">Drop images to build a PDF</h2>
                <p class="drop-hint">Supports PNG, JPG, and WebP</p>
                <button id="pi-img-choose-btn" class="btn btn-primary" type="button">Select Images</button>
              </div>
              <div id="pi-img-queue-wrap" class="pdf-queue-wrap" hidden>
                <div id="pi-img-list"></div>
              </div>
            </div>
          </section>

          <aside class="controls-panel" aria-label="Conversion options">
            <div class="control-group">
              <span class="control-label">Direction</span>
              <div class="mode-toggle" role="group" aria-label="Conversion direction">
                <button class="segmented-btn is-active" type="button" data-direction="pdf2img">PDF &rarr; Image</button>
                <button class="segmented-btn" type="button" data-direction="img2pdf">Image &rarr; PDF</button>
              </div>
            </div>

            <!-- PDF -> Image Controls -->
            <div id="pi-controls-pdf2img">
              <div class="control-group">
                <span class="control-label">Image Format</span>
                <div class="mode-toggle" role="group" aria-label="Output image format">
                  <button class="segmented-btn is-active" type="button" data-img-format="png">PNG</button>
                  <button class="segmented-btn" type="button" data-img-format="jpg">JPG</button>
                </div>
              </div>
              <div id="pi-quality-group" class="control-group" hidden>
                <div class="control-label-row">
                  <label class="control-label" for="pi-quality-slider">JPG Quality</label>
                  <span id="pi-quality-value" class="control-value">85%</span>
                </div>
                <input id="pi-quality-slider" class="range-input" type="range" min="40" max="95" step="1" value="85">
              </div>
              <div class="control-group">
                <label class="control-label" for="pi-scale-select">Render Scale</label>
                <select id="pi-scale-select" class="select-input">
                  <option value="1">1.0x (Standard)</option>
                  <option value="1.5" selected>1.5x (Sharp)</option>
                  <option value="2">2.0x (High DPI)</option>
                </select>
              </div>
              <div class="control-group">
                <span class="control-label">Pages</span>
                <div class="mode-toggle" role="group" aria-label="Page scope">
                  <button class="segmented-btn is-active" type="button" data-page-scope="all">All Pages</button>
                  <button class="segmented-btn" type="button" data-page-scope="range">Selected</button>
                </div>
                <div id="pi-range-wrap" hidden>
                  <input id="pi-range-input" class="text-input" type="text" placeholder="e.g. 1-3, 5">
                  <p id="pi-error" class="error-text" hidden></p>
                </div>
              </div>
              <div id="pi-progress-wrap" class="control-group pdf-progress-wrap" hidden>
                <span id="pi-progress-label" class="pdf-progress-label">Rendering...</span>
                <progress id="pi-progress" class="pdf-progress" value="0" max="100"></progress>
              </div>
              <div class="export-actions">
                <button id="pi-pdf2img-run" class="btn btn-primary btn-export" type="button" disabled>Export Images</button>
                <button id="pi-pdf-clear" class="btn btn-ghost btn-sm" type="button" disabled>Close PDF</button>
              </div>
            </div>

            <!-- Image -> PDF Controls -->
            <div id="pi-controls-img2pdf" hidden>
              <div class="control-group">
                <span class="control-label">Page Sizing</span>
                <div class="mode-toggle" role="group" aria-label="PDF page sizing">
                  <button class="segmented-btn is-active" type="button" data-page-size="a4">A4 Fit</button>
                  <button class="segmented-btn" type="button" data-page-size="original">Original Size</button>
                </div>
                <p class="control-note">A4 Fit matches portrait or landscape orientation automatically with clean margins.</p>
              </div>
              <div class="export-actions">
                <button id="pi-img2pdf-run" class="btn btn-primary btn-export" type="button" disabled>Create &amp; Save PDF</button>
                <button id="pi-img-clear" class="btn btn-ghost btn-sm" type="button" disabled>Clear Images</button>
              </div>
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
    // Sub-tabs
    refs.subTabBtns.forEach((btn) => {
      btn.addEventListener('click', () => switchSubTab(btn.dataset.subtab));
    });

    // --- Viewer ---
    const openViewer = async () => {
      try {
        const files = await pickFiles({ title: 'Open PDF', extensions: ['pdf'], multi: false, inputEl: refs.viewerFileInput });
        if (files[0]) await loadViewerFile(files[0]);
      } catch (err) {
        shell.toast('Failed to open PDF dialog.', 'error');
      }
    };
    refs.viewerOpenBtn.addEventListener('click', openViewer);
    refs.viewerChooseBtn.addEventListener('click', (e) => { e.stopPropagation(); openViewer(); });
    refs.viewerDropZone.addEventListener('click', openViewer);
    refs.viewerDropZone.addEventListener('keydown', (e) => {
      if (e.key === 'Enter' || e.key === ' ') { e.preventDefault(); openViewer(); }
    });
    refs.viewerCloseBtn.addEventListener('click', closeViewerDoc);
    bindDropZone(refs.viewerShell, async (files) => {
      if (files[0]) await loadViewerFile(files[0]);
    });

    refs.viewerPrevBtn.addEventListener('click', () => {
      if (viewer.pdfDoc && viewer.pageNum > 1) { viewer.pageNum -= 1; renderActiveViewerPage(); }
    });
    refs.viewerNextBtn.addEventListener('click', () => {
      if (viewer.pdfDoc && viewer.pageNum < viewer.pageCount) { viewer.pageNum += 1; renderActiveViewerPage(); }
    });
    refs.viewerPageInput.addEventListener('change', () => {
      if (!viewer.pdfDoc) return;
      const target = Math.min(viewer.pageCount, Math.max(1, Math.round(Number(refs.viewerPageInput.value) || 1)));
      viewer.pageNum = target;
      renderActiveViewerPage();
    });
    refs.viewerZoomOutBtn.addEventListener('click', () => {
      if (!viewer.pdfDoc) return;
      viewer.fitMode = false;
      viewer.zoom = Math.max(MIN_ZOOM, Math.round((viewer.zoom - ZOOM_STEP) * 100) / 100);
      renderActiveViewerPage();
    });
    refs.viewerZoomInBtn.addEventListener('click', () => {
      if (!viewer.pdfDoc) return;
      viewer.fitMode = false;
      viewer.zoom = Math.min(MAX_ZOOM, Math.round((viewer.zoom + ZOOM_STEP) * 100) / 100);
      renderActiveViewerPage();
    });
    refs.viewerZoomFitBtn.addEventListener('click', () => {
      if (!viewer.pdfDoc) return;
      viewer.fitMode = true;
      renderActiveViewerPage();
    });
    refs.viewerRotateBtn.addEventListener('click', () => {
      if (!viewer.pdfDoc) return;
      viewer.rotation = (viewer.rotation + 90) % 360;
      renderActiveViewerPage();
    });

    // --- Merge ---
    const openMerge = async () => {
      try {
        const files = await pickFiles({ title: 'Select PDFs to merge', extensions: ['pdf'], multi: true, inputEl: refs.mergeFileInput });
        if (files.length > 0) await addMergeFiles(files);
      } catch (err) {
        shell.toast('Failed to open PDF dialog.', 'error');
      }
    };
    refs.mergeChooseBtn.addEventListener('click', (e) => { e.stopPropagation(); openMerge(); });
    refs.mergeAddMoreBtn.addEventListener('click', openMerge);
    refs.mergeDropZone.addEventListener('click', openMerge);
    bindDropZone(refs.mergeStage, addMergeFiles);
    refs.mergeRunBtn.addEventListener('click', runMerge);
    refs.mergeClearBtn.addEventListener('click', clearMergeItems);

    // --- Split ---
    const openSplit = async () => {
      try {
        const files = await pickFiles({ title: 'Select PDF to split', extensions: ['pdf'], multi: false, inputEl: refs.splitFileInput });
        if (files[0]) await loadSplitFile(files[0]);
      } catch (err) {
        shell.toast('Failed to open PDF dialog.', 'error');
      }
    };
    refs.splitChooseBtn.addEventListener('click', (e) => { e.stopPropagation(); openSplit(); });
    refs.splitDropZone.addEventListener('click', openSplit);
    bindDropZone(refs.splitStage, async (files) => {
      if (files[0]) await loadSplitFile(files[0]);
    });
    refs.splitModeBtns.forEach((btn) => {
      btn.addEventListener('click', () => {
        splitState.mode = btn.dataset.splitMode;
        refs.splitError.hidden = true;
        syncSplitUI();
      });
    });
    refs.splitRunBtn.addEventListener('click', runSplit);
    refs.splitClearBtn.addEventListener('click', clearSplitFile);

    // --- Compress ---
    const openCompress = async () => {
      try {
        const files = await pickFiles({ title: 'Select PDF to compress', extensions: ['pdf'], multi: false, inputEl: refs.compressFileInput });
        if (files[0]) await loadCompressFile(files[0]);
      } catch (err) {
        shell.toast('Failed to open PDF dialog.', 'error');
      }
    };
    refs.compressChooseBtn.addEventListener('click', (e) => { e.stopPropagation(); openCompress(); });
    refs.compressDropZone.addEventListener('click', openCompress);
    bindDropZone(refs.compressStage, async (files) => {
      if (files[0]) await loadCompressFile(files[0]);
    });
    refs.compressModeBtns.forEach((btn) => {
      btn.addEventListener('click', () => {
        compressState.mode = btn.dataset.compressMode;
        compressState.resultBytes = null;
        compressState.resultSize = 0;
        syncCompressUI();
      });
    });
    refs.compressQualitySlider.addEventListener('input', () => {
      compressState.quality = Number(refs.compressQualitySlider.value);
      refs.compressQualityValue.textContent = compressState.quality + '%';
    });
    refs.compressScaleSelect.addEventListener('change', () => {
      compressState.scale = Number(refs.compressScaleSelect.value);
    });
    refs.compressRunBtn.addEventListener('click', runCompress);
    refs.compressSaveBtn.addEventListener('click', saveCompressedPdf);
    refs.compressClearBtn.addEventListener('click', clearCompressState);

    // --- PDF <-> Image ---
    refs.convertDirBtns.forEach((btn) => {
      btn.addEventListener('click', () => {
        convertState.direction = btn.dataset.direction;
        refs.piControlsPdf2Img.hidden = convertState.direction !== 'pdf2img';
        refs.piControlsImg2Pdf.hidden = convertState.direction !== 'img2pdf';
        syncConvertUI();
      });
    });

    const openConvertPdf = async () => {
      try {
        const files = await pickFiles({ title: 'Select PDF', extensions: ['pdf'], multi: false, inputEl: refs.pdf2imgFileInput });
        if (files[0]) await loadConvertPdfFile(files[0]);
      } catch (err) {
        shell.toast('Failed to open PDF dialog.', 'error');
      }
    };
    refs.pdf2imgChooseBtn.addEventListener('click', (e) => { e.stopPropagation(); openConvertPdf(); });
    refs.pdf2imgDropZone.addEventListener('click', openConvertPdf);

    const openConvertImages = async () => {
      try {
        const files = await pickFiles({ title: 'Select images', extensions: IMG_EXTS, multi: true, inputEl: refs.imgFileInput });
        if (files.length > 0) await addConvertImages(files);
      } catch (err) {
        shell.toast('Failed to open image dialog.', 'error');
      }
    };
    refs.imgChooseBtn.addEventListener('click', (e) => { e.stopPropagation(); openConvertImages(); });
    refs.imgAddMoreBtn.addEventListener('click', openConvertImages);
    refs.imgDropZone.addEventListener('click', openConvertImages);

    bindDropZone(refs.convertStage, async (files) => {
      if (convertState.direction === 'pdf2img') {
        if (files[0]) await loadConvertPdfFile(files[0]);
      } else {
        await addConvertImages(files);
      }
    });

    refs.pdf2imgFormatBtns.forEach((btn) => {
      btn.addEventListener('click', () => {
        convertState.imgFormat = btn.dataset.imgFormat;
        syncConvertUI();
      });
    });
    refs.pdf2imgQualitySlider.addEventListener('input', () => {
      convertState.imgQuality = Number(refs.pdf2imgQualitySlider.value);
      refs.pdf2imgQualityValue.textContent = convertState.imgQuality + '%';
    });
    refs.pdf2imgScaleSelect.addEventListener('change', () => {
      convertState.imgScale = Number(refs.pdf2imgScaleSelect.value);
    });
    refs.pdf2imgScopeBtns.forEach((btn) => {
      btn.addEventListener('click', () => {
        convertState.pageScope = btn.dataset.pageScope;
        refs.pdf2imgError.hidden = true;
        syncConvertUI();
      });
    });
    refs.pdf2imgRunBtn.addEventListener('click', runPdfToImage);
    refs.pdf2imgClearBtn.addEventListener('click', clearConvertPdfFile);

    refs.imgPageSizeBtns.forEach((btn) => {
      btn.addEventListener('click', () => {
        convertState.pageSizeMode = btn.dataset.pageSize;
        syncConvertUI();
      });
    });
    refs.img2pdfRunBtn.addEventListener('click', runImageToPdf);
    refs.imgClearBtn.addEventListener('click', clearConvertImages);

    window.addEventListener('keydown', handleKeyDown);
  }

  // ========================================================================
  // Module Registration & Lifecycle
  // ========================================================================

  function mount(container, appShell) {
    shell = appShell;
    rootEl = container;

    if (!window.PDFLib || !window.pdfjsLib) {
      throw new Error('Offline PDF libraries failed to initialize.');
    }

    // Point PDF.js to local bundled worker (100% offline, zero CDN)
    window.pdfjsLib.GlobalWorkerOptions.workerSrc = 'libs/pdf/pdf.worker.min.js';

    rootEl.innerHTML = buildTemplate();

    refs = {
      subTabBtns: Array.from(rootEl.querySelectorAll('[data-subtab]')),
      subTabPanels: Array.from(rootEl.querySelectorAll('[data-panel]')),
      // Viewer
      viewerShell: rootEl.querySelector('#pv-shell'),
      viewerFileInput: rootEl.querySelector('#pv-file-input'),
      viewerFileName: rootEl.querySelector('#pv-file-name'),
      viewerPrevBtn: rootEl.querySelector('#pv-prev'),
      viewerNextBtn: rootEl.querySelector('#pv-next'),
      viewerPageInput: rootEl.querySelector('#pv-page-input'),
      viewerPageTotal: rootEl.querySelector('#pv-page-total'),
      viewerZoomOutBtn: rootEl.querySelector('#pv-zoom-out'),
      viewerZoomInBtn: rootEl.querySelector('#pv-zoom-in'),
      viewerZoomFitBtn: rootEl.querySelector('#pv-zoom-fit'),
      viewerZoomReadout: rootEl.querySelector('#pv-zoom-readout'),
      viewerRotateBtn: rootEl.querySelector('#pv-rotate'),
      viewerOpenBtn: rootEl.querySelector('#pv-open'),
      viewerCloseBtn: rootEl.querySelector('#pv-close'),
      viewerStage: rootEl.querySelector('#pv-stage'),
      viewerDropZone: rootEl.querySelector('#pv-drop-zone'),
      viewerChooseBtn: rootEl.querySelector('#pv-choose-btn'),
      viewerCanvas: rootEl.querySelector('#pv-canvas'),
      viewerHint: rootEl.querySelector('#pv-hint'),
      viewerMeta: rootEl.querySelector('#pv-meta'),
      // Merge
      mergeStage: rootEl.querySelector('#pm-stage'),
      mergeFileInput: rootEl.querySelector('#pm-file-input'),
      mergeToolbar: rootEl.querySelector('#pm-toolbar'),
      mergeSummary: rootEl.querySelector('#pm-summary'),
      mergeAddMoreBtn: rootEl.querySelector('#pm-add-more'),
      mergeDropZone: rootEl.querySelector('#pm-drop-zone'),
      mergeChooseBtn: rootEl.querySelector('#pm-choose-btn'),
      mergeQueueWrap: rootEl.querySelector('#pm-queue-wrap'),
      mergeList: rootEl.querySelector('#pm-list'),
      mergeRunBtn: rootEl.querySelector('#pm-run-btn'),
      mergeClearBtn: rootEl.querySelector('#pm-clear-btn'),
      // Split
      splitStage: rootEl.querySelector('#ps-stage'),
      splitFileInput: rootEl.querySelector('#ps-file-input'),
      splitDropZone: rootEl.querySelector('#ps-drop-zone'),
      splitChooseBtn: rootEl.querySelector('#ps-choose-btn'),
      splitDocHero: rootEl.querySelector('#ps-doc-hero'),
      splitDocName: rootEl.querySelector('#ps-doc-name'),
      splitDocPages: rootEl.querySelector('#ps-doc-pages'),
      splitDocSize: rootEl.querySelector('#ps-doc-size'),
      splitModeBtns: Array.from(rootEl.querySelectorAll('[data-split-mode]')),
      splitRangeGroup: rootEl.querySelector('#ps-range-group'),
      splitRangeInput: rootEl.querySelector('#ps-range-input'),
      splitAllNote: rootEl.querySelector('#ps-all-note'),
      splitError: rootEl.querySelector('#ps-error'),
      splitRunBtn: rootEl.querySelector('#ps-run-btn'),
      splitRunLabel: rootEl.querySelector('#ps-run-label'),
      splitClearBtn: rootEl.querySelector('#ps-clear-btn'),
      // Compress
      compressStage: rootEl.querySelector('#pc-stage'),
      compressFileInput: rootEl.querySelector('#pc-file-input'),
      compressDropZone: rootEl.querySelector('#pc-drop-zone'),
      compressChooseBtn: rootEl.querySelector('#pc-choose-btn'),
      compressDocHero: rootEl.querySelector('#pc-doc-hero'),
      compressDocName: rootEl.querySelector('#pc-doc-name'),
      compressDocPages: rootEl.querySelector('#pc-doc-pages'),
      compressDocSize: rootEl.querySelector('#pc-doc-size'),
      compressResultStrip: rootEl.querySelector('#pc-result-strip'),
      compressBeforeSize: rootEl.querySelector('#pc-before-size'),
      compressAfterSize: rootEl.querySelector('#pc-after-size'),
      compressDeltaBadge: rootEl.querySelector('#pc-delta-badge'),
      compressModeBtns: Array.from(rootEl.querySelectorAll('[data-compress-mode]')),
      compressLosslessNote: rootEl.querySelector('#pc-lossless-note'),
      compressRasterGroup: rootEl.querySelector('#pc-raster-group'),
      compressQualitySlider: rootEl.querySelector('#pc-quality-slider'),
      compressQualityValue: rootEl.querySelector('#pc-quality-value'),
      compressScaleSelect: rootEl.querySelector('#pc-scale-select'),
      compressProgressWrap: rootEl.querySelector('#pc-progress-wrap'),
      compressProgressLabel: rootEl.querySelector('#pc-progress-label'),
      compressProgress: rootEl.querySelector('#pc-progress'),
      compressRunBtn: rootEl.querySelector('#pc-run-btn'),
      compressSaveBtn: rootEl.querySelector('#pc-save-btn'),
      compressClearBtn: rootEl.querySelector('#pc-clear-btn'),
      // PDF <-> Image
      convertStage: rootEl.querySelector('#pi-stage'),
      convertDirBtns: Array.from(rootEl.querySelectorAll('[data-direction]')),
      pdf2imgView: rootEl.querySelector('#pi-pdf2img-view'),
      img2pdfView: rootEl.querySelector('#pi-img2pdf-view'),
      piControlsPdf2Img: rootEl.querySelector('#pi-controls-pdf2img'),
      piControlsImg2Pdf: rootEl.querySelector('#pi-controls-img2pdf'),
      pdf2imgFileInput: rootEl.querySelector('#pi-pdf-input'),
      pdf2imgDropZone: rootEl.querySelector('#pi-pdf-drop-zone'),
      pdf2imgChooseBtn: rootEl.querySelector('#pi-pdf-choose-btn'),
      pdf2imgDocHero: rootEl.querySelector('#pi-pdf-doc-hero'),
      pdf2imgDocName: rootEl.querySelector('#pi-pdf-doc-name'),
      pdf2imgDocPages: rootEl.querySelector('#pi-pdf-doc-pages'),
      pdf2imgDocSize: rootEl.querySelector('#pi-pdf-doc-size'),
      pdf2imgFormatBtns: Array.from(rootEl.querySelectorAll('[data-img-format]')),
      pdf2imgQualityGroup: rootEl.querySelector('#pi-quality-group'),
      pdf2imgQualitySlider: rootEl.querySelector('#pi-quality-slider'),
      pdf2imgQualityValue: rootEl.querySelector('#pi-quality-value'),
      pdf2imgScaleSelect: rootEl.querySelector('#pi-scale-select'),
      pdf2imgScopeBtns: Array.from(rootEl.querySelectorAll('[data-page-scope]')),
      pdf2imgRangeWrap: rootEl.querySelector('#pi-range-wrap'),
      pdf2imgRangeInput: rootEl.querySelector('#pi-range-input'),
      pdf2imgError: rootEl.querySelector('#pi-error'),
      pdf2imgProgressWrap: rootEl.querySelector('#pi-progress-wrap'),
      pdf2imgProgressLabel: rootEl.querySelector('#pi-progress-label'),
      pdf2imgProgress: rootEl.querySelector('#pi-progress'),
      pdf2imgRunBtn: rootEl.querySelector('#pi-pdf2img-run'),
      pdf2imgClearBtn: rootEl.querySelector('#pi-pdf-clear'),
      imgFileInput: rootEl.querySelector('#pi-img-input'),
      imgToolbar: rootEl.querySelector('#pi-img-toolbar'),
      imgSummary: rootEl.querySelector('#pi-img-summary'),
      imgAddMoreBtn: rootEl.querySelector('#pi-img-add-more'),
      imgDropZone: rootEl.querySelector('#pi-img-drop-zone'),
      imgChooseBtn: rootEl.querySelector('#pi-img-choose-btn'),
      imgQueueWrap: rootEl.querySelector('#pi-img-queue-wrap'),
      imgQueueList: rootEl.querySelector('#pi-img-list'),
      imgPageSizeBtns: Array.from(rootEl.querySelectorAll('[data-page-size]')),
      img2pdfRunBtn: rootEl.querySelector('#pi-img2pdf-run'),
      imgClearBtn: rootEl.querySelector('#pi-img-clear')
    };

    bindEvents();
    syncViewerUI();
    renderMergeList();
    syncSplitUI();
    syncCompressUI();
    renderImageQueue();
    syncConvertUI();
    updateMemoryStatus();
  }

  function onActivate() {
    moduleActive = true;
    updateMemoryStatus();
    if (activeSubTab === 'viewer' && viewer.pdfDoc) {
      renderActiveViewerPage();
    }
  }

  function onDeactivate() {
    moduleActive = false;
    // Free PDF.js doc, canvases, Object URLs, and buffers when leaving PDF Suite tab
    releaseAllResources();
  }

  function cleanup() {
    moduleActive = false;
    window.removeEventListener('keydown', handleKeyDown);
    releaseAllResources();
  }

  window.AppShell.registerModule('pdf', {
    mount,
    onActivate,
    onDeactivate,
    cleanup
  });
})();
