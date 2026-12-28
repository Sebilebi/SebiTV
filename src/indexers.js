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

/**
 * Extrae el infoHash v1 (SHA-1 del diccionario bencode "info") directamente de un archivo .torrent.
 * Implementación BEP 3 pura sin dependencias externas.
 */
export function extractInfoHashFromTorrentBuffer(input) {
  if (!input) return null;
  const buf = Buffer.isBuffer(input) ? input : Buffer.from(input);
  if (buf.length < 10 || buf[0] !== 0x64) return null; // 'd'

  const skipValue = (pos) => {
    if (pos >= buf.length) return -1;
    const ch = buf[pos];
    if (ch === 0x69) {
      // i<num>e
      const end = buf.indexOf(0x65, pos + 1);
      return end === -1 ? -1 : end + 1;
    }
    if (ch === 0x6c) {
      // l...e
      let p = pos + 1;
      while (p < buf.length && buf[p] !== 0x65) {
        p = skipValue(p);
        if (p < 0) return -1;
      }
      return p < buf.length ? p + 1 : -1;
    }
    if (ch === 0x64) {
      // d...e
      let p = pos + 1;
      while (p < buf.length && buf[p] !== 0x65) {
        p = skipValue(p); // key
        if (p < 0) return -1;
        p = skipValue(p); // val
        if (p < 0) return -1;
      }
      return p < buf.length ? p + 1 : -1;
    }
    if (ch >= 0x30 && ch <= 0x39) {
      const colon = buf.indexOf(0x3a, pos);
      if (colon === -1) return -1;
      const len = Number.parseInt(buf.subarray(pos, colon).toString('ascii'), 10);
      if (!Number.isFinite(len) || len < 0 || colon + 1 + len > buf.length) return -1;
      return colon + 1 + len;
    }
    return -1;
  };

  let p = 1;
  while (p < buf.length && buf[p] !== 0x65) {
    const colon = buf.indexOf(0x3a, p);
    if (colon === -1) return null;
    const keyLen = Number.parseInt(buf.subarray(p, colon).toString('ascii'), 10);
    if (!Number.isFinite(keyLen) || keyLen < 0 || colon + 1 + keyLen > buf.length) return null;
    const key = buf.subarray(colon + 1, colon + 1 + keyLen).toString('utf8');
    const valStart = colon + 1 + keyLen;
    const valEnd = skipValue(valStart);
    if (valEnd < 0) return null;
    if (key === 'info') {
      return crypto.createHash('sha1').update(buf.subarray(valStart, valEnd)).digest('hex').toLowerCase();
    }
    p = valEnd;
  }
  return null;
}

const NON_VIDEO_EXT_RE = /\.(epub|pdf|mobi|azw3|cbz|cbr|mp3|flac|m4a|exe|apk|dmg|zip|rar|7z)$/i;
const LANG_CODE_TO_FLAG = {
  'es-es': '🇪🇸',
  es: '🇪🇸',
  spa: '🇪🇸',
  'es-419': '🇲🇽',
  'es-la': '🇲🇽',
  'spa-la': '🇲🇽',
  ja: '🇯🇵',
  jpn: '🇯🇵',
  en: '🇬🇧',
  eng: '🇬🇧',
  fr: '🇫🇷',
  'fr-fr': '🇫🇷',
  fre: '🇫🇷',
  fra: '🇫🇷',
  de: '🇩🇪',
  ger: '🇩🇪',
  deu: '🇩🇪',
  it: '🇮🇹',
  ita: '🇮🇹',
  pt: '🇵🇹',
  'pt-pt': '🇵🇹',
  'pt-br': '🇧🇷',
  ru: '🇷🇺',
  rus: '🇷🇺',
  ko: '🇰🇷',
  kor: '🇰🇷',
  zh: '🇨🇳',
  'zh-hans': '🇨🇳',
  'zh-hant': '🇹🇼',
  ar: '🇸🇦',
  pl: '🇵🇱',
  nl: '🇳🇱',
  tr: '🇹🇷',
  id: '🇮🇩',
  th: '🇹🇭',
  vi: '🇻🇳',
};

function langCodesToFlags(raw = '') {
  const codes = Array.isArray(raw)
    ? raw
    : String(raw || '')
        .split(/[\s,;]+/)
        .filter(Boolean);
  const flags = [];
  for (const c of codes) {
    const key = String(c).trim().toLowerCase();
    const flag = LANG_CODE_TO_FLAG[key] || LANG_CODE_TO_FLAG[key.split('-')[0]];
    if (flag && !flags.includes(flag)) flags.push(flag);
  }
  return flags.join(' ');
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
  let safeDn = hash;
  try {
    safeDn = encodeURIComponent(String(dn || ''));
  } catch {
    safeDn = encodeURIComponent(String(dn || '').replace(/[\uD800-\uDFFF]/g, ''));
  }
  return `magnet:?xt=urn:btih:${hash}&dn=${safeDn}${trQuery}`;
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

/**
 * Parsea la respuesta JSON de Meteor Stremio (https://meteorfortheweebs.midnightignite.me),
 * preservando separadamente las pistas de audio reales (🌐 -> 🔊🌐) y subtítulos reales (💬 -> 💬🌐)
 * verificados por MediaInfo para evitar falsos positivos de idioma.
 */
export function parseMeteorStreams(streams = []) {
  const out = [];
  const flagRe = /[\u{1F1E6}-\u{1F1FF}]{2}/gu;

  for (const st of streams) {
    const infoHash = normalizeInfoHash(st?.infoHash || '');
    if (!infoHash) continue;

    const desc = String(st.description || st.title || '');
    const lines = desc
      .split(/\r?\n/)
      .map((l) => l.trim())
      .filter(Boolean);

    const firstLine = (lines[0] || '').replace(/^[📄📁🎬]\s*/u, '').trim();
    const filename = String(st.behaviorHints?.filename || firstLine || infoHash).trim();
    const folderName = String(st.behaviorHints?.folderName || '').trim();

    const techLine = (lines.find((l) => l.startsWith('📺')) || '').replace(/^📺\s*/, '').trim();
    const audioLine = (lines.find((l) => l.startsWith('🌐')) || '').replace(/^🌐\s*/, '').trim();
    const subLine = (lines.find((l) => l.startsWith('💬')) || '').replace(/^💬\s*/, '').trim();

    const audioFlags = (audioLine.match(flagRe) || []).join(' ');
    const subFlags = (subLine.match(flagRe) || []).join(' ');

    const seedHint = st.behaviorHints?.seeders;
    const seedMatch = desc.match(/(?:👥|👤)\s*(\d+)/);
    const seeders = Number.isFinite(Number(seedHint))
      ? Math.max(0, Number(seedHint))
      : seedMatch
        ? Math.max(0, Number.parseInt(seedMatch[1], 10))
        : 1;

    const sizeHint = Number(st.behaviorHints?.videoSize || 0);
    const sizeMatch = desc.match(/💾\s*([\d.,]+\s*(?:TiB|TB|GiB|GB|MiB|MB|KiB|KB))/i);
    const sizeBytes = sizeHint > 0 ? sizeHint : parseSizeToBytes(sizeMatch ? sizeMatch[1] : '');
    const sizeStr = sizeMatch
      ? sizeMatch[1].trim()
      : sizeBytes > 0
        ? `${(sizeBytes / 1024 ** 3).toFixed(2)} GB`
        : '';

    const trackerMatch = desc.match(/⚙️\s*([^\n|]+)/);
    const tracker = trackerMatch ? trackerMatch[1].trim() : 'p2p';

    const titleParts = [];
    if (folderName && folderName.toLowerCase() !== filename.toLowerCase()) {
      titleParts.push(folderName);
    }
    titleParts.push(filename);
    if (techLine) titleParts.push(`📺 ${techLine.replace(/\s*\|\s*/g, ' ')}`);
    if (audioFlags) titleParts.push(`🔊🌐 ${audioFlags}`);
    if (subFlags) titleParts.push(`💬🌐 ${subFlags}`);

    const extraTrackers = (st.sources || [])
      .filter((s) => typeof s === 'string' && s.startsWith('tracker:'))
      .map((s) => s.slice('tracker:'.length))
      .filter(Boolean);

    out.push({
      source: `meteor:${tracker}`,
      extId: null,
      detailUrl: null,
      title: `Meteor — ${titleParts.join(' | ')}`,
      sizeBytes,
      sizeStr,
      filesCount: 1,
      seeders,
      leechers: 0,
      magnet: buildMagnetFromHash(infoHash, filename, extraTrackers),
      infoHash,
      hintFileIndex: Number.isInteger(st.fileIdx) ? st.fileIdx : null,
      matchedExactImdbEpisode: true,
    });
  }
  return out;
}

const SINSITIO_EXCLUDED_CATS = new Set([
  'musica',
  'xxx',
  'detodounpoco',
  'juegos',
  'programas',
  'ebooks',
  'revistas',
  'otros',
]);

/**
 * Parsea las tarjetas de resultados del formulario POST de búsqueda de https://www.sinsitio.site/
 */
export function parseSinSitioSearchHtml(html = '', baseUrl = 'https://www.sinsitio.site') {
  const results = [];
  const seen = new Set();
  const addMatch = (rawUrl, rawTitle) => {
    const detailUrl = decodeHtmlEntities(String(rawUrl || '').trim());
    const cleanUrl = detailUrl.startsWith('http')
      ? detailUrl
      : `${baseUrl.replace(/\/+$/, '')}/${detailUrl.replace(/^\/+/, '')}`;
    if (!/sinsitio\.site\/([a-z0-9-]+)\/\d+-[^"'#?<\s]+\.html$/i.test(cleanUrl)) return;
    if (/haz-tu-pedido/i.test(cleanUrl) || seen.has(cleanUrl)) return;
    const catMatch = cleanUrl.match(/sinsitio\.site\/([a-z0-9-]+)\/\d+-/i);
    const category = catMatch ? catMatch[1].toLowerCase() : '';
    if (SINSITIO_EXCLUDED_CATS.has(category)) return;
    const title = decodeHtmlEntities(String(rawTitle || '').replace(/<[^>]+>/g, ' ').replace(/\s+/g, ' ').trim());
    if (!title) return;
    seen.add(cleanUrl);
    results.push({ detailUrl: cleanUrl, title, category });
  };

  for (const m of html.matchAll(/<h4[^>]*class="[^"]*short-link[^"]*"[^>]*>\s*<a[^>]*href="([^"]+)"[^>]*>([\s\S]*?)<\/a>/gi)) {
    addMatch(m[1], m[2]);
  }
  if (results.length === 0) {
    for (const m of html.matchAll(/<a[^>]*href="(https?:\/\/(?:www\.)?sinsitio\.site\/[a-z0-9-]+\/\d+-[^"]+\.html)"[^>]*title="([^"]+)"/gi)) {
      addMatch(m[1], m[2]);
    }
  }
  return results;
}

/**
 * Parsea la ficha individual de SinSitio y extrae cada enlace directo de descarga .torrent
 */
export function parseSinSitioDetailHtml(
  html = '',
  { detailUrl = '', cardTitle = '', category = '', baseUrl = 'https://www.sinsitio.site' } = {}
) {
  const h1Raw = html.match(/<h1[^>]*>([\s\S]*?)<\/h1>/i)?.[1] || cardTitle || '';
  const pageTitle = decodeHtmlEntities(h1Raw.replace(/<[^>]+>/g, ' ').replace(/\s+/g, ' ').trim());
  const postBodyMatch =
    html.match(/<div[^>]*class="[^"]*(?:full-text|fdesc|fullstory)[^"]*"[^>]*>([\s\S]*?)<\/div>/i)?.[1] ||
    html.match(/<article[\s\S]*?<\/article>/i)?.[0] ||
    '';
  const postBodyPlain = decodeHtmlEntities(
    postBodyMatch.replace(/<script[\s\S]*?<\/script>|<style[\s\S]*?<\/style>|<[^>]+>/gi, ' ').replace(/\s+/g, ' ')
  );
  const isAudioMic = /\b(audio[\s._-]*mic|mic[\s._-]*dub|ts[\s._-]*screener|camrip)\b/i.test(
    `${pageTitle} ${postBodyPlain}`
  );
  const isLatinoCat = category === 'audiolatino' || category === 'dvdrip-bdrip-latino';
  const yearMatch =
    pageTitle.match(/\b(19\d{2}|20\d{2})\b/) ||
    postBodyPlain.match(/\b(?:a[ñn]o|estreno)\s*:?\s*(19\d{2}|20\d{2})\b/i);
  const pageYear = yearMatch ? yearMatch[1] : '';

  const out = [];
  const seenIds = new Set();
  for (const m of html.matchAll(/<a[^>]*href="([^"]*do=download&(?:amp;)?id=(\d+)[^"]*)"[^>]*>([\s\S]*?)<\/a>/gi)) {
    const rawHref = decodeHtmlEntities(m[1]);
    const id = m[2];
    if (seenIds.has(id)) continue;
    seenIds.add(id);

    const torrentUrl = rawHref.startsWith('http')
      ? rawHref
      : `${baseUrl.replace(/\/+$/, '')}/${rawHref.replace(/^\/+/, '')}`;

    const rawLinkText = decodeHtmlEntities(m[3].replace(/<[^>]+>/g, ' ').replace(/\s+/g, ' ').trim())
      .replace(/^[🎬📥⬇🎞️]+\s*/u, '')
      .trim();
    const sizeMatch = rawLinkText.match(/([\d.,]+\s*(?:TiB|TB|GiB|GB|MiB|MB|KiB|KB))\s*$/i);
    const sizeStr = sizeMatch ? sizeMatch[1].trim() : '';
    const sizeBytes = parseSizeToBytes(sizeStr);
    const cleanLinkName = sizeMatch ? rawLinkText.slice(0, sizeMatch.index).trim() : rawLinkText;

    let title = cleanLinkName || pageTitle;
    if (pageYear && !new RegExp(`\\b${pageYear}\\b`).test(title)) {
      title = `${title} (${pageYear})`;
    }
    if (isAudioMic && !/\b(audio[\s._-]*mic|mic[\s._-]*dub|camrip|screener)\b/i.test(title)) {
      title = `${title} [AUDIO MIC]`;
    }

    const explicitCast = /\b(castellano|espa[ñn]ol\s+de\s+espa[ñn]a)\b/i.test(title);
    const explicitLat = /\b(latino|latam|es-419|audio[\s._-]*latino)\b/i.test(title);
    if (isLatinoCat && !explicitCast) {
      if (!explicitLat) title = `${title} [Audio Latino]`;
    } else if (!explicitLat) {
      if (!/\b(castellano|spanish|espa[ñn]ol)\b/i.test(title)) {
        title = `${title} [Castellano]`;
      }
      if (!/\bsinsitio\b/i.test(title)) {
        title = `${title} [SinSitio]`;
      }
    }

    out.push({
      source: 'sinsitio',
      extId: null,
      sinsitioId: id,
      detailUrl,
      torrentUrl,
      title,
      sizeBytes,
      sizeStr,
      filesCount: 1,
      seeders: 2,
      leechers: 0,
      magnet: null,
      infoHash: null,
    });
  }
  return out;
}

/**
 * Parsea la respuesta JSON de la API oficial de NekoBT (https://nekobt.to/api/v1/torrents/search)
 * inyectando sus metadatos verificados audio_lang / sub_lang como 🔊🌐 y 💬🌐.
 */
export function parseNekoBtResults(items = []) {
  const out = [];
  for (const it of items) {
    const hash = normalizeInfoHash(it?.infohash || '') || extractInfoHashFromMagnet(it?.magnet || '');
    const rawTitle = decodeHtmlEntities(String(it?.title || '').trim());
    if (!hash || !rawTitle || NON_VIDEO_EXT_RE.test(rawTitle)) continue;

    const audioFlags = langCodesToFlags(it.audio_lang || '');
    const subFlags = langCodesToFlags(it.sub_lang || '');
    const parts = [rawTitle];
    if (audioFlags) parts.push(`🔊🌐 ${audioFlags}`);
    if (subFlags) parts.push(`💬🌐 ${subFlags}`);

    const extraTrackers = [];
    if (it.magnet) {
      for (const tm of String(it.magnet).matchAll(/[?&]tr=([^&]+)/gi)) {
        try {
          extraTrackers.push(decodeURIComponent(tm[1]));
        } catch {
          // ignore malformed tracker param
        }
      }
    }
    const sizeBytes = Number(it.filesize || 0);
    const seeders = Number.parseInt(String(it.seeders ?? 0), 10) || 0;
    const leechers = Number.parseInt(String(it.leechers ?? 0), 10) || 0;

    out.push({
      source: 'nekobt',
      extId: null,
      detailUrl: it.id ? `https://nekobt.to/torrents/${it.id}` : null,
      title: parts.join(' | '),
      sizeBytes: Number.isFinite(sizeBytes) ? sizeBytes : 0,
      sizeStr: sizeBytes > 0 ? `${(sizeBytes / 1024 ** 3).toFixed(2)} GB` : '',
      filesCount: it.batch ? 12 : 1,
      seeders: Math.max(seeders, 0),
      leechers: Math.max(leechers, 0),
      magnet: buildMagnetFromHash(hash, rawTitle, extraTrackers),
      infoHash: hash,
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
    this.cinemetaCache = new Map();
  }

  /**
   * Consulta el mapa de temporadas/episodios de Cinemeta (IMDb/TVDB, usado por Stremio/Torrentio/Meteor)
   * para traducir animes aplanados en 1 temporada en TMDB (ej. Jujutsu Kaisen, Demon Slayer, Frieren)
   * y evitar colisiones de numeración en Temporada 0 (OVAs/Especiales).
   */
  async getCinemetaSeriesVideos(imdbId) {
    if (!imdbId || !String(imdbId).startsWith('tt')) return [];
    const key = String(imdbId).toLowerCase();
    const cached = this.cinemetaCache.get(key);
    if (cached && Date.now() < cached.expiresAt) return cached.videos;
    try {
      const url = `https://v3-cinemeta.strem.io/meta/series/${encodeURIComponent(imdbId)}.json`;
      const res = await fetch(url, {
        headers: { Accept: 'application/json', 'User-Agent': this.getConfig().extUserAgent },
        signal: AbortSignal.timeout(8000),
      });
      if (!res.ok) {
        this.cinemetaCache.set(key, { expiresAt: Date.now() + 2 * 60_000, videos: [] });
        return [];
      }
      const data = await res.json();
      const raw = Array.isArray(data?.meta?.videos) ? data.meta.videos : [];
      const videos = raw
        .map((v) => ({
          season: Number.parseInt(String(v?.season ?? -1), 10),
          episode: Number.parseInt(String(v?.episode ?? -1), 10),
          released: String(v?.released || '').slice(0, 10),
          name: String(v?.name || v?.title || '').trim(),
        }))
        .filter((v) => Number.isFinite(v.season) && v.season >= 0 && Number.isFinite(v.episode) && v.episode > 0);
      this.cinemetaCache.set(key, { expiresAt: Date.now() + 6 * 3600_000, videos });
      return videos;
    } catch {
      this.cinemetaCache.set(key, { expiresAt: Date.now() + 2 * 60_000, videos: [] });
      return [];
    }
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
      const out = items
        .map((it) => {
          const hash = normalizeInfoHash(it?.infohash || '');
          const title = decodeHtmlEntities(String(it?.title || '').trim());
          if (!hash || !title) return null;
          if (Number(it?.category) === 9 || NON_VIDEO_EXT_RE.test(title)) return null;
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

  /**
   * Consulta directa por IMDb ID en TorrentsDB (agregador Stremio rápido sin Cloudflare:
   * LimeTorrent, YggTorrent, Rutracker, Rutor, TorrentCSV, Nyaa, Knaben, ilCorSaRoNeRo, etc.).
   */
  async searchTorrentsDbByImdb({ imdbId, mediaType, seasonNumber = null, episodeNumber = null }) {
    if (!imdbId || !imdbId.startsWith('tt')) return [];
    const kind = mediaType === 'movie' ? 'movie' : 'series';
    const target =
      kind === 'movie' ? imdbId : `${imdbId}:${Number(seasonNumber)}:${Number(episodeNumber)}`;
    const url = `https://torrentsdb.com/stream/${kind}/${encodeURIComponent(target)}.json`;

    try {
      const res = await fetch(url, {
        headers: { 'User-Agent': this.getConfig().extUserAgent, Accept: 'application/json' },
        signal: AbortSignal.timeout(9000),
      });
      if (!res.ok) return [];
      const data = await res.json();
      const parsed = parseTorrentioStreams(data?.streams || [], { providerPrefix: 'torrentsdb' });
      logger.info('INDEXER', 'torrentsdb.search', `TorrentsDB (${target}) devolvió ${parsed.length} streams`, {
        target,
        count: parsed.length,
      });
      return parsed;
    } catch (err) {
      logger.warn('INDEXER', 'torrentsdb.error', `Fallo consultando TorrentsDB (${target}): ${err.message}`, {
        target,
      });
      return [];
    }
  }

  /**
   * Consulta directa por IMDb ID en Meteor Stremio (sin Cloudflare, MediaInfo verificado con
   * idiomas reales de audio 🌐 y subtítulos 💬 separados, incluyendo Wolfmax4k, PCTNew y packs 4K/Multi).
   */
  async searchMeteorByImdb({ imdbId, mediaType, seasonNumber = null, episodeNumber = null }) {
    if (!imdbId || !imdbId.startsWith('tt')) return [];
    const kind = mediaType === 'movie' ? 'movie' : 'series';
    const target =
      kind === 'movie' ? imdbId : `${imdbId}:${Number(seasonNumber)}:${Number(episodeNumber)}`;
    const url = `https://meteorfortheweebs.midnightignite.me/stream/${kind}/${encodeURIComponent(target)}.json`;

    try {
      const res = await fetch(url, {
        headers: { 'User-Agent': this.getConfig().extUserAgent, Accept: 'application/json' },
        signal: AbortSignal.timeout(9000),
      });
      if (!res.ok) return [];
      const data = await res.json();
      const parsed = parseMeteorStreams(data?.streams || []);
      logger.info('INDEXER', 'meteor.search', `Meteor (${target}) devolvió ${parsed.length} streams`, {
        target,
        count: parsed.length,
      });
      return parsed;
    } catch (err) {
      logger.warn('INDEXER', 'meteor.error', `Fallo consultando Meteor (${target}): ${err.message}`, { target });
      return [];
    }
  }

  /**
   * Búsqueda directa en SinSitio (https://www.sinsitio.site/) sin Cloudflare:
   * catálogo 100% español con descarga directa de archivos .torrent (0s espera magnet).
   */
  async searchSinSitio(query, { mediaType = 'movie', acceptedTitles = [], seasonNumber = null } = {}) {
    const cleanQ = String(query || '').trim();
    if (!cleanQ) return [];

    const norm = (s) =>
      String(s || '')
        .normalize('NFD')
        .replace(/[\u0300-\u036f]/g, '')
        .toLowerCase()
        .replace(/[^a-z0-9]+/g, ' ')
        .trim();
    const stopWords = new Set(['el', 'la', 'los', 'las', 'de', 'del', 'en', 'un', 'una', 'por', 'para', 'con', 'y', 'the', 'of', 'and', 'in']);
    const titleSets = [...new Set([cleanQ, ...(acceptedTitles || [])])]
      .map((t) =>
        norm(t)
          .split(' ')
          .filter((w) => (w.length >= 2 || /^\d+$/.test(w)) && !stopWords.has(w))
      )
      .filter((ws) => ws.length > 0);

    try {
      const res = await fetch('https://www.sinsitio.site/', {
        method: 'POST',
        headers: {
          'User-Agent': this.getConfig().extUserAgent,
          'Content-Type': 'application/x-www-form-urlencoded',
          Accept: 'text/html,application/xhtml+xml,*/*;q=0.8',
          'Accept-Language': 'es-ES,es;q=0.9',
        },
        body: new URLSearchParams({
          do: 'search',
          subaction: 'search',
          story: cleanQ,
        }).toString(),
        signal: AbortSignal.timeout(8500),
      });
      if (!res.ok) return [];
      const html = await res.text();
      if (/just a moment|cf-turnstile|challenges\.cloudflare/i.test(html)) return [];

      const cards = parseSinSitioSearchHtml(html);
      const tvCats = new Set(['series', 'series-mkv', 'series-que-ya-son-clasicos']);

      const rankedCards = cards
        .filter((card) => {
          if (mediaType === 'movie' && tvCats.has(card.category)) return false;
          const cardTokens = new Set(norm(card.title).split(' ').filter(Boolean));
          const titleOk =
            titleSets.length === 0 ||
            titleSets.some((ws) => {
              const matched = ws.filter((w) => cardTokens.has(w)).length;
              return ws.length === 1 ? matched === 1 : matched >= Math.ceil(ws.length * 0.6);
            });
          if (!titleOk) return false;
          if (mediaType === 'tv' && Number.isInteger(seasonNumber) && seasonNumber > 0) {
            const sm = card.title.match(/\b(?:t|s|temporada|season)\s*0*(\d{1,2})\b|\b0*(\d{1,2})x\d+/i);
            const cardSeason = sm ? Number(sm[1] || sm[2]) : null;
            if (cardSeason && cardSeason !== seasonNumber) return false;
          }
          return true;
        })
        .sort((a, b) => {
          const aScore = (mediaType === 'tv' && tvCats.has(a.category) ? 10 : 0) + (a.category.includes('latino') ? -3 : 0);
          const bScore = (mediaType === 'tv' && tvCats.has(b.category) ? 10 : 0) + (b.category.includes('latino') ? -3 : 0);
          return bScore - aScore;
        })
        .slice(0, 4);

      if (rankedCards.length === 0) return [];

      const detailBatches = await Promise.all(
        rankedCards.map(async (card) => {
          try {
            const detRes = await fetch(card.detailUrl, {
              headers: {
                'User-Agent': this.getConfig().extUserAgent,
                Accept: 'text/html,application/xhtml+xml,*/*;q=0.8',
                Referer: 'https://www.sinsitio.site/',
              },
              signal: AbortSignal.timeout(6500),
            });
            if (!detRes.ok) return [];
            return parseSinSitioDetailHtml(await detRes.text(), card);
          } catch {
            return [];
          }
        })
      );

      const out = detailBatches.flat();
      logger.info('INDEXER', 'sinsitio.search', `SinSitio devolvió ${out.length} enlaces .torrent (${rankedCards.length} fichas)`, {
        query: cleanQ,
        mediaType,
      });
      return out;
    } catch (err) {
      logger.warn('INDEXER', 'sinsitio.error', `Fallo consultando SinSitio: ${err.message}`, { query: cleanQ });
      return [];
    }
  }

  async resolveSinSitioTorrent(candidate) {
    if (!candidate?.torrentUrl) {
      throw new Error('El candidato de SinSitio no tiene enlace de descarga .torrent.');
    }
    const res = await fetch(candidate.torrentUrl, {
      headers: {
        'User-Agent': this.getConfig().extUserAgent,
        Referer: candidate.detailUrl || 'https://www.sinsitio.site/',
        Accept: 'application/x-bittorrent,*/*;q=0.8',
      },
      signal: AbortSignal.timeout(10000),
    });
    if (!res.ok) {
      throw new Error(`SinSitio devolvió HTTP ${res.status} al descargar el archivo .torrent.`);
    }
    const buf = Buffer.from(await res.arrayBuffer());
    if (buf.length < 32 || buf[0] !== 0x64) {
      throw new Error('SinSitio no devolvió un archivo .torrent válido.');
    }
    const infoHash = extractInfoHashFromTorrentBuffer(buf);
    const magnet = infoHash ? buildMagnetFromHash(infoHash, candidate.title || infoHash) : null;
    if (infoHash) candidate.infoHash = infoHash;
    if (magnet) candidate.magnet = magnet;
    return {
      torrentBuffer: buf,
      torrentFilename: `sinsitio-${candidate.sinsitioId || infoHash || 'dl'}.torrent`,
      torrentUrl: candidate.torrentUrl,
      magnet,
      infoHash,
    };
  }

  /**
   * API JSON oficial de NekoBT (https://nekobt.to) especializada en Anime con idiomas de audio y subtítulos verificados.
   */
  async searchNekoBt(query) {
    const cleanQ = String(query || '').trim();
    if (!cleanQ) return [];
    try {
      const url = `https://nekobt.to/api/v1/torrents/search?query=${encodeURIComponent(cleanQ)}`;
      const res = await fetch(url, {
        headers: { Accept: 'application/json', 'User-Agent': this.getConfig().extUserAgent },
        signal: AbortSignal.timeout(9000),
      });
      if (!res.ok) return [];
      const data = await res.json();
      const items = data?.data?.results || data?.results || [];
      const out = parseNekoBtResults(Array.isArray(items) ? items : []);
      logger.info('INDEXER', 'nekobt.search', `NekoBT devolvió ${out.length} resultados`, { query: cleanQ });
      return out;
    } catch (err) {
      logger.warn('INDEXER', 'nekobt.error', `Fallo consultando NekoBT: ${err.message}`, { query: cleanQ });
      return [];
    }
  }

  /**
   * API JSON oficial de Torrents-CSV (https://torrents-csv.com) rápida y sin Cloudflare.
   */
  async searchTorrentsCsv(query) {
    const cleanQ = String(query || '').trim();
    if (!cleanQ) return [];
    try {
      const url = `https://torrents-csv.com/service/search?q=${encodeURIComponent(cleanQ)}&size=30`;
      const res = await fetch(url, {
        headers: { Accept: 'application/json', 'User-Agent': this.getConfig().extUserAgent },
        signal: AbortSignal.timeout(8000),
      });
      if (!res.ok) return [];
      const data = await res.json();
      const items = Array.isArray(data?.torrents) ? data.torrents : [];
      const out = items
        .map((it) => {
          const hash = normalizeInfoHash(it?.infohash || '');
          const title = decodeHtmlEntities(String(it?.name || '').trim());
          if (!hash || !title || NON_VIDEO_EXT_RE.test(title)) return null;
          const sizeBytes = Number(it?.size_bytes || 0);
          const seeders = Number(it?.seeders || 0);
          const leechers = Number(it?.leechers || 0);
          return {
            source: 'torrents-csv',
            extId: null,
            detailUrl: null,
            title,
            sizeBytes: Number.isFinite(sizeBytes) ? sizeBytes : 0,
            sizeStr: sizeBytes > 0 ? `${(sizeBytes / 1024 ** 3).toFixed(2)} GB` : '',
            filesCount: 1,
            seeders: Number.isFinite(seeders) ? Math.max(seeders, 0) : 0,
            leechers: Number.isFinite(leechers) ? Math.max(leechers, 0) : 0,
            magnet: buildMagnetFromHash(hash, title),
            infoHash: hash,
          };
        })
        .filter(Boolean);
      logger.info('INDEXER', 'torrents_csv.search', `Torrents-CSV devolvió ${out.length} resultados`, { query: cleanQ });
      return out;
    } catch (err) {
      logger.warn('INDEXER', 'torrents_csv.error', `Fallo consultando Torrents-CSV: ${err.message}`, { query: cleanQ });
      return [];
    }
  }

  /**
   * API JSON directa de YTS por IMDb ID (respaldo rápido sin Cloudflare para películas VOSE / 4K / 1080p).
   */
  async searchYtsByImdb(imdbId) {
    if (!imdbId || !imdbId.startsWith('tt')) return [];
    const hosts = ['https://yts.lt', 'https://yts.bz'];
    for (const host of hosts) {
      try {
        const url = `${host}/api/v2/list_movies.json?query_term=${encodeURIComponent(imdbId)}`;
        const res = await fetch(url, {
          headers: { Accept: 'application/json', 'User-Agent': this.getConfig().extUserAgent },
          signal: AbortSignal.timeout(7000),
        });
        if (!res.ok) continue;
        const data = await res.json();
        const movies = data?.data?.movies || [];
        const matched = movies.find((m) => String(m?.imdb_code || '').toLowerCase() === imdbId.toLowerCase()) || movies[0];
        if (!matched || !Array.isArray(matched.torrents)) return [];
        const baseName = decodeHtmlEntities(String(matched.title_long || matched.title || '').trim());
        const out = matched.torrents
          .map((t) => {
            const hash = normalizeInfoHash(t?.hash || '');
            if (!hash) return null;
            const title = `${baseName} [${t.quality || '1080p'}] [${t.type || 'BluRay'}] [YTS]`;
            const sizeBytes = Number(t.size_bytes || 0) || parseSizeToBytes(t.size || '');
            return {
              source: 'yts',
              extId: null,
              detailUrl: matched.url || null,
              title,
              sizeBytes,
              sizeStr: t.size || (sizeBytes ? `${(sizeBytes / 1024 ** 3).toFixed(2)} GB` : ''),
              filesCount: 1,
              seeders: Number(t.seeds || 0),
              leechers: Number(t.peers || 0),
              magnet: buildMagnetFromHash(hash, title),
              infoHash: hash,
              matchedExactImdbEpisode: true,
            };
          })
          .filter(Boolean);
        logger.info('INDEXER', 'yts.search', `YTS (${imdbId}) devolvió ${out.length} torrents`, { imdbId });
        return out;
      } catch {
        // intentar siguiente mirror
      }
    }
    return [];
  }

  /**
   * API JSON directa de EZTV por IMDb ID numérico (respaldo rápido sin Cloudflare para series TV).
   */
  async searchEztvByImdb({ imdbId, seasonNumber = null, episodeNumber = null }) {
    if (!imdbId || !imdbId.startsWith('tt')) return [];
    const numId = imdbId.replace(/^tt0*/i, '');
    if (!/^\d+$/.test(numId)) return [];
    try {
      const url = `https://eztvx.to/api/get-torrents?imdb_id=${encodeURIComponent(numId)}&limit=60`;
      const res = await fetch(url, {
        headers: { Accept: 'application/json', 'User-Agent': this.getConfig().extUserAgent },
        signal: AbortSignal.timeout(7500),
      });
      if (!res.ok) return [];
      const data = await res.json();
      const items = Array.isArray(data?.torrents) ? data.torrents : [];
      const out = items
        .filter((it) => {
          const s = Number.parseInt(String(it?.season ?? -1), 10);
          const e = Number.parseInt(String(it?.episode ?? -1), 10);
          if (seasonNumber !== null && s !== Number(seasonNumber)) return false;
          if (episodeNumber !== null && e !== 0 && e !== Number(episodeNumber)) return false;
          return true;
        })
        .map((it) => {
          const hash = normalizeInfoHash(it?.hash || '') || extractInfoHashFromMagnet(it?.magnet_url || '');
          const title = decodeHtmlEntities(String(it?.title || it?.filename || '').trim());
          if (!hash || !title) return null;
          const sizeBytes = Number.parseInt(String(it?.size_bytes || '0'), 10) || 0;
          return {
            source: 'eztv',
            extId: null,
            detailUrl: null,
            title,
            sizeBytes,
            sizeStr: sizeBytes ? `${(sizeBytes / 1024 ** 3).toFixed(2)} GB` : '',
            filesCount: Number.parseInt(String(it?.episode ?? 1), 10) === 0 ? 6 : 1,
            seeders: Number(it?.seeds || 0),
            leechers: Number(it?.peers || 0),
            magnet: buildMagnetFromHash(hash, title),
            infoHash: hash,
            matchedExactImdbEpisode: Number.parseInt(String(it?.episode ?? -1), 10) === Number(episodeNumber),
          };
        })
        .filter(Boolean);
      logger.info('INDEXER', 'eztv.search', `EZTV (${imdbId}) devolvió ${out.length} torrents`, {
        imdbId,
        seasonNumber,
        episodeNumber,
      });
      return out;
    } catch (err) {
      logger.warn('INDEXER', 'eztv.error', `Fallo consultando EZTV (${imdbId}): ${err.message}`, { imdbId });
      return [];
    }
  }

  async resolvePlayablePayload(candidate) {
    if (candidate?.source === 'sinsitio' && candidate.torrentUrl) {
      return this.resolveSinSitioTorrent(candidate);
    }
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
