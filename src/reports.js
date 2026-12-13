import { SebiDatabase } from './db.js';
import { getPreferences } from './preferences.js';

export const REPORTS_API = '/api/reports';
export const REPORT_REASONS = {
  playback: 'No se reproduce o se corta',
  audio: 'El audio no está en el idioma seleccionado',
  subtitles: 'Faltan subtítulos o son incorrectos',
  download: 'La descarga falla o se queda atascada',
  content: 'Se ha descargado contenido equivocado',
  other: 'Otros',
};

const MAX_IMAGE_BYTES = 750 * 1024;
const MAX_BODY_BYTES = 1050 * 1024;
const UUID = /^(?:[a-f0-9]{32}|[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12})$/i;
const HOUR = 60 * 60 * 1000;
const validId = (id) => Number.isSafeInteger(id) && id > 0;
const cleanText = (value, limit) => typeof value === 'string' ? value.trim().slice(0, limit) : '';

function decodeScreenshot(data) {
  if (typeof data !== 'string' || !/^data:image\/jpeg;base64,[a-z0-9+/]+={0,2}$/i.test(data)) return null;
  const image = Buffer.from(data.slice(data.indexOf(',') + 1), 'base64');
  if (image.length < 5 || image.length > MAX_IMAGE_BYTES || image[0] !== 255 || image[1] !== 216 || image[2] !== 255 ||
      image.at(-2) !== 255 || image.at(-1) !== 217) return null;
  return image;
}

async function readReportBody(req) {
  const chunks = [];
  let bytes = 0;
  // Keep the connection available for the 413 response if the limit is exceeded.
  for await (const chunk of req.iterator({ destroyOnReturn: false })) {
    bytes += chunk.length;
    if (bytes > MAX_BODY_BYTES) {
      req.resume();
      return { status: 413, error: 'El reporte supera el tamaño permitido.' };
    }
    chunks.push(chunk);
  }
  try {
    const body = JSON.parse(Buffer.concat(chunks).toString('utf8'));
    if (body && typeof body === 'object' && !Array.isArray(body)) return { body };
  } catch {
    // Responder igual si el JSON está vacío o mal formado.
  }
  return { status: 400, error: 'El reporte no tiene un formato válido.' };
}

async function reportTarget(body, db, jellyfin, token, userId) {
  if (body.jellyfinId != null) {
    if (typeof body.jellyfinId !== 'string' || !UUID.test(body.jellyfinId)) return null;
    const jf = await jellyfin.getUserItemDetails(body.jellyfinId, token, userId);
    if (!jf || !['Movie', 'Series', 'Season', 'Episode'].includes(jf.Type)) return null;
    const mediaType = jf.Type === 'Movie' ? 'movie' : 'tv';
    const tmdbId = Number(jf.ProviderIds?.Tmdb || 0) || null;
    const parent = jf.SeriesId && UUID.test(jf.SeriesId)
      ? await jellyfin.getUserItemDetails(jf.SeriesId, token, userId) : null;
    const catalogTmdb = jf.Type === 'Episode' || jf.Type === 'Season' ? parent?.ProviderIds?.Tmdb : tmdbId;
    let item = catalogTmdb ? db.getCatalogItemByTmdb(Number(catalogTmdb), mediaType) : null;
    if (!item && (parent?.Path || jf.Path)) {
      const parts = (parent?.Path || jf.Path).replace(/\\/g, '/').split('/').filter(Boolean);
      for (const folder of parts.reverse()) {
        const candidate = db.getCatalogItemByFolderName(folder);
        if (candidate?.media_type === mediaType &&
            candidate.folder_path.replace(/\\/g, '/').split('/').at(-1) === folder) {
          item = candidate;
          break;
        }
      }
    }
    const seasonNumber = jf.Type === 'Season' ? jf.IndexNumber ?? null
      : jf.Type === 'Episode' ? jf.ParentIndexNumber ?? null : null;
    const episodeNumber = jf.Type === 'Episode' ? jf.IndexNumber ?? null : null;
    const ep = item && jf.Type === 'Episode' ? db.getEpisodeByCoords(item.id, seasonNumber, episodeNumber) : null;
    return {
      title: (jf.SeriesName || jf.Name || 'Contenido de Jellyfin'),
      mediaType, isAnime: Boolean(item?.is_anime), itemId: jf.Type === 'Episode' && !ep ? null : item?.id ?? null,
      tmdbId: item?.tmdb_id ?? tmdbId, episodeId: ep?.id ?? null, seasonNumber, episodeNumber,
      episodeTitle: jf.Type === 'Episode' ? jf.Name : null, jellyfinId: body.jellyfinId,
      status: ep?.status ?? item?.status ?? null,
      statusMessage: ep?.status_message ?? item?.status_message ?? null,
    };
  }

  if (!validId(body.itemId) || (body.episodeId != null && !validId(body.episodeId))) return null;
  const item = db.getCatalogItemById(body.itemId);
  const episode = body.episodeId == null ? null : db.getEpisodeById(body.episodeId);
  if (!item || (body.episodeId != null && (!episode || episode.item_id !== item.id))) return null;
  const content = episode ?? item;
  return {
    title: item.title, mediaType: item.media_type, isAnime: Boolean(item.is_anime),
    itemId: item.id, tmdbId: item.tmdb_id, episodeId: episode?.id ?? null,
    seasonNumber: episode?.season_number ?? null, episodeNumber: episode?.episode_number ?? null,
    episodeTitle: episode?.title ?? null, jellyfinId: (episode ? episode.jellyfin_episode_id : item.jellyfin_id) ?? null,
    status: content.status, statusMessage: content.status_message,
  };
}

async function submitReport(req, res, { db, jellyfin, sendJson }, token, auth) {
  const { body, status, error } = await readReportBody(req);
  if (!body) return sendJson(res, status, { error });
  if (typeof body.reason !== 'string' || !Object.hasOwn(REPORT_REASONS, body.reason)) {
    return sendJson(res, 400, { error: 'Selecciona un motivo para el reporte.' });
  }
  if (typeof body.submissionId !== 'string' || !UUID.test(body.submissionId)) {
    return sendJson(res, 400, { error: 'Falta el identificador de envío.' });
  }

  const userId = SebiDatabase.normalizeUserId(auth.userId);
  const duplicate = () => db.getReportSubmission(userId, body.submissionId);
  const existing = duplicate();
  if (existing) return sendJson(res, 200, { ok: true, id: existing.id });
  const screenshot = body.screenshot == null ? null : decodeScreenshot(body.screenshot);
  if (body.screenshot != null && !screenshot) {
    return sendJson(res, 400, { error: 'La captura debe ser una imagen JPEG de hasta 750 KB.' });
  }
  const target = await reportTarget(body, db, jellyfin, token, auth.userId);
  if (!target) return sendJson(res, 404, { error: 'No se encuentra el contenido del reporte.' });

  const retried = duplicate();
  if (retried) return sendJson(res, 200, { ok: true, id: retried.id });
  const now = Date.now();
  if (db.countUserReportsSince(userId, new Date(now - HOUR).toISOString()) >= 8) {
    return sendJson(res, 429, { error: 'Has enviado varios reportes seguidos. Vuelve a intentarlo más tarde.' });
  }
  const logs = db.queryReportLogs({ ...target, userId, since: new Date(now - 24 * HOUR).toISOString() }).map((event) => {
    const { context_json, ...entry } = event;
    return { ...entry, message: cleanText(entry.message, 1500), context: cleanText(context_json, 2200) };
  });
  const { audioPrimary, audioSecondary, subPrimary, subSecondary, videoQuality } =
    getPreferences(db, userId)[target.isAnime ? 'anime' : 'regular'];
  const result = db.createReport({
    userId, userName: auth.userName, submissionId: body.submissionId, createdAt: new Date(now).toISOString(),
    reason: body.reason, title: target.title, screenshot,
    data: {
      target, logs, reasonLabel: REPORT_REASONS[body.reason],
      preferences: { audioPrimary, audioSecondary, subPrimary, subSecondary, videoQuality },
      otherReason: body.reason === 'other' ? cleanText(body.otherReason, 160) : '',
      details: cleanText(body.details, 1500),
      view: ['catalog', 'downloads', 'details', 'player'].includes(body.view) ? body.view : '',
      clientError: cleanText(body.clientError, 400),
    },
  });
  return sendJson(res, 201, { ok: true, id: Number(result.lastInsertRowid) });
}

export async function handleReports(req, res, url, services) {
  const { db, jellyfin, sendJson } = services;
  const token = req.headers['x-jellyfin-token'];
  const auth = await jellyfin.verifyUserToken(token);
  const root = url.pathname === REPORTS_API;
  if (root && req.method === 'POST') {
    if (!auth.ok) return sendJson(res, 401, { error: 'Inicia sesión en Jellyfin para enviar un reporte.' });
    return submitReport(req, res, services, token, auth);
  }

  if (!auth.ok || auth.isAdmin !== true) {
    return sendJson(res, 403, { error: 'Esta función es exclusiva de administradores de Jellyfin.' });
  }
  if (req.method === 'GET') {
    if (url.pathname === `${REPORTS_API}/count`) return sendJson(res, 200, { pending: db.countPendingReports() });
    if (root) {
      const before = Number(url.searchParams.get('before'));
      const rows = db.listReports({ before: validId(before) ? before : Number.MAX_SAFE_INTEGER, pending: url.searchParams.has('pending') });
      const reports = rows.slice(0, 25);
      return sendJson(res, 200, {
        reasons: REPORT_REASONS, reports, pending: db.countPendingReports(),
        nextBefore: rows.length > 25 ? reports.at(-1).id : null,
      });
    }
  }

  const match = /^\/api\/reports\/(\d+)(?:\/(screenshot|resolve))?$/.exec(url.pathname);
  const id = Number(match?.[1]);
  const operation = match?.[2];
  if (validId(id)) {
    if (req.method === 'GET' && operation === 'screenshot') {
      const screenshot = db.getReportScreenshot(id);
      if (screenshot) {
        res.writeHead(200, {
          'Content-Type': 'image/jpeg', 'Content-Length': screenshot.length, 'Cache-Control': 'no-store',
          'X-Content-Type-Options': 'nosniff', 'Access-Control-Allow-Origin': '*',
        });
        return res.end(screenshot);
      }
    } else if (req.method === 'GET' && !operation) {
      const result = db.getReport(id);
      if (result) return sendJson(res, 200, result);
    } else if (req.method === 'POST' && operation === 'resolve') {
      const result = db.resolveReport(id, auth.userName, new Date().toISOString());
      if (result) return sendJson(res, 200, { ...result, pending: db.countPendingReports() });
    }
  }
  return sendJson(res, 404, { error: 'No se encuentra el reporte solicitado.' });
}
