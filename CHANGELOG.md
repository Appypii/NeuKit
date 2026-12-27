# Changelog

## 1.5.0

- Initial public release with all 5 offline modules:
  - **Image Converter**: PNG, JPG, WebP, and ICO (`32x32` / `64x64` / `256x256`) conversion, resize, quality control, and low-RAM cleanup.
  - **PDF Suite**: Local Viewer, Merge, Split, Compress (Lossless and Strong), and PDF <-> Image conversion.
  - **Image Lab**: Sequential Bulk Resize/Compress, Interactive Crop, lossless EXIF Stripper, and offline AI BG Remover (`u2netp.onnx` via lazy Web Worker).
  - **Quick Extras**: MD/TXT to vector PDF, QR Code Generator (Text/URL and Wi-Fi), and Color Palette Extractor.
  - **Media Studio**: Single-threaded offline `ffmpeg.wasm` Audio/Video Converter and Video-to-GIF Trimmer.
- Dark-mode desktop UI refinement with layered surfaces, restrained hairlines, macOS-style segmented controls, and a reserved footer auto-updater slot.
