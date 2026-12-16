#!/usr/bin/env python3
"""
LUX EACH° 本机极简运营总台后台服务（端口 8813）
- 本机电脑访问自动免密秒进（直接读取 data/luxeach_ops_ledger.json）
- 支持一键触发「自我更新 · 自我闭环巡检」（/api/run-evolve）
- 支持在「2·资料与云盘中心」直接点开本机工作区内的任何终版刀模、商标公证书与采购报告（/workspace-file?rel=...）
"""
import json
import mimetypes
import os
import subprocess
from datetime import datetime
from http.server import SimpleHTTPRequestHandler, ThreadingHTTPServer
from pathlib import Path
from urllib.parse import parse_qs, unquote, urlparse

BASE_DIR = Path(__file__).resolve().parent
WORKSPACE_ROOT = BASE_DIR.parent.resolve()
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
        parsed = urlparse(self.path)
        if parsed.path == "/api/health":
            return self._send_json(200, {"ok": True, "mode": "local_mac_direct", "ledgerExists": LEDGER_FILE.exists()})

        if parsed.path == "/api/local-ledger":
            if not LEDGER_FILE.exists():
                return self._send_json(404, {"ok": False, "error": "ledger_not_found"})
            data = json.loads(LEDGER_FILE.read_text(encoding="utf-8"))
            return self._send_json(200, {"ok": True, "ledger": data})

        if parsed.path == "/workspace-file":
            qs = parse_qs(parsed.query)
            rel = unquote(qs.get("rel", [""])[0]).lstrip("/")
            if not rel:
                return self._send_json(400, {"ok": False, "error": "missing_rel"})
            target = (WORKSPACE_ROOT / rel).resolve()
            if not str(target).startswith(str(WORKSPACE_ROOT)) or not target.is_file():
                return self._send_json(404, {"ok": False, "error": "file_not_found"})
            ctype, _ = mimetypes.guess_type(str(target))
            if target.suffix.lower() == ".md":
                ctype = "text/plain; charset=utf-8"
            elif target.suffix.lower() == ".svg":
                ctype = "image/svg+xml"
            raw = target.read_bytes()
            self.send_response(200)
            self.send_header("Content-Type", ctype or "application/octet-stream")
            self.send_header("Content-Length", str(len(raw)))
            self.end_headers()
            self.wfile.write(raw)
            return

        return super().do_GET()

    def do_POST(self):
        parsed = urlparse(self.path)
        if parsed.path == "/api/local-ledger":
            length = int(self.headers.get("Content-Length", "0"))
            body = self.rfile.read(length).decode("utf-8")
            payload = json.loads(body)
            ledger = payload.get("ledger")
            if not isinstance(ledger, dict):
                return self._send_json(400, {"ok": False, "error": "invalid_ledger"})
            ledger.setdefault("meta", {})["updatedAt"] = datetime.now().strftime("%Y-%m-%d %H:%M")
            LEDGER_FILE.parent.mkdir(parents=True, exist_ok=True)
            LEDGER_FILE.write_text(json.dumps(ledger, ensure_ascii=False, indent=2), encoding="utf-8")
            evolve_js = BASE_DIR / "auto_evolve.mjs"
            if evolve_js.exists():
                subprocess.Popen(
                    ["node", str(evolve_js)],
                    cwd=str(BASE_DIR),
                    stdout=subprocess.DEVNULL,
                    stderr=subprocess.DEVNULL,
                )
            return self._send_json(200, {"ok": True, "savedAt": ledger["meta"]["updatedAt"]})

        if parsed.path == "/api/run-evolve":
            evolve_js = BASE_DIR / "auto_evolve.mjs"
            proc = subprocess.run(
                ["node", str(evolve_js), "--log-report"],
                cwd=str(BASE_DIR),
                capture_output=True,
                text=True,
                timeout=20,
            )
            if proc.returncode != 0:
                return self._send_json(500, {"ok": False, "error": proc.stderr.strip()})
            data = json.loads(LEDGER_FILE.read_text(encoding="utf-8"))
            return self._send_json(200, {"ok": True, "ledger": data, "info": proc.stdout.strip()})

        if parsed.path == "/api/dispatch-task":
            length = int(self.headers.get("Content-Length", "0"))
            body = self.rfile.read(length).decode("utf-8")
            payload = json.loads(body)
            task_id = str(payload.get("taskId") or "").strip()
            if not task_id:
                return self._send_json(400, {"ok": False, "error": "missing_task_id"})
            dispatch_js = BASE_DIR / "dispatch_worker.mjs"
            proc = subprocess.run(
                ["node", str(dispatch_js), "--task-id", task_id],
                cwd=str(BASE_DIR),
                capture_output=True,
                text=True,
                timeout=55,
            )
            if proc.returncode != 0:
                return self._send_json(500, {"ok": False, "error": proc.stderr.strip()})
            data = json.loads(LEDGER_FILE.read_text(encoding="utf-8"))
            return self._send_json(200, {"ok": True, "ledger": data, "dispatch": json.loads(proc.stdout.strip())})

        if parsed.path == "/api/grok-sync":
            bridge_js = BASE_DIR / "grok_bot_bridge.mjs"
            proc = subprocess.run(
                ["node", str(bridge_js), "--action", "status"],
                cwd=str(BASE_DIR),
                capture_output=True,
                text=True,
                timeout=55,
            )
            if proc.returncode != 0:
                return self._send_json(500, {"ok": False, "error": proc.stderr.strip()})
            data = json.loads(LEDGER_FILE.read_text(encoding="utf-8"))
            return self._send_json(200, {"ok": True, "ledger": data, "bridge": json.loads(proc.stdout.strip())})

        if parsed.path == "/api/grok-dispatch":
            length = int(self.headers.get("Content-Length", "0"))
            body = self.rfile.read(length).decode("utf-8")
            payload = json.loads(body)
            msg = str(payload.get("message") or "").strip()
            task_id = str(payload.get("taskId") or "").strip()
            if not msg:
                return self._send_json(400, {"ok": False, "error": "missing_message"})
            bridge_js = BASE_DIR / "grok_bot_bridge.mjs"
            cmd = ["node", str(bridge_js), "--action", "dispatch", "--message", msg]
            if task_id:
                cmd += ["--task-id", task_id]
            proc = subprocess.run(cmd, cwd=str(BASE_DIR), capture_output=True, text=True, timeout=55)
            if proc.returncode != 0:
                return self._send_json(500, {"ok": False, "error": proc.stderr.strip()})
            data = json.loads(LEDGER_FILE.read_text(encoding="utf-8"))
            return self._send_json(200, {"ok": True, "ledger": data, "bridge": json.loads(proc.stdout.strip())})

        if parsed.path == "/api/grok-routine":
            length = int(self.headers.get("Content-Length", "0"))
            body = self.rfile.read(length).decode("utf-8")
            payload = json.loads(body)
            enable = "true" if payload.get("enable") else "false"
            bridge_js = BASE_DIR / "grok_bot_bridge.mjs"
            proc = subprocess.run(
                ["node", str(bridge_js), "--action", "toggle-routine", "--enable", enable],
                cwd=str(BASE_DIR),
                capture_output=True,
                text=True,
                timeout=55,
            )
            if proc.returncode != 0:
                return self._send_json(500, {"ok": False, "error": proc.stderr.strip()})
            data = json.loads(LEDGER_FILE.read_text(encoding="utf-8"))
            return self._send_json(200, {"ok": True, "ledger": data, "bridge": json.loads(proc.stdout.strip())})

        return self._send_json(404, {"ok": False, "error": "unknown_endpoint"})

    def log_message(self, fmt, *args):
        return


if __name__ == "__main__":
    server = ThreadingHTTPServer(("127.0.0.1", PORT), OpsHandler)
    print(f"[LUX EACH° 本机极简运营总台 V2] 已启动：http://127.0.0.1:{PORT}")
    server.serve_forever()
