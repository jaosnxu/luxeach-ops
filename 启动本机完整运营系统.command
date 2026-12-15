#!/bin/zsh
cd "$(dirname "$0")"
PORT=8813
if ! lsof -iTCP:$PORT -sTCP:LISTEN >/dev/null 2>&1; then
  nohup python3 server.py >/dev/null 2>&1 &
  sleep 0.8
fi
open "http://127.0.0.1:$PORT"
