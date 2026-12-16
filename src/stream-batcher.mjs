/**
 * Batch high-frequency token / textDelta events on a ~40ms / rAF cadence
 * so React re-renders stay smooth during 100-200+ tok/s local bursts.
 */
export function createTokenBatcher({ onFlush, intervalMs = 40 } = {}) {
  let buffer = "";
  let timerId = null;
  let rafId = null;

  const clearScheduled = () => {
    if (timerId !== null) {
      clearTimeout(timerId);
      timerId = null;
    }
    if (rafId !== null && typeof cancelAnimationFrame === "function") {
      cancelAnimationFrame(rafId);
      rafId = null;
    }
  };

  const flush = () => {
    clearScheduled();
    if (!buffer) return;
    const chunk = buffer;
    buffer = "";
    if (typeof onFlush === "function") onFlush(chunk);
  };

  const push = (token) => {
    if (!token) return;
    buffer += String(token);
    if (timerId !== null || rafId !== null) return;
    if (typeof requestAnimationFrame === "function" && intervalMs <= 16) {
      rafId = requestAnimationFrame(flush);
    } else {
      timerId = setTimeout(flush, intervalMs);
    }
  };

  const cancel = () => {
    clearScheduled();
    buffer = "";
  };

  return { push, flush, cancel };
}

/**
 * Window long message threads so 100+ message conversations never freeze the DOM.
 */
export function sliceVisibleMessages(msgs = [], maxVisible = 60) {
  const list = Array.isArray(msgs) ? msgs : [];
  const limit = Math.max(1, Number(maxVisible) || 60);
  if (list.length <= limit) {
    return { visible: list, hiddenCount: 0, startIndex: 0 };
  }
  const startIndex = list.length - limit;
  return {
    visible: list.slice(startIndex),
    hiddenCount: startIndex,
    startIndex,
  };
}
