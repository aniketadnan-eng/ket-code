// KetCode PATCH 22 - one ChatGPT chat per Ket session.
// chatUrlFromPage: the clean https://chatgpt.com/c/<id> URL (hash and query removed)
// or "" when the URL is not a chat page. sameChatPage: hash-insensitive equality,
// false when cur is empty (an empty cur means "unknown page", never "same").
// ASCII only; no dependencies.

function chatUrlFromPage(url) {
  const s = String(url ?? "").split("#")[0].split("?")[0];
  const m = /^https:\/\/chatgpt\.com\/c\/([0-9A-Za-z-]{8,})$/.exec(s);
  return m ? s : "";
}

function sameChatPage(cur, target) {
  const a = String(cur ?? "").split("#")[0];
  const b = String(target ?? "").split("#")[0];
  return Boolean(a) && a === b;
}

module.exports = { chatUrlFromPage, sameChatPage };
