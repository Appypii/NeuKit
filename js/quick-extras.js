/* ==========================================================================
   NeuKit - Phase 5: Quick Extras
   Local libs: marked.min.js + qrcode.min.js (reuses pdf-lib.min.js on demand)
   Sub-tabs: MD/TXT -> PDF, QR Code Generator, Color Palette Extractor
   Low-RAM: Downscaled <=120x120 quantization, immediate canvas reset & URL revoke.
   ========================================================================== */

(function () {
  'use strict';

  const PAGE_SIZES = {
    a4: [595.28, 841.89],
    letter: [612, 792]
  };
  const MARGINS = {
    normal: 54,
    compact: 34
  };
  const IMG_EXTS = ['png', 'jpg', 'jpeg', 'webp'];
  const MIME_BY_EXT = {
    pdf: 'application/pdf',
    png: 'image/png',
    svg: 'image/svg+xml;charset=utf-8',
    css: 'text/css;charset=utf-8',
    json: 'application/json;charset=utf-8',
    jpg: 'image/jpeg',
    jpeg: 'image/jpeg',
    webp: 'image/webp'
  };

  let shell = null;
  let rootEl = null;
  let activeSubTab = 'md';
  let busy = false;
  let refs = {};

  const activeObjectUrls = new Set();
  const activeCanvases = new Set();

  const mdState = {
    fileName: '',
    baseName: 'document',
    isPlainText: false,
    content: '',
    pageSize: 'a4',
    fontSize: 11,
    margins: 'normal'
  };

  const qrState = {
    mode: 'text',      // 'text' | 'wifi'
    text: 'https://neukit.local',
    wifiSsid: '',
    wifiPassword: '',
    wifiEnc: 'WPA',    // 'WPA' | 'WEP' | 'nopass'
    fgColor: '#000000',
    bgColor: '#ffffff',
    ecc: 'M',          // 'L' | 'M' | 'Q' | 'H'
    size: 512,         // 256 | 512 | 1024
    lastSvg: '',
    lastMatrix: null
  };

  const paletteState = {
    fileName: '',
    baseName: 'palette',
    thumbUrl: null,
    count: 6,          // 5..8
    colors: [],        // { hex, r, g, b, pct }
    sourceWidth: 0,
    sourceHeight: 0,
    lastFile: null,    // Keep small handle for re-extracting when count changes
    lastPath: null,
    lastExt: ''
  };

  // ========================================================================
  // Memory, Canvas & File Helpers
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
    const hasDoc = Boolean(mdState.content && mdState.content.length > 0 && mdState.fileName);
    const hasPalette = Boolean(paletteState.colors.length > 0 || paletteState.thumbUrl);
    const urls = activeObjectUrls.size;
    const canvases = activeCanvases.size;

    if (!hasDoc && !hasPalette && urls === 0 && canvases === 0) {
      shell.setMemoryStatus('Idle · 0 buffers');
      return;
    }
    const parts = [];
    if (hasDoc) parts.push('1 doc');
    if (hasPalette) parts.push(paletteState.colors.length + ' swatches');
    if (urls) parts.push(urls + ' URL');
    shell.setMemoryStatus(parts.join(' · '));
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

  function canvasToBlob(canvas, mime) {
    return new Promise((resolve, reject) => {
      canvas.toBlob((blob) => {
        if (blob) resolve(blob);
        else reject(new Error('Canvas encoding failed'));
      }, mime);
    });
  }

  async function saveBinaryFile(bytes, defaultName, filterName, ext) {
    const u8 = bytes instanceof Uint8Array ? bytes : new Uint8Array(bytes);
    if (shell.isNeutralino()) {
      const chosen = await window.Neutralino.os.showSaveDialog('Save file', {
        defaultPath: defaultName,
        filters: [{ name: filterName, extensions: [ext] }]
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

  async function saveTextFile(text, defaultName, filterName, ext) {
    if (shell.isNeutralino()) {
      const chosen = await window.Neutralino.os.showSaveDialog('Save file', {
        defaultPath: defaultName,
        filters: [{ name: filterName, extensions: [ext] }]
      });
      if (!chosen) return { saved: false, label: '' };
      const finalPath = ensureExtension(chosen, ext);
      await window.Neutralino.filesystem.writeFile(finalPath, text);
      return { saved: true, label: getFileNameFromPath(finalPath) };
    }

    const blob = new Blob([text], { type: MIME_BY_EXT[ext] || 'text/plain;charset=utf-8' });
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

  async function copyToClipboard(text, okMsg) {
    try {
      if (navigator.clipboard && navigator.clipboard.writeText) {
        await navigator.clipboard.writeText(text);
        shell.toast(okMsg, 'success');
        return;
      }
    } catch (_) {
      // Fallback below
    }
    const ta = document.createElement('textarea');
    ta.value = text;
    ta.setAttribute('readonly', '');
    ta.style.position = 'fixed';
    ta.style.left = '-9999px';
    document.body.appendChild(ta);
    ta.select();
    try {
      document.execCommand('copy');
      shell.toast(okMsg, 'success');
    } catch (_) {
      shell.toast('Copy failed.', 'error');
    } finally {
      document.body.removeChild(ta);
    }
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
      if (list.length > 0) onFiles(list);
    });
  }

  // ========================================================================
  // 1. MD / TXT -> Vector PDF (marked + pdf-lib on demand)
  // ========================================================================

  function sanitizePreviewHtml(dirtyHtml) {
    const tpl = document.createElement('template');
    tpl.innerHTML = dirtyHtml;

    const blocked = tpl.content.querySelectorAll('script, iframe, object, embed, style, form, input, button, textarea, select, link, meta');
    blocked.forEach((node) => node.remove());

    const all = tpl.content.querySelectorAll('*');
    all.forEach((el) => {
      Array.from(el.attributes).forEach((attr) => {
        const name = attr.name.toLowerCase();
        const val = attr.value.trim().toLowerCase();
        if (name.startsWith('on') || name === 'style') {
          el.removeAttribute(attr.name);
        } else if ((name === 'href' || name === 'src') && (val.startsWith('javascript:') || val.startsWith('data:'))) {
          el.removeAttribute(attr.name);
        }
      });
    });

    return tpl.innerHTML;
  }

  function renderMdPreview() {
    if (!refs.mdPreview) return;
    const text = mdState.content || '';
    if (!text.trim()) {
      refs.mdPreview.innerHTML = '';
      const empty = document.createElement('p');
      empty.textContent = 'Formatted preview appears here.';
      empty.className = 'control-note';
      refs.mdPreview.appendChild(empty);
      return;
    }

    if (mdState.isPlainText) {
      refs.mdPreview.innerHTML = '';
      const pre = document.createElement('pre');
      const code = document.createElement('code');
      code.textContent = text;
      pre.appendChild(code);
      refs.mdPreview.appendChild(pre);
      return;
    }

    const html = window.marked.parse(text, { breaks: true, gfm: true });
    refs.mdPreview.innerHTML = sanitizePreviewHtml(html);
  }

  function toWinAnsiSafe(raw) {
    return String(raw || '')
      .replace(/[\u2018\u2019]/g, "'")
      .replace(/[\u201C\u201D]/g, '"')
      .replace(/[\u2013\u2014]/g, '-')
      .replace(/\u2026/g, '...')
      .replace(/\u2022/g, '-')
      .replace(/\t/g, '  ')
      .replace(/[^\x09\x0A\x0D\x20-\x7E\xA0-\xFF]/g, '');
  }

  function flattenInlineTokens(tokens, style = { bold: false, italic: false, code: false }) {
    const runs = [];
    if (!Array.isArray(tokens)) return runs;

    for (let i = 0; i < tokens.length; i += 1) {
      const tok = tokens[i];
      if (tok.type === 'text') {
        if (tok.tokens && tok.tokens.length) {
          runs.push(...flattenInlineTokens(tok.tokens, style));
        } else {
          runs.push({ text: toWinAnsiSafe(tok.text || tok.raw || ''), ...style });
        }
      } else if (tok.type === 'strong') {
        runs.push(...flattenInlineTokens(tok.tokens, { ...style, bold: true }));
      } else if (tok.type === 'em') {
        runs.push(...flattenInlineTokens(tok.tokens, { ...style, italic: true }));
      } else if (tok.type === 'codespan') {
        runs.push({ text: toWinAnsiSafe(tok.text || ''), bold: style.bold, italic: false, code: true });
      } else if (tok.type === 'link') {
        runs.push(...flattenInlineTokens(tok.tokens, style));
      } else if (tok.type === 'br') {
        runs.push({ text: '\n', ...style });
      } else if (tok.type === 'escape') {
        runs.push({ text: toWinAnsiSafe(tok.text || ''), ...style });
      } else if (tok.text) {
        runs.push({ text: toWinAnsiSafe(tok.text), ...style });
      }
    }
    return runs;
  }

  function wrapStyledRuns(runs, maxWidth, fontSize, pickFont) {
    const lines = [];
    let current = [];
    let curW = 0;

    const pushLine = () => {
      lines.push(current);
      current = [];
      curW = 0;
    };

    for (let i = 0; i < runs.length; i += 1) {
      const run = runs[i];
      if (run.text === '\n') {
        pushLine();
        continue;
      }
      const font = pickFont(run);
      const chunks = run.text.split(/(\s+)/);
      for (let j = 0; j < chunks.length; j += 1) {
        const piece = chunks[j];
        if (!piece) continue;
        if (/^\s+$/.test(piece) && current.length === 0) continue;
        const w = font.widthOfTextAtSize(piece, fontSize);
        if (curW + w > maxWidth && current.length > 0 && !/^\s+$/.test(piece)) {
          pushLine();
          if (/^\s+$/.test(piece)) continue;
        }
        // Break overly long unspaced tokens (e.g. URLs) cleanly
        if (w > maxWidth && current.length === 0) {
          let buf = '';
          let bw = 0;
          for (let c = 0; c < piece.length; c += 1) {
            const ch = piece[c];
            const cw = font.widthOfTextAtSize(ch, fontSize);
            if (bw + cw > maxWidth && buf) {
              current.push({ text: buf, font, code: run.code });
              pushLine();
              buf = ch;
              bw = cw;
            } else {
              buf += ch;
              bw += cw;
            }
          }
          if (buf) {
            current.push({ text: buf, font, code: run.code });
            curW += bw;
          }
        } else {
          current.push({ text: piece, font, code: run.code });
          curW += w;
        }
      }
    }
    if (current.length > 0 || lines.length === 0) {
      lines.push(current);
    }
    return lines;
  }

  function wrapMonoText(text, font, fontSize, maxWidth) {
    const rawLines = toWinAnsiSafe(text).replace(/\r\n/g, '\n').split('\n');
    const out = [];
    for (let i = 0; i < rawLines.length; i += 1) {
      const line = rawLines[i];
      if (!line) {
        out.push('');
        continue;
      }
      if (font.widthOfTextAtSize(line, fontSize) <= maxWidth) {
        out.push(line);
        continue;
      }
      let buf = '';
      let bw = 0;
      for (let c = 0; c < line.length; c += 1) {
        const ch = line[c];
        const cw = font.widthOfTextAtSize(ch, fontSize);
        if (bw + cw > maxWidth && buf) {
          out.push(buf);
          buf = ch;
          bw = cw;
        } else {
          buf += ch;
          bw += cw;
        }
      }
      if (buf) out.push(buf);
    }
    return out;
  }

  async function ensurePdfLib() {
    if (window.PDFLib) return window.PDFLib;
    shell.setStatus('Loading PDF writer...', 'working');
    await shell.loadScript('libs/pdf/pdf-lib.min.js');
    if (!window.PDFLib) throw new Error('pdf-lib failed to load.');
    return window.PDFLib;
  }

  async function exportMarkdownToPdf() {
    const text = mdState.content || '';
    if (!text.trim() || busy) {
      shell.toast('Enter or load some text first.', 'warning');
      return;
    }

    busy = true;
    refs.mdExportBtn.disabled = true;
    shell.setStatus('Generating PDF...', 'working');

    let outBytes = null;
    try {
      const PDFLib = await ensurePdfLib();
      const { PDFDocument, StandardFonts, rgb } = PDFLib;
      const pdfDoc = await PDFDocument.create();

      const fontRegular = await pdfDoc.embedFont(StandardFonts.Helvetica);
      const fontBold = await pdfDoc.embedFont(StandardFonts.HelveticaBold);
      const fontItalic = await pdfDoc.embedFont(StandardFonts.HelveticaOblique);
      const fontBoldItalic = await pdfDoc.embedFont(StandardFonts.HelveticaBoldOblique);
      const fontMono = await pdfDoc.embedFont(StandardFonts.Courier);

      const pickFont = (run) => {
        if (run.code) return fontMono;
        if (run.bold && run.italic) return fontBoldItalic;
        if (run.bold) return fontBold;
        if (run.italic) return fontItalic;
        return fontRegular;
      };

      const [pageW, pageH] = PAGE_SIZES[mdState.pageSize] || PAGE_SIZES.a4;
      const margin = MARGINS[mdState.margins] || MARGINS.normal;
      const contentW = pageW - margin * 2;
      const baseSize = mdState.fontSize;
      const baseLineH = baseSize * 1.48;
      const bottomLimit = margin + 18;

      const pages = [];
      let page = null;
      let cursorY = 0;

      const newPage = () => {
        page = pdfDoc.addPage([pageW, pageH]);
        pages.push(page);
        cursorY = pageH - margin;
      };

      const ensureSpace = (neededH) => {
        if (!page || cursorY - neededH < bottomLimit) {
          newPage();
        }
      };

      const drawStyledLine = (segments, x, y, size, color) => {
        let cx = x;
        for (let i = 0; i < segments.length; i += 1) {
          const seg = segments[i];
          const w = seg.font.widthOfTextAtSize(seg.text, size);
          if (seg.code) {
            page.drawRectangle({
              x: cx - 1,
              y: y - 2,
              width: w + 2,
              height: size + 3,
              color: rgb(0.93, 0.94, 0.97)
            });
          }
          page.drawText(seg.text, { x: cx, y, size, font: seg.font, color });
          cx += w;
        }
      };

      const renderBlock = (token, indent = 0) => {
        if (token.type === 'space') {
          cursorY -= baseSize * 0.45;
          return;
        }
        if (token.type === 'hr') {
          ensureSpace(16);
          cursorY -= 6;
          page.drawLine({
            start: { x: margin + indent, y: cursorY },
            end: { x: pageW - margin, y: cursorY },
            thickness: 0.8,
            color: rgb(0.75, 0.78, 0.84)
          });
          cursorY -= 10;
          return;
        }
        if (token.type === 'heading') {
          const sizes = { 1: 1.75, 2: 1.45, 3: 1.22, 4: 1.08, 5: 1.0, 6: 0.95 };
          const hSize = baseSize * (sizes[token.depth] || 1.1);
          const hLineH = hSize * 1.32;
          const runs = flattenInlineTokens(token.tokens || [{ type: 'text', text: token.text }], { bold: true, italic: false, code: false });
          const lines = wrapStyledRuns(runs, contentW - indent, hSize, pickFont);
          ensureSpace(hLineH * lines.length + 12);
          cursorY -= token.depth === 1 ? 4 : 8;
          for (let i = 0; i < lines.length; i += 1) {
            drawStyledLine(lines[i], margin + indent, cursorY - hSize, hSize, rgb(0.08, 0.1, 0.15));
            cursorY -= hLineH;
          }
          if (token.depth === 1) {
            page.drawLine({
              start: { x: margin + indent, y: cursorY + 2 },
              end: { x: pageW - margin, y: cursorY + 2 },
              thickness: 1,
              color: rgb(0.82, 0.85, 0.9)
            });
            cursorY -= 6;
          } else {
            cursorY -= 3;
          }
          return;
        }
        if (token.type === 'paragraph' || token.type === 'text') {
          const runs = flattenInlineTokens(token.tokens || [{ type: 'text', text: token.text }]);
          const lines = wrapStyledRuns(runs, contentW - indent, baseSize, pickFont);
          for (let i = 0; i < lines.length; i += 1) {
            ensureSpace(baseLineH);
            drawStyledLine(lines[i], margin + indent, cursorY - baseSize, baseSize, rgb(0.14, 0.16, 0.21));
            cursorY -= baseLineH;
          }
          cursorY -= baseSize * 0.45;
          return;
        }
        if (token.type === 'code') {
          const cSize = Math.max(8.5, baseSize - 1.5);
          const cLineH = cSize * 1.42;
          const lines = wrapMonoText(token.text || '', fontMono, cSize, contentW - indent - 18);
          const padY = 8;
          const maxLinesPerChunk = Math.max(1, Math.floor((pageH - margin * 2 - 40) / cLineH));
          for (let start = 0; start < lines.length; start += maxLinesPerChunk) {
            const slice = lines.slice(start, start + maxLinesPerChunk);
            const boxH = slice.length * cLineH + padY * 2;
            ensureSpace(boxH + 4);
            page.drawRectangle({
              x: margin + indent,
              y: cursorY - boxH,
              width: contentW - indent,
              height: boxH,
              color: rgb(0.95, 0.96, 0.98),
              borderColor: rgb(0.84, 0.87, 0.92),
              borderWidth: 0.6
            });
            let ty = cursorY - padY - cSize;
            for (let k = 0; k < slice.length; k += 1) {
              if (slice[k]) {
                page.drawText(slice[k], {
                  x: margin + indent + 9,
                  y: ty,
                  size: cSize,
                  font: fontMono,
                  color: rgb(0.15, 0.2, 0.3)
                });
              }
              ty -= cLineH;
            }
            cursorY -= boxH + 8;
          }
          return;
        }
        if (token.type === 'blockquote') {
          const startY = cursorY;
          const subTokens = token.tokens || [];
          const qPage = page;
          for (let i = 0; i < subTokens.length; i += 1) {
            renderBlock(subTokens[i], indent + 14);
          }
          if (page === qPage && startY > cursorY) {
            page.drawRectangle({
              x: margin + indent + 2,
              y: cursorY + 4,
              width: 2.5,
              height: startY - cursorY - 4,
              color: rgb(0.23, 0.51, 0.96)
            });
          }
          return;
        }
        if (token.type === 'list') {
          const startNum = token.start || 1;
          for (let i = 0; i < token.items.length; i += 1) {
            const item = token.items[i];
            const bullet = token.ordered ? (startNum + i) + '.' : '-';
            const itemTextTokens = item.tokens || [];
            // Extract first paragraph inline content for bullet row
            const first = itemTextTokens[0];
            if (first && (first.type === 'text' || first.type === 'paragraph')) {
              const runs = flattenInlineTokens(first.tokens || [{ type: 'text', text: first.text }]);
              const lines = wrapStyledRuns(runs, contentW - indent - 18, baseSize, pickFont);
              ensureSpace(baseLineH);
              page.drawText(bullet, {
                x: margin + indent + 2,
                y: cursorY - baseSize,
                size: baseSize,
                font: fontBold,
                color: rgb(0.23, 0.51, 0.96)
              });
              for (let l = 0; l < lines.length; l += 1) {
                ensureSpace(baseLineH);
                drawStyledLine(lines[l], margin + indent + 18, cursorY - baseSize, baseSize, rgb(0.14, 0.16, 0.21));
                cursorY -= baseLineH;
              }
              for (let r = 1; r < itemTextTokens.length; r += 1) {
                renderBlock(itemTextTokens[r], indent + 18);
              }
            } else {
              for (let r = 0; r < itemTextTokens.length; r += 1) {
                renderBlock(itemTextTokens[r], indent + 18);
              }
            }
          }
          cursorY -= baseSize * 0.35;
        }
      };

      newPage();
      if (mdState.isPlainText) {
        const cSize = baseSize;
        const lines = wrapMonoText(text, fontMono, cSize, contentW);
        const lh = cSize * 1.42;
        for (let i = 0; i < lines.length; i += 1) {
          ensureSpace(lh);
          if (lines[i]) {
            page.drawText(lines[i], { x: margin, y: cursorY - cSize, size: cSize, font: fontMono, color: rgb(0.14, 0.16, 0.21) });
          }
          cursorY -= lh;
        }
      } else {
        const tokens = window.marked.lexer(text, { gfm: true, breaks: true });
        for (let i = 0; i < tokens.length; i += 1) {
          renderBlock(tokens[i], 0);
        }
      }

      // Page numbers
      const total = pages.length;
      for (let i = 0; i < total; i += 1) {
        const label = 'Page ' + (i + 1) + ' of ' + total;
        const lw = fontRegular.widthOfTextAtSize(label, 8.5);
        pages[i].drawText(label, {
          x: (pageW - lw) / 2,
          y: Math.max(16, margin * 0.48),
          size: 8.5,
          font: fontRegular,
          color: rgb(0.48, 0.52, 0.6)
        });
      }

      outBytes = await pdfDoc.save({ useObjectStreams: true });
      const res = await saveBinaryFile(outBytes, mdState.baseName + '.pdf', 'PDF Document', 'pdf');
      if (res.saved) {
        shell.toast('Saved ' + res.label + ' (' + total + ' page' + (total === 1 ? '' : 's') + ').', 'success');
      }
      shell.setStatus('Offline Ready', 'ready');
    } catch (err) {
      console.error(err);
      shell.setStatus('PDF export failed', 'error', 3500);
      shell.toast('PDF export failed: ' + (err.message || 'Unknown error'), 'error');
    } finally {
      outBytes = null;
      busy = false;
      refs.mdExportBtn.disabled = false;
    }
  }

  async function loadTextFileFromFileObj(file) {
    const { base, ext } = splitFileName(file.name);
    if (ext !== 'md' && ext !== 'txt' && ext !== 'markdown') {
      shell.toast('Please select a .md or .txt file.', 'warning');
      return;
    }
    const text = await file.text();
    mdState.fileName = file.name;
    mdState.baseName = base;
    mdState.isPlainText = ext === 'txt';
    mdState.content = text;
    refs.mdEditor.value = text;
    refs.mdFileName.textContent = file.name;
    renderMdPreview();
    updateMemoryStatus();
  }

  async function openMdFile() {
    if (shell.isNeutralino()) {
      const paths = await window.Neutralino.os.showOpenDialog('Open Markdown or Text file', {
        multiSelections: false,
        filters: [{ name: 'Markdown / Text', extensions: ['md', 'txt', 'markdown'] }]
      });
      if (!paths || paths.length === 0) return;
      const p = paths[0];
      const name = getFileNameFromPath(p);
      const { base, ext } = splitFileName(name);
      const text = await window.Neutralino.filesystem.readFile(p);
      mdState.fileName = name;
      mdState.baseName = base;
      mdState.isPlainText = ext === 'txt';
      mdState.content = text;
      refs.mdEditor.value = text;
      refs.mdFileName.textContent = name;
      renderMdPreview();
      updateMemoryStatus();
      return;
    }
    refs.mdFileInput.value = '';
    refs.mdFileInput.click();
  }

  // ========================================================================
  // 2. QR Code Generator (Pure inline SVG + Canvas PNG export)
  // ========================================================================

  function escapeWifiField(val) {
    return String(val || '').replace(/([\\;,:])/g, '\\$1');
  }

  function getQrPayloadString() {
    if (qrState.mode === 'wifi') {
      const ssid = escapeWifiField(qrState.wifiSsid);
      if (!ssid) return '';
      const pass = qrState.wifiEnc === 'nopass' ? '' : escapeWifiField(qrState.wifiPassword);
      return 'WIFI:T:' + qrState.wifiEnc + ';S:' + ssid + ';P:' + pass + ';;';
    }
    return String(qrState.text || '').trim();
  }

  function buildQrSvg(qr, fgColor, bgColor, pixelSize) {
    const count = qr.getModuleCount();
    const margin = 4;
    const total = count + margin * 2;
    let pathD = '';

    for (let r = 0; r < count; r += 1) {
      for (let c = 0; c < count; c += 1) {
        if (qr.isDark(r, c)) {
          pathD += 'M' + (c + margin) + ',' + (r + margin) + 'h1v1h-1z';
        }
      }
    }

    return (
      '<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 ' + total + ' ' + total +
      '" width="' + pixelSize + '" height="' + pixelSize + '" shape-rendering="crispEdges">' +
      '<rect width="100%" height="100%" fill="' + bgColor + '"/>' +
      '<path d="' + pathD + '" fill="' + fgColor + '"/>' +
      '</svg>'
    );
  }

  function renderQrPreview() {
    const payload = getQrPayloadString();
    refs.qrError.hidden = true;

    if (!payload) {
      qrState.lastSvg = '';
      qrState.lastMatrix = null;
      refs.qrPreviewFrame.innerHTML = '';
      const note = document.createElement('span');
      note.className = 'control-note';
      note.textContent = qrState.mode === 'wifi' ? 'Enter Wi-Fi SSID to generate QR.' : 'Enter text or URL to generate QR.';
      refs.qrPreviewFrame.appendChild(note);
      refs.qrPreviewFrame.style.backgroundColor = '#141820';
      refs.qrExportPngBtn.disabled = true;
      refs.qrExportSvgBtn.disabled = true;
      refs.qrCopySvgBtn.disabled = true;
      return;
    }

    try {
      const qr = window.qrcode(0, qrState.ecc);
      qr.addData(payload);
      qr.make();
      const svg = buildQrSvg(qr, qrState.fgColor, qrState.bgColor, qrState.size);
      qrState.lastSvg = svg;
      qrState.lastMatrix = qr;
      refs.qrPreviewFrame.style.backgroundColor = qrState.bgColor;
      refs.qrPreviewFrame.innerHTML = svg;
      refs.qrExportPngBtn.disabled = false;
      refs.qrExportSvgBtn.disabled = false;
      refs.qrCopySvgBtn.disabled = false;
    } catch (err) {
      qrState.lastSvg = '';
      qrState.lastMatrix = null;
      refs.qrError.textContent = 'Content too long for selected error correction level.';
      refs.qrError.hidden = false;
      refs.qrExportPngBtn.disabled = true;
      refs.qrExportSvgBtn.disabled = true;
      refs.qrCopySvgBtn.disabled = true;
    }
  }

  async function exportQrPng() {
    const qr = qrState.lastMatrix;
    if (!qr) return;
    let canvas = null;
    try {
      const size = qrState.size;
      const count = qr.getModuleCount();
      const margin = 4;
      const total = count + margin * 2;
      const cell = size / total;

      canvas = createOffscreenCanvas(size, size);
      const ctx = canvas.getContext('2d', { alpha: false });
      ctx.fillStyle = qrState.bgColor;
      ctx.fillRect(0, 0, size, size);
      ctx.fillStyle = qrState.fgColor;

      for (let r = 0; r < count; r += 1) {
        for (let c = 0; c < count; c += 1) {
          if (qr.isDark(r, c)) {
            const x = Math.floor((c + margin) * cell);
            const y = Math.floor((r + margin) * cell);
            const w = Math.ceil((c + margin + 1) * cell) - x;
            const h = Math.ceil((r + margin + 1) * cell) - y;
            ctx.fillRect(x, y, w, h);
          }
        }
      }

      const blob = await canvasToBlob(canvas, 'image/png');
      const bytes = new Uint8Array(await blob.arrayBuffer());
      const res = await saveBinaryFile(bytes, 'qr-' + size + '.png', 'PNG Image', 'png');
      if (res.saved) {
        shell.toast('Saved ' + res.label + '.', 'success');
      }
    } catch (err) {
      shell.toast('PNG export failed.', 'error');
    } finally {
      clearCanvas(canvas);
    }
  }

  async function exportQrSvg() {
    if (!qrState.lastSvg) return;
    const res = await saveTextFile(qrState.lastSvg, 'qr-' + qrState.size + '.svg', 'SVG Image', 'svg');
    if (res.saved) {
      shell.toast('Saved ' + res.label + '.', 'success');
    }
  }

  // ========================================================================
  // 3. Color Palette Extractor (Pure Canvas Median-Cut Quantization)
  // ========================================================================

  function rgbToHex(r, g, b) {
    const toH = (v) => Math.max(0, Math.min(255, Math.round(v))).toString(16).padStart(2, '0');
    return ('#' + toH(r) + toH(g) + toH(b)).toUpperCase();
  }

  function extractDominantColors(rgbaData, targetCount) {
    const pixels = [];
    for (let i = 0; i < rgbaData.length; i += 4) {
      if (rgbaData[i + 3] < 128) continue;
      pixels.push([rgbaData[i], rgbaData[i + 1], rgbaData[i + 2]]);
    }
    if (pixels.length === 0) return [];

    // Median-cut splitting along widest RGB channel
    const buckets = [pixels];
    while (buckets.length < targetCount) {
      let splitIdx = -1;
      let maxRange = -1;
      let splitChannel = 0;

      for (let i = 0; i < buckets.length; i += 1) {
        const b = buckets[i];
        if (b.length < 2) continue;
        let minR = 255, maxR = 0, minG = 255, maxG = 0, minB = 255, maxB = 0;
        for (let j = 0; j < b.length; j += 1) {
          const p = b[j];
          if (p[0] < minR) minR = p[0]; if (p[0] > maxR) maxR = p[0];
          if (p[1] < minG) minG = p[1]; if (p[1] > maxG) maxG = p[1];
          if (p[2] < minB) minB = p[2]; if (p[2] > maxB) maxB = p[2];
        }
        const rRange = maxR - minR;
        const gRange = maxG - minG;
        const bRange = maxB - minB;
        const range = Math.max(rRange, gRange, bRange);
        // Weight slightly by bucket size so dominant regions split accurately
        const score = range * Math.log2(b.length + 1);
        if (score > maxRange) {
          maxRange = score;
          splitIdx = i;
          splitChannel = rRange >= gRange && rRange >= bRange ? 0 : gRange >= bRange ? 1 : 2;
        }
      }

      if (splitIdx < 0) break;
      const bucket = buckets.splice(splitIdx, 1)[0];
      bucket.sort((a, b) => a[splitChannel] - b[splitChannel]);
      // Split at the midpoint between min and max channel values (keeps distinct color clusters intact)
      const minV = bucket[0][splitChannel];
      const maxV = bucket[bucket.length - 1][splitChannel];
      const midVal = (minV + maxV) / 2;
      let splitAt = Math.floor(bucket.length / 2);
      for (let j = 1; j < bucket.length; j += 1) {
        if (bucket[j][splitChannel] > midVal) {
          splitAt = j;
          break;
        }
      }
      if (splitAt <= 0 || splitAt >= bucket.length) splitAt = Math.floor(bucket.length / 2);
      buckets.push(bucket.slice(0, splitAt));
      buckets.push(bucket.slice(splitAt));
    }

    // Refine bucket centroids with 4 lightweight k-means iterations (<2ms on <=120x120)
    const centroids = buckets
      .filter((b) => b.length > 0)
      .map((b) => {
        let sr = 0, sg = 0, sb = 0;
        for (let i = 0; i < b.length; i += 1) {
          sr += b[i][0]; sg += b[i][1]; sb += b[i][2];
        }
        return [sr / b.length, sg / b.length, sb / b.length];
      });

    const k = centroids.length;
    const sumsR = new Float64Array(k);
    const sumsG = new Float64Array(k);
    const sumsB = new Float64Array(k);
    const counts = new Int32Array(k);

    for (let iter = 0; iter < 4; iter += 1) {
      sumsR.fill(0); sumsG.fill(0); sumsB.fill(0); counts.fill(0);
      for (let i = 0; i < pixels.length; i += 1) {
        const p = pixels[i];
        let best = 0;
        let bestDist = Infinity;
        for (let c = 0; c < k; c += 1) {
          const dr = p[0] - centroids[c][0];
          const dg = p[1] - centroids[c][1];
          const db = p[2] - centroids[c][2];
          const d = dr * dr + dg * dg + db * db;
          if (d < bestDist) {
            bestDist = d;
            best = c;
          }
        }
        sumsR[best] += p[0];
        sumsG[best] += p[1];
        sumsB[best] += p[2];
        counts[best] += 1;
      }
      for (let c = 0; c < k; c += 1) {
        if (counts[c] > 0) {
          centroids[c][0] = sumsR[c] / counts[c];
          centroids[c][1] = sumsG[c] / counts[c];
          centroids[c][2] = sumsB[c] / counts[c];
        }
      }
    }

    const totalPixels = pixels.length;
    const palette = [];
    for (let c = 0; c < k; c += 1) {
      if (counts[c] === 0) continue;
      const r = Math.round(centroids[c][0]);
      const g = Math.round(centroids[c][1]);
      const bl = Math.round(centroids[c][2]);
      palette.push({
        r, g, b: bl,
        hex: rgbToHex(r, g, bl),
        pct: (counts[c] / totalPixels) * 100
      });
    }
    palette.sort((a, b) => b.pct - a.pct);

    return palette;
  }

  async function processPaletteFromBlob(blob, fileName, baseName, ext) {
    let canvas = null;
    let drawable = null;
    let tempUrl = null;
    try {
      if (typeof window.createImageBitmap === 'function') {
        drawable = await window.createImageBitmap(blob);
        paletteState.sourceWidth = drawable.width;
        paletteState.sourceHeight = drawable.height;
      } else {
        tempUrl = createTrackedUrl(blob);
        const img = new Image();
        await new Promise((resolve, reject) => {
          img.addEventListener('load', () => resolve(), { once: true });
          img.addEventListener('error', () => reject(new Error('Could not decode image.')), { once: true });
          img.src = tempUrl;
        });
        drawable = img;
        paletteState.sourceWidth = img.naturalWidth;
        paletteState.sourceHeight = img.naturalHeight;
      }

      // Downscale strictly to max 120x120 for ultra-fast, low-RAM quantization
      const maxDim = 120;
      const scale = Math.min(maxDim / paletteState.sourceWidth, maxDim / paletteState.sourceHeight, 1);
      const sw = Math.max(1, Math.round(paletteState.sourceWidth * scale));
      const sh = Math.max(1, Math.round(paletteState.sourceHeight * scale));

      canvas = createOffscreenCanvas(sw, sh);
      const ctx = canvas.getContext('2d', { willReadFrequently: true });
      ctx.drawImage(drawable, 0, 0, sw, sh);
      const data = ctx.getImageData(0, 0, sw, sh).data;
      paletteState.colors = extractDominantColors(data, paletteState.count);
      clearCanvas(canvas);
      canvas = null;

      if (paletteState.thumbUrl) revokeTrackedUrl(paletteState.thumbUrl);
      paletteState.thumbUrl = createTrackedUrl(blob);
      paletteState.fileName = fileName;
      paletteState.baseName = baseName;
      paletteState.lastExt = ext;

      renderPaletteUI();
      updateMemoryStatus();
    } finally {
      clearCanvas(canvas);
      if (drawable && typeof drawable.close === 'function') drawable.close();
      if (tempUrl) revokeTrackedUrl(tempUrl);
    }
  }

  async function reextractPalette() {
    if (!paletteState.lastFile && !paletteState.lastPath) return;
    try {
      let blob = paletteState.lastFile;
      if (!blob && paletteState.lastPath && shell.isNeutralino()) {
        const ab = await window.Neutralino.filesystem.readBinaryFile(paletteState.lastPath);
        blob = new Blob([ab], { type: MIME_BY_EXT[paletteState.lastExt] || 'image/png' });
      }
      if (blob) {
        await processPaletteFromBlob(blob, paletteState.fileName, paletteState.baseName, paletteState.lastExt);
      }
    } catch (err) {
      shell.toast('Failed to re-extract palette.', 'error');
    }
  }

  function clearPalette() {
    if (paletteState.thumbUrl) {
      revokeTrackedUrl(paletteState.thumbUrl);
      paletteState.thumbUrl = null;
    }
    paletteState.colors = [];
    paletteState.fileName = '';
    paletteState.baseName = 'palette';
    paletteState.sourceWidth = 0;
    paletteState.sourceHeight = 0;
    paletteState.lastFile = null;
    paletteState.lastPath = null;
    paletteState.lastExt = '';
    renderPaletteUI();
    updateMemoryStatus();
  }

  function renderPaletteUI() {
    const hasColors = paletteState.colors.length > 0;
    refs.palDropZone.hidden = hasColors;
    refs.palBody.hidden = !hasColors;
    refs.palExportCssBtn.disabled = !hasColors;
    refs.palExportJsonBtn.disabled = !hasColors;
    refs.palCloseBtn.disabled = !hasColors;

    refs.palCountBtns.forEach((b) => {
      b.classList.toggle('is-active', Number(b.dataset.palCount) === paletteState.count);
    });

    if (!hasColors) {
      refs.palThumb.removeAttribute('src');
      refs.palGrid.innerHTML = '';
      return;
    }

    if (paletteState.thumbUrl) {
      refs.palThumb.src = paletteState.thumbUrl;
    }
    refs.palMetaName.textContent = paletteState.fileName;
    refs.palMetaInfo.textContent =
      paletteState.sourceWidth + 'x' + paletteState.sourceHeight + ' · ' + paletteState.colors.length + ' dominant colors';

    refs.palGrid.innerHTML = '';
    paletteState.colors.forEach((c) => {
      const card = document.createElement('div');
      card.className = 'swatch-card';

      const block = document.createElement('div');
      block.className = 'swatch-color-block';
      block.style.backgroundColor = c.hex;

      const body = document.createElement('div');
      body.className = 'swatch-card-body';

      const topRow = document.createElement('div');
      topRow.className = 'swatch-hex-row';
      const hexEl = document.createElement('span');
      hexEl.className = 'swatch-hex';
      hexEl.textContent = c.hex;
      const pctEl = document.createElement('span');
      pctEl.className = 'swatch-pct';
      pctEl.textContent = c.pct.toFixed(1) + '%';
      topRow.appendChild(hexEl);
      topRow.appendChild(pctEl);

      const rgbEl = document.createElement('span');
      rgbEl.className = 'swatch-rgb';
      rgbEl.textContent = 'rgb(' + c.r + ', ' + c.g + ', ' + c.b + ')';

      const copyBtn = document.createElement('button');
      copyBtn.type = 'button';
      copyBtn.className = 'btn btn-secondary btn-sm swatch-copy-btn';
      copyBtn.textContent = 'Copy HEX';
      copyBtn.addEventListener('click', () => copyToClipboard(c.hex, 'Copied ' + c.hex));

      body.appendChild(topRow);
      body.appendChild(rgbEl);
      body.appendChild(copyBtn);

      card.appendChild(block);
      card.appendChild(body);
      refs.palGrid.appendChild(card);
    });
  }

  async function exportPaletteCss() {
    if (paletteState.colors.length === 0) return;
    const lines = [':root {'];
    paletteState.colors.forEach((c, i) => {
      lines.push('  --color-' + (i + 1) + ': ' + c.hex + '; /* ' + c.pct.toFixed(1) + '% */');
    });
    lines.push('}');
    const res = await saveTextFile(lines.join('\n') + '\n', paletteState.baseName + '-palette.css', 'CSS File', 'css');
    if (res.saved) shell.toast('Saved ' + res.label + '.', 'success');
  }

  async function exportPaletteJson() {
    if (paletteState.colors.length === 0) return;
    const payload = {
      source: paletteState.fileName,
      colors: paletteState.colors.map((c, i) => ({
        index: i + 1,
        hex: c.hex,
        rgb: [c.r, c.g, c.b],
        percent: Number(c.pct.toFixed(2))
      }))
    };
    const res = await saveTextFile(JSON.stringify(payload, null, 2) + '\n', paletteState.baseName + '-palette.json', 'JSON File', 'json');
    if (res.saved) shell.toast('Saved ' + res.label + '.', 'success');
  }

  // ========================================================================
  // Cleanup & Sub-Tab Switching
  // ========================================================================

  function releaseAllResources() {
    mdState.fileName = '';
    mdState.content = '';
    mdState.isPlainText = false;
    mdState.baseName = 'document';
    if (refs.mdEditor) refs.mdEditor.value = '';
    if (refs.mdFileName) refs.mdFileName.textContent = 'Untitled.md';
    if (refs.mdPreview) renderMdPreview();

    qrState.lastSvg = '';
    qrState.lastMatrix = null;

    clearPalette();
    Array.from(activeCanvases).forEach((c) => clearCanvas(c));
    Array.from(activeObjectUrls).forEach((u) => revokeTrackedUrl(u));
    updateMemoryStatus();
  }

  function switchSubTab(subTab) {
    if (activeSubTab === subTab) return;
    activeSubTab = subTab;
    refs.subTabBtns.forEach((btn) => {
      const active = btn.dataset.qeTab === subTab;
      btn.classList.toggle('is-active', active);
      btn.setAttribute('aria-selected', active ? 'true' : 'false');
    });
    refs.subTabPanels.forEach((panel) => {
      panel.hidden = panel.dataset.qePanel !== subTab;
    });
    if (subTab === 'qr') renderQrPreview();
  }

  // ========================================================================
  // Template (Zero Inline Styles, Zero Emojis, Inline SVGs Only)
  // ========================================================================

  function buildTemplate() {
    return `
      <header class="pdf-header">
        <div class="converter-heading">
          <h1 class="converter-title">Quick Extras</h1>
          <p class="converter-subtitle">Markdown-to-PDF, offline QR codes, and image color palettes.</p>
        </div>
        <nav class="pdf-subtabs" role="tablist" aria-label="Quick Extras tools">
          <button class="subtab-btn is-active" type="button" role="tab" aria-selected="true" data-qe-tab="md">
            <svg viewBox="0 0 24 24" width="14" height="14" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true">
              <path d="M14 2H7a2 2 0 0 0-2 2v16a2 2 0 0 0 2 2h10a2 2 0 0 0 2-2V7z"></path>
              <path d="M14 2v5h5"></path>
              <line x1="9" y1="13" x2="15" y2="13"></line>
              <line x1="9" y1="17" x2="13" y2="17"></line>
            </svg>
            <span>MD / TXT &rarr; PDF</span>
          </button>
          <button class="subtab-btn" type="button" role="tab" aria-selected="false" data-qe-tab="qr">
            <svg viewBox="0 0 24 24" width="14" height="14" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true">
              <rect x="3" y="3" width="7" height="7"></rect>
              <rect x="14" y="3" width="7" height="7"></rect>
              <rect x="3" y="14" width="7" height="7"></rect>
              <path d="M14 14h3v3h-3zM20 14v.01M14 20h.01M17 17h4v4h-4"></path>
            </svg>
            <span>QR Generator</span>
          </button>
          <button class="subtab-btn" type="button" role="tab" aria-selected="false" data-qe-tab="palette">
            <svg viewBox="0 0 24 24" width="14" height="14" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true">
              <circle cx="13.5" cy="6.5" r=".5" fill="currentColor"></circle>
              <circle cx="17.5" cy="10.5" r=".5" fill="currentColor"></circle>
              <circle cx="8.5" cy="7.5" r=".5" fill="currentColor"></circle>
              <circle cx="6.5" cy="12.5" r=".5" fill="currentColor"></circle>
              <path d="M12 2C6.5 2 2 6.5 2 12s4.5 10 10 10c.926 0 1.648-.746 1.648-1.688 0-.437-.18-.835-.437-1.125-.29-.289-.438-.652-.438-1.125a1.64 1.64 0 0 1 1.668-1.668h1.996c3.051 0 5.555-2.503 5.555-5.554C21.965 6.012 17.461 2 12 2z"></path>
            </svg>
            <span>Color Palette</span>
          </button>
        </nav>
      </header>

      <!-- Sub-tab 1: MD / TXT -> PDF -->
      <div class="pdf-panel" data-qe-panel="md" role="tabpanel">
        <div class="pdf-tool-grid">
          <section id="qe-md-stage" class="pdf-stage-card" aria-label="Markdown editor and preview">
            <input id="qe-md-file-input" type="file" accept=".md,.txt,.markdown,text/markdown,text/plain" hidden>
            <div class="pdf-stage-toolbar">
              <span id="qe-md-file-name" class="pdf-stage-summary">Untitled.md</span>
              <div class="pdf-toolbar-group">
                <button id="qe-md-open-btn" class="btn btn-secondary btn-sm" type="button">Open File</button>
                <button id="qe-md-clear-btn" class="btn btn-ghost btn-sm" type="button">Clear</button>
              </div>
            </div>
            <div class="md-split">
              <div class="md-pane">
                <span class="md-pane-label">Editor (Drop .md / .txt)</span>
                <textarea id="qe-md-editor" class="md-textarea" placeholder="# Title&#10;&#10;Write or paste Markdown or plain text here..."></textarea>
              </div>
              <div class="md-pane">
                <span class="md-pane-label">Live Preview</span>
                <div id="qe-md-preview" class="md-preview"></div>
              </div>
            </div>
          </section>

          <aside class="controls-panel" aria-label="PDF export options">
            <div class="control-group">
              <span class="control-label">Page Size</span>
              <div class="mode-toggle" role="group" aria-label="Page size">
                <button class="segmented-btn is-active" type="button" data-md-page="a4">A4</button>
                <button class="segmented-btn" type="button" data-md-page="letter">Letter</button>
              </div>
            </div>

            <div class="control-group">
              <div class="control-label-row">
                <label class="control-label" for="qe-md-font-slider">Font Size</label>
                <span id="qe-md-font-value" class="control-value">11 pt</span>
              </div>
              <input id="qe-md-font-slider" class="range-input" type="range" min="10" max="14" step="1" value="11">
            </div>

            <div class="control-group">
              <span class="control-label">Margins</span>
              <div class="mode-toggle" role="group" aria-label="Page margins">
                <button class="segmented-btn is-active" type="button" data-md-margin="normal">Normal</button>
                <button class="segmented-btn" type="button" data-md-margin="compact">Compact</button>
              </div>
              <p class="control-note">Exports clean selectable vector PDF text using pdf-lib (zero rasterization).</p>
            </div>

            <div class="export-actions">
              <button id="qe-md-export-btn" class="btn btn-primary btn-export" type="button">Export Vector PDF</button>
            </div>
          </aside>
        </div>
      </div>

      <!-- Sub-tab 2: QR Code Generator -->
      <div class="pdf-panel" data-qe-panel="qr" role="tabpanel" hidden>
        <div class="pdf-tool-grid">
          <section class="pdf-stage-card" aria-label="QR code preview">
            <div class="pdf-stage-toolbar">
              <span class="pdf-stage-summary">Live Vector Preview</span>
              <span id="qe-qr-size-label" class="pdf-stage-summary">512px export</span>
            </div>
            <div class="qr-stage-wrap">
              <div id="qe-qr-preview" class="qr-preview-frame" aria-label="Generated QR code"></div>
              <p id="qe-qr-error" class="error-text" hidden></p>
            </div>
          </section>

          <aside class="controls-panel" aria-label="QR code options">
            <div class="control-group">
              <span class="control-label">QR Mode</span>
              <div class="mode-toggle" role="group" aria-label="QR payload mode">
                <button class="segmented-btn is-active" type="button" data-qr-mode="text">Text / URL</button>
                <button class="segmented-btn" type="button" data-qr-mode="wifi">Wi-Fi</button>
              </div>
            </div>

            <div id="qe-qr-text-group" class="control-group">
              <label class="control-label" for="qe-qr-text-input">Text or URL</label>
              <input id="qe-qr-text-input" class="text-input" type="text" value="https://neukit.local" placeholder="https://example.com">
            </div>

            <div id="qe-qr-wifi-group" class="control-group" hidden>
              <label class="control-label" for="qe-qr-ssid">Network SSID</label>
              <input id="qe-qr-ssid" class="text-input" type="text" placeholder="MyWiFi">
              <label class="control-label" for="qe-qr-pass">Password</label>
              <input id="qe-qr-pass" class="text-input" type="text" placeholder="Network password">
              <label class="control-label" for="qe-qr-enc">Encryption</label>
              <select id="qe-qr-enc" class="select-input">
                <option value="WPA" selected>WPA / WPA2</option>
                <option value="WEP">WEP</option>
                <option value="nopass">None (Open)</option>
              </select>
            </div>

            <div class="control-group">
              <span class="control-label">Colors</span>
              <div class="qr-color-grid">
                <div class="color-picker-row">
                  <label class="control-note" for="qe-qr-fg">FG</label>
                  <input id="qe-qr-fg" class="color-picker-input" type="color" value="#000000">
                </div>
                <div class="color-picker-row">
                  <label class="control-note" for="qe-qr-bg">BG</label>
                  <input id="qe-qr-bg" class="color-picker-input" type="color" value="#ffffff">
                </div>
              </div>
            </div>

            <div class="control-group">
              <span class="control-label">Error Correction</span>
              <div class="qr-ecc-grid" role="group" aria-label="Error correction level">
                <button class="chip-btn" type="button" data-qr-ecc="L">L</button>
                <button class="chip-btn is-active" type="button" data-qr-ecc="M">M</button>
                <button class="chip-btn" type="button" data-qr-ecc="Q">Q</button>
                <button class="chip-btn" type="button" data-qr-ecc="H">H</button>
              </div>
            </div>

            <div class="control-group">
              <span class="control-label">Export Size</span>
              <div class="ico-size-grid" role="group" aria-label="QR export size">
                <button class="chip-btn" type="button" data-qr-size="256">256px</button>
                <button class="chip-btn is-active" type="button" data-qr-size="512">512px</button>
                <button class="chip-btn" type="button" data-qr-size="1024">1024px</button>
              </div>
            </div>

            <div class="export-actions">
              <div class="qr-actions-row">
                <button id="qe-qr-export-png" class="btn btn-primary btn-sm" type="button">Export PNG</button>
                <button id="qe-qr-export-svg" class="btn btn-secondary btn-sm" type="button">Export SVG</button>
              </div>
              <button id="qe-qr-copy-svg" class="btn btn-ghost btn-sm" type="button">Copy SVG</button>
            </div>
          </aside>
        </div>
      </div>

      <!-- Sub-tab 3: Color Palette Extractor -->
      <div class="pdf-panel" data-qe-panel="palette" role="tabpanel" hidden>
        <div class="pdf-tool-grid">
          <section id="qe-pal-stage" class="pdf-stage-card" aria-label="Color palette extractor stage">
            <input id="qe-pal-file-input" type="file" accept=".png,.jpg,.jpeg,.webp,image/png,image/jpeg,image/webp" hidden>
            <div id="qe-pal-drop-zone" class="drop-zone" role="button" tabindex="0" aria-label="Drop an image here to extract dominant colors">
              <div class="drop-icon" aria-hidden="true">
                <svg viewBox="0 0 24 24" width="26" height="26" fill="none" stroke="currentColor" stroke-width="1.7" stroke-linecap="round" stroke-linejoin="round">
                  <circle cx="13.5" cy="6.5" r=".5" fill="currentColor"></circle>
                  <circle cx="17.5" cy="10.5" r=".5" fill="currentColor"></circle>
                  <circle cx="8.5" cy="7.5" r=".5" fill="currentColor"></circle>
                  <circle cx="6.5" cy="12.5" r=".5" fill="currentColor"></circle>
                  <path d="M12 2C6.5 2 2 6.5 2 12s4.5 10 10 10c.926 0 1.648-.746 1.648-1.688 0-.437-.18-.835-.437-1.125-.29-.289-.438-.652-.438-1.125a1.64 1.64 0 0 1 1.668-1.668h1.996c3.051 0 5.555-2.503 5.555-5.554C21.965 6.012 17.461 2 12 2z"></path>
                </svg>
              </div>
              <h2 class="drop-title">Drop an image to extract colors</h2>
              <p class="drop-hint">Pure Canvas median-cut quantization (max 120x120 buffer)</p>
              <button id="qe-pal-choose-btn" class="btn btn-primary" type="button">Choose Image</button>
            </div>
            <div id="qe-pal-body" class="palette-stage-body" hidden>
              <div class="palette-preview-bar">
                <img id="qe-pal-thumb" class="palette-thumb" alt="Palette source thumbnail">
                <div class="queue-info">
                  <div id="qe-pal-meta-name" class="queue-name"></div>
                  <div id="qe-pal-meta-info" class="queue-meta"></div>
                </div>
              </div>
              <div id="qe-pal-grid" class="palette-grid"></div>
            </div>
          </section>

          <aside class="controls-panel" aria-label="Color palette options">
            <div class="control-group">
              <span class="control-label">Dominant Colors</span>
              <div class="qr-ecc-grid" role="group" aria-label="Number of extracted colors">
                <button class="chip-btn" type="button" data-pal-count="5">5</button>
                <button class="chip-btn is-active" type="button" data-pal-count="6">6</button>
                <button class="chip-btn" type="button" data-pal-count="7">7</button>
                <button class="chip-btn" type="button" data-pal-count="8">8</button>
              </div>
              <p class="control-note">Downscales to max 120x120px on a temporary canvas, then releases immediately.</p>
            </div>
            <div class="export-actions">
              <button id="qe-pal-export-css" class="btn btn-primary btn-export" type="button" disabled>Export CSS Variables</button>
              <button id="qe-pal-export-json" class="btn btn-secondary btn-export" type="button" disabled>Export JSON</button>
              <button id="qe-pal-close-btn" class="btn btn-ghost btn-sm" type="button" disabled>Close Image</button>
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
      btn.addEventListener('click', () => switchSubTab(btn.dataset.qeTab));
    });

    // --- MD / TXT -> PDF ---
    refs.mdEditor.addEventListener('input', () => {
      mdState.content = refs.mdEditor.value;
      renderMdPreview();
      updateMemoryStatus();
    });
    refs.mdOpenBtn.addEventListener('click', openMdFile);
    refs.mdFileInput.addEventListener('change', async () => {
      const f = refs.mdFileInput.files && refs.mdFileInput.files[0];
      if (f) await loadTextFileFromFileObj(f);
    });
    bindDropZone(refs.mdStage, async (files) => {
      if (files[0]) await loadTextFileFromFileObj(files[0]);
    });
    refs.mdClearBtn.addEventListener('click', () => {
      mdState.fileName = '';
      mdState.baseName = 'document';
      mdState.isPlainText = false;
      mdState.content = '';
      refs.mdEditor.value = '';
      refs.mdFileName.textContent = 'Untitled.md';
      renderMdPreview();
      updateMemoryStatus();
    });
    refs.mdPageBtns.forEach((b) => {
      b.addEventListener('click', () => {
        mdState.pageSize = b.dataset.mdPage;
        refs.mdPageBtns.forEach((x) => x.classList.toggle('is-active', x.dataset.mdPage === mdState.pageSize));
      });
    });
    refs.mdMarginBtns.forEach((b) => {
      b.addEventListener('click', () => {
        mdState.margins = b.dataset.mdMargin;
        refs.mdMarginBtns.forEach((x) => x.classList.toggle('is-active', x.dataset.mdMargin === mdState.margins));
      });
    });
    refs.mdFontSlider.addEventListener('input', () => {
      mdState.fontSize = Number(refs.mdFontSlider.value);
      refs.mdFontValue.textContent = mdState.fontSize + ' pt';
    });
    refs.mdExportBtn.addEventListener('click', exportMarkdownToPdf);

    // --- QR Generator ---
    refs.qrModeBtns.forEach((b) => {
      b.addEventListener('click', () => {
        qrState.mode = b.dataset.qrMode;
        refs.qrModeBtns.forEach((x) => x.classList.toggle('is-active', x.dataset.qrMode === qrState.mode));
        refs.qrTextGroup.hidden = qrState.mode !== 'text';
        refs.qrWifiGroup.hidden = qrState.mode !== 'wifi';
        renderQrPreview();
      });
    });
    refs.qrTextInput.addEventListener('input', () => { qrState.text = refs.qrTextInput.value; renderQrPreview(); });
    refs.qrSsidInput.addEventListener('input', () => { qrState.wifiSsid = refs.qrSsidInput.value; renderQrPreview(); });
    refs.qrPassInput.addEventListener('input', () => { qrState.wifiPassword = refs.qrPassInput.value; renderQrPreview(); });
    refs.qrEncSelect.addEventListener('change', () => {
      qrState.wifiEnc = refs.qrEncSelect.value;
      refs.qrPassInput.disabled = qrState.wifiEnc === 'nopass';
      renderQrPreview();
    });
    refs.qrFgInput.addEventListener('input', () => { qrState.fgColor = refs.qrFgInput.value; renderQrPreview(); });
    refs.qrBgInput.addEventListener('input', () => { qrState.bgColor = refs.qrBgInput.value; renderQrPreview(); });
    refs.qrEccBtns.forEach((b) => {
      b.addEventListener('click', () => {
        qrState.ecc = b.dataset.qrEcc;
        refs.qrEccBtns.forEach((x) => x.classList.toggle('is-active', x.dataset.qrEcc === qrState.ecc));
        renderQrPreview();
      });
    });
    refs.qrSizeBtns.forEach((b) => {
      b.addEventListener('click', () => {
        qrState.size = Number(b.dataset.qrSize);
        refs.qrSizeLabel.textContent = qrState.size + 'px export';
        refs.qrSizeBtns.forEach((x) => x.classList.toggle('is-active', Number(x.dataset.qrSize) === qrState.size));
        renderQrPreview();
      });
    });
    refs.qrExportPngBtn.addEventListener('click', exportQrPng);
    refs.qrExportSvgBtn.addEventListener('click', exportQrSvg);
    refs.qrCopySvgBtn.addEventListener('click', () => {
      if (qrState.lastSvg) copyToClipboard(qrState.lastSvg, 'Copied QR SVG to clipboard.');
    });

    // --- Color Palette Extractor ---
    const openPaletteImage = async () => {
      if (shell.isNeutralino()) {
        const paths = await window.Neutralino.os.showOpenDialog('Select image', {
          multiSelections: false,
          filters: [{ name: 'Images', extensions: IMG_EXTS }]
        });
        if (!paths || paths.length === 0) return;
        const p = paths[0];
        const name = getFileNameFromPath(p);
        const { base, ext } = splitFileName(name);
        const ab = await window.Neutralino.filesystem.readBinaryFile(p);
        const blob = new Blob([ab], { type: MIME_BY_EXT[ext] || 'image/png' });
        paletteState.lastFile = null;
        paletteState.lastPath = p;
        await processPaletteFromBlob(blob, name, base, ext);
        return;
      }
      refs.palFileInput.value = '';
      refs.palFileInput.click();
    };
    refs.palChooseBtn.addEventListener('click', (e) => { e.stopPropagation(); openPaletteImage(); });
    refs.palDropZone.addEventListener('click', openPaletteImage);
    refs.palFileInput.addEventListener('change', async () => {
      const f = refs.palFileInput.files && refs.palFileInput.files[0];
      if (!f) return;
      const { base, ext } = splitFileName(f.name);
      if (!IMG_EXTS.includes(ext)) {
        shell.toast('Use PNG, JPG, or WebP image.', 'warning');
        return;
      }
      paletteState.lastFile = f;
      paletteState.lastPath = null;
      await processPaletteFromBlob(f, f.name, base, ext);
    });
    bindDropZone(refs.palStage, async (files) => {
      const f = files[0];
      if (!f) return;
      const { base, ext } = splitFileName(f.name);
      if (!IMG_EXTS.includes(ext)) {
        shell.toast('Use PNG, JPG, or WebP image.', 'warning');
        return;
      }
      paletteState.lastFile = f;
      paletteState.lastPath = null;
      await processPaletteFromBlob(f, f.name, base, ext);
    });
    refs.palCountBtns.forEach((b) => {
      b.addEventListener('click', async () => {
        paletteState.count = Number(b.dataset.palCount);
        refs.palCountBtns.forEach((x) => x.classList.toggle('is-active', Number(x.dataset.palCount) === paletteState.count));
        if (paletteState.colors.length > 0) await reextractPalette();
      });
    });
    refs.palExportCssBtn.addEventListener('click', exportPaletteCss);
    refs.palExportJsonBtn.addEventListener('click', exportPaletteJson);
    refs.palCloseBtn.addEventListener('click', clearPalette);
  }

  // ========================================================================
  // Module Registration & Lifecycle
  // ========================================================================

  function mount(container, appShell) {
    shell = appShell;
    rootEl = container;
    if (!window.marked || !window.qrcode) {
      throw new Error('Quick Extras libraries failed to initialize.');
    }
    rootEl.innerHTML = buildTemplate();

    refs = {
      subTabBtns: Array.from(rootEl.querySelectorAll('[data-qe-tab]')),
      subTabPanels: Array.from(rootEl.querySelectorAll('[data-qe-panel]')),
      // MD
      mdStage: rootEl.querySelector('#qe-md-stage'),
      mdFileInput: rootEl.querySelector('#qe-md-file-input'),
      mdFileName: rootEl.querySelector('#qe-md-file-name'),
      mdOpenBtn: rootEl.querySelector('#qe-md-open-btn'),
      mdClearBtn: rootEl.querySelector('#qe-md-clear-btn'),
      mdEditor: rootEl.querySelector('#qe-md-editor'),
      mdPreview: rootEl.querySelector('#qe-md-preview'),
      mdPageBtns: Array.from(rootEl.querySelectorAll('[data-md-page]')),
      mdMarginBtns: Array.from(rootEl.querySelectorAll('[data-md-margin]')),
      mdFontSlider: rootEl.querySelector('#qe-md-font-slider'),
      mdFontValue: rootEl.querySelector('#qe-md-font-value'),
      mdExportBtn: rootEl.querySelector('#qe-md-export-btn'),
      // QR
      qrPreviewFrame: rootEl.querySelector('#qe-qr-preview'),
      qrSizeLabel: rootEl.querySelector('#qe-qr-size-label'),
      qrError: rootEl.querySelector('#qe-qr-error'),
      qrModeBtns: Array.from(rootEl.querySelectorAll('[data-qr-mode]')),
      qrTextGroup: rootEl.querySelector('#qe-qr-text-group'),
      qrWifiGroup: rootEl.querySelector('#qe-qr-wifi-group'),
      qrTextInput: rootEl.querySelector('#qe-qr-text-input'),
      qrSsidInput: rootEl.querySelector('#qe-qr-ssid'),
      qrPassInput: rootEl.querySelector('#qe-qr-pass'),
      qrEncSelect: rootEl.querySelector('#qe-qr-enc'),
      qrFgInput: rootEl.querySelector('#qe-qr-fg'),
      qrBgInput: rootEl.querySelector('#qe-qr-bg'),
      qrEccBtns: Array.from(rootEl.querySelectorAll('[data-qr-ecc]')),
      qrSizeBtns: Array.from(rootEl.querySelectorAll('[data-qr-size]')),
      qrExportPngBtn: rootEl.querySelector('#qe-qr-export-png'),
      qrExportSvgBtn: rootEl.querySelector('#qe-qr-export-svg'),
      qrCopySvgBtn: rootEl.querySelector('#qe-qr-copy-svg'),
      // Palette
      palStage: rootEl.querySelector('#qe-pal-stage'),
      palFileInput: rootEl.querySelector('#qe-pal-file-input'),
      palDropZone: rootEl.querySelector('#qe-pal-drop-zone'),
      palChooseBtn: rootEl.querySelector('#qe-pal-choose-btn'),
      palBody: rootEl.querySelector('#qe-pal-body'),
      palThumb: rootEl.querySelector('#qe-pal-thumb'),
      palMetaName: rootEl.querySelector('#qe-pal-meta-name'),
      palMetaInfo: rootEl.querySelector('#qe-pal-meta-info'),
      palGrid: rootEl.querySelector('#qe-pal-grid'),
      palCountBtns: Array.from(rootEl.querySelectorAll('[data-pal-count]')),
      palExportCssBtn: rootEl.querySelector('#qe-pal-export-css'),
      palExportJsonBtn: rootEl.querySelector('#qe-pal-export-json'),
      palCloseBtn: rootEl.querySelector('#qe-pal-close-btn')
    };

    bindEvents();
    renderMdPreview();
    renderQrPreview();
    renderPaletteUI();
    updateMemoryStatus();
  }

  function onDeactivate() {
    releaseAllResources();
  }

  function cleanup() {
    releaseAllResources();
  }

  window.AppShell.registerModule('quick-extras', {
    mount,
    onDeactivate,
    cleanup
  });
})();
