# NeuKit

**NeuKit** is a lightweight, 100% offline desktop utility suite built with Neutralinojs, plain HTML, CSS, and vanilla JavaScript. Designed to run smoothly on 4 GB RAM systems across Windows, Linux, and macOS with zero uploads, zero telemetry, and strict on-demand lazy loading.

## Included Modules

1. **Image Converter**
   - Offline conversion between PNG, JPG, JPEG, WebP, BMP, and GIF (first frame) via HTML5 Canvas.
   - Target formats: PNG, JPG, WebP, and multi-resolution Windows ICO (`32x32`, `64x64`, `256x256`).
   - Quality slider (`10%-100%`), transparency matte fill for JPG, aspect-locked resize, and Before/After size preview.

2. **PDF Suite**
   - Bundled local `pdf-lib` and `PDF.js` engines (loaded only when opened).
   - Single-page **Viewer**, **Merge**, **Split** (custom ranges or individual pages), **Compress** (Lossless and Strong rasterize), and **PDF <-> Image** conversion.

3. **Image Lab**
   - **Bulk Resize / Compress** processed sequentially one file at a time to keep peak RAM low.
   - **Interactive Crop** with draggable/resizable handles, aspect presets, rotate, and flip.
   - **EXIF Metadata Stripper** with lossless binary stripping for JPEG, PNG, and WebP (plus optional clean canvas re-encode).
   - **Offline AI BG Remover** powered by local `u2netp.onnx` and single-threaded `onnxruntime-web` WASM inside a self-terminating Web Worker.

4. **Quick Extras**
   - **MD / TXT -> PDF** split editor with live sanitized preview and selectable vector PDF export.
   - **QR Code Generator** (Text/URL and Wi-Fi modes) with PNG/SVG export and Copy SVG.
   - **Color Palette Extractor** using downscaled pure-Canvas quantization with CSS Variables and JSON export.

5. **Media Studio**
   - Lazy-loaded single-threaded `ffmpeg.wasm` engine (zero `SharedArrayBuffer` required).
   - **Audio / Video Converter** (`MP4`, `MP3`, `WAV`, `WebM`, `GIF`) with presets and audio bitrate selection.
   - **Video-to-GIF Trimmer** with native preview, range trimming, and `palettegen` + `paletteuse` optimization.

## Silent Auto-Updates Hosting

This folder hosts the files required by Neutralinojs's built-in `Neutralino.updater` API:

- `manifest.json` — Checked by the desktop app for version updates.
- `resources.neu` — Packaged application bundle downloaded silently when a newer version is published.

Before publishing, replace `YOUR_USERNAME` and `YOUR_REPO` in `manifest.json` with your actual GitHub repository coordinates.
