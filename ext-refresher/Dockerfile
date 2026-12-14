# Imagen del refresher de cookies Cloudflare para SebiTV.
# mcr.microsoft.com/playwright:v1.49.0-noble trae Ubuntu 24.04 + Chromium ya instalados,
# asÃ­ el arranque es instantÃ¡neo (sin "npx playwright install" en cada deploy).
# xvfb-run da un display virtual para que Turnstile vea un entorno de escritorio real.
FROM mcr.microsoft.com/playwright:v1.49.0-noble

WORKDIR /app

RUN apt-get update \
 && apt-get install -y --no-install-recommends xvfb \
 && rm -rf /var/lib/apt/lists/*

# Dependencias primero para aprovechar la cachÃ© de capas entre deploys
COPY ext-refresher/package.json ./package.json
RUN npm ci --omit=dev --no-fund --no-audit 2>/dev/null || npm install --omit=dev --no-fund --no-audit

COPY ext-refresher/refresher.mjs ./refresher.mjs

# El entrypoint por defecto de la imagen es npx playwright; lo sustituimos
# por el refresher bajo display virtual (xvfb-run -a = display automÃ¡tico libre)
CMD ["xvfb-run", "-a", "node", "refresher.mjs"]