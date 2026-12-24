import dgram from 'node:dgram';
import crypto from 'node:crypto';
import { logger } from './logger.js';

function decodeHtmlEntities(str = '') {
  return str
    .replace(/&amp;/g, '&')
    .replace(/&quot;/g, '"')
    .replace(/&#039;|&apos;/g, "'")
    .replace(/&lt;/g, '<')
    .replace(/&gt;/g, '>')
    .replace(/&agrave;/gi, 'à')
    .replace(/&eacute;/gi, 'é')
    .replace(/&iacute;/gi, 'í')
    .replace(/&oacute;/gi, 'ó')
    .replace(/&uacute;/gi, 'ú')
    .replace(/&ntilde;/gi, 'ñ')
    .replace(/&#(\d+);/g, (_, code) => String.fromCharCode(Number(code)));
}

export function parseSizeToBytes(sizeStr = '') {
  const m = String(sizeStr).trim().match(/([\d.,]+)\s*(TiB|TB|GiB|GB|MiB|MB|KiB|KB|B)/i);
  if (!m) return 0;
  const val = Number.parseFloat(m[1].replace(',', '.'));
  if (!Number.isFinite(val)) return 0;
  const unit = m[2].toUpperCase();
  const mult = {
    B: 1,
    KB: 1e3,
    KIB: 1024,
    MB: 1e6,
    MIB: 1024 ** 2,
    GB: 1e9,
    GIB: 1024 ** 3,
    TB: 1e12,
    TIB: 1024 ** 4,
  };
  return Math.round(val * (mult[unit] || 1));
}

function base32ToHex(b32 = '') {
  const alphabet = 'ABCDEFGHIJKLMNOPQRSTUVWXYZ234567';
  let bits = 0;
  let value = 0;
  let hex = '';
  for (const ch of String(b32).toUpperCase()) {
    const idx = alphabet.indexOf(ch);
    if (idx === -1) return null;
    value = (value << 5) | idx;
    bits += 5;
    if (bits >= 8) {
      bits -= 8;
      hex += ((value >>> bits) & 0xff).toString(16).padStart(2, '0');
    }
  }
  return hex.length === 40 ? hex : null;
}

export function normalizeInfoHash(raw = '') {
  const clean = String(raw || '').trim();
  if (/^[a-fA-F0-9]{40}$/.test(clean)) return clean.toLowerCase();
  if (/^[a-zA-Z2-7]{32}$/.test(clean)) return base32ToHex(clean);
  return null;
}

export function extractInfoHashFromMagnet(magnet = '') {
  const m = String(magnet).match(/xt=urn:btih:([a-fA-F0-9]{40}|[a-zA-Z2-7]{32})/i);
  return m ? normalizeInfoHash(m[1]) : null;
}

const DEFAULT_PUBLIC_TRACKERS = [
  'udp://tracker.opentrackr.org:1337/announce',
  'udp://open.stealth.si:80/announce',
  'udp://open.demonii.com:1337/announce',
  'udp://open.tracker.cl:1337/announce',
  'udp://exodus.desync.com:6969/announce',
  'udp://explodie.org:6969/announce',
  'udp://tracker.torrent.eu.org:451/announce',
  'udp://tracker.openbittorrent.com:6969/announce',
  'udp://opentracker.io:6969/announce',
  'udp://tracker.qu.ax:6969/announce',
  'udp://tracker-udp.gbitt.info:80/announce',
  'udp://tracker.bittor.pw:1337/announce',
  'udp://tracker.dler.org:6969/announce',
  'udp://tracker2.dler.org:80/announce',
  'http://tracker.dler.com:6969/announce',
  'udp://tracker.tryhackx.org:6969/announce',
  'udp://tracker.bitsearch.to:1337/announce',
  'udp://tracker.theoks.net:6969/announce',
  'http://nyaa.tracker.wf:7777/announce',
];

const UDP_SCRAPE_TRACKERS = [
  ['tracker.opentrackr.org', 1337],
  ['open.stealth.si', 80],
  ['tracker.torrent.eu.org', 451],
  ['open.demonii.com', 1337],
  ['open.tracker.cl', 1337],
  ['tracker.qu.ax', 6969],
];

/**
 * Consulta rápida BEP 15 (UDP Tracker Scrape) en lote para verificar qué infoHashes
 * tienen semillas reales activas ahora mismo (sin descargar nada ni bloquear DHT-only).
 */
export async function scrapeUdpSeeders(infoHashes = [], timeoutMs = 2200) {
  const cleanHashes = [
    ...new Set(
      (infoHashes || [])
        .map((h) => normalizeInfoHash(h))
        .filter(Boolean)
    ),
  ].slice(0, 50);
  if (cleanHashes.length === 0) return new Map();

  const scrapeOne = ([host, port]) =>
    new Promise((resolve) => {
      let sock;
      try {
        sock = dgram.createSocket('udp4');
      } catch {
        resolve(null);
        return;
      }
      let settled = false;
      const done = (val) => {
        if (settled) return;
        settled = true;
        clearTimeout(timer);
        try {
          sock.close();
        } catch {
          // ignore close errors
        }
        resolve(val);
      };
      const timer = setTimeout(() => done(null), timeoutMs);
      const tx1 = crypto.randomInt(1, 0x7fffffff);
      const connReq = Buffer.alloc(16);
      connReq.writeBigUInt64BE(0x41727101980n, 0);
      connReq.writeUInt32BE(0, 8);
      connReq.writeUInt32BE(tx1, 12);

      let stage = 0;
      let tx2 = 0;
      sock.on('error', () => done(null));
      sock.on('message', (msg) => {
        if (stage === 0 && msg.length >= 16 && msg.readUInt32BE(0) === 0 && msg.readUInt32BE(4) === tx1) {
          const connId = msg.readBigUInt64BE(8);
          stage = 1;
          tx2 = crypto.randomInt(1, 0x7fffffff);
          const req = Buffer.alloc(16 + cleanHashes.length * 20);
          req.writeBigUInt64BE(connId, 0);
          req.writeUInt32BE(2, 8); // action=scrape
          req.writeUInt32BE(tx2, 12);
          cleanHashes.forEach((h, i) => Buffer.from(h, 'hex').copy(req, 16 + i * 20));
          sock.send(req, port, host, (err) => {
            if (err) done(null);
          });
        } else if (stage === 1 && msg.length >= 8 && msg.readUInt32BE(0) === 2 && msg.readUInt32BE(4) === tx2) {
          const res = [];
          for (let i = 0; i < cleanHashes.length; i++) {
            const off = 8 + i * 12;
            res.push(
              off + 12 <= msg.length
                ? { seeders: msg.readUInt32BE(off), leechers: msg.readUInt32BE(off + 8) }
                : { seeders: 0, leechers: 0 }
            );
          }
          done(res);
        }
      });
      sock.send(connReq, port, host, (err) => {
        if (err) done(null);
      });
    });

  const batches = await Promise.all(UDP_SCRAPE_TRACKERS.map(scrapeOne));
  const out = new Map();
  for (let i = 0; i < cleanHashes.length; i++) {
    let maxS = 0;
    let maxL = 0;
    for (const res of batches) {
      if (!res || !res[i]) continue;
      if (res[i].seeders > maxS) maxS = res[i].seeders;
      if (res[i].leechers > maxL) maxL = res[i].leechers;
    }
    if (maxS > 0 || maxL > 0) {
      out.set(cleanHashes[i], { seeders: maxS, leechers: maxL });
    }
  }
  return out;
}

export function buildMagnetFromHash(infoHash, dn = '', extraTrackers = []) {
  const hash = String(infoHash).toLowerCase();
  const allTr = [...new Set([...extraTrackers, ...DEFAULT_PUBLIC_TRACKERS])];
  const trQuery = allTr.map((t) => `&tr=${encodeURIComponent(t)}`).join('');
  return `magnet:?xt=urn:btih:${hash}&dn=${encodeURIComponent(dn)}${trQuery}`;
}

export function mergeMagnetTrackers(baseMagnet = '', extraMagnet = '') {
  if (!baseMagnet || !extraMagnet) return baseMagnet || extraMagnet || null;
  const extract = (m) => {
    const out = [];
    for (const match of String(m).matchAll(/[?&]tr=([^&]+)/gi)) {
      try {
        out.push(decodeURIComponent(match[1]));
      } catch {
        // ignore malformed tracker param
      }
    }
    return out;
  };
  const existing = new Set(extract(baseMagnet));
  const toAdd = extract(extraMagnet).filter((tr) => tr && !existing.has(tr));
  if (toAdd.length === 0) return baseMagnet;
  return `${baseMagnet}${toAdd.map((t) => `&tr=${encodeURIComponent(t)}`).join('')}`;
}

/**
 * Parsea el HTML de búsqueda de escritorio de https://ext.to/browse/
 */
export function parseExtSearchHtml(html = '', baseUrl = 'https://ext.to') {
  const results = [];
  const tbodyMatch = html.match(/<tbody[^>]*>([\s\S]*?)<\/tbody>/i);
  if (!tbodyMatch) return results;

  const rowRegex = /<tr[^>]*>([\s\S]*?)<\/tr>/gi;
  let rowMatch;
  while ((rowMatch = rowRegex.exec(tbodyMatch[1])) !== null) {
    const rowHtml = rowMatch[1];

    // ext.to rediseÃ±Ã³ su HTML (dic 2026): ahora el <a> lleva href ANTES de class.
    // Se aceptan ambas variantes para no romper si vuelve atrÃ¡s.
    const titleMatch = rowHtml.match(
      /<a[^>]*class="[^"]*torrent-title-link[^"]*"[^>]*href="([^"]+)"[^>]*>([\s\S]*?)<\/a>/i
    ) || rowHtml.match(
      /<a[^>]*href="([^"]+)"[^>]*class="[^"]*torrent-title-link[^"]*"[^>]*>([\s\S]*?)<\/a>/i
    );
    if (!titleMatch) continue;

    const detailPath = decodeHtmlEntities(titleMatch[1]);
    const rawTitle = decodeHtmlEntities(titleMatch[2].replace(/<[^>]+>/g, '').trim());

    const dataIdMatch =
      rowHtml.match(/search-magnet-btn[^>]*data-id="(\d+)"/i) ||
      rowHtml.match(/data-id="(\d+)"[^>]*class="[^"]*search-magnet-btn/i) ||
      detailPath.match(/-(\d+)\/?$/);

    const extId = dataIdMatch ? dataIdMatch[1] : null;

    const cells = [];
    const tdRegex = /<td[^>]*hide-on-mob[^>]*>([\s\S]*?)<\/td>/gi;
    let tdMatch;
    while ((tdMatch = tdRegex.exec(rowHtml)) !== null) {
      // El HTML nuevo (dic 2026) incluye etiquetas visibles ("Size", "Files"...) dentro de la celda
      const raw = decodeHtmlEntities(tdMatch[1].replace(/<[^>]+>/g, ' ').replace(/\s+/g, ' ').trim());
      cells.push(raw.replace(/^(Size|Files|Age|Seeds?|Leechs?)\s*/i, '').trim());
    }

    const sizeStr = cells[0] || '';
    const filesCount = Number.parseInt(cells[1] || '1', 10) || 1;
    const seeders = Number.parseInt((cells[3] || '0').replace(/\D+/g, ''), 10) || 0;
    const leechers = Number.parseInt((cells[4] || '0').replace(/\D+/g, ''), 10) || 0;

    results.push({
      source: 'ext.to',
      extId,
      detailUrl: detailPath.startsWith('http') ? detailPath : `${baseUrl}${detailPath}`,
      title: rawTitle,
      sizeBytes: parseSizeToBytes(sizeStr),
      sizeStr,
      filesCount,
      seeders,
      leechers,
      magnet: null,
      infoHash: null,
    });
  }

  return results;
}

/**
 * Parsea el feed RSS XML de https://nyaa.si/?page=rss
 */
export function parseNyaaRssXml(xml = '') {
  const results = [];
  const itemRegex = /<item>([\s\S]*?)<\/item>/gi;
  let m;
  while ((m = itemRegex.exec(xml)) !== null) {
    const block = m[1];
    const tag = (name) => {
      const tm = block.match(new RegExp(`<${name}[^>]*>([\\s\\S]*?)<\\/${name}>`, 'i'));
      return tm ? decodeHtmlEntities(tm[1].replace(/<!\[CDATA\[([\s\S]*?)\]\]>/g, '$1').trim()) : '';
    };

    const title = tag('title');
    const infoHash = tag('nyaa:infoHash').toLowerCase();
    const seeders = Number.parseInt(tag('nyaa:seeders') || '0', 10) || 0;
    const leechers = Number.parseInt(tag('nyaa:leechers') || '0', 10) || 0;
    const sizeStr = tag('nyaa:size');
    const link = tag('link');

    if (!title || !infoHash) continue;

    results.push({
      source: 'nyaa.si',
      extId: null,
      detailUrl: tag('guid') || link,
      title,
      sizeBytes: parseSizeToBytes(sizeStr),
      sizeStr,
      filesCount: 1,
      seeders,
      leechers,
      magnet: buildMagnetFromHash(infoHash, title),
      torrentUrl: link.endsWith('.torrent') ? link : null,
      infoHash,
    });
  }
  return results;
}

const TORRENTIO_PROVIDERS =
  'providers=yts,eztv,1337x,ext,thepiratebay,torrentgalaxy,uindex,knaben,magnetdl,nyaasi,animetosho,tokyotosho,nekobt,ilcorsaronero,mejortorrent,wolfmax4k,cinecalidad';

/**
 * Parsea la respuesta JSON de addons Stremio (Torrentio / Peerflix) indexados por imdb_id,
 * incluyendo trackers españoles como MejorTorrent, Wolfmax4k, DonTorrent, Peerflix, PelisPanda y Nyaa.
 */
export function parseTorrentioStreams(streams = [], { providerPrefix = 'imdb' } = {}) {
  const out = [];
  for (const st of streams) {
    const infoHash = normalizeInfoHash(st.infoHash || '');
    if (!infoHash) continue;

    const rawDesc = String(st.title || st.description || '');
    let rawName = String(st.name || '').replace(/\n/g, ' ').trim();
    // Peerflix etiqueta falsamente como "Peerflix 1080p" rips SD/XviD/BluRay Rip AVI; conservar resolución real del título
    if (
      providerPrefix === 'peerflix' &&
      /\b(xvid|divx|dvdrip|hdrip|bluray\s*rip|bdrip)\b/i.test(rawDesc) &&
      !/\b(1080p?|2160p?|4k|microhd|720p?)\b/i.test(rawDesc)
    ) {
      rawName = 'Peerflix';
    }
    const combinedText = `${rawName} — ${rawDesc.replace(/\n/g, ' | ')}`.trim();

    const seedMatch = rawDesc.match(/👤\s*(\d+)/);
    const sizeMatch = rawDesc.match(/💾\s*([\d.,]+\s*(?:TB|GB|MB|KB|GiB|MiB))/i);
    const trackerMatch = rawDesc.match(/(?:⚙️|🌐)\s*([^\n|]+)/);

    const seeders = seedMatch ? Number.parseInt(seedMatch[1], 10) : 1;
    const sizeStr = sizeMatch ? sizeMatch[1].trim() : '';
    const tracker = trackerMatch ? trackerMatch[1].trim() : 'dht';

    const extraTrackers = (st.sources || [])
      .filter((s) => s.startsWith('tracker:'))
      .map((s) => s.slice('tracker:'.length));

    out.push({
      source: `${providerPrefix}:${tracker}`,
      extId: null,
      detailUrl: null,
      title: combinedText,
      sizeBytes: parseSizeToBytes(sizeStr),
      sizeStr,
      filesCount: 1,
      seeders: seedMatch ? Math.max(seeders, 0) : 1, // Si reporta explícitamente 👤 0, conservar 0 para no atascarse
      leechers: 0,
      magnet: buildMagnetFromHash(infoHash, rawDesc.split('\n')[0] || infoHash, extraTrackers),
      infoHash,
      hintFileIndex: Number.isInteger(st.fileIdx) ? st.fileIdx : null,
      matchedExactImdbEpisode: true,
    });
  }
  return out;
}

export class IndexerHub {
  constructor(getConfig) {
    this.getConfig = getConfig;
    this.lastExtStatus = { ok: null, message: 'Sin probar' };
    this.extChallengeUntil = 0;
    this.extChallengeCookieSnap = '';
  }

  #extHeaders(extra = {}) {
    const cfg = this.getConfig();
    const headers = {
      'User-Agent': cfg.extUserAgent,
      Accept: 'text/html,application/xhtml+xml,application/xml;q=0.9,*/*;q=0.8',
      'Accept-Language': 'es-ES,es;q=0.9,en;q=0.8',
      ...extra,
    };
    if (cfg.extCookie) {
      headers.Cookie = cfg.extCookie;
    }
    return headers;
  }

  async searchExt({ query, category = null, imdbId = null }) {
    const cfg = this.getConfig();
    const curCookie = String(cfg.extCookie || '');
    if (this.extChallengeUntil > Date.now() && curCookie === this.extChallengeCookieSnap) {
      return [];
    }
    const url = new URL(`${cfg.extBaseUrl}/browse/`);
    if (query) url.searchParams.set('q', query);
    if (category) url.searchParams.set('cat', String(category));
    if (imdbId) url.searchParams.set('imdb_id', imdbId);
    url.searchParams.set('sort', 'seeders');
    url.searchParams.set('order', 'desc');

    try {
      const res = await fetch(url, {
        headers: this.#extHeaders(),
        signal: AbortSignal.timeout(15000),
      });

      const body = await res.text();
      // Ojo: la pÃ¡gina REAL de resultados tambiÃ©n contiene referencias a challenge-platform
      // (widgets Turnstile embebidos), por eso se exige que NO haya torrent-title-link.
      const hasRealResults = /torrent-title-link/.test(body);
      if (
        res.status === 403 ||
        res.headers.get('cf-mitigated') === 'challenge' ||
        (!hasRealResults && /Just a moment\.\.\.|Un momento|challenge-platform|cf-turnstile/i.test(body))
      ) {
        const wasAlreadyCoolingDown =
          this.extChallengeUntil > Date.now() && curCookie === this.extChallengeCookieSnap;
        this.extChallengeUntil = Date.now() + 10 * 60_000;
        this.extChallengeCookieSnap = curCookie;
        this.lastExtStatus = {
          ok: false,
          blockedByChallenge: true,
          message:
            'ext.to solicita verificación Cloudflare en esta IP (usando respaldos automáticos MejorTorrent/Wolfmax/Nyaa/Knaben).',
        };
        if (!wasAlreadyCoolingDown) {
          logger.warn('INDEXER', 'ext.challenge', `ext.to bloqueado por Cloudflare para "${query || imdbId}" (en pausa 10 min, usando respaldos)`, {
            status: res.status,
            query,
            category,
            imdbId,
          });
        }
        return [];
      }

      this.extChallengeUntil = 0;
      if (!res.ok) {
        this.lastExtStatus = { ok: false, message: `ext.to HTTP ${res.status}` };
        logger.warn('INDEXER', 'ext.http_error', `ext.to devolvió HTTP ${res.status}`, { query, category, imdbId });
        return [];
      }

      const parsed = parseExtSearchHtml(body, cfg.extBaseUrl);
      this.lastExtStatus = { ok: true, message: `Conectado (${parsed.length} resultados en última consulta)` };
      logger.info('INDEXER', 'ext.search', `ext.to devolvió ${parsed.length} resultados`, { query, category, imdbId });
      return parsed;
    } catch (err) {
      this.lastExtStatus = { ok: false, message: `Error conectando a ext.to: ${err.message}` };
      logger.warn('INDEXER', 'ext.error', `Fallo consultando ext.to: ${err.message}`, { query, category, imdbId });
      return [];
    }
  }

  async resolveExtMagnet(candidate) {
    if (candidate.magnet) return candidate.magnet;
    if (!candidate.extId) throw new Error('El candidato de ext.to no tiene data-id para resolver magnet.');

    const cfg = this.getConfig();
    const referer = candidate.detailUrl || `${cfg.extBaseUrl}/browse/`;

    // RediseÃ±o ext.to (dic 2026): el magnet se resuelve con HMAC-SHA256(id|timestamp|token) + csrf-token.
    // - PÃ¡gina de DETALLE: window.pageToken -> POST /ajax/getTorrentMagnet.php
    // - PÃ¡gina de BÃšSQUEDA: searchPageToken -> POST /ajax/getSearchMagnet.php
    const pageRes = await fetch(referer, { headers: this.#extHeaders(), signal: AbortSignal.timeout(15000) });
    if (!pageRes.ok) throw new Error(`No se pudo cargar la pÃ¡gina de ext.to para resolver magnet (HTTP ${pageRes.status})`);
    const pageHtml = await pageRes.text();

    if (/Just a moment|Un momento/.test(pageHtml)) {
      throw new Error('ext.to volviÃ³ a pedir verificaciÃ³n Cloudflare al resolver el magnet (cookie expirada).');
    }

    const detailToken = pageHtml.match(/window\.pageToken\s*=\s*'([^']+)'/)?.[1] || '';
    const searchToken = pageHtml.match(/searchPageToken\s*=\s*['"]([^'"]+)['"]/)?.[1] || '';
    const csrfToken = pageHtml.match(/name="csrf-token"\s+content="([^"]+)"/)?.[1] || '';

    let endpoint;
    let token;
    if (detailToken) {
      endpoint = `${cfg.extBaseUrl}/ajax/getTorrentMagnet.php`;
      token = detailToken;
    } else if (searchToken) {
      endpoint = `${cfg.extBaseUrl}/ajax/getSearchMagnet.php`;
      token = searchToken;
    } else {
      throw new Error('ext.to no expuso ningÃºn pageToken (estructura HTML cambiada de nuevo).');
    }

    const timestamp = Math.floor(Date.now() / 1000);
    const hmac = crypto.createHash('sha256').update(`${candidate.extId}|${timestamp}|${token}`).digest('hex');

    const form = { torrent_id: String(candidate.extId), timestamp: String(timestamp), hmac, sessid: csrfToken };
    if (endpoint.endsWith('getTorrentMagnet.php')) form.download_type = 'magnet';
    else Object.assign(form, { hash: '', name: '' });

    const res = await fetch(endpoint, {
      method: 'POST',
      headers: this.#extHeaders({
        'Content-Type': 'application/x-www-form-urlencoded; charset=UTF-8',
        Referer: referer,
      }),
      body: new URLSearchParams(form).toString(),
      signal: AbortSignal.timeout(12000),
    });

    if (!res.ok) {
      throw new Error(`No se pudo obtener magnet de ext.to (HTTP ${res.status})`);
    }
    const data = await res.json();
    const magnet = data?.url || data?.magnet || (data?.hash ? `magnet:?xt=urn:btih:${data.hash}` : null);
    if (!magnet) {
      throw new Error(`ext.to no devolviÃ³ un enlace magnet vÃ¡lido (${data?.error || 'respuesta inesperada'}).`);
    }
    candidate.magnet = magnet;
    candidate.infoHash = extractInfoHashFromMagnet(magnet);
    return candidate.magnet;
  }

  /**
   * Consulta directa por IMDb ID (y capítulo exacto) en Torrentio multi-tracker
   * incluyendo trackers españoles (MejorTorrent, Wolfmax4k), Latino (Cinecalidad) y Anime (NyaaSi).
   */
  async searchTorrentioByImdb({ imdbId, mediaType, seasonNumber = null, episodeNumber = null }) {
    if (!imdbId || !imdbId.startsWith('tt')) return [];
    const kind = mediaType === 'movie' ? 'movie' : 'series';
    const target =
      kind === 'movie' ? imdbId : `${imdbId}:${Number(seasonNumber)}:${Number(episodeNumber)}`;
    const url = `https://torrentio.strem.fun/${TORRENTIO_PROVIDERS}/stream/${kind}/${encodeURIComponent(target)}.json`;

    try {
      const res = await fetch(url, {
        headers: { 'User-Agent': this.getConfig().extUserAgent, Accept: 'application/json' },
        signal: AbortSignal.timeout(12000),
      });
      if (!res.ok) return [];
      const data = await res.json();
      const parsed = parseTorrentioStreams(data?.streams || []);
      logger.info('INDEXER', 'imdb_streams.search', `Indexador IMDb (${target}) devolvió ${parsed.length} streams`, {
        target,
        count: parsed.length,
      });
      return parsed;
    } catch (err) {
      logger.warn('INDEXER', 'imdb_streams.error', `Fallo en indexador IMDb (${target}): ${err.message}`, { target });
      return [];
    }
  }

  /**
   * Consulta directa por IMDb ID en Peerflix (indexador especializado en trackers españoles
   * como MejorTorrent, PelisPanda, Torrenflix, LoKoTorrents y PCTNew).
   */
  async searchPeerflixByImdb({ imdbId, mediaType, seasonNumber = null, episodeNumber = null, language = 'es' }) {
    if (!imdbId || !imdbId.startsWith('tt')) return [];
    const kind = mediaType === 'movie' ? 'movie' : 'series';
    const target =
      kind === 'movie' ? imdbId : `${imdbId}:${Number(seasonNumber)}:${Number(episodeNumber)}`;
    const langPath = language ? `language=${encodeURIComponent(language)}/` : '';
    const url = `https://addon.peerflix.mov/${langPath}stream/${kind}/${encodeURIComponent(target)}.json`;

    try {
      const res = await fetch(url, {
        headers: { 'User-Agent': this.getConfig().extUserAgent, Accept: 'application/json' },
        signal: AbortSignal.timeout(9000),
      });
      if (!res.ok) return [];
      const data = await res.json();
      const parsed = parseTorrentioStreams(data?.streams || [], { providerPrefix: 'peerflix' });
      logger.info('INDEXER', 'peerflix.search', `Peerflix ES (${target}) devolvió ${parsed.length} streams`, {
        target,
        count: parsed.length,
      });
      return parsed;
    } catch (err) {
      logger.warn('INDEXER', 'peerflix.error', `Fallo en Peerflix (${target}): ${err.message}`, { target });
      return [];
    }
  }

  async scrapeUdpSeeders(infoHashes = [], timeoutMs = 2200) {
    return scrapeUdpSeeders(infoHashes, timeoutMs);
  }

  async searchNyaa(query, subCategory = '1_2') {
    const cfg = this.getConfig();
    if (!cfg.nyaaEnabled) return [];
    const url = new URL(`${cfg.nyaaBaseUrl}/`);
    url.searchParams.set('page', 'rss');
    url.searchParams.set('c', subCategory);
    url.searchParams.set('f', '0');
    url.searchParams.set('s', 'seeders');
    url.searchParams.set('o', 'desc');
    url.searchParams.set('q', query);

    try {
      const res = await fetch(url, {
        headers: { 'User-Agent': cfg.extUserAgent },
        signal: AbortSignal.timeout(12000),
      });
      if (!res.ok) return [];
      const parsed = parseNyaaRssXml(await res.text());
      logger.info('INDEXER', 'nyaa.search', `nyaa.si (${subCategory}) devolvió ${parsed.length} resultados`, { query });
      return parsed;
    } catch (err) {
      logger.warn('INDEXER', 'nyaa.error', `Fallo en nyaa.si (${subCategory}): ${err.message}`, { query });
      return [];
    }
  }

  async searchNyaaNonEnglish(query) {
    return this.searchNyaa(query, '1_3');
  }

  async searchProwlarr(query, categories = []) {
    const cfg = this.getConfig();
    if (!cfg.prowlarrUrl || !cfg.prowlarrApiKey) return [];
    const url = new URL(`${cfg.prowlarrUrl}/api/v1/search`);
    url.searchParams.set('query', query);
    url.searchParams.set('type', 'search');
    for (const c of categories) url.searchParams.append('categories', String(c));

    try {
      const res = await fetch(url, {
        headers: { 'X-Api-Key': cfg.prowlarrApiKey, Accept: 'application/json' },
        signal: AbortSignal.timeout(20000),
      });
      if (!res.ok) return [];
      const items = await res.json();
      return (items || [])
        .map((it) => {
          const magnet = it.magnetUrl || (it.downloadUrl?.startsWith('magnet:') ? it.downloadUrl : null);
          const torrentUrl = !magnet && it.downloadUrl ? it.downloadUrl : null;
          if (!magnet && !torrentUrl) return null;
          return {
            source: `prowlarr:${it.indexer || 'tracker'}`,
            extId: null,
            detailUrl: it.infoUrl || null,
            title: it.title || '',
            sizeBytes: it.size || 0,
            sizeStr: it.size ? `${(it.size / 1024 ** 3).toFixed(2)} GB` : '',
            filesCount: it.files || 1,
            seeders: it.seeders || 0,
            leechers: it.leechers || 0,
            magnet,
            torrentUrl,
            infoHash: (it.infoHash || extractInfoHashFromMagnet(magnet || '') || '').toLowerCase() || null,
          };
        })
        .filter(Boolean);
    } catch {
      return [];
    }
  }

  async searchKnaben(query) {
    try {
      const res = await fetch('https://api.knaben.org/v1', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', Accept: 'application/json' },
        body: JSON.stringify({
          query,
          order_by: 'seeders',
          size: 35,
        }),
        signal: AbortSignal.timeout(12000),
      });
      if (!res.ok) return [];
      const data = await res.json();
      const hits = data?.hits || [];
      const out = hits
        .map((h) => {
          const hash = normalizeInfoHash(h.hash) || extractInfoHashFromMagnet(h.magnetUrl || '');
          const title = decodeHtmlEntities(h.title || '');
          if (!title || (!hash && !h.magnetUrl)) return null;
          const existingTrackers = [];
          if (h.magnetUrl) {
            for (const tm of String(h.magnetUrl).matchAll(/[?&]tr=([^&]+)/gi)) {
              try {
                existingTrackers.push(decodeURIComponent(tm[1]));
              } catch {
                // ignore malformed tracker param
              }
            }
          }
          const magnet = hash ? buildMagnetFromHash(hash, title, existingTrackers) : h.magnetUrl;
          const bytes = Number(h.bytes || 0);
          return {
            source: `knaben:${h.trackerId || 'dht'}`,
            extId: null,
            detailUrl: h.details || null,
            title,
            sizeBytes: bytes,
            sizeStr: bytes ? `${(bytes / 1024 ** 3).toFixed(2)} GB` : '',
            filesCount: 1,
            seeders: Number(h.liveSeeders ?? h.seeders ?? 0),
            leechers: Number(h.livePeers ?? h.peers ?? 0),
            magnet,
            infoHash: hash,
          };
        })
        .filter(Boolean);
      logger.info('INDEXER', 'knaben.search', `Knaben devolvió ${out.length} resultados`, { query });
      return out;
    } catch (err) {
      logger.warn('INDEXER', 'knaben.error', `Fallo consultando Knaben: ${err.message}`, { query });
      return [];
    }
  }

  async searchApibay(query) {
    try {
      const url = `https://apibay.org/q.php?q=${encodeURIComponent(query)}`;
      const res = await fetch(url, {
        headers: { Accept: 'application/json', 'User-Agent': this.getConfig().extUserAgent },
        signal: AbortSignal.timeout(10000),
      });
      if (!res.ok) return [];
      const items = await res.json();
      if (!Array.isArray(items)) return [];

      const out = items
        .filter((it) => it && it.info_hash && it.info_hash !== '0000000000000000000000000000000000000000')
        .map((it) => {
          const hash = String(it.info_hash).toLowerCase();
          const sizeBytes = Number.parseInt(it.size || '0', 10) || 0;
          return {
            source: 'apibay',
            extId: null,
            detailUrl: null,
            title: it.name || '',
            sizeBytes,
            sizeStr: sizeBytes ? `${(sizeBytes / 1024 ** 3).toFixed(2)} GB` : '',
            filesCount: Number.parseInt(it.num_files || '1', 10) || 1,
            seeders: Number.parseInt(it.seeders || '0', 10) || 0,
            leechers: Number.parseInt(it.leechers || '0', 10) || 0,
            magnet: buildMagnetFromHash(hash, it.name || ''),
            infoHash: hash,
          };
        });
      logger.info('INDEXER', 'apibay.search', `Apibay devolvió ${out.length} resultados`, { query });
      return out;
    } catch (err) {
      logger.warn('INDEXER', 'apibay.error', `Fallo consultando Apibay: ${err.message}`, { query });
      return [];
    }
  }

  async searchSolidTorrents(query) {
    if (!query || !String(query).trim()) return [];
    try {
      const url = `https://solidtorrents.to/api/v1/search?q=${encodeURIComponent(query)}&sort=seeders`;
      const res = await fetch(url, {
        headers: { Accept: 'application/json', 'User-Agent': this.getConfig().extUserAgent },
        signal: AbortSignal.timeout(9000),
      });
      if (!res.ok) return [];
      const data = await res.json();
      const items = Array.isArray(data?.results) ? data.results : [];
      const nonVideoExtRe = /\.(epub|pdf|mobi|azw3|cbz|cbr|mp3|flac|m4a|exe|apk|dmg)$/i;
      const out = items
        .map((it) => {
          const hash = normalizeInfoHash(it?.infohash || '');
          const title = decodeHtmlEntities(String(it?.title || '').trim());
          if (!hash || !title) return null;
          if (Number(it?.category) === 9 || nonVideoExtRe.test(title)) return null;
          const sizeBytes = Number(it?.size || 0);
          const seeders = Number(it?.seeders ?? it?.swarm?.seeders ?? 0);
          const leechers = Number(it?.leechers ?? it?.swarm?.leechers ?? 0);
          return {
            source: 'solidtorrents',
            extId: null,
            detailUrl: null,
            title,
            sizeBytes,
            sizeStr: sizeBytes ? `${(sizeBytes / 1024 ** 3).toFixed(2)} GB` : '',
            filesCount: 1,
            seeders: Number.isFinite(seeders) ? Math.max(seeders, 0) : 0,
            leechers: Number.isFinite(leechers) ? Math.max(leechers, 0) : 0,
            magnet: buildMagnetFromHash(hash, title),
            infoHash: hash,
          };
        })
        .filter(Boolean);
      logger.info('INDEXER', 'solidtorrents.search', `SolidTorrents devolvió ${out.length} resultados`, { query });
      return out;
    } catch (err) {
      logger.warn('INDEXER', 'solidtorrents.error', `Fallo consultando SolidTorrents: ${err.message}`, { query });
      return [];
    }
  }

  async resolvePlayablePayload(candidate) {
    if (candidate.magnet || candidate.torrentUrl) {
      return {
        magnet: candidate.magnet || null,
        torrentUrl: candidate.torrentUrl || null,
        infoHash: candidate.infoHash || extractInfoHashFromMagnet(candidate.magnet || ''),
      };
    }
    if (candidate.source === 'ext.to' && candidate.extId) {
      const magnet = await this.resolveExtMagnet(candidate);
      return { magnet, infoHash: extractInfoHashFromMagnet(magnet) };
    }
    throw new Error('No se pudo resolver magnet ni archivo .torrent del candidato seleccionado.');
  }
}
