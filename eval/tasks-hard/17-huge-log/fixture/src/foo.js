// Order sync batch parser. Bug: the checksum is computed on the
// ALREADY-normalised payload, so a batch that is re-encoded before hashing
// produces a mismatch and the whole batch is dropped (E4172).
function normalize(batch) {
  return { ...batch, items: batch.items.map((i) => ({ ...i, sku: String(i.sku).toUpperCase() })) };
}

function checksum(payload) {
  let h = 2166136261;
  const s = JSON.stringify(payload);
  for (let i = 0; i < s.length; i += 1) { h ^= s.charCodeAt(i); h = Math.imul(h, 16777619) >>> 0; }
  return h.toString(16).padStart(8, "0");
}

function parseBatch(raw) {
  const wire = JSON.parse(raw);
  const body = normalize(wire);
  if (checksum(body) !== wire.checksum) throw new Error("E4172 checksum mismatch");
  return body;
}

module.exports = { parseBatch, checksum, normalize };
