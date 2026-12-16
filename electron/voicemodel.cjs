// KetCode V5.14.2 — one-time download of the offline whisper model (whisper-tiny.en, q8
// ONNX) from huggingface.co into <dataDir>/models. The source zips never bundle the model
// (it was the reason "voice input doesn't work" on every dev copy), so Ket downloads it
// ONCE with the user's consent, and STT works fully offline afterwards. Files land in the
// exact layout stt-worker.mjs + transformers.js expect:
//   <dir>/onnx-community/whisper-tiny.en/{config,preprocessor_config,tokenizer}.json
//   <dir>/onnx-community/whisper-tiny.en/onnx/{encoder,decoder}_*_quantized.onnx
// Pure Node + injectable fetch, so the download logic is unit-testable offline.
const fs = require("node:fs");
const path = require("node:path");

const MODEL_REPO = "onnx-community/whisper-tiny.en";
const BASE_URL = `https://huggingface.co/${MODEL_REPO}/resolve/main`;

// required for the ASR pipeline with dtype q8; generation_config is optional
const FILES = [
  { rel: "config.json", required: true },
  { rel: "preprocessor_config.json", required: true },
  { rel: "tokenizer.json", required: true },
  { rel: "generation_config.json", required: false },
  { rel: "onnx/encoder_model_quantized.onnx", required: true },
  { rel: "onnx/decoder_model_merged_quantized.onnx", required: true },
];

const modelDir = (root) => path.join(String(root ?? ""), "onnx-community", "whisper-tiny.en");

/** True when every required file exists (non-empty). Pure, no network. */
function isDownloaded(root) {
  const dir = modelDir(root);
  return FILES.filter((f) => f.required).every((f) => {
    try { return fs.statSync(path.join(dir, f.rel)).size > 0; } catch { return false; }
  });
}

function downloadFile(fileUrl, dest, { fetchImpl = fetch, timeoutMs = 300000 } = {}) {
  return new Promise((resolve, reject) => {
    fetchImpl(fileUrl, { signal: AbortSignal.timeout(timeoutMs) }).then(async (res) => {
      if (!res.ok) return reject(new Error(`${res.status} ${res.statusText} for ${fileUrl}`));
      const len = Number(res.headers.get("content-length") ?? "0");
      let got = 0;
      const out = fs.createWriteStream(`${dest}.part`);
      try {
        for await (const chunk of res.body) {
          got += chunk.length;
          out.write(chunk);
        }
        await new Promise((r) => out.end(r));
        if (len > 0 && got !== len) throw new Error(`incomplete download (${got}/${len} bytes)`);
        fs.renameSync(`${dest}.part`, dest);
        resolve({ bytes: got });
      } catch (e) { try { out.destroy(); } catch { /* gone */ } try { fs.unlinkSync(`${dest}.part`); } catch { /* gone */ } reject(e); }
    }).catch((e) => reject(new Error(`download failed: ${e.cause?.code ?? e.message ?? e}`)));
  });
}

/**
 * Downloads the model once. Skips files that already exist, reports progress via
 * onProgress({ file, pct, done, error }), writes atomically (.part + rename) and
 * verifies the layout at the end. Returns { ok } or { ok:false, error }.
 */
async function downloadWhisper(root, { fetchImpl = fetch, onProgress = () => {}, timeoutMs = 300000 } = {}) {
  const dir = modelDir(root);
  try {
    fs.mkdirSync(path.join(dir, "onnx"), { recursive: true });
  } catch (e) { return { ok: false, error: `cannot create the model folder: ${e.message}` }; }
  let doneCount = 0;
  for (const f of FILES) {
    const dest = path.join(dir, f.rel);
    // already downloaded (e.g. a resume): skip
    if (fs.existsSync(dest) && fs.statSync(dest).size > 0) { doneCount += 1; onProgress({ file: f.rel, pct: doneCount / FILES.length, done: false, skipped: true }); continue; }
    let lastErr = null;
    for (let attempt = 1; attempt <= 2; attempt += 1) {
      try {
        await downloadFile(`${BASE_URL}/${f.rel}`, dest, { fetchImpl, timeoutMs });
        doneCount += 1;
        onProgress({ file: f.rel, pct: doneCount / FILES.length, done: false, skipped: false });
        lastErr = null;
        break;
      } catch (e) {
        lastErr = f.required ? e : null;
        if (!f.required) break;           // optional file: skip on any failure
        onProgress({ file: f.rel, pct: doneCount / FILES.length, done: false, error: e.message });
      }
    }
    if (lastErr) return { ok: false, error: `could not download ${f.rel}: ${lastErr.message}` };
  }
  onProgress({ file: null, pct: 1, done: true });
  if (!isDownloaded(root)) return { ok: false, error: "download finished but files are missing" };
  return { ok: true, dir };
}

module.exports = { downloadWhisper, isDownloaded, modelDir, FILES, BASE_URL };
