"""Capture screenshots of the REAL app (electron . with its real main process + IPC),
driven over the DevTools protocol. This is the same live run a user gets."""
import json, subprocess, time, sys, urllib.request, pathlib
from playwright.sync_api import sync_playwright

OUT = pathlib.Path("/tmp/ketcode-shots-v41")
OUT.mkdir(exist_ok=True)
PORT = 9334

app = subprocess.Popen([
    "./node_modules/.bin/electron", ".", "--no-sandbox", "--disable-gpu",
    f"--remote-debugging-port={PORT}", "--remote-allow-origins=*",
], stdout=subprocess.DEVNULL, stderr=subprocess.DEVNULL, env={"DISPLAY": ":99", "PATH": "/usr/bin:/bin"})

def page_ws():
    for _ in range(50):
        try:
            pages = [p for p in json.load(urllib.request.urlopen(f"http://127.0.0.1:{PORT}/json")) if p["type"] == "page"]
            if pages: return pages[0]["webSocketDebuggerUrl"]
        except Exception: pass
        time.sleep(0.3)
    raise SystemExit("app page never appeared")

url = page_ws()
time.sleep(1.5)

with sync_playwright() as p:
    # connect over CDP so we see the REAL app window (its own main process, real IPC)
    browser = p.chromium.connect_over_cdp(f"http://127.0.0.1:{PORT}")
    pg = browser.contexts[0].pages[0]
    time.sleep(0.5)
    pg.screenshot(path=str(OUT / "01-code-empty.png"))
    pg.click("#hide"); time.sleep(0.6)
    pg.screenshot(path=str(OUT / "02-sidebar-hidden.png"))
    pg.click("#reopen"); time.sleep(0.5)
    pg.click("#addModel"); time.sleep(0.6)
    pg.screenshot(path=str(OUT / "03-model-dialog.png"))
    pg.click("#cancel"); time.sleep(0.3)
    pg.click('.mode[data-i="3"]'); time.sleep(1.5)
    pg.screenshot(path=str(OUT / "04-routine-system.png"))
    # click the first Done button — XP + strike + chart update
    if pg.locator(".dn").count() > 0:
        pg.locator(".dn").first.click(); time.sleep(0.8)
        pg.screenshot(path=str(OUT / "05-routine-after-done.png"))
        print("captured 05-routine-after-done.png (Done clicked)")
    else:
        print("NO Done buttons found")
    browser.close()

print("captured: 01-code-empty, 02-sidebar-hidden, 03-model-dialog, 04-routine-system")
app.terminate()
