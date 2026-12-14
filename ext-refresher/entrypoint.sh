#!/bin/sh
# ext-cookie-refresher: arranca Playwright bajo Xvfb (display virtual) para que
# el challenge Turnstile de Cloudflare se resuelva igual que con navegador real.
set -e

echo "[ext-refresher] Instalando dependencias si hace falta..."
if [ ! -d node_modules/playwright ]; then
  npm install --no-fund --no-audit
fi

echo "[ext-refresher] Descargando Chromium de Playwright si no existe..."
npx playwright install chromium || true

echo "[ext-refresher] Lanzando refresher (xvfb-run)..."
exec xvfb-run -a node ext-refresher/refresher.mjs