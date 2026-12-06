// KetCode V5 — offline Whisper STT worker. Runs in an Electron utilityProcess (own process,
// own memory). Protocol over process.parentPort:
//   in:  {type:'init', modelPath, dtype}      -> out {type:'ready', loadS} | {type:'init-error', error}
//   in:  {type:'transcribe', id, pcm:F32Array}-> out {type:'result', id, text} | {type:'error', id, error}
//   in:  {type:'dispose'}
// Model layout (verified in the offline benchmark on this machine): modelPath/onnx-community/
// whisper-tiny.en/{config,tokenizer,…}.json + onnx/*_quantized.onnx, loaded 100% offline.
import { pipeline, env } from '@huggingface/transformers';
import path from 'node:path';

env.allowRemoteModels = false;          // hard offline: bundled model or nothing
env.allowLocalModels = true;
env.localModelPath = process.env.KET_STT_MODELS || path.join(process.cwd(), 'models');
env.backends.onnx.wasm.numThreads = 1;  // native onnxruntime-node does the heavy lifting

let pipe = null;

function post(msg) { process.parentPort.postMessage(msg); }

async function init({ modelPath, dtype = 'q8' }) {
  if (modelPath) env.localModelPath = modelPath;
  const t0 = performance.now();
  pipe = await pipeline('automatic-speech-recognition', 'onnx-community/whisper-tiny.en', { dtype, device: 'cpu' });
  // warm the graph so the first real transcription is fast
  await pipe(new Float32Array(16000));
  post({ type: 'ready', loadS: +((performance.now() - t0) / 1000).toFixed(2) });
}

async function transcribe({ id, pcm }) {
  if (!pipe) throw new Error('STT worker not initialised');
  if (!(pcm instanceof Float32Array)) throw new TypeError('pcm must be a Float32Array (16 kHz mono)');
  if (pcm.length === 0) { post({ type: 'result', id, text: '' }); return; }
  const out = await pipe(pcm);
  post({ type: 'result', id, text: (out?.text ?? '').trim() });
}

process.parentPort.on('message', async (e) => {
  const msg = e.data ?? {};
  try {
    if (msg.type === 'init') await init(msg);
    else if (msg.type === 'transcribe') await transcribe(msg);
    else if (msg.type === 'dispose') { pipe = null; post({ type: 'disposed' }); }
  } catch (err) {
    if (msg.type === 'init') post({ type: 'init-error', error: String(err.message ?? err) });
    else post({ type: 'error', id: msg.id, error: String(err.message ?? err) });
  }
});
