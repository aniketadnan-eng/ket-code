// KetCode V5 — voice glue for the renderer: mic capture (16 kHz mono), provider/local
// speech-to-text, and text-to-speech with Windows voices.
let stream = null, ctx = null, processor = null, chunks = [], recording = false, onLevel = null;

async function startRecording({ onChunk, level } = {}) {
  if (recording) return;
  onLevel = level ?? null;
  stream = await navigator.mediaDevices.getUserMedia({ audio: { channelCount: 1, echoCancellation: true, noiseSuppression: true } });
  ctx = new AudioContext({ sampleRate: 16000 });
  const src = ctx.createMediaStreamSource(stream);
  chunks = [];
  processor = ctx.createScriptProcessor(4096, 1, 1);
  processor.onaudioprocess = (e) => {
    const d = e.inputBuffer.getChannelData(0);
    if (!recording) return;
    chunks.push(new Float32Array(d));
    if (onLevel) {
      let sum = 0;
      for (let i = 0; i < d.length; i += 1) sum += d[i] * d[i];
      onLevel(Math.sqrt(sum / d.length));
    }
  };
  src.connect(processor);
  processor.connect(ctx.destination); // some stacks need the sink for the callback to fire
  recording = true;
  void onChunk;
}

/** Stops and returns { pcm: Float32Array at ctx.sampleRate, wavBase64 } (16 kHz mono). */
async function stopRecording() {
  recording = false;
  try { processor?.disconnect(); stream?.getTracks().forEach((t) => t.stop()); await ctx?.close(); } catch { /* already closed */ }
  const rate = ctx?.sampleRate ?? 16000;
  const total = chunks.reduce((s, c) => s + c.length, 0);
  const pcm = new Float32Array(total);
  let off = 0;
  for (const c of chunks) { pcm.set(c, off); off += c.length; }
  chunks = []; processor = null; stream = null; ctx = null;
  // resample to 16 kHz if the mic ran at another rate (e.g. 48 kHz devices)
  const pcm16k = rate === 16000 ? pcm : resample(pcm, rate, 16000);
  return { pcm: pcm16k, wavBase64: encodeWav(pcm16k, 16000) };
}

function isRecording() { return recording; }

function resample(input, from, to) {
  const ratio = from / to;
  const out = new Float32Array(Math.round(input.length / ratio));
  for (let i = 0; i < out.length; i += 1) {
    const pos = i * ratio, i0 = Math.floor(pos), frac = pos - i0;
    const a = input[i0] ?? 0, b = input[i0 + 1] ?? a;
    out[i] = a + (b - a) * frac;
  }
  return out;
}

function encodeWav(samples, rate) {
  const buf = new ArrayBuffer(44 + samples.length * 2);
  const view = new DataView(buf);
  const wstr = (off, s) => { for (let i = 0; i < s.length; i += 1) view.setUint8(off + i, s.charCodeAt(i)); };
  wstr(0, "RIFF"); view.setUint32(4, 36 + samples.length * 2, true); wstr(8, "WAVE");
  wstr(12, "fmt "); view.setUint32(16, 16, true); view.setUint16(20, 1, true); view.setUint16(22, 1, true);
  view.setUint32(24, rate, true); view.setUint32(28, rate * 2, true); view.setUint16(32, 2, true); view.setUint16(34, 16, true);
  wstr(36, "data"); view.setUint32(40, samples.length * 2, true);
  let off = 44;
  for (let i = 0; i < samples.length; i += 1, off += 2) {
    const s = Math.max(-1, Math.min(1, samples[i]));
    view.setInt16(off, s < 0 ? s * 0x8000 : s * 0x7fff, true);
  }
  const bytes = new Uint8Array(buf);
  let bin = "";
  for (let i = 0; i < bytes.length; i += 0x8000) bin += String.fromCharCode(...bytes.subarray(i, i + 0x8000));
  return btoa(bin);
}

/** Transcribes via the configured path. Local = offline whisper (bundled with the app). */
async function transcribe(pcm, { settings }) {
  const v = settings?.voice ?? {};
  if (v.stt === "local") {
    const r = await window.ketcode.voice.transcribeLocal(pcm);
    if (r.text != null) return r.text;
    throw new Error(r.error ?? "Local speech-to-text failed");
  }
  if (v.providerModelId) {
    const r = await window.ketcode.voice.transcribe(pcmToWavBase64(pcm));
    if (r.text != null) return r.text;
    throw new Error(r.error ?? "Provider speech-to-text failed");
  }
  throw new Error("Voice is not set up yet — open Settings > Voice.");
}

function pcmToWavBase64(pcm, rate = 16000) { return encodeWav(pcm, rate); }

// ---- text to speech (Windows voices via speechSynthesis) ----
export function speak(text, { voiceURI, rate = 1 } = {}) {
  try {
    window.speechSynthesis.cancel();
    const u = new SpeechSynthesisUtterance(String(text ?? "").slice(0, 1200));
    const voices = window.speechSynthesis.getVoices();
    const v = voices.find((x) => x.voiceURI === voiceURI) ?? voices.find((x) => /en[-_]/i.test(x.lang) && /windows|natural|microsoft/i.test(x.name));
    if (v) u.voice = v;
    u.rate = rate;
    window.speechSynthesis.speak(u);
  } catch { /* TTS unavailable */ }
}
export function stopSpeaking() { try { window.speechSynthesis.cancel(); } catch { /* ignore */ } }
export function listVoices() { try { return window.speechSynthesis.getVoices().map((v) => ({ uri: v.voiceURI, name: v.name, lang: v.lang })); } catch { return []; } }

export default { startRecording, stopRecording, isRecording, transcribe, speak, stopSpeaking, listVoices, encodeWav };
