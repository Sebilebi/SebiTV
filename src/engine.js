import fs from 'node:fs';
import path from 'node:path';
import { logger } from './logger.js';
import {
  sanitizeFileName,
  writeTvShowSkeleton,
  writeMovieNfo,
  probeMediaStreams,
  assertValidProbedVideo,
  preparePlayableVideoFile,
  validateMovieDuration,
  evaluateMediaStreams,
  applyMkvTrackDefaults,
  ensureUniformAnimeSubtitles,
  isUniformSubtitle,
  linkUniformSubtitle,
  findLocalEpisodeSpanishSubtitle,
  fetchExternalSpanishSubtitle,
  hardlinkOrCopy,
} from './media.js';
import {
  scoreAndFilterCandidates,
  selectEpisodeFileFromTorrent,
  selectMovieFileFromTorrent,
  cleanSearchQueryTitle,
  resolveBroadcastEpisodeCoords,
} from './scorer.js';
import { getPreferences, summarizeProfileRule, inspectReleaseLanguages } from './preferences.js';
import { mergeMagnetTrackers } from './indexers.js';
import { SebiDatabase } from './db.js';

function mergeCandidateDuplicate(kept, dup) {
  if (!kept || !dup) return;
  if (dup.magnet && kept.magnet && dup.magnet !== kept.magnet) {
    kept.magnet = mergeMagnetTrackers(kept.magnet, dup.magnet);
  } else if (!kept.magnet && dup.magnet) {
    kept.magnet = dup.magnet;
  }
  if (!kept.torrentUrl && dup.torrentUrl) {
    kept.torrentUrl = dup.torrentUrl;
  }
  if (!Number.isInteger(kept.hintFileIndex) && Number.isInteger(dup.hintFileIndex)) {
    kept.hintFileIndex = dup.hintFileIndex;
  }
  if ((dup.seeders || 0) > (kept.seeders || 0)) {
    kept.seeders = dup.seeders;
  }
}

/**
 * Propaga metadatos MediaInfo verificados (🔊🌐 audio / 💬🌐 subtítulos de Meteor o NekoBT)
 * a cualquier otro candidato con el mismo `infoHash` ANTES de puntuar y filtrar, evitando que
 * banderas de subtítulos ruidosas de Torrentio/EXT se cuelen como doblaje cuando otro proveedor
 * ya verificó las pistas reales del archivo.
 */
function propagateProbedMediaInfo(candidates = []) {
  if (!Array.isArray(candidates) || candidates.length === 0) return candidates;
  const byHashIdx = new Map();
  const byHash = new Map();

  for (const c of candidates) {
    const h = c?.infoHash ? String(c.infoHash).toLowerCase() : null;
    if (!h || !c?.title) continue;
    const mAudio = String(c.title).match(/🔊🌐\s*([^|\n]+)/);
    if (!mAudio) continue;
    const mSub = String(c.title).match(/💬🌐\s*([^|\n]+)/);
    const info = {
      audio: mAudio[1].trim(),
      subs: mSub ? mSub[1].trim() : '',
    };
    if (Number.isInteger(c.hintFileIndex)) {
      byHashIdx.set(`${h}:${c.hintFileIndex}`, info);
    }
    if (!byHash.has(h)) {
      byHash.set(h, info);
    } else if (byHash.get(h)?.audio !== info.audio) {
      byHash.set(h, null); // Conflicto entre distintos archivos del mismo pack: solo usar coincidencia exacta por fileIdx
    }
  }

  if (byHash.size === 0 && byHashIdx.size === 0) return candidates;

  return candidates.map((c) => {
    const h = c?.infoHash ? String(c.infoHash).toLowerCase() : null;
    if (!h || !c?.title || String(c.title).includes('🔊🌐')) return c;
    const probed =
      (Number.isInteger(c.hintFileIndex) ? byHashIdx.get(`${h}:${c.hintFileIndex}`) : null) || byHash.get(h);
    if (!probed) return c;
    // No sobrescribir trackers españoles verificados (ej. AVI/MKV Dual con pista Castellano sin etiqueta ISO `und`)
    if (!probed.audio.includes('🇪🇸') && inspectReleaseLanguages(c.title).hasVerifiedCastellano) {
      return c;
    }
    const suffix = ` | 🔊🌐 ${probed.audio}${probed.subs ? ` | 💬🌐 ${probed.subs}` : ''}`;
    return { ...c, title: `${c.title}${suffix}` };
  });
}

function pad2(n) {
  return String(n).padStart(2, '0');
}

function englishOrdinal(n) {
  const s = ['th', 'st', 'nd', 'rd'];
  const v = n % 100;
  return `${n}${s[(v - 20) % 10] || s[v] || s[0]}`;
}

function asciiSearchTitle(s = '') {
  return cleanSearchQueryTitle(s)
    .normalize('NFD')
    .replace(/[\u0300-\u036f]/g, '')
    .replace(/[:;!?¿¡,()[\]]+/g, ' ')
    .replace(/\s+/g, ' ')
    .trim();
}

function extractDistinctiveSubtitle(title = '') {
  const clean = cleanSearchQueryTitle(title);
  const parts = clean.split(/\s*(?::|-\s+|–\s+)\s*/);
  if (parts.length < 2) return null;
  const sub = asciiSearchTitle(parts.slice(1).join(' '));
  return sub.length >= 6 && sub.split(' ').length >= 2 ? sub : null;
}

export function isUnreleasedFutureEpisode(ep, nowMs = Date.now()) {
  const raw = String(ep?.air_date || ep?.airDate || '').trim();
  if (!/^\d{4}-\d{2}-\d{2}$/.test(raw)) return false;
  const airMs = Date.parse(`${raw}T00:00:00Z`);
  if (!Number.isFinite(airMs)) return false;
  // Margen de 12 h antes de medianoche UTC (cubre emisión temprana en Japón UTC+9 sin desbloquear 2 días antes)
  return airMs > nowMs + 12 * 3600 * 1000;
}

/**
 * Calcula los índices de la ventana deslizante [idx - behind .. idx + ahead]
 * y cuáles deben pre-descargarse vs borrarse.
 */
export function computeSlidingWindowActions(regularEpisodes, currentEpisodeId, { behind = 1, ahead = 1, isPinnedFn }) {
  const ordered = [...regularEpisodes].sort(
    (a, b) => a.season_number - b.season_number || a.episode_number - b.episode_number
  );
  const idx = ordered.findIndex((e) => e.id === currentEpisodeId);
  if (idx < 0) return { prefetch: [], prune: [], keepIds: new Set() };

  const minKeep = Math.max(0, idx - behind);
  const maxKeep = Math.min(ordered.length - 1, idx + ahead);

  const keepIds = new Set();
  for (let i = minKeep; i <= maxKeep; i++) {
    keepIds.add(ordered[i].id);
  }

  const prefetch = [];
  for (let i = idx + 1; i <= maxKeep; i++) {
    const ep = ordered[i];
    if (ep.status === 'missing' && !isUnreleasedFutureEpisode(ep)) {
      prefetch.push(ep);
    }
  }

  const prune = [];
  for (let i = 0; i < ordered.length; i++) {
    // Borrar los capítulos anteriores a (N - behind), p.ej. cuando vas por el 5 y behind=1, borra 1, 2 y 3
    if (i < minKeep) {
      const ep = ordered[i];
      if (ep.status === 'available' && !isPinnedFn(ep)) {
        prune.push(ep);
      }
    }
  }

  return { prefetch, prune, keepIds };
}

export class SebiEngine {
  constructor({ getConfig, db, catalog, indexers, qbit, jellyfin }) {
    this.getConfig = getConfig;
    this.db = db;
    this.catalog = catalog;
    this.indexers = indexers;
    this.qbit = qbit;
    this.jellyfin = jellyfin;
    this.tickRunning = false;
    this.timer = null;
    this.activeSessionEpisodeIds = new Set();
    this.stalledTracker = new Map();
    this.noAltSlowKeys = new Set();
    this.episodeInitiatingUser = new Map(); // episodeId -> userId
    this.movieInitiatingUser = new Map(); // itemId -> userId
    this.autoRetryCounts = new Map(); // 'ep:id' | 'mov:id' -> number
    this.stateSanitizedOnce = false;
    this.queueDrainRunning = false;
    this.syncActiveRunning = false;
    this.finalizingEpisodeIds = new Set();
    this.finalizingMovieIds = new Set();
    this.qbitNoSeedConfigured = false;
    this.lastCompletedCleanupMs = 0;
    this.hashToExtId = new Map(); // infoHash -> extId/sinsitioId
    this.hashToOriginalHash = new Map(); // active qBit hash (v2 truncado) -> original infoHash v1 de indexadores
  }

  #rememberAliasHash(activeHash, originalHash) {
    const active = activeHash ? String(activeHash).toLowerCase() : null;
    const orig = originalHash ? String(originalHash).toLowerCase() : null;
    if (active && orig && active !== orig) {
      this.hashToOriginalHash.set(active, orig);
    }
  }

  #rememberExtCandidateHash(hash, cand) {
    if (!hash) return;
    const h = String(hash).toLowerCase();
    if (cand?.extId) {
      this.hashToExtId.set(h, `ext:${String(cand.extId).toLowerCase()}`);
    } else if (cand?.sinsitioId) {
      this.hashToExtId.set(h, `sinsitio:${String(cand.sinsitioId).toLowerCase()}`);
    }
  }

  #addRejectedKey(rejectedSet, hash, cand = null) {
    const h = hash ? String(hash).toLowerCase() : null;
    if (h) {
      rejectedSet.add(h);
      const origHash = this.hashToOriginalHash.get(h);
      if (origHash) rejectedSet.add(origHash);
      const provKey = cand?.extId
        ? `ext:${String(cand.extId).toLowerCase()}`
        : cand?.sinsitioId
          ? `sinsitio:${String(cand.sinsitioId).toLowerCase()}`
          : this.hashToExtId.get(h) || (origHash ? this.hashToExtId.get(origHash) : null);
      if (provKey) rejectedSet.add(provKey);
    } else if (cand?.extId) {
      rejectedSet.add(`ext:${String(cand.extId).toLowerCase()}`);
    } else if (cand?.sinsitioId) {
      rejectedSet.add(`sinsitio:${String(cand.sinsitioId).toLowerCase()}`);
    }
  }

  #extraRejectedForHash(hash) {
    const h = hash ? String(hash).toLowerCase() : null;
    if (!h) return [];
    const out = [h];
    const origHash = this.hashToOriginalHash.get(h);
    if (origHash && origHash !== h) out.push(origHash);
    const provKey = this.hashToExtId.get(h) || (origHash ? this.hashToExtId.get(origHash) : null);
    if (provKey) out.push(provKey);
    return out;
  }

  start() {
    if (this.timer) return;
    const run = async () => {
      if (this.tickRunning) return;
      this.tickRunning = true;
      try {
        await this.tick();
      } catch (err) {
        console.error('[SebiTV Engine] Error en ciclo periódico:', err.message);
      } finally {
        this.tickRunning = false;
      }
    };
    run();
    this.timer = setInterval(run, this.getConfig().pollIntervalSeconds * 1000);
  }

  stop() {
    if (this.timer) {
      clearInterval(this.timer);
      this.timer = null;
    }
  }

  async tick() {
    if (!this.stateSanitizedOnce) {
      this.stateSanitizedOnce = true;
      try {
        this.db.db
          .prepare("UPDATE episodes SET status = 'queued', status_message = 'En cola' WHERE status = 'searching'")
          .run();
        this.db.db
          .prepare("UPDATE episodes SET status_message = NULL WHERE status = 'missing' AND status_message LIKE 'Descargando%'")
          .run();
        this.db.db
          .prepare(
            "UPDATE episodes SET status = 'missing', status_message = NULL WHERE status = 'error' AND air_date > date('now', '+1 day')"
          )
          .run();
      } catch {
        // ignore sqlite cleanup errors
      }
    }
    await this.#migrateLegacySharedLibraryIfNeeded();
    await this.jellyfin.ensureBootstrap();
    await this.#ensureQbitNoSeedPreferences();
    this.#drainQueuedEpisodes();
    await this.syncActiveDownloads();
    await this.cleanupCompletedQbitTorrents();
    await this.enforceSlidingWindowFromSessions();
    await this.cleanupExpiredMovies();
    await this.#backfillUniformAnimeSubtitles();
    await this.#backfillMkvIetfSpanishAudio();
  }

  async #ensureQbitNoSeedPreferences() {
    if (this.qbitNoSeedConfigured || typeof this.qbit?.setPreferences !== 'function') return;
    try {
      await this.qbit.setPreferences({
        max_ratio_enabled: true,
        max_ratio: 0,
        max_ratio_act: 0,
        max_seeding_time_enabled: true,
        max_seeding_time: 0,
      });
      this.qbitNoSeedConfigured = true;
    } catch {
      // Reintentar en el próximo ciclo si qBittorrent aún está arrancando
    }
  }

  #clearCompletedHashRefs(hash) {
    if (!hash) return;
    this.db.db
      .prepare(
        `UPDATE episodes SET torrent_hash = NULL, torrent_file_index = NULL, torrent_is_pack = 0
         WHERE LOWER(torrent_hash) = LOWER(?) AND status NOT IN ('downloading', 'processing', 'paused')`
      )
      .run(hash);
    this.db.db
      .prepare(
        `UPDATE catalog_items SET torrent_hash = NULL, torrent_file_index = NULL
         WHERE media_type = 'movie' AND LOWER(torrent_hash) = LOWER(?) AND status NOT IN ('downloading', 'processing', 'paused')`
      )
      .run(hash);
  }

  async #cleanupCompletedTorrentHash(
    hash,
    torrentFiles = [],
    { excludeEpisodeId = -1, excludeMovieId = -1, itemId = null, seasonNumber = null, isPack = false } = {}
  ) {
    if (!hash) return false;
    const activeEpOthers = this.db.countOtherActiveDownloadsUsingHash(hash, excludeEpisodeId);
    const activeMovOthers = this.db.countOtherActiveMovieDownloadsUsingHash(hash, excludeMovieId);
    if (activeEpOthers > 0 || activeMovOthers > 0) return false;

    // En packs de temporada con más episodios en cola de la misma temporada, mantener el torrent hasta terminar la cola
    if (isPack && itemId !== null && seasonNumber !== null && this.db.hasQueuedEpisodeInSeason(itemId, seasonNumber)) {
      return false;
    }

    const files =
      torrentFiles && torrentFiles.length > 0
        ? torrentFiles
        : typeof this.qbit?.getTorrentFiles === 'function'
          ? await this.qbit.getTorrentFiles(hash).catch(() => [])
          : [];

    this.#clearCompletedHashRefs(hash);
    if (typeof this.qbit?.deleteTorrent === 'function') {
      await this.qbit.deleteTorrent(hash, true).catch(() => {});
    }
    this.#purgeDownloadFiles(
      files.map((f) => f.name),
      hash
    );
    logger.info(
      'QBIT',
      'torrent.removed_on_complete',
      `Torrent eliminado de qBittorrent al completar descarga (sin semilla): ${hash}`,
      { hash }
    );
    return true;
  }

  async cleanupCompletedQbitTorrents({ force = false } = {}) {
    if (typeof this.qbit?.getTorrents !== 'function') return 0;
    const now = Date.now();
    if (!force && now - this.lastCompletedCleanupMs < 20_000) return 0;
    this.lastCompletedCleanupMs = now;

    let torrents = [];
    try {
      torrents = await this.qbit.getTorrents();
    } catch {
      return 0;
    }
    if (!Array.isArray(torrents) || torrents.length === 0) return 0;

    const activeHashes = new Set();
    for (const ep of this.db.getActiveEpisodeDownloads()) {
      if (ep.torrent_hash && ['searching', 'downloading', 'processing', 'paused'].includes(ep.status)) {
        activeHashes.add(ep.torrent_hash.toLowerCase());
      }
    }
    for (const mov of this.db.getActiveMovieDownloads()) {
      if (mov.torrent_hash && ['searching', 'downloading', 'processing', 'paused'].includes(mov.status)) {
        activeHashes.add(mov.torrent_hash.toLowerCase());
      }
    }
    const queuedPackRows = this.db.db
      .prepare(
        `SELECT DISTINCT LOWER(e1.torrent_hash) AS h
         FROM episodes e1
         WHERE e1.torrent_is_pack = 1 AND e1.torrent_hash IS NOT NULL
           AND EXISTS (
             SELECT 1 FROM episodes e2
             WHERE e2.item_id = e1.item_id AND e2.season_number = e1.season_number AND e2.status = 'queued'
           )`
      )
      .all();
    for (const r of queuedPackRows) {
      if (r.h) activeHashes.add(r.h);
    }

    const COMPLETED_STATES = new Set(['uploading', 'stalledUP', 'queuedUP', 'pausedUP', 'stoppedUP', 'forcedUP']);
    const ACTIVE_DL_STATES = new Set(['downloading', 'metaDL', 'allocating', 'checkingDL', 'moving', 'forcedDL']);
    let removed = 0;

    for (const tor of torrents) {
      const hash = String(tor.hash || '').toLowerCase();
      const v1Hash = String(tor.infohash_v1 || '').toLowerCase();
      if (!hash || activeHashes.has(hash) || (v1Hash && activeHashes.has(v1Hash))) continue;
      if (String(tor.category || '').toLowerCase() !== 'sebitv') continue;
      const isFinished =
        COMPLETED_STATES.has(tor.state) || (Number(tor.progress || 0) >= 1 && !ACTIVE_DL_STATES.has(tor.state));
      if (!isFinished) continue;

      const files =
        typeof this.qbit?.getTorrentFiles === 'function'
          ? await this.qbit.getTorrentFiles(hash).catch(() => [])
          : [];
      this.#clearCompletedHashRefs(hash);
      if (typeof this.qbit?.deleteTorrent === 'function') {
        await this.qbit.deleteTorrent(hash, true).catch(() => {});
      }
      this.#purgeDownloadFiles(
        files.map((f) => f.name),
        hash
      );
      removed++;
      logger.info(
        'QBIT',
        'torrent.cleanup_completed',
        `Torrent completado eliminado de qBittorrent (sin semilla): "${tor.name || hash}"`,
        { hash, state: tor.state, progress: tor.progress }
      );
    }
    return removed;
  }

  #categorySubfolder(itemOrDetails) {
    const mediaType = itemOrDetails.media_type || itemOrDetails.mediaType;
    const isAnime = Boolean(itemOrDetails.is_anime ?? itemOrDetails.isAnime);
    if (mediaType === 'movie') return 'movies';
    return isAnime ? 'anime' : 'series';
  }

  #computeFolderPath(details) {
    const cfg = this.getConfig();
    const safeTitle = sanitizeFileName(details.title);
    const folderLabel = details.year ? `${safeTitle} (${details.year})` : safeTitle;
    return path.join(cfg.mediaRoot, '_pool', this.#categorySubfolder(details), folderLabel);
  }

  getUserItemFolderPath(userId, item) {
    const uid = SebiDatabase.normalizeUserId(userId);
    if (uid === 'default') return item.folder_path;
    const cfg = this.getConfig();
    const folderLabel = path.basename(item.folder_path);
    return path.join(cfg.mediaRoot, 'users', uid, this.#categorySubfolder(item), folderLabel);
  }

  getUserMovieFilePath(userId, item) {
    if (!item?.file_path) return null;
    const uid = SebiDatabase.normalizeUserId(userId);
    if (uid === 'default') return item.file_path;
    return path.join(this.getUserItemFolderPath(uid, item), path.basename(item.file_path));
  }

  getUserEpisodeFilePath(userId, item, ep) {
    if (!ep?.file_path) return null;
    const uid = SebiDatabase.normalizeUserId(userId);
    if (uid === 'default') return ep.file_path;
    const seasonFolder = ep.season_number === 0 ? 'Season 00' : `Season ${pad2(ep.season_number)}`;
    return path.join(this.getUserItemFolderPath(uid, item), seasonFolder, path.basename(ep.file_path));
  }

  #linkSidecarFiles(srcVideoPath, destVideoPath, userId) {
    const poolDir = path.dirname(srcVideoPath);
    const videoName = path.basename(srcVideoPath);
    const basePrefix = path.basename(srcVideoPath, path.extname(srcVideoPath));
    if (!fs.existsSync(poolDir)) return;
    for (const f of fs.readdirSync(poolDir)) {
      if (f !== videoName && f.startsWith(`${basePrefix}.`) && /\.(srt|ass|ssa|vtt|sub|idx)$/i.test(f)) {
        const source = path.join(poolDir, f);
        const destDir = path.dirname(destVideoPath);
        const dest = path.join(destDir, f);
        if (isUniformSubtitle(f, basePrefix)) {
          linkUniformSubtitle(source, dest, getPreferences(this.db, userId).subtitleAppearance);
        } else {
          hardlinkOrCopy(source, dest);
        }
        // Retire the old linked default only after the preserved original is linked.
        if (f === `${basePrefix}.Original.es${path.extname(f)}`) {
          const oldDefault = path.join(destDir, `${basePrefix}.es.default${path.extname(f)}`);
          if (fs.existsSync(oldDefault) && fs.readFileSync(oldDefault).equals(fs.readFileSync(source))) {
            fs.unlinkSync(oldDefault);
          }
        }
      }
    }
  }

  applySubtitleAppearanceForUser(userId) {
    const uid = SebiDatabase.normalizeUserId(userId);
    if (uid === 'default') return;
    const appearance = getPreferences(this.db, uid).subtitleAppearance;
    const update = (poolVideo, userVideo) => {
      if (!userVideo || !fs.existsSync(userVideo) || !fs.existsSync(poolVideo)) return;
      const { dir, name } = path.parse(poolVideo);
      for (const file of fs.readdirSync(dir).filter((entry) => isUniformSubtitle(entry, name))) {
        linkUniformSubtitle(path.join(dir, file), path.join(path.dirname(userVideo), file), appearance);
      }
    };

    for (const { user_id, item_id } of this.db.listAllLinkedUserItems()) {
      if (user_id !== uid) continue;
      const item = this.db.getCatalogItemById(item_id);
      if (item?.is_anime && item.media_type === 'movie') update(item.file_path, this.getUserMovieFilePath(uid, item));
    }
    for (const { user_id, episode_id, item_id } of this.db.listAllLinkedUserEpisodes()) {
      if (user_id !== uid) continue;
      const item = this.db.getCatalogItemById(item_id);
      const ep = this.db.getEpisodeById(episode_id);
      if (item?.is_anime && ep) update(ep.file_path, this.getUserEpisodeFilePath(uid, item, ep));
    }
  }

  async #ensureAnimeSubtitle(videoPath, selection) {
    try {
      return await ensureUniformAnimeSubtitles(videoPath, selection);
    } catch (err) {
      logger.warn('MEDIA', 'anime.uniform_subtitle_failed', `No se pudo preparar el subtítulo de estilo uniforme: ${path.basename(videoPath)}`, { code: err.code });
      return null;
    }
  }

  async #backfillUniformAnimeSubtitles() {
    if (this.db.getSetting('uniformAnimeSubtitlesV1')) return;
    let updated = 0;
    const episodes = this.db.listAvailableEpisodes().map((ep) => ({
      ep,
      item: this.db.getCatalogItemById(ep.item_id),
    }));
    const movies = this.db.listAvailableMovies().map((item) => ({ item, ep: null }));
    const episodeLinks = this.db.listAllLinkedUserEpisodes();
    for (const { item, ep } of [...episodes, ...movies]) {
      const { file_path: videoPath } = ep || item;
      if (!item?.is_anime || !videoPath || !fs.existsSync(videoPath)) continue;
      if (!(await this.#ensureAnimeSubtitle(videoPath))) continue;
      const linked = ep ? episodeLinks.filter((entry) => entry.episode_id === ep.id) : this.db.listUserLinkedMovies(item.id);
      for (const { user_id: uid } of linked) {
        const dest = ep ? this.getUserEpisodeFilePath(uid, item, ep) : this.getUserMovieFilePath(uid, item);
        if (fs.existsSync(videoPath) && fs.existsSync(dest)) this.#linkSidecarFiles(videoPath, dest, uid);
      }
      updated++;
    }
    if (updated) await this.jellyfin.refreshLibraries();
    this.db.setSetting('uniformAnimeSubtitlesV1', '1');
    logger.info('MEDIA', 'anime.uniform_subtitle_backfill', `Pistas de estilo uniforme verificadas en la biblioteca de anime: ${updated}`);
  }

  async #backfillMkvIetfSpanishAudio() {
    if (this.db.getSetting('mkvIetfAudioFixedV1')) return;
    let repaired = 0;
    const movies = this.db.listAvailableMovies().map((item) => ({ item, ep: null }));
    const episodes = this.db.listAvailableEpisodes().map((ep) => ({
      ep,
      item: this.db.getCatalogItemById(ep.item_id),
    }));

    for (const { item, ep } of [...movies, ...episodes]) {
      const videoPath = ep ? ep.file_path : item?.file_path;
      if (!item || !videoPath || !videoPath.toLowerCase().endsWith('.mkv') || !fs.existsSync(videoPath)) continue;
      let streams;
      try {
        streams = await probeMediaStreams(videoPath);
      } catch {
        continue;
      }
      const audioStreams = streams.filter((s) => s.codec_type === 'audio');
      const spaAudioCount = audioStreams.filter((s) => {
        const l = String(s.tags?.language || '').toLowerCase().trim();
        const ietf = String(s.tags?.language_ietf || '').toLowerCase().trim();
        return l === 'spa' || l === 'es' || l.startsWith('es-') || ietf === 'es' || ietf.startsWith('es-');
      }).length;
      if (spaAudioCount < 2) continue;

      const linkedUsers = ep
        ? this.db.listAllLinkedUserEpisodes().filter((e) => e.episode_id === ep.id).map((e) => e.user_id)
        : this.db.listUserLinkedMovies(item.id).map((e) => e.user_id);
      const profKey = item.is_anime ? 'anime' : 'regular';
      const userPrefs = linkedUsers.map((uid) => getPreferences(this.db, uid)?.[profKey]).filter(Boolean);
      if (userPrefs.some((p) => p.audioPrimary === 'es-419')) continue;
      if (userPrefs.length > 0 && !userPrefs.some((p) => p.audioPrimary === 'es-ES')) continue;

      const samplePrefs = linkedUsers[0] ? getPreferences(this.db, linkedUsers[0]) : getPreferences(this.db);
      const evalResult = evaluateMediaStreams(streams, {
        isAnime: Boolean(item.is_anime),
        preferences: samplePrefs,
        manualOverride: false,
        fileName: path.basename(videoPath),
      });
      const detectedAudioTracks = audioStreams.map((s, idx) => ({
        num: idx + 1,
        lang: s.tags?.language || '',
        langIetf: s.tags?.language_ietf || '',
        title: s.tags?.title || '',
        default: Boolean(s.disposition?.default),
      }));

      if (!evalResult.valid) {
        logger.warn(
          'MEDIA',
          'media.ietf_audio_ambiguous',
          `MKV existente con múltiples pistas "spa" sin diferenciar Castellano/Latino: ${path.basename(videoPath)}`,
          { itemId: item.id, episodeId: ep?.id || null, videoPath, reason: evalResult.reason, detectedAudioTracks }
        );
        continue;
      }

      const curDefaultIdx = audioStreams.findIndex((s) => s.disposition?.default);
      const needsDefaultFix = curDefaultIdx + 1 !== evalResult.preferredAudioTrackNumber;
      const needsNameFix = Boolean(evalResult.trackNameUpdates && Object.keys(evalResult.trackNameUpdates).length > 0);
      if (!needsDefaultFix && !needsNameFix) continue;

      await applyMkvTrackDefaults(videoPath, evalResult);
      for (const uid of linkedUsers) {
        const dest = ep ? this.getUserEpisodeFilePath(uid, item, ep) : this.getUserMovieFilePath(uid, item);
        if (dest && fs.existsSync(dest)) {
          await this.jellyfin.notifyMediaUpdated(dest, 'Modified').catch(() => {});
        }
      }
      repaired++;
      logger.success(
        'MEDIA',
        'media.ietf_audio_repaired',
        `Pista Castellano corregida mediante LanguageIETF en "${item.title}": pista audio #${evalResult.preferredAudioTrackNumber}`,
        {
          itemId: item.id,
          episodeId: ep?.id || null,
          videoPath,
          preferredAudioTrackNumber: evalResult.preferredAudioTrackNumber,
          trackNameUpdates: evalResult.trackNameUpdates || null,
          detectedAudioTracks,
        }
      );
    }

    if (repaired > 0) await this.jellyfin.refreshLibraries();
    this.db.setSetting('mkvIetfAudioFixedV1', '1');
    logger.info('MEDIA', 'media.ietf_audio_backfill', `Revisión LanguageIETF completada (archivos reparados: ${repaired})`);
  }

  async linkMovieForUser(userId, item, { notify = true } = {}) {
    const uid = SebiDatabase.normalizeUserId(userId);
    if (uid === 'default' || !item?.file_path || !fs.existsSync(item.file_path)) return null;
    const userDir = this.getUserItemFolderPath(uid, item);
    if (!fs.existsSync(path.join(userDir, 'movie.nfo'))) {
      writeMovieNfo(userDir, {
        tmdbId: item.tmdb_id,
        imdbId: item.imdb_id,
        title: item.title,
        originalTitle: item.original_title,
        year: item.year,
        overview: item.overview,
        posterUrl: item.poster_url,
      });
    }
    const dest = path.join(userDir, path.basename(item.file_path));
    hardlinkOrCopy(item.file_path, dest);
    this.#linkSidecarFiles(item.file_path, dest, uid);
    this.db.setUserItemState(uid, item.id, { linked: true, wanted: false });
    if (notify) {
      await this.jellyfin.notifyMediaUpdated(dest, 'Created');
    }
    return dest;
  }

  async unlinkMovieForUser(userId, item, { notify = true } = {}) {
    const uid = SebiDatabase.normalizeUserId(userId);
    if (uid === 'default' || !item) return;
    const userDir = this.getUserItemFolderPath(uid, item);
    if (fs.existsSync(userDir)) {
      fs.rmSync(userDir, { recursive: true, force: true });
    }
    this.db.setUserItemState(uid, item.id, { linked: false, wanted: false, pinned: false, watchedAt: null });
    if (notify) {
      await this.jellyfin.notifyMediaUpdated(userDir, 'Deleted');
    }
  }

  async linkEpisodeForUser(userId, item, ep, { notify = true } = {}) {
    const uid = SebiDatabase.normalizeUserId(userId);
    if (uid === 'default' || !ep?.file_path || !fs.existsSync(ep.file_path)) return null;
    const userShowDir = this.getUserItemFolderPath(uid, item);
    if (!fs.existsSync(path.join(userShowDir, 'tvshow.nfo'))) {
      const seasons = this.db.getSeasonsByItem(item.id).map((s) => ({ seasonNumber: s.season_number }));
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
    }
    const dest = this.getUserEpisodeFilePath(uid, item, ep);
    hardlinkOrCopy(ep.file_path, dest);
    this.#linkSidecarFiles(ep.file_path, dest, uid);

    this.db.setUserEpisodeState(uid, ep.id, item.id, { linked: true, wanted: false });
    this.db.setUserItemState(uid, item.id, { linked: true, wanted: false });
    if (notify) {
      await this.jellyfin.notifyMediaUpdated(dest, 'Created');
    }
    return dest;
  }

  async unlinkEpisodeForUser(userId, item, ep, { notify = true, clearPin = false } = {}) {
    const uid = SebiDatabase.normalizeUserId(userId);
    if (uid === 'default' || !item || !ep) return;
    const dest = this.getUserEpisodeFilePath(uid, item, ep);
    if (dest && fs.existsSync(path.dirname(dest))) {
      const dir = path.dirname(dest);
      const basePrefix = path.basename(dest, path.extname(dest));
      for (const f of fs.readdirSync(dir)) {
        if (f.startsWith(basePrefix)) {
          fs.rmSync(path.join(dir, f), { force: true });
        }
      }
    }
    this.db.setUserEpisodeState(uid, ep.id, item.id, {
      linked: false,
      wanted: false,
      ...(clearPin ? { pinned: false } : {}),
    });

    const remaining = this.db.countUserLinkedEpisodesForItem(uid, item.id);
    const uItem = this.db.getUserItem(uid, item.id);
    if (remaining === 0 && !uItem?.pinned) {
      const userShowDir = this.getUserItemFolderPath(uid, item);
      if (fs.existsSync(userShowDir)) {
        fs.rmSync(userShowDir, { recursive: true, force: true });
      }
      this.db.setUserItemState(uid, item.id, { linked: false, wanted: false });
      if (notify) await this.jellyfin.notifyMediaUpdated(userShowDir, 'Deleted');
    } else if (notify && dest) {
      await this.jellyfin.notifyMediaUpdated(dest, 'Deleted');
    }
  }

  async #migrateLegacySharedLibraryIfNeeded() {
    if (this.db.getSetting('multiUserMigratedV1') === '1') return;
    const cfg = this.getConfig();

    for (const sub of ['movies', 'series', 'anime']) {
      fs.mkdirSync(path.join(cfg.mediaRoot, '_pool', sub), { recursive: true });
    }

    const jfHealth = await this.jellyfin.isHealthy();
    if (!jfHealth.ok || !jfHealth.authenticated) return;

    try {
      const users = await this.jellyfin.getUsers();
      if (users.length === 0) {
        this.db.setSetting('multiUserMigratedV1', '1');
        return;
      }

      const primaryAdmin =
        users.find((u) => String(u.Name || '').toLowerCase() === 'sebilebi') ||
        users.find((u) => u.Policy?.IsAdministrator) ||
        users[0];
      const primaryUid = SebiDatabase.normalizeUserId(primaryAdmin?.Id);

      // Detectar qué series y películas ha reproducido o empezado realmente cada usuario en Jellyfin
      const movieUsersByTmdb = new Map();
      const seriesUsersByTmdb = new Map();
      const watchedEpCoordsByUser = new Map(); // uid -> Set("tmdb:S:E")

      for (const u of users) {
        const uid = SebiDatabase.normalizeUserId(u.Id);
        const played = await this.jellyfin.getUserPlayedOrResumedItems(u.Id);
        for (const it of played) {
          const tmdb = Number(it.ProviderIds?.Tmdb || 0);
          if (it.Type === 'Movie' && tmdb > 0) {
            if (!movieUsersByTmdb.has(tmdb)) movieUsersByTmdb.set(tmdb, new Set());
            movieUsersByTmdb.get(tmdb).add(uid);
          } else if (it.Type === 'Series' && tmdb > 0) {
            if (!seriesUsersByTmdb.has(tmdb)) seriesUsersByTmdb.set(tmdb, new Set());
            seriesUsersByTmdb.get(tmdb).add(uid);
          } else if (it.Type === 'Episode' && it.Path) {
            const parts = it.Path.replace(/\\/g, '/').split('/');
            const showFolder = parts.length >= 3 ? parts[parts.length - 3] : '';
            const catItem = showFolder ? this.db.getCatalogItemByFolderName(showFolder) : null;
            if (catItem) {
              if (!seriesUsersByTmdb.has(catItem.tmdb_id)) seriesUsersByTmdb.set(catItem.tmdb_id, new Set());
              seriesUsersByTmdb.get(catItem.tmdb_id).add(uid);
              if (it.UserData?.Played && it.ParentIndexNumber !== undefined && it.IndexNumber !== undefined) {
                if (!watchedEpCoordsByUser.has(uid)) watchedEpCoordsByUser.set(uid, new Set());
                watchedEpCoordsByUser.get(uid).add(`${catItem.id}:${it.ParentIndexNumber}:${it.IndexNumber}`);
              }
            }
          }
        }
      }

      // Mover carpetas antiguas /data/library/{movies,series,anime}/<Obra> hacia /data/library/_pool/...
      const allItems = this.db.listCatalogItems();
      for (const item of allItems) {
        const oldPath = item.folder_path;
        const poolPath = this.#computeFolderPath({
          mediaType: item.media_type,
          isAnime: Boolean(item.is_anime),
          title: item.title,
          year: item.year,
        });

        if (oldPath !== poolPath) {
          if (fs.existsSync(oldPath) && !fs.existsSync(poolPath)) {
            fs.mkdirSync(path.dirname(poolPath), { recursive: true });
            try {
              fs.renameSync(oldPath, poolPath);
            } catch {
              fs.cpSync(oldPath, poolPath, { recursive: true });
              fs.rmSync(oldPath, { recursive: true, force: true });
            }
          }
          const newMovFile =
            item.file_path && item.file_path.startsWith(oldPath)
              ? path.join(poolPath, path.relative(oldPath, item.file_path))
              : item.file_path;
          this.db.db
            .prepare('UPDATE catalog_items SET folder_path = ?, file_path = ? WHERE id = ?')
            .run(poolPath, newMovFile, item.id);

          const eps = this.db.getEpisodesByItem(item.id);
          for (const ep of eps) {
            if (ep.file_path && ep.file_path.startsWith(oldPath)) {
              const newEpFile = path.join(poolPath, path.relative(oldPath, ep.file_path));
              this.db.updateEpisodeState(ep.id, { filePath: newEpFile });
            }
          }
        }

        const refreshedItem = this.db.getCatalogItemById(item.id);
        if (refreshedItem.media_type === 'movie' && refreshedItem.status === 'available' && refreshedItem.file_path) {
          const owners = movieUsersByTmdb.get(refreshedItem.tmdb_id) || new Set([primaryUid]);
          for (const uid of owners) {
            await this.linkMovieForUser(uid, refreshedItem, { notify: false });
            if (refreshedItem.pinned) this.db.setUserPinItem(uid, refreshedItem.id, true);
          }
        } else if (refreshedItem.media_type === 'tv') {
          const eps = this.db.getEpisodesByItem(refreshedItem.id).filter((e) => e.status === 'available' && e.file_path);
          if (eps.length > 0) {
            const owners = seriesUsersByTmdb.get(refreshedItem.tmdb_id) || new Set([primaryUid]);
            for (const uid of owners) {
              for (const ep of eps) {
                await this.linkEpisodeForUser(uid, refreshedItem, ep, { notify: false });
                const wasWatched = watchedEpCoordsByUser
                  .get(uid)
                  ?.has(`${refreshedItem.id}:${ep.season_number}:${ep.episode_number}`);
                if (wasWatched) {
                  this.db.setUserEpisodeState(uid, ep.id, refreshedItem.id, { watched: true });
                }
                if (ep.pinned) {
                  this.db.setUserEpisodeState(uid, ep.id, refreshedItem.id, { pinned: true });
                }
              }
              if (refreshedItem.pinned) this.db.setUserPinItem(uid, refreshedItem.id, true);
            }
          }
        }
      }

      // Limpiar carpetas huérfanas antiguas vacías o virtuales en la raíz compartida
      for (const sub of ['movies', 'series', 'anime']) {
        const legacySubDir = path.join(cfg.mediaRoot, sub);
        if (fs.existsSync(legacySubDir)) {
          fs.rmSync(legacySubDir, { recursive: true, force: true });
        }
      }

      this.db.setSetting('multiUserMigratedV1', '1');
      this.jellyfin.bootstrapped = false;
      await this.jellyfin.ensureBootstrap();
      await this.jellyfin.refreshLibraries();
      logger.success(
        'ENGINE',
        'multiuser.migrated',
        `Bibliotecas migradas a aislamiento multi-usuario con caché física única (_pool) para ${users.length} cuentas`
      );
    } catch (err) {
      logger.error('ENGINE', 'multiuser.migration_error', `Error en migración multi-usuario: ${err.message}`);
    }
  }

  /**
   * Registra una película, serie o anime en SebiTV y (si es serie/anime) crea su esqueleto
   * virtual en Jellyfin para que salgan todas las temporadas, capítulos y OVAs SIN botón Play.
   */
  #assertSafeFileSizeAndDisk(fileBytes, { isEpisode = false, manual = false } = {}) {
    const size = Number(fileBytes || 0);
    if (size <= 0) return;

    // En episodios de series automáticos (no elegidos manualmente en Lupa), evitar que un único capítulo BDRemux > 20 GB
    // ocupe > 60-85 GB al sumar la ventana deslizante [N-1, N, N+1] sobre el disco de 120 GB.
    if (isEpisode && !manual && size > 20 * 1024 ** 3) {
      const gb = (size / 1024 ** 3).toFixed(1);
      throw new Error(
        `Capítulo BDRemux demasiado pesado (${gb} GB para un solo episodio). Usa la Lupa 🔍 si deseas descargarlo manualmente.`
      );
    }

    try {
      const st = fs.statfsSync(this.getConfig().mediaRoot);
      const freeBytes = Number(st.bsize) * Number(st.bavail);
      if (freeBytes > 0 && freeBytes - size < 14 * 1024 ** 3) {
        const gb = (size / 1024 ** 3).toFixed(1);
        const freeGb = (freeBytes / 1024 ** 3).toFixed(1);
        throw new Error(
          `Espacio insuficiente para descargar ${gb} GB con margen seguro (${freeGb} GB libres). Usa la Lupa 🔍 para elegir una versión más ligera.`
        );
      }
    } catch (err) {
      if (err.message.startsWith('Espacio insuficiente')) throw err;
    }
  }

  async ensureRegistered(mediaType, tmdbId, { forceRefresh = false } = {}) {
    const existing = this.db.getCatalogItemByTmdb(Number(tmdbId), mediaType);
    const needsSchemaUpgrade =
      existing &&
      Number(existing.catalog_schema_ver || 1) < 6 &&
      typeof this.catalog?.getFullDetails === 'function';
    if (existing && !forceRefresh && !needsSchemaUpgrade) {
      if (!existing.jellyfin_id) {
        const jf = await this.jellyfin.findItemByTmdb(existing.tmdb_id, existing.media_type);
        if (jf?.Id) {
          this.db.updateMovieDownloadState(existing.id, { jellyfinId: jf.Id });
          existing.jellyfin_id = jf.Id;
        }
      }
      return this.getRichCatalogItem(existing.id);
    }

    const details = await this.catalog.getFullDetails(mediaType, Number(tmdbId));
    const folderPath = existing?.folder_path || this.#computeFolderPath(details);

    const savedItem = this.db.upsertCatalogItem({
      ...details,
      folderPath,
    });

    if (details.mediaType === 'tv') {
      const validSNums = new Set(details.seasons.map((s) => s.seasonNumber));
      if (!validSNums.has(0)) {
        this.db.db.prepare('DELETE FROM seasons WHERE item_id = ? AND season_number = 0').run(savedItem.id);
      }
      const validS0Eps = new Set(
        details.episodes.filter((e) => e.seasonNumber === 0).map((e) => e.episodeNumber)
      );
      const oldS0Eps = this.db
        .getEpisodesByItem(savedItem.id)
        .filter((e) => e.season_number === 0 && e.status === 'missing' && !e.pinned);
      for (const oldEp of oldS0Eps) {
        if (!validS0Eps.has(oldEp.episode_number)) {
          this.db.db.prepare('DELETE FROM episodes WHERE id = ?').run(oldEp.id);
        }
      }

      for (const s of details.seasons) {
        this.db.upsertSeason({ itemId: savedItem.id, ...s });
      }
      for (const ep of details.episodes) {
        this.db.upsertEpisode({ itemId: savedItem.id, ...ep });
      }

      writeTvShowSkeleton(folderPath, details);
    }

    return this.getRichCatalogItem(savedItem.id);
  }

  getProfileRuleLabel(isAnime = false, userId = null) {
    return summarizeProfileRule(getPreferences(this.db, userId), Boolean(isAnime));
  }

  #buildNoCandidatesMessage(item, stats = null, userId = null, { timedOutCount = 0 } = {}) {
    const prefs = getPreferences(this.db, userId);
    const prof = item.is_anime ? prefs.anime : prefs.regular;
    const qLabels = { '4k': '4K UHD', '1080p': '1080p', '720p': '720p', sd: 'SD' };
    if (!prof.allowQualityFallback && prof.videoQuality !== 'best' && (stats?.qualityRejected || 0) > 0) {
      const qName = qLabels[prof.videoQuality] || prof.videoQuality.toUpperCase();
      return `No hay copias en ${qName} con tu idioma (${stats.qualityRejected} disponibles en otra resolución; activa el respaldo en Preferencias o usa el Explorador de Versiones).`;
    }
    const audLabels = {
      ja: 'audio Japonés',
      'es-ES': 'audio Español Castellano',
      'es-419': 'audio Español Latino',
      en: 'audio Inglés',
      any: 'audio disponible',
    };
    const otherLangNote =
      (stats?.languageRejected || 0) > 0
        ? ` (hay ${stats.languageRejected} en otros idiomas en el Explorador de Versiones)`
        : '';
    if (timedOutCount > 0) {
      const targetDesc =
        item.is_anime && prof.subPrimary !== 'off'
          ? `${audLabels[prof.audioPrimary] || 'audio'} + subtítulos`
          : audLabels[prof.audioPrimary] || 'el idioma configurado';
      const srcWord = timedOutCount === 1 ? 'La fuente encontrada' : `Ninguna de las ${timedOutCount} fuentes encontradas`;
      const verb = timedOutCount === 1 ? 'no tiene' : 'tiene';
      return `${srcWord} en ${targetDesc} ${verb} semillas activas ahora mismo${otherLangNote}. Prueba con el Explorador de Versiones.`;
    }
    if (item.is_anime && prof.subPrimary !== 'off') {
      return `No se encontraron torrents con semillas activas para tu perfil (${audLabels[prof.audioPrimary] || 'audio'} + subtítulos)${otherLangNote}. Prueba con el Explorador de Versiones.`;
    }
    return `No se encontraron torrents con semillas activas en ${audLabels[prof.audioPrimary] || 'el idioma configurado'}${otherLangNote}. Prueba con el Explorador de Versiones.`;
  }

  async getRichCatalogItem(itemId, { userId = 'default' } = {}) {
    const item = this.db.getCatalogItemById(itemId);
    if (!item) return null;

    const uid = SebiDatabase.normalizeUserId(userId);
    const isDefaultUser = uid === 'default';

    const seasons = item.media_type === 'tv' ? this.db.getSeasonsByItem(item.id) : [];
    const episodes = item.media_type === 'tv' ? this.db.getEpisodesByItem(item.id) : [];

    const userItem = !isDefaultUser ? this.db.getUserItem(uid, item.id) : null;
    const userSeasonsMap = !isDefaultUser && item.media_type === 'tv' ? this.db.getUserSeasonsMap(uid, item.id) : new Map();
    const userEpsMap = !isDefaultUser && item.media_type === 'tv' ? this.db.getUserEpisodesMap(uid, item.id) : new Map();

    let effectiveItemStatus = item.status;
    let moviePoolAvailable = false;
    let movieLinkedForUser = false;
    if (item.media_type === 'movie') {
      moviePoolAvailable = item.status === 'available';
      movieLinkedForUser = isDefaultUser ? moviePoolAvailable : Boolean(userItem?.linked && moviePoolAvailable);
      if (moviePoolAvailable) {
        effectiveItemStatus = movieLinkedForUser ? 'available' : 'cached';
      } else if (
        !isDefaultUser &&
        (item.status === 'downloading' ||
          item.status === 'searching' ||
          item.status === 'processing' ||
          item.status === 'queued' ||
          item.status === 'paused') &&
        !userItem?.wanted
      ) {
        effectiveItemStatus = 'virtual';
      }
    }

    return {
      ...item,
      status: effectiveItemStatus,
      poolAvailable: moviePoolAvailable,
      linkedForUser: movieLinkedForUser,
      isAnime: Boolean(item.is_anime),
      pinned: isDefaultUser ? Boolean(item.pinned) : Boolean(userItem?.pinned),
      searchTitles: JSON.parse(item.search_titles_json || '[]'),
      relatedMovies: JSON.parse(item.related_movies_json || '[]'),
      languageRule: this.getProfileRuleLabel(item.is_anime, uid),
      seasons: seasons.map((s) => ({
        ...s,
        pinned: isDefaultUser ? Boolean(s.pinned) : Boolean(userSeasonsMap.get(s.season_number)?.pinned || userItem?.pinned),
      })),
      episodes: episodes.map((e) => {
        const uEp = userEpsMap.get(e.id);
        const epPoolAvail = e.status === 'available';
        const epLinked = isDefaultUser ? epPoolAvail : Boolean(uEp?.linked && epPoolAvail);
        let effEpStatus = e.status;
        if (epPoolAvail) {
          effEpStatus = epLinked ? 'available' : 'cached';
        } else if (
          !isDefaultUser &&
          (e.status === 'downloading' ||
            e.status === 'searching' ||
            e.status === 'processing' ||
            e.status === 'queued' ||
            e.status === 'paused') &&
          !uEp?.wanted
        ) {
          effEpStatus = 'missing';
        }
        return {
          ...e,
          status: effEpStatus,
          poolAvailable: epPoolAvail,
          linkedForUser: epLinked,
          isSpecial: Boolean(e.is_special),
          pinned: isDefaultUser ? this.db.isEpisodeEffectivelyPinned(e) : this.db.isEpisodePinnedForUser(uid, e),
          ownPinned: isDefaultUser ? Boolean(e.pinned) : Boolean(uEp?.pinned),
          watched: isDefaultUser ? Boolean(e.watched) : Boolean(uEp?.watched),
        };
      }),
    };
  }

  #computeSeasonRelEp(itemId, ep) {
    if (!ep || ep.season_number <= 1) return null;
    const seasonEps = this.db
      .getEpisodesByItem(itemId)
      .filter((e) => e.season_number === ep.season_number)
      .sort((a, b) => a.episode_number - b.episode_number);
    if (ep.episode_number <= seasonEps.length) return null;
    const idx = seasonEps.findIndex((e) => e.episode_number === ep.episode_number);
    return idx >= 0 ? idx + 1 : null;
  }

  async #resolveEpisodeBroadcastCoords(item, ep) {
    const allEps = this.db.getEpisodesByItem(item.id);
    const shouldQueryCinemeta = Boolean(
      item?.imdb_id &&
        typeof this.indexers?.getCinemetaSeriesVideos === 'function' &&
        (item.is_anime || ep.season_number === 0)
    );
    const cmVideos = shouldQueryCinemeta
      ? await this.indexers.getCinemetaSeriesVideos(item.imdb_id).catch(() => [])
      : [];
    return resolveBroadcastEpisodeCoords(ep, allEps, cmVideos, { isAnime: Boolean(item.is_anime) });
  }

  async #enrichLiveUdpSeeders(merged, { zeroSeedImdbPool = [], scoreCtx = null, isLupa = false } = {}) {
    if (typeof this.indexers?.scrapeUdpSeeders !== 'function') return merged;

    // 1. Verificar semillas vivas reales por UDP (~400ms-1.8s) para priorizar torrents realmente activos
    //    y evitar timeouts de metadatos en magnets muertos (tanto en descarga automática como en la Lupa 🔍).
    let hasAnyLive = false;
    if (merged.length > 0 && (isLupa || (merged[0]?.seeders || 0) < 25 || merged.length >= 2)) {
      let probePool = merged.slice(0, 20);
      if (isLupa) {
        const prioritized = [];
        const seenH = new Set();
        const addCand = (c) => {
          const h = c?.infoHash ? c.infoHash.toLowerCase() : null;
          if (!h || seenH.has(h)) return;
          seenH.add(h);
          prioritized.push(c);
        };
        for (const c of merged) {
          if ((c.languageBadges || []).some((b) => b.includes('Castellano')) || c.resolution === '4K') {
            addCand(c);
          }
          if (prioritized.length >= 25) break;
        }
        for (const c of merged) {
          addCand(c);
          if (prioritized.length >= 35) break;
        }
        probePool = prioritized;
      }
      const hashes = probePool.map((c) => c.infoHash).filter(Boolean);
      const liveMap = await this.indexers.scrapeUdpSeeders(hashes, isLupa ? 1800 : 2200).catch(() => new Map());
      if (liveMap.size > 0) {
        const prefQ = String(
          (scoreCtx?.isAnime ? scoreCtx?.preferences?.anime?.videoQuality : scoreCtx?.preferences?.regular?.videoQuality) || '1080p'
        ).toLowerCase();
        for (const c of probePool) {
          const live = c.infoHash ? liveMap.get(c.infoHash.toLowerCase()) : null;
          if (live && live.seeders > 0) {
            hasAnyLive = true;
            const prevSeeders = c.seeders || 0;
            c.seeders = Math.max(prevSeeders, live.seeders);
            if (!c.liveVerifiedSeeds) {
              c.liveVerifiedSeeds = live.seeders;
              // Graduar el impulso según semillas vivas reales: un enjambre sano (>=4) debe
              // adelantarse a copias con 1 sola semilla que suele estar tras NAT/desconectada.
              const boost = isLupa
                ? live.seeders === 1
                  ? 110
                  : live.seeders <= 3
                    ? 160
                    : 180 + Math.min(140, Math.round(Math.log2(live.seeders) * 24))
                : live.seeders === 1
                  ? 150
                  : live.seeders <= 3
                    ? 220
                    : 260 + Math.min(180, Math.round(Math.log2(live.seeders) * 32));
              // Compensar el log de semillas y la penalización de `seeders <= 1` cuando el tracker tenía un conteo desactualizado (ej. 1 -> 28 semillas reales)
              const logDelta =
                c.seeders > prevSeeders
                  ? Math.round((Math.log2(c.seeders + 1) - Math.log2(Math.max(prevSeeders, 1) + 1)) * 36)
                  : 0;
              const staleSingleSeedRecovery =
                !isLupa && prevSeeders <= 1 && c.seeders > 1
                  ? c.resolution === '1080p'
                    ? prefQ === 'best'
                      ? 125
                      : prefQ === '1080p'
                        ? 85
                        : 0
                    : c.resolution === '4K' && prefQ === 'best'
                      ? 205
                      : 0
                  : 0;
              c.score = (c.score || 0) + boost + logDelta + staleSingleSeedRecovery;
            }
          }
        }
        if (hasAnyLive) merged.sort((a, b) => b.score - a.score);
      }
    }

    if (isLupa) return merged;

    // 2. Rescate de títulos antiguos cuando Torrentio/Peerflix reportan 👤 0 desactualizado (o solo hay 1-3 seeds muertos):
    //    comprobar por UDP si alguna copia marcada con 0 semillas realmente tiene semillas vivas hoy.
    if (
      !hasAnyLive &&
      (merged.length === 0 || (merged[0]?.seeders || 0) <= 3) &&
      zeroSeedImdbPool.length > 0 &&
      scoreCtx
    ) {
      const existingHashes = new Set(merged.map((c) => String(c.infoHash || '').toLowerCase()).filter(Boolean));
      const probePool = zeroSeedImdbPool
        .filter((c) => c.infoHash && (c.seeders || 0) <= 0 && !existingHashes.has(c.infoHash.toLowerCase()))
        .slice(0, 25);
      const liveMap = await this.indexers
        .scrapeUdpSeeders(
          probePool.map((c) => c.infoHash),
          2200
        )
        .catch(() => new Map());
      if (liveMap.size > 0) {
        const revived = [];
        for (const c of probePool) {
          const live = liveMap.get(c.infoHash.toLowerCase());
          if (live && live.seeders > 0) {
            revived.push({ ...c, seeders: live.seeders, liveVerifiedSeeds: live.seeders });
          }
        }
        if (revived.length > 0) {
          const rescored = scoreAndFilterCandidates(revived, scoreCtx);
          if (rescored.length > 0) {
            merged = [...rescored, ...merged].sort((a, b) => b.score - a.score);
          }
        }
      }
    }

    return merged;
  }

  async searchEpisodeCandidates(
    item,
    ep,
    { allLanguages = false, ignoreStoredRejected = false, statsOut = null, extraRejectedHashes = [], userId = null } = {}
  ) {
    const cfg = this.getConfig();
    const preferences = getPreferences(this.db, userId);
    const rawTitles = JSON.parse(item.search_titles_json || '[]');
    const titles = [...new Set([item.title, ...rawTitles].map(cleanSearchQueryTitle).filter(Boolean))];
    const s2 = pad2(ep.season_number);
    const e2 = pad2(ep.episode_number);
    const seasonRelEp = this.#computeSeasonRelEp(item.id, ep);
    const allSeasons = this.db.getSeasonsByItem(item.id);
    const coords = await this.#resolveEpisodeBroadcastCoords(item, ep);
    const effSeason = coords.imdbSeason;
    const effEp = coords.imdbEpisode;
    const effS2 = pad2(effSeason);
    const effE2 = pad2(effEp);
    const totalRegularSeasons = Math.max(
      allSeasons.filter((s) => s.season_number > 0).length,
      coords.effectiveTotalSeasons || 0
    );
    const seasonTitle = allSeasons.find((s) => s.season_number === ep.season_number)?.title || '';
    const episodeYear = ep.air_date ? Number.parseInt(String(ep.air_date).slice(0, 4), 10) || null : null;

    const tasks = [];
    const imdbTaggedResults = [];

    // 1. Indexador directo por IMDb ID + capítulo exacto (usando coordenadas de emisión reales de Cinemeta si TMDB aplanó temporadas)
    if (item.imdb_id && coords.allowImdbLookup !== false) {
      tasks.push(
        this.indexers
          .searchTorrentioByImdb({
            imdbId: item.imdb_id,
            mediaType: 'tv',
            seasonNumber: effSeason,
            episodeNumber: effEp,
          })
          .then((r) => {
            imdbTaggedResults.push(...r);
            return [];
          })
      );
      if (typeof this.indexers.searchPeerflixByImdb === 'function') {
        tasks.push(
          this.indexers
            .searchPeerflixByImdb({
              imdbId: item.imdb_id,
              mediaType: 'tv',
              seasonNumber: effSeason,
              episodeNumber: effEp,
            })
            .then((r) => {
              imdbTaggedResults.push(...r);
              return [];
            })
        );
      }
      if (typeof this.indexers.searchTorrentsDbByImdb === 'function') {
        tasks.push(
          this.indexers
            .searchTorrentsDbByImdb({
              imdbId: item.imdb_id,
              mediaType: 'tv',
              seasonNumber: effSeason,
              episodeNumber: effEp,
            })
            .then((r) => {
              imdbTaggedResults.push(...r);
              return [];
            })
        );
      }
      if (typeof this.indexers.searchMeteorByImdb === 'function') {
        tasks.push(
          this.indexers
            .searchMeteorByImdb({
              imdbId: item.imdb_id,
              mediaType: 'tv',
              seasonNumber: effSeason,
              episodeNumber: effEp,
            })
            .then((r) => {
              imdbTaggedResults.push(...r);
              return [];
            })
        );
      }
      if ((!item.is_anime || allLanguages) && typeof this.indexers.searchEztvByImdb === 'function') {
        tasks.push(
          this.indexers
            .searchEztvByImdb({
              imdbId: item.imdb_id,
              seasonNumber: effSeason,
              episodeNumber: effEp,
            })
            .then((r) => {
              imdbTaggedResults.push(...r);
              return [];
            })
        );
      }
      if (seasonRelEp && seasonRelEp !== ep.episode_number && !coords.remapped) {
        tasks.push(
          this.indexers
            .searchTorrentioByImdb({
              imdbId: item.imdb_id,
              mediaType: 'tv',
              seasonNumber: ep.season_number,
              episodeNumber: seasonRelEp,
            })
            .then((r) => {
              imdbTaggedResults.push(...r);
              return [];
            })
        );
        tasks.push(
          this.indexers
            .searchTorrentioByImdb({
              imdbId: item.imdb_id,
              mediaType: 'tv',
              seasonNumber: 1,
              episodeNumber: ep.episode_number,
            })
            .then((r) => {
              imdbTaggedResults.push(...r);
              return [];
            })
        );
        if (typeof this.indexers.searchMeteorByImdb === 'function') {
          tasks.push(
            this.indexers
              .searchMeteorByImdb({
                imdbId: item.imdb_id,
                mediaType: 'tv',
                seasonNumber: ep.season_number,
                episodeNumber: seasonRelEp,
              })
              .then((r) => {
                imdbTaggedResults.push(...r);
                return [];
              })
          );
        }
        if (typeof this.indexers.searchTorrentsDbByImdb === 'function') {
          tasks.push(
            this.indexers
              .searchTorrentsDbByImdb({
                imdbId: item.imdb_id,
                mediaType: 'tv',
                seasonNumber: ep.season_number,
                episodeNumber: seasonRelEp,
              })
              .then((r) => {
                imdbTaggedResults.push(...r);
                return [];
              })
          );
        }
      }
    }

    if (item.is_anime) {
      const primary = cleanSearchQueryTitle(rawTitles[0] || item.title)
        .replace(/!+/g, '')
        .replace(/[:\-–—]+/g, ' ')
        .replace(/\s+/g, ' ')
        .trim();
      const esTitle = cleanSearchQueryTitle(item.title)
        .replace(/!+/g, '')
        .replace(/[:\-–—]+/g, ' ')
        .replace(/\s+/g, ' ')
        .trim();
      const epNumPad = pad2(ep.abs_number || ep.episode_number);
      const epNum3 = String(ep.abs_number || ep.episode_number).padStart(3, '0');

      if (ep.season_number === 0) {
        // Temporada 0 (OVAs y Especiales): buscar explícitamente OVA / Special / S00Exx
        tasks.push(this.indexers.searchNyaa(`${primary} OVA`));
        tasks.push(this.indexers.searchNyaa(`${primary} OAD`));
        tasks.push(this.indexers.searchNyaa(`${primary} Special`));
        tasks.push(this.indexers.searchNyaa(`${primary} S00E${effE2}`));
        tasks.push(this.indexers.searchNyaaNonEnglish(`${primary} OVA`));
        tasks.push(this.indexers.searchKnaben(`${primary} OVA`));
        if (typeof this.indexers.searchNekoBt === 'function') {
          tasks.push(this.indexers.searchNekoBt(`${primary} OVA`));
        }
        if (typeof this.indexers.searchTorrentsCsv === 'function') {
          tasks.push(this.indexers.searchTorrentsCsv(`${primary} OVA`));
        }
        tasks.push(this.indexers.searchExt({ query: `${primary} OVA`, category: 7 }));
      } else {
        tasks.push(this.indexers.searchNyaa(`Erai-raws ${primary} ${epNumPad}`));
        tasks.push(this.indexers.searchNyaa(`${primary} ${epNumPad} Multi`));
        tasks.push(this.indexers.searchNyaa(`${primary} EP${epNumPad}`));
        tasks.push(this.indexers.searchNyaa(`${primary} S${effS2}E${effE2}`));
        if (epNum3 !== epNumPad) {
          tasks.push(this.indexers.searchNyaa(`${primary} ${epNum3}`));
        }
        tasks.push(this.indexers.searchNyaaNonEnglish(`${primary} ${epNumPad}`));
        if (seasonRelEp && seasonRelEp !== ep.episode_number && !coords.remapped) {
          tasks.push(this.indexers.searchNyaa(`${primary} S${s2}E${pad2(seasonRelEp)}`));
        } else if (effSeason > 1 && effSeason <= 8) {
          const ord = englishOrdinal(effSeason);
          tasks.push(this.indexers.searchNyaa(`${primary} ${ord} Season ${effE2}`));
          tasks.push(this.indexers.searchNyaa(`${primary} Season ${effSeason} Batch`));
          if (episodeYear && item.year && episodeYear > item.year) {
            tasks.push(this.indexers.searchNyaa(`${primary} ${episodeYear} ${effE2}`));
          }
        }
        tasks.push(this.indexers.searchNyaa(`${primary} Batch`));
        if (typeof this.indexers.searchNekoBt === 'function') {
          tasks.push(this.indexers.searchNekoBt(`${primary} ${epNumPad}`));
          if (effSeason > 1) {
            tasks.push(this.indexers.searchNekoBt(`${primary} S${effS2}E${effE2}`));
          }
          tasks.push(this.indexers.searchNekoBt(primary));
        }
        if (typeof this.indexers.searchTorrentsCsv === 'function') {
          tasks.push(this.indexers.searchTorrentsCsv(`${primary} ${epNumPad}`));
        }
        tasks.push(this.indexers.searchKnaben(`${primary} ${epNumPad}`));
        tasks.push(this.indexers.searchKnaben(`${esTitle} Castellano`));
        tasks.push(this.indexers.searchApibay(`${esTitle} Castellano`));
        tasks.push(this.indexers.searchExt({ query: `${primary} ${epNumPad}`, category: 7 }));
        tasks.push(this.indexers.searchExt({ query: `${primary} S${effS2}E${effE2}`, category: 7 }));
        tasks.push(this.indexers.searchExt({ query: `${esTitle} Castellano`, category: 2 }));
        tasks.push(this.indexers.searchProwlarr(`${primary} ${epNumPad}`, [5070, 5000]));
      }
    } else {
      const esTitle = cleanSearchQueryTitle(item.title);
      const esAscii = asciiSearchTitle(esTitle);
      const origTitle = cleanSearchQueryTitle(item.original_title || esTitle);
      const origAscii = asciiSearchTitle(origTitle);
      if (item.imdb_id) {
        tasks.push(
          this.indexers
            .searchExt({ query: `S${s2}E${e2} Castellano`, category: 2, imdbId: item.imdb_id })
            .then((r) => {
              imdbTaggedResults.push(...r);
              return [];
            })
        );
        tasks.push(
          this.indexers
            .searchExt({ query: 'Castellano', category: 2, imdbId: item.imdb_id })
            .then((r) => {
              imdbTaggedResults.push(...r);
              return [];
            })
        );
        // Consultar también por IMDb + episodio sin forzar "Castellano" (encuentra [Esp], Multi-Audio europeo y Lupa)
        tasks.push(
          this.indexers
            .searchExt({ query: `S${s2}E${e2}`, category: 2, imdbId: item.imdb_id })
            .then((r) => {
              imdbTaggedResults.push(...r);
              return [];
            })
        );
      }
      tasks.push(this.indexers.searchExt({ query: `${esAscii} S${s2}E${e2} Castellano`, category: 2 }));
      tasks.push(this.indexers.searchExt({ query: `${esAscii} ${ep.season_number}x${e2} Castellano`, category: 2 }));
      tasks.push(this.indexers.searchExt({ query: `${esAscii} Cap ${ep.season_number}${e2}`, category: 2 }));
      tasks.push(
        this.indexers.searchExt({ query: `${esAscii} Temporada ${ep.season_number} Castellano`, category: 2 })
      );
      if (origAscii !== esAscii) {
        tasks.push(this.indexers.searchExt({ query: `${origAscii} S${s2}E${e2} Castellano`, category: 2 }));
        tasks.push(this.indexers.searchKnaben(`${origAscii} S${s2}E${e2} Castellano`));
      }
      if (allLanguages) {
        tasks.push(this.indexers.searchKnaben(`${origAscii} S${s2}E${e2}`));
      }
      tasks.push(this.indexers.searchKnaben(`${origAscii} S${s2} MULTi`));
      tasks.push(this.indexers.searchKnaben(`${esAscii} S${s2}E${e2} Castellano`));
      tasks.push(this.indexers.searchKnaben(`${esAscii} ${ep.season_number}x${e2} Castellano`));
      tasks.push(this.indexers.searchKnaben(`${esAscii} S${s2} Castellano`));
      tasks.push(this.indexers.searchApibay(`${esAscii} ${ep.season_number}x${e2} Castellano`));
      tasks.push(this.indexers.searchApibay(`${esAscii} S${s2}E${e2} Castellano`));
      if (typeof this.indexers.searchSolidTorrents === 'function') {
        tasks.push(this.indexers.searchSolidTorrents(`${esAscii} S${s2}E${e2} Castellano`));
        tasks.push(this.indexers.searchSolidTorrents(`${esAscii} S${s2} Castellano`));
      }
      if (typeof this.indexers.searchTorrentsCsv === 'function') {
        tasks.push(this.indexers.searchTorrentsCsv(`${esAscii} S${s2}E${e2} Castellano`));
        tasks.push(this.indexers.searchTorrentsCsv(`${esAscii} S${s2} Castellano`));
      }
      if (typeof this.indexers.searchSinSitio === 'function') {
        tasks.push(
          this.indexers.searchSinSitio(esAscii, {
            mediaType: 'tv',
            acceptedTitles: titles,
            seasonNumber: ep.season_number,
          })
        );
      }
      tasks.push(this.indexers.searchProwlarr(`${esAscii} S${s2}E${e2} Castellano`, [5000]));
    }

    const batches = await Promise.all(tasks);
    const allNormalRaw = batches.flat();
    const enrichedPool = propagateProbedMediaInfo([...allNormalRaw, ...imdbTaggedResults]);
    const allNormal = enrichedPool.slice(0, allNormalRaw.length);
    const enrichedImdbResults = enrichedPool.slice(allNormalRaw.length);

    const rejectedHashes = allLanguages
      ? []
      : [
          ...(ignoreStoredRejected ? [] : JSON.parse(ep.rejected_hashes_json || '[]')),
          ...extraRejectedHashes,
        ];
    const allowExternalSubFallback = Boolean(cfg.subdlApiKey || item.imdb_id || item.is_anime);
    const statsNormal = statsOut || {
      raw: 0,
      noSeeds: 0,
      rejectedHash: 0,
      titleMismatch: 0,
      episodeOrYearMismatch: 0,
      languageRejected: 0,
      qualityRejected: 0,
      accepted: 0,
    };

    const scoredNormal = scoreAndFilterCandidates(allNormal, {
      isAnime: Boolean(item.is_anime),
      mediaType: 'tv',
      acceptedTitles: titles,
      year: item.year,
      seasonNumber: effSeason,
      episodeNumber: effEp,
      absNumber: ep.abs_number,
      seasonRelEp: coords.remapped ? null : seasonRelEp,
      totalRegularSeasons,
      seasonTitle,
      episodeTitle: ep.title,
      episodeYear,
      rejectedHashes,
      allowExternalSubFallback,
      matchedByImdb: false,
      allLanguages,
      preferences,
      statsOut: statsNormal,
    });

    const scoredImdb = scoreAndFilterCandidates(enrichedImdbResults, {
      isAnime: Boolean(item.is_anime),
      mediaType: 'tv',
      acceptedTitles: titles,
      year: item.year,
      seasonNumber: effSeason,
      episodeNumber: effEp,
      absNumber: ep.abs_number,
      seasonRelEp: coords.remapped ? null : seasonRelEp,
      totalRegularSeasons,
      seasonTitle,
      episodeTitle: ep.title,
      episodeYear,
      rejectedHashes,
      allowExternalSubFallback,
      matchedByImdb: true,
      allLanguages,
      preferences,
      statsOut: statsNormal,
    });

    // Deduplicar por infoHash o detailUrl o título conservando todos los trackers combinados (Torrentio + Peerflix)
    const seen = new Map();
    let merged = [];
    for (const c of [...scoredImdb, ...scoredNormal].sort((a, b) => b.score - a.score)) {
      const key =
        c.infoHash ||
        (c.extId ? `ext:${c.extId}` : null) ||
        (c.sinsitioId ? `sinsitio:${c.sinsitioId}` : null) ||
        c.title;
      if (seen.has(key)) {
        mergeCandidateDuplicate(seen.get(key), c);
        continue;
      }
      seen.set(key, c);
      merged.push(c);
    }

    if (!allLanguages) {
      merged = await this.#enrichLiveUdpSeeders(merged, {
        zeroSeedImdbPool: enrichedImdbResults,
        scoreCtx: {
          isAnime: Boolean(item.is_anime),
          mediaType: 'tv',
          acceptedTitles: titles,
          year: item.year,
          seasonNumber: effSeason,
          episodeNumber: effEp,
          absNumber: ep.abs_number,
          seasonRelEp: coords.remapped ? null : seasonRelEp,
          totalRegularSeasons,
          seasonTitle,
          episodeTitle: ep.title,
          episodeYear,
          rejectedHashes,
          allowExternalSubFallback,
          matchedByImdb: true,
          allLanguages: false,
          preferences,
        },
      });
    } else {
      merged = await this.#enrichLiveUdpSeeders(merged, { isLupa: true });
    }

    if (item.is_anime && !allLanguages &&
      !findLocalEpisodeSpanishSubtitle(cfg.dataDir, item.tmdb_id, ep.season_number, ep.episode_number)) {
      merged.sort((a, b) => Number(a.usedExternalSubFallback) - Number(b.usedExternalSubFallback));
    }

    logger.info(
      'SCORER',
      allLanguages ? 'lupa.episode_candidates' : 'episode.candidates',
      `Búsqueda ${allLanguages ? '[LUPA MULTI-IDIOMA]' : '[PERFIL USUARIO]'} para "${item.title}" S${s2}E${e2}: ${
        merged.length
      } válidos de ${allNormal.length + imdbTaggedResults.length} brutos`,
      {
        show: item.title,
        tmdbId: item.tmdb_id,
        imdbId: item.imdb_id,
        isAnime: Boolean(item.is_anime),
        allLanguages,
        season: ep.season_number,
        episode: ep.episode_number,
        searchTitles: titles,
        filterStats: statsNormal,
        topCandidates: merged.slice(0, 5).map((c) => ({
          source: c.source,
          title: c.title,
          seeders: c.seeders,
          languages: c.languageBadges,
          score: c.score,
        })),
      }
    );

    return merged;
  }

  async searchMovieCandidates(
    item,
    { allLanguages = false, ignoreStoredRejected = false, statsOut = null, extraRejectedHashes = [], userId = null } = {}
  ) {
    const cfg = this.getConfig();
    const preferences = getPreferences(this.db, userId);
    const rawTitles = JSON.parse(item.search_titles_json || '[]');
    const titles = [...new Set([item.title, ...rawTitles].map(cleanSearchQueryTitle).filter(Boolean))];

    const tasks = [];
    const imdbTagged = [];

    if (item.imdb_id) {
      tasks.push(
        this.indexers
          .searchTorrentioByImdb({ imdbId: item.imdb_id, mediaType: 'movie' })
          .then((r) => {
            imdbTagged.push(...r);
            return [];
          })
      );
      if (typeof this.indexers.searchPeerflixByImdb === 'function') {
        tasks.push(
          this.indexers
            .searchPeerflixByImdb({ imdbId: item.imdb_id, mediaType: 'movie' })
            .then((r) => {
              imdbTagged.push(...r);
              return [];
            })
        );
      }
      if (typeof this.indexers.searchTorrentsDbByImdb === 'function') {
        tasks.push(
          this.indexers
            .searchTorrentsDbByImdb({ imdbId: item.imdb_id, mediaType: 'movie' })
            .then((r) => {
              imdbTagged.push(...r);
              return [];
            })
        );
      }
      if (typeof this.indexers.searchMeteorByImdb === 'function') {
        tasks.push(
          this.indexers
            .searchMeteorByImdb({ imdbId: item.imdb_id, mediaType: 'movie' })
            .then((r) => {
              imdbTagged.push(...r);
              return [];
            })
        );
      }
      if (typeof this.indexers.searchYtsByImdb === 'function') {
        tasks.push(
          this.indexers.searchYtsByImdb(item.imdb_id).then((r) => {
            imdbTagged.push(...r);
            return [];
          })
        );
      }
    }

    if (item.is_anime) {
      const seenNormQueries = new Set();
      const topAnimeTitles = [];
      for (const rawT of titles) {
        const asciiT = rawT
          .replace(/ō/gi, (m) => (m === 'Ō' ? 'Ou' : 'ou'))
          .replace(/ū/gi, (m) => (m === 'Ū' ? 'Uu' : 'uu'))
          .normalize('NFD')
          .replace(/[\u0300-\u036f]/g, '')
          .replace(/[:\-–—]+/g, ' ')
          .replace(/\s+/g, ' ')
          .trim();
        const key = asciiT.toLowerCase();
        if (key && !seenNormQueries.has(key)) {
          seenNormQueries.add(key);
          topAnimeTitles.push(asciiT);
        }
        if (topAnimeTitles.length >= 3) break;
      }
      const esTitle = asciiSearchTitle(item.title);
      for (const t of topAnimeTitles) {
        tasks.push(this.indexers.searchNyaa(t));
        tasks.push(this.indexers.searchNyaaNonEnglish(t));
      }
      if (topAnimeTitles[0]) {
        tasks.push(this.indexers.searchKnaben(topAnimeTitles[0]));
        tasks.push(this.indexers.searchApibay(topAnimeTitles[0]));
        if (typeof this.indexers.searchNekoBt === 'function') {
          tasks.push(this.indexers.searchNekoBt(topAnimeTitles[0]));
        }
        if (typeof this.indexers.searchTorrentsCsv === 'function') {
          tasks.push(this.indexers.searchTorrentsCsv(topAnimeTitles[0]));
        }
      }
      tasks.push(this.indexers.searchKnaben(`${esTitle} Castellano`));
      if (typeof this.indexers.searchSinSitio === 'function') {
        tasks.push(this.indexers.searchSinSitio(esTitle, { mediaType: 'movie', acceptedTitles: titles }));
      }
      tasks.push(this.indexers.searchExt({ query: `${topAnimeTitles[0]} MultiSub`, category: 7 }));
      tasks.push(this.indexers.searchExt({ query: `${esTitle} Castellano`, category: 1 }));
      tasks.push(this.indexers.searchProwlarr(topAnimeTitles[0], [2000, 5070]));
    } else {
      const esTitle = cleanSearchQueryTitle(item.title);
      const esAscii = asciiSearchTitle(esTitle);
      const origTitle = cleanSearchQueryTitle(item.original_title || esTitle);
      const origAscii = asciiSearchTitle(origTitle);
      const esSubtitle = extractDistinctiveSubtitle(esTitle);
      if (item.imdb_id) {
        tasks.push(
          this.indexers
            .searchExt({ query: 'Castellano', category: 1, imdbId: item.imdb_id })
            .then((r) => {
              imdbTagged.push(...r);
              return [];
            })
        );
        // Consultar también por IMDb sin forzar la palabra literal "Castellano" (encuentra [Esp], Spanish, Multi-Audio europeo y Lupa)
        tasks.push(
          this.indexers
            .searchExt({ query: '', category: 1, imdbId: item.imdb_id })
            .then((r) => {
              imdbTagged.push(...r);
              return [];
            })
        );
      }
      tasks.push(this.indexers.searchExt({ query: `${esAscii} ${item.year || ''} Castellano`.trim(), category: 1 }));
      tasks.push(this.indexers.searchExt({ query: `${esAscii} Castellano`, category: 1 }));
      if (origAscii !== esAscii) {
        tasks.push(this.indexers.searchExt({ query: `${origAscii} Castellano`, category: 1 }));
        tasks.push(this.indexers.searchExt({ query: esAscii, category: 1 }));
        tasks.push(this.indexers.searchKnaben(`${origAscii} Castellano`));
        // Si el título está traducido al español, buscar sin tildes/":" ni "Castellano" forzado encuentra también rips [AC3 Spanish] / [Spanish-English]
        tasks.push(this.indexers.searchKnaben(esAscii));
        tasks.push(this.indexers.searchApibay(esAscii));
      } else {
        tasks.push(this.indexers.searchKnaben(`${esAscii} Spanish`));
        tasks.push(this.indexers.searchApibay(`${esAscii} Spanish`));
      }
      if (esSubtitle && esSubtitle.toLowerCase() !== esAscii.toLowerCase()) {
        tasks.push(this.indexers.searchApibay(esSubtitle));
      }
      if (allLanguages) {
        tasks.push(this.indexers.searchKnaben(`${origAscii} ${item.year || ''}`.trim()));
      }
      tasks.push(this.indexers.searchKnaben(`${esAscii} ${item.year || ''} Castellano`.trim()));
      tasks.push(this.indexers.searchKnaben(`${esAscii} Castellano`));
      tasks.push(this.indexers.searchApibay(`${esAscii} Castellano`));
      if (typeof this.indexers.searchSolidTorrents === 'function') {
        tasks.push(this.indexers.searchSolidTorrents(`${esAscii} Castellano`));
        if (origAscii !== esAscii) {
          tasks.push(this.indexers.searchSolidTorrents(esAscii));
        }
        if (allLanguages) {
          tasks.push(this.indexers.searchSolidTorrents(`${origAscii} ${item.year || ''}`.trim()));
        }
      }
      if (typeof this.indexers.searchTorrentsCsv === 'function') {
        tasks.push(this.indexers.searchTorrentsCsv(`${esAscii} Castellano`));
        if (allLanguages) {
          tasks.push(this.indexers.searchTorrentsCsv(`${origAscii} ${item.year || ''}`.trim()));
        }
      }
      if (typeof this.indexers.searchSinSitio === 'function') {
        tasks.push(this.indexers.searchSinSitio(esAscii, { mediaType: 'movie', acceptedTitles: titles }));
      }
      tasks.push(this.indexers.searchProwlarr(`${esAscii} Castellano`, [2000]));
    }

    const batches = await Promise.all(tasks);
    const allNormalRaw = batches.flat();
    const enrichedPool = propagateProbedMediaInfo([...allNormalRaw, ...imdbTagged]);
    const allNormal = enrichedPool.slice(0, allNormalRaw.length);
    const enrichedImdb = enrichedPool.slice(allNormalRaw.length);
    const rejectedHashes = allLanguages
      ? []
      : [
          ...(ignoreStoredRejected ? [] : JSON.parse(item.rejected_hashes_json || '[]')),
          ...extraRejectedHashes,
        ];
    const allowExternalSubFallback = Boolean(cfg.subdlApiKey || item.imdb_id || item.is_anime);
    const statsMovie = statsOut || {
      raw: 0,
      noSeeds: 0,
      rejectedHash: 0,
      titleMismatch: 0,
      episodeOrYearMismatch: 0,
      languageRejected: 0,
      qualityRejected: 0,
      accepted: 0,
    };

    const scoredNormal = scoreAndFilterCandidates(allNormal, {
      isAnime: Boolean(item.is_anime),
      mediaType: 'movie',
      acceptedTitles: titles,
      year: item.year,
      rejectedHashes,
      allowExternalSubFallback,
      matchedByImdb: false,
      allLanguages,
      preferences,
      statsOut: statsMovie,
    });

    const scoredImdb = scoreAndFilterCandidates(enrichedImdb, {
      isAnime: Boolean(item.is_anime),
      mediaType: 'movie',
      acceptedTitles: titles,
      year: item.year,
      rejectedHashes,
      allowExternalSubFallback,
      matchedByImdb: true,
      allLanguages,
      preferences,
      statsOut: statsMovie,
    });

    const seen = new Map();
    let merged = [];
    for (const c of [...scoredImdb, ...scoredNormal].sort((a, b) => b.score - a.score)) {
      const key =
        c.infoHash ||
        (c.extId ? `ext:${c.extId}` : null) ||
        (c.sinsitioId ? `sinsitio:${c.sinsitioId}` : null) ||
        c.title;
      if (seen.has(key)) {
        mergeCandidateDuplicate(seen.get(key), c);
        continue;
      }
      seen.set(key, c);
      merged.push(c);
    }

    if (!allLanguages) {
      merged = await this.#enrichLiveUdpSeeders(merged, {
        zeroSeedImdbPool: enrichedImdb,
        scoreCtx: {
          isAnime: Boolean(item.is_anime),
          mediaType: 'movie',
          acceptedTitles: titles,
          year: item.year,
          rejectedHashes,
          allowExternalSubFallback,
          matchedByImdb: true,
          allLanguages: false,
          preferences,
        },
      });
    } else {
      merged = await this.#enrichLiveUdpSeeders(merged, { isLupa: true });
    }

    logger.info(
      'SCORER',
      allLanguages ? 'lupa.movie_candidates' : 'movie.candidates',
      `Búsqueda ${allLanguages ? '[LUPA MULTI-IDIOMA]' : '[PERFIL USUARIO]'} para película "${item.title}": ${
        merged.length
      } válidos de ${allNormal.length + imdbTagged.length} brutos`,
      {
        movie: item.title,
        tmdbId: item.tmdb_id,
        imdbId: item.imdb_id,
        year: item.year,
        isAnime: Boolean(item.is_anime),
        allLanguages,
        searchTitles: titles,
        filterStats: statsMovie,
        topCandidates: merged.slice(0, 5).map((c) => ({
          source: c.source,
          title: c.title,
          seeders: c.seeders,
          languages: c.languageBadges,
          score: c.score,
        })),
      }
    );

    return merged;
  }

  /**
   * Recalcula qué índices de archivo dentro de un torrent pack compartido deben estar activos en qBittorrent
   */
  async #syncPackPriorities(torrentHash) {
    const files = await this.qbit.getTorrentFiles(torrentHash);
    if (files.length <= 1) return;

    const rows = this.db.db
      .prepare(
        `SELECT torrent_file_index FROM episodes
         WHERE torrent_hash = ? AND status IN ('downloading', 'processing')
           AND torrent_file_index IS NOT NULL`
      )
      .all(torrentHash);

    // También conservar activos los ya disponibles que sigan dentro de la ventana para no corromper piezas frontera
    const availRows = this.db.db
      .prepare(
        `SELECT torrent_file_index FROM episodes
         WHERE torrent_hash = ? AND status = 'available'
           AND torrent_file_index IS NOT NULL`
      )
      .all(torrentHash);

    const needed = [
      ...new Set(
        [...rows, ...availRows]
          .map((r) => r.torrent_file_index)
          .filter((idx) => Number.isInteger(idx))
      ),
    ];
    const allIndices = files.map((f) => f.index);
    await this.qbit.selectOnlyNeededFiles(torrentHash, allIndices, needed);
  }

  async requestEpisodeDownload(
    episodeId,
    {
      pin = false,
      manualCandidate = null,
      userId = 'default',
      resetRejected = false,
      fromQueue = false,
      isAutoRetry = false,
    } = {}
  ) {
    const uid = SebiDatabase.normalizeUserId(userId);
    const ep = this.db.getEpisodeById(Number(episodeId));
    if (!ep) throw new Error('Episodio no encontrado en SebiTV.');
    const item = this.db.getCatalogItemById(ep.item_id);

    if (!isAutoRetry) {
      this.autoRetryCounts.delete(`ep:${ep.id}`);
    }

    // Si el capítulo aún no se ha estrenado (fecha de emisión futura > +2 días) y no es selección manual de Lupa, no lanzar búsqueda falsa
    if (!manualCandidate && ep.status !== 'available' && isUnreleasedFutureEpisode(ep)) {
      this.db.updateEpisodeState(ep.id, {
        status: 'missing',
        statusMessage: `Próximamente (${ep.air_date})`,
        progress: 0,
        downloadSpeed: 0,
      });
      if (uid !== 'default') {
        this.db.setUserEpisodeState(uid, ep.id, item.id, { wanted: false });
      }
      return this.db.getEpisodeById(ep.id);
    }

    // Si el archivo físico YA está descargado en _pool para otro usuario -> enlazar al instante (0 s, sin volver a descargar)
    if (ep.status === 'available' && ep.file_path && fs.existsSync(ep.file_path)) {
      if (uid === 'default') {
        if (pin) this.db.updateEpisodeState(ep.id, { pinned: true });
      } else {
        await this.linkEpisodeForUser(uid, item, ep);
        if (pin) this.db.setUserEpisodeState(uid, ep.id, item.id, { pinned: true });
        await this.jellyfin.refreshLibraries();
        logger.success(
          'ENGINE',
          'cache.instant_episode',
          `Capítulo ya en servidor activado al instante para usuario (${uid.slice(0, 8)}): "${item.title}" S${pad2(
            ep.season_number
          )}E${pad2(ep.episode_number)}`,
          { episodeId: ep.id, userId: uid }
        );
      }
      return this.db.getEpisodeById(ep.id);
    }

    if (uid !== 'default') {
      this.db.setUserEpisodeState(uid, ep.id, item.id, { wanted: true, ...(pin ? { pinned: true } : {}) });
      this.db.setUserItemState(uid, item.id, { wanted: true });
      this.episodeInitiatingUser.set(ep.id, uid);
    }

    if (ep.status === 'paused' && !fromQueue && !manualCandidate) {
      await this.resumeDownload({ kind: 'episode', id: ep.id, userId: uid });
      return this.db.getEpisodeById(ep.id);
    }

    if (
      ep.status === 'downloading' ||
      ep.status === 'searching' ||
      ep.status === 'processing' ||
      (ep.status === 'queued' && !fromQueue && !manualCandidate)
    ) {
      if (pin && uid === 'default') this.db.updateEpisodeState(ep.id, { pinned: true });
      if (ep.status === 'queued') this.#drainQueuedEpisodes();
      return this.db.getEpisodeById(ep.id);
    }

    if (resetRejected && !manualCandidate && (ep.status === 'error' || ep.status === 'missing') && ep.rejected_hashes_json !== '[]') {
      this.db.updateEpisodeState(ep.id, { rejectedHashesJson: '[]' });
      ep.rejected_hashes_json = '[]';
    }

    logger.info(
      'ENGINE',
      'episode.download.start',
      `Solicitud de descarga: "${item.title}" S${pad2(ep.season_number)}E${pad2(ep.episode_number)} (${ep.title})`,
      {
        itemId: item.id,
        tmdbId: item.tmdb_id,
        episodeId: ep.id,
        season: ep.season_number,
        episode: ep.episode_number,
        userId: uid,
        pin,
        manual: Boolean(manualCandidate),
      }
    );
    this.db.updateEpisodeState(ep.id, {
      status: 'searching',
      statusMessage: 'Buscando torrent en idioma requerido...',
      progress: 0,
      ...(pin && uid === 'default' ? { pinned: true } : {}),
    });

    const seasonRelEp = this.#computeSeasonRelEp(item.id, ep);
    const coords = await this.#resolveEpisodeBroadcastCoords(item, ep);
    const effSeason = coords.imdbSeason;
    const effEp = coords.imdbEpisode;
    const episodeYear = ep.air_date ? Number.parseInt(String(ep.air_date).slice(0, 4), 10) || null : null;

    // 1. ¿Existe ya un Pack de esta misma serie/temporada cargado en otro capítulo que contenga este episodio?
    if (!manualCandidate) {
      const epRejectedSet = new Set(
        JSON.parse(ep.rejected_hashes_json || '[]').map((h) => String(h).toLowerCase())
      );
      const siblingPack = this.db.db
        .prepare(
          `SELECT DISTINCT torrent_hash FROM episodes
           WHERE item_id = ? AND torrent_is_pack = 1 AND torrent_hash IS NOT NULL`
        )
        .all(item.id);

      for (const row of siblingPack) {
        if (epRejectedSet.has(String(row.torrent_hash || '').toLowerCase())) continue;
        try {
          const files = await this.qbit.getTorrentFiles(row.torrent_hash);
          const matchedFile = selectEpisodeFileFromTorrent(files, {
            seasonNumber: effSeason,
            episodeNumber: effEp,
            absNumber: ep.abs_number,
            seasonRelEp: coords.remapped ? null : seasonRelEp,
            isAnime: Boolean(item.is_anime),
            episodeYear,
          });
          if (matchedFile) {
            this.db.updateEpisodeState(ep.id, {
              status: 'downloading',
              statusMessage: 'Activado desde pack de temporada',
              torrentHash: row.torrent_hash,
              torrentFileIndex: matchedFile.index,
              torrentIsPack: true,
            });
            await this.#syncPackPriorities(row.torrent_hash);
            if (typeof this.qbit?.resumeTorrents === 'function') {
              await this.qbit.resumeTorrents([row.torrent_hash]).catch(() => {});
            }
            return this.db.getEpisodeById(ep.id);
          }
        } catch {
          // Si ese pack ya no existe en qBittorrent, buscar normalmente
        }
      }
    }

    const searchStats = {
      raw: 0,
      noSeeds: 0,
      rejectedHash: 0,
      titleMismatch: 0,
      episodeOrYearMismatch: 0,
      languageRejected: 0,
      qualityRejected: 0,
      accepted: 0,
    };
    const candidates = manualCandidate
      ? [manualCandidate]
      : await this.searchEpisodeCandidates(item, ep, { statsOut: searchStats, userId: uid });

    const afterSearchEp = this.db.getEpisodeById(ep.id);
    if (!afterSearchEp || afterSearchEp.status === 'missing' || afterSearchEp.status === 'paused') {
      return afterSearchEp;
    }

    if (candidates.length === 0) {
      const msg = this.#buildNoCandidatesMessage(item, searchStats, uid);
      logger.warn('ENGINE', 'episode.no_candidates', `${item.title} S${pad2(ep.season_number)}E${pad2(ep.episode_number)}: ${msg}`, {
        itemId: item.id,
        tmdbId: item.tmdb_id,
        episodeId: ep.id,
        season: ep.season_number,
        episode: ep.episode_number,
        filterStats: searchStats,
      });
      this.db.updateEpisodeState(ep.id, { status: 'error', statusMessage: msg, downloadSpeed: 0 });
      this.#drainQueuedEpisodes();
      return this.db.getEpisodeById(ep.id);
    }

    const activeRejectedSet = new Set(JSON.parse(ep.rejected_hashes_json || '[]').map((h) => String(h).toLowerCase()));
    const attempts = candidates.slice(0, 8);
    const persistEpRejection = (h, c) => {
      if (h) this.#addRejectedKey(activeRejectedSet, h, c);
      if (c?.infoHash && c.infoHash.toLowerCase() !== String(h || '').toLowerCase()) {
        this.#addRejectedKey(activeRejectedSet, c.infoHash, c);
      }
      this.db.updateEpisodeState(ep.id, {
        rejectedHashesJson: JSON.stringify([...activeRejectedSet]),
      });
    };

    let lastErr = null;
    let skippedRejectedCount = 0;
    let triedCount = 0;
    let metadataTimeouts = 0;
    let manualNoAlternative = false;
    for (const cand of attempts) {
      const isManual = cand === manualCandidate;
      const beforeTryEp = this.db.getEpisodeById(ep.id);
      if (!beforeTryEp || beforeTryEp.status === 'missing' || beforeTryEp.status === 'paused') {
        return beforeTryEp;
      }
      try {
        const resolved = await this.indexers.resolvePlayablePayload(cand);
        if (!resolved.infoHash && !resolved.magnet && !resolved.torrentUrl) {
          continue;
        }
        if (!isManual && resolved.infoHash && activeRejectedSet.has(resolved.infoHash.toLowerCase())) {
          skippedRejectedCount++;
          continue;
        }
        this.#rememberExtCandidateHash(resolved.infoHash, cand);
        triedCount++;

        logger.info('QBIT', 'torrent.try_candidate', `Probando candidato "${cand.title}" (${cand.source}, ${cand.seeders} seeds)`, {
          episodeId: ep.id,
          source: cand.source,
          infoHash: resolved.infoHash || null,
          title: cand.title,
          seeders: cand.seeders,
          isPack: cand.isPack,
        });

        const addRes = await this.qbit.addTorrent({
          magnet: resolved.magnet,
          torrentUrl: resolved.torrentUrl,
          torrentBuffer: resolved.torrentBuffer || null,
          torrentFilename: resolved.torrentFilename || null,
          savePath: '/data/downloads',
        });

        const originalHash = resolved.infoHash ? resolved.infoHash.toLowerCase() : null;
        let hash = addRes?.addedHash || resolved.infoHash;
        if (!hash) throw new Error('No se pudo determinar el infoHash del torrent añadido.');
        if (addRes?.addedHash && originalHash && addRes.addedHash !== originalHash) {
          this.#rememberExtCandidateHash(addRes.addedHash, cand);
          this.#rememberAliasHash(addRes.addedHash, originalHash);
        }

        const files = await this.qbit.waitForFilesMetadata(hash, 20000);
        if (typeof this.qbit?.getCanonicalHash === 'function') {
          const canonical = this.qbit.getCanonicalHash(hash);
          if (canonical && canonical !== String(hash).toLowerCase()) {
            this.#rememberAliasHash(canonical, originalHash || hash);
            this.#rememberExtCandidateHash(canonical, cand);
            hash = canonical;
          }
        }
        const afterMetaEp = this.db.getEpisodeById(ep.id);
        if (!afterMetaEp || afterMetaEp.status === 'missing' || afterMetaEp.status === 'paused') {
          if (this.db.countOtherActiveDownloadsUsingHash(hash, ep.id) === 0) {
            await this.qbit.deleteTorrent(hash, true).catch(() => {});
            this.#purgeDownloadFiles(files.map((f) => f.name), hash);
          }
          return afterMetaEp;
        }
        if (files.length === 0) {
          if (this.db.countOtherActiveDownloadsUsingHash(hash, ep.id) === 0 &&
              this.db.countOtherActiveMovieDownloadsUsingHash(hash, -1) === 0) {
            await this.qbit.deleteTorrent(hash, true);
          }
          metadataTimeouts++;
          persistEpRejection(hash, cand);
          lastErr = new Error('No se recibieron a tiempo los metadatos de la fuente.');
          logger.warn('QBIT', 'torrent.metadata_timeout', lastErr.message, {
            itemId: item.id, episodeId: ep.id, userId: uid, hash, source: cand.source,
          });
          if (isManual && !isUnreleasedFutureEpisode(ep)) {
            this.db.updateEpisodeState(ep.id, { statusMessage: 'La fuente seleccionada no responde. Buscando otra compatible…' });
            const alternatives = await this.searchEpisodeCandidates(item, ep, {
              userId: uid,
              extraRejectedHashes: this.#extraRejectedForHash(hash),
            });
            const current = this.db.getEpisodeById(ep.id);
            if (current?.status !== 'searching') return current;
            if (alternatives.length > 0) {
              attempts.push(...alternatives.slice(0, 8));
              logger.info('ENGINE', 'episode.manual_source_fallback', 'Buscando otra fuente con el perfil del usuario.', {
                itemId: item.id, episodeId: ep.id, userId: uid, hash, alternatives: alternatives.length,
              });
            } else {
              manualNoAlternative = true;
              lastErr = new Error('La fuente seleccionada no responde y no hay otra compatible con tu perfil.');
            }
          }
          continue;
        }

        const targetFile = selectEpisodeFileFromTorrent(files, {
          seasonNumber: effSeason,
          episodeNumber: effEp,
          absNumber: ep.abs_number,
          seasonRelEp: coords.remapped ? null : seasonRelEp,
          isAnime: Boolean(item.is_anime),
          episodeYear,
          hintFileIndex: cand.hintFileIndex ?? null,
        });

        if (!targetFile) {
          logger.warn('QBIT', 'torrent.file_mismatch', `El torrent ${hash} no contiene archivo para S${pad2(ep.season_number)}E${pad2(ep.episode_number)}`, {
            episodeId: ep.id,
            hash,
            availableFiles: files.slice(0, 15).map((f) => f.name),
          });
          await this.qbit.deleteTorrent(hash, true);
          persistEpRejection(hash, cand);
          throw new Error('El torrent no contiene un archivo de vídeo correspondiente a este capítulo.');
        }

        // Segunda barrera tras recibir metadatos magnet: si el título en Torrentio venía truncado ("AMZN WEB…") y el archivo real revela grupo inglés/latino puro
        if (!isManual && !item.is_anime) {
          const regPref = getPreferences(this.db, uid).regular;
          if (regPref.audioPrimary === 'es-ES' && regPref.audioSecondary === 'none') {
            const realFileInfo = inspectReleaseLanguages(targetFile.name);
            const isRevealedEngScene =
              /\bwith\s+asl\b|-(?:kitsune|flux|ntb|ethel|successfulcrab|tepes|peculate|edith|fenix|rawr|cakes|ggwp|playweb)\b/i.test(
                targetFile.name
              ) && !realFileInfo.hasExplicitCastellano;
            if (isRevealedEngScene || (realFileInfo.hasExplicitLatino && !realFileInfo.hasExplicitCastellano)) {
              await this.qbit.deleteTorrent(hash, true);
              persistEpRejection(hash, cand);
              throw new Error(`Archivo real descartado por idioma no Castellano (${targetFile.name}).`);
            }
          }
        }

        try {
          this.#assertSafeFileSizeAndDisk(targetFile.size, {
            isEpisode: true,
            manual: isManual,
          });
        } catch (sizeErr) {
          await this.qbit.deleteTorrent(hash, true);
          persistEpRejection(hash, cand);
          throw sizeErr;
        }

        const isPack = files.filter((f) => /\.(mkv|mp4|avi|webm|m4v|ts)$/i.test(f.name)).length > 1;

        this.db.updateEpisodeState(ep.id, {
          status: 'downloading',
          statusMessage: `Descargando (${cand.source})`,
          torrentHash: hash,
          torrentFileIndex: targetFile.index,
          torrentIsPack: isPack,
          manualOverride: isManual,
          progress: Math.round((targetFile.progress || 0) * 100),
        });
        if ((targetFile.progress || 0) < 0.005) {
          this.stalledTracker.set(`ep:${ep.id}:${hash.toLowerCase()}`, Date.now());
        }

        if (isPack) {
          await this.#syncPackPriorities(hash);
        } else {
          await this.qbit.selectOnlyNeededFiles(
            hash,
            files.map((f) => f.index),
            [targetFile.index]
          );
        }

        logger.info('QBIT', 'torrent.downloading', `Descarga iniciada en qBittorrent para "${item.title}" S${pad2(ep.season_number)}E${pad2(ep.episode_number)}`, {
          episodeId: ep.id,
          hash,
          selectedFile: targetFile.name,
          fileIndex: targetFile.index,
          isPack,
          totalFilesInTorrent: files.length,
        });

        return this.db.getEpisodeById(ep.id);
      } catch (err) {
        lastErr = err;
        logger.warn('QBIT', 'torrent.candidate_failed', `Candidato descartado "${cand.title}": ${err.message}`, {
          itemId: item.id,
          episodeId: ep.id,
          infoHash: cand.infoHash || null,
          candidateTitle: cand.title,
          error: err.message,
        });
      }
    }

    const current = this.db.getEpisodeById(ep.id);
    if (current?.status !== 'searching') return current;
    if (!lastErr && skippedRejectedCount > 0) {
      searchStats.rejectedHash = (searchStats.rejectedHash || 0) + skippedRejectedCount;
    }
    const allEpTimedOut = !manualNoAlternative && triedCount > 0 && metadataTimeouts === triedCount;
    const finalMsg = allEpTimedOut
      ? this.#buildNoCandidatesMessage(item, searchStats, uid, { timedOutCount: metadataTimeouts })
      : lastErr?.message ||
        (skippedRejectedCount > 0
          ? this.#buildNoCandidatesMessage(item, searchStats, uid)
          : 'Error iniciando descarga en qBittorrent.');
    logger.error('ENGINE', 'episode.download.failed', `Fallo definitivo al iniciar descarga de "${item.title}" S${pad2(ep.season_number)}E${pad2(ep.episode_number)}: ${finalMsg}`, {
      itemId: item.id,
      episodeId: ep.id,
      season: ep.season_number,
      episode: ep.episode_number,
    });
    this.db.updateEpisodeState(ep.id, {
      status: 'error',
      statusMessage: finalMsg,
      downloadSpeed: 0,
    });
    this.#drainQueuedEpisodes();
    return this.db.getEpisodeById(ep.id);
  }

  async requestSeasonDownload(itemId, seasonNumber, { userId = 'default' } = {}) {
    const uid = SebiDatabase.normalizeUserId(userId);
    const item = this.db.getCatalogItemById(Number(itemId));
    if (uid === 'default') {
      this.db.setPinSeason(Number(itemId), Number(seasonNumber), true);
    } else {
      this.db.setUserSeasonPinned(uid, Number(itemId), Number(seasonNumber), true);
    }
    const allSeasonEps = this.db
      .getEpisodesByItem(Number(itemId))
      .filter((e) => e.season_number === Number(seasonNumber));

    // Enlazar en el acto (0 s) todos los capítulos que ya estén descargados en _pool para no descargarlos dos veces
    let linkedAnyCached = false;
    if (uid !== 'default' && item) {
      for (const ep of allSeasonEps) {
        if (ep.status === 'available' && ep.file_path && fs.existsSync(ep.file_path)) {
          await this.linkEpisodeForUser(uid, item, ep, { notify: false });
          linkedAnyCached = true;
        }
      }
      if (linkedAnyCached) {
        await this.jellyfin.refreshLibraries();
      }
    }

    const episodesToFetch = allSeasonEps.filter(
      (e) => (e.status === 'missing' || e.status === 'error') && !isUnreleasedFutureEpisode(e)
    );
    for (const ep of allSeasonEps) {
      if (
        uid !== 'default' &&
        (ep.status === 'downloading' ||
          ep.status === 'searching' ||
          ep.status === 'processing' ||
          ep.status === 'queued' ||
          ep.status === 'paused')
      ) {
        this.db.setUserEpisodeState(uid, ep.id, Number(itemId), { wanted: true, pinned: true });
        this.db.setUserItemState(uid, Number(itemId), { wanted: true });
      }
      if (ep.status === 'paused') {
        await this.resumeDownload({ kind: 'episode', id: ep.id, userId: uid });
      }
    }

    // Poner en cola controlada todos los capítulos pendientes para permitir Pausar/Cancelar en bloque al instante
    if (episodesToFetch.length > 0) {
      for (const ep of episodesToFetch) {
        if (uid !== 'default') {
          this.db.setUserEpisodeState(uid, ep.id, Number(itemId), { wanted: true, pinned: true });
          this.db.setUserItemState(uid, Number(itemId), { wanted: true });
          this.episodeInitiatingUser.set(ep.id, uid);
        }
        this.db.updateEpisodeState(ep.id, {
          status: 'queued',
          statusMessage: 'En cola',
          progress: 0,
          downloadSpeed: 0,
          ...(ep.status === 'error' ? { rejectedHashesJson: '[]' } : {}),
          ...(uid === 'default' ? { pinned: true } : {}),
        });
      }
      this.#drainQueuedEpisodes();
    }

    return this.getRichCatalogItem(Number(itemId), { userId: uid });
  }

  async requestSeriesDownload(itemId, { includeSpecials = true, userId = 'default' } = {}) {
    const uid = SebiDatabase.normalizeUserId(userId);
    const item = this.db.getCatalogItemById(Number(itemId));
    if (uid === 'default') {
      this.db.setPinItem(Number(itemId), true);
    } else {
      this.db.setUserPinItem(uid, Number(itemId), true);
    }
    const allEps = this.db
      .getEpisodesByItem(Number(itemId))
      .filter((e) => includeSpecials || !e.is_special);

    let linkedAnyCached = false;
    if (uid !== 'default' && item) {
      for (const ep of allEps) {
        if (ep.status === 'available' && ep.file_path && fs.existsSync(ep.file_path)) {
          await this.linkEpisodeForUser(uid, item, ep, { notify: false });
          linkedAnyCached = true;
        }
      }
      if (linkedAnyCached) {
        await this.jellyfin.refreshLibraries();
      }
    }

    const episodesToFetch = allEps.filter(
      (e) => (e.status === 'missing' || e.status === 'error') && !isUnreleasedFutureEpisode(e)
    );
    for (const ep of allEps) {
      if (
        uid !== 'default' &&
        (ep.status === 'downloading' ||
          ep.status === 'searching' ||
          ep.status === 'processing' ||
          ep.status === 'queued' ||
          ep.status === 'paused')
      ) {
        this.db.setUserEpisodeState(uid, ep.id, Number(itemId), { wanted: true, pinned: true });
        this.db.setUserItemState(uid, Number(itemId), { wanted: true });
      }
      if (ep.status === 'paused') {
        await this.resumeDownload({ kind: 'episode', id: ep.id, userId: uid });
      }
    }

    if (episodesToFetch.length > 0) {
      for (const ep of episodesToFetch) {
        if (uid !== 'default') {
          this.db.setUserEpisodeState(uid, ep.id, Number(itemId), { wanted: true, pinned: true });
          this.db.setUserItemState(uid, Number(itemId), { wanted: true });
          this.episodeInitiatingUser.set(ep.id, uid);
        }
        this.db.updateEpisodeState(ep.id, {
          status: 'queued',
          statusMessage: 'En cola',
          progress: 0,
          downloadSpeed: 0,
          ...(ep.status === 'error' ? { rejectedHashesJson: '[]' } : {}),
          ...(uid === 'default' ? { pinned: true } : {}),
        });
      }
      this.#drainQueuedEpisodes();
    }

    return this.getRichCatalogItem(Number(itemId), { userId: uid });
  }

  async requestMovieDownload(
    tmdbId,
    { pin = false, manualCandidate = null, userId = 'default', resetRejected = false, isAutoRetry = false } = {}
  ) {
    const uid = SebiDatabase.normalizeUserId(userId);
    const rich = await this.ensureRegistered('movie', Number(tmdbId));
    const item = this.db.getCatalogItemById(rich.id);

    if (!isAutoRetry) {
      this.autoRetryCounts.delete(`mov:${item.id}`);
    }

    // Si la película YA está descargada en _pool -> enlazar al instante (0 s, sin volver a descargar)
    if (item.status === 'available' && item.file_path && fs.existsSync(item.file_path)) {
      if (uid === 'default') {
        if (pin) this.db.updateMovieDownloadState(item.id, { pinned: true });
      } else {
        await this.linkMovieForUser(uid, item);
        if (pin) this.db.setUserPinItem(uid, item.id, true);
        await this.jellyfin.refreshLibraries();
        logger.success(
          'ENGINE',
          'cache.instant_movie',
          `Película ya en servidor activada al instante para usuario (${uid.slice(0, 8)}): "${item.title}"`,
          { itemId: item.id, userId: uid }
        );
      }
      return this.getRichCatalogItem(item.id, { userId: uid });
    }

    if (uid !== 'default') {
      this.db.setUserItemState(uid, item.id, { wanted: true, ...(pin ? { pinned: true } : {}) });
      this.movieInitiatingUser.set(item.id, uid);
    }

    if (item.status === 'paused' && !manualCandidate) {
      await this.resumeDownload({ kind: 'movie', id: item.id, userId: uid });
      return this.getRichCatalogItem(item.id, { userId: uid });
    }

    if (item.status === 'downloading' || item.status === 'processing' || item.status === 'searching') {
      if (pin && uid === 'default') this.db.updateMovieDownloadState(item.id, { pinned: true });
      return this.getRichCatalogItem(item.id, { userId: uid });
    }

    if (resetRejected && !manualCandidate && (item.status === 'error' || item.status === 'virtual') && item.rejected_hashes_json !== '[]') {
      this.db.updateMovieDownloadState(item.id, { rejectedHashesJson: '[]' });
      item.rejected_hashes_json = '[]';
    }

    this.db.updateMovieDownloadState(item.id, {
      status: 'searching',
      statusMessage: 'Buscando película en idioma requerido...',
      progress: 0,
      ...(pin && uid === 'default' ? { pinned: true } : {}),
    });

    const searchStats = {
      raw: 0,
      noSeeds: 0,
      rejectedHash: 0,
      titleMismatch: 0,
      episodeOrYearMismatch: 0,
      languageRejected: 0,
      qualityRejected: 0,
      accepted: 0,
    };
    const candidates = manualCandidate
      ? [manualCandidate]
      : await this.searchMovieCandidates(item, { statsOut: searchStats, userId: uid });

    const afterSearchMov = this.db.getCatalogItemById(item.id);
    if (!afterSearchMov || afterSearchMov.status === 'virtual' || afterSearchMov.status === 'paused') {
      return this.getRichCatalogItem(item.id, { userId: uid });
    }

    if (candidates.length === 0) {
      const msg = this.#buildNoCandidatesMessage(item, searchStats, uid);
      logger.warn('ENGINE', 'movie.no_candidates', `${item.title}: ${msg}`, {
        itemId: item.id,
        tmdbId: item.tmdb_id,
        filterStats: searchStats,
      });
      this.db.updateMovieDownloadState(item.id, { status: 'error', statusMessage: msg, downloadSpeed: 0 });
      return this.getRichCatalogItem(item.id, { userId: uid });
    }

    const activeMovRejectedSet = new Set(
      JSON.parse(item.rejected_hashes_json || '[]').map((h) => String(h).toLowerCase())
    );
    const attempts = manualCandidate ? [manualCandidate] : candidates.slice(0, 8);
    const persistMovRejection = (h, c) => {
      if (h) this.#addRejectedKey(activeMovRejectedSet, h, c);
      if (c?.infoHash && c.infoHash.toLowerCase() !== String(h || '').toLowerCase()) {
        this.#addRejectedKey(activeMovRejectedSet, c.infoHash, c);
      }
      this.db.updateMovieDownloadState(item.id, {
        rejectedHashesJson: JSON.stringify([...activeMovRejectedSet]),
      });
    };

    let lastErr = null;
    let skippedRejectedCount = 0;
    let triedCount = 0;
    let metadataTimeouts = 0;
    let manualNoAlternative = false;
    for (const cand of attempts) {
      const isManual = cand === manualCandidate;
      const beforeTryMov = this.db.getCatalogItemById(item.id);
      if (!beforeTryMov || beforeTryMov.status === 'virtual' || beforeTryMov.status === 'paused') {
        return this.getRichCatalogItem(item.id, { userId: uid });
      }
      try {
        const resolved = await this.indexers.resolvePlayablePayload(cand);
        if (!resolved.infoHash && !resolved.magnet && !resolved.torrentUrl) {
          continue;
        }
        if (!isManual && resolved.infoHash && activeMovRejectedSet.has(resolved.infoHash.toLowerCase())) {
          skippedRejectedCount++;
          continue;
        }
        this.#rememberExtCandidateHash(resolved.infoHash, cand);
        triedCount++;
        logger.info('QBIT', 'movie.try_candidate', `Probando candidato película "${cand.title}" (${cand.source}, ${cand.seeders} seeds)`, {
          itemId: item.id,
          source: cand.source,
          infoHash: resolved.infoHash || null,
          title: cand.title,
          seeders: cand.seeders,
        });
        const addRes = await this.qbit.addTorrent({
          magnet: resolved.magnet,
          torrentUrl: resolved.torrentUrl,
          torrentBuffer: resolved.torrentBuffer || null,
          torrentFilename: resolved.torrentFilename || null,
          savePath: '/data/downloads',
        });

        const originalHash = resolved.infoHash ? resolved.infoHash.toLowerCase() : null;
        let hash = addRes?.addedHash || resolved.infoHash;
        if (addRes?.addedHash && originalHash && addRes.addedHash !== originalHash) {
          this.#rememberExtCandidateHash(addRes.addedHash, cand);
          this.#rememberAliasHash(addRes.addedHash, originalHash);
        }
        const files = await this.qbit.waitForFilesMetadata(hash, 22000);
        if (typeof this.qbit?.getCanonicalHash === 'function') {
          const canonical = this.qbit.getCanonicalHash(hash);
          if (canonical && canonical !== String(hash || '').toLowerCase()) {
            this.#rememberAliasHash(canonical, originalHash || hash);
            this.#rememberExtCandidateHash(canonical, cand);
            hash = canonical;
          }
        }
        const afterMetaMov = this.db.getCatalogItemById(item.id);
        if (!afterMetaMov || afterMetaMov.status === 'virtual' || afterMetaMov.status === 'paused') {
          await this.qbit.deleteTorrent(hash, true).catch(() => {});
          this.#purgeDownloadFiles(files.map((f) => f.name), hash);
          return this.getRichCatalogItem(item.id, { userId: uid });
        }
        if (files.length === 0) {
          if (this.db.countOtherActiveDownloadsUsingHash(hash, -1) === 0 &&
              this.db.countOtherActiveMovieDownloadsUsingHash(hash, item.id) === 0) {
            await this.qbit.deleteTorrent(hash, true);
          }
          metadataTimeouts++;
          persistMovRejection(hash, cand);
          lastErr = new Error('Tiempo agotado descargando metadatos del magnet (sin semillas activas).');
          logger.warn('QBIT', 'movie.candidate_failed', `Candidato película descartado "${cand.title}": ${lastErr.message}`, {
            itemId: item.id,
            infoHash: hash || cand.infoHash || null,
            candidateTitle: cand.title,
            error: lastErr.message,
          });
          if (isManual) {
            this.db.updateMovieDownloadState(item.id, {
              statusMessage: 'La fuente seleccionada no responde. Buscando otra compatible…',
            });
            const alternatives = await this.searchMovieCandidates(item, {
              statsOut: searchStats,
              userId: uid,
              extraRejectedHashes: this.#extraRejectedForHash(hash),
            });
            const currentMov = this.db.getCatalogItemById(item.id);
            if (!currentMov || currentMov.status !== 'searching') {
              return this.getRichCatalogItem(item.id, { userId: uid });
            }
            if (alternatives.length > 0) {
              attempts.push(...alternatives.slice(0, 8));
              logger.info('ENGINE', 'movie.manual_source_fallback', 'Buscando otra fuente de película con el perfil del usuario.', {
                itemId: item.id,
                tmdbId: item.tmdb_id,
                userId: uid,
                hash,
                alternatives: alternatives.length,
              });
            } else {
              manualNoAlternative = true;
              const otherLangNote =
                (searchStats?.languageRejected || 0) > 0
                  ? ` (hay ${searchStats.languageRejected} en otros idiomas en el Explorador de Versiones)`
                  : '';
              lastErr = new Error(
                `La fuente seleccionada no responde y no hay otra compatible con tu perfil${otherLangNote}.`
              );
            }
          }
          continue;
        }
        const movieFile = selectMovieFileFromTorrent(files, cand.hintFileIndex ?? null);
        if (!movieFile) {
          await this.qbit.deleteTorrent(hash, true);
          persistMovRejection(hash, cand);
          throw new Error('El torrent no contiene un archivo de película válido.');
        }

        if (!isManual && !item.is_anime) {
          const regPref = getPreferences(this.db, uid).regular;
          if (regPref.audioPrimary === 'es-ES' && regPref.audioSecondary === 'none') {
            const realFileInfo = inspectReleaseLanguages(movieFile.name);
            const isRevealedEngScene =
              /\bwith\s+asl\b|-(?:kitsune|flux|ntb|ethel|successfulcrab|tepes|peculate|edith|fenix|rawr|cakes|ggwp|playweb)\b/i.test(
                movieFile.name
              ) && !realFileInfo.hasExplicitCastellano;
            if (isRevealedEngScene || (realFileInfo.hasExplicitLatino && !realFileInfo.hasExplicitCastellano)) {
              await this.qbit.deleteTorrent(hash, true);
              persistMovRejection(hash, cand);
              throw new Error(`Película descartada por idioma no Castellano (${movieFile.name}).`);
            }
          }
        }

        if (!isManual && item.is_anime) {
          const animePref = getPreferences(this.db, uid).anime;
          const candLang = inspectReleaseLanguages(`${cand.title || ''} | ${movieFile.name || ''}`);
          const hasVerifiedAnimeOrJa =
            candLang.hasJapaneseAudio ||
            candLang.hasMultiAudio ||
            candLang.hasMultiSub ||
            /nyaa|nekobt/i.test(String(cand.source || ''));
          const subFiles = files.filter((f) => /\.(srt|ass|ssa|vtt)$/i.test(f.name));
          const hasEnglishSdhSub = subFiles.some((f) => {
            const n = String(f.name || '');
            const hasSdhOrHi = /(?:^|[\s._/-])(?:sdh|hi)(?:[\s._/-]|\.)/i.test(n);
            const hasEng = /(?:^|[\s._/-])(?:eng|english)(?:[\s._/-]|\.)/i.test(n);
            const isForeignOther =
              /(?:^|[\s._/-])(?:spa|esp|spanish|espa[ñn]ol|jpn|jap|japanese|fre|fra|french|ger|deu|german|ita|italian|por|portuguese|latino)(?:[\s._/-]|\.)/i.test(
                n
              );
            return hasSdhOrHi && (hasEng || !isForeignOther);
          });
          const hasNonEnglishSub = subFiles.some((f) =>
            /(?:^|[\s._/-])(?:spa|esp|spanish|espa[ñn]ol|jpn|jap|japanese|fre|fra|french|ger|deu|german|ita|italian|por|portuguese|latino)(?:[\s._/-]|\.)/i.test(
              f.name
            )
          );
          if (animePref.audioPrimary === 'ja' && !hasVerifiedAnimeOrJa && hasEnglishSdhSub && !hasNonEnglishSub) {
            await this.qbit.deleteTorrent(hash, true);
            persistMovRejection(hash, cand);
            logger.warn(
              'QBIT',
              'movie.wrong_content_rejected',
              `Película anime descartada en metadatos (0 MB): fuente inglesa con subtítulo SDH/HI (${movieFile.name})`,
              { itemId: item.id, hash, movieFile: movieFile.name, subFiles: subFiles.map((f) => f.name) }
            );
            throw new Error(
              `Película descartada: fuente inglesa con subtítulo SDH/HI (${movieFile.name}), posible película errónea o solo doblaje inglés.`
            );
          }
        }

        try {
          this.#assertSafeFileSizeAndDisk(movieFile.size, {
            isEpisode: false,
            manual: isManual,
          });
        } catch (sizeErr) {
          await this.qbit.deleteTorrent(hash, true);
          persistMovRejection(hash, cand);
          throw sizeErr;
        }

        const companionSubIndices = files
          .filter(
            (f) =>
              f.index !== movieFile.index &&
              /\.(srt|ass|ssa|vtt)$/i.test(f.name) &&
              (f.size || 0) > 0 &&
              (f.size || 0) <= 5 * 1024 * 1024
          )
          .map((f) => f.index);

        await this.qbit.selectOnlyNeededFiles(
          hash,
          files.map((f) => f.index),
          [movieFile.index, ...companionSubIndices]
        );

        this.db.updateMovieDownloadState(item.id, {
          status: 'downloading',
          statusMessage: `Descargando (${cand.source})`,
          torrentHash: hash,
          torrentFileIndex: movieFile.index,
          manualOverride: isManual,
          progress: Math.round((movieFile.progress || 0) * 100),
        });
        if ((movieFile.progress || 0) < 0.005) {
          this.stalledTracker.set(`mov:${item.id}:${hash.toLowerCase()}`, Date.now());
        }
        return this.getRichCatalogItem(item.id, { userId: uid });
      } catch (err) {
        lastErr = err;
        logger.warn('QBIT', 'movie.candidate_failed', `Candidato película descartado "${cand.title}": ${err.message}`, {
          itemId: item.id,
          infoHash: cand.infoHash || null,
          candidateTitle: cand.title,
          error: err.message,
        });
      }
    }

    const afterLoopMov = this.db.getCatalogItemById(item.id);
    if (!afterLoopMov || afterLoopMov.status !== 'searching') {
      return this.getRichCatalogItem(item.id, { userId: uid });
    }
    if (!lastErr && skippedRejectedCount > 0) {
      searchStats.rejectedHash = (searchStats.rejectedHash || 0) + skippedRejectedCount;
    }
    const allMovTimedOut = !manualNoAlternative && triedCount > 0 && metadataTimeouts === triedCount;
    this.db.updateMovieDownloadState(item.id, {
      status: 'error',
      downloadSpeed: 0,
      statusMessage: allMovTimedOut
        ? this.#buildNoCandidatesMessage(item, searchStats, uid, { timedOutCount: metadataTimeouts })
        : lastErr?.message ||
          (skippedRejectedCount > 0
            ? this.#buildNoCandidatesMessage(item, searchStats, uid)
            : 'Error iniciando descarga de película.'),
    });
    return this.getRichCatalogItem(item.id, { userId: uid });
  }

  async syncActiveDownloads() {
    if (this.syncActiveRunning) return;
    this.syncActiveRunning = true;
    try {
      await this.#syncActiveDownloadsUnlocked();
    } finally {
      this.syncActiveRunning = false;
    }
  }

  async #syncActiveDownloadsUnlocked() {
    const cfg = this.getConfig();
    const activeEps = this.db.getActiveEpisodeDownloads()
      .filter((e) => e.status === 'processing' || (e.status === 'downloading' && e.torrent_hash));
    const activeMovies = this.db
      .getActiveMovieDownloads()
      .filter((m) => m.status === 'processing' || (m.status === 'downloading' && m.torrent_hash));

    if (activeEps.length === 0 && activeMovies.length === 0) return;

    const hashes = [
      ...new Set([...activeEps, ...activeMovies].map((media) => media.torrent_hash).filter(Boolean)),
    ];
    let torrents = [];
    try {
      if (hashes.length > 0) torrents = await this.qbit.getTorrents(hashes);
    } catch {
      return;
    }
    const torrentMap = new Map();
    for (const t of torrents) {
      if (t.hash) torrentMap.set(t.hash.toLowerCase(), t);
      if (t.infohash_v1) {
        const v1 = t.infohash_v1.toLowerCase();
        if (!torrentMap.has(v1)) torrentMap.set(v1, t);
      }
    }

    // 1. Actualizar episodios en descarga
    for (const entry of activeEps) {
      const ep = this.db.getEpisodeById(entry.id);
      if (!ep || ep.status !== entry.status || ep.torrent_hash !== entry.torrent_hash) continue;
      const tor = torrentMap.get(ep.torrent_hash?.toLowerCase());
      if (tor && ep.torrent_hash && tor.hash.toLowerCase() !== ep.torrent_hash.toLowerCase()) {
        const newHash = tor.hash.toLowerCase();
        this.#rememberAliasHash(newHash, ep.torrent_hash);
        this.db.updateEpisodeState(ep.id, { torrentHash: newHash });
        ep.torrent_hash = newHash;
      }
      if (!tor && ep.status === 'processing') {
        this.db.updateEpisodeState(ep.id, {
          status: 'queued', statusMessage: 'En cola', progress: 0, downloadSpeed: 0,
          torrentHash: null, torrentFileIndex: null, torrentIsPack: false,
        });
      }
      if (!tor) continue;

      let files = [];
      try {
        files = await this.qbit.getTorrentFiles(ep.torrent_hash);
      } catch {
        continue;
      }
      const targetFile =
        files.find((f) => f.index === ep.torrent_file_index) || files[0];
      if (!targetFile) continue;

      const rawProg = targetFile.progress || 0;
      const pct = rawProg >= 1 ? 100 : Math.min(99.9, Math.floor(rawProg * 1000) / 10);
      const displayPct = rawProg >= 1 ? 100 : Math.min(99, Math.floor(rawProg * 100));

      const isSeedingState = [
        'uploading',
        'stalledUP',
        'queuedUP',
        'pausedUP',
        'stoppedUP',
        'checkingUP',
      ].includes(tor.state);
      const stallKey = `ep:${ep.id}:${ep.torrent_hash.toLowerCase()}`;
      const dlSpeed = tor.dlspeed || 0;
      const packPeersActive =
        Boolean(ep.torrent_is_pack) &&
        dlSpeed >= 100 * 1024 &&
        this.db.countOtherActiveDownloadsUsingHash(ep.torrent_hash, ep.id) > 0;
      const isStuckAtZero = !isSeedingState && !packPeersActive && rawProg < 0.001 && dlSpeed < 25 * 1024;
      const isDeadStalled =
        !isSeedingState &&
        !packPeersActive &&
        rawProg < 0.998 &&
        (isStuckAtZero || tor.state === 'stalledDL' || dlSpeed < 15 * 1024);
      const isSlowCrawl =
        !isSeedingState &&
        !isDeadStalled &&
        !packPeersActive &&
        !ep.manual_override &&
        !this.noAltSlowKeys.has(stallKey) &&
        rawProg < 0.45 &&
        dlSpeed >= 15 * 1024 &&
        dlSpeed < 160 * 1024;

      if (isDeadStalled || isSlowCrawl) {
        if (!this.stalledTracker.has(stallKey)) this.stalledTracker.set(stallKey, Date.now());
      } else {
        this.stalledTracker.delete(stallKey);
      }
      const stalledElapsedMs = this.stalledTracker.has(stallKey)
        ? Date.now() - this.stalledTracker.get(stallKey)
        : 0;

      // Caso real en packs españoles (pctnew/wolfmax): pieza frontera de 4 MB compartida con un .txt no semillado (99.89%)
      const readyNearComplete =
        (isSeedingState && rawProg >= 0.998) || (rawProg >= 0.998 && dlSpeed === 0);

      if (rawProg >= 1 || readyNearComplete) {
        const freshEp = this.db.getEpisodeById(ep.id);
        if (freshEp?.status !== ep.status || freshEp.torrent_hash !== ep.torrent_hash) continue;
        this.stalledTracker.delete(stallKey);
        this.noAltSlowKeys.delete(stallKey);
        await this.#finalizeEpisodeDownload(ep, targetFile, cfg, files);
        continue;
      }

      if (ep.status === 'processing') {
        this.db.updateEpisodeState(ep.id, { status: 'downloading', progress: pct, statusMessage: `Descargando ${displayPct}%` });
        continue;
      }

      const stallThresholdMs = isDeadStalled ? (rawProg < 0.01 ? 25000 : 38000) : 55000;
      if (stalledElapsedMs >= stallThresholdMs && rawProg < 0.998) {
        this.stalledTracker.delete(stallKey);
        // Si no está muerto del todo (avanza lento a 15-160 KB/s), comprobar primero si existe otro candidato alternativo antes de abortarlo
        if (!isDeadStalled) {
          const item = this.db.getCatalogItemById(ep.item_id);
          const alts = item
            ? await this.searchEpisodeCandidates(item, ep, {
                extraRejectedHashes: this.#extraRejectedForHash(ep.torrent_hash),
              }).catch(() => [])
            : [];
          if (alts.length === 0) {
            this.noAltSlowKeys.add(stallKey);
            this.db.updateEpisodeState(ep.id, {
              progress: pct,
              downloadSpeed: dlSpeed,
              statusMessage: `Descargando ${displayPct}% (única fuente activa)`,
            });
            continue;
          }
        }
        logger.warn('QBIT', 'torrent.stalled_switch', `Torrent lento o estancado (${pct}%, ${Math.round(dlSpeed / 1024)} KB/s). Cambiando al siguiente candidato...`, {
          episodeId: ep.id,
          hash: ep.torrent_hash,
          dlSpeedKb: Math.round(dlSpeed / 1024),
        });
        const rejectedSet = new Set(JSON.parse(ep.rejected_hashes_json || '[]').map((h) => String(h).toLowerCase()));
        this.#addRejectedKey(rejectedSet, ep.torrent_hash);
        const oldHash = ep.torrent_hash;
        const otherActiveEps =
          this.db.db
            .prepare(
              "SELECT COUNT(*) AS cnt FROM episodes WHERE id != ? AND status IN ('searching', 'downloading', 'processing')"
            )
            .get(ep.id)?.cnt || 0;
        if (otherActiveEps >= 3) {
          this.db.updateEpisodeState(ep.id, {
            status: 'queued',
            statusMessage: 'En cola (probando alternativa)',
            downloadSpeed: 0,
            torrentHash: null,
            torrentFileIndex: null,
            rejectedHashesJson: JSON.stringify([...rejectedSet]),
          });
          if (
            this.db.countOtherActiveDownloadsUsingHash(oldHash, ep.id) === 0 &&
            this.db.countOtherActiveMovieDownloadsUsingHash(oldHash, -1) === 0
          ) {
            await this.qbit.deleteTorrent(oldHash, true).catch(() => {});
          }
          this.#drainQueuedEpisodes();
          continue;
        }
        this.db.updateEpisodeState(ep.id, {
          status: 'missing',
          torrentHash: null,
          torrentFileIndex: null,
          rejectedHashesJson: JSON.stringify([...rejectedSet]),
        });
        if (
          this.db.countOtherActiveDownloadsUsingHash(oldHash, ep.id) === 0 &&
          this.db.countOtherActiveMovieDownloadsUsingHash(oldHash, -1) === 0
        ) {
          await this.qbit.deleteTorrent(oldHash, true).catch(() => {});
        }
        await this.requestEpisodeDownload(ep.id, {
          pin: Boolean(ep.pinned),
          userId: this.episodeInitiatingUser.get(ep.id) || 'default',
        });
        continue;
      }

      const freshEp = this.db.getEpisodeById(ep.id);
      if (!freshEp || freshEp.status !== 'downloading') continue;
      this.db.updateEpisodeState(ep.id, {
        progress: pct,
        downloadSpeed: tor.dlspeed || 0,
        statusMessage: `Descargando ${displayPct}%`,
      });
    }

    // 2. Actualizar películas en descarga
    for (const entry of activeMovies) {
      const movie = this.db.getCatalogItemById(entry.id);
      if (!movie || movie.status !== entry.status || movie.torrent_hash !== entry.torrent_hash) continue;
      const tor = torrentMap.get(movie.torrent_hash?.toLowerCase());
      if (tor && movie.torrent_hash && tor.hash.toLowerCase() !== movie.torrent_hash.toLowerCase()) {
        const newHash = tor.hash.toLowerCase();
        this.#rememberAliasHash(newHash, movie.torrent_hash);
        this.db.updateMovieDownloadState(movie.id, { torrentHash: newHash });
        movie.torrent_hash = newHash;
      }
      if (!tor && movie.status === 'processing') {
        this.db.updateMovieDownloadState(movie.id, {
          status: 'error', statusMessage: 'El archivo pendiente de verificar ya no está en qBittorrent. Vuelve a descargarlo.',
          progress: 0, downloadSpeed: 0, torrentHash: null, torrentFileIndex: null,
        });
      }
      if (!tor) continue;

      let files = [];
      try {
        files = await this.qbit.getTorrentFiles(movie.torrent_hash);
      } catch {
        continue;
      }
      const movieFile =
        (Number.isInteger(movie.torrent_file_index)
          ? files.find((f) => f.index === movie.torrent_file_index)
          : null) || selectMovieFileFromTorrent(files);
      if (!movieFile) continue;

      const rawProg = movieFile.progress || 0;
      const pct = rawProg >= 1 ? 100 : Math.min(99.9, Math.floor(rawProg * 1000) / 10);
      const isSeedingState = [
        'uploading',
        'stalledUP',
        'queuedUP',
        'pausedUP',
        'stoppedUP',
        'checkingUP',
      ].includes(tor.state);
      const stallKey = `mov:${movie.id}:${movie.torrent_hash.toLowerCase()}`;
      const dlSpeed = tor.dlspeed || 0;
      const isStuckAtZero = !isSeedingState && rawProg < 0.001 && dlSpeed < 25 * 1024;
      const isDeadStalled =
        !isSeedingState && rawProg < 0.998 && (isStuckAtZero || tor.state === 'stalledDL' || dlSpeed < 15 * 1024);
      const isSlowCrawl =
        !isSeedingState &&
        !isDeadStalled &&
        !movie.manual_override &&
        !this.noAltSlowKeys.has(stallKey) &&
        rawProg < 0.45 &&
        dlSpeed >= 15 * 1024 &&
        dlSpeed < 160 * 1024;

      if (isDeadStalled || isSlowCrawl) {
        if (!this.stalledTracker.has(stallKey)) this.stalledTracker.set(stallKey, Date.now());
      } else {
        this.stalledTracker.delete(stallKey);
      }
      const stalledElapsedMs = this.stalledTracker.has(stallKey)
        ? Date.now() - this.stalledTracker.get(stallKey)
        : 0;

      const readyNearComplete =
        (isSeedingState && rawProg >= 0.998) || (rawProg >= 0.998 && dlSpeed === 0);

      if (rawProg >= 1 || readyNearComplete) {
        const freshMovie = this.db.getCatalogItemById(movie.id);
        if (freshMovie?.status !== movie.status || freshMovie.torrent_hash !== movie.torrent_hash) continue;
        this.stalledTracker.delete(stallKey);
        this.noAltSlowKeys.delete(stallKey);
        await this.#finalizeMovieDownload(movie, movieFile, cfg, files);
        continue;
      }

      if (movie.status === 'processing') {
        this.db.updateMovieDownloadState(movie.id, { status: 'downloading', progress: pct, statusMessage: `Descargando ${Math.floor(rawProg * 100)}%` });
        continue;
      }

      const stallThresholdMs = isDeadStalled ? (rawProg < 0.01 ? 25000 : 38000) : 55000;
      if (stalledElapsedMs >= stallThresholdMs && rawProg < 0.998) {
        this.stalledTracker.delete(stallKey);
        if (!isDeadStalled) {
          const alts = await this.searchMovieCandidates(movie, {
            extraRejectedHashes: this.#extraRejectedForHash(movie.torrent_hash),
          }).catch(() => []);
          if (alts.length === 0) {
            this.noAltSlowKeys.add(stallKey);
            this.db.updateMovieDownloadState(movie.id, {
              progress: pct,
              downloadSpeed: dlSpeed,
              statusMessage: `Descargando ${Math.floor(rawProg * 100)}% (única fuente activa)`,
            });
            continue;
          }
        }
        logger.warn('QBIT', 'movie.stalled_switch', `Película lenta o estancada (${pct}%, ${Math.round(dlSpeed / 1024)} KB/s). Cambiando al siguiente candidato...`, {
          itemId: movie.id,
          hash: movie.torrent_hash,
          dlSpeedKb: Math.round(dlSpeed / 1024),
        });
        const rejectedSet = new Set(JSON.parse(movie.rejected_hashes_json || '[]').map((h) => String(h).toLowerCase()));
        this.#addRejectedKey(rejectedSet, movie.torrent_hash);
        const oldHash = movie.torrent_hash;
        this.db.updateMovieDownloadState(movie.id, {
          status: 'virtual',
          torrentHash: null,
          rejectedHashesJson: JSON.stringify([...rejectedSet]),
        });
        await this.qbit.deleteTorrent(oldHash, true).catch(() => {});
        await this.requestMovieDownload(movie.tmdb_id, {
          pin: Boolean(movie.pinned),
          userId: this.movieInitiatingUser.get(movie.id) || 'default',
          isAutoRetry: true,
        });
        continue;
      }

      const freshMov = this.db.getCatalogItemById(movie.id);
      if (!freshMov || freshMov.status !== 'downloading') continue;
      this.db.updateMovieDownloadState(movie.id, {
        progress: pct,
        downloadSpeed: tor.dlspeed || 0,
        statusMessage: `Descargando ${Math.floor(rawProg * 100)}%`,
      });
    }
  }

  async #finalizeEpisodeDownload(ep, targetFile, cfg, torrentFiles = []) {
    if (this.finalizingEpisodeIds.has(ep.id)) return;
    this.finalizingEpisodeIds.add(ep.id);
    const item = this.db.getCatalogItemById(ep.item_id);
    logger.info(
      'MEDIA',
      'episode.finalize.start',
      `Validando audio y subtítulos: "${item.title}" S${pad2(ep.season_number)}E${pad2(
        ep.episode_number
      )}`,
      {
        episodeId: ep.id,
        file: targetFile.name,
      }
    );
    this.db.updateEpisodeState(ep.id, {
      status: 'processing',
      progress: Math.floor((targetFile.progress || 0) * 100),
      downloadSpeed: 0,
      statusMessage: 'Verificando pistas de audio y subtítulos...',
    });
    const initUid = this.episodeInitiatingUser.get(ep.id) || this.db.hasOtherUserWantingEpisode(ep.id, 'default') || 'default';

    const srcPath = path.join(cfg.downloadsRoot, targetFile.name);
    if (!fs.existsSync(srcPath)) {
      this.finalizingEpisodeIds.delete(ep.id);
      logger.error('MEDIA', 'episode.file_missing', `Archivo descargado no encontrado en ${srcPath}`, {
        episodeId: ep.id,
        srcPath,
      });
      this.db.updateEpisodeState(ep.id, {
        status: 'error',
        statusMessage: `Archivo descargado no encontrado en ${srcPath}`,
      });
      return;
    }

    let prepared = null;
    try {
      let streams = [];
      let effectiveSrcPath = srcPath;
      try {
        prepared = await preparePlayableVideoFile(srcPath, {
          workRoot: cfg.downloadsRoot,
          onStage: (statusMessage) => {
            this.db.updateEpisodeState(ep.id, { status: 'processing', statusMessage });
          },
        });
        effectiveSrcPath = prepared.playablePath;
        if (prepared.extracted) {
          logger.info(
            'MEDIA',
            'archive.extracted',
            `Archivo ${prepared.archiveType.toUpperCase()} desempaquetado para episodio${
              prepared.mergedParts > 1 ? ` (${prepared.mergedParts} partes unidas sin recodificar)` : ''
            }: ${path.basename(effectiveSrcPath)}`,
            {
              episodeId: ep.id,
              archiveType: prepared.archiveType,
              mergedParts: prepared.mergedParts,
              srcPath,
              playablePath: effectiveSrcPath,
            }
          );
          this.db.updateEpisodeState(ep.id, {
            status: 'processing',
            statusMessage: 'Verificando pistas de audio y subtítulos...',
          });
        }
        streams = await probeMediaStreams(effectiveSrcPath);
        assertValidProbedVideo(streams);
      } catch (probeErr) {
        if (probeErr?.code !== 'ENOENT') {
          logger.warn(
            'MEDIA',
            'episode.corrupt_file',
            `Archivo descargado corrupto o con cabecera MKV incompleta (${probeErr.message}). Descartando torrent parcial y probando siguiente candidato...`,
            {
              episodeId: ep.id,
              rejectedHash: ep.torrent_hash,
              srcPath,
            }
          );
          const rejectedSet = new Set(JSON.parse(ep.rejected_hashes_json || '[]').map((h) => String(h).toLowerCase()));
          this.#addRejectedKey(rejectedSet, ep.torrent_hash);
          const hashToClean = ep.torrent_hash;
          const retries = (this.autoRetryCounts.get(`ep:${ep.id}`) || 0) + 1;
          this.autoRetryCounts.set(`ep:${ep.id}`, retries);
          if (
            hashToClean &&
            this.db.countOtherActiveDownloadsUsingHash(hashToClean, ep.id) === 0 &&
            this.db.countOtherActiveMovieDownloadsUsingHash(hashToClean, -1) === 0
          ) {
            await this.qbit.deleteTorrent(hashToClean, true).catch(() => {});
          }
          if (retries > 6) {
            this.db.updateEpisodeState(ep.id, {
              status: 'error',
              statusMessage: probeErr.message,
              torrentHash: null,
              torrentFileIndex: null,
              rejectedHashesJson: JSON.stringify([...rejectedSet]),
            });
            this.#drainQueuedEpisodes();
            return;
          }
          this.db.updateEpisodeState(ep.id, {
            status: 'missing',
            statusMessage: 'Torrent parcial descartado; probando alternativa...',
            torrentHash: null,
            torrentFileIndex: null,
            rejectedHashesJson: JSON.stringify([...rejectedSet]),
          });
          await this.requestEpisodeDownload(ep.id, {
            pin: Boolean(ep.pinned),
            userId: initUid,
            isAutoRetry: true,
          });
          return;
        }
        streams = [];
      }

      const ext = path.extname(effectiveSrcPath) || '.mkv';
      const seasonFolder =
        ep.season_number === 0 ? 'Season 00' : `Season ${pad2(ep.season_number)}`;
      const safeShow = sanitizeFileName(item.title);
      const destFileName = `${safeShow} - S${pad2(ep.season_number)}E${pad2(ep.episode_number)}${ext}`;
      const destPath = path.join(item.folder_path, seasonFolder, destFileName);

      const preferences = getPreferences(this.db, initUid);
      let evalResult = { valid: true, totalAudioTracks: 0, totalSubTracks: 0 };
      let externalSubtitle;
      if (streams.length > 0) {
        evalResult = evaluateMediaStreams(streams, {
          isAnime: Boolean(item.is_anime),
          preferences,
          manualOverride: Boolean(ep.manual_override),
          fileName: targetFile.name,
        });
        const detectedTracks = streams
          .filter((s) => s.codec_type === 'audio' || s.codec_type === 'subtitle')
          .map((s) => ({
            type: s.codec_type,
            lang: s.tags?.language || '',
            langIetf: s.tags?.language_ietf || '',
            title: s.tags?.title || '',
          }));

        logger.info('MEDIA', 'episode.ffprobe', `Resultado ffprobe para S${pad2(ep.season_number)}E${pad2(ep.episode_number)}: valid=${evalResult.valid}`, {
          episodeId: ep.id,
          evalResult,
          detectedTracks,
        });

        if (!evalResult.valid && evalResult.needsExternalSub) {
          this.db.updateEpisodeState(ep.id, {
            status: 'processing',
            statusMessage: 'Buscando o traduciendo subtítulos en español...',
          });
          fs.mkdirSync(path.dirname(destPath), { recursive: true });
          const targetStem = path.basename(targetFile.name, path.extname(targetFile.name)).toLowerCase();
          const localSubtitleCandidates = [
            ...(prepared?.extractedSubtitlePaths || []),
            ...(torrentFiles || [])
              .filter((f) => {
                if (!/\.(srt|ass|ssa|vtt)$/i.test(f.name)) return false;
                if (f.progress !== undefined && f.progress < 0.99) return false;
                if (!ep.torrent_is_pack) return true;
                return path.basename(f.name).toLowerCase().startsWith(targetStem);
              })
              .map((f) => path.join(cfg.downloadsRoot, f.name)),
          ].filter((p) => fs.existsSync(p));
          const subCoords = await this.#resolveEpisodeBroadcastCoords(item, ep);
          const extSub = await fetchExternalSpanishSubtitle({
            dataDir: cfg.dataDir,
            subdlApiKey: cfg.subdlApiKey,
            imdbId: item.imdb_id,
            tmdbId: item.tmdb_id,
            seasonNumber: ep.season_number,
            episodeNumber: ep.episode_number,
            imdbSeasonNumber: subCoords.allowImdbLookup !== false ? subCoords.imdbSeason : ep.season_number,
            imdbEpisodeNumber: subCoords.allowImdbLookup !== false ? subCoords.imdbEpisode : ep.episode_number,
            destVideoPath: destPath,
            releaseName: targetFile.name,
            localSubtitleCandidates,
            sourceVideoPath: effectiveSrcPath,
            streams,
          });
          const currentEp = this.db.getEpisodeById(ep.id);
          if (currentEp?.status !== 'processing' || currentEp.torrent_hash !== ep.torrent_hash) return;
          if (extSub) {
            externalSubtitle = extSub;
            evalResult = { ...evalResult, valid: true, subKind: 'external-es' };
            logger.info('MEDIA', 'episode.external_sub_ok', `Subtítulo externo español listo: ${extSub}`, {
              episodeId: ep.id,
            });
          }
        }

        if (!evalResult.valid) {
          // Rechazar torrent que incumple idioma/subtítulos y probar automáticamente el siguiente candidato
          logger.warn('MEDIA', 'episode.stream_rejected', `Torrent descartado tras ffprobe (${evalResult.reason}). Reintentando con siguiente candidato...`, {
            episodeId: ep.id,
            rejectedHash: ep.torrent_hash,
            reason: evalResult.reason,
          });
          const rejectedSet = new Set(JSON.parse(ep.rejected_hashes_json || '[]').map((h) => String(h).toLowerCase()));
          this.#addRejectedKey(rejectedSet, ep.torrent_hash);
          const hashToClean = ep.torrent_hash;
          const retries = (this.autoRetryCounts.get(`ep:${ep.id}`) || 0) + 1;
          this.autoRetryCounts.set(`ep:${ep.id}`, retries);

          if (
            hashToClean &&
            this.db.countOtherActiveDownloadsUsingHash(hashToClean, ep.id) === 0 &&
            this.db.countOtherActiveMovieDownloadsUsingHash(hashToClean, -1) === 0
          ) {
            await this.qbit.deleteTorrent(hashToClean, true).catch(() => {});
          }

          if (retries > 6) {
            this.db.updateEpisodeState(ep.id, {
              status: 'error',
              statusMessage: evalResult.reason,
              torrentHash: null,
              torrentFileIndex: null,
              rejectedHashesJson: JSON.stringify([...rejectedSet]),
            });
            this.#drainQueuedEpisodes();
            return;
          }

          this.db.updateEpisodeState(ep.id, {
            status: 'missing',
            statusMessage: evalResult.reason,
            torrentHash: null,
            torrentFileIndex: null,
            rejectedHashesJson: JSON.stringify([...rejectedSet]),
          });

          await this.requestEpisodeDownload(ep.id, {
            pin: Boolean(ep.pinned),
            userId: initUid,
            isAutoRetry: true,
          });
          return;
        }
      }

      const latestEpBeforeLink = this.db.getEpisodeById(ep.id);
      if (!latestEpBeforeLink || latestEpBeforeLink.status === 'missing') {
        return;
      }

      hardlinkOrCopy(effectiveSrcPath, destPath);
      if (streams.length > 0) {
        await applyMkvTrackDefaults(destPath, evalResult);
        if (item.is_anime && !evalResult.disableAllFullSubs && (externalSubtitle || evalResult.preferredSubTrackNumber)) {
          await this.#ensureAnimeSubtitle(destPath, {
            streams,
            externalSubtitle,
            trackNumber: evalResult.manualOverride ? null : evalResult.preferredSubTrackNumber,
            language: evalResult.repairSubLang,
          });
        }
      }

      this.db.updateEpisodeState(ep.id, {
        status: 'available',
        statusMessage: 'Disponible en Jellyfin',
        progress: 100,
        downloadSpeed: 0,
        filePath: destPath,
        jellyfinEpisodeId: null,
        rejectedHashesJson: '[]',
        downloadedAt: new Date().toISOString(),
      });
      this.episodeInitiatingUser.delete(ep.id);
      this.autoRetryCounts.delete(`ep:${ep.id}`);

      const updatedEp = this.db.getEpisodeById(ep.id);
      const claimingUsers = this.db.getUsersClaimingEpisode(ep.id);
      for (const claimUid of claimingUsers) {
        if (claimUid !== 'default') {
          await this.linkEpisodeForUser(claimUid, item, updatedEp, { notify: true });
        }
      }

      // Eliminar de qBittorrent en cuanto termine (el archivo ya está seguro por hardlink en _pool y en los perfiles)
      await this.#cleanupCompletedTorrentHash(ep.torrent_hash, torrentFiles, {
        excludeEpisodeId: ep.id,
        itemId: ep.item_id,
        seasonNumber: ep.season_number,
        isPack: Boolean(ep.torrent_is_pack),
      });

      logger.success('ENGINE', 'episode.available', `Capítulo listo para reproducir: ${destPath}`, {
        episodeId: ep.id,
        destPath,
        linkedUsers: claimingUsers.length,
      });

      await this.jellyfin.refreshLibraries();
      this.#drainQueuedEpisodes();
    } finally {
      this.finalizingEpisodeIds.delete(ep.id);
      prepared?.cleanup?.();
    }
  }

  async #finalizeMovieDownload(movie, movieFile, cfg, torrentFiles = []) {
    if (this.finalizingMovieIds.has(movie.id)) return;
    this.finalizingMovieIds.add(movie.id);
    this.db.updateMovieDownloadState(movie.id, {
      status: 'processing',
      progress: Math.floor((movieFile.progress || 0) * 100),
      downloadSpeed: 0,
      statusMessage: 'Verificando audio y subtítulos...',
    });
    const movInitUid = this.movieInitiatingUser.get(movie.id) || this.db.hasOtherUserWantingMovie(movie.id, 'default') || 'default';

    const srcPath = path.join(cfg.downloadsRoot, movieFile.name);
    if (!fs.existsSync(srcPath)) {
      this.finalizingMovieIds.delete(movie.id);
      this.db.updateMovieDownloadState(movie.id, {
        status: 'error',
        statusMessage: `Archivo no encontrado en ${srcPath}`,
      });
      return;
    }

    let prepared = null;
    try {
      let streams = [];
      let effectiveSrcPath = srcPath;
      try {
        prepared = await preparePlayableVideoFile(srcPath, {
          workRoot: cfg.downloadsRoot,
          onStage: (statusMessage) => {
            this.db.updateMovieDownloadState(movie.id, { status: 'processing', statusMessage });
          },
        });
        effectiveSrcPath = prepared.playablePath;
        if (prepared.extracted) {
          logger.info(
            'MEDIA',
            'archive.extracted',
            `Archivo ${prepared.archiveType.toUpperCase()} desempaquetado para película "${movie.title}"${
              prepared.mergedParts > 1 ? ` (${prepared.mergedParts} partes unidas sin recodificar)` : ''
            }: ${path.basename(effectiveSrcPath)}`,
            {
              itemId: movie.id,
              archiveType: prepared.archiveType,
              mergedParts: prepared.mergedParts,
              srcPath,
              playablePath: effectiveSrcPath,
            }
          );
          this.db.updateMovieDownloadState(movie.id, {
            status: 'processing',
            statusMessage: 'Verificando audio y subtítulos...',
          });
        }
        streams = await probeMediaStreams(effectiveSrcPath);
        assertValidProbedVideo(streams);
        if (!movie.manual_override) {
          const durCheck = validateMovieDuration(streams.durationSeconds, movie.runtime_minutes);
          if (!durCheck.valid) {
            const durErr = new Error(durCheck.reason);
            durErr.reasonCode = durCheck.code;
            throw durErr;
          }
        }
      } catch (probeErr) {
        if (probeErr?.code !== 'ENOENT') {
          const isRuntimeMismatch = probeErr?.reasonCode === 'runtime_mismatch';
          logger.warn(
            'MEDIA',
            isRuntimeMismatch ? 'movie.runtime_mismatch' : 'movie.corrupt_file',
            isRuntimeMismatch
              ? `${probeErr.message} Descartando y probando siguiente candidato...`
              : `Película descargada corrupta o con cabecera incompleta (${probeErr.message}). Descartando y probando siguiente candidato...`,
            {
              itemId: movie.id,
              rejectedHash: movie.torrent_hash,
              srcPath,
              durationMin: Number(streams?.durationSeconds) > 0 ? Math.round(Number(streams.durationSeconds) / 60) : null,
              expectedRuntimeMin: movie.runtime_minutes ?? null,
            }
          );
          const rejectedSet = new Set(JSON.parse(movie.rejected_hashes_json || '[]').map((h) => String(h).toLowerCase()));
          this.#addRejectedKey(rejectedSet, movie.torrent_hash);
          const hashToClean = movie.torrent_hash;
          const retries = (this.autoRetryCounts.get(`mov:${movie.id}`) || 0) + 1;
          this.autoRetryCounts.set(`mov:${movie.id}`, retries);
          if (hashToClean) await this.qbit.deleteTorrent(hashToClean, true).catch(() => {});
          if (retries > 6) {
            this.db.updateMovieDownloadState(movie.id, {
              status: 'error',
              statusMessage: probeErr.message,
              torrentHash: null,
              rejectedHashesJson: JSON.stringify([...rejectedSet]),
            });
            return;
          }
          this.db.updateMovieDownloadState(movie.id, {
            status: 'virtual',
            statusMessage: isRuntimeMismatch
              ? 'Archivo de otra película descartado; probando alternativa...'
              : 'Torrent parcial descartado; probando alternativa...',
            torrentHash: null,
            rejectedHashesJson: JSON.stringify([...rejectedSet]),
          });
          await this.requestMovieDownload(movie.tmdb_id, {
            pin: Boolean(movie.pinned),
            userId: movInitUid,
            isAutoRetry: true,
          });
          return;
        }
        streams = [];
      }

      const ext = path.extname(effectiveSrcPath) || '.mkv';
      const safeTitle = sanitizeFileName(movie.title);
      const label = movie.year ? `${safeTitle} (${movie.year})` : safeTitle;
      const destPath = path.join(movie.folder_path, `${label}${ext}`);

      const latestMovBeforeLink = this.db.getCatalogItemById(movie.id);
      if (!latestMovBeforeLink || latestMovBeforeLink.status === 'virtual') {
        return;
      }

      if (streams.length > 0) {
        const preferences = getPreferences(this.db, movInitUid);
        let externalSubtitle;
        let evalResult = evaluateMediaStreams(streams, {
          isAnime: Boolean(movie.is_anime),
          preferences,
          manualOverride: Boolean(movie.manual_override),
          fileName: movieFile.name,
        });
        const detectedTracks = streams
          .filter((s) => s.codec_type === 'audio' || s.codec_type === 'subtitle')
          .map((s) => ({
            type: s.codec_type,
            lang: s.tags?.language || '',
            langIetf: s.tags?.language_ietf || '',
            title: s.tags?.title || '',
          }));
        logger.info('MEDIA', 'movie.ffprobe', `Resultado ffprobe para película "${movie.title}": valid=${evalResult.valid}`, {
          itemId: movie.id,
          durationMin: Number(streams?.durationSeconds) > 0 ? Math.round(Number(streams.durationSeconds) / 60) : null,
          expectedRuntimeMin: movie.runtime_minutes ?? null,
          evalResult,
          detectedTracks,
        });
        if (!evalResult.valid && evalResult.needsExternalSub) {
          this.db.updateMovieDownloadState(movie.id, {
            status: 'processing',
            statusMessage: 'Buscando o traduciendo subtítulos en español...',
          });
          fs.mkdirSync(path.dirname(destPath), { recursive: true });
          const localSubtitleCandidates = [
            ...(prepared?.extractedSubtitlePaths || []),
            ...(torrentFiles || [])
              .filter((f) => /\.(srt|ass|ssa|vtt)$/i.test(f.name) && (f.progress === undefined || f.progress >= 0.99))
              .map((f) => path.join(cfg.downloadsRoot, f.name)),
          ].filter((p) => fs.existsSync(p));
          const extSub = await fetchExternalSpanishSubtitle({
            subdlApiKey: cfg.subdlApiKey,
            imdbId: movie.imdb_id,
            tmdbId: movie.tmdb_id,
            destVideoPath: destPath,
            releaseName: movieFile.name,
            localSubtitleCandidates,
            sourceVideoPath: effectiveSrcPath,
            streams,
          });
          const currentMovie = this.db.getCatalogItemById(movie.id);
          if (currentMovie?.status !== 'processing' || currentMovie.torrent_hash !== movie.torrent_hash) return;
          if (extSub) {
            externalSubtitle = extSub;
            evalResult = { ...evalResult, valid: true, subKind: 'external-es' };
            logger.info('MEDIA', 'movie.external_sub_ok', `Subtítulo externo español listo para película: ${extSub}`, {
              itemId: movie.id,
            });
          }
        }

        if (!evalResult.valid) {
          logger.warn('MEDIA', 'movie.stream_rejected', `Película descartada tras ffprobe (${evalResult.reason}). Reintentando con siguiente candidato...`, {
            itemId: movie.id,
            rejectedHash: movie.torrent_hash,
            reason: evalResult.reason,
          });
          const rejectedSet = new Set(JSON.parse(movie.rejected_hashes_json || '[]').map((h) => String(h).toLowerCase()));
          this.#addRejectedKey(rejectedSet, movie.torrent_hash);
          const hashToClean = movie.torrent_hash;
          const retries = (this.autoRetryCounts.get(`mov:${movie.id}`) || 0) + 1;
          this.autoRetryCounts.set(`mov:${movie.id}`, retries);
          if (hashToClean) await this.qbit.deleteTorrent(hashToClean, true).catch(() => {});
          if (retries > 6) {
            this.db.updateMovieDownloadState(movie.id, {
              status: 'error',
              statusMessage: evalResult.reason,
              torrentHash: null,
              rejectedHashesJson: JSON.stringify([...rejectedSet]),
            });
            return;
          }
          this.db.updateMovieDownloadState(movie.id, {
            status: 'virtual',
            statusMessage: evalResult.reason,
            torrentHash: null,
            rejectedHashesJson: JSON.stringify([...rejectedSet]),
          });
          await this.requestMovieDownload(movie.tmdb_id, {
            pin: Boolean(movie.pinned),
            userId: movInitUid,
            isAutoRetry: true,
          });
          return;
        }

        const latestMovBeforeLink2 = this.db.getCatalogItemById(movie.id);
        if (!latestMovBeforeLink2 || latestMovBeforeLink2.status === 'virtual') {
          return;
        }

        writeMovieNfo(movie.folder_path, {
          tmdbId: movie.tmdb_id,
          imdbId: movie.imdb_id,
          title: movie.title,
          originalTitle: movie.original_title,
          year: movie.year,
          overview: movie.overview,
          posterUrl: movie.poster_url,
        });
        hardlinkOrCopy(effectiveSrcPath, destPath);
        await applyMkvTrackDefaults(destPath, evalResult);
        if (movie.is_anime && !evalResult.disableAllFullSubs && (externalSubtitle || evalResult.preferredSubTrackNumber)) {
          await this.#ensureAnimeSubtitle(destPath, {
            streams,
            externalSubtitle,
            trackNumber: evalResult.manualOverride ? null : evalResult.preferredSubTrackNumber,
            language: evalResult.repairSubLang,
          });
        }
      } else {
        const latestMovBeforeLink2 = this.db.getCatalogItemById(movie.id);
        if (!latestMovBeforeLink2 || latestMovBeforeLink2.status === 'virtual') {
          return;
        }

        writeMovieNfo(movie.folder_path, {
          tmdbId: movie.tmdb_id,
          imdbId: movie.imdb_id,
          title: movie.title,
          originalTitle: movie.original_title,
          year: movie.year,
          overview: movie.overview,
          posterUrl: movie.poster_url,
        });
        hardlinkOrCopy(effectiveSrcPath, destPath);
      }

      this.db.updateMovieDownloadState(movie.id, {
        status: 'available',
        statusMessage: 'Disponible en Jellyfin',
        progress: 100,
        downloadSpeed: 0,
        filePath: destPath,
        rejectedHashesJson: '[]',
        downloadedAt: new Date().toISOString(),
      });
      this.movieInitiatingUser.delete(movie.id);
      this.autoRetryCounts.delete(`mov:${movie.id}`);

      const updatedMovie = this.db.getCatalogItemById(movie.id);
      const claimingUsers = this.db.getUsersClaimingItem(movie.id);
      for (const claimUid of claimingUsers) {
        if (claimUid !== 'default') {
          await this.linkMovieForUser(claimUid, updatedMovie, { notify: true });
        }
      }

      // Eliminar de qBittorrent en cuanto termine para no quedar en semilla (el archivo ya vive en _pool y perfiles)
      await this.#cleanupCompletedTorrentHash(movie.torrent_hash, torrentFiles, {
        excludeMovieId: movie.id,
        isPack: false,
      });

      logger.success('ENGINE', 'movie.available', `Película lista para reproducir: ${destPath}`, {
        itemId: movie.id,
        destPath,
        linkedUsers: claimingUsers.length,
      });

      await this.jellyfin.refreshLibraries();
    } finally {
      this.finalizingMovieIds.delete(movie.id);
      prepared?.cleanup?.();
    }
  }

  /**
   * Quita el episodio del perfil del usuario indicado (o de todos los perfiles + servidor si
   * `forceServerDelete === true` o `userId === 'default'`), y borra el archivo físico de `_pool`
   * y qBittorrent en cuanto ningún usuario activo lo tenga enlazado ni pedido.
   */
  async deleteEpisodeMedia(episodeId, { userId = 'default', forceServerDelete = false, skipRefresh = false } = {}) {
    const uid = SebiDatabase.normalizeUserId(userId);
    const cfg = this.getConfig();
    const ep = this.db.getEpisodeById(Number(episodeId));
    if (!ep) return null;
    const item = this.db.getCatalogItemById(ep.item_id);

    if (!forceServerDelete && uid !== 'default') {
      await this.unlinkEpisodeForUser(uid, item, ep, { notify: true, clearPin: true });
      if (this.db.hasAnyActiveUserClaimOnEpisode(ep.id)) {
        if (!skipRefresh) await this.jellyfin.refreshLibraries();
        return this.db.getEpisodeById(ep.id);
      }
    } else {
      const targetUsers = new Set(this.db.getAllUsersForEpisode(ep.id));
      if (uid !== 'default') targetUsers.add(uid);
      for (const claimUid of targetUsers) {
        await this.unlinkEpisodeForUser(claimUid, item, ep, { notify: true, clearPin: true });
      }
    }

    const oldFilePath = ep.file_path;
    const oldHash = ep.torrent_hash;
    const oldFileIdx = ep.torrent_file_index;

    if (oldFilePath) {
      if (fs.existsSync(oldFilePath)) {
        fs.rmSync(oldFilePath, { force: true });
      }
      const dir = path.dirname(oldFilePath);
      const basePrefix = path.basename(oldFilePath, path.extname(oldFilePath));
      if (fs.existsSync(dir)) {
        for (const f of fs.readdirSync(dir)) {
          if (f.startsWith(basePrefix)) {
            fs.rmSync(path.join(dir, f), { force: true });
          }
        }
      }
    }

    this.db.updateEpisodeState(ep.id, {
      status: 'missing',
      statusMessage: null,
      progress: 0,
      downloadSpeed: 0,
      pinned: false,
      torrentHash: null,
      torrentFileIndex: null,
      torrentIsPack: false,
      filePath: null,
      jellyfinEpisodeId: null,
      downloadedAt: null,
    });

    if (oldHash) {
      const othersCount =
        this.db.countOtherActiveDownloadsUsingHash(oldHash, ep.id) +
        this.db.countOtherActiveMovieDownloadsUsingHash(oldHash, -1);
      if (othersCount === 0) {
        const files =
          typeof this.qbit?.getTorrentFiles === 'function'
            ? await this.qbit.getTorrentFiles(oldHash).catch(() => [])
            : [];
        this.#clearCompletedHashRefs(oldHash);
        await this.qbit.deleteTorrent(oldHash, true).catch(() => {});
        this.#purgeDownloadFiles(
          files.map((f) => f.name),
          oldHash
        );
      } else if (Number.isInteger(oldFileIdx)) {
        try {
          const files = await this.qbit.getTorrentFiles(oldHash);
          const fObj = files.find((f) => f.index === oldFileIdx);
          await this.#syncPackPriorities(oldHash);
          if (fObj) {
            const dlFilePath = path.join(cfg.downloadsRoot, fObj.name);
            if (fs.existsSync(dlFilePath)) {
              fs.rmSync(dlFilePath, { force: true });
            }
          }
        } catch {
          // Ignorar si ya no está en qBittorrent
        }
      }
    }

    if (oldFilePath) {
      await this.jellyfin.notifyMediaUpdated(oldFilePath, 'Deleted').catch(() => {});
    }
    if (!skipRefresh) await this.jellyfin.refreshLibraries();
    return this.db.getEpisodeById(ep.id);
  }

  async deleteMovieMedia(itemId, { userId = 'default', forceServerDelete = false } = {}) {
    const uid = SebiDatabase.normalizeUserId(userId);
    const movie = this.db.getCatalogItemById(Number(itemId));
    if (!movie) return null;

    if (!forceServerDelete && uid !== 'default') {
      await this.unlinkMovieForUser(uid, movie, { notify: true });
      if (this.db.hasAnyActiveUserClaimOnMovie(movie.id)) {
        await this.jellyfin.refreshLibraries();
        return this.getRichCatalogItem(movie.id, { userId: uid });
      }
    } else {
      const targetUsers = new Set(this.db.getAllUsersForItem(movie.id));
      if (uid !== 'default') targetUsers.add(uid);
      for (const claimUid of targetUsers) {
        await this.unlinkMovieForUser(claimUid, movie, { notify: true });
      }
    }

    const oldFolderPath = movie.folder_path;

    if (movie.torrent_hash) {
      const activeOthers =
        this.db.countOtherActiveDownloadsUsingHash(movie.torrent_hash, -1) +
        this.db.countOtherActiveMovieDownloadsUsingHash(movie.torrent_hash, movie.id);
      if (activeOthers === 0) {
        const files =
          typeof this.qbit?.getTorrentFiles === 'function'
            ? await this.qbit.getTorrentFiles(movie.torrent_hash).catch(() => [])
            : [];
        await this.qbit.deleteTorrent(movie.torrent_hash, true).catch(() => {});
        this.#purgeDownloadFiles(
          files.map((f) => f.name),
          movie.torrent_hash
        );
      }
    }
    if (oldFolderPath && fs.existsSync(oldFolderPath)) {
      fs.rmSync(oldFolderPath, { recursive: true, force: true });
    }

    this.db.updateMovieDownloadState(movie.id, {
      status: 'virtual',
      statusMessage: null,
      progress: 0,
      downloadSpeed: 0,
      pinned: false,
      torrentHash: null,
      torrentFileIndex: null,
      filePath: null,
      jellyfinId: null,
      downloadedAt: null,
    });

    if (oldFolderPath) {
      await this.jellyfin.notifyMediaUpdated(oldFolderPath, 'Deleted').catch(() => {});
    }
    await this.jellyfin.refreshLibraries();
    return this.getRichCatalogItem(movie.id, { userId: uid });
  }

  /**
   * Elimina todos los episodios descargados de una serie o anime (ya sea solo del perfil de
   * un usuario concreto o completamente del servidor y de todos los perfiles).
   */
  async deleteSeriesMedia(itemId, { userId = 'default', forceServerDelete = false } = {}) {
    const uid = SebiDatabase.normalizeUserId(userId);
    const item = this.db.getCatalogItemById(Number(itemId));
    if (!item || item.media_type !== 'tv') return { deletedEpisodes: 0 };

    const targetUsers = new Set();
    if (!forceServerDelete && uid !== 'default') {
      targetUsers.add(uid);
      this.db.clearUserSeriesPins(uid, item.id);
    } else {
      for (const u of this.db.getAllUsersForItem(item.id)) targetUsers.add(u);
      if (uid !== 'default') targetUsers.add(uid);
      this.db.setPinItem(item.id, false);
      for (const u of targetUsers) {
        this.db.clearUserSeriesPins(u, item.id);
      }
    }

    const eps = this.db.getEpisodesByItem(item.id);
    let deletedEpisodes = 0;
    for (const ep of eps) {
      const hasFileOrState = ep.status === 'available' || Boolean(ep.file_path);
      const userHasEp =
        !forceServerDelete && uid !== 'default'
          ? Boolean(this.db.getUserEpisode(uid, ep.id)?.linked)
          : hasFileOrState;
      if (!userHasEp && !forceServerDelete) continue;
      if (!hasFileOrState && !userHasEp) continue;
      await this.deleteEpisodeMedia(ep.id, {
        userId: forceServerDelete ? 'default' : uid,
        forceServerDelete,
        skipRefresh: true,
      });
      deletedEpisodes++;
    }

    for (const u of targetUsers) {
      const remaining = this.db.countUserLinkedEpisodesForItem(u, item.id);
      if (remaining === 0) {
        const userShowDir = this.getUserItemFolderPath(u, item);
        if (userShowDir && fs.existsSync(userShowDir)) {
          fs.rmSync(userShowDir, { recursive: true, force: true });
        }
        this.db.setUserItemState(u, item.id, { linked: false, wanted: false, pinned: false });
        if (userShowDir) {
          await this.jellyfin.notifyMediaUpdated(userShowDir, 'Deleted').catch(() => {});
        }
      }
    }

    await this.jellyfin.refreshLibraries();
    return { deletedEpisodes, itemId: item.id, title: item.title };
  }

  async deleteOrphanDownload(entryName) {
    const clean = String(entryName || '').trim();
    if (!clean || clean === '.' || clean === '..' || path.basename(clean) !== clean) {
      throw new Error('Nombre de archivo o carpeta de descarga no válido.');
    }
    const cfg = this.getConfig();
    if (!cfg.downloadsRoot || !fs.existsSync(cfg.downloadsRoot)) {
      return { deleted: false };
    }
    const dlRoot = path.resolve(cfg.downloadsRoot);
    const target = path.resolve(dlRoot, clean);
    if (target === dlRoot || !target.startsWith(dlRoot + path.sep) || !fs.existsSync(target)) {
      return { deleted: false };
    }

    // Proteger descargas activas en qBittorrent para nunca borrar un archivo que se está bajando ahora mismo
    const torrents =
      typeof this.qbit?.getTorrents === 'function' ? await this.qbit.getTorrents().catch(() => []) : [];
    for (const t of torrents) {
      const contentPath = String(t.content_path || '').replace(/\\/g, '/');
      const savePath = String(t.save_path || '').replace(/\\/g, '/');
      if (
        contentPath.endsWith(`/${clean}`) ||
        contentPath.includes(`/${clean}/`) ||
        (t.name && String(t.name) === clean && savePath)
      ) {
        throw new Error('Esta carpeta pertenece a una descarga activa en qBittorrent.');
      }
    }

    fs.rmSync(target, { recursive: true, force: true });
    return { deleted: true, entryName: clean };
  }

  async deleteOrphanPoolFolder(category, folderName) {
    const allowedCats = new Set(['movies', 'series', 'anime']);
    const cleanCat = String(category || '').trim();
    const cleanFolder = String(folderName || '').trim();
    if (!allowedCats.has(cleanCat) || !cleanFolder || cleanFolder === '.' || cleanFolder === '..' || path.basename(cleanFolder) !== cleanFolder) {
      throw new Error('Ruta de carpeta en _pool no válida.');
    }
    const cfg = this.getConfig();
    const poolCatRoot = path.resolve(cfg.mediaRoot, '_pool', cleanCat);
    const target = path.resolve(poolCatRoot, cleanFolder);
    if (target === poolCatRoot || !target.startsWith(poolCatRoot + path.sep) || !fs.existsSync(target)) {
      return { deleted: false };
    }
    fs.rmSync(target, { recursive: true, force: true });
    await this.jellyfin.notifyMediaUpdated(target, 'Deleted').catch(() => {});
    await this.jellyfin.refreshLibraries();
    return { deleted: true, category: cleanCat, folderName: cleanFolder };
  }

  /**
   * Elimina de forma segura en `/data/downloads` cualquier archivo parcial descargado (50%, `.!qB`, `.parts`)
   * y carpetas contenedoras vacías sin tocar jamás `/data/library/_pool` ni los capítulos ya disponibles.
   */
  #purgeDownloadFiles(relNames = [], hashHint = null) {
    const dlRootRaw = this.getConfig().downloadsRoot;
    if (!dlRootRaw || !fs.existsSync(dlRootRaw)) return;
    const dlRoot = path.resolve(dlRootRaw);
    const parentDirs = new Set();
    const cleanHash = hashHint ? String(hashHint).toLowerCase() : null;

    for (const rel of relNames) {
      if (!rel) continue;
      const absTarget = path.resolve(dlRoot, rel);
      if (absTarget === dlRoot || !absTarget.startsWith(dlRoot + path.sep)) continue;
      for (const candidate of [absTarget, `${absTarget}.!qB`]) {
        try {
          if (fs.existsSync(candidate)) fs.rmSync(candidate, { force: true });
        } catch {
          // Ignorar si ya fue eliminado por qBittorrent
        }
      }
      let curDir = path.dirname(absTarget);
      while (curDir.length > dlRoot.length && curDir.startsWith(dlRoot + path.sep)) {
        parentDirs.add(curDir);
        curDir = path.dirname(curDir);
      }
    }

    if (cleanHash) {
      for (const dirToScan of [dlRoot, ...parentDirs]) {
        try {
          if (!fs.existsSync(dirToScan)) continue;
          for (const entry of fs.readdirSync(dirToScan)) {
            const low = entry.toLowerCase();
            if (low.endsWith('.parts') && low.includes(cleanHash)) {
              fs.rmSync(path.join(dirToScan, entry), { force: true });
            }
          }
        } catch {
          // Ignorar errores transitorios
        }
      }
    }

    // Limpiar subcarpetas de torrent que hayan quedado vacías (de más profunda a más superficial)
    const sortedDirs = [...parentDirs].sort((a, b) => b.length - a.length);
    for (const dir of sortedDirs) {
      try {
        if (!fs.existsSync(dir)) continue;
        const left = fs.readdirSync(dir);
        if (left.length === 0) {
          fs.rmdirSync(dir);
        }
      } catch {
        // Si aún contiene archivos activos de otro capítulo del pack, se conserva
      }
    }
  }

  async #cleanupCancelledTorrentHash(oldHash, cancelledFileIndices = []) {
    if (!oldHash) return;
    const files =
      typeof this.qbit?.getTorrentFiles === 'function'
        ? await this.qbit.getTorrentFiles(oldHash).catch(() => [])
        : [];
    const activeOthers = this.db.countOtherActiveDownloadsUsingHash(oldHash, -1);

    if (activeOthers === 0) {
      // Ningún otro capítulo está descargándose ni en pausa sobre este torrent
      // (los ya 'available' viven seguros por hardlink en _pool, así que borrar de /downloads no los toca)
      this.db.db
        .prepare('UPDATE episodes SET torrent_hash = NULL, torrent_file_index = NULL WHERE torrent_hash = ?')
        .run(oldHash);
      if (typeof this.qbit?.deleteTorrent === 'function') {
        await this.qbit.deleteTorrent(oldHash, true).catch(() => {});
      }
      this.#purgeDownloadFiles(
        files.map((f) => f.name),
        oldHash
      );
    } else {
      await this.#syncPackPriorities(oldHash).catch(() => {});
      const idxSet = new Set(cancelledFileIndices.filter((idx) => Number.isInteger(idx)));
      if (idxSet.size > 0 && files.length > 0) {
        const targetNames = files.filter((f) => idxSet.has(f.index)).map((f) => f.name);
        this.#purgeDownloadFiles(targetNames, null);
      }
      const runningCount =
        this.db.db
          .prepare(
            "SELECT COUNT(*) AS cnt FROM episodes WHERE torrent_hash = ? AND status IN ('downloading', 'processing')"
          )
          .get(oldHash)?.cnt || 0;
      if (runningCount === 0 && typeof this.qbit?.pauseTorrents === 'function') {
        await this.qbit.pauseTorrents([oldHash]).catch(() => {});
      }
    }
  }

  #relaxBatchPinsAfterCancel(uid, itemId, seasonNumber = null) {
    const allEps = this.db.getEpisodesByItem(Number(itemId));
    if (uid === 'default') {
      const it = this.db.getCatalogItemById(Number(itemId));
      const sea =
        seasonNumber !== null
          ? this.db.db
              .prepare('SELECT pinned FROM seasons WHERE item_id = ? AND season_number = ?')
              .get(Number(itemId), Number(seasonNumber))
          : null;
      if (it?.pinned || sea?.pinned) {
        for (const e of allEps) {
          if (e.status === 'available') this.db.updateEpisodeState(e.id, { pinned: true });
        }
        if (it?.pinned) this.db.db.prepare('UPDATE catalog_items SET pinned = 0 WHERE id = ?').run(Number(itemId));
        if (seasonNumber !== null && sea?.pinned) {
          this.db.db
            .prepare('UPDATE seasons SET pinned = 0 WHERE item_id = ? AND season_number = ?')
            .run(Number(itemId), Number(seasonNumber));
        }
      }
    } else {
      const uIt = this.db.getUserItem(uid, Number(itemId));
      const uSea =
        seasonNumber !== null
          ? this.db.db
              .prepare('SELECT pinned FROM user_seasons WHERE user_id = ? AND item_id = ? AND season_number = ?')
              .get(uid, Number(itemId), Number(seasonNumber))
          : null;
      if (uIt?.pinned || uSea?.pinned) {
        const uEpsMap = this.db.getUserEpisodesMap(uid, Number(itemId));
        for (const e of allEps) {
          if (e.status === 'available' && uEpsMap.get(e.id)?.linked) {
            this.db.setUserEpisodeState(uid, e.id, Number(itemId), { pinned: true });
          }
        }
        if (uIt?.pinned) this.db.setUserItemState(uid, Number(itemId), { pinned: false });
        if (seasonNumber !== null && uSea?.pinned) {
          this.db.db
            .prepare('UPDATE user_seasons SET pinned = 0 WHERE user_id = ? AND item_id = ? AND season_number = ?')
            .run(uid, Number(itemId), Number(seasonNumber));
        }
      }
      const stillWanted = this.db.db
        .prepare('SELECT 1 FROM user_episodes WHERE user_id = ? AND item_id = ? AND wanted = 1 LIMIT 1')
        .get(uid, Number(itemId));
      if (!stillWanted) {
        this.db.setUserItemState(uid, Number(itemId), { wanted: false });
      }
    }
  }

  #drainQueuedEpisodes() {
    if (this.queueDrainRunning) return;
    this.queueDrainRunning = true;
    (async () => {
      try {
        while (true) {
          const activeTorrentsCount =
            this.db.db
              .prepare(
                `SELECT COUNT(DISTINCT COALESCE(torrent_hash, 'ep:' || id)) AS cnt
                 FROM episodes
                 WHERE status IN ('searching', 'downloading', 'processing')`
              )
              .get()?.cnt || 0;
          const activeEpisodesCount =
            this.db.db
              .prepare(
                `SELECT COUNT(*) AS cnt
                 FROM episodes
                 WHERE status IN ('searching', 'downloading', 'processing')`
              )
              .get()?.cnt || 0;
          if (activeTorrentsCount >= 3 || activeEpisodesCount >= 4) break;

          const nextEp = this.db.db
            .prepare(
              `SELECT * FROM episodes
               WHERE status = 'queued'
               ORDER BY item_id ASC, season_number ASC, episode_number ASC
               LIMIT 1`
            )
            .get();
          if (!nextEp) break;
          const epUid =
            this.episodeInitiatingUser.get(nextEp.id) ||
            this.db.hasOtherUserWantingEpisode(nextEp.id, '__none__') ||
            'default';
          const pin = this.db.isEpisodePinnedForUser(epUid, nextEp);
          try {
            await this.requestEpisodeDownload(nextEp.id, { pin, userId: epUid, fromQueue: true });
          } catch (err) {
            console.error(`[SebiTV] Error drenando cola Ep ${nextEp.id}:`, err.message);
          }
        }
      } finally {
        this.queueDrainRunning = false;
      }
    })();
  }

  #matchesUserScopeForEpisode(uid, ep, { itemId = null, seasonNumber = null } = {}) {
    if (itemId !== null && itemId !== undefined && Number(ep.item_id) !== Number(itemId)) return false;
    if (seasonNumber !== null && seasonNumber !== undefined && Number(ep.season_number) !== Number(seasonNumber)) {
      return false;
    }
    if (uid === 'default') return true;
    return Boolean(this.db.getUserEpisode(uid, ep.id)?.wanted);
  }

  #matchesUserScopeForMovie(uid, mov, { itemId = null } = {}) {
    if (itemId !== null && itemId !== undefined && Number(mov.id) !== Number(itemId)) return false;
    if (uid === 'default') return true;
    return Boolean(this.db.getUserItem(uid, mov.id)?.wanted);
  }

  async pauseDownload({ kind, id, userId = 'default' }) {
    const uid = SebiDatabase.normalizeUserId(userId);
    if (kind === 'movie') {
      const movie = this.db.getCatalogItemById(Number(id));
      if (!movie || !['downloading', 'searching', 'queued'].includes(movie.status)) return { paused: false };
      if (uid !== 'default' && this.db.hasOtherUserWantingMovie(movie.id, uid)) return { paused: false };
      if (movie.torrent_hash) {
        this.stalledTracker.delete(`mov:${movie.id}:${movie.torrent_hash.toLowerCase()}`);
        if (typeof this.qbit?.pauseTorrents === 'function') {
          await this.qbit.pauseTorrents([movie.torrent_hash]).catch(() => {});
        }
      }
      this.db.updateMovieDownloadState(movie.id, {
        status: 'paused',
        statusMessage: 'En pausa',
        downloadSpeed: 0,
      });
      return { paused: true };
    }

    const ep = this.db.getEpisodeById(Number(id));
    if (!ep || !['downloading', 'searching', 'queued'].includes(ep.status)) return { paused: false };
    if (uid !== 'default' && this.db.hasOtherUserWantingEpisode(ep.id, uid)) return { paused: false };

    this.db.updateEpisodeState(ep.id, {
      status: 'paused',
      statusMessage: 'En pausa',
      downloadSpeed: 0,
    });

    if (ep.torrent_hash) {
      this.stalledTracker.delete(`ep:${ep.id}:${ep.torrent_hash.toLowerCase()}`);
      const stillRunningOnHash =
        this.db.db
          .prepare(
            "SELECT COUNT(*) AS cnt FROM episodes WHERE torrent_hash = ? AND status IN ('downloading', 'processing')"
          )
          .get(ep.torrent_hash)?.cnt || 0;
      if (stillRunningOnHash === 0) {
        if (typeof this.qbit?.pauseTorrents === 'function') {
          await this.qbit.pauseTorrents([ep.torrent_hash]).catch(() => {});
        }
      } else {
        await this.#syncPackPriorities(ep.torrent_hash).catch(() => {});
      }
    }
    return { paused: true };
  }

  async pauseAllDownloads({ userId = 'default', itemId = null, seasonNumber = null } = {}) {
    const uid = SebiDatabase.normalizeUserId(userId);
    const eps = this.db
      .getActiveEpisodeDownloads()
      .filter(
        (e) =>
          ['downloading', 'searching', 'queued'].includes(e.status) &&
          this.#matchesUserScopeForEpisode(uid, e, { itemId, seasonNumber })
      );
    const movies =
      seasonNumber !== null && seasonNumber !== undefined
        ? []
        : this.db
            .getActiveMovieDownloads()
            .filter(
              (m) =>
                ['downloading', 'searching', 'queued'].includes(m.status) &&
                this.#matchesUserScopeForMovie(uid, m, { itemId })
            );

    const touchedHashes = new Set();
    let count = 0;

    for (const ep of eps) {
      if (uid !== 'default' && this.db.hasOtherUserWantingEpisode(ep.id, uid)) continue;
      if (ep.torrent_hash) {
        this.stalledTracker.delete(`ep:${ep.id}:${ep.torrent_hash.toLowerCase()}`);
        touchedHashes.add(ep.torrent_hash);
      }
      this.db.updateEpisodeState(ep.id, {
        status: 'paused',
        statusMessage: 'En pausa',
        downloadSpeed: 0,
      });
      count++;
    }

    for (const mov of movies) {
      if (uid !== 'default' && this.db.hasOtherUserWantingMovie(mov.id, uid)) continue;
      if (mov.torrent_hash) {
        this.stalledTracker.delete(`mov:${mov.id}:${mov.torrent_hash.toLowerCase()}`);
        touchedHashes.add(mov.torrent_hash);
      }
      this.db.updateMovieDownloadState(mov.id, {
        status: 'paused',
        statusMessage: 'En pausa',
        downloadSpeed: 0,
      });
      count++;
    }

    const hashesToStop = [];
    for (const h of touchedHashes) {
      const stillRunning =
        this.db.db
          .prepare(
            "SELECT COUNT(*) AS cnt FROM episodes WHERE torrent_hash = ? AND status IN ('downloading', 'processing')"
          )
          .get(h)?.cnt || 0;
      if (stillRunning === 0) {
        hashesToStop.push(h);
      } else {
        await this.#syncPackPriorities(h).catch(() => {});
      }
    }
    if (hashesToStop.length > 0 && typeof this.qbit?.pauseTorrents === 'function') {
      await this.qbit.pauseTorrents(hashesToStop).catch(() => {});
    }

    return { pausedCount: count };
  }

  async resumeDownload({ kind, id, userId = 'default' }) {
    const uid = SebiDatabase.normalizeUserId(userId);
    if (kind === 'movie') {
      const movie = this.db.getCatalogItemById(Number(id));
      if (!movie || movie.status !== 'paused') return { resumed: false };
      const tor =
        movie.torrent_hash && typeof this.qbit?.getTorrentByHash === 'function'
          ? await this.qbit.getTorrentByHash(movie.torrent_hash).catch(() => null)
          : movie.torrent_hash
            ? { hash: movie.torrent_hash }
            : null;
      if (movie.torrent_hash && tor) {
        this.stalledTracker.set(`mov:${movie.id}:${movie.torrent_hash.toLowerCase()}`, Date.now());
        this.db.updateMovieDownloadState(movie.id, {
          status: 'downloading',
          statusMessage: `Descargando ${Math.floor(movie.progress || 0)}%`,
        });
        if (typeof this.qbit?.resumeTorrents === 'function') {
          await this.qbit.resumeTorrents([movie.torrent_hash]).catch(() => {});
        }
      } else {
        this.db.updateMovieDownloadState(movie.id, { status: 'virtual', torrentHash: null });
        this.requestMovieDownload(movie.tmdb_id, {
          pin: Boolean(movie.pinned),
          userId: this.movieInitiatingUser.get(movie.id) || uid,
        }).catch(() => {});
      }
      return { resumed: true };
    }

    const ep = this.db.getEpisodeById(Number(id));
    if (!ep || ep.status !== 'paused') return { resumed: false };
    const tor =
      ep.torrent_hash && typeof this.qbit?.getTorrentByHash === 'function'
        ? await this.qbit.getTorrentByHash(ep.torrent_hash).catch(() => null)
        : ep.torrent_hash
          ? { hash: ep.torrent_hash }
          : null;
    if (ep.torrent_hash && tor) {
      this.stalledTracker.set(`ep:${ep.id}:${ep.torrent_hash.toLowerCase()}`, Date.now());
      this.db.updateEpisodeState(ep.id, {
        status: 'downloading',
        statusMessage: `Descargando ${Math.floor(ep.progress || 0)}%`,
      });
      if (ep.torrent_is_pack) {
        await this.#syncPackPriorities(ep.torrent_hash).catch(() => {});
      }
      if (typeof this.qbit?.resumeTorrents === 'function') {
        await this.qbit.resumeTorrents([ep.torrent_hash]).catch(() => {});
      }
    } else {
      this.db.updateEpisodeState(ep.id, {
        status: 'queued',
        statusMessage: 'En cola',
        torrentHash: null,
        torrentFileIndex: null,
      });
      this.#drainQueuedEpisodes();
    }
    return { resumed: true };
  }

  async resumeAllDownloads({ userId = 'default', itemId = null, seasonNumber = null } = {}) {
    const uid = SebiDatabase.normalizeUserId(userId);
    const eps = this.db
      .getActiveEpisodeDownloads()
      .filter((e) => e.status === 'paused' && this.#matchesUserScopeForEpisode(uid, e, { itemId, seasonNumber }));
    const movies =
      seasonNumber !== null && seasonNumber !== undefined
        ? []
        : this.db
            .getActiveMovieDownloads()
            .filter((m) => m.status === 'paused' && this.#matchesUserScopeForMovie(uid, m, { itemId }));

    let count = 0;
    for (const ep of eps) {
      const r = await this.resumeDownload({ kind: 'episode', id: ep.id, userId: uid });
      if (r.resumed) count++;
    }
    for (const mov of movies) {
      const r = await this.resumeDownload({ kind: 'movie', id: mov.id, userId: uid });
      if (r.resumed) count++;
    }
    return { resumedCount: count };
  }

  /**
   * Cancela una descarga en curso / en cola / en pausa SIN tocar jamás capítulos/películas ya disponibles (`available`),
   * y eliminando silenciosamente el 100% de archivos parciales (`.mkv`, `.!qB`, `.parts`) en `/data/downloads`.
   */
  async cancelDownload({ kind, id, userId = 'default' }) {
    const uid = SebiDatabase.normalizeUserId(userId);
    if (kind === 'movie') {
      const movie = this.db.getCatalogItemById(Number(id));
      if (!movie || movie.status === 'available' || movie.status === 'virtual') {
        return { cancelled: false };
      }
      if (uid !== 'default') {
        this.db.setUserItemState(uid, movie.id, { linked: false, wanted: false, pinned: false });
        const otherUid = this.db.hasOtherUserWantingMovie(movie.id, uid);
        if (otherUid) {
          this.movieInitiatingUser.set(movie.id, otherUid);
          return { cancelled: true };
        }
      } else {
        for (const u of this.db.getUsersClaimingItem(movie.id)) {
          if (u !== 'default') this.db.setUserItemState(u, movie.id, { linked: false, wanted: false, pinned: false });
        }
      }

      const oldHash = movie.torrent_hash;
      this.movieInitiatingUser.delete(movie.id);
      this.autoRetryCounts.delete(`mov:${movie.id}`);
      if (oldHash) {
        this.stalledTracker.delete(`mov:${movie.id}:${oldHash.toLowerCase()}`);
        this.noAltSlowKeys.delete(`mov:${movie.id}:${oldHash.toLowerCase()}`);
      }
      this.db.updateMovieDownloadState(movie.id, {
        status: 'virtual',
        statusMessage: null,
        progress: 0,
        downloadSpeed: 0,
        pinned: false,
        torrentHash: null,
        torrentFileIndex: null,
        manualOverride: false,
        filePath: null,
      });
      await this.#cleanupCancelledTorrentHash(oldHash, []);
      return { cancelled: true };
    }

    const ep = this.db.getEpisodeById(Number(id));
    if (!ep || ep.status === 'available' || ep.status === 'missing') {
      return { cancelled: false };
    }

    if (uid !== 'default') {
      this.db.setUserEpisodeState(uid, ep.id, ep.item_id, { linked: false, wanted: false, pinned: false });
      this.#relaxBatchPinsAfterCancel(uid, ep.item_id, ep.season_number);
      const otherUid = this.db.hasOtherUserWantingEpisode(ep.id, uid);
      if (otherUid) {
        this.episodeInitiatingUser.set(ep.id, otherUid);
        return { cancelled: true };
      }
    } else {
      for (const u of this.db.getUsersClaimingEpisode(ep.id)) {
        if (u !== 'default') {
          this.db.setUserEpisodeState(u, ep.id, ep.item_id, { linked: false, wanted: false, pinned: false });
          this.#relaxBatchPinsAfterCancel(u, ep.item_id, ep.season_number);
        }
      }
      this.#relaxBatchPinsAfterCancel('default', ep.item_id, ep.season_number);
    }

    const oldHash = ep.torrent_hash;
    const oldIdx = ep.torrent_file_index;
    this.episodeInitiatingUser.delete(ep.id);
    if (oldHash) {
      this.stalledTracker.delete(`ep:${ep.id}:${oldHash.toLowerCase()}`);
      this.noAltSlowKeys.delete(`ep:${ep.id}:${oldHash.toLowerCase()}`);
    }

    this.db.updateEpisodeState(ep.id, {
      status: 'missing',
      statusMessage: null,
      progress: 0,
      downloadSpeed: 0,
      pinned: false,
      torrentHash: null,
      torrentFileIndex: null,
      torrentIsPack: false,
      manualOverride: false,
      filePath: null,
    });

    await this.#cleanupCancelledTorrentHash(oldHash, Number.isInteger(oldIdx) ? [oldIdx] : []);
    return { cancelled: true };
  }

  async cancelAllDownloads({ userId = 'default', itemId = null, seasonNumber = null } = {}) {
    const uid = SebiDatabase.normalizeUserId(userId);
    const eps = this.db
      .getActiveEpisodeDownloads()
      .filter(
        (e) =>
          e.status !== 'available' &&
          e.status !== 'missing' &&
          this.#matchesUserScopeForEpisode(uid, e, { itemId, seasonNumber })
      );
    const movies =
      seasonNumber !== null && seasonNumber !== undefined
        ? []
        : this.db
            .getActiveMovieDownloads()
            .filter(
              (m) =>
                m.status !== 'available' &&
                m.status !== 'virtual' &&
                this.#matchesUserScopeForMovie(uid, m, { itemId })
            );

    const hashToCancelledIndices = new Map(); // hash -> number[]
    const touchedItemSeasons = new Set();
    let count = 0;

    for (const ep of eps) {
      touchedItemSeasons.add(`${ep.item_id}:${ep.season_number}`);
      if (uid !== 'default') {
        this.db.setUserEpisodeState(uid, ep.id, ep.item_id, { linked: false, wanted: false, pinned: false });
        const otherUid = this.db.hasOtherUserWantingEpisode(ep.id, uid);
        if (otherUid) {
          this.episodeInitiatingUser.set(ep.id, otherUid);
          count++;
          continue;
        }
      } else {
        for (const u of this.db.getUsersClaimingEpisode(ep.id)) {
          if (u !== 'default') {
            this.db.setUserEpisodeState(u, ep.id, ep.item_id, { linked: false, wanted: false, pinned: false });
          }
        }
      }

      if (ep.torrent_hash) {
        this.stalledTracker.delete(`ep:${ep.id}:${ep.torrent_hash.toLowerCase()}`);
        this.noAltSlowKeys.delete(`ep:${ep.id}:${ep.torrent_hash.toLowerCase()}`);
        if (!hashToCancelledIndices.has(ep.torrent_hash)) hashToCancelledIndices.set(ep.torrent_hash, []);
        if (Number.isInteger(ep.torrent_file_index)) {
          hashToCancelledIndices.get(ep.torrent_hash).push(ep.torrent_file_index);
        }
      }
      this.episodeInitiatingUser.delete(ep.id);
      this.db.updateEpisodeState(ep.id, {
        status: 'missing',
        statusMessage: null,
        progress: 0,
        downloadSpeed: 0,
        pinned: false,
        torrentHash: null,
        torrentFileIndex: null,
        torrentIsPack: false,
        manualOverride: false,
        filePath: null,
      });
      count++;
    }

    for (const key of touchedItemSeasons) {
      const [itId, sNum] = key.split(':').map(Number);
      this.#relaxBatchPinsAfterCancel(uid, itId, sNum);
    }

    for (const mov of movies) {
      if (uid !== 'default') {
        this.db.setUserItemState(uid, mov.id, { linked: false, wanted: false, pinned: false });
        const otherUid = this.db.hasOtherUserWantingMovie(mov.id, uid);
        if (otherUid) {
          this.movieInitiatingUser.set(mov.id, otherUid);
          count++;
          continue;
        }
      } else {
        for (const u of this.db.getUsersClaimingItem(mov.id)) {
          if (u !== 'default') this.db.setUserItemState(u, mov.id, { linked: false, wanted: false, pinned: false });
        }
      }

      if (mov.torrent_hash) {
        this.stalledTracker.delete(`mov:${mov.id}:${mov.torrent_hash.toLowerCase()}`);
        this.noAltSlowKeys.delete(`mov:${mov.id}:${mov.torrent_hash.toLowerCase()}`);
        if (!hashToCancelledIndices.has(mov.torrent_hash)) hashToCancelledIndices.set(mov.torrent_hash, []);
      }
      this.movieInitiatingUser.delete(mov.id);
      this.db.updateMovieDownloadState(mov.id, {
        status: 'virtual',
        statusMessage: null,
        progress: 0,
        downloadSpeed: 0,
        pinned: false,
        torrentHash: null,
        torrentFileIndex: null,
        manualOverride: false,
        filePath: null,
      });
      count++;
    }

    for (const [oldHash, indices] of hashToCancelledIndices.entries()) {
      await this.#cleanupCancelledTorrentHash(oldHash, indices);
    }

    return { cancelledCount: count };
  }

  /**
   * Ventana deslizante multi-usuario [N - WINDOW_BEHIND, N, N + WINDOW_AHEAD]:
   * - Cada usuario avanza su propia ventana de forma independiente (marcando `watched` solo en su perfil).
   * - Si `N+1` ya está en `_pool`, se enlaza en 0 s al usuario; si falta, se pre-descarga.
   * - Al avanzar más allá de `N-2`, se desenlaza de la carpeta personal de ese usuario, y SOLO se borra el archivo
   *   físico de `_pool` / qBittorrent cuando ningún otro usuario lo necesita ya en su propia ventana ni lo tiene fijado.
   */
  async enforceSlidingWindowFromSessions() {
    const cfg = this.getConfig();
    const sessions = await this.jellyfin.getActiveSessions();
    const currentlyPlayingIds = new Set();

    for (const sess of sessions) {
      const now = sess.NowPlayingItem;
      if (!now) continue;
      const sessUid = SebiDatabase.normalizeUserId(sess.UserId);

      if (now.Type === 'Movie') {
        const tmdbId = now.ProviderIds?.Tmdb;
        if (tmdbId) {
          const movie = this.db.getCatalogItemByTmdb(Number(tmdbId), 'movie');
          if (movie) {
            if (sessUid !== 'default') {
              const uMov = this.db.getUserItem(sessUid, movie.id);
              if (!uMov?.watched_at) {
                this.db.setUserItemState(sessUid, movie.id, { linked: true, watchedAt: new Date().toISOString() });
              }
            } else if (!movie.watched_at) {
              this.db.updateMovieDownloadState(movie.id, { watchedAt: new Date().toISOString() });
            }
          }
        }
        continue;
      }

      if (now.Type !== 'Episode') continue;

      let item = null;
      let currentEp = null;

      if (now.Path) {
        const playingFileName = now.Path.replace(/\\/g, '/').split('/').pop();
        if (playingFileName) {
          const epByFile = this.db.db
            .prepare('SELECT * FROM episodes WHERE file_path LIKE ? LIMIT 1')
            .get(`%${playingFileName}`);
          if (epByFile) {
            currentEp = epByFile;
            item = this.db.getCatalogItemById(epByFile.item_id);
          }
        }
      }

      if (!currentEp) {
        const seasonNum = now.ParentIndexNumber;
        const epNum = now.IndexNumber;
        if (seasonNum === undefined || epNum === undefined) continue;

        if (now.Path) {
          const parts = now.Path.replace(/\\/g, '/').split('/');
          const showFolder = parts.length >= 3 ? parts[parts.length - 3] : null;
          if (showFolder) {
            item = this.db.getCatalogItemByFolderName(showFolder);
          }
        }
        if (!item && now.SeriesName) {
          const allShows = this.db.listCatalogItems().filter((i) => i.media_type === 'tv');
          item = allShows.find((i) => i.title.toLowerCase() === now.SeriesName.toLowerCase()) || null;
        }
        if (!item) continue;
        currentEp = this.db.getEpisodeByCoords(item.id, Number(seasonNum), Number(epNum));
      }

      if (!item || !currentEp) continue;
      const seasonNum = currentEp.season_number;
      const epNum = currentEp.episode_number;

      currentlyPlayingIds.add(currentEp.id);
      if (sessUid !== 'default') {
        this.db.setUserEpisodeState(sessUid, currentEp.id, item.id, { linked: true, watched: true });
      } else if (!currentEp.watched) {
        this.db.updateEpisodeState(currentEp.id, { watched: true });
      }

      if (currentEp.is_special) continue;

      const userEpsMap = sessUid !== 'default' ? this.db.getUserEpisodesMap(sessUid, item.id) : new Map();
      const regularEps = this.db
        .getEpisodesByItem(item.id)
        .filter((e) => !e.is_special)
        .map((e) => {
          if (sessUid === 'default') return e;
          const uEp = userEpsMap.get(e.id);
          return {
            ...e,
            // Para este usuario, 'missing' si aún no lo tiene enlazado ni pedido, 'available' si ya lo tiene enlazado
            status: uEp?.linked && e.status === 'available' ? 'available' : uEp?.wanted ? e.status : 'missing',
          };
        });

      const { prefetch, prune } = computeSlidingWindowActions(regularEps, currentEp.id, {
        behind: cfg.windowBehind,
        ahead: cfg.windowAhead,
        isPinnedFn: (e) => this.db.isEpisodePinnedForUser(sessUid, e),
      });

      for (const nextEp of prefetch) {
        logger.info(
          'WINDOW',
          'window.prefetch',
          `[${sess.UserName || sessUid.slice(0, 6)}] Viendo "${item.title}" S${pad2(seasonNum)}E${pad2(
            epNum
          )} -> Preparando S${pad2(nextEp.season_number)}E${pad2(nextEp.episode_number)}`,
          { itemId: item.id, userId: sessUid, watchingEpId: currentEp.id, prefetchEpId: nextEp.id }
        );
        await this.requestEpisodeDownload(nextEp.id, { pin: false, userId: sessUid }).catch((err) =>
          logger.error('WINDOW', 'window.prefetch_error', `Error pre-descargando capítulo: ${err.message}`, {
            prefetchEpId: nextEp.id,
          })
        );
      }

      for (const oldEp of prune) {
        if (sessUid !== 'default') {
          await this.unlinkEpisodeForUser(sessUid, item, oldEp, { notify: true });
          if (currentlyPlayingIds.has(oldEp.id) || this.db.hasAnyActiveUserClaimOnEpisode(oldEp.id)) {
            logger.info(
              'WINDOW',
              'window.unlink_user_only',
              `[${sess.UserName || sessUid.slice(0, 6)}] Quitado S${pad2(oldEp.season_number)}E${pad2(
                oldEp.episode_number
              )} de su perfil (conservado en _pool porque otro usuario lo sigue necesitando)`,
              { itemId: item.id, userId: sessUid, epId: oldEp.id }
            );
            continue;
          }
        } else if (currentlyPlayingIds.has(oldEp.id)) {
          continue;
        }

        logger.info(
          'WINDOW',
          'window.prune',
          `Viendo "${item.title}" S${pad2(seasonNum)}E${pad2(epNum)} -> Desinstalando antiguo S${pad2(
            oldEp.season_number
          )}E${pad2(oldEp.episode_number)} (0 usuarios pendientes)`,
          { itemId: item.id, watchingEpId: currentEp.id, prunedEpId: oldEp.id }
        );
        await this.deleteEpisodeMedia(oldEp.id, { userId: 'default' }).catch((err) =>
          logger.error('WINDOW', 'window.prune_error', `Error limpiando capítulo antiguo: ${err.message}`, {
            prunedEpId: oldEp.id,
          })
        );
      }
    }

    this.activeSessionEpisodeIds = currentlyPlayingIds;
  }

  async cleanupExpiredMovies() {
    const cfg = this.getConfig();
    if (!cfg.movieRetentionHours || cfg.movieRetentionHours <= 0) return;

    const nowMs = Date.now();
    const maxAgeMs = cfg.movieRetentionHours * 3600 * 1000;
    const movies = this.db.listCatalogItems().filter((m) => m.media_type === 'movie' && m.status === 'available');

    for (const m of movies) {
      const userLinks = this.db.listUserLinkedMovies(m.id);
      if (userLinks.length > 0) {
        for (const uRow of userLinks) {
          if (uRow.pinned || !uRow.watched_at) continue;
          const wMs = Date.parse(uRow.watched_at);
          if (Number.isFinite(wMs) && nowMs - wMs >= maxAgeMs) {
            await this.unlinkMovieForUser(uRow.user_id, m, { notify: true });
          }
        }
        if (!this.db.hasAnyActiveUserClaimOnMovie(m.id)) {
          logger.info('WINDOW', 'movie.cleanup', `Limpiando película ya vista por todos los perfiles tras ${cfg.movieRetentionHours}h: ${m.title}`, {
            itemId: m.id,
          });
          await this.deleteMovieMedia(m.id, { userId: 'default' }).catch(() => {});
        }
      } else if (!m.pinned && m.watched_at) {
        const watchedMs = Date.parse(m.watched_at);
        if (Number.isFinite(watchedMs) && nowMs - watchedMs >= maxAgeMs) {
          logger.info('WINDOW', 'movie.cleanup', `Limpiando película ya vista tras ${cfg.movieRetentionHours}h: ${m.title}`, {
            itemId: m.id,
          });
          await this.deleteMovieMedia(m.id, { userId: 'default' }).catch(() => {});
        }
      }
    }
  }

  /**
   * Genera el informe completo de almacenamiento para el panel de Administración:
   * - Estado real del disco (total, libre, ocupado y desglose físico sin duplicar hardlinks).
   * - Desglose por usuario de Jellyfin con sus 3 bibliotecas (Películas, Series, Anime),
   *   peso total/exclusivo/compartido, fecha/hora exacta de descarga y última visualización en Jellyfin.
   * - Descargas activas en curso y archivos huérfanos en `_pool` o `/data/downloads`.
   */
  async getAdminStorageReport() {
    const cfg = this.getConfig();
    const VIDEO_RE = /\.(mkv|mp4|avi|mov|m4v|ts|webm)$/i;

    const normalizeUtcIso = (val) => {
      if (!val) return null;
      const raw = String(val).trim();
      if (!raw) return null;
      const normalized = /^\d{4}-\d{2}-\d{2} \d{2}:\d{2}:\d{2}$/.test(raw) ? `${raw.replace(' ', 'T')}Z` : raw;
      const ms = Date.parse(normalized);
      return Number.isFinite(ms) ? new Date(ms).toISOString() : null;
    };

    const normalizePathKey = (p) =>
      String(p || '')
        .replace(/\\/g, '/')
        .replace(/\/+/g, '/')
        .toLowerCase();

    const safeStat = (p) => {
      if (!p) return null;
      try {
        const st = fs.statSync(p);
        const logicalBytes = Number(st.size) || 0;
        const allocatedBytes =
          typeof st.blocks === 'number' && Number.isFinite(st.blocks) && st.blocks >= 0
            ? Math.min(logicalBytes, st.blocks * 512)
            : logicalBytes;
        return {
          sizeBytes: logicalBytes,
          allocatedBytes,
          mtimeMs: Number(st.mtimeMs) || 0,
          mtimeIso: Number.isFinite(st.mtimeMs) ? new Date(st.mtimeMs).toISOString() : null,
          inodeKey: `${st.dev}:${st.ino}`,
          isDir: st.isDirectory(),
        };
      } catch {
        return null;
      }
    };

    const scanDirStats = (dirPath, { seenInodes = null, videosOnly = false, useAllocated = false } = {}) => {
      let bytes = 0;
      let videoCount = 0;
      let newestMtimeMs = 0;
      const walk = (cur) => {
        let entries;
        try {
          entries = fs.readdirSync(cur, { withFileTypes: true });
        } catch {
          return;
        }
        for (const ent of entries) {
          const full = path.join(cur, ent.name);
          if (ent.isDirectory()) {
            walk(full);
          } else if (ent.isFile()) {
            const isVid = VIDEO_RE.test(ent.name);
            if (videosOnly && !isVid) continue;
            const st = safeStat(full);
            if (!st) continue;
            if (seenInodes) {
              if (seenInodes.has(st.inodeKey)) continue;
              seenInodes.add(st.inodeKey);
            }
            bytes += useAllocated ? st.allocatedBytes : st.sizeBytes;
            if (isVid) {
              videoCount++;
              if (st.mtimeMs > newestMtimeMs) newestMtimeMs = st.mtimeMs;
            } else if (!videosOnly && st.mtimeMs > newestMtimeMs) {
              newestMtimeMs = st.mtimeMs;
            }
          }
        }
      };
      walk(dirPath);
      return {
        bytes,
        videoCount,
        newestMtimeIso: newestMtimeMs > 0 ? new Date(newestMtimeMs).toISOString() : null,
      };
    };

    // 1. Estadísticas globales del sistema de archivos
    let disk = null;
    try {
      const st = fs.statfsSync(cfg.mediaRoot);
      const totalBytes = Number(st.bsize) * Number(st.blocks);
      const freeBytes = Number(st.bsize) * Number(st.bavail);
      const usedBytes = Math.max(0, totalBytes - freeBytes);
      disk = {
        totalBytes,
        freeBytes,
        usedBytes,
        totalGb: Number((totalBytes / 1024 ** 3).toFixed(1)),
        freeGb: Number((freeBytes / 1024 ** 3).toFixed(1)),
        usedGb: Number((usedBytes / 1024 ** 3).toFixed(1)),
        usedPct: totalBytes > 0 ? Math.round((usedBytes / totalBytes) * 100) : 0,
      };
    } catch {
      disk = null;
    }

    // 2. Usuarios reales de Jellyfin + actividad de reproducción en paralelo
    const [jfUsers, activeSessions, qbitTorrents] = await Promise.all([
      typeof this.jellyfin?.getUsers === 'function' ? this.jellyfin.getUsers().catch(() => []) : Promise.resolve([]),
      typeof this.jellyfin?.getActiveSessions === 'function' ? this.jellyfin.getActiveSessions().catch(() => []) : Promise.resolve([]),
      typeof this.qbit?.getTorrents === 'function' ? this.qbit.getTorrents().catch(() => []) : Promise.resolve([]),
    ]);

    const userMetaMap = new Map();
    for (const u of jfUsers || []) {
      const uid = SebiDatabase.normalizeUserId(u.Id);
      if (!uid || uid === 'default') continue;
      userMetaMap.set(uid, {
        userId: uid,
        rawUserId: u.Id,
        name: u.Name || uid.slice(0, 8),
        isAdmin: Boolean(u.Policy?.IsAdministrator),
        lastActivityDate: normalizeUtcIso(u.LastActivityDate),
      });
    }

    // Incluir cualquier UID presente en SQLite o en /data/library/users que no devolviese Jellyfin
    const allLinkedUserItems = this.db.listAllLinkedUserItems();
    const allLinkedUserEps = this.db.listAllLinkedUserEpisodes();
    for (const row of [...allLinkedUserItems, ...allLinkedUserEps]) {
      const uid = SebiDatabase.normalizeUserId(row.user_id);
      if (uid && uid !== 'default' && !userMetaMap.has(uid)) {
        userMetaMap.set(uid, {
          userId: uid,
          rawUserId: uid,
          name: `Usuario ${uid.slice(0, 6)}`,
          isAdmin: false,
          lastActivityDate: null,
        });
      }
    }
    const usersRootDir = path.join(cfg.mediaRoot, 'users');
    if (fs.existsSync(usersRootDir)) {
      try {
        for (const ent of fs.readdirSync(usersRootDir, { withFileTypes: true })) {
          if (!ent.isDirectory()) continue;
          const uid = SebiDatabase.normalizeUserId(ent.name);
          if (uid && uid !== 'default' && !userMetaMap.has(uid)) {
            userMetaMap.set(uid, {
              userId: uid,
              rawUserId: uid,
              name: `Usuario ${uid.slice(0, 6)}`,
              isAdmin: false,
              lastActivityDate: null,
            });
          }
        }
      } catch {
        // Ignorar errores puntuales de lectura
      }
    }

    // Sesiones activas en reproducción ahora mismo por usuario
    const nowPlayingByUser = new Map();
    for (const sess of activeSessions || []) {
      const uid = SebiDatabase.normalizeUserId(sess.UserId);
      const np = sess.NowPlayingItem;
      if (!uid || uid === 'default' || !np) continue;
      if (!nowPlayingByUser.has(uid)) nowPlayingByUser.set(uid, []);
      nowPlayingByUser.get(uid).push(np);
    }

    // Consultar historial UserData (LastPlayedDate, Played, PlaybackPositionTicks) por usuario en Jellyfin
    const playbackByUser = new Map();
    await Promise.all(
      [...userMetaMap.values()].map(async (uMeta) => {
        const byPath = new Map();
        const movieByTmdb = new Map();
        const epByCoords = new Map();
        const seriesByTmdb = new Map();

        const items =
          typeof this.jellyfin?.getUserPlayedOrResumedItems === 'function'
            ? await this.jellyfin.getUserPlayedOrResumedItems(uMeta.rawUserId).catch(() => [])
            : [];

        const recordEntry = (jfIt, playingNow = false) => {
          const ud = jfIt?.UserData || {};
          const lastPlayedAt = playingNow ? new Date().toISOString() : normalizeUtcIso(ud.LastPlayedDate);
          const played = Boolean(ud.Played);
          let playedPct = null;
          if (played) {
            playedPct = 100;
          } else if (Number.isFinite(ud.PlayedPercentage) && ud.PlayedPercentage > 0) {
            playedPct = Math.min(99, Math.round(ud.PlayedPercentage));
          } else if ((ud.PlaybackPositionTicks || 0) > 0 && (jfIt.RunTimeTicks || 0) > 0) {
            playedPct = Math.min(99, Math.round((ud.PlaybackPositionTicks / jfIt.RunTimeTicks) * 100));
          }
          const info = {
            lastPlayedAt,
            played,
            playedPct,
            playCount: Number(ud.PlayCount || 0) || (playingNow ? 1 : 0),
            playingNow,
          };
          const mergeBetter = (map, key, next) => {
            if (!key) return;
            const prev = map.get(key);
            if (!prev) {
              map.set(key, next);
              return;
            }
            const prevMs = prev.lastPlayedAt ? Date.parse(prev.lastPlayedAt) : 0;
            const nextMs = next.lastPlayedAt ? Date.parse(next.lastPlayedAt) : 0;
            map.set(key, {
              lastPlayedAt: nextMs >= prevMs ? next.lastPlayedAt || prev.lastPlayedAt : prev.lastPlayedAt,
              played: prev.played || next.played,
              playedPct: Math.max(prev.playedPct || 0, next.playedPct || 0) || null,
              playCount: Math.max(prev.playCount || 0, next.playCount || 0),
              playingNow: prev.playingNow || next.playingNow,
            });
          };

          if (jfIt.Path) {
            const pKey = normalizePathKey(jfIt.Path);
            mergeBetter(byPath, pKey, info);
            // También indexar por los últimos 3 segmentos (movies/Carpeta/archivo.mkv o Carpeta/Season 01/ep.mkv)
            const segs = pKey.split('/').filter(Boolean);
            if (segs.length >= 2) mergeBetter(byPath, segs.slice(-2).join('/'), info);
            if (segs.length >= 3) mergeBetter(byPath, segs.slice(-3).join('/'), info);
          }
          const tmdbStr = jfIt.ProviderIds?.Tmdb ? String(jfIt.ProviderIds.Tmdb) : '';
          if (jfIt.Type === 'Movie' && tmdbStr) {
            mergeBetter(movieByTmdb, tmdbStr, info);
          } else if (jfIt.Type === 'Series' && tmdbStr) {
            mergeBetter(seriesByTmdb, tmdbStr, info);
          } else if (jfIt.Type === 'Episode') {
            const sNum = Number(jfIt.ParentIndexNumber);
            const eNum = Number(jfIt.IndexNumber);
            if (Number.isInteger(sNum) && Number.isInteger(eNum)) {
              const folderHint = jfIt.Path
                ? normalizePathKey(jfIt.Path).split('/').slice(-3, -2)[0] || ''
                : '';
              if (folderHint) mergeBetter(epByCoords, `${folderHint}:${sNum}:${eNum}`, info);
            }
          }
        };

        for (const jfIt of items) recordEntry(jfIt, false);
        for (const np of nowPlayingByUser.get(uMeta.userId) || []) recordEntry(np, true);

        playbackByUser.set(uMeta.userId, { byPath, movieByTmdb, epByCoords, seriesByTmdb });
      })
    );

    const resolveMoviePlayback = (uid, item, userFilePath, uRow) => {
      const pb = playbackByUser.get(uid);
      let hit = null;
      if (pb) {
        if (userFilePath) {
          const jfPath = normalizePathKey(this.jellyfin.toJellyfinPath(userFilePath));
          const localNorm = normalizePathKey(userFilePath);
          const seg2 = localNorm.split('/').filter(Boolean).slice(-2).join('/');
          hit = pb.byPath.get(jfPath) || pb.byPath.get(localNorm) || pb.byPath.get(seg2) || null;
        }
        if (!hit && item.tmdb_id) {
          hit = pb.movieByTmdb.get(String(item.tmdb_id)) || null;
        }
      }
      const fallbackWatched = normalizeUtcIso(uRow?.watched_at);
      return {
        lastPlayedAt: hit?.lastPlayedAt || fallbackWatched || null,
        played: Boolean(hit?.played || fallbackWatched),
        playedPct: hit?.playedPct ?? (fallbackWatched ? 100 : null),
        playCount: hit?.playCount || (fallbackWatched ? 1 : 0),
        playingNow: Boolean(hit?.playingNow),
      };
    };

    const resolveEpisodePlayback = (uid, item, ep, userFilePath, uEpRow) => {
      const pb = playbackByUser.get(uid);
      let hit = null;
      if (pb) {
        if (userFilePath) {
          const jfPath = normalizePathKey(this.jellyfin.toJellyfinPath(userFilePath));
          const localNorm = normalizePathKey(userFilePath);
          const seg3 = localNorm.split('/').filter(Boolean).slice(-3).join('/');
          hit = pb.byPath.get(jfPath) || pb.byPath.get(localNorm) || pb.byPath.get(seg3) || null;
        }
        if (!hit && item.folder_path) {
          const folderKey = path.basename(item.folder_path).toLowerCase();
          hit = pb.epByCoords.get(`${folderKey}:${ep.season_number}:${ep.episode_number}`) || null;
        }
      }
      return {
        lastPlayedAt: hit?.lastPlayedAt || null,
        played: Boolean(hit?.played || uEpRow?.watched),
        playedPct: hit?.playedPct ?? (uEpRow?.watched ? 100 : null),
        playCount: hit?.playCount || (uEpRow?.watched ? 1 : 0),
        playingNow: Boolean(hit?.playingNow),
      };
    };

    // 3. Estructuras acumuladoras por usuario y por categoría física en _pool
    const userReports = new Map();
    for (const [uid, meta] of userMetaMap.entries()) {
      userReports.set(uid, {
        ...meta,
        totalBytes: 0,
        exclusiveBytes: 0,
        sharedBytes: 0,
        counts: { movies: 0, series: 0, anime: 0, episodes: 0, totalTitles: 0 },
        libraries: {
          movies: { totalBytes: 0, exclusiveBytes: 0, count: 0, items: [] },
          series: { totalBytes: 0, exclusiveBytes: 0, count: 0, episodeCount: 0, itemsMap: new Map() },
          anime: { totalBytes: 0, exclusiveBytes: 0, count: 0, episodeCount: 0, itemsMap: new Map() },
        },
      });
    }

    const poolInodes = new Set();
    let poolMoviesBytes = 0;
    let poolSeriesBytes = 0;
    let poolAnimeBytes = 0;
    const orphans = [];

    // Indexar enlaces de SQLite por itemId / episodeId
    const linkedUsersByMovie = new Map();
    for (const r of allLinkedUserItems) {
      if (!linkedUsersByMovie.has(r.item_id)) linkedUsersByMovie.set(r.item_id, new Map());
      linkedUsersByMovie.get(r.item_id).set(SebiDatabase.normalizeUserId(r.user_id), r);
    }
    const linkedUsersByEp = new Map();
    for (const r of allLinkedUserEps) {
      if (!linkedUsersByEp.has(r.episode_id)) linkedUsersByEp.set(r.episode_id, new Map());
      linkedUsersByEp.get(r.episode_id).set(SebiDatabase.normalizeUserId(r.user_id), r);
    }

    const allCatalogById = new Map(this.db.listCatalogItems().map((it) => [it.id, it]));

    // 4. Películas disponibles en _pool
    const availMovies = this.db.listAvailableMovies();
    for (const mov of availMovies) {
      let videoPath = mov.file_path;
      let st = safeStat(videoPath);
      if ((!st || st.sizeBytes <= 0) && mov.folder_path && fs.existsSync(mov.folder_path)) {
        try {
          const found = fs.readdirSync(mov.folder_path).find((f) => VIDEO_RE.test(f));
          if (found) {
            videoPath = path.join(mov.folder_path, found);
            st = safeStat(videoPath);
          }
        } catch {
          // Ignorar
        }
      }
      if (!st || st.sizeBytes <= 0) continue;

      if (!poolInodes.has(st.inodeKey)) {
        poolInodes.add(st.inodeKey);
        poolMoviesBytes += st.sizeBytes;
      }

      const downloadedAt =
        normalizeUtcIso(mov.downloaded_at) || st.mtimeIso || normalizeUtcIso(mov.updated_at);

      // Reconciliar usuarios vinculados desde SQLite + presencia real en /data/library/users/<uid>/movies
      const ownersMap = new Map(linkedUsersByMovie.get(mov.id) || []);
      for (const uid of userReports.keys()) {
        if (ownersMap.has(uid)) continue;
        const userFile = this.getUserMovieFilePath(uid, { ...mov, file_path: videoPath });
        if (userFile && fs.existsSync(userFile)) {
          ownersMap.set(uid, { user_id: uid, item_id: mov.id, linked: 1, pinned: 0, linked_at: null, watched_at: null });
        }
      }

      const validOwners = [...ownersMap.entries()].filter(([uid]) => userReports.has(uid));
      if (validOwners.length === 0) {
        orphans.push({
          kind: 'movie',
          itemId: mov.id,
          tmdbId: mov.tmdb_id,
          mediaType: 'movie',
          category: 'movies',
          title: mov.title,
          year: mov.year,
          posterUrl: mov.poster_url,
          sizeBytes: st.sizeBytes,
          downloadedAt,
          reason: 'Archivo en _pool sin ningún usuario asignado',
        });
        continue;
      }

      const ownerInfos = validOwners.map(([uid]) => ({
        userId: uid,
        name: userReports.get(uid)?.name || uid,
      }));
      const isExclusive = validOwners.length === 1;

      for (const [uid, uRow] of validOwners) {
        const rep = userReports.get(uid);
        const userFile = this.getUserMovieFilePath(uid, { ...mov, file_path: videoPath });
        const pb = resolveMoviePlayback(uid, mov, userFile, uRow);
        const sharedWith = ownerInfos.filter((o) => o.userId !== uid);

        rep.libraries.movies.items.push({
          kind: 'movie',
          itemId: mov.id,
          tmdbId: mov.tmdb_id,
          mediaType: 'movie',
          category: 'movies',
          title: mov.title,
          year: mov.year,
          posterUrl: mov.poster_url,
          sizeBytes: st.sizeBytes,
          exclusiveBytes: isExclusive ? st.sizeBytes : 0,
          downloadedAt,
          linkedAt: normalizeUtcIso(uRow?.linked_at) || downloadedAt,
          lastPlayedAt: pb.lastPlayedAt,
          played: pb.played,
          playedPct: pb.playedPct,
          playCount: pb.playCount,
          playingNow: pb.playingNow,
          pinned: Boolean(uRow?.pinned),
          sharedWith,
          ownerCount: validOwners.length,
        });
        rep.libraries.movies.totalBytes += st.sizeBytes;
        if (isExclusive) rep.libraries.movies.exclusiveBytes += st.sizeBytes;
        rep.libraries.movies.count++;
      }
    }

    // 5. Episodios disponibles (Series y Anime) en _pool
    const availEps = this.db.listAvailableEpisodes();
    for (const ep of availEps) {
      const item = allCatalogById.get(ep.item_id);
      if (!item) continue;
      const st = safeStat(ep.file_path);
      if (!st || st.sizeBytes <= 0) continue;

      const catKey = item.is_anime ? 'anime' : 'series';
      if (!poolInodes.has(st.inodeKey)) {
        poolInodes.add(st.inodeKey);
        if (catKey === 'anime') poolAnimeBytes += st.sizeBytes;
        else poolSeriesBytes += st.sizeBytes;
      }

      const downloadedAt =
        normalizeUtcIso(ep.downloaded_at) || st.mtimeIso || normalizeUtcIso(ep.updated_at);

      const ownersMap = new Map(linkedUsersByEp.get(ep.id) || []);
      for (const uid of userReports.keys()) {
        if (ownersMap.has(uid)) continue;
        const userEpFile = this.getUserEpisodeFilePath(uid, item, ep);
        if (userEpFile && fs.existsSync(userEpFile)) {
          ownersMap.set(uid, { user_id: uid, episode_id: ep.id, item_id: item.id, linked: 1, pinned: 0, watched: 0, linked_at: null });
        }
      }

      const validOwners = [...ownersMap.entries()].filter(([uid]) => userReports.has(uid));
      if (validOwners.length === 0) {
        orphans.push({
          kind: 'episode',
          episodeId: ep.id,
          itemId: item.id,
          tmdbId: item.tmdb_id,
          mediaType: 'tv',
          isAnime: Boolean(item.is_anime),
          category: catKey,
          title: `${item.title} — S${pad2(ep.season_number)}E${pad2(ep.episode_number)}`,
          subtitle: ep.title,
          year: item.year,
          posterUrl: item.poster_url,
          sizeBytes: st.sizeBytes,
          downloadedAt,
          reason: 'Episodio en _pool sin ningún usuario asignado',
        });
        continue;
      }

      const ownerInfos = validOwners.map(([uid]) => ({
        userId: uid,
        name: userReports.get(uid)?.name || uid,
      }));
      const isExclusive = validOwners.length === 1;

      for (const [uid, uEpRow] of validOwners) {
        const rep = userReports.get(uid);
        const lib = rep.libraries[catKey];
        const userEpFile = this.getUserEpisodeFilePath(uid, item, ep);
        const pb = resolveEpisodePlayback(uid, item, ep, userEpFile, uEpRow);
        const sharedWith = ownerInfos.filter((o) => o.userId !== uid);

        let showEntry = lib.itemsMap.get(item.id);
        if (!showEntry) {
          const uItemRow = linkedUsersByMovie.get(item.id)?.get(uid) || this.db.getUserItem(uid, item.id);
          const seriesPb = playbackByUser.get(uid)?.seriesByTmdb?.get(String(item.tmdb_id)) || null;
          showEntry = {
            kind: 'series',
            itemId: item.id,
            tmdbId: item.tmdb_id,
            mediaType: 'tv',
            isAnime: Boolean(item.is_anime),
            category: catKey,
            title: item.title,
            year: item.year,
            posterUrl: item.poster_url,
            sizeBytes: 0,
            exclusiveBytes: 0,
            episodeCount: 0,
            watchedEpisodesCount: 0,
            downloadedAt: null,
            lastPlayedAt: seriesPb?.lastPlayedAt || null,
            playingNow: false,
            pinned: Boolean(uItemRow?.pinned),
            sharedWithMap: new Map(),
            episodes: [],
          };
          lib.itemsMap.set(item.id, showEntry);
        }

        showEntry.episodes.push({
          episodeId: ep.id,
          seasonNumber: ep.season_number,
          episodeNumber: ep.episode_number,
          title: ep.title,
          sizeBytes: st.sizeBytes,
          exclusiveBytes: isExclusive ? st.sizeBytes : 0,
          downloadedAt,
          linkedAt: normalizeUtcIso(uEpRow?.linked_at) || downloadedAt,
          lastPlayedAt: pb.lastPlayedAt,
          played: pb.played,
          playedPct: pb.playedPct,
          playCount: pb.playCount,
          playingNow: pb.playingNow,
          pinned: Boolean(uEpRow?.pinned),
          sharedWith,
          ownerCount: validOwners.length,
        });

        showEntry.sizeBytes += st.sizeBytes;
        if (isExclusive) showEntry.exclusiveBytes += st.sizeBytes;
        showEntry.episodeCount++;
        if (pb.played) showEntry.watchedEpisodesCount++;
        if (pb.playingNow) showEntry.playingNow = true;
        for (const sw of sharedWith) showEntry.sharedWithMap.set(sw.userId, sw);

        if (downloadedAt && (!showEntry.downloadedAt || Date.parse(downloadedAt) > Date.parse(showEntry.downloadedAt))) {
          showEntry.downloadedAt = downloadedAt;
        }
        if (pb.lastPlayedAt && (!showEntry.lastPlayedAt || Date.parse(pb.lastPlayedAt) > Date.parse(showEntry.lastPlayedAt))) {
          showEntry.lastPlayedAt = pb.lastPlayedAt;
        }

        lib.totalBytes += st.sizeBytes;
        if (isExclusive) lib.exclusiveBytes += st.sizeBytes;
        lib.episodeCount++;
      }
    }

    // 6. Detectar carpetas huérfanas en _pool que ni siquiera figuren en SQLite
    for (const catKey of ['movies', 'series', 'anime']) {
      const catDir = path.join(cfg.mediaRoot, '_pool', catKey);
      if (!fs.existsSync(catDir)) continue;
      let dirs;
      try {
        dirs = fs.readdirSync(catDir, { withFileTypes: true });
      } catch {
        continue;
      }
      for (const ent of dirs) {
        if (!ent.isDirectory()) continue;
        const full = path.join(catDir, ent.name);
        const untracked = scanDirStats(full, { seenInodes: poolInodes, videosOnly: true });
        if (untracked.bytes > 0) {
          if (catKey === 'movies') poolMoviesBytes += untracked.bytes;
          else if (catKey === 'anime') poolAnimeBytes += untracked.bytes;
          else poolSeriesBytes += untracked.bytes;
          orphans.push({
            kind: 'orphan_pool',
            category: catKey,
            folderName: ent.name,
            title: ent.name,
            sizeBytes: untracked.bytes,
            videoCount: untracked.videoCount,
            downloadedAt: untracked.newestMtimeIso,
            reason: 'Carpeta en _pool no registrada en la base de datos',
          });
        }
      }
    }

    // 7. Descargas activas y residuos en /data/downloads
    const activeEps = this.db.getActiveEpisodeDownloads();
    const activeMovies = this.db.getActiveMovieDownloads();
    const activeTorrentNames = new Set();
    for (const t of qbitTorrents || []) {
      if (t.name) activeTorrentNames.add(String(t.name));
      if (t.content_path) {
        const rel = String(t.content_path).replace(/\\/g, '/').split('/downloads/')[1];
        if (rel) activeTorrentNames.add(rel.split('/')[0]);
      }
    }

    let downloadsBytes = 0;
    const downloadSeenInodes = new Set(poolInodes);
    if (cfg.downloadsRoot && fs.existsSync(cfg.downloadsRoot)) {
      let dlEntries = [];
      try {
        dlEntries = fs.readdirSync(cfg.downloadsRoot, { withFileTypes: true });
      } catch {
        dlEntries = [];
      }
      const nowMs = Date.now();
      for (const ent of dlEntries) {
        if (ent.name.startsWith('.')) continue;
        const full = path.join(cfg.downloadsRoot, ent.name);
        let entryBytes = 0;
        let newestIso = null;
        if (ent.isDirectory()) {
          const ds = scanDirStats(full, { seenInodes: downloadSeenInodes, videosOnly: false, useAllocated: true });
          entryBytes = ds.bytes;
          newestIso = ds.newestMtimeIso;
        } else {
          const st = safeStat(full);
          if (st && !downloadSeenInodes.has(st.inodeKey)) {
            downloadSeenInodes.add(st.inodeKey);
            entryBytes = st.allocatedBytes;
            newestIso = st.mtimeIso;
          }
        }
        downloadsBytes += entryBytes;

        const isActiveInQbit = activeTorrentNames.has(ent.name);
        const entryStat = safeStat(full);
        const ageMs = entryStat ? nowMs - entryStat.mtimeMs : 0;
        if (!isActiveInQbit && entryBytes > 0 && ageMs > 120_000) {
          orphans.push({
            kind: 'orphan_download',
            entryName: ent.name,
            category: 'downloads',
            title: ent.name,
            sizeBytes: entryBytes,
            downloadedAt: newestIso || entryStat?.mtimeIso || null,
            reason: 'Residuo antiguo en /data/downloads sin descarga activa',
          });
        }
      }
    }

    const activeDownloads = [
      ...activeMovies.map((m) => {
        const reqUids = this.db.getUsersClaimingItem(m.id).filter((u) => u !== 'default');
        return {
          kind: 'movie',
          id: m.id,
          tmdbId: m.tmdb_id,
          title: m.title,
          subtitle: m.year ? String(m.year) : 'Película',
          status: m.status,
          statusMessage: m.status_message,
          progress: m.progress,
          downloadSpeed: m.download_speed,
          users: reqUids.map((u) => userReports.get(u)?.name || u),
        };
      }),
      ...activeEps.map((e) => {
        const it = allCatalogById.get(e.item_id);
        const reqUids = this.db.getUsersClaimingEpisode(e.id).filter((u) => u !== 'default');
        return {
          kind: 'episode',
          id: e.id,
          itemId: e.item_id,
          tmdbId: it?.tmdb_id || null,
          title: `${it?.title || 'Serie'} — S${pad2(e.season_number)}E${pad2(e.episode_number)}`,
          subtitle: e.title,
          status: e.status,
          statusMessage: e.status_message,
          progress: e.progress,
          downloadSpeed: e.download_speed,
          users: reqUids.map((u) => userReports.get(u)?.name || u),
        };
      }),
    ];

    // 8. Finalizar totales por usuario y ordenar
    const users = [...userReports.values()]
      .map((rep) => {
        const finalizeShowLib = (lib) => {
          const items = [...lib.itemsMap.values()]
            .map((s) => {
              const { sharedWithMap, ...rest } = s;
              return {
                ...rest,
                sharedWith: [...sharedWithMap.values()],
                episodes: s.episodes.sort(
                  (a, b) => a.seasonNumber - b.seasonNumber || a.episodeNumber - b.episodeNumber
                ),
              };
            })
            .sort((a, b) => b.sizeBytes - a.sizeBytes || a.title.localeCompare(b.title));
          return {
            totalBytes: lib.totalBytes,
            exclusiveBytes: lib.exclusiveBytes,
            count: items.length,
            episodeCount: lib.episodeCount,
            items,
          };
        };

        const moviesLib = {
          ...rep.libraries.movies,
          items: rep.libraries.movies.items.sort((a, b) => b.sizeBytes - a.sizeBytes || a.title.localeCompare(b.title)),
        };
        const seriesLib = finalizeShowLib(rep.libraries.series);
        const animeLib = finalizeShowLib(rep.libraries.anime);

        const totalBytes = moviesLib.totalBytes + seriesLib.totalBytes + animeLib.totalBytes;
        const exclusiveBytes = moviesLib.exclusiveBytes + seriesLib.exclusiveBytes + animeLib.exclusiveBytes;

        return {
          userId: rep.userId,
          rawUserId: rep.rawUserId,
          name: rep.name,
          isAdmin: rep.isAdmin,
          lastActivityDate: rep.lastActivityDate,
          totalBytes,
          exclusiveBytes,
          sharedBytes: Math.max(0, totalBytes - exclusiveBytes),
          counts: {
            movies: moviesLib.count,
            series: seriesLib.count,
            anime: animeLib.count,
            episodes: seriesLib.episodeCount + animeLib.episodeCount,
            totalTitles: moviesLib.count + seriesLib.count + animeLib.count,
          },
          libraries: {
            movies: moviesLib,
            series: seriesLib,
            anime: animeLib,
          },
        };
      })
      .sort((a, b) => b.totalBytes - a.totalBytes || a.name.localeCompare(b.name));

    orphans.sort((a, b) => b.sizeBytes - a.sizeBytes);
    const poolTotalBytes = poolMoviesBytes + poolSeriesBytes + poolAnimeBytes;
    const orphansBytes = orphans.reduce((acc, o) => acc + (o.sizeBytes || 0), 0);
    const systemBytes = disk ? Math.max(0, disk.usedBytes - poolTotalBytes - downloadsBytes) : 0;

    return {
      generatedAt: new Date().toISOString(),
      disk,
      breakdown: {
        moviesBytes: poolMoviesBytes,
        seriesBytes: poolSeriesBytes,
        animeBytes: poolAnimeBytes,
        poolTotalBytes,
        downloadsBytes,
        orphansBytes,
        systemBytes,
      },
      users,
      activeDownloads,
      orphans,
    };
  }
}
