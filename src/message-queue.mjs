export function enqueueMessage(queue = [], text = "") {
  const trimmed = String(text || "").trim();
  if (!trimmed) return queue;
  return [...queue, trimmed];
}

export function dequeueMessage(queue = []) {
  if (!Array.isArray(queue) || queue.length === 0) {
    return { next: null, rest: [] };
  }
  const [next, ...rest] = queue;
  return { next, rest };
}
