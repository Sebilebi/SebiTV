/**
 * ext-cookie-refresher v4 â€” FÃ¡brica de cookies cf_clearance para SebiTV
 * ---------------------------------------------------------------------
 * Pieza que mantiene viva la sesiÃ³n de SebiTV ante Cloudflare en ext.to:
 * 1. Abre https://ext.to/browse/ con Chromium real (resuelve el challenge
 *    Turnstile "interactive" de Cloudflare, con clic fÃ­sico si hace falta)
 * 2. Empuja TODAS las cookies (cf_clearance + PHPSESSID) y su User-Agent a
 *    SebiTV vÃ­a POST /api/settings â€” cf_clearance queda atado a IP+UA, por
 *    eso se envÃ­an juntos y SebiTV los usa en sus propios fetches.
 * 3. Repite el ciclo cada REFRESH_MINUTES (12 min por defecto).
 *
 * Entorno: contenedor Docker (Debian) con Playwright + xvfb-run, o local
 * en Windows/macOS/Linux con display. En Linux sin display usar:
 *    xvfb-run -a node refresher.mjs
 */
import { chromium } from 'playwright';

const SEBITV_URL = process.env.SEBITV_URL || 'http://sebitv:8099/api/settings';
const EXT_BASE = (process.env.EXT_BASE_URL || 'https://ext.to').replace(/\/+$/, '');
const REFRESH_MINUTES = Math.max(5, Number.parseInt(process.env.REFRESH_MINUTES || '12', 10));
// En contenedor Linux con --no-sandbox el flag es obligatorio; fuera se ignora si no aplica
const HEADLESS = process.env.HEADLESS === '1';

async function safeContent(page) {
  try { return await page.content(); } catch { return ''; }
}

export async function refreshOnce() {
  console.log(`[${new Date().toISOString()}] Abriendo ${EXT_BASE}/browse/ (headless=${HEADLESS})...`);
  const browser = await chromium.launch({ headless: HEADLESS, args: ['--no-sandbox', '--disable-blink-features=AutomationControlled'] });
  try {
    const context = await browser.newContext({ locale: 'es-ES', viewport: { width: 1920, height: 1080 } });
    // Anti-detecciÃ³n bÃ¡sica: ocultar el flag webdriver de Playwright
    await context.addInitScript(() => Object.defineProperty(navigator, 'webdriver', { get: () => undefined }));
    const page = await context.newPage();

    await page.goto(`${EXT_BASE}/browse/?q=test&sort=seeders`, { waitUntil: 'domcontentloaded', timeout: 45000 });
    // UA EXACTO del Chromium que acaba de pasar el challenge (SebiTV debe usar este mismo)
    const ua = await page.evaluate(() => navigator.userAgent).catch(() => null);

    let passed = false;
    for (let i = 0; i < 90 && !passed; i++) {
      const html = await safeContent(page);
      if (/torrent-title-link/.test(html) && /data-id="\d+"/.test(html)) { passed = true; break; }
      // Turnstile interactive: clic real en el checkbox cada ~4s con movimiento de ratÃ³n natural
      if (i % 4 === 3) {
        for (const f of page.frames()) {
          try {
            if (!/challenges\.cloudflare\.com/i.test(f.url())) continue;
            const el = await f.frameElement().catch(() => null); // iframe OOPIF: solo accesible desde la pÃ¡gina principal
            if (!el) continue;
            const box = await el.boundingBox().catch(() => null);
            if (box && box.width > 100) {
              const tx = box.x + 32, ty = box.y + box.height / 2;
              await page.mouse.move(tx - 120, ty - 50, { steps: 8 });
              await page.waitForTimeout(200);
              await page.mouse.move(tx, ty, { steps: 14 });
              await page.waitForTimeout(300 + Math.random() * 300);
              await page.mouse.click(tx, ty);
            }
          } catch {}
        }
      }
      await page.waitForTimeout(1000);
    }

    if (!passed) { console.log('!! Challenge no superado en 90s (se reintentarÃ¡ en el prÃ³ximo ciclo)'); return false; }
    console.log('Challenge SUPERADO - verificando sesion ajax...');

    // Capturar TODAS las cookies del contexto (cf_clearance + sesiÃ³n PHP si existe)
    const cookies = await context.cookies();
    if (!cookies.find((c) => c.name === 'cf_clearance')) { console.log('!! sin cf_clearance, se reintentarÃ¡ en el prÃ³ximo ciclo'); return false; }
    const cookieHeader = cookies.map((c) => `${c.name}=${c.value}`).join('; ');

    // Empujar a SebiTV (misma red Docker: http://sebitv:8099)
    const res = await fetch(SEBITV_URL, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        // Token compartido con SebiTV (SEBITV_INTERNAL_TOKEN) para saltarse el gate de admin de Jellyfin
        ...(process.env.SEBITV_INTERNAL_TOKEN ? { 'X-Sebitv-Internal-Token': process.env.SEBITV_INTERNAL_TOKEN } : {}),
      },
      body: JSON.stringify({ extCookie: cookieHeader, ...(ua ? { extUserAgent: ua } : {}) }),
    });
    console.log(`Cookies enviadas (${cookies.map((c) => c.name).join(', ')}) -> SebiTV HTTP ${res.status} ${res.ok ? '(cookie instalada OK)' : '(ERROR)'}`);
    return res.ok;
  } finally {
    await browser.close();
  }
}

refreshOnce()
  .then(() => setInterval(() => refreshOnce().catch((e) => console.error('Ciclo fallido:', e.message)), REFRESH_MINUTES * 60_000))
  .catch((e) => console.error('Fallo inicial:', e.message));