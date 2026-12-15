#!/usr/bin/env python3
"""
LUX EACH° 本机全盘运营账本服务（默认端口 8813）
供老板在本机电脑随时一键打开完整运营版 + 手机掌机预览版，并实时读写本地 data/luxeach_ops_ledger.json。
"""
import json
import os
import subprocess
from datetime import datetime
from http.server import SimpleHTTPRequestHandler, ThreadingHTTPServer
from pathlib import Path

BASE_DIR = Path(__file__).resolve().parent
LEDGER_FILE = BASE_DIR / "data" / "luxeach_ops_ledger.json"
PORT = int(os.environ.get("LUXEACH_OPS_PORT", "8813"))


class OpsHandler(SimpleHTTPRequestHandler):
    def __init__(self, *args, **kwargs):
        super().__init__(*args, directory=str(BASE_DIR), **kwargs)

    def _send_json(self, status_code: int, payload: dict):
        raw = json.dumps(payload, ensure_ascii=False).encode("utf-8")
        self.send_response(status_code)
        self.send_header("Content-Type", "application/json; charset=utf-8")
        self.send_header("Content-Length", str(len(raw)))
        self.send_header("Cache-Control", "no-store")
        self.end_headers()
        self.wfile.write(raw)

    def do_GET(self):
        if self.path.startswith("/api/health"):
            return self._send_json(200, {"ok": True, "mode": "local_mac_server", "ledgerExists": LEDGER_FILE.exists()})
        if self.path.startswith("/api/local-ledger"):
            if not LEDGER_FILE.exists():
                return self._send_json(404, {"ok": False, "error": "ledger_not_found"})
            data = json.loads(LEDGER_FILE.read_text(encoding="utf-8"))
            return self._send_json(200, {"ok": True, "ledger": data})
        return super().do_GET()

    def do_POST(self):
        if self.path.startswith("/api/local-ledger"):
            length = int(self.headers.get("Content-Length", "0"))
            body = self.rfile.read(length).decode("utf-8")
            payload = json.loads(body)
            ledger = payload.get("ledger")
            if not isinstance(ledger, dict):
                return self._send_json(400, {"ok": False, "error": "invalid_ledger"})
            ledger.setdefault("meta", {})["updatedAt"] = datetime.now().strftime("%Y-%m-%d %H:%M")
            LEDGER_FILE.parent.mkdir(parents=True, exist_ok=True)
            LEDGER_FILE.write_text(json.dumps(ledger, ensure_ascii=False, indent=2), encoding="utf-8")
            # Best-effort background cloud sync if bot_cli.mjs exists
            bot_cli = BASE_DIR / "bot_cli.mjs"
            if bot_cli.exists():
                subprocess.Popen(
                    ["node", str(bot_cli), "push-cloud"],
                    cwd=str(BASE_DIR),
                    stdout=subprocess.DEVNULL,
                    stderr=subprocess.DEVNULL,
                )
            return self._send_json(200, {"ok": True, "savedAt": ledger["meta"]["updatedAt"]})
        return self._send_json(404, {"ok": False, "error": "unknown_endpoint"})

    def log_message(self, fmt, *args):
        return


if __name__ == "__main__":
    server = ThreadingHTTPServer(("127.0.0.1", PORT), OpsHandler)
    print(f"[LUX EACH° 本机运营系统] 已启动：http://127.0.0.1:{PORT}")
    server.serve_forever()
