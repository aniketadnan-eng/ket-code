// KetCode V5.14.3 — Phase 2 helper: extract plain text from a PDF without any new
// dependency (Node's zlib inflates the content streams; text is rebuilt from the
// Tj / TJ / ' / " operators inside BT…ET blocks). Works for the normal case —
// text-based lecture PDFs and exported notes. A scanned PDF (images, no text layer)
// is detected and reported HONESTLY ("no extractable text") instead of returning
// garbage. Pure Node, unit-testable.
const zlib = require("node:zlib");

/** PDF string literals: (text) with escapes, or <hex> for the simple case. */
function decodePdfString(raw, hex) {
  if (hex) {
    const h = raw.replace(/[^0-9a-fA-F]/g, "");
    let out = "";
    for (let i = 0; i + 1 < h.length; i += 2) out += String.fromCharCode(parseInt(h.slice(i, i + 2), 16));
    return out;
  }
  let out = "";
  for (let i = 0; i < raw.length; i += 1) {
    const ch = raw[i];
    if (ch !== "\\") { out += ch; continue; }
    const n = raw[++i];
    if (n === undefined) break;
    if (n === "n") out += "\n";
    else if (n === "r") out += "\r";
    else if (n === "t") out += "\t";
    else if (n === "b" || n === "f") out += " ";
    else if (n >= "0" && n <= "7") { // octal escape (up to 3 digits)
      let oct = n;
      while (oct.length < 3 && raw[i + 1] >= "0" && raw[i + 1] <= "7") oct += raw[++i];
      out += String.fromCharCode(parseInt(oct, 8) & 0xff);
    } else out += n;
  }
  return out;
}

/** Splits "(..)..(..)"-style TJ arrays into their literal strings. */
function literalStrings(segment) {
  const parts = [];
  let i = 0;
  while (i < segment.length) {
    const open = segment.indexOf("(", i);
    const hexOpen = segment.indexOf("<", i);
    if (open < 0 && hexOpen < 0) break;
    if (hexOpen >= 0 && (open < 0 || hexOpen < open)) {
      // <hex> only counts when it looks like a PDF string, not a dictionary or tag
      const close = segment.indexOf(">", hexOpen);
      if (close < 0) { i = hexOpen + 1; continue; }
      const body = segment.slice(hexOpen + 1, close);
      if (!/^[0-9a-fA-F\s]*$/.test(body)) { i = hexOpen + 1; continue; }
      parts.push({ raw: body, hex: true });
      i = close + 1;
    } else {
      let depth = 1, j = open + 1, body = "";
      while (j < segment.length && depth > 0) {
        const c = segment[j];
        if (c === "\\") { body += c + (segment[j + 1] ?? ""); j += 2; continue; }
        if (c === "(") depth += 1;
        if (c === ")") { depth -= 1; if (depth === 0) break; }
        body += c; j += 1;
      }
      parts.push({ raw: body, hex: false });
      i = j + 1;
    }
  }
  return parts;
}

/** Text from one content stream (already decoded to a string). */
function textFromStream(content) {
  const out = [];
  // walk the operators we care about, in order
  const re = /\((?:\\.|[^\\()])*\)|<[0-9a-fA-F\s]+>|T[jJ*]|Tf|Td|TD|Tm|BT|ET|Tw|TL/g;
  let m, line = "", sawText = false;
  const flush = () => { if (line.trim()) out.push(line.trim()); line = ""; };
  while ((m = re.exec(content))) {
    const tok = m[0];
    if (tok.startsWith("(")) { line += decodePdfString(tok.slice(1, -1), false); sawText = true; }
    else if (tok.startsWith("<")) { line += decodePdfString(tok.slice(1, -1), true); sawText = true; }
    else if (tok === "Td" || tok === "TD" || tok === "Tm") { if (line.trim()) line += "\n"; }
    else if (tok === "T*" || tok === "ET") { flush(); }
    else if (tok === "Tj" || tok === "TJ") { line += " "; }
  }
  flush();
  return { text: out.join("\n").replace(/[ \t]+\n/g, "\n").replace(/\n{3,}/g, "\n\n").trim(), sawText };
}

/** Finds every stream object, inflates FlateDecode ones, and concatenates text. */
function extractText(buffer) {
  const raw = Buffer.isBuffer(buffer) ? buffer : Buffer.from(String(buffer ?? ""), "binary");
  // strip binary junk outside streams by scanning for stream…endstream segments
  const streams = [];
  let idx = 0;
  while (true) {
    const s = raw.indexOf("stream", idx);
    if (s < 0) break;
    const end = raw.indexOf("endstream", s);
    if (end < 0) break;
    let start = s + 6;
    if (raw[start] === 0x0d) start += 1;
    if (raw[start] === 0x0a) start += 1;
    let body = raw.slice(start, end);
    // trailing EOL before endstream is not part of the stream
    if (body[body.length - 1] === 0x0a) body = body.slice(0, -1);
    if (body[body.length - 1] === 0x0d) body = body.slice(0, -1);
    const head = raw.slice(Math.max(0, s - 400), s).toString("latin1");
    streams.push({ body, flate: /\/FlateDecode/.test(head), image: /\/Image|\/DCTDecode|\/JPXDecode/.test(head) });
    idx = end + 9;
  }
  if (streams.length === 0) return { ok: false, error: "No PDF streams found — this does not look like a PDF." };
  let text = "", sawText = false, images = 0, pages = 0;
  const pageRe = /\/Type\s*\/Page[^s]/g;
  try { pages = (raw.toString("latin1").match(pageRe) ?? []).length || streams.length; } catch { pages = streams.length; }
  for (const st of streams) {
    if (st.image) { images += 1; continue; }
    let content = null;
    if (st.flate) {
      try { content = zlib.inflateSync(st.body).toString("latin1"); } catch { try { content = zlib.inflateRawSync(st.body).toString("latin1"); } catch { continue; } }
    } else {
      const asStr = st.body.toString("latin1");
      if (/BT/.test(asStr) || /Tj/.test(asStr)) content = asStr;
    }
    if (content == null) continue;
    const r = textFromStream(content);
    if (r.sawText) sawText = true;
    if (r.text) text += (text ? "\n" : "") + r.text;
  }
  if (!sawText && images > 0) {
    return { ok: false, scanned: true, images,
      error: "This PDF has pictures of text (a scan) rather than real text — Ket cannot read it offline. Paste the text onto the board instead, or add it as an image material." };
  }
  if (!text) return { ok: false, error: "No text found in this PDF. It may be encrypted or unusual — paste the text instead." };
  return { ok: true, text: text.slice(0, 120000), pages };
}

module.exports = { extractText };
