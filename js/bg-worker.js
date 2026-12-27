/* ==========================================================================
   NeuKit - Phase 4: Lazy Web Worker for Offline AI Background Removal
   Runs u2netp.onnx on single-threaded onnxruntime-web WASM (no SAB required).
   Releases tensors & session immediately after posting the mask back.
   ========================================================================== */

'use strict';

const MODEL_SIZE = 320;
const MEAN = [0.485, 0.456, 0.406];
const STD = [0.229, 0.224, 0.225];

function preprocessRgbaToTensor(rgbaBytes) {
  const pixelCount = MODEL_SIZE * MODEL_SIZE;
  const tensorData = new Float32Array(3 * pixelCount);
  const gOffset = pixelCount;
  const bOffset = pixelCount * 2;

  for (let i = 0; i < pixelCount; i += 1) {
    const p = i * 4;
    const r = rgbaBytes[p] / 255;
    const g = rgbaBytes[p + 1] / 255;
    const b = rgbaBytes[p + 2] / 255;

    tensorData[i] = (r - MEAN[0]) / STD[0];
    tensorData[gOffset + i] = (g - MEAN[1]) / STD[1];
    tensorData[bOffset + i] = (b - MEAN[2]) / STD[2];
  }

  return tensorData;
}

function normalizeMask(rawOutput) {
  const pixelCount = MODEL_SIZE * MODEL_SIZE;
  const len = Math.min(rawOutput.length, pixelCount);
  let min = Infinity;
  let max = -Infinity;

  for (let i = 0; i < len; i += 1) {
    const v = rawOutput[i];
    if (v < min) min = v;
    if (v > max) max = v;
  }

  const range = max - min;
  const mask = new Uint8ClampedArray(pixelCount);

  if (!Number.isFinite(range) || range < 1e-6) {
    return mask;
  }

  for (let i = 0; i < len; i += 1) {
    const norm = (rawOutput[i] - min) / range;
    mask[i] = Math.min(255, Math.max(0, Math.round(norm * 255)));
  }

  return mask;
}

self.addEventListener('message', async (event) => {
  const payload = event.data;
  if (!payload || payload.type !== 'run') return;

  let session = null;
  let inputTensor = null;
  let outputTensor = null;
  let tensorData = null;

  try {
    self.postMessage({ type: 'status', message: 'Loading local model...' });

    if (typeof self.ort === 'undefined') {
      self.importScripts(payload.ortScriptUrl);
    }

    const ort = self.ort;
    if (!ort || !ort.InferenceSession) {
      throw new Error('ONNX Runtime Web failed to initialize.');
    }

    // Strict low-RAM single-threaded WASM settings (no SharedArrayBuffer needed)
    ort.env.wasm.wasmPaths = {
      'ort-wasm-simd.wasm': payload.wasmSimdUrl
    };
    ort.env.wasm.numThreads = 1;
    ort.env.wasm.proxy = false;
    ort.env.wasm.simd = true;

    const modelRes = await fetch(payload.modelUrl);
    if (!modelRes.ok) {
      throw new Error('Failed to load local model (' + modelRes.status + ').');
    }
    let modelBuffer = await modelRes.arrayBuffer();

    session = await ort.InferenceSession.create(modelBuffer, {
      executionProviders: ['wasm'],
      graphOptimizationLevel: 'basic'
    });
    modelBuffer = null; // Drop raw model copy immediately after session init

    self.postMessage({ type: 'status', message: 'Removing background...' });

    const rgbaBytes = new Uint8ClampedArray(payload.rgbaBuffer);
    tensorData = preprocessRgbaToTensor(rgbaBytes);

    inputTensor = new ort.Tensor('float32', tensorData, [1, 3, MODEL_SIZE, MODEL_SIZE]);
    const inputName = session.inputNames[0];
    const feeds = {};
    feeds[inputName] = inputTensor;

    const results = await session.run(feeds);
    const outputName = session.outputNames[0];
    outputTensor = results[outputName];

    if (!outputTensor || !outputTensor.data) {
      throw new Error('Model returned an empty mask tensor.');
    }

    const mask = normalizeMask(outputTensor.data);

    // Release ONNX tensors & session explicitly before transferring mask back
    if (typeof inputTensor.dispose === 'function') inputTensor.dispose();
    inputTensor = null;
    if (typeof outputTensor.dispose === 'function') outputTensor.dispose();
    outputTensor = null;
    if (typeof session.release === 'function') {
      await session.release();
    }
    session = null;
    tensorData = null;

    self.postMessage(
      {
        type: 'done',
        maskBuffer: mask.buffer,
        size: MODEL_SIZE
      },
      [mask.buffer]
    );
  } catch (err) {
    self.postMessage({
      type: 'error',
      message: (err && err.message) ? err.message : 'Background removal inference failed.'
    });
  } finally {
    try {
      if (inputTensor && typeof inputTensor.dispose === 'function') inputTensor.dispose();
      if (outputTensor && typeof outputTensor.dispose === 'function') outputTensor.dispose();
      if (session && typeof session.release === 'function') {
        await session.release();
      }
    } catch (_) {
      // Ignore disposal errors
    }
    tensorData = null;
  }
});
