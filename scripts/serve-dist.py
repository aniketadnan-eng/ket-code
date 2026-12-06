"""Serve dist/ over HTTP so check_ui.py can hit the real renderer with a file://-safe
context (CSP + fetch of nothing; purely static). Also used by the Playwright model tests,
which override window.ketcode with a stub bridge pointed at a local stub provider."""
import http.server, socketserver, os, sys, functools

root = os.path.abspath(os.path.join(os.path.dirname(__file__), "..", "dist"))
port = int(sys.argv[1]) if len(sys.argv) > 1 else 4173

class H(http.server.SimpleHTTPRequestHandler):
    def log_message(self, *a): pass
    def end_headers(self):
        self.send_header("Cache-Control", "no-store")
        super().end_headers()

os.chdir(root)
with socketserver.TCPServer(("127.0.0.1", port), functools.partial(H, directory=root)) as s:
    print(f"serving {root} on http://127.0.0.1:{port}", flush=True)
    s.serve_forever()
