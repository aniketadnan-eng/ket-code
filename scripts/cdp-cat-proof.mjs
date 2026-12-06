// Final live proof: drives Ket Code's own chat — sends "generate a picture of a cat",
// watches Ket call web_image, captures the image data URL from the tool card, monitors
// the whole turn, and screenshots the result.
const port = Number(process.argv[2] ?? 9400);
const base = `http://127.0.0.1:${port}`;
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

const targets = await (await fetch(`${base}/json/list`)).json();
const page = targets.find((t) => t.type === "page" && t.url.includes("index.html"));
if (!page) { console.error("no main window"); process.exit(1); }
const ws = new WebSocket(page.webSocketDebuggerUrl);
let id = 0; const pending = new Map();
const send = (m, pr = {}) => new Promise((res, rej) => { const mid = ++id; pending.set(mid, { res, rej }); ws.send(JSON.stringify({ id: mid, method: m, params: pr })); });
ws.onmessage = (e) => { const m = JSON.parse(e.data); if (m.id && pending.has(m.id)) { const p = pending.get(m.id); pending.delete(m.id); p.res(m.result); } };
await new Promise((r) => { ws.onopen = r; });
const ev = async (x) => (await send("Runtime.evaluate", { expression: x, returnByValue: true })).result.value;

// 1. set Auto mode
await ev(`[...document.querySelectorAll(".perm button")].find((b) => b.textContent === "Auto")?.click()`);
await sleep(300);

// 2. type the cat image request
await ev(`(() => {
  const setter = Object.getOwnPropertyDescriptor(window.HTMLTextAreaElement.prototype, "value").set;
  const box = document.getElementById("box");
  setter.call(box, "Generate a picture of a cute cat using the web AI. Use web_image.");
  box.dispatchEvent(new Event("input", { bubbles: true }));
})()`);

// 3. send
await ev(`document.getElementById("send").click()`);
console.log("sent: generate a picture of a cute cat");

// 4. monitor
const t0 = Date.now();
let sawImage = false, lastState = "", approved = false;
while (Date.now() - t0 < 150000) {
  await sleep(1500);
  const st = await ev(`document.getElementById("state")?.textContent ?? "?"`);
  const cards = await ev(`JSON.stringify([...document.querySelectorAll(".toolcard")].map((c) => ({ name: c.querySelector(".t-name")?.textContent, state: c.querySelector(".t-state")?.textContent })))`);
  const hasImg = await ev(`!!document.querySelector(".toolcard img") || !!document.querySelector(".toolcard .t-result") && document.querySelector(".toolcard .t-result").innerHTML.includes("data:image")`);
  if (hasImg && !sawImage) { sawImage = true; console.log(`[${Math.round((Date.now() - t0) / 1000)}s] IMAGE APPEARED in chat!`); }
  // approve dangerous/web actions
  const approve = await ev(`(() => { const b = [...document.querySelectorAll(".appr .allow")].find((x) => x.offsetParent !== null); if (b) { b.click(); return "clicked"; } return ""; })()`);
  if (approve === "clicked" && !approved) { approved = true; console.log(`[${Math.round((Date.now() - t0) / 1000)}s] approval card -> Allow`); }
  const st2 = await ev(`document.getElementById("state")?.textContent ?? "?"`);
  if (st !== lastState) {
    console.log(`[${Math.round((Date.now() - t0) / 1000)}s] state=${st2} cards=${cards.slice(0, 200)} image=${sawImage}`);
    lastState = st2;
  }
  if ((st2 === "Ready" || st2 === "Stopped") && !(await ev(`!!document.getElementById("stop")`))) break;
}

// 5. capture the final chat + save screenshot
const transcript = await ev(`document.getElementById("msgs").innerText.slice(-1200)`);
const imgSrc = await ev(`(() => { const img = document.querySelector(".toolcard img"); return img ? img.src.slice(0, 50) + "..." : "no img found"; })()`);
console.log("=== TRANSCRIPT TAIL ===");
console.log(transcript);
console.log("=== image in chat ===");
console.log(imgSrc);
// screenshot the whole chat with the cat
const shot = await send("Page.captureScreenshot", { format: "png" });
if (shot.data) {
  const fs = await import("node:fs");
  fs.writeFileSync("C:/Users/Aniket/AppData/Local/Temp/ket-cat-chat-proof.png", Buffer.from(shot.data, "base64"));
  console.log("screenshot saved: %TEMP%\\ket-cat-chat-proof.png");
}
ws.close();
process.exit(0);
