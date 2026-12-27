/* ==========================================================================
   NeuKit - Phase 1: Offline Image & Extension Converter
   Pure HTML5 <canvas> + zero external libraries.
   Supports: PNG, JPG, JPEG, WebP, BMP, GIF (first frame)
   Exports:  PNG, JPG, WebP, ICO (32x32, 64x64, 256x256 PNG-in-ICO)
   Low-RAM:  All Object URLs & offscreen canvases are released after export.
   ========================================================================== */

(function () {
  'use strict';

  const SUPPORTED_EXTS = ['png', 'jpg', 'jpeg', 'webp', 'bmp', 'gif'];
  const MIME_BY_EXT = {
    png: 'image/png',
    jpg: 'image/jpeg',
    jpeg: 'image/jpeg',
    webp: 'image/webp',
    bmp: 'image/bmp',
    gif: 'image/gif',
    ico: 'image/x-icon'
  };

  const TARGET_FORMATS = [
    { id: 'png', label: 'PNG', desc: 'Lossless alpha', ext: 'png', mime: 'image/png', hasQuality: false },
    { id: 'jpg', label: 'JPG', desc: 'Compact photo', ext: 'jpg', mime: 'image/jpeg', hasQuality: true },
    { id: 'webp', label: 'WebP', desc: 'Modern small', ext: 'webp', mime: 'image/webp', hasQuality: true },
    { id: 'ico', label: 'ICO', desc: 'Windows icon', ext: 'ico', mime: 'image/x-icon', hasQuality: false }
  ];

  const ICO_SIZES = [32, 64, 256];
  const MAX_DIMENSION = 8192;
  const HIGH_RAM_WARN_DIM = 4096;
  const ESTIMATE_DEBOUNCE_MS = 180;

  let shell = null;
  let rootEl = null;
  let refs = {};

  // Active converter state
  const state = {
    sourceBitmap: null,     // ImageBitmap (preferred) for fast low-overhead redraws
    sourceImageEl: null,    // HTMLImageElement fallback when ImageBitmap unavailable
    sourceName: '',
    sourceBaseName: '',
    sourceExt: '',
    sourceBytes: 0,
    sourceWidth: 0,
    sourceHeight: 0,
    originalPreviewUrl: null,
    convertedPreviewUrl: null,
    convertedBytes: 0,
    convertedWidth: 0,
    convertedHeight: 0,
    previewMode: 'converted', // 'converted' | 'original'
    format: 'webp',           // 'png' | 'jpg' | 'webp' | 'ico'
    icoSize: 256,             // 32 | 64 | 256
    quality: 85,              // 10..100
    jpgMatte: '#ffffff',      // '#ffffff' | '#000000'
    resizeWidth: 0,
    resizeHeight: 0,
    lockAspect: true,
    busy: false,
    lastExport: null          // Tiny metadata object kept after RAM cleanup
  };

  // Strict resource tracking for 4GB RAM systems
  const activeObjectUrls = new Set();
  const activeCanvases = new Set();
  let estimateTimer = null;
  let estimateJobToken = 0;

  // ========================================================================
  // Memory & Canvas Lifecycle Helpers
  // ========================================================================

  function createTrackedUrl(blob) {
    const url = URL.createObjectURL(blob);
    activeObjectUrls.add(url);
    updateMemoryIndicator();
    return url;
  }

  function revokeTrackedUrl(url) {
    if (!url) return;
    if (activeObjectUrls.has(url)) {
      URL.revokeObjectURL(url);
      activeObjectUrls.delete(url);
      updateMemoryIndicator();
    } else {
      URL.revokeObjectURL(url);
    }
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
      // Setting dimensions to 0 immediately drops Chromium/WebView2 backing buffer
      canvas.width = 0;
      canvas.height = 0;
    } finally {
      activeCanvases.delete(canvas);
    }
  }

  function releaseSourceImage() {
    if (state.sourceBitmap) {
      try {
        state.sourceBitmap.close();
      } catch (_) {
        // Ignore already-closed bitmap
      }
      state.sourceBitmap = null;
    }
    if (state.sourceImageEl) {
      state.sourceImageEl.removeAttribute('src');
      state.sourceImageEl = null;
    }
  }

  function releaseAllResources() {
    if (estimateTimer) {
      clearTimeout(estimateTimer);
      estimateTimer = null;
    }
    estimateJobToken += 1;

    if (refs.previewImage) {
      refs.previewImage.removeAttribute('src');
    }

    // Revoke every tracked Blob/Object URL
    Array.from(activeObjectUrls).forEach((url) => {
      try {
        URL.revokeObjectURL(url);
      } catch (_) {
        // Ignore revoke errors
      }
      activeObjectUrls.delete(url);
    });

    state.originalPreviewUrl = null;
    state.convertedPreviewUrl = null;

    // Clear any lingering offscreen canvases
    Array.from(activeCanvases).forEach((canvas) => clearCanvas(canvas));

    // Drop decoded source image bitmap / element
    releaseSourceImage();

    // Reset image metadata state
    state.sourceName = '';
    state.sourceBaseName = '';
    state.sourceExt = '';
    state.sourceBytes = 0;
    state.sourceWidth = 0;
    state.sourceHeight = 0;
    state.convertedBytes = 0;
    state.convertedWidth = 0;
    state.convertedHeight = 0;
    state.resizeWidth = 0;
    state.resizeHeight = 0;

    updateMemoryIndicator();
  }

  function updateMemoryIndicator() {
    if (!shell) return;
    const urlCount = activeObjectUrls.size;
    const canvasCount = activeCanvases.size;
    if (urlCount === 0 && canvasCount === 0 && !state.sourceBitmap && !state.sourceImageEl) {
      shell.setMemoryStatus('Idle · 0 buffers');
    } else {
      shell.setMemoryStatus(urlCount + ' URL' + (urlCount === 1 ? '' : 's') + ' active');
    }
  }

  // ========================================================================
  // Formatting & File Helpers
  // ========================================================================

  function formatBytes(bytes) {
    if (!Number.isFinite(bytes) || bytes <= 0) return '0 B';
    if (bytes < 1024) return bytes + ' B';
    const units = ['KB', 'MB', 'GB'];
    let value = bytes / 1024;
    let unitIndex = 0;
    while (value >= 1024 && unitIndex < units.length - 1) {
      value /= 1024;
      unitIndex += 1;
    }
    return value.toFixed(value >= 100 ? 0 : value >= 10 ? 1 : 2) + ' ' + units[unitIndex];
  }

  function getFileNameFromPath(filePath) {
    const normalized = String(filePath || '').replace(/\\/g, '/');
    const idx = normalized.lastIndexOf('/');
    return idx >= 0 ? normalized.slice(idx + 1) : normalized;
  }

  function splitFileName(fileName) {
    const dot = fileName.lastIndexOf('.');
    if (dot <= 0) {
      return { base: fileName || 'image', ext: '' };
    }
    return {
      base: fileName.slice(0, dot),
      ext: fileName.slice(dot + 1).toLowerCase()
    };
  }

  function getFormatSpec(formatId) {
    return TARGET_FORMATS.find((f) => f.id === formatId) || TARGET_FORMATS[0];
  }

  function sanitizeDimension(value, fallback) {
    const num = Math.round(Number(value));
    if (!Number.isFinite(num) || num < 1) return fallback;
    return Math.min(MAX_DIMENSION, num);
  }

  function getSuggestedOutputName() {
    const spec = getFormatSpec(state.format);
    const suffix = state.format === 'ico' ? '-' + state.icoSize : '';
    const base = state.sourceBaseName || 'converted';
    return base + suffix + '.' + spec.ext;
  }

  function isSupportedFile(fileName, mimeType) {
    const { ext } = splitFileName(fileName);
    if (SUPPORTED_EXTS.includes(ext)) return true;
    if (mimeType && Object.values(MIME_BY_EXT).includes(mimeType.toLowerCase())) {
      return mimeType.toLowerCase() !== 'image/x-icon';
    }
    return false;
  }

  function hasLoadedImage() {
    return Boolean(state.sourceBitmap || state.sourceImageEl);
  }

  // ========================================================================
  // Pure-JS Canvas Encoding & PNG-in-ICO Binary Builder
  // ========================================================================

  function canvasToBlob(canvas, mimeType, quality) {
    return new Promise((resolve, reject) => {
      canvas.toBlob(
        (blob) => {
          if (blob) {
            resolve(blob);
          } else {
            reject(new Error('Canvas encoding failed for ' + mimeType));
          }
        },
        mimeType,
        quality
      );
    });
  }

  /**
   * Builds a valid single-image Windows ICO file wrapping a PNG payload.
   * Supported by Windows Vista/7/8/10/11, macOS, Linux, and modern browsers.
   * Per ICO spec: width/height byte 0 represents 256px.
   */
  function encodePngToIcoBuffer(pngArrayBuffer, size) {
    const pngBytes = new Uint8Array(pngArrayBuffer);
    const headerSize = 6 + 16; // ICONDIR (6) + ICONDIRENTRY (16)
    const buffer = new ArrayBuffer(headerSize + pngBytes.byteLength);
    const view = new DataView(buffer);

    // ICONDIR header (little-endian)
    view.setUint16(0, 0, true); // Reserved (must be 0)
    view.setUint16(2, 1, true); // Resource type (1 = ICO)
    view.setUint16(4, 1, true); // Number of images

    // ICONDIRENTRY (16 bytes)
    const dimByte = size >= 256 ? 0 : size;
    view.setUint8(6, dimByte);                    // Width
    view.setUint8(7, dimByte);                    // Height
    view.setUint8(8, 0);                          // Color palette count (0 = >=8bpp)
    view.setUint8(9, 0);                          // Reserved
    view.setUint16(10, 1, true);                  // Color planes
    view.setUint16(12, 32, true);                 // Bits per pixel
    view.setUint32(14, pngBytes.byteLength, true); // Size of PNG payload
    view.setUint32(18, headerSize, true);         // Byte offset of PNG payload

    // Copy PNG data right after directory entry
    new Uint8Array(buffer, headerSize).set(pngBytes);
    return buffer;
  }

  function getActiveSourceDrawable() {
    return state.sourceBitmap || state.sourceImageEl;
  }

  async function encodeCurrentImage() {
    const drawable = getActiveSourceDrawable();
    if (!drawable) {
      throw new Error('No image loaded');
    }

    const spec = getFormatSpec(state.format);
    let outW = 0;
    let outH = 0;
    let canvas = null;

    try {
      if (state.format === 'ico') {
        const size = state.icoSize;
        outW = size;
        outH = size;
        canvas = createOffscreenCanvas(size, size);
        const ctx = canvas.getContext('2d');
        ctx.clearRect(0, 0, size, size);
        ctx.imageSmoothingEnabled = true;
        ctx.imageSmoothingQuality = 'high';

        // Aspect-fit (contain) centered on transparent square icon canvas
        const scale = Math.min(size / state.sourceWidth, size / state.sourceHeight);
        const drawW = Math.max(1, Math.round(state.sourceWidth * scale));
        const drawH = Math.max(1, Math.round(state.sourceHeight * scale));
        const offsetX = Math.floor((size - drawW) / 2);
        const offsetY = Math.floor((size - drawH) / 2);
        ctx.drawImage(drawable, offsetX, offsetY, drawW, drawH);

        const pngBlob = await canvasToBlob(canvas, 'image/png');
        const pngBuffer = await pngBlob.arrayBuffer();
        const icoBuffer = encodePngToIcoBuffer(pngBuffer, size);

        return {
          blob: new Blob([icoBuffer], { type: spec.mime }),
          arrayBuffer: icoBuffer,
          previewBlob: pngBlob,
          width: outW,
          height: outH,
          ext: spec.ext,
          label: spec.label
        };
      }

      outW = sanitizeDimension(state.resizeWidth, state.sourceWidth);
      outH = sanitizeDimension(state.resizeHeight, state.sourceHeight);
      canvas = createOffscreenCanvas(outW, outH);
      const ctx = canvas.getContext('2d', { alpha: state.format !== 'jpg' });
      ctx.imageSmoothingEnabled = true;
      ctx.imageSmoothingQuality = 'high';

      if (state.format === 'jpg') {
        // Fill matte background so transparent PNG/WebP/GIF images convert cleanly
        ctx.fillStyle = state.jpgMatte;
        ctx.fillRect(0, 0, outW, outH);
      } else {
        ctx.clearRect(0, 0, outW, outH);
      }

      ctx.drawImage(drawable, 0, 0, outW, outH);
      const qualityArg = spec.hasQuality ? Math.min(1, Math.max(0.1, state.quality / 100)) : undefined;
      const blob = await canvasToBlob(canvas, spec.mime, qualityArg);

      return {
        blob,
        arrayBuffer: null,
        previewBlob: blob,
        width: outW,
        height: outH,
        ext: spec.ext,
        label: spec.label
      };
    } finally {
      // Immediately clear and release the offscreen canvas buffer
      clearCanvas(canvas);
    }
  }

  // ========================================================================
  // Image Decoding & Input Loading
  // ========================================================================

  async function decodeImageBlob(blob) {
    if (typeof window.createImageBitmap === 'function') {
      try {
        const bitmap = await window.createImageBitmap(blob);
        return { bitmap, imageEl: null, width: bitmap.width, height: bitmap.height };
      } catch (_) {
        // Fall through to HTMLImageElement decoder (handles edge-case BMPs)
      }
    }

    const tempUrl = createTrackedUrl(blob);
    try {
      const img = new Image();
      img.decoding = 'async';
      await new Promise((resolve, reject) => {
        img.addEventListener('load', () => resolve(), { once: true });
        img.addEventListener('error', () => reject(new Error('Could not decode image file.')), { once: true });
        img.src = tempUrl;
      });
      return { bitmap: null, imageEl: img, width: img.naturalWidth, height: img.naturalHeight };
    } finally {
      revokeTrackedUrl(tempUrl);
    }
  }

  async function loadImageFromBlob(blob, fileName, knownSize) {
    if (!isSupportedFile(fileName, blob.type)) {
      shell.toast('Unsupported format. Use PNG, JPG, JPEG, WebP, BMP, or GIF.', 'warning');
      return;
    }

    shell.setStatus('Decoding image...', 'working');
    try {
      const decoded = await decodeImageBlob(blob);

      // Clear previous buffers before attaching the new image
      releaseAllResources();
      state.lastExport = null;

      const { base, ext } = splitFileName(fileName);
      state.sourceBitmap = decoded.bitmap;
      state.sourceImageEl = decoded.imageEl;
      state.sourceName = fileName;
      state.sourceBaseName = base;
      state.sourceExt = ext || (blob.type.split('/')[1] || 'img');
      state.sourceBytes = Number.isFinite(knownSize) && knownSize > 0 ? knownSize : blob.size;
      state.sourceWidth = decoded.width;
      state.sourceHeight = decoded.height;
      state.resizeWidth = decoded.width;
      state.resizeHeight = decoded.height;
      state.originalPreviewUrl = createTrackedUrl(blob);

      syncUI();
      await runEstimateNow();
      shell.setStatus('Offline Ready', 'ready');
    } catch (err) {
      console.error(err);
      shell.setStatus('Could not read image', 'error', 3500);
      shell.toast(err.message || 'Failed to decode selected image.', 'error');
    }
  }

  async function openFilePicker() {
    if (shell.isNeutralino()) {
      try {
        const entries = await window.Neutralino.os.showOpenDialog('Select an image to convert', {
          multiSelections: false,
          filters: [
            { name: 'Images', extensions: SUPPORTED_EXTS }
          ]
        });

        if (!entries || entries.length === 0) return;

        const filePath = entries[0];
        const fileName = getFileNameFromPath(filePath);
        const { ext } = splitFileName(fileName);
        if (!SUPPORTED_EXTS.includes(ext)) {
          shell.toast('Unsupported file extension: .' + ext, 'warning');
          return;
        }

        shell.setStatus('Reading file...', 'working');
        let buffer = await window.Neutralino.filesystem.readBinaryFile(filePath);
        const byteLength = buffer.byteLength;
        const mime = MIME_BY_EXT[ext] || 'application/octet-stream';
        const blob = new Blob([buffer], { type: mime });
        buffer = null; // Drop raw ArrayBuffer reference early

        await loadImageFromBlob(blob, fileName, byteLength);
      } catch (err) {
        console.error(err);
        shell.setStatus('Open dialog failed', 'error', 3500);
        shell.toast('Failed to open file via native dialog.', 'error');
      }
      return;
    }

    // Browser preview fallback
    if (refs.fileInput) {
      refs.fileInput.value = '';
      refs.fileInput.click();
    }
  }

  // ========================================================================
  // Debounced Preview & Size Estimation
  // ========================================================================

  function scheduleEstimate() {
    if (!hasLoadedImage()) return;
    if (estimateTimer) {
      clearTimeout(estimateTimer);
    }
    estimateTimer = setTimeout(() => {
      estimateTimer = null;
      runEstimateNow();
    }, ESTIMATE_DEBOUNCE_MS);
  }

  async function runEstimateNow() {
    if (!hasLoadedImage()) return;

    const myToken = ++estimateJobToken;
    refs.afterSize.textContent = '...';
    refs.deltaBadge.textContent = 'Calculating';
    refs.deltaBadge.className = 'delta-badge is-neutral';

    try {
      const result = await encodeCurrentImage();

      // Ignore stale results if user changed settings mid-encode
      if (myToken !== estimateJobToken || !hasLoadedImage()) {
        return;
      }

      const prevConvertedUrl = state.convertedPreviewUrl;
      state.convertedPreviewUrl = createTrackedUrl(result.previewBlob);
      state.convertedBytes = result.blob.size;
      state.convertedWidth = result.width;
      state.convertedHeight = result.height;

      // Update preview immediately before revoking the old URL so no flicker occurs
      updatePreviewDisplay();
      if (prevConvertedUrl) {
        revokeTrackedUrl(prevConvertedUrl);
      }

      updateComparisonStrip();
      updateMemoryIndicator();
    } catch (err) {
      if (myToken !== estimateJobToken) return;
      console.error(err);
      refs.afterSize.textContent = 'Error';
      refs.deltaBadge.textContent = 'Failed';
      refs.deltaBadge.className = 'delta-badge is-larger';
    }
  }

  // ========================================================================
  // Export & Immediate Low-RAM Cleanup
  // ========================================================================

  function ensureExtension(filePath, ext) {
    const cleanExt = '.' + ext.toLowerCase();
    return filePath.toLowerCase().endsWith(cleanExt) ? filePath : filePath + cleanExt;
  }

  async function exportImage() {
    if (!hasLoadedImage() || state.busy) return;

    state.busy = true;
    refs.exportBtn.disabled = true;
    refs.exportBtnLabel.textContent = 'Converting...';
    shell.setStatus('Converting image...', 'working');

    let result = null;
    let exportArrayBuffer = null;
    let downloadUrl = null;
    let savedSuccessfully = false;
    let savedLocationLabel = '';

    const beforeBytes = state.sourceBytes;
    const targetExt = state.format;
    const suggestedName = getSuggestedOutputName();

    try {
      result = await encodeCurrentImage();

      if (shell.isNeutralino()) {
        const spec = getFormatSpec(targetExt);
        const chosenPath = await window.Neutralino.os.showSaveDialog('Save converted image', {
          defaultPath: suggestedName,
          filters: [{ name: spec.label + ' Image', extensions: [spec.ext] }]
        });

        if (!chosenPath) {
          shell.setStatus('Offline Ready', 'ready');
          return;
        }

        const finalPath = ensureExtension(chosenPath, spec.ext);
        exportArrayBuffer = result.arrayBuffer || (await result.blob.arrayBuffer());

        shell.setStatus('Saving to disk...', 'working');
        await window.Neutralino.filesystem.writeBinaryFile(finalPath, exportArrayBuffer);

        savedSuccessfully = true;
        savedLocationLabel = getFileNameFromPath(finalPath);
      } else {
        // Browser download fallback
        downloadUrl = createTrackedUrl(result.blob);
        const link = document.createElement('a');
        link.href = downloadUrl;
        link.download = suggestedName;
        link.hidden = true;
        document.body.appendChild(link);
        link.click();
        document.body.removeChild(link);

        savedSuccessfully = true;
        savedLocationLabel = suggestedName;
      }

      if (savedSuccessfully) {
        const deltaText = formatDeltaText(beforeBytes, result.blob.size);
        state.lastExport = {
          fileName: savedLocationLabel,
          format: result.label,
          dimensions: result.width + 'x' + result.height,
          afterSize: formatBytes(result.blob.size),
          delta: deltaText
        };
      }
    } catch (err) {
      console.error(err);
      shell.setStatus('Export failed', 'error', 4000);
      shell.toast(err.message || 'Failed to export image.', 'error');
    } finally {
      // Null out heavy binary references immediately
      const keepSessionOnCancel = !savedSuccessfully;
      result = null;
      exportArrayBuffer = null;

      if (downloadUrl) {
        // Revoke download URL after current macrotask so browser initiates save cleanly
        const urlToRevoke = downloadUrl;
        downloadUrl = null;
        setTimeout(() => revokeTrackedUrl(urlToRevoke), 0);
      }

      state.busy = false;
      refs.exportBtnLabel.textContent = 'Convert & Save';

      if (savedSuccessfully) {
        // Strict Low-RAM rule: revoke all Blob/Object URLs and clear offscreen buffers immediately
        releaseAllResources();
        syncUI();
        shell.setStatus('Saved & memory cleared', 'ready', 3800);
        shell.toast('Saved ' + savedLocationLabel + '. Buffers released.', 'success');
      } else if (keepSessionOnCancel) {
        refs.exportBtn.disabled = !hasLoadedImage();
        updateMemoryIndicator();
      }
    }
  }

  function formatDeltaText(beforeBytes, afterBytes) {
    if (!beforeBytes || !afterBytes) return '0%';
    const pct = ((afterBytes - beforeBytes) / beforeBytes) * 100;
    const sign = pct > 0 ? '+' : '';
    return sign + pct.toFixed(Math.abs(pct) >= 10 ? 0 : 1) + '%';
  }

  // ========================================================================
  // UI Rendering & Updates
  // ========================================================================

  function updatePreviewDisplay() {
    if (!hasLoadedImage()) {
      refs.previewImage.removeAttribute('src');
      return;
    }

    const useConverted = state.previewMode === 'converted' && Boolean(state.convertedPreviewUrl);
    const nextUrl = useConverted ? state.convertedPreviewUrl : state.originalPreviewUrl;
    if (nextUrl && refs.previewImage.getAttribute('src') !== nextUrl) {
      refs.previewImage.setAttribute('src', nextUrl);
    }

    const showPixelated = useConverted && state.format === 'ico' && state.icoSize <= 64;
    refs.previewImage.classList.toggle('is-pixelated', showPixelated);

    if (useConverted) {
      refs.previewBadge.textContent =
        state.format.toUpperCase() + ' · ' + state.convertedWidth + 'x' + state.convertedHeight;
    } else {
      refs.previewBadge.textContent =
        'ORIGINAL · ' + state.sourceWidth + 'x' + state.sourceHeight;
    }

    refs.previewToggleBtns.forEach((btn) => {
      btn.classList.toggle('is-active', btn.dataset.preview === state.previewMode);
    });
  }

  function updateComparisonStrip() {
    const isGif = state.sourceExt === 'gif';
    refs.beforeSize.textContent = formatBytes(state.sourceBytes);
    refs.beforeSub.textContent =
      state.sourceExt.toUpperCase() +
      ' · ' +
      state.sourceWidth +
      'x' +
      state.sourceHeight +
      (isGif ? ' (frame 1)' : '');

    refs.afterSize.textContent = state.convertedBytes ? formatBytes(state.convertedBytes) : '--';
    const spec = getFormatSpec(state.format);
    refs.afterSub.textContent =
      spec.label +
      ' · ' +
      (state.convertedWidth || '--') +
      'x' +
      (state.convertedHeight || '--');

    if (state.sourceBytes > 0 && state.convertedBytes > 0) {
      const pct = ((state.convertedBytes - state.sourceBytes) / state.sourceBytes) * 100;
      refs.deltaBadge.textContent = formatDeltaText(state.sourceBytes, state.convertedBytes);
      if (pct < -0.5) {
        refs.deltaBadge.className = 'delta-badge is-smaller';
      } else if (pct > 0.5) {
        refs.deltaBadge.className = 'delta-badge is-larger';
      } else {
        refs.deltaBadge.className = 'delta-badge is-neutral';
      }
    } else {
      refs.deltaBadge.textContent = '--';
      refs.deltaBadge.className = 'delta-badge is-neutral';
    }
  }

  function updateResizeWarning() {
    const w = state.resizeWidth;
    const h = state.resizeHeight;
    if (!hasLoadedImage() || state.format === 'ico') {
      refs.resizeWarning.hidden = true;
      return;
    }
    if (w > HIGH_RAM_WARN_DIM || h > HIGH_RAM_WARN_DIM) {
      refs.resizeWarning.textContent = 'Large output dimensions use more RAM on 4GB systems (max ' + MAX_DIMENSION + 'px).';
      refs.resizeWarning.hidden = false;
    } else if (w > state.sourceWidth || h > state.sourceHeight) {
      refs.resizeWarning.textContent = 'Upscaling above original size (' + state.sourceWidth + 'x' + state.sourceHeight + ').';
      refs.resizeWarning.hidden = false;
    } else {
      refs.resizeWarning.hidden = true;
    }
  }

  function syncUI() {
    const loaded = hasLoadedImage();
    const spec = getFormatSpec(state.format);
    const isIco = state.format === 'ico';
    const isJpg = state.format === 'jpg';

    // Stage visibility
    refs.dropZone.hidden = loaded;
    refs.previewWorkspace.hidden = !loaded;
    refs.headerOpenBtn.hidden = !loaded;
    refs.headerClearBtn.hidden = !loaded;

    // Post-export confirmation banner inside empty drop zone
    if (!loaded && state.lastExport) {
      refs.exportBanner.hidden = false;
      refs.exportBannerMeta.textContent =
        state.lastExport.fileName +
        ' · ' +
        state.lastExport.format +
        ' ' +
        state.lastExport.dimensions +
        ' · ' +
        state.lastExport.afterSize +
        ' (' +
        state.lastExport.delta +
        ') · RAM released';
    } else {
      refs.exportBanner.hidden = true;
    }

    if (loaded) {
      refs.fileName.textContent = state.sourceName;
      refs.fileTypeChip.textContent = state.sourceExt.toUpperCase();
      updatePreviewDisplay();
      updateComparisonStrip();
    }

    // Format buttons
    refs.formatBtns.forEach((btn) => {
      const active = btn.dataset.format === state.format;
      btn.classList.toggle('is-active', active);
      btn.setAttribute('aria-pressed', active ? 'true' : 'false');
    });

    // ICO size controls
    refs.icoGroup.hidden = !isIco;
    refs.icoSizeBtns.forEach((btn) => {
      const size = Number(btn.dataset.size);
      const active = size === state.icoSize;
      btn.classList.toggle('is-active', active);
      btn.setAttribute('aria-pressed', active ? 'true' : 'false');
    });

    // Quality slider
    refs.qualityValue.textContent = spec.hasQuality ? state.quality + '%' : 'Lossless';
    refs.qualitySlider.disabled = !spec.hasQuality;
    refs.qualitySlider.value = String(state.quality);
    refs.qualityNote.hidden = spec.hasQuality;
    refs.qualityPresetBtns.forEach((btn) => {
      btn.disabled = !spec.hasQuality;
      btn.classList.toggle('is-active', spec.hasQuality && Number(btn.dataset.quality) === state.quality);
    });

    // JPG matte color group
    refs.matteGroup.hidden = !isJpg;
    refs.matteBtns.forEach((btn) => {
      btn.classList.toggle('is-active', btn.dataset.matte === state.jpgMatte);
    });

    // Resize inputs
    refs.widthInput.disabled = !loaded || isIco;
    refs.heightInput.disabled = !loaded || isIco;
    refs.lockAspectBtn.disabled = !loaded || isIco;
    refs.resetSizeBtn.disabled = !loaded || isIco;
    refs.lockAspectBtn.classList.toggle('is-locked', state.lockAspect);
    refs.lockAspectBtn.setAttribute('aria-pressed', state.lockAspect ? 'true' : 'false');
    refs.lockIconClosed.hidden = !state.lockAspect;
    refs.lockIconOpen.hidden = state.lockAspect;
    refs.resizeIcoNote.hidden = !isIco;

    if (loaded && !isIco) {
      if (document.activeElement !== refs.widthInput) {
        refs.widthInput.value = String(state.resizeWidth);
      }
      if (document.activeElement !== refs.heightInput) {
        refs.heightInput.value = String(state.resizeHeight);
      }
    } else if (isIco) {
      refs.widthInput.value = String(state.icoSize);
      refs.heightInput.value = String(state.icoSize);
    } else {
      refs.widthInput.value = '';
      refs.heightInput.value = '';
    }

    updateResizeWarning();

    // Export button state
    refs.exportBtn.disabled = !loaded || state.busy;
  }

  // ========================================================================
  // DOM Template (zero inline styles, zero emojis, inline SVGs only)
  // ========================================================================

  function buildTemplate() {
    return `
      <header class="converter-header">
        <div class="converter-heading">
          <h1 class="converter-title">Image Converter</h1>
          <p class="converter-subtitle">Convert, resize, and encode locally with zero uploads.</p>
        </div>
        <div class="converter-header-actions">
          <button id="cv-header-open" class="btn btn-secondary btn-sm" type="button" hidden>
            <svg viewBox="0 0 24 24" width="15" height="15" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true">
              <path d="M21 15v4a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2v-4"></path>
              <polyline points="17 8 12 3 7 8"></polyline>
              <line x1="12" y1="3" x2="12" y2="15"></line>
            </svg>
            <span>Open Image</span>
          </button>
          <button id="cv-header-clear" class="btn btn-ghost btn-sm" type="button" hidden>
            <svg viewBox="0 0 24 24" width="15" height="15" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true">
              <line x1="18" y1="6" x2="6" y2="18"></line>
              <line x1="6" y1="6" x2="18" y2="18"></line>
            </svg>
            <span>Clear</span>
          </button>
        </div>
      </header>

      <div class="converter-grid">
        <!-- Left Stage: Drop Zone / Preview -->
        <section id="cv-stage" class="stage-panel" aria-label="Image preview stage">
          <input
            id="cv-file-input"
            type="file"
            accept=".png,.jpg,.jpeg,.webp,.bmp,.gif,image/png,image/jpeg,image/webp,image/bmp,image/gif"
            hidden
          >

          <!-- Empty / Drop State -->
          <div id="cv-drop-zone" class="drop-zone" role="button" tabindex="0" aria-label="Drop an image here or click to choose a file">
            <div id="cv-export-banner" class="export-complete-banner" hidden>
              <div class="export-complete-icon" aria-hidden="true">
                <svg viewBox="0 0 24 24" width="16" height="16" fill="none" stroke="currentColor" stroke-width="2.5" stroke-linecap="round" stroke-linejoin="round">
                  <polyline points="20 6 9 17 4 12"></polyline>
                </svg>
              </div>
              <div class="export-complete-body">
                <p class="export-complete-title">Export complete</p>
                <p id="cv-export-banner-meta" class="export-complete-meta"></p>
              </div>
            </div>

            <div class="drop-icon" aria-hidden="true">
              <svg viewBox="0 0 24 24" width="26" height="26" fill="none" stroke="currentColor" stroke-width="1.7" stroke-linecap="round" stroke-linejoin="round">
                <path d="M21 15v4a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2v-4"></path>
                <polyline points="17 8 12 3 7 8"></polyline>
                <line x1="12" y1="3" x2="12" y2="15"></line>
              </svg>
            </div>
            <h2 class="drop-title">Drop an image here</h2>
            <p class="drop-hint">or browse directly from your computer</p>
            <div class="drop-actions">
              <button id="cv-choose-btn" class="btn btn-primary" type="button">
                <svg viewBox="0 0 24 24" width="16" height="16" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true">
                  <path d="M22 19a2 2 0 0 1-2 2H4a2 2 0 0 1-2-2V5a2 2 0 0 1 2-2h5l2 3h9a2 2 0 0 1 2 2z"></path>
                </svg>
                <span>Choose Image</span>
              </button>
            </div>
            <div class="format-pills" aria-label="Supported input formats">
              <span class="format-pill">PNG</span>
              <span class="format-pill">JPG</span>
              <span class="format-pill">JPEG</span>
              <span class="format-pill">WebP</span>
              <span class="format-pill">BMP</span>
              <span class="format-pill">GIF (1st frame)</span>
            </div>
          </div>

          <!-- Loaded Preview State -->
          <div id="cv-preview-workspace" class="preview-workspace" hidden>
            <div class="preview-toolbar">
              <div class="file-meta-header">
                <span id="cv-file-name" class="file-name"></span>
                <span id="cv-file-type-chip" class="file-type-chip"></span>
              </div>
              <div class="segmented" role="group" aria-label="Preview source">
                <button class="segmented-btn" type="button" data-preview="original">Original</button>
                <button class="segmented-btn is-active" type="button" data-preview="converted">Converted</button>
              </div>
            </div>

            <div class="preview-canvas-wrap">
              <span id="cv-preview-badge" class="preview-badge"></span>
              <img id="cv-preview-image" class="preview-image" alt="Image preview">
            </div>

            <div class="compare-strip" aria-label="Before and after comparison">
              <div class="compare-card">
                <span class="compare-label">Before</span>
                <div class="compare-size-row">
                  <span id="cv-before-size" class="compare-size">--</span>
                </div>
                <span id="cv-before-sub" class="compare-sub">--</span>
              </div>

              <div class="compare-arrow" aria-hidden="true">
                <svg viewBox="0 0 24 24" width="14" height="14" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round">
                  <line x1="5" y1="12" x2="19" y2="12"></line>
                  <polyline points="12 5 19 12 12 19"></polyline>
                </svg>
              </div>

              <div class="compare-card is-after">
                <span class="compare-label">After (Est.)</span>
                <div class="compare-size-row">
                  <span id="cv-delta-badge" class="delta-badge is-neutral">--</span>
                  <span id="cv-after-size" class="compare-size">--</span>
                </div>
                <span id="cv-after-sub" class="compare-sub">--</span>
              </div>
            </div>
          </div>

          <div id="cv-drag-overlay" class="drag-overlay" hidden>
            <svg viewBox="0 0 24 24" width="28" height="28" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true">
              <path d="M21 15v4a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2v-4"></path>
              <polyline points="17 8 12 3 7 8"></polyline>
              <line x1="12" y1="3" x2="12" y2="15"></line>
            </svg>
            <span>Drop to replace image</span>
          </div>
        </section>

        <!-- Right Controls Panel -->
        <aside class="controls-panel" aria-label="Conversion settings">
          <!-- Format Selector -->
          <div class="control-group">
            <div class="control-label-row">
              <span class="control-label">Target Format</span>
            </div>
            <div class="format-grid" role="group" aria-label="Output format">
              ${TARGET_FORMATS.map((f) => `
                <button class="format-btn${f.id === state.format ? ' is-active' : ''}" type="button" data-format="${f.id}" aria-pressed="${f.id === state.format ? 'true' : 'false'}">
                  <span class="format-btn-name">${f.label}</span>
                  <span class="format-btn-desc">${f.desc}</span>
                </button>
              `).join('')}
            </div>
          </div>

          <!-- ICO Size Selector -->
          <div id="cv-ico-group" class="control-group" hidden>
            <div class="control-label-row">
              <span class="control-label">ICO Resolution</span>
              <span class="control-value">PNG-in-ICO</span>
            </div>
            <div class="ico-size-grid" role="group" aria-label="ICO size">
              ${ICO_SIZES.map((s) => `
                <button class="chip-btn${s === state.icoSize ? ' is-active' : ''}" type="button" data-size="${s}" aria-pressed="${s === state.icoSize ? 'true' : 'false'}">${s}x${s}</button>
              `).join('')}
            </div>
            <p class="control-note">Centered with aspect ratio preserved on a transparent square canvas.</p>
          </div>

          <!-- Quality Slider -->
          <div class="control-group">
            <div class="control-label-row">
              <label class="control-label" for="cv-quality-slider">Quality</label>
              <span id="cv-quality-value" class="control-value">85%</span>
            </div>
            <input
              id="cv-quality-slider"
              class="range-input"
              type="range"
              min="10"
              max="100"
              step="1"
              value="85"
            >
            <div class="quality-presets" role="group" aria-label="Quality presets">
              <button class="chip-btn" type="button" data-quality="60">60%</button>
              <button class="chip-btn" type="button" data-quality="80">80%</button>
              <button class="chip-btn" type="button" data-quality="95">95%</button>
            </div>
            <p id="cv-quality-note" class="control-note" hidden>Quality slider applies only to JPG and WebP outputs.</p>
          </div>

          <!-- JPG Background Matte -->
          <div id="cv-matte-group" class="control-group" hidden>
            <div class="control-label-row">
              <span class="control-label">Transparency Fill</span>
            </div>
            <div class="matte-row" role="group" aria-label="Background fill color for JPG">
              <button class="matte-btn is-active" type="button" data-matte="#ffffff">
                <span class="swatch swatch-white" aria-hidden="true"></span>
                <span>White</span>
              </button>
              <button class="matte-btn" type="button" data-matte="#000000">
                <span class="swatch swatch-black" aria-hidden="true"></span>
                <span>Black</span>
              </button>
            </div>
          </div>

          <!-- Optional Resize -->
          <div class="control-group">
            <div class="control-label-row">
              <span class="control-label">Resize</span>
              <button id="cv-reset-size" class="inline-link-btn" type="button" disabled>Reset</button>
            </div>
            <div class="resize-row">
              <div class="input-field">
                <label for="cv-width-input">Width</label>
                <div class="num-input-wrap">
                  <input id="cv-width-input" class="num-input" type="number" min="1" max="${MAX_DIMENSION}" inputmode="numeric" placeholder="--" disabled>
                  <span class="num-unit">px</span>
                </div>
              </div>

              <button id="cv-lock-aspect" class="lock-btn is-locked" type="button" title="Lock Aspect Ratio" aria-label="Lock Aspect Ratio" aria-pressed="true" disabled>
                <svg id="cv-lock-closed" viewBox="0 0 24 24" width="15" height="15" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true">
                  <rect x="4" y="11" width="16" height="10" rx="2"></rect>
                  <path d="M8 11V7a4 4 0 0 1 8 0v4"></path>
                </svg>
                <svg id="cv-lock-open" viewBox="0 0 24 24" width="15" height="15" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true" hidden>
                  <rect x="4" y="11" width="16" height="10" rx="2"></rect>
                  <path d="M8 11V7a4 4 0 0 1 7.6-1.7"></path>
                </svg>
              </button>

              <div class="input-field">
                <label for="cv-height-input">Height</label>
                <div class="num-input-wrap">
                  <input id="cv-height-input" class="num-input" type="number" min="1" max="${MAX_DIMENSION}" inputmode="numeric" placeholder="--" disabled>
                  <span class="num-unit">px</span>
                </div>
              </div>
            </div>
            <p id="cv-resize-ico-note" class="control-note" hidden>Locked to selected ICO resolution.</p>
            <p id="cv-resize-warning" class="control-warning" hidden></p>
          </div>

          <!-- Export Action -->
          <div class="export-actions">
            <button id="cv-export-btn" class="btn btn-primary btn-export" type="button" disabled>
              <svg viewBox="0 0 24 24" width="16" height="16" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true">
                <path d="M21 15v4a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2v-4"></path>
                <polyline points="7 10 12 15 17 10"></polyline>
                <line x1="12" y1="15" x2="12" y2="3"></line>
              </svg>
              <span id="cv-export-label">Convert &amp; Save</span>
            </button>
            <p class="export-hint">Revokes Object URLs and clears canvas RAM after save.</p>
          </div>
        </aside>
      </div>
    `;
  }

  // ========================================================================
  // Event Binding
  // ========================================================================

  function bindEvents() {
    let dragDepth = 0;

    refs.chooseBtn.addEventListener('click', (event) => {
      event.stopPropagation();
      openFilePicker();
    });

    refs.headerOpenBtn.addEventListener('click', openFilePicker);

    refs.headerClearBtn.addEventListener('click', () => {
      releaseAllResources();
      state.lastExport = null;
      syncUI();
      shell.setStatus('Offline Ready', 'ready');
    });

    refs.dropZone.addEventListener('click', openFilePicker);
    refs.dropZone.addEventListener('keydown', (event) => {
      if (event.key === 'Enter' || event.key === ' ') {
        event.preventDefault();
        openFilePicker();
      }
    });

    refs.fileInput.addEventListener('change', async () => {
      const file = refs.fileInput.files && refs.fileInput.files[0];
      if (!file) return;
      await loadImageFromBlob(file, file.name, file.size);
    });

    // Drag-and-drop across entire stage panel
    refs.stage.addEventListener('dragenter', (event) => {
      event.preventDefault();
      dragDepth += 1;
      refs.stage.classList.add('is-dragover');
      if (hasLoadedImage()) {
        refs.dragOverlay.hidden = false;
      }
    });

    refs.stage.addEventListener('dragover', (event) => {
      event.preventDefault();
      if (event.dataTransfer) {
        event.dataTransfer.dropEffect = 'copy';
      }
    });

    refs.stage.addEventListener('dragleave', (event) => {
      event.preventDefault();
      dragDepth = Math.max(0, dragDepth - 1);
      if (dragDepth === 0) {
        refs.stage.classList.remove('is-dragover');
        refs.dragOverlay.hidden = true;
      }
    });

    refs.stage.addEventListener('drop', async (event) => {
      event.preventDefault();
      dragDepth = 0;
      refs.stage.classList.remove('is-dragover');
      refs.dragOverlay.hidden = true;

      const files = event.dataTransfer && event.dataTransfer.files;
      if (!files || files.length === 0) return;
      const file = files[0];
      await loadImageFromBlob(file, file.name, file.size);
    });

    // Preview toggle (Original vs Converted)
    refs.previewToggleBtns.forEach((btn) => {
      btn.addEventListener('click', () => {
        state.previewMode = btn.dataset.preview;
        updatePreviewDisplay();
      });
    });

    // Target format buttons
    refs.formatBtns.forEach((btn) => {
      btn.addEventListener('click', () => {
        const nextFormat = btn.dataset.format;
        if (nextFormat === state.format) return;
        state.format = nextFormat;
        syncUI();
        scheduleEstimate();
      });
    });

    // ICO resolution buttons
    refs.icoSizeBtns.forEach((btn) => {
      btn.addEventListener('click', () => {
        const nextSize = Number(btn.dataset.size);
        if (!ICO_SIZES.includes(nextSize) || nextSize === state.icoSize) return;
        state.icoSize = nextSize;
        syncUI();
        scheduleEstimate();
      });
    });

    // Quality slider & quick presets
    refs.qualitySlider.addEventListener('input', () => {
      state.quality = Math.min(100, Math.max(10, Number(refs.qualitySlider.value)));
      refs.qualityValue.textContent = state.quality + '%';
      refs.qualityPresetBtns.forEach((btn) => {
        btn.classList.toggle('is-active', Number(btn.dataset.quality) === state.quality);
      });
      scheduleEstimate();
    });

    refs.qualityPresetBtns.forEach((btn) => {
      btn.addEventListener('click', () => {
        if (btn.disabled) return;
        state.quality = Number(btn.dataset.quality);
        syncUI();
        scheduleEstimate();
      });
    });

    // JPG transparency fill swatches
    refs.matteBtns.forEach((btn) => {
      btn.addEventListener('click', () => {
        state.jpgMatte = btn.dataset.matte;
        syncUI();
        scheduleEstimate();
      });
    });

    // Resize inputs with optional aspect ratio lock
    refs.widthInput.addEventListener('input', () => {
      if (!hasLoadedImage() || state.format === 'ico') return;
      const raw = Number(refs.widthInput.value);
      if (!Number.isFinite(raw) || raw < 1) return;
      const w = sanitizeDimension(raw, state.sourceWidth);
      state.resizeWidth = w;
      if (state.lockAspect && state.sourceWidth > 0) {
        state.resizeHeight = sanitizeDimension(
          (w / state.sourceWidth) * state.sourceHeight,
          state.sourceHeight
        );
        refs.heightInput.value = String(state.resizeHeight);
      }
      updateResizeWarning();
      scheduleEstimate();
    });

    refs.heightInput.addEventListener('input', () => {
      if (!hasLoadedImage() || state.format === 'ico') return;
      const raw = Number(refs.heightInput.value);
      if (!Number.isFinite(raw) || raw < 1) return;
      const h = sanitizeDimension(raw, state.sourceHeight);
      state.resizeHeight = h;
      if (state.lockAspect && state.sourceHeight > 0) {
        state.resizeWidth = sanitizeDimension(
          (h / state.sourceHeight) * state.sourceWidth,
          state.sourceWidth
        );
        refs.widthInput.value = String(state.resizeWidth);
      }
      updateResizeWarning();
      scheduleEstimate();
    });

    // Normalize on blur so fields never stay blank or out-of-range
    refs.widthInput.addEventListener('blur', () => {
      if (!hasLoadedImage() || state.format === 'ico') return;
      refs.widthInput.value = String(state.resizeWidth);
    });

    refs.heightInput.addEventListener('blur', () => {
      if (!hasLoadedImage() || state.format === 'ico') return;
      refs.heightInput.value = String(state.resizeHeight);
    });

    refs.lockAspectBtn.addEventListener('click', () => {
      state.lockAspect = !state.lockAspect;
      if (state.lockAspect && hasLoadedImage() && state.sourceWidth > 0) {
        state.resizeHeight = sanitizeDimension(
          (state.resizeWidth / state.sourceWidth) * state.sourceHeight,
          state.sourceHeight
        );
        refs.heightInput.value = String(state.resizeHeight);
        scheduleEstimate();
      }
      syncUI();
    });

    refs.resetSizeBtn.addEventListener('click', () => {
      if (!hasLoadedImage()) return;
      state.resizeWidth = state.sourceWidth;
      state.resizeHeight = state.sourceHeight;
      refs.widthInput.value = String(state.resizeWidth);
      refs.heightInput.value = String(state.resizeHeight);
      updateResizeWarning();
      scheduleEstimate();
    });

    // Export
    refs.exportBtn.addEventListener('click', exportImage);
  }

  // ========================================================================
  // Module Registration
  // ========================================================================

  function mount(container, appShell) {
    shell = appShell;
    rootEl = container;
    rootEl.innerHTML = buildTemplate();

    refs = {
      stage: rootEl.querySelector('#cv-stage'),
      fileInput: rootEl.querySelector('#cv-file-input'),
      dropZone: rootEl.querySelector('#cv-drop-zone'),
      exportBanner: rootEl.querySelector('#cv-export-banner'),
      exportBannerMeta: rootEl.querySelector('#cv-export-banner-meta'),
      chooseBtn: rootEl.querySelector('#cv-choose-btn'),
      headerOpenBtn: rootEl.querySelector('#cv-header-open'),
      headerClearBtn: rootEl.querySelector('#cv-header-clear'),
      previewWorkspace: rootEl.querySelector('#cv-preview-workspace'),
      fileName: rootEl.querySelector('#cv-file-name'),
      fileTypeChip: rootEl.querySelector('#cv-file-type-chip'),
      previewToggleBtns: Array.from(rootEl.querySelectorAll('[data-preview]')),
      previewBadge: rootEl.querySelector('#cv-preview-badge'),
      previewImage: rootEl.querySelector('#cv-preview-image'),
      dragOverlay: rootEl.querySelector('#cv-drag-overlay'),
      beforeSize: rootEl.querySelector('#cv-before-size'),
      beforeSub: rootEl.querySelector('#cv-before-sub'),
      afterSize: rootEl.querySelector('#cv-after-size'),
      afterSub: rootEl.querySelector('#cv-after-sub'),
      deltaBadge: rootEl.querySelector('#cv-delta-badge'),
      formatBtns: Array.from(rootEl.querySelectorAll('[data-format]')),
      icoGroup: rootEl.querySelector('#cv-ico-group'),
      icoSizeBtns: Array.from(rootEl.querySelectorAll('[data-size]')),
      qualitySlider: rootEl.querySelector('#cv-quality-slider'),
      qualityValue: rootEl.querySelector('#cv-quality-value'),
      qualityNote: rootEl.querySelector('#cv-quality-note'),
      qualityPresetBtns: Array.from(rootEl.querySelectorAll('[data-quality]')),
      matteGroup: rootEl.querySelector('#cv-matte-group'),
      matteBtns: Array.from(rootEl.querySelectorAll('[data-matte]')),
      widthInput: rootEl.querySelector('#cv-width-input'),
      heightInput: rootEl.querySelector('#cv-height-input'),
      lockAspectBtn: rootEl.querySelector('#cv-lock-aspect'),
      lockIconClosed: rootEl.querySelector('#cv-lock-closed'),
      lockIconOpen: rootEl.querySelector('#cv-lock-open'),
      resetSizeBtn: rootEl.querySelector('#cv-reset-size'),
      resizeIcoNote: rootEl.querySelector('#cv-resize-ico-note'),
      resizeWarning: rootEl.querySelector('#cv-resize-warning'),
      exportBtn: rootEl.querySelector('#cv-export-btn'),
      exportBtnLabel: rootEl.querySelector('#cv-export-label')
    };

    bindEvents();
    syncUI();
    updateMemoryIndicator();
  }

  function cleanup() {
    releaseAllResources();
    state.lastExport = null;
  }

  window.AppShell.registerModule('converter', {
    mount,
    cleanup
  });
})();
