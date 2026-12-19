// KetCode V5 — voice service (main process). Local offline STT via a whisper utilityProcess
// (model ships with the app; no download, no consent dialog needed) with provider STT as a
// fallback for users who configure one. Provider path uses the OpenAI-compatible
// /audio/transcriptions interface.
const path = require("node:path");
const fs = require("node:fs");
const providers = require("./providers.cjs");

class STTService {
  constructor({ app, extraDirs = [] }) {
    this.app = app;
    this.child = null;
    this.seq = 1;
    this.pending = new Map();
    this.ready = null;
    this.extraDirs = extraDirs;         // V5.14.2: the one-time download lands here
    this.modelPath = this.locateModel();
  }
  /** Model locations, best first: <userData>/models (the one-time download — works in
   *  dev AND packaged builds; the source zips never bundle the model, which was the
   *  whole reason voice input did nothing), resources/models (packaged), <app>/models. */
  locateModel() {
    const candidates = [
      ...this.extraDirs,
      path.join(this.app?.getPath?.("userData") ?? "", "models"),
      path.join(process.resourcesPath ?? "", "models"),
      path.join(this.app?.getAppPath?.() ?? "", "models"),
    ];
    for (const c of candidates) {
      if (fs.existsSync(path.join(c, "onnx-community", "whisper-tiny.en", "config.json"))) return c;
    }
    return null;
  }
  get available() { return this.modelPath != null; }

  /** Re-locate the model after a download (called by the ensureModel IPC). */
  refreshModelPath() {
    this.modelPath = this.locateModel();
    return this.available;
  }

  ensureReady() {
    if (this.ready) return this.ready;
    this.ready = new Promise((resolve, reject) => {
      if (!this.available) { reject(new Error("The offline voice model is not bundled in this build.")); return; }
      // Load Electron lazily so path/model discovery remains testable in plain Node.
      const { utilityProcess } = require("electron");
      const child = utilityProcess.fork(path.join(__dirname, "stt-worker.mjs"), [], {
        serviceName: "ket-stt",
        env: { ...process.env, KET_STT_MODELS: this.modelPath },
        stdio: "ignore",
      });
      this.child = child;
      const fail = (e) => { this.child = null; this.ready = null; reject(new Error(String(e?.error ?? e?.message ?? e))); };
      child.on("message", (msg) => {
        if (msg.type === "ready") resolve(true);
        else if (msg.type === "init-error") fail(msg);
        else if (msg.type === "result" || msg.type === "error") {
          const p = this.pending.get(msg.id);
          if (p) {
            this.pending.delete(msg.id);
            clearTimeout(p.timer);
            if (msg.type === "error") p.reject(new Error(msg.error));
            else p.resolve(msg.text ?? "");
          }
        }
      });
      child.on("exit", () => { this.child = null; this.ready = null; for (const [, p] of this.pending) { clearTimeout(p.timer); p.reject(new Error("STT worker exited")); } this.pending.clear(); });
      child.postMessage({ type: "init", modelPath: this.modelPath, dtype: "q8" });
    });
    return this.ready;
  }

  /** Float32Array 16 kHz mono -> text. */
  async transcribe(pcm, timeoutMs = 60000) {
    await this.ensureReady();
    const id = this.seq++;
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => { this.pending.delete(id); reject(new Error("Transcription timed out")); }, timeoutMs);
      this.pending.set(id, { resolve, reject, timer });
      this.child.postMessage({ type: "transcribe", id, pcm });
    });
  }

  stop() {
    try { this.child?.kill(); } catch { /* already gone */ }
    this.child = null; this.ready = null;
  }
}

/** Provider speech-to-text (settings voice.stt = "provider"). 16 kHz mono WAV base64. */
async function transcribeProvider({ keystore, settings, wavBase64 }) {
  const modelId = settings.get().voice.providerModelId;
  const entry = keystore.secret(modelId || keystore.first()?.id);
  if (!entry) throw new Error("No model configured — add one first.");
  const text = await providers.transcribeAudio({ url: entry.url, apiKey: entry.apiKey, model: entry.model || "whisper-1" }, wavBase64);
  return { text };
}

module.exports = { STTService, transcribeProvider };
