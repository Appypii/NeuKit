/* ==========================================================================
   NeuKit - Phase 6: Media Studio
   Tools: Audio/Video Converter & Video-to-GIF Trimmer
   Engine: Single-threaded local ffmpeg.wasm (loaded ONLY on Convert / Create GIF)
   Low-RAM: Deletes VFS files & calls ffmpeg.terminate() after every job/cancel.
   ========================================================================== */

(function () {
  'use strict';

  const MEDIA_EXTS = ['mp4', 'webm', 'mov', 'mkv', 'mp3', 'wav', 'ogg', 'm4a'];
  const VIDEO_EXTS = ['mp4', 'webm', 'mov', 'mkv'];
  const MIME_BY_EXT = {
    mp4: 'video/mp4',
    webm: 'video/webm',
    mov: 'video/quicktime',
    mkv: 'video/x-matroska',
    mp3: 'audio/mpeg',
    wav: 'audio/wav',
    ogg: 'audio/ogg',
    m4a: 'audio/mp4',
    gif: 'image/gif'
  };

  const TARGET_FORMATS = [
    { id: 'mp4', label: 'MP4', desc: 'H.264 / AAC', ext: 'mp4', hasAudioBitrate: true },
    { id: 'mp3', label: 'MP3', desc: 'Extract audio', ext: 'mp3', hasAudioBitrate: true },
    { id: 'wav', label: 'WAV', desc: 'Lossless PCM', ext: 'wav', hasAudioBitrate: false },
    { id: 'webm', label: 'WebM', desc: 'VP8 / Vorbis', ext: 'webm', hasAudioBitrate: true },
    { id: 'gif', label: 'GIF', desc: 'Animated clip', ext: 'gif', hasAudioBitrate: false }
  ];

  let shell = null;
  let rootEl = null;
  let activeSubTab = 'convert';
  let activeFfmpeg = null;
  let running = false;
  let refs = {};

  const activeObjectUrls = new Set();

  const convState = {
    file: null,        // Browser File handle
    path: null,        // Neutralino file path
    name: '',
    base: '',
    ext: '',
    size: 0,
    target: 'mp4',     // 'mp4' | 'mp3' | 'wav' | 'webm' | 'gif'
    preset: 'balanced', // 'fast' | 'balanced' | 'high'
    audioBitrate: '192k',
    resultBytes: null,
    resultSize: 0,
    resultExt: ''
  };

  const gifState = {
    file: null,
    path: null,
    name: '',
    base: '',
    ext: '',
    size: 0,
    videoUrl: null,
    duration: 0,
    startTime: 0,
    endTime: 0,
    previewingClip: false,
    fps: 15,           // 10 | 15 | 20
    maxWidth: 480,     // 320 | 480 | 640
    resultBytes: null,
    resultSize: 0,
    resultUrl: null
  };

  // ========================================================================
  // Memory, Formatting & File Helpers
  // ========================================================================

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

  function updateMemoryStatus() {
    if (!shell) return;
    const hasConv = Boolean(convState.name || convState.resultBytes);
    const hasGif = Boolean(gifState.name || gifState.resultBytes || gifState.videoUrl);
    const hasEngine = Boolean(activeFfmpeg);
    const urls = activeObjectUrls.size;

    if (!hasConv && !hasGif && !hasEngine && urls === 0) {
      shell.setMemoryStatus('Idle · 0 buffers');
      return;
    }
    const parts = [];
    if (hasEngine) parts.push('ffmpeg');
    if (hasConv) parts.push('1 media');
    if (hasGif) parts.push('1 video');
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

  function formatTimestamp(seconds) {
    const s = Math.max(0, Number.isFinite(seconds) ? seconds : 0);
    const mins = Math.floor(s / 60);
    const secs = s - mins * 60;
    return String(mins).padStart(2, '0') + ':' + secs.toFixed(1).padStart(4, '0');
  }

  function parseTimestamp(raw, fallback) {
    const text = String(raw || '').trim();
    const mmss = text.match(/^(\d+):(\d{1,2}(?:\.\d+)?)$/);
    if (mmss) {
      return Number(mmss[1]) * 60 + Number(mmss[2]);
    }
    const num = Number(text);
    if (Number.isFinite(num) && num >= 0) return num;
    return fallback;
  }

  function getFileNameFromPath(filePath) {
    const normalized = String(filePath || '').replace(/\\/g, '/');
    const idx = normalized.lastIndexOf('/');
    return idx >= 0 ? normalized.slice(idx + 1) : normalized;
  }

  function splitFileName(fileName) {
    const dot = fileName.lastIndexOf('.');
    if (dot <= 0) return { base: fileName || 'output', ext: '' };
    return { base: fileName.slice(0, dot), ext: fileName.slice(dot + 1).toLowerCase() };
  }

  function ensureExtension(filePath, ext) {
    const cleanExt = '.' + ext.toLowerCase();
    return filePath.toLowerCase().endsWith(cleanExt) ? filePath : filePath + cleanExt;
  }

  function toExactArrayBuffer(u8) {
    return u8.byteOffset === 0 && u8.byteLength === u8.buffer.byteLength
      ? u8.buffer
      : u8.slice().buffer;
  }

  function getFormatMeta(id) {
    return TARGET_FORMATS.find((f) => f.id === id) || TARGET_FORMATS[0];
  }

  async function saveBinaryFile(bytes, defaultName, ext) {
    const u8 = bytes instanceof Uint8Array ? bytes : new Uint8Array(bytes);
    if (shell.isNeutralino()) {
      const chosen = await window.Neutralino.os.showSaveDialog('Save output file', {
        defaultPath: defaultName,
        filters: [{ name: ext.toUpperCase() + ' File', extensions: [ext] }]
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
    setTimeout(() => revokeTrackedUrl(url), 150);
    return { saved: true, label: defaultName };
  }

  async function readSourceBytes(stateObj) {
    if (stateObj.path && shell.isNeutralino()) {
      const ab = await window.Neutralino.filesystem.readBinaryFile(stateObj.path);
      return new Uint8Array(ab);
    }
    if (stateObj.file) {
      const ab = await stateObj.file.arrayBuffer();
      return new Uint8Array(ab);
    }
    throw new Error('Source media file unavailable.');
  }

  async function pickMediaFile(exts, inputEl, title) {
    if (shell.isNeutralino()) {
      const paths = await window.Neutralino.os.showOpenDialog(title, {
        multiSelections: false,
        filters: [{ name: title, extensions: exts }]
      });
      if (!paths || paths.length === 0) return null;
      const p = paths[0];
      const name = getFileNameFromPath(p);
      const { base, ext } = splitFileName(name);
      if (!exts.includes(ext)) {
        shell.toast('Unsupported format: .' + ext, 'warning');
        return null;
      }
      let size = 0;
      try {
        const stats = await window.Neutralino.filesystem.getStats(p);
        size = stats.size || 0;
      } catch (_) {
        // Determined when read
      }
      return { file: null, path: p, name, base, ext, size };
    }

    return new Promise((resolve) => {
      inputEl.value = '';
      inputEl.addEventListener(
        'change',
        () => {
          const f = inputEl.files && inputEl.files[0];
          if (!f) {
            resolve(null);
            return;
          }
          const { base, ext } = splitFileName(f.name);
          if (!exts.includes(ext)) {
            shell.toast('Unsupported format: .' + ext, 'warning');
            resolve(null);
            return;
          }
          resolve({ file: f, path: null, name: f.name, base, ext, size: f.size });
        },
        { once: true }
      );
      inputEl.click();
    });
  }

  function bindDropZone(el, exts, onFile) {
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
      const f = e.dataTransfer && e.dataTransfer.files && e.dataTransfer.files[0];
      if (!f) return;
      const { base, ext } = splitFileName(f.name);
      if (!exts.includes(ext)) {
        shell.toast('Unsupported format: .' + ext, 'warning');
        return;
      }
      onFile({ file: f, path: null, name: f.name, base, ext, size: f.size });
    });
  }

  // ========================================================================
  // FFmpeg Command Builders (Single-Threaded, Low-RAM)
  // ========================================================================

  function buildConvertArgs(inputName, outputName, target, preset, audioBitrate) {
    if (target === 'mp3') {
      return ['-i', inputName, '-vn', '-c:a', 'libmp3lame', '-b:a', audioBitrate, '-y', outputName];
    }
    if (target === 'wav') {
      return ['-i', inputName, '-vn', '-c:a', 'pcm_s16le', '-y', outputName];
    }
    if (target === 'mp4') {
      const cfg =
        preset === 'fast'
          ? { p: 'ultrafast', crf: '30' }
          : preset === 'high'
          ? { p: 'fast', crf: '20' }
          : { p: 'veryfast', crf: '25' };
      return [
        '-i', inputName,
        '-c:v', 'libx264',
        '-preset', cfg.p,
        '-crf', cfg.crf,
        '-pix_fmt', 'yuv420p',
        '-c:a', 'aac',
        '-b:a', audioBitrate,
        '-movflags', '+faststart',
        '-y', outputName
      ];
    }
    if (target === 'webm') {
      const cfg =
        preset === 'fast'
          ? { b: '600k', crf: '36' }
          : preset === 'high'
          ? { b: '2M', crf: '24' }
          : { b: '1M', crf: '30' };
      return [
        '-i', inputName,
        '-c:v', 'libvpx',
        '-b:v', cfg.b,
        '-crf', cfg.crf,
        '-deadline', 'realtime',
        '-cpu-used', '4',
        '-c:a', 'libvorbis',
        '-b:a', audioBitrate,
        '-y', outputName
      ];
    }
    // GIF fallback via palettegen/paletteuse
    const w = preset === 'fast' ? 320 : preset === 'high' ? 640 : 480;
    const fps = preset === 'fast' ? 10 : preset === 'high' ? 15 : 12;
    return [
      '-i', inputName,
      '-vf', 'fps=' + fps + ",scale='min(" + w + ",iw)':-1:flags=lanczos,split[s0][s1];[s0]palettegen=stats_mode=diff[p];[s1][p]paletteuse=dither=bayer:bayer_scale=5",
      '-loop', '0',
      '-y', outputName
    ];
  }

  function buildGifTrimArgs(inputName, outputName, startSec, durationSec, fps, maxWidth) {
    return [
      '-ss', String(Math.max(0, startSec).toFixed(2)),
      '-t', String(Math.max(0.2, durationSec).toFixed(2)),
      '-i', inputName,
      '-vf', 'fps=' + fps + ",scale='min(" + maxWidth + ",iw)':-1:flags=lanczos,split[s0][s1];[s0]palettegen=stats_mode=diff[p];[s1][p]paletteuse=dither=bayer:bayer_scale=5",
      '-loop', '0',
      '-y', outputName
    ];
  }

  // ========================================================================
  // Lazy Single-Threaded FFmpeg Engine Loader & Terminator
  // ========================================================================

  function terminateFfmpeg() {
    if (activeFfmpeg) {
      try {
        activeFfmpeg.terminate();
      } catch (_) {
        // Ignore terminate errors
      }
      activeFfmpeg = null;
    }
    running = false;
    updateMemoryStatus();
  }

  async function runFfmpegJob({ inputBytes, inputName, outputName, args, onProgress, onStatus }) {
    running = true;
    let ffmpeg = null;

    try {
      onStatus('Loading offline FFmpeg...');
      shell.setStatus('Loading offline FFmpeg...', 'working');

      if (!window.FFmpegWASM || !window.FFmpegWASM.FFmpeg) {
        await shell.loadScript('libs/ffmpeg/ffmpeg.js');
      }
      if (!window.FFmpegWASM || !window.FFmpegWASM.FFmpeg) {
        throw new Error('FFmpeg library failed to initialize.');
      }

      ffmpeg = new window.FFmpegWASM.FFmpeg();
      activeFfmpeg = ffmpeg;
      updateMemoryStatus();

      ffmpeg.on('progress', (event) => {
        const pct = Math.min(100, Math.max(0, Math.round((event.progress || 0) * 100)));
        onProgress(pct);
      });

      const baseHref = window.location.href;
      const coreURL = new URL('libs/ffmpeg/ffmpeg-core.js', baseHref).href;
      const wasmURL = new URL('libs/ffmpeg/ffmpeg-core.wasm', baseHref).href;

      await ffmpeg.load({ coreURL, wasmURL });

      if (!running || activeFfmpeg !== ffmpeg) {
        throw new Error('Cancelled');
      }

      onStatus('Processing media...');
      shell.setStatus('Processing media...', 'working');
      onProgress(2);

      // Fresh copy because writeFile transfers the underlying ArrayBuffer
      await ffmpeg.writeFile(inputName, inputBytes.slice());

      const exitCode = await ffmpeg.exec(args);
      if (!running || activeFfmpeg !== ffmpeg) {
        throw new Error('Cancelled');
      }
      if (exitCode !== 0) {
        throw new Error('FFmpeg exited with code ' + exitCode);
      }

      onProgress(98);
      const outputData = await ffmpeg.readFile(outputName);
      const resultBytes = outputData instanceof Uint8Array ? outputData : new Uint8Array(outputData);

      // Immediately clean virtual FS before terminating worker
      try { await ffmpeg.deleteFile(inputName); } catch (_) { /* ignore */ }
      try { await ffmpeg.deleteFile(outputName); } catch (_) { /* ignore */ }

      onProgress(100);
      return resultBytes;
    } finally {
      // Aggressive 4GB-RAM rule: ALWAYS terminate worker & free WASM heap after every job
      terminateFfmpeg();
      shell.setStatus('Offline Ready', 'ready');
    }
  }

  // ========================================================================
  // 1. Audio / Video Converter
  // ========================================================================

  function clearConvState() {
    if (running) terminateFfmpeg();
    convState.file = null;
    convState.path = null;
    convState.name = '';
    convState.base = '';
    convState.ext = '';
    convState.size = 0;
    convState.resultBytes = null;
    convState.resultSize = 0;
    convState.resultExt = '';
    syncConvUI();
    updateMemoryStatus();
  }

  function syncConvUI() {
    const loaded = Boolean(convState.name);
    const hasResult = Boolean(convState.resultBytes);
    const meta = getFormatMeta(convState.target);

    refs.convDropZone.hidden = loaded;
    refs.convDocHero.hidden = !loaded;
    refs.convCloseBtn.disabled = !loaded;
    refs.convRunBtn.disabled = !loaded && !running;
    refs.convRunLabel.textContent = running && activeSubTab === 'convert' ? 'Cancel' : 'Convert';
    refs.convRunBtn.classList.toggle('btn-secondary', running && activeSubTab === 'convert');
    refs.convRunBtn.classList.toggle('btn-primary', !(running && activeSubTab === 'convert'));

    refs.convSaveBtn.hidden = !hasResult;
    refs.convSaveBtn.disabled = !hasResult || running;
    refs.convResultStrip.hidden = !hasResult;

    refs.convFormatBtns.forEach((b) => {
      b.classList.toggle('is-active', b.dataset.convFormat === convState.target);
    });
    refs.convPresetBtns.forEach((b) => {
      b.classList.toggle('is-active', b.dataset.convPreset === convState.preset);
    });
    refs.convBitrateBtns.forEach((b) => {
      b.classList.toggle('is-active', b.dataset.convBitrate === convState.audioBitrate);
    });
    refs.convPresetGroup.hidden = convState.target === 'mp3' || convState.target === 'wav';
    refs.convBitrateGroup.hidden = !meta.hasAudioBitrate;

    if (loaded) {
      refs.convFileName.textContent = convState.name;
      refs.convFileExt.textContent = convState.ext.toUpperCase();
      refs.convFileSize.textContent = convState.size ? formatBytes(convState.size) : 'Local file';
    }
    if (hasResult) {
      refs.convBeforeSize.textContent = formatBytes(convState.size);
      refs.convAfterSize.textContent = formatBytes(convState.resultSize);
      const pct = convState.size ? ((convState.resultSize - convState.size) / convState.size) * 100 : 0;
      refs.convDeltaBadge.textContent = formatDeltaText(convState.size, convState.resultSize);
      refs.convDeltaBadge.className = 'delta-badge ' + (pct < -0.5 ? 'is-smaller' : pct > 0.5 ? 'is-larger' : 'is-neutral');
    }
  }

  async function runConvert() {
    if (running) {
      terminateFfmpeg();
      refs.convProgressWrap.hidden = true;
      shell.toast('Conversion cancelled. FFmpeg RAM freed.', 'warning');
      syncConvUI();
      return;
    }
    if (!convState.name) return;

    convState.resultBytes = null;
    convState.resultSize = 0;
    refs.convProgressWrap.hidden = false;
    refs.convProgress.value = 0;
    refs.convProgressLabel.textContent = 'Reading source file...';
    syncConvUI();

    let srcBytes = null;
    try {
      srcBytes = await readSourceBytes(convState);
      if (!convState.size) convState.size = srcBytes.byteLength;

      const meta = getFormatMeta(convState.target);
      const inputName = 'in.' + convState.ext;
      const outputName = 'out.' + meta.ext;
      const args = buildConvertArgs(inputName, outputName, convState.target, convState.preset, convState.audioBitrate);

      const outBytes = await runFfmpegJob({
        inputBytes: srcBytes,
        inputName,
        outputName,
        args,
        onProgress: (pct) => {
          refs.convProgress.value = pct;
          refs.convProgressLabel.textContent = 'Converting... ' + pct + '%';
        },
        onStatus: (msg) => {
          refs.convProgressLabel.textContent = msg;
        }
      });

      convState.resultBytes = outBytes;
      convState.resultSize = outBytes.byteLength;
      convState.resultExt = meta.ext;
      shell.toast('Converted to ' + meta.label + ' (' + formatBytes(outBytes.byteLength) + '). FFmpeg RAM freed.', 'success');
    } catch (err) {
      if (err && (err.message === 'Cancelled' || String(err).includes('terminate'))) {
        shell.toast('Conversion cancelled.', 'warning');
      } else {
        console.error(err);
        shell.toast('Conversion failed: ' + (err.message || 'Unknown error'), 'error');
      }
    } finally {
      srcBytes = null;
      refs.convProgressWrap.hidden = true;
      syncConvUI();
      updateMemoryStatus();
    }
  }

  async function saveConvertResult() {
    if (!convState.resultBytes) return;
    const defaultName = convState.base + '-converted.' + convState.resultExt;
    const res = await saveBinaryFile(convState.resultBytes, defaultName, convState.resultExt);
    if (res.saved) {
      shell.toast('Saved ' + res.label + '. Buffer cleared.', 'success');
      convState.resultBytes = null;
      convState.resultSize = 0;
      syncConvUI();
      updateMemoryStatus();
    }
  }

  // ========================================================================
  // 2. Video-to-GIF Trimmer
  // ========================================================================

  function releaseGifPreviewResult() {
    if (refs.gifResultImg) refs.gifResultImg.removeAttribute('src');
    if (gifState.resultUrl) {
      revokeTrackedUrl(gifState.resultUrl);
      gifState.resultUrl = null;
    }
    gifState.resultBytes = null;
    gifState.resultSize = 0;
  }

  function clearGifState() {
    if (running) terminateFfmpeg();
    gifState.previewingClip = false;
    if (refs.gifVideo) {
      refs.gifVideo.pause();
      refs.gifVideo.removeAttribute('src');
      refs.gifVideo.load();
    }
    if (gifState.videoUrl) {
      revokeTrackedUrl(gifState.videoUrl);
      gifState.videoUrl = null;
    }
    releaseGifPreviewResult();
    gifState.file = null;
    gifState.path = null;
    gifState.name = '';
    gifState.base = '';
    gifState.ext = '';
    gifState.size = 0;
    gifState.duration = 0;
    gifState.startTime = 0;
    gifState.endTime = 0;
    syncGifUI();
    updateMemoryStatus();
  }

  async function loadGifVideo(entry) {
    clearGifState();
    gifState.file = entry.file;
    gifState.path = entry.path;
    gifState.name = entry.name;
    gifState.base = entry.base;
    gifState.ext = entry.ext;
    gifState.size = entry.size;

    try {
      let blob = entry.file;
      if (!blob && entry.path && shell.isNeutralino()) {
        const bytes = await readSourceBytes(entry);
        gifState.size = gifState.size || bytes.byteLength;
        blob = new Blob([bytes], { type: MIME_BY_EXT[entry.ext] || 'video/mp4' });
      }
      gifState.videoUrl = createTrackedUrl(blob);
      refs.gifVideo.src = gifState.videoUrl;
      syncGifUI();
      updateMemoryStatus();
    } catch (err) {
      clearGifState();
      shell.toast('Failed to load video preview.', 'error');
    }
  }

  function syncGifUI() {
    const loaded = Boolean(gifState.name);
    const hasResult = Boolean(gifState.resultBytes);
    const dur = Math.max(0, gifState.endTime - gifState.startTime);

    refs.gifDropZone.hidden = loaded;
    refs.gifVideoWrap.hidden = !loaded;
    refs.gifTrimPanel.hidden = !loaded;
    refs.gifCloseBtn.disabled = !loaded;
    refs.gifRunBtn.disabled = (!loaded || dur < 0.2) && !running;
    refs.gifRunLabel.textContent = running && activeSubTab === 'gif' ? 'Cancel' : 'Create GIF';
    refs.gifRunBtn.classList.toggle('btn-secondary', running && activeSubTab === 'gif');
    refs.gifRunBtn.classList.toggle('btn-primary', !(running && activeSubTab === 'gif'));

    refs.gifResultCard.hidden = !hasResult;
    refs.gifSaveBtn.hidden = !hasResult;
    refs.gifSaveBtn.disabled = !hasResult || running;
    if (hasResult) {
      refs.gifResultMeta.textContent =
        gifState.fps + ' FPS · ' + gifState.maxWidth + 'px max · ' + formatBytes(gifState.resultSize);
    }

    refs.gifFpsBtns.forEach((b) => b.classList.toggle('is-active', Number(b.dataset.gifFps) === gifState.fps));
    refs.gifWidthBtns.forEach((b) => b.classList.toggle('is-active', Number(b.dataset.gifWidth) === gifState.maxWidth));

    if (loaded) {
      const maxDur = Math.max(0.5, gifState.duration || 10);
      refs.gifStartSlider.max = String(maxDur.toFixed(1));
      refs.gifEndSlider.max = String(maxDur.toFixed(1));
      refs.gifStartSlider.value = String(gifState.startTime.toFixed(1));
      refs.gifEndSlider.value = String(gifState.endTime.toFixed(1));
      if (document.activeElement !== refs.gifStartInput) {
        refs.gifStartInput.value = formatTimestamp(gifState.startTime);
      }
      if (document.activeElement !== refs.gifEndInput) {
        refs.gifEndInput.value = formatTimestamp(gifState.endTime);
      }
      refs.gifClipDuration.textContent = 'Clip: ' + dur.toFixed(1) + 's';
      refs.gifPreviewBtn.textContent = gifState.previewingClip ? 'Stop Preview' : 'Preview Clip';
    }
  }

  async function runCreateGif() {
    if (running) {
      terminateFfmpeg();
      refs.gifProgressWrap.hidden = true;
      shell.toast('GIF export cancelled. FFmpeg RAM freed.', 'warning');
      syncGifUI();
      return;
    }
    if (!gifState.name) return;

    const clipDur = Math.max(0.2, gifState.endTime - gifState.startTime);
    releaseGifPreviewResult();
    refs.gifProgressWrap.hidden = false;
    refs.gifProgress.value = 0;
    refs.gifProgressLabel.textContent = 'Reading video file...';
    syncGifUI();

    let srcBytes = null;
    try {
      srcBytes = await readSourceBytes(gifState);
      const inputName = 'trim_in.' + gifState.ext;
      const outputName = 'trim_out.gif';
      const args = buildGifTrimArgs(inputName, outputName, gifState.startTime, clipDur, gifState.fps, gifState.maxWidth);

      const outBytes = await runFfmpegJob({
        inputBytes: srcBytes,
        inputName,
        outputName,
        args,
        onProgress: (pct) => {
          refs.gifProgress.value = pct;
          refs.gifProgressLabel.textContent = 'Generating GIF... ' + pct + '%';
        },
        onStatus: (msg) => {
          refs.gifProgressLabel.textContent = msg;
        }
      });

      const gifBlob = new Blob([outBytes], { type: 'image/gif' });
      gifState.resultBytes = outBytes;
      gifState.resultSize = outBytes.byteLength;
      gifState.resultUrl = createTrackedUrl(gifBlob);
      refs.gifResultImg.src = gifState.resultUrl;
      shell.toast('GIF ready (' + formatBytes(outBytes.byteLength) + '). FFmpeg RAM freed.', 'success');
    } catch (err) {
      if (err && (err.message === 'Cancelled' || String(err).includes('terminate'))) {
        shell.toast('GIF export cancelled.', 'warning');
      } else {
        console.error(err);
        shell.toast('GIF creation failed: ' + (err.message || 'Unknown error'), 'error');
      }
    } finally {
      srcBytes = null;
      refs.gifProgressWrap.hidden = true;
      syncGifUI();
      updateMemoryStatus();
    }
  }

  async function saveGifResult() {
    if (!gifState.resultBytes) return;
    const res = await saveBinaryFile(gifState.resultBytes, gifState.base + '-clip.gif', 'gif');
    if (res.saved) {
      shell.toast('Saved ' + res.label + '. Buffer cleared.', 'success');
      releaseGifPreviewResult();
      syncGifUI();
      updateMemoryStatus();
    }
  }

  // ========================================================================
  // Cleanup & Sub-Tab Switching
  // ========================================================================

  function releaseAllResources() {
    terminateFfmpeg();
    clearConvState();
    clearGifState();
    Array.from(activeObjectUrls).forEach((u) => revokeTrackedUrl(u));
    updateMemoryStatus();
  }

  function switchSubTab(subTab) {
    if (activeSubTab === subTab) return;
    activeSubTab = subTab;
    refs.subTabBtns.forEach((btn) => {
      const active = btn.dataset.msTab === subTab;
      btn.classList.toggle('is-active', active);
      btn.setAttribute('aria-selected', active ? 'true' : 'false');
    });
    refs.subTabPanels.forEach((panel) => {
      panel.hidden = panel.dataset.msPanel !== subTab;
    });
    syncConvUI();
    syncGifUI();
  }

  // ========================================================================
  // Template (Zero Inline Styles, Zero Emojis, Inline SVGs Only)
  // ========================================================================

  function buildTemplate() {
    return `
      <header class="pdf-header">
        <div class="converter-heading">
          <h1 class="converter-title">Media Studio</h1>
          <p class="converter-subtitle">Single-threaded offline FFmpeg converter and Video-to-GIF trimmer.</p>
        </div>
        <nav class="pdf-subtabs" role="tablist" aria-label="Media Studio tools">
          <button class="subtab-btn is-active" type="button" role="tab" aria-selected="true" data-ms-tab="convert">
            <svg viewBox="0 0 24 24" width="14" height="14" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true">
              <polyline points="17 1 21 5 17 9"></polyline>
              <path d="M3 11V9a4 4 0 0 1 4-4h14"></path>
              <polyline points="7 23 3 19 7 15"></polyline>
              <path d="M21 13v2a4 4 0 0 1-4 4H3"></path>
            </svg>
            <span>Audio / Video Converter</span>
          </button>
          <button class="subtab-btn" type="button" role="tab" aria-selected="false" data-ms-tab="gif">
            <svg viewBox="0 0 24 24" width="14" height="14" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true">
              <rect x="2" y="4" width="20" height="16" rx="2.5"></rect>
              <polygon points="10 9 15 12 10 15 10 9"></polygon>
            </svg>
            <span>Video-to-GIF Trimmer</span>
          </button>
        </nav>
      </header>

      <!-- Sub-tab 1: Audio / Video Converter -->
      <div class="pdf-panel" data-ms-panel="convert" role="tabpanel">
        <div class="pdf-tool-grid">
          <section id="mc-stage" class="pdf-stage-card" aria-label="Media converter input">
            <input id="mc-file-input" type="file" accept=".mp4,.webm,.mov,.mkv,.mp3,.wav,.ogg,.m4a,video/*,audio/*" hidden>
            <div id="mc-drop-zone" class="drop-zone" role="button" tabindex="0" aria-label="Drop an audio or video file to convert">
              <div class="drop-icon" aria-hidden="true">
                <svg viewBox="0 0 24 24" width="26" height="26" fill="none" stroke="currentColor" stroke-width="1.7" stroke-linecap="round" stroke-linejoin="round">
                  <rect x="2" y="4" width="20" height="16" rx="2.5"></rect>
                  <polygon points="10 9 15 12 10 15 10 9"></polygon>
                </svg>
              </div>
              <h2 class="drop-title">Drop audio or video to convert</h2>
              <p class="drop-hint">FFmpeg WASM loads lazily only when you click Convert</p>
              <button id="mc-choose-btn" class="btn btn-primary" type="button">Choose Media</button>
              <div class="format-pills" aria-label="Supported formats">
                <span class="format-pill">MP4</span>
                <span class="format-pill">WebM</span>
                <span class="format-pill">MOV</span>
                <span class="format-pill">MKV</span>
                <span class="format-pill">MP3</span>
                <span class="format-pill">WAV</span>
                <span class="format-pill">OGG</span>
                <span class="format-pill">M4A</span>
              </div>
            </div>

            <div id="mc-doc-hero" class="pdf-doc-hero" hidden>
              <div class="pdf-doc-badge-icon" aria-hidden="true">
                <svg viewBox="0 0 24 24" width="26" height="26" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round">
                  <rect x="2" y="4" width="20" height="16" rx="2.5"></rect>
                  <polygon points="10 9 15 12 10 15 10 9"></polygon>
                </svg>
              </div>
              <h2 id="mc-file-name" class="pdf-doc-name"></h2>
              <div class="pdf-doc-stats">
                <span id="mc-file-ext" class="stat-chip"></span>
                <span id="mc-file-size" class="stat-chip"></span>
              </div>
              <div id="mc-result-strip" class="pdf-result-strip" hidden>
                <div class="compare-strip">
                  <div class="compare-card">
                    <span class="compare-label">Before</span>
                    <span id="mc-before-size" class="compare-size">--</span>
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
                      <span id="mc-delta-badge" class="delta-badge is-neutral">--</span>
                      <span id="mc-after-size" class="compare-size">--</span>
                    </div>
                  </div>
                </div>
              </div>
            </div>
          </section>

          <aside class="controls-panel" aria-label="Media conversion settings">
            <div class="control-group">
              <span class="control-label">Target Format</span>
              <div class="media-format-grid" role="group" aria-label="Target media format">
                ${TARGET_FORMATS.map((f) => `
                  <button class="media-format-btn${f.id === 'mp4' ? ' is-active' : ''}" type="button" data-conv-format="${f.id}">
                    <span class="format-btn-name">${f.label}</span>
                    <span class="format-btn-desc">${f.desc}</span>
                  </button>
                `).join('')}
              </div>
            </div>

            <div id="mc-preset-group" class="control-group">
              <span class="control-label">Quality Preset</span>
              <div class="ico-size-grid" role="group" aria-label="Quality preset">
                <button class="chip-btn" type="button" data-conv-preset="fast">Fast</button>
                <button class="chip-btn is-active" type="button" data-conv-preset="balanced">Balanced</button>
                <button class="chip-btn" type="button" data-conv-preset="high">High</button>
              </div>
            </div>

            <div id="mc-bitrate-group" class="control-group">
              <span class="control-label">Audio Bitrate</span>
              <div class="ico-size-grid" role="group" aria-label="Audio bitrate">
                <button class="chip-btn" type="button" data-conv-bitrate="128k">128k</button>
                <button class="chip-btn is-active" type="button" data-conv-bitrate="192k">192k</button>
                <button class="chip-btn" type="button" data-conv-bitrate="320k">320k</button>
              </div>
            </div>

            <div id="mc-progress-wrap" class="control-group pdf-progress-wrap" hidden>
              <span id="mc-progress-label" class="pdf-progress-label">Preparing...</span>
              <progress id="mc-progress" class="pdf-progress" value="0" max="100"></progress>
            </div>

            <div class="export-actions">
              <button id="mc-run-btn" class="btn btn-primary btn-export" type="button" disabled>
                <span id="mc-run-label">Convert</span>
              </button>
              <button id="mc-save-btn" class="btn btn-secondary btn-export" type="button" hidden disabled>Save Output</button>
              <button id="mc-close-btn" class="btn btn-ghost btn-sm" type="button" disabled>Close File</button>
            </div>
          </aside>
        </div>
      </div>

      <!-- Sub-tab 2: Video-to-GIF Trimmer -->
      <div class="pdf-panel" data-ms-panel="gif" role="tabpanel" hidden>
        <div class="pdf-tool-grid">
          <section id="mg-stage" class="pdf-stage-card" aria-label="Video to GIF trimmer">
            <input id="mg-file-input" type="file" accept=".mp4,.webm,.mov,.mkv,video/*" hidden>
            <div id="mg-drop-zone" class="drop-zone" role="button" tabindex="0" aria-label="Drop a video file to trim into an animated GIF">
              <div class="drop-icon" aria-hidden="true">
                <svg viewBox="0 0 24 24" width="26" height="26" fill="none" stroke="currentColor" stroke-width="1.7" stroke-linecap="round" stroke-linejoin="round">
                  <rect x="2" y="4" width="20" height="16" rx="2.5"></rect>
                  <line x1="7" y1="4" x2="7" y2="20"></line>
                  <line x1="17" y1="4" x2="17" y2="20"></line>
                  <polygon points="10.5 9 15 12 10.5 15 10.5 9"></polygon>
                </svg>
              </div>
              <h2 class="drop-title">Drop a video to trim as GIF</h2>
              <p class="drop-hint">Uses crisp palettegen + paletteuse color optimization</p>
              <button id="mg-choose-btn" class="btn btn-primary" type="button">Choose Video</button>
            </div>

            <div id="mg-video-wrap" class="media-video-wrap" hidden>
              <video id="mg-video" class="media-video-el" controls playsinline></video>
            </div>

            <div id="mg-trim-panel" class="trim-panel" hidden>
              <div class="trim-row">
                <span class="trim-label">Start</span>
                <input id="mg-start-slider" class="range-input" type="range" min="0" max="10" step="0.1" value="0">
                <input id="mg-start-input" class="trim-time-input" type="text" value="00:00.0" aria-label="Start time">
              </div>
              <div class="trim-row">
                <span class="trim-label">End</span>
                <input id="mg-end-slider" class="range-input" type="range" min="0" max="10" step="0.1" value="5">
                <input id="mg-end-input" class="trim-time-input" type="text" value="00:05.0" aria-label="End time">
              </div>
              <div class="trim-footer">
                <span id="mg-clip-duration" class="pdf-stage-summary">Clip: 5.0s</span>
                <button id="mg-preview-btn" class="btn btn-secondary btn-sm" type="button">Preview Clip</button>
              </div>
            </div>

            <div id="mg-result-card" class="gif-preview-card" hidden>
              <img id="mg-result-img" class="gif-preview-img" alt="Generated animated GIF preview">
              <span id="mg-result-meta" class="gif-preview-meta"></span>
            </div>
          </section>

          <aside class="controls-panel" aria-label="GIF trimmer settings">
            <div class="control-group">
              <span class="control-label">Frame Rate (FPS)</span>
              <div class="ico-size-grid" role="group" aria-label="GIF frame rate">
                <button class="chip-btn" type="button" data-gif-fps="10">10</button>
                <button class="chip-btn is-active" type="button" data-gif-fps="15">15</button>
                <button class="chip-btn" type="button" data-gif-fps="20">20</button>
              </div>
            </div>

            <div class="control-group">
              <span class="control-label">Max Width</span>
              <div class="ico-size-grid" role="group" aria-label="GIF max width">
                <button class="chip-btn" type="button" data-gif-width="320">320px</button>
                <button class="chip-btn is-active" type="button" data-gif-width="480">480px</button>
                <button class="chip-btn" type="button" data-gif-width="640">640px</button>
              </div>
              <p class="control-note">Two-stage palettegen + paletteuse keeps gradients clean and files compact.</p>
            </div>

            <div id="mg-progress-wrap" class="control-group pdf-progress-wrap" hidden>
              <span id="mg-progress-label" class="pdf-progress-label">Preparing...</span>
              <progress id="mg-progress" class="pdf-progress" value="0" max="100"></progress>
            </div>

            <div class="export-actions">
              <button id="mg-run-btn" class="btn btn-primary btn-export" type="button" disabled>
                <span id="mg-run-label">Create GIF</span>
              </button>
              <button id="mg-save-btn" class="btn btn-secondary btn-export" type="button" hidden disabled>Save GIF</button>
              <button id="mg-close-btn" class="btn btn-ghost btn-sm" type="button" disabled>Close Video</button>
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
      btn.addEventListener('click', () => switchSubTab(btn.dataset.msTab));
    });

    // --- Converter ---
    const openConv = async () => {
      const entry = await pickMediaFile(MEDIA_EXTS, refs.convFileInput, 'Select audio or video file');
      if (entry) {
        clearConvState();
        convState.file = entry.file;
        convState.path = entry.path;
        convState.name = entry.name;
        convState.base = entry.base;
        convState.ext = entry.ext;
        convState.size = entry.size;
        syncConvUI();
        updateMemoryStatus();
      }
    };
    refs.convChooseBtn.addEventListener('click', (e) => { e.stopPropagation(); openConv(); });
    refs.convDropZone.addEventListener('click', openConv);
    bindDropZone(refs.convStage, MEDIA_EXTS, (entry) => {
      clearConvState();
      convState.file = entry.file;
      convState.path = entry.path;
      convState.name = entry.name;
      convState.base = entry.base;
      convState.ext = entry.ext;
      convState.size = entry.size;
      syncConvUI();
      updateMemoryStatus();
    });
    refs.convFormatBtns.forEach((b) => {
      b.addEventListener('click', () => {
        convState.target = b.dataset.convFormat;
        syncConvUI();
      });
    });
    refs.convPresetBtns.forEach((b) => {
      b.addEventListener('click', () => {
        convState.preset = b.dataset.convPreset;
        syncConvUI();
      });
    });
    refs.convBitrateBtns.forEach((b) => {
      b.addEventListener('click', () => {
        convState.audioBitrate = b.dataset.convBitrate;
        syncConvUI();
      });
    });
    refs.convRunBtn.addEventListener('click', runConvert);
    refs.convSaveBtn.addEventListener('click', saveConvertResult);
    refs.convCloseBtn.addEventListener('click', clearConvState);

    // --- GIF Trimmer ---
    const openGif = async () => {
      const entry = await pickMediaFile(VIDEO_EXTS, refs.gifFileInput, 'Select video file');
      if (entry) await loadGifVideo(entry);
    };
    refs.gifChooseBtn.addEventListener('click', (e) => { e.stopPropagation(); openGif(); });
    refs.gifDropZone.addEventListener('click', openGif);
    bindDropZone(refs.gifStage, VIDEO_EXTS, loadGifVideo);
    refs.gifVideo.addEventListener('loadedmetadata', () => {
      const d = Number.isFinite(refs.gifVideo.duration) ? refs.gifVideo.duration : 0;
      gifState.duration = d;
      gifState.startTime = 0;
      gifState.endTime = d > 0 ? Math.min(d, 5.0) : 0;
      syncGifUI();
    });
    refs.gifVideo.addEventListener('timeupdate', () => {
      if (gifState.previewingClip && refs.gifVideo.currentTime >= gifState.endTime) {
        refs.gifVideo.pause();
        refs.gifVideo.currentTime = gifState.startTime;
        gifState.previewingClip = false;
        syncGifUI();
      }
    });
    refs.gifStartSlider.addEventListener('input', () => {
      const val = Number(refs.gifStartSlider.value);
      gifState.startTime = Math.min(val, Math.max(0, gifState.endTime - 0.2));
      refs.gifVideo.currentTime = gifState.startTime;
      syncGifUI();
    });
    refs.gifEndSlider.addEventListener('input', () => {
      const val = Number(refs.gifEndSlider.value);
      gifState.endTime = Math.max(val, Math.min(gifState.duration, gifState.startTime + 0.2));
      syncGifUI();
    });
    refs.gifStartInput.addEventListener('change', () => {
      const val = parseTimestamp(refs.gifStartInput.value, gifState.startTime);
      gifState.startTime = Math.max(0, Math.min(val, Math.max(0, gifState.endTime - 0.2)));
      refs.gifVideo.currentTime = gifState.startTime;
      syncGifUI();
    });
    refs.gifEndInput.addEventListener('change', () => {
      const val = parseTimestamp(refs.gifEndInput.value, gifState.endTime);
      gifState.endTime = Math.min(gifState.duration, Math.max(val, gifState.startTime + 0.2));
      syncGifUI();
    });
    refs.gifPreviewBtn.addEventListener('click', () => {
      if (!gifState.duration) return;
      if (gifState.previewingClip) {
        refs.gifVideo.pause();
        gifState.previewingClip = false;
      } else {
        refs.gifVideo.currentTime = gifState.startTime;
        gifState.previewingClip = true;
        refs.gifVideo.play().catch(() => {
          gifState.previewingClip = false;
          syncGifUI();
        });
      }
      syncGifUI();
    });
    refs.gifFpsBtns.forEach((b) => {
      b.addEventListener('click', () => { gifState.fps = Number(b.dataset.gifFps); syncGifUI(); });
    });
    refs.gifWidthBtns.forEach((b) => {
      b.addEventListener('click', () => { gifState.maxWidth = Number(b.dataset.gifWidth); syncGifUI(); });
    });
    refs.gifRunBtn.addEventListener('click', runCreateGif);
    refs.gifSaveBtn.addEventListener('click', saveGifResult);
    refs.gifCloseBtn.addEventListener('click', clearGifState);
  }

  // ========================================================================
  // Module Registration & Lifecycle
  // ========================================================================

  function mount(container, appShell) {
    shell = appShell;
    rootEl = container;
    rootEl.innerHTML = buildTemplate();

    refs = {
      subTabBtns: Array.from(rootEl.querySelectorAll('[data-ms-tab]')),
      subTabPanels: Array.from(rootEl.querySelectorAll('[data-ms-panel]')),
      // Converter
      convStage: rootEl.querySelector('#mc-stage'),
      convFileInput: rootEl.querySelector('#mc-file-input'),
      convDropZone: rootEl.querySelector('#mc-drop-zone'),
      convChooseBtn: rootEl.querySelector('#mc-choose-btn'),
      convDocHero: rootEl.querySelector('#mc-doc-hero'),
      convFileName: rootEl.querySelector('#mc-file-name'),
      convFileExt: rootEl.querySelector('#mc-file-ext'),
      convFileSize: rootEl.querySelector('#mc-file-size'),
      convResultStrip: rootEl.querySelector('#mc-result-strip'),
      convBeforeSize: rootEl.querySelector('#mc-before-size'),
      convAfterSize: rootEl.querySelector('#mc-after-size'),
      convDeltaBadge: rootEl.querySelector('#mc-delta-badge'),
      convFormatBtns: Array.from(rootEl.querySelectorAll('[data-conv-format]')),
      convPresetGroup: rootEl.querySelector('#mc-preset-group'),
      convPresetBtns: Array.from(rootEl.querySelectorAll('[data-conv-preset]')),
      convBitrateGroup: rootEl.querySelector('#mc-bitrate-group'),
      convBitrateBtns: Array.from(rootEl.querySelectorAll('[data-conv-bitrate]')),
      convProgressWrap: rootEl.querySelector('#mc-progress-wrap'),
      convProgressLabel: rootEl.querySelector('#mc-progress-label'),
      convProgress: rootEl.querySelector('#mc-progress'),
      convRunBtn: rootEl.querySelector('#mc-run-btn'),
      convRunLabel: rootEl.querySelector('#mc-run-label'),
      convSaveBtn: rootEl.querySelector('#mc-save-btn'),
      convCloseBtn: rootEl.querySelector('#mc-close-btn'),
      // GIF Trimmer
      gifStage: rootEl.querySelector('#mg-stage'),
      gifFileInput: rootEl.querySelector('#mg-file-input'),
      gifDropZone: rootEl.querySelector('#mg-drop-zone'),
      gifChooseBtn: rootEl.querySelector('#mg-choose-btn'),
      gifVideoWrap: rootEl.querySelector('#mg-video-wrap'),
      gifVideo: rootEl.querySelector('#mg-video'),
      gifTrimPanel: rootEl.querySelector('#mg-trim-panel'),
      gifStartSlider: rootEl.querySelector('#mg-start-slider'),
      gifStartInput: rootEl.querySelector('#mg-start-input'),
      gifEndSlider: rootEl.querySelector('#mg-end-slider'),
      gifEndInput: rootEl.querySelector('#mg-end-input'),
      gifClipDuration: rootEl.querySelector('#mg-clip-duration'),
      gifPreviewBtn: rootEl.querySelector('#mg-preview-btn'),
      gifResultCard: rootEl.querySelector('#mg-result-card'),
      gifResultImg: rootEl.querySelector('#mg-result-img'),
      gifResultMeta: rootEl.querySelector('#mg-result-meta'),
      gifFpsBtns: Array.from(rootEl.querySelectorAll('[data-gif-fps]')),
      gifWidthBtns: Array.from(rootEl.querySelectorAll('[data-gif-width]')),
      gifProgressWrap: rootEl.querySelector('#mg-progress-wrap'),
      gifProgressLabel: rootEl.querySelector('#mg-progress-label'),
      gifProgress: rootEl.querySelector('#mg-progress'),
      gifRunBtn: rootEl.querySelector('#mg-run-btn'),
      gifRunLabel: rootEl.querySelector('#mg-run-label'),
      gifSaveBtn: rootEl.querySelector('#mg-save-btn'),
      gifCloseBtn: rootEl.querySelector('#mg-close-btn')
    };

    bindEvents();
    syncConvUI();
    syncGifUI();
    updateMemoryStatus();
  }

  function onDeactivate() {
    releaseAllResources();
  }

  function cleanup() {
    releaseAllResources();
  }

  window.AppShell.registerModule('media-studio', {
    mount,
    onDeactivate,
    cleanup
  });
})();
