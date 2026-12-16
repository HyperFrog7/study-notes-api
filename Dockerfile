FROM mcr.microsoft.com/playwright:v1.64.1-noble

WORKDIR /app

# usque gives the container a free Cloudflare WARP egress over SOCKS5. Render's
# own ranges are dropped by DuckDuckGo at TCP, while WARP's exit reaches it.
# Xvfb lets Chromium run headed, because DuckDuckGo serves a human captcha to
# headless Chromium even from a normal address.
RUN apt-get update \
  && apt-get install -y --no-install-recommends ca-certificates curl unzip xvfb \
  && rm -rf /var/lib/apt/lists/*
RUN curl -fsSL -o /tmp/usque.zip \
      https://github.com/Diniboy1123/usque/releases/download/v5.0.0/usque_5.0.0_linux_amd64.zip \
  && echo "5a59df1db181e4bb3b8f362534c033d5a547477656c231b6bea906b01ce7be72  /tmp/usque.zip" | sha256sum -c - \
  && unzip -q /tmp/usque.zip -d /tmp/usque \
  && install -m 0755 /tmp/usque/usque /usr/local/bin/usque \
  && rm -rf /tmp/usque /tmp/usque.zip

COPY duckai-bridge.mjs /app/duckai-bridge.mjs
COPY start.sh /app/start.sh
RUN chmod +x /app/start.sh

ENV PLAYWRIGHT_SKIP_BROWSER_DOWNLOAD=1
RUN npm init -y > /dev/null \
  && npm install playwright@1.64.1 --omit=dev --no-audit --no-fund

ENV HOST=0.0.0.0 \
    PROFILE_DIR=/tmp/duckai-bridge

EXPOSE 8080

HEALTHCHECK --interval=30s --timeout=5s --start-period=20s \
  CMD node -e "fetch('http://127.0.0.1:'+(process.env.PORT||8080)+'/health').then(r=>process.exit(r.ok?0:1)).catch(()=>process.exit(1))"

CMD ["/app/start.sh"]
