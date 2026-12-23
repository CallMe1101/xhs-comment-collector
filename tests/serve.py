# -*- coding: utf-8 -*-
"""Local offline sandbox server for testing xhs-note-comment-collector-pro.user.js."""
import http.server
import os
import socketserver

BASE_DIR = os.path.dirname(os.path.abspath(__file__))
REPO_ROOT = os.path.dirname(BASE_DIR)
HARNESS_HTML = os.path.join(BASE_DIR, "test_harness.html")
USERSCRIPT = os.path.join(REPO_ROOT, "xhs-note-comment-collector-pro.user.js")
PORT = 18765


class Handler(http.server.BaseHTTPRequestHandler):
    def do_GET(self):
        if self.path.startswith("/xhs_pro.user.js"):
            data = open(USERSCRIPT, "rb").read()
            self.send_response(200)
            self.send_header("Content-Type", "application/javascript; charset=utf-8")
            self.send_header("Content-Length", str(len(data)))
            self.end_headers()
            self.wfile.write(data)
        else:
            data = open(HARNESS_HTML, "rb").read()
            self.send_response(200)
            self.send_header("Content-Type", "text/html; charset=utf-8")
            self.send_header("Content-Length", str(len(data)))
            self.end_headers()
            self.wfile.write(data)

    def log_message(self, fmt, *args):
        pass


if __name__ == "__main__":
    socketserver.TCPServer.allow_reuse_address = True
    with socketserver.TCPServer(("127.0.0.1", PORT), Handler) as httpd:
        print(f"Test sandbox running at: http://127.0.0.1:{PORT}/explore/6a13f4a20000000035023df9", flush=True)
        httpd.serve_forever()
