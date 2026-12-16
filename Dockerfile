FROM mcr.microsoft.com/playwright:v1.64.1-noble

WORKDIR /app

COPY duckai-bridge.mjs /app/duckai-bridge.mjs

ENV PLAYWRIGHT_SKIP_BROWSER_DOWNLOAD=1
RUN npm init -y > /dev/null \
  && npm install playwright@1.64.1 --omit=dev --no-audit --no-fund

ENV HOST=0.0.0.0 \
    PROFILE_DIR=/tmp/duckai-bridge

EXPOSE 8080

HEALTHCHECK --interval=30s --timeout=5s --start-period=20s \
  CMD node -e "fetch('http://127.0.0.1:'+(process.env.PORT||8080)+'/health').then(r=>process.exit(r.ok?0:1)).catch(()=>process.exit(1))"

CMD ["node", "/app/duckai-bridge.mjs", "--headless"]
