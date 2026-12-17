#!/bin/sh
set -u

CONFIG="${USQUE_CONFIG:-/tmp/usque/config.json}"
mkdir -p "$(dirname "$CONFIG")"

use_warp=1
if [ "${DISABLE_WARP:-0}" = "1" ]; then
  use_warp=0
elif [ -n "${CHROMIUM_PROXY:-}" ]; then
  # An explicit proxy in the environment wins over the bundled WARP tunnel.
  use_warp=0
fi

if [ "$use_warp" = "1" ]; then
  if [ ! -s "$CONFIG" ]; then
    echo "study-notes-api: registering a free WARP device"
    if ! usque -c "$CONFIG" register -a -n study-notes-api; then
      echo "study-notes-api: WARP registration failed"
    fi
  fi
  if [ -s "$CONFIG" ]; then
    echo "study-notes-api: starting WARP SOCKS5 proxy on 127.0.0.1:1080"
    (
      while true; do
        usque -c "$CONFIG" socks --http2 --always-reconnect -b 127.0.0.1 -p 1080 &
        child=$!
        echo "$child" > "$CONFIG.pid"
        wait "$child"
        echo "study-notes-api: WARP proxy exited, restarting"
        sleep 2
      done
    ) &
    i=0
    while [ "$i" -lt 40 ]; do
      if node -e "const s=require('net').connect(1080,'127.0.0.1');s.on('connect',()=>{s.destroy();process.exit(0)});s.on('error',()=>process.exit(1))" 2>/dev/null; then
        break
      fi
      i=$((i + 1))
      sleep 1
    done
    export CHROMIUM_PROXY="socks5://127.0.0.1:1080"
  fi
fi

# duck.ai answers headless Chromium with a human captcha. A headed browser on
# Xvfb answers normally, and the display costs one small process.
Xvfb :99 -screen 0 1280x900x24 -nolisten tcp > /tmp/xvfb.log 2>&1 &
export DISPLAY=:99
sleep 1

echo "study-notes-api: CHROMIUM_PROXY=${CHROMIUM_PROXY:-<none>}"
exec node /app/duckai-bridge.mjs
