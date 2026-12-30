import http from 'node:http';
import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { resolveRuntimeConfig } from './config.js';
import { SebiDatabase } from './db.js';
import { CatalogService, NETFLIX_GENRES } from './catalog.js';
import { IndexerHub } from './indexers.js';
import { QbitClient } from './qbit.js';
import { JellyfinClient } from './jellyfin.js';
import { INVITE_API, INVITE_PATH, handleWebInviteAdmin, handleWebInviteGuest, prepareWebInviteNavigation } from './web-invites.js';
import { REPORTS_API, handleReports } from './reports.js';
import { SebiEngine } from './engine.js';
import { logger } from './logger.js';
import { getPreferences, savePreferences, SEBIMEJORA_OPTIONS, SUBTITLE_APPEARANCE_OPTIONS, UI_THEME_OPTIONS } from './preferences.js';
import { animeSubtitleTrackEvents, isUniformSubtitle, styleAnimeAss } from './media.js';
import {
  RemoteAuthGate,
  isExternalDomainRequest,
  proxyHttpToJellyfin,
  proxyPlaybackInfoToJellyfin,
  attachJellyfinWebSocketProxy,
} from './remote-gate.js';

export const SEBIMEJORA_MODEL_META = {
  fileName: 'rife-4.25-fp16.safetensors',
  url: 'https://huggingface.co/fastforks/rife-4-25-fp16/resolve/main/rife-4.25-fp16.safetensors',
  sha256: 'ddd3b21e0bb3ee985d7bb70a43c34e615cabf7d62111e84eabc60ace4761ce2a',
  defaultPath: '/opt/sebimejora/rife-4.25-fp16.safetensors',
};

const PLAYBACK_INFO = /^\/(?:users\/[a-f0-9-]+\/)?items\/[a-f0-9-]+\/playbackinfo$/i;
const STYLE_SUBTITLE = /^\/api\/styled-subtitles\/([a-f0-9-]{32,36})\/([a-f0-9-]{32,36})\/(\d{1,4})(?:\/(\d{1,18}))?\/Stream\.(ass|js)$/i;
const JELLYFIN_TEXT_SUBTITLE = /^\/Videos\/([a-f0-9-]{32,36})\/([a-f0-9-]{32,36})\/Subtitles\/(\d{1,4})(?:\/(\d{1,18}))?\/Stream\.(?:ass|ssa|srt|vtt|js)$/i;
const ASS_CODECS = new Set(['ass', 'ssa']);

export function classifyPlaybackCategory(payload, classifyPath) {
  for (const source of payload?.MediaSources || []) {
    const cat = classifyPath(source?.Path);
    if (cat) return cat;
  }
  return null;
}

function isGeneratedAnimeTrack(source, stream) {
  return stream.Type === 'Subtitle' && stream.IsExternal && (stream.Path
    ? isUniformSubtitle(path.posix.basename(stream.Path), path.posix.parse(source.Path).name)
    : stream.Title === 'Estilo uniforme');
}

function originalAnimeTrack(source, uniform) {
  const sameLanguage = source.MediaStreams.filter((stream) => stream.Type === 'Subtitle' &&
    stream.Language === uniform.Language && !isGeneratedAnimeTrack(source, stream) && !stream.IsForced &&
    !/\b(?:signs|songs|forced|forzado)\b|\bs\s*&\s*s\b/i.test(stream.Title || ''));
  return sameLanguage.find((stream) => stream.IsExternal && stream.Title === 'Original')
    ?? sameLanguage.find((stream) => stream.IsDefault) ?? sameLanguage[0];
}

export function stylePlaybackSubtitles(payload, isAnimeSource, subtitleBase = '', browserCaptions = false) {
  let changed = false;
  for (const source of payload?.MediaSources || []) {
    if (!isAnimeSource(source.Path)) continue;
    const streams = source.MediaStreams || [];
    const originalCodecs = new Map(streams.map((stream) => [stream.Index, stream.Codec]));
    for (const stream of streams) {
      if (stream.Type !== 'Subtitle' || !stream.IsTextSubtitleStream || stream.DeliveryMethod !== 'External' || stream.IsExternalUrl) continue;
      const [deliveryPath, query = ''] = String(stream.DeliveryUrl || '').split('?');
      const match = deliveryPath.match(JELLYFIN_TEXT_SUBTITLE);
      if (!match) continue;
      const [, item, mediaSource, index, ticks = '0'] = match;
      const original = isGeneratedAnimeTrack(source, stream) ? originalAnimeTrack(source, stream) : stream;
      const hasAss = ASS_CODECS.has(String(originalCodecs.get(original?.Index ?? stream.Index) || '').toLowerCase());
      const codec = browserCaptions && !hasAss ? 'vtt' : 'ass';
      stream.DeliveryUrl = `${subtitleBase}/api/styled-subtitles/${item}/${mediaSource}/${index}/${ticks}/Stream.${codec}${query ? `?${query}` : ''}`;
      stream.IsExternalUrl = Boolean(subtitleBase);
      stream.Codec = codec;
      changed = true;
    }
  }
  return changed ? payload : null;
}

export function originalPlaybackSubtitles(payload, isAnimeSource) {
  let changed = false;
  for (const source of payload?.MediaSources || []) {
    if (!isAnimeSource(source.Path) || !source.MediaStreams) continue;
    const generated = (stream) => isGeneratedAnimeTrack(source, stream);
    const synthetic = source.MediaStreams.filter(generated);
    if (!synthetic.length) continue;
    const originalIndex = (index) => {
      const uniform = synthetic.find((stream) => stream.Index === index);
      if (!uniform) return index;
      return originalAnimeTrack(source, uniform)?.Index ?? -1;
    };
    source.DefaultSubtitleStreamIndex = originalIndex(source.DefaultSubtitleStreamIndex);
    const secondary = originalIndex(source.DefaultSecondarySubtitleStreamIndex);
    if (secondary != null) {
      source.DefaultSecondarySubtitleStreamIndex = secondary === source.DefaultSubtitleStreamIndex ? -1 : secondary;
    }
    // Jellyfin Web also uses array positions as stream indices. Keep each slot but omit generated tracks from CC.
    source.MediaStreams = source.MediaStreams.map((stream) => generated(stream) ? { Index: stream.Index, Type: 'Data' } : stream);
    changed = true;
  }
  return changed ? payload : null;
}

function sendJson(res, statusCode, payload) {
  const body = JSON.stringify(payload);
  res.writeHead(statusCode, {
    'Content-Type': 'application/json; charset=utf-8',
    'Access-Control-Allow-Origin': '*',
    'Access-Control-Allow-Methods': 'GET, POST, DELETE, OPTIONS',
    'Access-Control-Allow-Headers': 'Content-Type, Authorization, X-Jellyfin-Token, X-Jellyfin-User',
    'Cache-Control': 'no-store',
  });
  res.end(body);
}

async function readJsonBody(req) {
  const chunks = [];
  for await (const chunk of req) chunks.push(chunk);
  if (chunks.length === 0) return {};
  const raw = Buffer.concat(chunks).toString('utf8');
  return raw ? JSON.parse(raw) : {};
}

export function createSebiApp() {
  const bootCfg = resolveRuntimeConfig(null);
  const db = new SebiDatabase(bootCfg.dbPath);
  logger.init({ dataDir: bootCfg.dataDir, db });
  const getConfig = () => resolveRuntimeConfig(db);

  const catalog = new CatalogService(getConfig);
  const indexers = new IndexerHub(getConfig);
  const qbit = new QbitClient(getConfig);
  const jellyfin = new JellyfinClient(getConfig, db);
  const engine = new SebiEngine({ getConfig, db, catalog, indexers, qbit, jellyfin });
  const remoteGate = new RemoteAuthGate(db, getConfig, jellyfin);
  const callerAuthCache = new Map(); // token -> { userId, isAdmin, ts }

  const isManagedAnimePath = (filePath) => {
    if (typeof filePath !== 'string') return false;
    const root = `${getConfig().jellyfinMediaRoot.replace(/\/+$/, '')}/users/`;
    if (!filePath.startsWith(root)) return false;
    const [uid, library, folder, file] = filePath.slice(root.length).split('/');
    if (!/^[a-f0-9]{32}$/i.test(uid) || !folder || !file) return false;
    if (library === 'anime') return true;
    if (library !== 'movies') return false;
    return db.listAvailableMovies().some((movie) =>
      movie.is_anime && jellyfin.toJellyfinPath(engine.getUserMovieFilePath(uid, movie) || '') === filePath
    );
  };

  const classifyManagedMediaCategory = (filePath) => {
    if (typeof filePath !== 'string' || !filePath) return null;
    if (isManagedAnimePath(filePath)) return 'anime';
    const norm = filePath.replace(/\\/g, '/');
    const root = getConfig().jellyfinMediaRoot.replace(/\/+$/, '');
    if (norm.startsWith(`${root}/users/`)) {
      const [, library] = norm.slice(`${root}/users/`.length).split('/');
      if (library === 'anime') return 'anime';
      if (library === 'movies') return 'movies';
      if (library === 'series') return 'series';
    }
    if (/\/anime\//i.test(norm)) return 'anime';
    if (/\/movies\//i.test(norm)) return 'movies';
    if (/\/series\//i.test(norm)) return 'series';
    return null;
  };

  const resolveCallerAuth = async (req, url, body = null, playbackToken = '') => {
    const rawTok = String(
      playbackToken || req.headers['x-jellyfin-token'] || url.searchParams.get('token') || body?.accessToken || ''
    ).trim();
    const rawUser = String(
      req.headers['x-jellyfin-user'] || url.searchParams.get('userId') || body?.userId || ''
    ).trim();
    if (rawTok) {
      const cached = callerAuthCache.get(rawTok);
      if (cached && Date.now() - cached.ts < 60_000) {
        return { authenticated: true, userId: cached.userId, isAdmin: cached.isAdmin === true, hasToken: true };
      }
      const verified = await jellyfin.verifyUserToken(rawTok, rawUser);
      if (verified.ok && verified.userId) {
        const norm = SebiDatabase.normalizeUserId(verified.userId);
        const isAdmin = verified.isAdmin === true;
        callerAuthCache.set(rawTok, { userId: norm, isAdmin, ts: Date.now() });
        return { authenticated: true, userId: norm, isAdmin, hasToken: true };
      }
      return { authenticated: false, userId: 'default', isAdmin: false, hasToken: true };
    }
    return {
      authenticated: false,
      userId: rawUser ? SebiDatabase.normalizeUserId(rawUser) : 'default',
      isAdmin: false,
      hasToken: false,
    };
  };

  const webSubtitleTransform = async (req, url, base = '', browserCaptions = false) => {
    const { token } = RemoteAuthGate.extractJellyfinAuth(req, url);
    const auth = token ? await resolveCallerAuth(req, url, null, token) : null;
    const originalMode = auth?.authenticated && getPreferences(db, auth.userId).subtitleMode === 'original';
    return (payload) => {
      const subResult = originalMode
        ? originalPlaybackSubtitles(payload, isManagedAnimePath)
        : stylePlaybackSubtitles(payload, isManagedAnimePath, base, browserCaptions);
      const category = classifyPlaybackCategory(payload, classifyManagedMediaCategory);
      if (category && payload && typeof payload === 'object') {
        payload.SebiTVMediaCategory = category;
        return payload;
      }
      return subResult;
    };
  };

  const resolveCallerUserId = async (req, url, body = null) => {
    const auth = await resolveCallerAuth(req, url, body);
    return auth.userId;
  };

  const ensureAdminRequest = async (req, res, url, body = null) => {
    // Bypass interno: contenedores de la propia red Docker (ej. ext-cookie-refresher)
    // que renuevan cookies en caliente presentando el token compartido SEBITV_INTERNAL_TOKEN.
    const internalToken = String(req.headers['x-sebitv-internal-token'] || '').trim();
    const intCfg = getConfig();
    if (internalToken && intCfg.sebitvInternalToken && internalToken === intCfg.sebitvInternalToken) {
      return true;
    }
    const auth = await resolveCallerAuth(req, url, body);
    if (auth.authenticated && auth.isAdmin === true) return true;
    if (!auth.hasToken && !isExternalDomainRequest(req)) {
      const hasMasterAuth = Boolean(await jellyfin.getToken());
      if (!hasMasterAuth) return true; // Permitir configuración inicial antes de vincular Jellyfin por primera vez
    }
    sendJson(res, 403, { error: 'Acceso restringido exclusivamente a administradores de Jellyfin.' });
    return false;
  };

  const resolveRecommendedPublicHost = (req) => {
    const cfg = getConfig();
    if (cfg.publicUrl) return cfg.publicUrl.replace(/\/+$/, '');
    if (isExternalDomainRequest(req)) {
      const proto =
        String(req.headers['x-forwarded-proto'] || '').split(',')[0].trim() ||
        (req.headers['cf-ray'] ? 'https' : 'http');
      return `${proto}://${req.headers.host}`;
    }
    if (cfg.authentikAuthorizeUrl) {
      try {
        const akHost = new URL(cfg.authentikAuthorizeUrl).hostname; // ej. auth.sebilebi.dev
        const parts = akHost.split('.');
        if (parts.length >= 3) {
          return `https://sebitv.${parts.slice(1).join('.')}`;
        }
      } catch {
        // fallback below
      }
    }
    return `http://${req.headers.host || '192.168.1.164:8096'}`;
  };

  const server = http.createServer(async (req, res) => {
    const url = new URL(req.url || '/', `http://${req.headers.host || 'localhost'}`);
    const pathname = url.pathname;
    const isExternal = isExternalDomainRequest(req);
    if (prepareWebInviteNavigation(req, res, url, getConfig())) return;

    // Barrera Zero-Trust para peticiones externas (Cloudflare Tunnel / dominio público):
    // Por defecto devuelve 404 vacío (0 bytes, como página inexistente) salvo sesión aprobada en Authentik.
    if (isExternal) {
      const allowed = await remoteGate.checkHttpAccess(req, res, url);
      if (!allowed) return;
      // Si un cliente autorizado (ej. App Jellyfin iOS al escribir el host sin "https://") entra por HTTP,
      // redirigir a HTTPS solo tras pasar el gate (visitantes no autorizados siempre reciben 404 de 0 bytes).
      const fwdProto = String(req.headers['x-forwarded-proto'] || '').split(',')[0].trim().toLowerCase();
      if (fwdProto === 'http' && (req.method === 'GET' || req.method === 'HEAD') && req.headers.host) {
        res.writeHead(301, {
          Location: `https://${req.headers.host}${req.url || '/'}`,
          'Cache-Control': 'no-store',
        });
        res.end();
        return;
      }
    }

    if (req.method === 'OPTIONS') {
      res.writeHead(204, {
        'Access-Control-Allow-Origin': '*',
        'Access-Control-Allow-Methods': 'GET, POST, DELETE, OPTIONS',
        'Access-Control-Allow-Headers': 'Content-Type, Authorization, X-Emby-Authorization, X-Emby-Token, X-Jellyfin-Token, X-Jellyfin-User',
      });
      res.end();
      return;
    }

    try {
      if (pathname === REPORTS_API || pathname.startsWith(`${REPORTS_API}/`)) {
        await handleReports(req, res, url, { db, jellyfin, sendJson });
        return;
      }
      if (pathname === INVITE_API || pathname.startsWith(`${INVITE_API}/`)) {
        await handleWebInviteAdmin(req, res, url, { cfg: getConfig(), db, jellyfin, sendJson });
        return;
      }
      if (pathname === INVITE_PATH || pathname.startsWith(`${INVITE_PATH}/`)) {
        await handleWebInviteGuest(req, res, url, { cfg: getConfig(), db, jellyfin, remoteGate });
        return;
      }

      const webPlayback = req.method === 'POST' && /^\/api\/web-playback\/([a-f0-9-]{32,36})$/i.exec(pathname);
      if (webPlayback) {
        const transform = await webSubtitleTransform(req, url, isExternal ? '' : `http://${req.headers.host}`, url.searchParams.has('sebitvCaptions'));
        req.url = `/Items/${webPlayback[1]}/PlaybackInfo${url.search}`;
        res.setHeader('Access-Control-Allow-Origin', '*');
        await proxyPlaybackInfoToJellyfin(req, res, getConfig().jellyfinUrl, pathname, transform);
        return;
      }

      const subtitle = req.method === 'GET' && STYLE_SUBTITLE.exec(pathname);
      if (subtitle) {
        const [, item, mediaSource, index, ticks = '0', format] = subtitle;
        const token = [...url.searchParams].find(([key]) => key.toLowerCase() === 'apikey' || key.toLowerCase() === 'api_key')?.[1];
        const cfg = getConfig();
        const headers = { 'X-Emby-Token': token || '', Authorization: `MediaBrowser Token="${token || ''}"` };
        const reject = () => sendJson(res, 404, { error: 'Subtítulo no disponible' });
        if (!token || !/^[a-zA-Z0-9_-]{1,256}$/.test(token)) return reject();
        const auth = await jellyfin.verifyUserToken(token);
        if (!auth.ok || !auth.userId) return reject();
        const playback = await fetch(`${cfg.jellyfinUrl}/Items/${item}/PlaybackInfo?UserId=${encodeURIComponent(auth.userId)}`, {
          headers, signal: AbortSignal.timeout(8000), redirect: 'error',
        });
        if (!playback.ok) return reject();
        const source = (await playback.json()).MediaSources?.find((entry) => entry.Id === mediaSource);
        const stream = source?.MediaStreams?.find((entry) => entry.Type === 'Subtitle' && entry.Index === Number(index) && entry.IsTextSubtitleStream);
        if (!stream || !isManagedAnimePath(source.Path)) return reject();
        // The generated ASS from older downloads already lost its layers. Recover the matching original first.
        const candidate = isGeneratedAnimeTrack(source, stream) ? originalAnimeTrack(source, stream) : null;
        const originalIndex = candidate?.IsTextSubtitleStream ? candidate.Index : stream.Index;
        const upstream = await fetch(`${cfg.jellyfinUrl}/Videos/${item}/${mediaSource}/Subtitles/${originalIndex}/${ticks}/Stream.ass`, {
          headers, signal: AbortSignal.timeout(20000), redirect: 'error',
        });
        if (!upstream.ok) return reject();
        const original = await upstream.text();
        const appearance = getPreferences(db, auth.userId).subtitleAppearance;
        if (format.toLowerCase() === 'js') {
          sendJson(res, 200, { TrackEvents: animeSubtitleTrackEvents(original), SebiTVSubtitleAppearance: appearance });
          return;
        }
        const styledAss = styleAnimeAss(original, appearance, true);
        res.writeHead(200, {
          'Content-Type': 'text/x-ssa; charset=utf-8',
          'Access-Control-Allow-Origin': '*',
          'Cache-Control': 'private, no-store',
        });
        res.end(styledAss);
        return;
      }

      // 0. Servir activos del plugin web en vivo sin caché para que nunca queden desactualizados en Jellyfin
      if (req.method === 'GET' && pathname === '/ui/html2canvas-pro.min.js') {
        const content = fs.readFileSync(new URL('../node_modules/html2canvas-pro/dist/html2canvas-pro.min.js', import.meta.url));
        res.writeHead(200, { 'Content-Type': 'application/javascript; charset=utf-8', 'Cache-Control': 'public, max-age=86400' });
        res.end(content);
        return;
      }
      if (req.method === 'GET' && pathname === `/ui/models/${SEBIMEJORA_MODEL_META.fileName}`) {
        const cfg = getConfig();
        const candidates = [
          process.env.SEBIMEJORA_MODEL_PATH || '',
          SEBIMEJORA_MODEL_META.defaultPath,
          path.join(cfg.dataDir, 'models', SEBIMEJORA_MODEL_META.fileName),
        ].filter(Boolean);
        let modelPath = candidates.find((p) => {
          try {
            return fs.statSync(p).isFile() && fs.statSync(p).size > 1024;
          } catch {
            return false;
          }
        });
        if (!modelPath && process.env.SEBIMEJORA_ALLOW_LAZY_FETCH !== 'false') {
          try {
            const cachePath = path.join(cfg.dataDir, 'models', SEBIMEJORA_MODEL_META.fileName);
            fs.mkdirSync(path.dirname(cachePath), { recursive: true });
            const r = await fetch(SEBIMEJORA_MODEL_META.url, { signal: AbortSignal.timeout(45_000) });
            if (r.ok) {
              const buf = Buffer.from(await r.arrayBuffer());
              const hash = crypto.createHash('sha256').update(buf).digest('hex');
              if (hash === SEBIMEJORA_MODEL_META.sha256) {
                const tmp = `${cachePath}.tmp.${Date.now()}`;
                fs.writeFileSync(tmp, buf);
                fs.renameSync(tmp, cachePath);
                modelPath = cachePath;
              }
            }
          } catch {
            // Fallback graceful 404; client falls back cleanly to built-in WebGPU optical flow.
          }
        }
        if (!modelPath) {
          sendJson(res, 404, { error: 'Modelo SebiMejora RIFE no disponible en el servidor.' });
          return;
        }
        const stat = fs.statSync(modelPath);
        res.writeHead(200, {
          'Content-Type': 'application/octet-stream',
          'Content-Length': String(stat.size),
          'Access-Control-Allow-Origin': '*',
          'Cache-Control': 'public, max-age=31536000, immutable',
        });
        fs.createReadStream(modelPath).pipe(res);
        return;
      }
      if (
        req.method === 'GET' &&
        (pathname === '/ui/sebitv-ui.js' ||
          pathname === '/ui/sebitv-ui.css' ||
          pathname === '/ui/netflix-theme.css' ||
          pathname === '/ui/crunchyroll-theme.css' ||
          pathname === '/ui/sebimejora.js')
      ) {
        const fileName = pathname.slice('/ui/'.length);
        const contentType = pathname.endsWith('.css')
          ? 'text/css; charset=utf-8'
          : 'application/javascript; charset=utf-8';
        const filePath = path.join(process.cwd(), 'jellyfin-web', fileName);
        const content = fs.readFileSync(filePath, 'utf8');
        res.writeHead(200, {
          'Content-Type': contentType,
          'Access-Control-Allow-Origin': '*',
          'Cache-Control': 'no-store, no-cache, must-revalidate',
        });
        res.end(content);
        return;
      }

      // 1. Estado del sistema y espacio libre en disco
      if (req.method === 'GET' && pathname === '/api/health') {
        const cfg = getConfig();
        const checkTracearr = async () => {
          if (!cfg.tracearrUrl) return { ok: false, port: cfg.tracearrPort };
          try {
            const trRes = await fetch(`${cfg.tracearrUrl}/health`, { signal: AbortSignal.timeout(2500) });
            return { ok: trRes.ok, port: cfg.tracearrPort };
          } catch {
            return { ok: false, port: cfg.tracearrPort };
          }
        };
        const [jfHealth, qbHealth, tracearrHealth] = await Promise.all([
          jellyfin.isHealthy(),
          qbit.isHealthy(),
          checkTracearr(),
        ]);
        let disk = null;
        try {
          const st = fs.statfsSync(cfg.mediaRoot);
          const totalBytes = Number(st.bsize) * Number(st.blocks);
          const freeBytes = Number(st.bsize) * Number(st.bavail);
          disk = {
            totalGb: Number((totalBytes / 1024 ** 3).toFixed(1)),
            freeGb: Number((freeBytes / 1024 ** 3).toFixed(1)),
            usedPct: totalBytes > 0 ? Math.round(((totalBytes - freeBytes) / totalBytes) * 100) : 0,
          };
        } catch {
          disk = null;
        }

        sendJson(res, 200, {
          ok: true,
          tmdbConfigured: catalog.hasTmdbKey(),
          jellyfin: jfHealth,
          qbittorrent: qbHealth,
          tracearr: tracearrHealth,
          extStatus: indexers.lastExtStatus,
          nyaaEnabled: cfg.nyaaEnabled,
          prowlarrConfigured: Boolean(cfg.prowlarrUrl && cfg.prowlarrApiKey),
          windowBehind: cfg.windowBehind,
          windowAhead: cfg.windowAhead,
          disk,
        });
        return;
      }

      // 1b. Sincronización automática del token de sesión desde el navegador Jellyfin (cero configuración manual)
      if (req.method === 'POST' && pathname === '/api/jellyfin-auth') {
        const hadMasterTokenBefore = Boolean(db.getSetting('jellyfinAccessToken'));
        const { accessToken, userId } = await readJsonBody(req);
        const result = await jellyfin.saveBrowserToken(accessToken, userId);
        const ok = typeof result === 'object' ? Boolean(result.ok) : Boolean(result);
        const isAdmin = typeof result === 'object' ? result.isAdmin === true : false;
        const resolvedUid = typeof result === 'object' && result.userId ? result.userId : '';
        if (ok && accessToken && resolvedUid) {
          callerAuthCache.set(String(accessToken).trim(), {
            userId: resolvedUid,
            isAdmin,
            ts: Date.now(),
          });
        }
        if (ok && isAdmin && !hadMasterTokenBefore) {
          await jellyfin.refreshLibraries();
        }
        sendJson(res, 200, { ok, isAdmin, userId: resolvedUid });
        return;
      }

      // 1c. Resolver ID exacto de reproducción en Jellyfin para un capítulo o película descargada (aislado en la biblioteca personal del usuario)
      if (req.method === 'POST' && pathname === '/api/play-target') {
        const body = await readJsonBody(req);
        const { mediaType, itemId, episodeId } = body;
        const callerUid = await resolveCallerUserId(req, url, body);
        await jellyfin.ensureBootstrap();

        const item = db.getCatalogItemById(Number(itemId));
        if (!item) {
          sendJson(res, 404, { error: 'Elemento no encontrado' });
          return;
        }

        if (mediaType === 'movie') {
          let targetPath = item.file_path;
          let freshlyLinked = false;
          if (callerUid !== 'default' && item.status === 'available' && item.file_path) {
            const alreadyLinked = Boolean(db.getUserItem(callerUid, item.id)?.linked);
            freshlyLinked = !alreadyLinked;
            targetPath =
              (await engine.linkMovieForUser(callerUid, item, { notify: freshlyLinked })) ||
              engine.getUserMovieFilePath(callerUid, item);
          }
          let movJfId = null;
          if (targetPath) {
            const byPath = await jellyfin.findPlayableItemByPath(targetPath, {
              maxWaitMs: freshlyLinked ? 20000 : 14000,
              strictExactPath: callerUid !== 'default',
              userId: callerUid,
            });
            if (byPath?.Id) {
              movJfId = byPath.Id;
            }
          }
          if (!movJfId && callerUid === 'default') {
            const jf = await jellyfin.findItemByTmdb(item.tmdb_id, 'movie');
            if (jf?.Id) movJfId = jf.Id;
          }
          sendJson(res, 200, { jellyfinId: movJfId });
          return;
        }

        const ep = db.getEpisodeById(Number(episodeId));
        let targetEpPath = ep?.file_path || null;
        let freshlyLinkedEp = false;
        if (callerUid !== 'default' && ep?.status === 'available' && ep.file_path) {
          const alreadyLinkedEp = Boolean(db.getUserEpisode(callerUid, ep.id)?.linked);
          freshlyLinkedEp = !alreadyLinkedEp;
          targetEpPath =
            (await engine.linkEpisodeForUser(callerUid, item, ep, { notify: freshlyLinkedEp })) ||
            engine.getUserEpisodeFilePath(callerUid, item, ep);
        }

        let epJfId = null;
        if (targetEpPath) {
          const byPath = await jellyfin.findPlayableItemByPath(targetEpPath, {
            maxWaitMs: freshlyLinkedEp ? 20000 : 14000,
            strictExactPath: callerUid !== 'default',
            userId: callerUid,
          });
          if (byPath?.Id) {
            epJfId = byPath.Id;
          }
        }

        sendJson(res, 200, {
          jellyfinId: epJfId || null,
          seriesJellyfinId: null,
        });
        return;
      }

      // 2. Ajustes dinámicos desde la propia interfaz de Jellyfin (solo administradores de Jellyfin)
      if (req.method === 'GET' && pathname === '/api/settings') {
        if (!(await ensureAdminRequest(req, res, url))) return;
        const cfg = getConfig();
        const tracearrApiKey = await jellyfin.ensureTracearrApiKey();
        sendJson(res, 200, {
          tmdbConfigured: catalog.hasTmdbKey(),
          tmdbApiKeyMasked: cfg.tmdbApiKey ? `${cfg.tmdbApiKey.slice(0, 4)}...${cfg.tmdbApiKey.slice(-4)}` : '',
          extBaseUrl: cfg.extBaseUrl,
          extCookieConfigured: Boolean(cfg.extCookie),
          prowlarrUrl: cfg.prowlarrUrl,
          prowlarrConfigured: Boolean(cfg.prowlarrUrl && cfg.prowlarrApiKey),
          subdlConfigured: Boolean(cfg.subdlApiKey),
          windowBehind: cfg.windowBehind,
          windowAhead: cfg.windowAhead,
          tracearrPort: cfg.tracearrPort || 3005,
          tracearrJellyfinUrl: cfg.jellyfinUrl || 'http://jellyfin:8096',
          tracearrApiKey: tracearrApiKey || '',
          authentikConfigured: Boolean(cfg.authentikClientId && cfg.authentikAuthorizeUrl),
          authentikClientId: cfg.authentikClientId || '',
          authentikSecretConfigured: Boolean(cfg.authentikClientSecret),
          authentikAuthorizeUrl: cfg.authentikAuthorizeUrl || '',
          authentikInternalUrl: cfg.authentikInternalUrl || '',
          authentikRequiredGroup: cfg.authentikRequiredGroup || '',
        });
        return;
      }

      if (req.method === 'POST' && pathname === '/api/settings') {
        const body = await readJsonBody(req);
        if (!(await ensureAdminRequest(req, res, url, body))) return;
        const allowed = [
          'tmdbApiKey',
          'extCookie',
          'extUserAgent',
          'extBaseUrl',
          'prowlarrUrl',
          'prowlarrApiKey',
          'subdlApiKey',
          'windowBehind',
          'windowAhead',
          'authentikClientId',
          'authentikClientSecret',
          'authentikAuthorizeUrl',
          'authentikInternalUrl',
          'authentikRequiredGroup',
        ];
        for (const k of allowed) {
          if (body[k] !== undefined) {
            db.setSetting(k, String(body[k]).trim());
          }
        }
        logger.info('API', 'settings.saved', 'Ajustes del sistema actualizados');
        sendJson(res, 200, { ok: true });
        return;
      }

      // 2a. Panel de Almacenamiento por Usuario y Biblioteca (exclusivo para administradores de Jellyfin)
      if (req.method === 'GET' && pathname === '/api/admin/storage') {
        if (!(await ensureAdminRequest(req, res, url))) return;
        const report = await engine.getAdminStorageReport();
        sendJson(res, 200, { ok: true, ...report });
        return;
      }

      if (req.method === 'POST' && pathname === '/api/admin/storage/delete') {
        const body = await readJsonBody(req);
        if (!(await ensureAdminRequest(req, res, url, body))) return;
        const auth = await resolveCallerAuth(req, url, body);
        const kind = String(body.kind || '').trim();
        const scope = body.scope === 'user' ? 'user' : 'server';
        const targetUid = body.targetUserId ? SebiDatabase.normalizeUserId(body.targetUserId) : 'default';
        const forceServerDelete = scope === 'server';

        let result = null;
        if (kind === 'movie') {
          if (!body.itemId) {
            sendJson(res, 400, { error: 'Falta itemId de la película.' });
            return;
          }
          result = await engine.deleteMovieMedia(Number(body.itemId), {
            userId: forceServerDelete ? auth.userId : targetUid,
            forceServerDelete,
          });
        } else if (kind === 'episode') {
          if (!body.episodeId) {
            sendJson(res, 400, { error: 'Falta episodeId del episodio.' });
            return;
          }
          result = await engine.deleteEpisodeMedia(Number(body.episodeId), {
            userId: forceServerDelete ? auth.userId : targetUid,
            forceServerDelete,
          });
        } else if (kind === 'series') {
          if (!body.itemId) {
            sendJson(res, 400, { error: 'Falta itemId de la serie/anime.' });
            return;
          }
          result = await engine.deleteSeriesMedia(Number(body.itemId), {
            userId: forceServerDelete ? auth.userId : targetUid,
            forceServerDelete,
          });
        } else if (kind === 'orphan_download') {
          result = await engine.deleteOrphanDownload(body.entryName);
        } else if (kind === 'orphan_pool') {
          result = await engine.deleteOrphanPoolFolder(body.category, body.folderName);
        } else {
          sendJson(res, 400, { error: `Tipo de borrado no soportado: ${kind}` });
          return;
        }

        logger.user('admin.storage.delete', `Admin eliminó elemento de almacenamiento (${kind} · ${scope})`, {
          kind,
          scope,
          targetUserId: targetUid,
          itemId: body.itemId ?? null,
          episodeId: body.episodeId ?? null,
          entryName: body.entryName ?? null,
          folderName: body.folderName ?? null,
          byAdmin: auth.userId,
        });
        sendJson(res, 200, { ok: true, result });
        return;
      }

      // 2b. Perfiles de Preferencias de Tema Visual, Idioma, Subtítulos y SebiMejora por Usuario
      if (req.method === 'GET' && pathname === '/api/preferences') {
        const callerUid = await resolveCallerUserId(req, url);
        sendJson(res, 200, {
          ok: true,
          preferences: getPreferences(db, callerUid),
          uiThemeOptions: UI_THEME_OPTIONS,
          subtitleAppearanceOptions: SUBTITLE_APPEARANCE_OPTIONS,
          sebiMejoraOptions: SEBIMEJORA_OPTIONS,
        });
        return;
      }

      if (req.method === 'POST' && pathname === '/api/preferences') {
        const body = await readJsonBody(req);
        const { authenticated, userId: callerUid } = await resolveCallerAuth(req, url, body);
        const savingAppearance = Object.hasOwn(body, 'subtitleAppearance');
        const savingPersonal =
          savingAppearance ||
          Object.hasOwn(body, 'subtitleMode') ||
          Object.hasOwn(body, 'sebiMejora') ||
          Object.hasOwn(body, 'uiTheme');
        if (savingPersonal && !authenticated) {
          sendJson(res, 401, { error: 'Inicia sesión en Jellyfin para guardar tus preferencias personales.' });
          return;
        }
        const updated = savePreferences(db, body, callerUid);
        if (savingAppearance) engine.applySubtitleAppearanceForUser(callerUid);
        logger.user('preferences.saved', 'Preferencias actualizadas por el usuario', {
          userId: callerUid,
          ...updated,
        });
        sendJson(res, 200, { ok: true, preferences: updated });
        return;
      }

      // 3. Descubrimiento, Filtros Netflix y Búsqueda Global dentro de Jellyfin (estado cruzado con el perfil del usuario actual)
      const annotateCardsForUser = (cards, callerUid, localMap, availTvItemIds, userItemsMap) =>
        (cards || []).map((card) => {
          const loc = localMap.get(`${card.mediaType}:${card.tmdbId}`);
          const uIt = loc && callerUid !== 'default' ? userItemsMap.get(loc.id) : null;
          const hasDownloadedMedia = Boolean(
            loc && (loc.status === 'available' || (loc.media_type === 'tv' && availTvItemIds.has(loc.id)))
          );
          const statusForUser =
            callerUid === 'default'
              ? hasDownloadedMedia
                ? 'available'
                : loc?.status || null
              : uIt?.linked && hasDownloadedMedia
                ? 'available'
                : hasDownloadedMedia
                  ? 'cached'
                  : null;
          const isPinned = Boolean(callerUid === 'default' ? loc?.pinned : uIt?.pinned);
          return {
            ...card,
            localItemId: loc?.id || null,
            localStatus: statusForUser,
            pinned: isPinned,
            jellyfinId: null,
          };
        });

      if (req.method === 'GET' && pathname === '/api/discover') {
        const callerUid = await resolveCallerUserId(req, url);
        const category = url.searchParams.get('category') || '';
        const genreParam = url.searchParams.get('genre') || '';
        const localMap = new Map(
          db.listCatalogItems().map((it) => [`${it.media_type}:${it.tmdb_id}`, it])
        );
        const availTvItemIds = new Set(db.listAvailableEpisodes().map((e) => e.item_id));
        const userItemsMap = callerUid !== 'default' ? db.getUserItemsMap(callerUid) : new Map();

        if (category || genreParam) {
          const filtered = await catalog.getDiscoverFiltered({
            category: category || 'all',
            genreId: genreParam ? Number(genreParam) : null,
          });
          sendJson(res, 200, {
            configured: catalog.hasTmdbKey(),
            genres: NETFLIX_GENRES,
            items: annotateCardsForUser(filtered, callerUid, localMap, availTvItemIds, userItemsMap),
          });
          return;
        }

        const data = await catalog.getDiscoverHome();
        if (Array.isArray(data.hero)) {
          data.hero = annotateCardsForUser(data.hero, callerUid, localMap, availTvItemIds, userItemsMap);
        }
        if (Array.isArray(data.top10)) {
          data.top10 = annotateCardsForUser(data.top10, callerUid, localMap, availTvItemIds, userItemsMap);
        }
        for (const sec of data.sections || []) {
          sec.items = annotateCardsForUser(sec.items, callerUid, localMap, availTvItemIds, userItemsMap);
        }
        sendJson(res, 200, data);
        return;
      }

      // 3b. Feed personalizado estilo Netflix 1:1 (Hero, Seguir viendo, Descargas, Mi lista, Top 10, Recomendados, Vistos recientemente)
      if (req.method === 'GET' && pathname === '/api/netflix-home') {
        const auth = await resolveCallerAuth(req, url);
        const callerUid = auth.userId;
        const callerToken = String(req.headers['x-jellyfin-token'] || url.searchParams.get('token') || '').trim();
        const [discoverData, jfHome] = await Promise.all([
          catalog.getDiscoverHome(),
          callerUid !== 'default'
            ? jellyfin.getUserHomeContext(callerUid, callerToken)
            : Promise.resolve({ userName: '', resumeItems: [], watchedItems: [], favoriteItems: [], latestItems: [] }),
        ]);

        const allLocalItems = db.listCatalogItems();
        const localMap = new Map(allLocalItems.map((it) => [`${it.media_type}:${it.tmdb_id}`, it]));
        const localByFolder = new Map(
          allLocalItems.map((it) => [path.basename(String(it.folder_path || '').replace(/\\/g, '/')), it])
        );
        const availEpisodes = db.listAvailableEpisodes();
        const availTvItemIds = new Set(availEpisodes.map((e) => e.item_id));
        const userItemsMap = callerUid !== 'default' ? db.getUserItemsMap(callerUid) : new Map();

        const localToCard = (loc, extra = {}) => {
          const uIt = callerUid !== 'default' ? userItemsMap.get(loc.id) : null;
          const hasDownloadedMedia =
            loc.status === 'available' || (loc.media_type === 'tv' && availTvItemIds.has(loc.id));
          const statusForUser =
            callerUid === 'default'
              ? hasDownloadedMedia
                ? 'available'
                : loc.status
              : uIt?.linked && hasDownloadedMedia
                ? 'available'
                : hasDownloadedMedia
                  ? 'cached'
                  : null;
          return {
            tmdbId: loc.tmdb_id,
            mediaType: loc.media_type,
            isAnime: Boolean(loc.is_anime),
            title: loc.title,
            originalTitle: loc.original_title || loc.title,
            year: loc.year || null,
            rating: null,
            matchScore: 94,
            genres: [],
            overview: loc.overview || '',
            posterUrl: loc.poster_url || null,
            backdropUrl: loc.backdrop_url || loc.poster_url || null,
            languageRule: loc.is_anime ? 'JP + Sub ES' : 'ES Castellano',
            localItemId: loc.id,
            localStatus: statusForUser,
            pinned: Boolean(callerUid === 'default' ? loc.pinned : uIt?.pinned),
            jellyfinId: null,
            ...extra,
          };
        };

        const resolveLocalFromJf = (jfItem) => {
          if (!jfItem) return null;
          const tmdbRaw = Number(jfItem.ProviderIds?.Tmdb || 0);
          if (tmdbRaw > 0) {
            const mt = jfItem.Type === 'Movie' ? 'movie' : 'tv';
            const hit = localMap.get(`${mt}:${tmdbRaw}`);
            if (hit) return hit;
          }
          if (jfItem.Path) {
            const segs = String(jfItem.Path).replace(/\\/g, '/').split('/').reverse();
            for (const seg of segs) {
              if (localByFolder.has(seg)) return localByFolder.get(seg);
            }
          }
          return null;
        };

        const jfItemToCard = (jfItem, extra = {}) => {
          const loc = resolveLocalFromJf(jfItem);
          const isEpisode = jfItem.Type === 'Episode';
          const isMovie = jfItem.Type === 'Movie';
          const mediaType = loc?.media_type || (isMovie ? 'movie' : 'tv');
          const tmdbId = loc?.tmdb_id || Number(jfItem.ProviderIds?.Tmdb || 0) || null;
          const ticks = Number(jfItem.RunTimeTicks || 0);
          const pos = Number(jfItem.UserData?.PlaybackPositionTicks || 0);
          const progressPct = ticks > 0 && pos > 0 ? Math.min(99, Math.max(2, Math.round((pos / ticks) * 100))) : 0;
          const epCode =
            isEpisode && jfItem.ParentIndexNumber != null && jfItem.IndexNumber != null
              ? `T${jfItem.ParentIndexNumber}:E${jfItem.IndexNumber}`
              : '';
          const jfImgId = jfItem.BackdropImageTags?.length
            ? jfItem.Id
            : jfItem.ParentBackdropItemId || jfItem.SeriesId || jfItem.Id;
          const jfBackdrop = `/Items/${encodeURIComponent(jfImgId)}/Images/Backdrop?maxWidth=780&quality=82`;
          const jfThumb = `/Items/${encodeURIComponent(jfItem.Id)}/Images/Primary?maxWidth=560&quality=85`;
          return {
            tmdbId,
            mediaType,
            isAnime: Boolean(loc?.is_anime || (jfItem.Path || '').toLowerCase().includes('/anime/')),
            title: isEpisode ? jfItem.SeriesName || loc?.title || jfItem.Name : jfItem.Name || loc?.title || 'Sin título',
            subtitle: isEpisode ? `${epCode ? `${epCode} · ` : ''}${jfItem.Name || ''}`.trim() : jfItem.ProductionYear ? String(jfItem.ProductionYear) : '',
            year: jfItem.ProductionYear || loc?.year || null,
            rating: jfItem.CommunityRating ? Number(Number(jfItem.CommunityRating).toFixed(1)) : null,
            matchScore: 95,
            genres: Array.isArray(jfItem.Genres) ? jfItem.Genres.slice(0, 3) : [],
            overview: jfItem.Overview || loc?.overview || '',
            posterUrl: loc?.poster_url || jfThumb,
            backdropUrl: loc?.backdrop_url || jfBackdrop,
            localItemId: loc?.id || null,
            localStatus: 'available',
            pinned: Boolean(loc && (callerUid === 'default' ? loc.pinned : userItemsMap.get(loc.id)?.pinned)),
            jellyfinId: jfItem.Id,
            progressPct,
            directPlay: true,
            ...extra,
          };
        };

        // 1. Seguir viendo (Vistos actualmente)
        const continueWatching = (jfHome.resumeItems || []).map((it) => jfItemToCard(it));

        // 2. Vistos recientemente (Volver a ver)
        const recentlyWatched = [];
        const seenWatched = new Set();
        for (const it of jfHome.watchedItems || []) {
          const card = jfItemToCard(it, { directPlay: it.Type === 'Movie' });
          const k = card.tmdbId ? `${card.mediaType}:${card.tmdbId}` : `jf:${it.SeriesId || it.Id}`;
          if (seenWatched.has(k)) continue;
          seenWatched.add(k);
          recentlyWatched.push(card);
          if (recentlyWatched.length >= 16) break;
        }

        // 3. Mi lista (Fijados en SebiTV + Favoritos en Jellyfin)
        const myList = [];
        const seenMyList = new Set();
        for (const loc of allLocalItems) {
          const uIt = callerUid !== 'default' ? userItemsMap.get(loc.id) : null;
          const pinned = callerUid === 'default' ? Boolean(loc.pinned) : Boolean(uIt?.pinned);
          if (!pinned) continue;
          const k = `${loc.media_type}:${loc.tmdb_id}`;
          if (seenMyList.has(k)) continue;
          seenMyList.add(k);
          myList.push(localToCard(loc, { pinned: true }));
        }
        for (const fav of jfHome.favoriteItems || []) {
          const card = jfItemToCard(fav, { pinned: true });
          const k = card.tmdbId ? `${card.mediaType}:${card.tmdbId}` : `jf:${fav.Id}`;
          if (seenMyList.has(k)) continue;
          seenMyList.add(k);
          myList.push(card);
        }

        // 4. Descargas (Activas en curso + Disponibles en tu perfil)
        const downloads = [];
        const seenDl = new Set();
        const activeEps = db.getActiveEpisodeDownloads().filter((e) => {
          if (callerUid === 'default') return true;
          return Boolean(db.getUserEpisode(callerUid, e.id)?.wanted);
        });
        const activeMovs = db
          .getActiveMovieDownloads()
          .filter((m) => (callerUid === 'default' ? true : Boolean(userItemsMap.get(m.id)?.wanted)));

        for (const m of activeMovs) {
          const k = `movie:${m.tmdb_id}`;
          if (seenDl.has(k)) continue;
          seenDl.add(k);
          downloads.push(
            localToCard(m, {
              localStatus: m.status,
              progressPct: Math.round(m.progress || 0),
              subtitle: `${Math.round(m.progress || 0)}% · ${m.status_message || m.status}`,
            })
          );
        }
        for (const e of activeEps) {
          const loc = db.getCatalogItemById(e.item_id);
          if (!loc) continue;
          const k = `tv:${loc.tmdb_id}`;
          if (seenDl.has(k)) continue;
          seenDl.add(k);
          downloads.push(
            localToCard(loc, {
              localStatus: e.status,
              progressPct: Math.round(e.progress || 0),
              subtitle: `T${e.season_number}:E${e.episode_number} · ${Math.round(e.progress || 0)}%`,
            })
          );
        }
        for (const loc of allLocalItems) {
          const uIt = callerUid !== 'default' ? userItemsMap.get(loc.id) : null;
          const hasAvail = loc.status === 'available' || (loc.media_type === 'tv' && availTvItemIds.has(loc.id));
          if (!hasAvail) continue;
          if (callerUid !== 'default' && !uIt?.linked) continue;
          const k = `${loc.media_type}:${loc.tmdb_id}`;
          if (seenDl.has(k)) continue;
          seenDl.add(k);
          downloads.push(localToCard(loc, { localStatus: 'available', subtitle: 'Descargado · Listo para reproducir' }));
        }

        // 5. Recomendados para ti (personalizados por semillas vistas/fijadas/descargadas)
        const seeds = [];
        const seenSeeds = new Set();
        for (const c of [...continueWatching, ...recentlyWatched, ...myList, ...downloads]) {
          if (!c.tmdbId || (c.mediaType !== 'movie' && c.mediaType !== 'tv')) continue;
          const k = `${c.mediaType}:${c.tmdbId}`;
          if (seenSeeds.has(k)) continue;
          seenSeeds.add(k);
          seeds.push({ mediaType: c.mediaType, tmdbId: c.tmdbId });
          if (seeds.length >= 4) break;
        }
        const excludeRecs = new Set([...seenSeeds, ...seenWatched]);
        let recommendedRaw = await catalog.getRecommendationsForSeeds(seeds, excludeRecs);
        if (recommendedRaw.length === 0 && discoverData.configured) {
          const fallbackPool = (discoverData.sections || []).flatMap((s) => s.items || []);
          const seenFb = new Set();
          recommendedRaw = fallbackPool
            .filter((c) => {
              const k = `${c.mediaType}:${c.tmdbId}`;
              if (seenFb.has(k) || !c.rating || c.rating < 7.2) return false;
              seenFb.add(k);
              return true;
            })
            .sort((a, b) => (b.rating || 0) - (a.rating || 0))
            .slice(0, 18);
        }

        const hero = annotateCardsForUser(discoverData.hero || [], callerUid, localMap, availTvItemIds, userItemsMap);
        const annotateSingle = (c) =>
          c ? annotateCardsForUser([c], callerUid, localMap, availTvItemIds, userItemsMap)[0] : null;
        const categoryHeroes = {
          movies: annotateSingle(discoverData.categoryHeroes?.movies),
          series: annotateSingle(discoverData.categoryHeroes?.series),
          anime: annotateSingle(discoverData.categoryHeroes?.anime),
        };
        const top10 = annotateCardsForUser(discoverData.top10 || [], callerUid, localMap, availTvItemIds, userItemsMap);
        const recommended = annotateCardsForUser(recommendedRaw, callerUid, localMap, availTvItemIds, userItemsMap);
        const sections = (discoverData.sections || []).map((sec) => ({
          ...sec,
          items: annotateCardsForUser(sec.items, callerUid, localMap, availTvItemIds, userItemsMap),
        }));

        sendJson(res, 200, {
          configured: discoverData.configured,
          message: discoverData.message || '',
          userName: jfHome.userName || '',
          genres: NETFLIX_GENRES,
          hero,
          categoryHeroes,
          top10,
          continueWatching,
          downloads,
          myList,
          recommended,
          recentlyWatched,
          sections,
        });
        return;
      }

      if (req.method === 'GET' && pathname === '/api/search') {
        const callerUid = await resolveCallerUserId(req, url);
        const q = url.searchParams.get('q') || '';
        const items = await catalog.searchCatalog(q);
        const localMap = new Map(
          db.listCatalogItems().map((it) => [`${it.media_type}:${it.tmdb_id}`, it])
        );
        const availTvItemIds = new Set(db.listAvailableEpisodes().map((e) => e.item_id));
        const userItemsMap = callerUid !== 'default' ? db.getUserItemsMap(callerUid) : new Map();
        sendJson(res, 200, {
          items: items.map((card) => {
            const loc = localMap.get(`${card.mediaType}:${card.tmdbId}`);
            const uIt = loc && callerUid !== 'default' ? userItemsMap.get(loc.id) : null;
            const hasDownloadedMedia = Boolean(
              loc && (loc.status === 'available' || (loc.media_type === 'tv' && availTvItemIds.has(loc.id)))
            );
            const statusForUser =
              callerUid === 'default'
                ? hasDownloadedMedia
                  ? 'available'
                  : loc?.status || null
                : uIt?.linked && hasDownloadedMedia
                  ? 'available'
                  : hasDownloadedMedia
                    ? 'cached'
                    : null;
            return {
              ...card,
              localItemId: loc?.id || null,
              localStatus: statusForUser,
              jellyfinId: null,
            };
          }),
        });
        return;
      }

      // 4. Ficha completa de Película / Serie / Anime (con estado en tiempo real para el usuario actual)
      const catalogMatch = pathname.match(/^\/api\/catalog\/(movie|tv)\/(\d+)$/);
      if (req.method === 'GET' && catalogMatch) {
        const callerUid = await resolveCallerUserId(req, url);
        const [, mediaType, tmdbIdStr] = catalogMatch;
        const tmdbId = Number(tmdbIdStr);
        const existing = db.getCatalogItemByTmdb(tmdbId, mediaType);
        if (existing) {
          if (Number(existing.catalog_schema_ver || 1) < 6) {
            await engine.ensureRegistered(mediaType, tmdbId, { forceRefresh: true });
          }
          const item = await engine.getRichCatalogItem(existing.id, { userId: callerUid });
          const logoUrl = await catalog.getTitleLogoUrl(mediaType, tmdbId).catch(() => null);
          sendJson(res, 200, {
            registered: Boolean(callerUid === 'default' || item?.linkedForUser),
            item: item ? { ...item, logoUrl } : item,
          });
          return;
        }
        const remote = await catalog.getFullDetails(mediaType, tmdbId);
        sendJson(res, 200, {
          registered: false,
          item: {
            ...remote,
            languageRule: engine.getProfileRuleLabel(remote.isAnime, callerUid),
            pinned: false,
            status: 'virtual',
            progress: 0,
            episodes: (remote.episodes || []).map((e) => ({
              ...e,
              status: 'missing',
              progress: 0,
              pinned: false,
            })),
          },
        });
        return;
      }

      // 5. Registrar serie/anime en la biblioteca personal del usuario actual (sin vídeo = sin botón Play)
      if (req.method === 'POST' && pathname === '/api/library/register') {
        const body = await readJsonBody(req);
        const callerUid = await resolveCallerUserId(req, url, body);
        const { mediaType, tmdbId } = body;
        const rich = await engine.ensureRegistered(mediaType, Number(tmdbId));
        if (callerUid !== 'default' && mediaType === 'tv') {
          const item = db.getCatalogItemById(rich.id);
          const userShowDir = engine.getUserItemFolderPath(callerUid, item);
          const seasons = db.getSeasonsByItem(item.id).map((s) => ({ seasonNumber: s.season_number }));
          const { writeTvShowSkeleton } = await import('./media.js');
          writeTvShowSkeleton(userShowDir, {
            tmdbId: item.tmdb_id,
            imdbId: item.imdb_id,
            tvdbId: item.tvdb_id,
            title: item.title,
            originalTitle: item.original_title,
            year: item.year,
            overview: item.overview,
            posterUrl: item.poster_url,
            backdropUrl: item.backdrop_url,
            seasons,
          });
          db.setUserItemState(callerUid, item.id, { linked: true });
          await jellyfin.notifyMediaUpdated(userShowDir, 'Created');
          await jellyfin.refreshLibraries();
        }
        sendJson(res, 200, { ok: true, item: await engine.getRichCatalogItem(rich.id, { userId: callerUid }) });
        return;
      }

      // 6. Resolver estado SebiTV a partir de un ID de elemento nativo de Jellyfin (para inyectar botones en páginas nativas)
      if (req.method === 'GET' && pathname === '/api/jellyfin-bridge') {
        const jfId = url.searchParams.get('jellyfinId') || '';
        const jfItem = await jellyfin.getItemDetails(jfId);
        if (!jfItem) {
          sendJson(res, 200, { matched: false });
          return;
        }

        const type = jfItem.Type; // 'Series' | 'Season' | 'Episode' | 'Movie'
        let item = null;

        if (jfItem.ProviderIds?.Tmdb && (type === 'Series' || type === 'Movie')) {
          item = db.getCatalogItemByTmdb(
            Number(jfItem.ProviderIds.Tmdb),
            type === 'Movie' ? 'movie' : 'tv'
          );
        }

        if (!item && jfItem.SeriesId) {
          const seriesJf = await jellyfin.getItemDetails(jfItem.SeriesId);
          if (seriesJf?.ProviderIds?.Tmdb) {
            item = db.getCatalogItemByTmdb(Number(seriesJf.ProviderIds.Tmdb), 'tv');
          }
          if (!item && seriesJf?.Path) {
            const folder = seriesJf.Path.replace(/\\/g, '/').split('/').pop();
            if (folder) item = db.getCatalogItemByFolderName(folder);
          }
        }

        if (!item && jfItem.Path) {
          const parts = jfItem.Path.replace(/\\/g, '/').split('/');
          for (const seg of parts.reverse()) {
            const candidate = db.getCatalogItemByFolderName(seg);
            if (candidate) {
              item = candidate;
              break;
            }
          }
        }

        if (!item) {
          sendJson(res, 200, { matched: false, jellyfinType: type });
          return;
        }

        const callerUid = await resolveCallerUserId(req, url);
        const rich = await engine.getRichCatalogItem(item.id, { userId: callerUid });
        let jfEpisodes = [];
        if (type === 'Series' || type === 'Season') {
          jfEpisodes = await jellyfin.getSeriesEpisodesInJellyfin(jfItem.SeriesId || jfItem.Id);
        }

        sendJson(res, 200, {
          matched: true,
          jellyfinType: type,
          seasonNumber: type === 'Season' ? jfItem.IndexNumber : jfItem.ParentIndexNumber ?? null,
          episodeNumber: type === 'Episode' ? jfItem.IndexNumber : null,
          isVirtualInJellyfin:
            jfItem.LocationType === 'Virtual' || !(jfItem.MediaSources && jfItem.MediaSources.length > 0),
          item: rich,
          jellyfinEpisodes: jfEpisodes.map((e) => ({
            jellyfinId: e.Id,
            seasonNumber: e.ParentIndexNumber,
            episodeNumber: e.IndexNumber,
            hasFile: e.LocationType !== 'Virtual' && Boolean(e.MediaSources?.length),
          })),
        });
        return;
      }

      // 7. Consultar candidatos manuales (Lupa 🔍 multi-idioma cuando allLanguages=1, incluso antes de registrar la serie)
      if (req.method === 'GET' && pathname === '/api/candidates/episode/by-coords') {
        const callerUid = await resolveCallerUserId(req, url);
        const tmdbId = Number(url.searchParams.get('tmdbId'));
        const seasonNumber = Number(url.searchParams.get('season'));
        const episodeNumber = Number(url.searchParams.get('episode'));
        const allLanguages = url.searchParams.get('allLanguages') === '1';
        const rich = await engine.ensureRegistered('tv', tmdbId);
        const ep = db.getEpisodeByCoords(rich.id, seasonNumber, episodeNumber);
        if (!ep) {
          sendJson(res, 404, { error: 'Episodio no encontrado' });
          return;
        }
        const item = db.getCatalogItemById(ep.item_id);
        const candidates = await engine.searchEpisodeCandidates(item, ep, {
          allLanguages,
          ignoreStoredRejected: ep.status === 'error' || ep.status === 'missing',
          userId: callerUid,
        });
        sendJson(res, 200, { episodeId: ep.id, candidates: candidates.slice(0, 120) });
        return;
      }

      const epCandMatch = pathname.match(/^\/api\/candidates\/episode\/(\d+)$/);
      if (req.method === 'GET' && epCandMatch) {
        const callerUid = await resolveCallerUserId(req, url);
        const ep = db.getEpisodeById(Number(epCandMatch[1]));
        if (!ep) {
          sendJson(res, 404, { error: 'Episodio no encontrado' });
          return;
        }
        const allLanguages = url.searchParams.get('allLanguages') === '1';
        const item = db.getCatalogItemById(ep.item_id);
        const candidates = await engine.searchEpisodeCandidates(item, ep, {
          allLanguages,
          ignoreStoredRejected: ep.status === 'error' || ep.status === 'missing',
          userId: callerUid,
        });
        sendJson(res, 200, { candidates: candidates.slice(0, 120) });
        return;
      }

      const movCandMatch = pathname.match(/^\/api\/candidates\/movie\/(\d+)$/);
      if (req.method === 'GET' && movCandMatch) {
        const callerUid = await resolveCallerUserId(req, url);
        const allLanguages = url.searchParams.get('allLanguages') === '1';
        const rich = await engine.ensureRegistered('movie', Number(movCandMatch[1]));
        const item = db.getCatalogItemById(rich.id);
        const candidates = await engine.searchMovieCandidates(item, {
          allLanguages,
          ignoreStoredRejected: item.status === 'error' || item.status === 'virtual',
          userId: callerUid,
        });
        sendJson(res, 200, { candidates: candidates.slice(0, 120) });
        return;
      }

      // 8. Acciones de Descarga (Capítulo individual, Temporada, Serie completa, OVAs, Película)
      if (req.method === 'POST' && pathname === '/api/download/episode') {
        const body = await readJsonBody(req);
        const callerUid = await resolveCallerUserId(req, url, body);
        let episodeId = body.episodeId ? Number(body.episodeId) : null;

        if (!episodeId && body.tmdbId !== undefined) {
          const rich = await engine.ensureRegistered('tv', Number(body.tmdbId));
          const ep = db.getEpisodeByCoords(
            rich.id,
            Number(body.seasonNumber),
            Number(body.episodeNumber)
          );
          episodeId = ep?.id || null;
        }

        if (!episodeId) {
          sendJson(res, 400, { error: 'No se pudo localizar el episodio solicitado.' });
          return;
        }

        const updatedEp = await engine.requestEpisodeDownload(episodeId, {
          pin: Boolean(body.pin),
          manualCandidate: body.candidate || null,
          userId: callerUid,
          resetRejected: !body.candidate,
        });
        sendJson(res, 200, {
          ok: true,
          episode: updatedEp,
          item: await engine.getRichCatalogItem(updatedEp.item_id, { userId: callerUid }),
        });
        return;
      }

      if (req.method === 'POST' && pathname === '/api/download/season') {
        const body = await readJsonBody(req);
        const callerUid = await resolveCallerUserId(req, url, body);
        const { tmdbId, itemId, seasonNumber } = body;
        let targetItemId = itemId ? Number(itemId) : null;
        if (!targetItemId && tmdbId) {
          const rich = await engine.ensureRegistered('tv', Number(tmdbId));
          targetItemId = rich.id;
        }
        const rich = await engine.requestSeasonDownload(targetItemId, Number(seasonNumber), { userId: callerUid });
        sendJson(res, 200, { ok: true, item: rich });
        return;
      }

      if (req.method === 'POST' && pathname === '/api/download/series') {
        const body = await readJsonBody(req);
        const callerUid = await resolveCallerUserId(req, url, body);
        const { tmdbId, itemId, includeSpecials = true } = body;
        let targetItemId = itemId ? Number(itemId) : null;
        if (!targetItemId && tmdbId) {
          const rich = await engine.ensureRegistered('tv', Number(tmdbId));
          targetItemId = rich.id;
        }
        const rich = await engine.requestSeriesDownload(targetItemId, { includeSpecials, userId: callerUid });
        sendJson(res, 200, { ok: true, item: rich });
        return;
      }

      if (req.method === 'POST' && pathname === '/api/download/movie') {
        const body = await readJsonBody(req);
        const callerUid = await resolveCallerUserId(req, url, body);
        const { tmdbId, pin = false, candidate = null } = body;
        const rich = await engine.requestMovieDownload(Number(tmdbId), {
          pin,
          manualCandidate: candidate,
          userId: callerUid,
          resetRejected: !candidate,
        });
        sendJson(res, 200, { ok: true, item: rich });
        return;
      }

      // 9. Fijar / Desfijar por perfil de usuario (📌 proteger de la limpieza automática de ventana deslizante)
      if (req.method === 'POST' && pathname === '/api/pin') {
        const body = await readJsonBody(req);
        const callerUid = await resolveCallerUserId(req, url, body);
        const { targetType, id, seasonNumber, pinned } = body;
        if (targetType === 'item') {
          if (callerUid === 'default') db.setPinItem(Number(id), Boolean(pinned));
          else db.setUserPinItem(callerUid, Number(id), Boolean(pinned));
          sendJson(res, 200, { ok: true, item: await engine.getRichCatalogItem(Number(id), { userId: callerUid }) });
          return;
        }
        if (targetType === 'season') {
          if (callerUid === 'default') db.setPinSeason(Number(id), Number(seasonNumber), Boolean(pinned));
          else db.setUserSeasonPinned(callerUid, Number(id), Number(seasonNumber), Boolean(pinned));
          sendJson(res, 200, { ok: true, item: await engine.getRichCatalogItem(Number(id), { userId: callerUid }) });
          return;
        }
        if (targetType === 'episode') {
          const ep = db.getEpisodeById(Number(id));
          if (callerUid === 'default') db.updateEpisodeState(Number(id), { pinned: Boolean(pinned) });
          else if (ep) db.setUserEpisodeState(callerUid, ep.id, ep.item_id, { pinned: Boolean(pinned) });
          sendJson(res, 200, {
            ok: true,
            item: ep ? await engine.getRichCatalogItem(ep.item_id, { userId: callerUid }) : null,
          });
          return;
        }
      }

      // 10. Quitar de mi perfil / Desinstalar vídeo (administrador desinstala del servidor; usuario normal quita de su perfil y libera _pool al quedar 0 usuarios)
      const delEpMatch = pathname.match(/^\/api\/media\/episode\/(\d+)$/);
      if (req.method === 'DELETE' && delEpMatch) {
        const auth = await resolveCallerAuth(req, url);
        const forceServerDelete = auth.authenticated && auth.isAdmin === true;
        const ep = await engine.deleteEpisodeMedia(Number(delEpMatch[1]), {
          userId: auth.userId,
          forceServerDelete,
        });
        logger.user('media.delete_episode', `Episodio #${delEpMatch[1]} eliminado (${forceServerDelete ? 'servidor completo' : 'perfil usuario'})`, {
          episodeId: Number(delEpMatch[1]),
          userId: auth.userId,
          forceServerDelete,
        });
        sendJson(res, 200, {
          ok: true,
          episode: ep,
          item: ep ? await engine.getRichCatalogItem(ep.item_id, { userId: auth.userId }) : null,
        });
        return;
      }

      const delMovMatch = pathname.match(/^\/api\/media\/movie\/(\d+)$/);
      if (req.method === 'DELETE' && delMovMatch) {
        const auth = await resolveCallerAuth(req, url);
        const forceServerDelete = auth.authenticated && auth.isAdmin === true;
        const item = await engine.deleteMovieMedia(Number(delMovMatch[1]), {
          userId: auth.userId,
          forceServerDelete,
        });
        logger.user('media.delete_movie', `Película #${delMovMatch[1]} eliminada (${forceServerDelete ? 'servidor completo' : 'perfil usuario'})`, {
          itemId: Number(delMovMatch[1]),
          userId: auth.userId,
          forceServerDelete,
        });
        sendJson(res, 200, { ok: true, item });
        return;
      }

      // 11. Cola activa de descargas en tiempo real (filtrada por el usuario que la solicitó)
      if (req.method === 'GET' && pathname === '/api/downloads/active') {
        const callerUid = await resolveCallerUserId(req, url);
        await Promise.race([
          engine.syncActiveDownloads().catch(() => {}),
          new Promise((r) => setTimeout(r, 800)),
        ]);
        const userItemsMap = callerUid !== 'default' ? db.getUserItemsMap(callerUid) : null;
        const eps = db
          .getActiveEpisodeDownloads()
          .filter((e) => {
            if (callerUid === 'default') return true;
            const uEp = db.getUserEpisode(callerUid, e.id);
            return Boolean(uEp?.wanted);
          })
          .map((e) => {
            const it = db.getCatalogItemById(e.item_id);
            return {
              kind: 'episode',
              id: e.id,
              itemId: e.item_id,
              seasonNumber: e.season_number,
              episodeNumber: e.episode_number,
              tmdbId: it?.tmdb_id,
              title: `${it?.title || 'Serie'} — S${String(e.season_number).padStart(2, '0')}E${String(
                e.episode_number
              ).padStart(2, '0')}`,
              subtitle: e.title,
              status: e.status,
              statusMessage: e.status_message,
              progress: e.progress,
              downloadSpeed: e.download_speed,
            };
          });
        const movies = db
          .getActiveMovieDownloads()
          .filter((m) => (callerUid === 'default' ? true : Boolean(userItemsMap?.get(m.id)?.wanted)))
          .map((m) => ({
            kind: 'movie',
            id: m.id,
            itemId: m.id,
            tmdbId: m.tmdb_id,
            title: m.title,
            subtitle: m.year ? String(m.year) : 'Película',
            status: m.status,
            statusMessage: m.status_message,
            progress: m.progress,
            downloadSpeed: m.download_speed,
          }));
        sendJson(res, 200, { active: [...eps, ...movies] });
        return;
      }

      // 11a. Pausar, Reanudar o Cancelar descargas en curso / en cola (individual o todas a la vez)
      if (req.method === 'POST' && pathname === '/api/downloads/pause') {
        const body = await readJsonBody(req);
        const callerUid = await resolveCallerUserId(req, url, body);
        if (body.all) {
          const out = await engine.pauseAllDownloads({
            userId: callerUid,
            itemId: body.itemId ?? null,
            seasonNumber: body.seasonNumber ?? null,
          });
          logger.user('downloads.pause_all', `Descargas pausadas (${out.pausedCount})`, {
            userId: callerUid,
            itemId: body.itemId ?? null,
            seasonNumber: body.seasonNumber ?? null,
            pausedCount: out.pausedCount,
          });
          sendJson(res, 200, { ok: true, ...out });
          return;
        }
        const out = await engine.pauseDownload({
          kind: body.kind,
          id: Number(body.id),
          userId: callerUid,
        });
        logger.user('downloads.pause_one', `Descarga pausada (${body.kind} #${body.id})`, {
          userId: callerUid,
          kind: body.kind,
          id: Number(body.id),
        });
        sendJson(res, 200, { ok: true, ...out });
        return;
      }

      if (req.method === 'POST' && pathname === '/api/downloads/resume') {
        const body = await readJsonBody(req);
        const callerUid = await resolveCallerUserId(req, url, body);
        if (body.all) {
          const out = await engine.resumeAllDownloads({
            userId: callerUid,
            itemId: body.itemId ?? null,
            seasonNumber: body.seasonNumber ?? null,
          });
          logger.user('downloads.resume_all', `Descargas reanudadas (${out.resumedCount})`, {
            userId: callerUid,
            itemId: body.itemId ?? null,
            seasonNumber: body.seasonNumber ?? null,
            resumedCount: out.resumedCount,
          });
          sendJson(res, 200, { ok: true, ...out });
          return;
        }
        const out = await engine.resumeDownload({
          kind: body.kind,
          id: Number(body.id),
          userId: callerUid,
        });
        logger.user('downloads.resume_one', `Descarga reanudada (${body.kind} #${body.id})`, {
          userId: callerUid,
          kind: body.kind,
          id: Number(body.id),
        });
        sendJson(res, 200, { ok: true, ...out });
        return;
      }

      if (req.method === 'POST' && pathname === '/api/downloads/cancel') {
        const body = await readJsonBody(req);
        const callerUid = await resolveCallerUserId(req, url, body);
        if (body.all) {
          const out = await engine.cancelAllDownloads({
            userId: callerUid,
            itemId: body.itemId ?? null,
            seasonNumber: body.seasonNumber ?? null,
          });
          logger.user('downloads.cancel_all', `Descargas canceladas (${out.cancelledCount})`, {
            userId: callerUid,
            itemId: body.itemId ?? null,
            seasonNumber: body.seasonNumber ?? null,
            cancelledCount: out.cancelledCount,
          });
          sendJson(res, 200, { ok: true, ...out });
          return;
        }
        const out = await engine.cancelDownload({
          kind: body.kind,
          id: Number(body.id),
          userId: callerUid,
        });
        logger.user('downloads.cancel_one', `Descarga cancelada (${body.kind} #${body.id})`, {
          userId: callerUid,
          kind: body.kind,
          id: Number(body.id),
        });
        sendJson(res, 200, { ok: true, ...out });
        return;
      }

      // 11b. Vinculación de App Oficial de Jellyfin (Móvil Android/iOS y Desktop) ligada a la cuenta activa
      if (req.method === 'GET' && pathname === '/api/app-pair/devices') {
        const token = String(req.headers['x-jellyfin-token'] || url.searchParams.get('token') || '').trim();
        const userHint = url.searchParams.get('userId') || '';
        const verified = await jellyfin.verifyUserToken(token, userHint);
        if (!verified.ok) {
          sendJson(res, 200, {
            ok: true,
            authenticated: false,
            recommendedHost: resolveRecommendedPublicHost(req),
            devices: [],
          });
          return;
        }
        const rows = verified.isAdmin ? db.listPairedApps(null) : db.listPairedApps(verified.userId);
        sendJson(res, 200, {
          ok: true,
          authenticated: true,
          userId: verified.userId,
          userName: verified.userName,
          isAdmin: verified.isAdmin,
          recommendedHost: resolveRecommendedPublicHost(req),
          devices: rows.map((r) => ({
            id: r.id,
            deviceId: r.device_id,
            deviceName: r.device_name,
            appName: r.app_name,
            jfUserId: r.jf_user_id,
            jfUserName: r.jf_user_name,
            authentikUsername: r.authentik_username,
            createdAt: r.created_at,
            lastSeenAt: r.last_seen_at,
          })),
        });
        return;
      }

      if (req.method === 'POST' && pathname === '/api/app-pair/start') {
        const { accessToken, userId } = await readJsonBody(req);
        const verified = await jellyfin.verifyUserToken(accessToken, userId);
        if (!verified.ok) {
          sendJson(res, 401, { error: 'Debes haber iniciado sesión en Jellyfin para vincular la aplicación.' });
          return;
        }
        const started = remoteGate.startAppPairing(req, {
          jfUserId: verified.userId,
          jfUserName: verified.userName,
          jfServerId: verified.serverId,
          jfSeedToken: accessToken,
        });
        sendJson(res, 200, {
          ok: true,
          ...started,
          recommendedHost: resolveRecommendedPublicHost(req),
        });
        return;
      }

      if (req.method === 'GET' && pathname === '/api/app-pair/status') {
        const id = url.searchParams.get('id') || '';
        sendJson(res, 200, { ok: true, ...remoteGate.getAppPairingStatus(id) });
        return;
      }

      if (req.method === 'POST' && pathname === '/api/app-pair/cancel') {
        const { pairingId } = await readJsonBody(req);
        remoteGate.cancelAppPairing(pairingId);
        sendJson(res, 200, { ok: true });
        return;
      }

      if (req.method === 'GET' && pathname === '/api/app-pair/probe') {
        sendJson(res, 200, { ok: true, ...remoteGate.probeAppPairing(req) });
        return;
      }

      if (req.method === 'POST' && pathname === '/api/app-pair/claim') {
        try {
          const body = await readJsonBody(req);
          const claimed = await remoteGate.claimAppPairing(req, body);
          let fallbackAuth = null;
          if (body.completeOnServer) {
            const ex = await jellyfin.exchangeQuickConnectSecret({
              secret: claimed.quickConnectSecret,
              appName: body.appName,
              deviceName: body.deviceName,
              deviceId: body.deviceId,
              appVersion: body.appVersion,
            });
            if (ex?.AccessToken) {
              remoteGate.confirmPairedAppToken({
                pairId: claimed.pairId,
                finalizeToken: claimed.finalizeToken,
                jfAccessToken: ex.AccessToken,
                deviceId: body.deviceId,
              });
              fallbackAuth = {
                accessToken: ex.AccessToken,
                userId: ex.User?.Id || claimed.userId,
                serverId: ex.ServerId || claimed.serverId,
              };
            }
          }
          const payloadStr = JSON.stringify({
            ok: true,
            pairId: claimed.pairId,
            finalizeToken: claimed.finalizeToken,
            quickConnectSecret: claimed.quickConnectSecret,
            fallbackAuth,
            serverId: claimed.serverId,
            userId: claimed.userId,
            userName: claimed.userName,
          });
          res.writeHead(200, {
            'Content-Type': 'application/json; charset=utf-8',
            'Set-Cookie': [claimed.cookieHeader],
            'Cache-Control': 'no-store',
          });
          res.end(payloadStr);
        } catch (err) {
          sendJson(res, err.statusCode || 400, { error: err.message || 'No se pudo vincular la app.' });
        }
        return;
      }

      if (req.method === 'POST' && pathname === '/api/app-pair/confirm-token') {
        const body = await readJsonBody(req);
        const out = remoteGate.confirmPairedAppToken(body);
        sendJson(res, 200, out);
        return;
      }

      if (req.method === 'DELETE' && pathname.startsWith('/api/app-pair/devices/')) {
        const pairId = decodeURIComponent(pathname.split('/').pop() || '');
        const token = String(req.headers['x-jellyfin-token'] || url.searchParams.get('token') || '').trim();
        const userHint = url.searchParams.get('userId') || '';
        const verified = await jellyfin.verifyUserToken(token, userHint);
        if (!verified.ok) {
          sendJson(res, 401, { error: 'No autorizado.' });
          return;
        }
        const removed = db.deletePairedApp(pairId, verified.isAdmin ? null : verified.userId);
        logger.user('app_pair.revoked', `Dispositivo App desvinculado (${pairId}) por ${verified.userName}`, {
          pairId,
          byUser: verified.userName,
        });
        sendJson(res, 200, { ok: true, removed });
        return;
      }

      // 12. Registro de clics/errores de interfaz y consulta completa de logs
      if (req.method === 'POST' && pathname === '/api/logs/ui') {
        const body = await readJsonBody(req);
        const incomingLvl = String(body.level || 'USER').toUpperCase();
        logger.log(
          incomingLvl === 'INFO' ? 'USER' : incomingLvl,
          'UI',
          body.action || 'ui.event',
          body.message || '',
          body.context || null
        );
        sendJson(res, 200, { ok: true });
        return;
      }

      if (req.method === 'GET' && pathname === '/api/logs') {
        if (!(await ensureAdminRequest(req, res, url))) return;
        const limit = Number(url.searchParams.get('limit') || '300');
        const level = url.searchParams.get('level') || null;
        const source = url.searchParams.get('source') || null;
        const search = url.searchParams.get('q') || null;
        const logs = db.queryEventLogs({ limit, level, source, search });
        sendJson(res, 200, {
          ok: true,
          logFilePath: logger.logFilePath,
          count: logs.length,
          logs,
        });
        return;
      }

      if (req.method === 'GET' && pathname === '/api/logs/raw') {
        if (!(await ensureAdminRequest(req, res, url))) return;
        const lines = Number(url.searchParams.get('lines') || '500');
        const text = logger.readTailLines(lines);
        res.writeHead(200, {
          'Content-Type': 'text/plain; charset=utf-8',
          'Access-Control-Allow-Origin': '*',
          'Cache-Control': 'no-store',
        });
        res.end(text);
        return;
      }

      // Si la petición autorizada viene por dominio/proxy unificado y no es /api/* ni /ui/*, enrutar en streaming a Jellyfin (:8096)
      if (!pathname.startsWith('/api/') && !pathname.startsWith('/ui/')) {
        if (isExternal) {
          if (req.method === 'GET' && pathname.toLowerCase() === '/system/info/public') {
            const pubInfo = await jellyfin.getPublicServerInfo();
            const proto =
              String(req.headers['x-forwarded-proto'] || '').split(',')[0].trim().toLowerCase() ||
              (req.headers['cf-ray'] ? 'https' : 'http');
            sendJson(res, 200, {
              ...pubInfo,
              LocalAddress: `${proto}://${req.headers.host}`,
            });
            return;
          }
          if (req.method === 'POST' && PLAYBACK_INFO.test(pathname)) {
            const webClient = /Client="Jellyfin(?:%20| )Web"/i.test(`${req.headers.authorization || ''} ${req.headers['x-emby-authorization'] || ''}`);
            const transform = webClient ? await webSubtitleTransform(req, url) : undefined;
            await proxyPlaybackInfoToJellyfin(req, res, getConfig().jellyfinUrl, pathname, transform);
            return;
          }
          proxyHttpToJellyfin(req, res, getConfig().jellyfinUrl);
          return;
        }
      }

      sendJson(res, 404, { error: `Ruta no encontrada: ${pathname}` });
    } catch (err) {
      logger.error('API', `${req.method} ${pathname}`, err.message || 'Error interno en SebiTV', {
        method: req.method,
        pathname,
        stack: err.stack,
      });
      sendJson(res, 500, { error: err.message || 'Error interno en SebiTV' });
    }
  });

  attachJellyfinWebSocketProxy(server, getConfig, remoteGate);

  return { server, db, engine, getConfig };
}

// Arranque directo si se invoca `node src/server.js`
if (import.meta.url === `file://${process.argv[1].replace(/\\/g, '/')}` || process.argv[1]?.endsWith('server.js')) {
  const { server, engine, getConfig } = createSebiApp();
  const cfg = getConfig();
  server.listen(cfg.port, '0.0.0.0', () => {
    console.log(`[SebiTV] Motor escuchando en http://0.0.0.0:${cfg.port}`);
    engine.start();
  });
}
