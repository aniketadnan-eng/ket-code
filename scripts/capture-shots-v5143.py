"""V5.14.3 visual check: capture the NEW views (KeT Study dashboard, the blackboard,
flashcard review, the rollback card) from the REAL app (electron . with its real main
process + IPC), driven over the DevTools protocol — the same live run a user gets."""
import json, subprocess, time, pathlib, urllib.request
from playwright.sync_api import sync_playwright

OUT = pathlib.Path("/home/z/my-project/download/shots")
OUT.mkdir(parents=True, exist_ok=True)
PORT = 9341

app = subprocess.Popen([
    "./node_modules/.bin/electron", ".", "--no-sandbox", "--disable-gpu",
    f"--remote-debugging-port={PORT}", "--remote-allow-origins=*",
], stdout=subprocess.DEVNULL, stderr=subprocess.DEVNULL, env={"DISPLAY": ":99", "PATH": "/usr/bin:/bin"})

def page_ws():
    for _ in range(60):
        try:
            pages = [p for p in json.load(urllib.request.urlopen(f"http://127.0.0.1:{PORT}/json")) if p["type"] == "page"]
            if pages: return pages[0]["webSocketDebuggerUrl"]
        except Exception: pass
        time.sleep(0.3)
    raise SystemExit("app page never appeared")

page_ws()
time.sleep(1.5)

with sync_playwright() as p:
    browser = p.chromium.connect_over_cdp(f"http://127.0.0.1:{PORT}")
    pg = browser.contexts[0].pages[0]
    time.sleep(0.6)
    # seed study data through the real preload bridge (exactly what the UI does)
    pg.evaluate("""async () => {
      await window.ketcode.study.addMaterial({ kind: "note", title: "MAT125 — Week 9: Derivatives", text: "Power rule: d/dx x^n = n*x^(n-1)\\nProduct rule: (uv)' = u'v + uv'\\nChain rule: outer(inner) * inner'\\nQuotient rule: (u/v)' = (u'v - uv') / v^2" });
      await window.ketcode.study.addMaterial({ kind: "pdf", title: "CSE173 — Graph algorithms", text: "BFS explores level by level with a queue. DFS uses a stack. Dijkstra needs non-negative weights. Topological sort needs a DAG." });
      await window.ketcode.study.addCards([{ front: "Power rule for x^n?", back: "n * x^(n-1)" }, { front: "BFS uses which structure?", back: "A queue" }, { front: "Dijkstra constraint?", back: "Non-negative weights" }]);
      await window.ketcode.study.startSession({ topic: "MAT125 — derivatives" });
      return "seeded";
    }""")
    time.sleep(0.4)
    # 1. the KeT Study dashboard
    pg.click('.mode[data-i="1"]'); time.sleep(1.2)
    pg.screenshot(path=str(OUT / "01-study-dashboard.png"))
    # 2. the blackboard with a typed question on it
    pg.click("#boardBtn"); time.sleep(0.8)
    pg.fill("#boardBox", "Please explain the chain rule like I am seeing it for the first time.")
    pg.screenshot(path=str(OUT / "02-blackboard.png"))
    # 3. back to the dashboard + flashcard review overlay
    pg.click("#boardBtn"); time.sleep(0.6)
    rev = pg.get_by_text("Review", exact=False)
    if rev.count() > 0:
        rev.first.click(); time.sleep(0.8)
        pg.screenshot(path=str(OUT / "03-flashcards.png"))
        print("captured 03-flashcards.png")
    # 4. settings → data: the rollback card
    pg.click("#gear"); time.sleep(0.8)
    pg.locator(".spages button", has_text="Data").click(); time.sleep(0.6)
    pg.screenshot(path=str(OUT / "04-settings-rollback.png"))
    browser.close()

print("captured: 01-study-dashboard, 02-blackboard, 04-settings-rollback")
app.terminate()
