import fs from 'node:fs';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';

export class SebiDatabase {
  constructor(dbPath) {
    fs.mkdirSync(path.dirname(dbPath), { recursive: true });
    this.db = new DatabaseSync(dbPath);
    this.db.exec('PRAGMA journal_mode = WAL;');
    this.db.exec('PRAGMA foreign_keys = ON;');
    this.#migrate();
  }

  #migrate() {
    this.db.exec(`
      CREATE TABLE IF NOT EXISTS settings (
        key TEXT PRIMARY KEY,
        value TEXT NOT NULL
      );

      CREATE TABLE IF NOT EXISTS catalog_items (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        tmdb_id INTEGER NOT NULL,
        media_type TEXT NOT NULL CHECK (media_type IN ('movie', 'tv')),
        is_anime INTEGER NOT NULL DEFAULT 0,
        anilist_id INTEGER,
        imdb_id TEXT,
        tvdb_id INTEGER,
        title TEXT NOT NULL,
        original_title TEXT,
        search_titles_json TEXT NOT NULL DEFAULT '[]',
        related_movies_json TEXT NOT NULL DEFAULT '[]',
        catalog_schema_ver INTEGER NOT NULL DEFAULT 6,
        year INTEGER,
        runtime_minutes INTEGER,
        poster_url TEXT,
        backdrop_url TEXT,
        overview TEXT,
        folder_path TEXT NOT NULL,
        jellyfin_id TEXT,
        pinned INTEGER NOT NULL DEFAULT 0,
        status TEXT NOT NULL DEFAULT 'virtual',
        status_message TEXT,
        progress REAL NOT NULL DEFAULT 0,
        download_speed INTEGER NOT NULL DEFAULT 0,
        torrent_hash TEXT,
        torrent_file_index INTEGER,
        rejected_hashes_json TEXT NOT NULL DEFAULT '[]',
        file_path TEXT,
        watched_at TEXT,
        created_at TEXT NOT NULL DEFAULT (datetime('now')),
        updated_at TEXT NOT NULL DEFAULT (datetime('now')),
        UNIQUE (tmdb_id, media_type)
      );

      CREATE TABLE IF NOT EXISTS seasons (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        item_id INTEGER NOT NULL REFERENCES catalog_items(id) ON DELETE CASCADE,
        season_number INTEGER NOT NULL,
        title TEXT NOT NULL,
        overview TEXT,
        poster_url TEXT,
        episode_count INTEGER NOT NULL DEFAULT 0,
        pinned INTEGER NOT NULL DEFAULT 0,
        UNIQUE (item_id, season_number)
      );

      CREATE TABLE IF NOT EXISTS episodes (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        item_id INTEGER NOT NULL REFERENCES catalog_items(id) ON DELETE CASCADE,
        season_number INTEGER NOT NULL,
        episode_number INTEGER NOT NULL,
        abs_number INTEGER,
        is_special INTEGER NOT NULL DEFAULT 0,
        title TEXT NOT NULL,
        overview TEXT,
        air_date TEXT,
        still_url TEXT,
        status TEXT NOT NULL DEFAULT 'missing',
        status_message TEXT,
        progress REAL NOT NULL DEFAULT 0,
        download_speed INTEGER NOT NULL DEFAULT 0,
        pinned INTEGER NOT NULL DEFAULT 0,
        torrent_hash TEXT,
        torrent_file_index INTEGER,
        torrent_is_pack INTEGER NOT NULL DEFAULT 0,
        rejected_hashes_json TEXT NOT NULL DEFAULT '[]',
        file_path TEXT,
        jellyfin_episode_id TEXT,
        watched INTEGER NOT NULL DEFAULT 0,
        updated_at TEXT NOT NULL DEFAULT (datetime('now')),
        UNIQUE (item_id, season_number, episode_number)
      );

      CREATE INDEX IF NOT EXISTS idx_episodes_item_seq ON episodes(item_id, is_special, season_number, episode_number);
      CREATE INDEX IF NOT EXISTS idx_episodes_status ON episodes(status);
      CREATE INDEX IF NOT EXISTS idx_episodes_hash ON episodes(torrent_hash);

      CREATE TABLE IF NOT EXISTS event_logs (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        ts TEXT NOT NULL,
        level TEXT NOT NULL,
        source TEXT NOT NULL,
        action TEXT NOT NULL,
        message TEXT NOT NULL,
        context_json TEXT
      );

      CREATE INDEX IF NOT EXISTS idx_event_logs_level ON event_logs(level, id DESC);
      CREATE INDEX IF NOT EXISTS idx_event_logs_source ON event_logs(source, id DESC);

      CREATE TABLE IF NOT EXISTS reports (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        user_id TEXT NOT NULL,
        user_name TEXT NOT NULL,
        submission_id TEXT NOT NULL,
        created_at TEXT NOT NULL,
        resolved_at TEXT,
        resolved_by TEXT,
        reason TEXT NOT NULL,
        title TEXT NOT NULL,
        data_json TEXT NOT NULL,
        screenshot BLOB,
        UNIQUE (user_id, submission_id)
      );
      CREATE INDEX IF NOT EXISTS idx_reports_pending ON reports(id DESC) WHERE resolved_at IS NULL;
      CREATE INDEX IF NOT EXISTS idx_reports_user_time ON reports(user_id, created_at);

      CREATE TABLE IF NOT EXISTS paired_apps (
        id TEXT PRIMARY KEY,
        device_id TEXT NOT NULL,
        device_name TEXT NOT NULL,
        app_name TEXT NOT NULL,
        jf_user_id TEXT NOT NULL,
        jf_user_name TEXT NOT NULL,
        token_hash TEXT,
        authentik_sub TEXT,
        authentik_username TEXT,
        created_at TEXT NOT NULL DEFAULT (datetime('now')),
        last_seen_at TEXT NOT NULL DEFAULT (datetime('now'))
      );

      CREATE INDEX IF NOT EXISTS idx_paired_apps_device ON paired_apps(device_id);
      CREATE INDEX IF NOT EXISTS idx_paired_apps_token ON paired_apps(token_hash);
      CREATE INDEX IF NOT EXISTS idx_paired_apps_user ON paired_apps(jf_user_id);
      CREATE INDEX IF NOT EXISTS idx_paired_apps_ak ON paired_apps(authentik_sub);

      CREATE TABLE IF NOT EXISTS web_invite_identities (
        subject TEXT PRIMARY KEY,
        username TEXT NOT NULL
      );

      CREATE TABLE IF NOT EXISTS web_invites (
        id TEXT PRIMARY KEY,
        token_hash TEXT NOT NULL UNIQUE,
        jellyfin_user_id TEXT NOT NULL,
        jellyfin_username TEXT NOT NULL,
        authentik_subject TEXT NOT NULL,
        authentik_username TEXT NOT NULL,
        expires_at INTEGER NOT NULL,
        claim_id TEXT,
        claim_until INTEGER,
        redeemed_at INTEGER,
        revoked_at INTEGER
      );

      CREATE TABLE IF NOT EXISTS user_items (
        user_id TEXT NOT NULL,
        item_id INTEGER NOT NULL REFERENCES catalog_items(id) ON DELETE CASCADE,
        linked INTEGER NOT NULL DEFAULT 0,
        wanted INTEGER NOT NULL DEFAULT 0,
        pinned INTEGER NOT NULL DEFAULT 0,
        watched_at TEXT,
        updated_at TEXT NOT NULL DEFAULT (datetime('now')),
        PRIMARY KEY (user_id, item_id)
      );

      CREATE TABLE IF NOT EXISTS user_seasons (
        user_id TEXT NOT NULL,
        item_id INTEGER NOT NULL REFERENCES catalog_items(id) ON DELETE CASCADE,
        season_number INTEGER NOT NULL,
        pinned INTEGER NOT NULL DEFAULT 0,
        PRIMARY KEY (user_id, item_id, season_number)
      );

      CREATE TABLE IF NOT EXISTS user_episodes (
        user_id TEXT NOT NULL,
        episode_id INTEGER NOT NULL REFERENCES episodes(id) ON DELETE CASCADE,
        item_id INTEGER NOT NULL REFERENCES catalog_items(id) ON DELETE CASCADE,
        linked INTEGER NOT NULL DEFAULT 0,
        wanted INTEGER NOT NULL DEFAULT 0,
        pinned INTEGER NOT NULL DEFAULT 0,
        watched INTEGER NOT NULL DEFAULT 0,
        updated_at TEXT NOT NULL DEFAULT (datetime('now')),
        PRIMARY KEY (user_id, episode_id)
      );

      CREATE INDEX IF NOT EXISTS idx_user_episodes_ep ON user_episodes(episode_id);
      CREATE INDEX IF NOT EXISTS idx_user_episodes_user_item ON user_episodes(user_id, item_id);
      CREATE INDEX IF NOT EXISTS idx_user_items_item ON user_items(item_id);
    `);

    // Migraciones suaves para bases de datos existentes
    for (const sql of [
      'ALTER TABLE episodes ADD COLUMN manual_override INTEGER NOT NULL DEFAULT 0',
      'ALTER TABLE catalog_items ADD COLUMN manual_override INTEGER NOT NULL DEFAULT 0',
      "ALTER TABLE catalog_items ADD COLUMN rejected_hashes_json TEXT NOT NULL DEFAULT '[]'",
      "ALTER TABLE catalog_items ADD COLUMN related_movies_json TEXT NOT NULL DEFAULT '[]'",
      'ALTER TABLE catalog_items ADD COLUMN catalog_schema_ver INTEGER NOT NULL DEFAULT 1',
      'ALTER TABLE catalog_items ADD COLUMN torrent_file_index INTEGER',
      'ALTER TABLE catalog_items ADD COLUMN runtime_minutes INTEGER',
      'ALTER TABLE catalog_items ADD COLUMN downloaded_at TEXT',
      'ALTER TABLE episodes ADD COLUMN downloaded_at TEXT',
      'ALTER TABLE user_items ADD COLUMN linked_at TEXT',
      'ALTER TABLE user_episodes ADD COLUMN linked_at TEXT',
    ]) {
      try {
        this.db.exec(sql);
      } catch {
        // Columna ya existente
      }
    }
  }

  insertEventLog({ ts, level, source, action, message, contextJson }) {
    this.db
      .prepare(
        `INSERT INTO event_logs (ts, level, source, action, message, context_json)
         VALUES (?, ?, ?, ?, ?, ?)`
      )
      .run(ts, level, source, action, message, contextJson ?? null);
  }

  queryEventLogs({ limit = 250, level = null, source = null, search = null } = {}) {
    const clauses = [];
    const params = [];
    if (level) {
      clauses.push('level = ?');
      params.push(String(level).toUpperCase());
    }
    if (source) {
      clauses.push('source = ?');
      params.push(String(source).toUpperCase());
    }
    if (search) {
      clauses.push('(message LIKE ? OR action LIKE ? OR context_json LIKE ?)');
      const pat = `%${search}%`;
      params.push(pat, pat, pat);
    }
    const whereSql = clauses.length > 0 ? `WHERE ${clauses.join(' AND ')}` : '';
    const safeLimit = Math.min(2000, Math.max(1, Number(limit) || 250));
    params.push(safeLimit);

    const rows = this.db
      .prepare(`SELECT * FROM event_logs ${whereSql} ORDER BY id DESC LIMIT ?`)
      .all(...params);

    return rows.map((r) => ({
      id: r.id,
      ts: r.ts,
      level: r.level,
      source: r.source,
      action: r.action,
      message: r.message,
      context: r.context_json ? JSON.parse(r.context_json) : null,
    }));
  }

  pruneEventLogs(keepMax = 5000) {
    this.db
      .prepare(
        `DELETE FROM event_logs
         WHERE id <= COALESCE((SELECT MAX(id) - ? FROM event_logs), 0)`
      )
      .run(keepMax);
  }

  queryReportLogs({ itemId, episodeId, tmdbId, jellyfinId, userId, since }) {
    return this.db.prepare(`
      SELECT ts, level, source, action, message, context_json
      FROM event_logs
      WHERE ts >= ? AND source != 'UI' AND json_valid(context_json)
        AND (json_extract(context_json, '$.userId') IS NULL OR
             replace(lower(json_extract(context_json, '$.userId')), '-', '') IN (?, 'default'))
        AND (
          (? IS NOT NULL AND ? IN (
            json_extract(context_json, '$.episodeId'), json_extract(context_json, '$.epId'),
            json_extract(context_json, '$.watchingEpId'), json_extract(context_json, '$.prefetchEpId')
          ))
          OR (? IS NULL AND (json_extract(context_json, '$.itemId') = ?
            OR (action LIKE 'movie.%' AND json_extract(context_json, '$.tmdbId') = ?)))
          OR (? IS NOT NULL AND ? IN (
            json_extract(context_json, '$.jellyfinId'), json_extract(context_json, '$.jellyfinItemId')
          ))
        )
      ORDER BY id DESC LIMIT 50
    `).all(since, userId, episodeId, episodeId, episodeId, itemId, tmdbId, jellyfinId, jellyfinId);
  }

  getReportSubmission(userId, submissionId) {
    return this.db.prepare('SELECT id FROM reports WHERE user_id = ? AND submission_id = ?').get(userId, submissionId);
  }

  countUserReportsSince(userId, since) {
    return this.db.prepare('SELECT count(*) AS count FROM reports WHERE user_id = ? AND created_at >= ?')
      .get(userId, since).count;
  }

  createReport({ userId, userName, submissionId, createdAt, reason, title, data, screenshot }) {
    return this.db.prepare(`
      INSERT INTO reports (user_id, user_name, submission_id, created_at, reason, title, data_json, screenshot)
      VALUES (?, ?, ?, ?, ?, ?, ?, ?) ON CONFLICT (user_id, submission_id) DO NOTHING
    `).run(userId, userName, submissionId, createdAt, reason, title, JSON.stringify(data), screenshot);
  }

  countPendingReports() {
    return this.db.prepare('SELECT count(*) AS count FROM reports WHERE resolved_at IS NULL').get().count;
  }

  listReports({ before, pending }) {
    const filter = pending ? 'AND resolved_at IS NULL' : '';
    return this.db.prepare(`
      SELECT id, user_name AS userName, created_at AS createdAt, resolved_at AS resolvedAt, reason, title
      FROM reports WHERE id < ? ${filter} ORDER BY id DESC LIMIT 26
    `).all(before);
  }

  getReport(id) {
    const row = this.db.prepare(`
      SELECT id, user_id AS userId, user_name AS userName, created_at AS createdAt,
        resolved_at AS resolvedAt, resolved_by AS resolvedBy, reason, screenshot IS NOT NULL AS hasScreenshot, data_json
      FROM reports WHERE id = ?
    `).get(id);
    if (!row) return null;
    const { data_json, ...summary } = row;
    return { ...summary, ...JSON.parse(data_json) };
  }

  getReportScreenshot(id) {
    return this.db.prepare('SELECT screenshot FROM reports WHERE id = ?').get(id)?.screenshot;
  }

  resolveReport(id, userName, now) {
    this.db.prepare(`
      UPDATE reports SET resolved_at = ?, resolved_by = ? WHERE id = ? AND resolved_at IS NULL
    `).run(now, userName, id);
    return this.db.prepare('SELECT resolved_at AS resolvedAt, resolved_by AS resolvedBy FROM reports WHERE id = ?').get(id);
  }

  rememberWebInviteIdentity(subject, username) {
    this.db.prepare(`
      INSERT INTO web_invite_identities (subject, username) VALUES (?, ?)
      ON CONFLICT(subject) DO UPDATE SET username = excluded.username
      WHERE username <> excluded.username
    `).run(subject, username);
  }

  listWebInviteIdentities() {
    return this.db.prepare(`
      SELECT subject, username FROM web_invite_identities
      UNION ALL
      SELECT authentik_sub, MAX(authentik_username) FROM paired_apps
      WHERE authentik_sub IS NOT NULL AND authentik_username IS NOT NULL
        AND NOT EXISTS (SELECT 1 FROM web_invite_identities WHERE subject = authentik_sub)
      GROUP BY authentik_sub
      ORDER BY username COLLATE NOCASE
    `).all();
  }

  listPendingWebInvites(now) {
    return this.db.prepare(`
      SELECT id, jellyfin_username, authentik_username, expires_at FROM web_invites
      WHERE expires_at > ? AND redeemed_at IS NULL AND revoked_at IS NULL
      ORDER BY expires_at DESC
    `).all(now);
  }

  createWebInvite({ id, tokenHash, user, subject, username, expiresAt }, now) {
    this.db.prepare('DELETE FROM web_invites WHERE expires_at <= ?').run(now);
    this.db.prepare(`
      INSERT INTO web_invites
        (id, token_hash, jellyfin_user_id, jellyfin_username, authentik_subject, authentik_username, expires_at)
      VALUES (?, ?, ?, ?, ?, ?, ?)
    `).run(id, tokenHash, user.Id, user.Name, subject, username, expiresAt);
  }

  findWebInvite(tokenHash, subject, now) {
    return this.db.prepare(`
      SELECT id, jellyfin_username FROM web_invites
      WHERE token_hash = ? AND authentik_subject = ? AND expires_at > ?
        AND redeemed_at IS NULL AND revoked_at IS NULL
    `).get(tokenHash, subject, now);
  }

  reserveWebInvite(tokenHash, subject, now, claimId, claimUntil) {
    return this.db.prepare(`
      UPDATE web_invites SET claim_id = ?, claim_until = ?
      WHERE token_hash = ? AND authentik_subject = ? AND expires_at > ?
        AND redeemed_at IS NULL AND revoked_at IS NULL AND (claim_until IS NULL OR claim_until <= ?)
      RETURNING id, jellyfin_user_id
    `).get(claimId, claimUntil, tokenHash, subject, now, now);
  }

  finishWebInvite(id, claimId, now) {
    return this.db.prepare(`
      UPDATE web_invites SET redeemed_at = ?, claim_id = NULL, claim_until = NULL
      WHERE id = ? AND claim_id = ? AND expires_at > ? AND claim_until > ? AND revoked_at IS NULL
    `).run(now, id, claimId, now, now).changes === 1;
  }

  releaseWebInvite(id, claimId) {
    this.db.prepare('UPDATE web_invites SET claim_id = NULL, claim_until = NULL WHERE id = ? AND claim_id = ?')
      .run(id, claimId);
  }

  revokeWebInvite(id, now) {
    return this.db.prepare(`
      UPDATE web_invites SET revoked_at = ?
      WHERE id = ? AND expires_at > ? AND redeemed_at IS NULL AND revoked_at IS NULL
    `).run(now, id, now).changes === 1;
  }

  getSetting(key) {
    const row = this.db.prepare('SELECT value FROM settings WHERE key = ?').get(key);
    return row ? row.value : undefined;
  }

  setSetting(key, value) {
    this.db
      .prepare(
        `INSERT INTO settings (key, value) VALUES (?, ?)
         ON CONFLICT(key) DO UPDATE SET value = excluded.value`
      )
      .run(key, String(value ?? ''));
  }

  getAllSettings() {
    const rows = this.db.prepare('SELECT key, value FROM settings').all();
    const out = {};
    for (const r of rows) out[r.key] = r.value;
    return out;
  }

  upsertCatalogItem(item) {
    this.db
      .prepare(
        `INSERT INTO catalog_items (
          tmdb_id, media_type, is_anime, anilist_id, imdb_id, tvdb_id,
          title, original_title, search_titles_json, related_movies_json, catalog_schema_ver, year, runtime_minutes, poster_url, backdrop_url,
          overview, folder_path, jellyfin_id, pinned, updated_at
        ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 6, ?, ?, ?, ?, ?, ?, ?, ?, datetime('now'))
        ON CONFLICT(tmdb_id, media_type) DO UPDATE SET
          is_anime = excluded.is_anime,
          anilist_id = COALESCE(excluded.anilist_id, catalog_items.anilist_id),
          imdb_id = COALESCE(excluded.imdb_id, catalog_items.imdb_id),
          tvdb_id = COALESCE(excluded.tvdb_id, catalog_items.tvdb_id),
          title = excluded.title,
          original_title = excluded.original_title,
          search_titles_json = excluded.search_titles_json,
          related_movies_json = excluded.related_movies_json,
          catalog_schema_ver = 6,
          year = excluded.year,
          runtime_minutes = COALESCE(excluded.runtime_minutes, catalog_items.runtime_minutes),
          poster_url = excluded.poster_url,
          backdrop_url = excluded.backdrop_url,
          overview = excluded.overview,
          folder_path = excluded.folder_path,
          jellyfin_id = COALESCE(excluded.jellyfin_id, catalog_items.jellyfin_id),
          updated_at = datetime('now')`
      )
      .run(
        item.tmdbId,
        item.mediaType,
        item.isAnime ? 1 : 0,
        item.anilistId ?? null,
        item.imdbId ?? null,
        item.tvdbId ?? null,
        item.title,
        item.originalTitle ?? null,
        JSON.stringify(item.searchTitles || []),
        JSON.stringify(item.relatedMovies || []),
        item.year ?? null,
        Number(item.runtimeMinutes) > 0 ? Math.round(Number(item.runtimeMinutes)) : null,
        item.posterUrl ?? null,
        item.backdropUrl ?? null,
        item.overview ?? null,
        item.folderPath,
        item.jellyfinId ?? null,
        item.pinned ? 1 : 0
      );

    return this.getCatalogItemByTmdb(item.tmdbId, item.mediaType);
  }

  getCatalogItemById(id) {
    return this.db.prepare('SELECT * FROM catalog_items WHERE id = ?').get(id);
  }

  getCatalogItemByTmdb(tmdbId, mediaType) {
    return this.db
      .prepare('SELECT * FROM catalog_items WHERE tmdb_id = ? AND media_type = ?')
      .get(tmdbId, mediaType);
  }

  getCatalogItemByFolderName(folderName) {
    return this.db
      .prepare('SELECT * FROM catalog_items WHERE folder_path LIKE ?')
      .get(`%${folderName}`);
  }

  listCatalogItems() {
    return this.db.prepare('SELECT * FROM catalog_items ORDER BY updated_at DESC').all();
  }

  updateMovieDownloadState(itemId, fields) {
    const sets = ["updated_at = datetime('now')"];
    const vals = [];
    const map = {
      status: 'status',
      statusMessage: 'status_message',
      progress: 'progress',
      downloadSpeed: 'download_speed',
      torrentHash: 'torrent_hash',
      torrentFileIndex: 'torrent_file_index',
      filePath: 'file_path',
      jellyfinId: 'jellyfin_id',
      pinned: 'pinned',
      manualOverride: 'manual_override',
      rejectedHashesJson: 'rejected_hashes_json',
      watchedAt: 'watched_at',
      downloadedAt: 'downloaded_at',
    };
    for (const [k, col] of Object.entries(map)) {
      if (fields[k] !== undefined) {
        sets.push(`${col} = ?`);
        vals.push(k === 'pinned' || k === 'manualOverride' ? (fields[k] ? 1 : 0) : fields[k]);
      }
    }
    vals.push(itemId);
    this.db.prepare(`UPDATE catalog_items SET ${sets.join(', ')} WHERE id = ?`).run(...vals);
  }

  upsertSeason(season) {
    this.db
      .prepare(
        `INSERT INTO seasons (item_id, season_number, title, overview, poster_url, episode_count)
         VALUES (?, ?, ?, ?, ?, ?)
         ON CONFLICT(item_id, season_number) DO UPDATE SET
           title = excluded.title,
           overview = excluded.overview,
           poster_url = excluded.poster_url,
           episode_count = excluded.episode_count`
      )
      .run(
        season.itemId,
        season.seasonNumber,
        season.title,
        season.overview ?? null,
        season.posterUrl ?? null,
        season.episodeCount ?? 0
      );
  }

  getSeasonsByItem(itemId) {
    return this.db
      .prepare('SELECT * FROM seasons WHERE item_id = ? ORDER BY CASE WHEN season_number = 0 THEN 9999 ELSE season_number END ASC')
      .all(itemId);
  }

  upsertEpisode(ep) {
    this.db
      .prepare(
        `INSERT INTO episodes (
          item_id, season_number, episode_number, abs_number, is_special,
          title, overview, air_date, still_url, updated_at
        ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, datetime('now'))
        ON CONFLICT(item_id, season_number, episode_number) DO UPDATE SET
          abs_number = excluded.abs_number,
          is_special = excluded.is_special,
          title = excluded.title,
          overview = excluded.overview,
          air_date = excluded.air_date,
          still_url = excluded.still_url,
          updated_at = datetime('now')`
      )
      .run(
        ep.itemId,
        ep.seasonNumber,
        ep.episodeNumber,
        ep.absNumber ?? null,
        ep.seasonNumber === 0 ? 1 : 0,
        ep.title,
        ep.overview ?? null,
        ep.airDate ?? null,
        ep.stillUrl ?? null
      );
  }

  getEpisodesByItem(itemId) {
    return this.db
      .prepare('SELECT * FROM episodes WHERE item_id = ? ORDER BY season_number ASC, episode_number ASC')
      .all(itemId);
  }

  getEpisodeById(id) {
    return this.db.prepare('SELECT * FROM episodes WHERE id = ?').get(id);
  }

  getEpisodeByCoords(itemId, seasonNumber, episodeNumber) {
    return this.db
      .prepare('SELECT * FROM episodes WHERE item_id = ? AND season_number = ? AND episode_number = ?')
      .get(itemId, seasonNumber, episodeNumber);
  }

  updateEpisodeState(episodeId, fields) {
    const sets = ["updated_at = datetime('now')"];
    const vals = [];
    const map = {
      status: 'status',
      statusMessage: 'status_message',
      progress: 'progress',
      downloadSpeed: 'download_speed',
      pinned: 'pinned',
      torrentHash: 'torrent_hash',
      torrentFileIndex: 'torrent_file_index',
      torrentIsPack: 'torrent_is_pack',
      rejectedHashesJson: 'rejected_hashes_json',
      filePath: 'file_path',
      jellyfinEpisodeId: 'jellyfin_episode_id',
      manualOverride: 'manual_override',
      watched: 'watched',
      downloadedAt: 'downloaded_at',
    };
    for (const [k, col] of Object.entries(map)) {
      if (fields[k] !== undefined) {
        sets.push(`${col} = ?`);
        if (k === 'pinned' || k === 'torrentIsPack' || k === 'watched' || k === 'manualOverride') {
          vals.push(fields[k] ? 1 : 0);
        } else {
          vals.push(fields[k]);
        }
      }
    }
    vals.push(episodeId);
    this.db.prepare(`UPDATE episodes SET ${sets.join(', ')} WHERE id = ?`).run(...vals);
  }

  setPinItem(itemId, pinned) {
    const val = pinned ? 1 : 0;
    this.db.prepare('UPDATE catalog_items SET pinned = ? WHERE id = ?').run(val, itemId);
    this.db.prepare('UPDATE seasons SET pinned = ? WHERE item_id = ?').run(val, itemId);
    this.db.prepare('UPDATE episodes SET pinned = ? WHERE item_id = ?').run(val, itemId);
  }

  setPinSeason(itemId, seasonNumber, pinned) {
    const val = pinned ? 1 : 0;
    this.db
      .prepare('UPDATE seasons SET pinned = ? WHERE item_id = ? AND season_number = ?')
      .run(val, itemId, seasonNumber);
    this.db
      .prepare('UPDATE episodes SET pinned = ? WHERE item_id = ? AND season_number = ?')
      .run(val, itemId, seasonNumber);
  }

  isEpisodeEffectivelyPinned(episodeRow) {
    if (!episodeRow) return false;
    if (episodeRow.pinned) return true;
    const item = this.getCatalogItemById(episodeRow.item_id);
    if (item?.pinned) return true;
    const season = this.db
      .prepare('SELECT pinned FROM seasons WHERE item_id = ? AND season_number = ?')
      .get(episodeRow.item_id, episodeRow.season_number);
    return Boolean(season?.pinned);
  }

  getActiveEpisodeDownloads() {
    return this.db
      .prepare(
        `SELECT * FROM episodes
         WHERE status IN ('searching', 'downloading', 'processing', 'queued', 'paused')
         ORDER BY item_id ASC, season_number ASC, episode_number ASC`
      )
      .all();
  }

  getActiveMovieDownloads() {
    return this.db
      .prepare(
        `SELECT * FROM catalog_items
         WHERE media_type = 'movie' AND status IN ('searching', 'downloading', 'processing', 'queued', 'paused')
         ORDER BY updated_at DESC`
      )
      .all();
  }

  countOtherEpisodesUsingHash(torrentHash, excludeEpisodeId) {
    const row = this.db
      .prepare(
        `SELECT COUNT(*) AS cnt FROM episodes
         WHERE torrent_hash = ? AND id != ?
           AND status IN ('downloading', 'processing', 'paused', 'available')`
      )
      .get(torrentHash, excludeEpisodeId);
    return row?.cnt || 0;
  }

  countOtherActiveDownloadsUsingHash(torrentHash, excludeEpisodeId = -1) {
    const row = this.db
      .prepare(
        `SELECT COUNT(*) AS cnt FROM episodes
         WHERE torrent_hash = ? AND id != ?
           AND status IN ('downloading', 'processing', 'paused')`
      )
      .get(torrentHash, excludeEpisodeId);
    return row?.cnt || 0;
  }

  countOtherActiveMovieDownloadsUsingHash(torrentHash, excludeMovieId = -1) {
    const row = this.db
      .prepare(
        `SELECT COUNT(*) AS cnt FROM catalog_items
         WHERE media_type = 'movie' AND torrent_hash = ? AND id != ?
           AND status IN ('downloading', 'processing', 'paused')`
      )
      .get(torrentHash, excludeMovieId);
    return row?.cnt || 0;
  }

  hasQueuedEpisodeInSeason(itemId, seasonNumber) {
    const row = this.db
      .prepare(
        `SELECT 1 FROM episodes
         WHERE item_id = ? AND season_number = ? AND status = 'queued'
         LIMIT 1`
      )
      .get(Number(itemId), Number(seasonNumber));
    return Boolean(row);
  }

  hasOtherUserWantingEpisode(episodeId, excludeUserId) {
    const uid = SebiDatabase.normalizeUserId(excludeUserId);
    const row = this.db
      .prepare(
        `SELECT user_id FROM user_episodes
         WHERE episode_id = ? AND user_id != ? AND user_id != 'default' AND wanted = 1
         LIMIT 1`
      )
      .get(Number(episodeId), uid);
    return row?.user_id || null;
  }

  hasOtherUserWantingMovie(itemId, excludeUserId) {
    const uid = SebiDatabase.normalizeUserId(excludeUserId);
    const row = this.db
      .prepare(
        `SELECT user_id FROM user_items
         WHERE item_id = ? AND user_id != ? AND user_id != 'default' AND wanted = 1
         LIMIT 1`
      )
      .get(Number(itemId), uid);
    return row?.user_id || null;
  }

  upsertPairedApp({
    id,
    deviceId,
    deviceName,
    appName,
    jfUserId,
    jfUserName,
    tokenHash = null,
    authentikSub = null,
    authentikUsername = null,
  }) {
    const normUid = SebiDatabase.normalizeUserId(jfUserId);
    const existing = this.db
      .prepare("SELECT id FROM paired_apps WHERE device_id = ? AND REPLACE(LOWER(jf_user_id), '-', '') = ?")
      .get(deviceId, normUid);
    const finalId = existing?.id || id;
    this.db
      .prepare(
        `INSERT INTO paired_apps (
          id, device_id, device_name, app_name, jf_user_id, jf_user_name,
          token_hash, authentik_sub, authentik_username, created_at, last_seen_at
        ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, datetime('now'), datetime('now'))
        ON CONFLICT(id) DO UPDATE SET
          device_id = excluded.device_id,
          device_name = excluded.device_name,
          app_name = excluded.app_name,
          jf_user_id = excluded.jf_user_id,
          jf_user_name = excluded.jf_user_name,
          token_hash = COALESCE(excluded.token_hash, paired_apps.token_hash),
          authentik_sub = COALESCE(excluded.authentik_sub, paired_apps.authentik_sub),
          authentik_username = COALESCE(excluded.authentik_username, paired_apps.authentik_username),
          last_seen_at = datetime('now')`
      )
      .run(
        finalId,
        deviceId,
        deviceName,
        appName,
        normUid,
        jfUserName,
        tokenHash,
        authentikSub,
        authentikUsername
      );
    return this.getPairedAppById(finalId);
  }

  updatePairedAppToken(id, { tokenHash, deviceId = null }) {
    if (deviceId) {
      this.db
        .prepare("UPDATE paired_apps SET token_hash = ?, device_id = ?, last_seen_at = datetime('now') WHERE id = ?")
        .run(tokenHash, deviceId, id);
    } else {
      this.db
        .prepare("UPDATE paired_apps SET token_hash = ?, last_seen_at = datetime('now') WHERE id = ?")
        .run(tokenHash, id);
    }
  }

  touchPairedApp(id) {
    this.db.prepare("UPDATE paired_apps SET last_seen_at = datetime('now') WHERE id = ?").run(id);
  }

  getPairedAppById(id) {
    if (!id) return null;
    return this.db.prepare('SELECT * FROM paired_apps WHERE id = ?').get(id) || null;
  }

  findPairedAppByTokenHash(tokenHash) {
    if (!tokenHash) return null;
    return this.db.prepare('SELECT * FROM paired_apps WHERE token_hash = ?').get(tokenHash) || null;
  }

  findPairedAppByDeviceId(deviceId) {
    if (!deviceId) return null;
    const exact =
      this.db
        .prepare('SELECT * FROM paired_apps WHERE device_id = ? ORDER BY last_seen_at DESC LIMIT 1')
        .get(deviceId) || null;
    if (exact) return exact;
    // Jellyfin for Android concatena <androidId><userUuidConGuiones> como DeviceId nativo en ExoPlayer/OkHttp
    const all = this.db.prepare('SELECT * FROM paired_apps ORDER BY last_seen_at DESC').all();
    return (
      all.find(
        (r) =>
          r.device_id &&
          r.device_id.length >= 8 &&
          (deviceId.startsWith(r.device_id) || r.device_id.startsWith(deviceId))
      ) || null
    );
  }

  listPairedApps(jfUserId = null) {
    if (jfUserId) {
      const normUid = SebiDatabase.normalizeUserId(jfUserId);
      return this.db
        .prepare("SELECT * FROM paired_apps WHERE REPLACE(LOWER(jf_user_id), '-', '') = ? ORDER BY last_seen_at DESC")
        .all(normUid);
    }
    return this.db.prepare('SELECT * FROM paired_apps ORDER BY last_seen_at DESC').all();
  }

  deletePairedApp(id, restrictJfUserId = null) {
    if (restrictJfUserId) {
      const normUid = SebiDatabase.normalizeUserId(restrictJfUserId);
      const res = this.db
        .prepare("DELETE FROM paired_apps WHERE id = ? AND REPLACE(LOWER(jf_user_id), '-', '') = ?")
        .run(id, normUid);
      return (res?.changes || 0) > 0;
    }
    const res = this.db.prepare('DELETE FROM paired_apps WHERE id = ?').run(id);
    return (res?.changes || 0) > 0;
  }

  deletePairedAppsByAuthentikSub(authentikSub) {
    if (!authentikSub) return 0;
    const res = this.db.prepare('DELETE FROM paired_apps WHERE authentik_sub = ?').run(authentikSub);
    return res?.changes || 0;
  }

  countPairedApps() {
    const row = this.db.prepare('SELECT COUNT(*) AS cnt FROM paired_apps').get();
    return row?.cnt || 0;
  }

  static normalizeUserId(userId) {
    const clean = String(userId || '')
      .replace(/-/g, '')
      .trim()
      .toLowerCase();
    return clean || 'default';
  }

  getUserItem(userId, itemId) {
    const uid = SebiDatabase.normalizeUserId(userId);
    return (
      this.db
        .prepare('SELECT * FROM user_items WHERE user_id = ? AND item_id = ?')
        .get(uid, Number(itemId)) || null
    );
  }

  getUserItemsMap(userId) {
    const uid = SebiDatabase.normalizeUserId(userId);
    const rows = this.db.prepare('SELECT * FROM user_items WHERE user_id = ?').all(uid);
    return new Map(rows.map((r) => [r.item_id, r]));
  }

  setUserItemState(userId, itemId, patch = {}) {
    const uid = SebiDatabase.normalizeUserId(userId);
    const existing = this.getUserItem(uid, itemId);
    const linked = patch.linked !== undefined ? (patch.linked ? 1 : 0) : existing?.linked ?? 0;
    const wanted = patch.wanted !== undefined ? (patch.wanted ? 1 : 0) : existing?.wanted ?? 0;
    const pinned = patch.pinned !== undefined ? (patch.pinned ? 1 : 0) : existing?.pinned ?? 0;
    const watchedAt = patch.watchedAt !== undefined ? patch.watchedAt : existing?.watched_at ?? null;
    let linkedAt = existing?.linked_at ?? null;
    if (patch.linkedAt !== undefined) {
      linkedAt = patch.linkedAt;
    } else if (linked === 1 && !existing?.linked) {
      linkedAt = new Date().toISOString();
    } else if (linked === 0) {
      linkedAt = null;
    }
    this.db
      .prepare(
        `INSERT INTO user_items (user_id, item_id, linked, wanted, pinned, watched_at, linked_at, updated_at)
         VALUES (?, ?, ?, ?, ?, ?, ?, datetime('now'))
         ON CONFLICT(user_id, item_id) DO UPDATE SET
           linked = excluded.linked,
           wanted = excluded.wanted,
           pinned = excluded.pinned,
           watched_at = excluded.watched_at,
           linked_at = excluded.linked_at,
           updated_at = datetime('now')`
      )
      .run(uid, Number(itemId), linked, wanted, pinned, watchedAt, linkedAt);
  }

  getUserSeasonsMap(userId, itemId) {
    const uid = SebiDatabase.normalizeUserId(userId);
    const rows = this.db
      .prepare('SELECT * FROM user_seasons WHERE user_id = ? AND item_id = ?')
      .all(uid, Number(itemId));
    return new Map(rows.map((r) => [r.season_number, r]));
  }

  setUserSeasonPinned(userId, itemId, seasonNumber, pinned) {
    const uid = SebiDatabase.normalizeUserId(userId);
    const val = pinned ? 1 : 0;
    this.db
      .prepare(
        `INSERT INTO user_seasons (user_id, item_id, season_number, pinned)
         VALUES (?, ?, ?, ?)
         ON CONFLICT(user_id, item_id, season_number) DO UPDATE SET pinned = excluded.pinned`
      )
      .run(uid, Number(itemId), Number(seasonNumber), val);
    const eps = this.getEpisodesByItem(Number(itemId)).filter((e) => e.season_number === Number(seasonNumber));
    for (const ep of eps) {
      this.setUserEpisodeState(uid, ep.id, Number(itemId), { pinned: Boolean(val) });
    }
  }

  setUserPinItem(userId, itemId, pinned) {
    const uid = SebiDatabase.normalizeUserId(userId);
    const val = Boolean(pinned);
    this.setUserItemState(uid, Number(itemId), { pinned: val });
    const seasons = this.getSeasonsByItem(Number(itemId));
    for (const s of seasons) {
      this.setUserSeasonPinned(uid, Number(itemId), s.season_number, val);
    }
  }

  getUserEpisode(userId, episodeId) {
    const uid = SebiDatabase.normalizeUserId(userId);
    return (
      this.db
        .prepare('SELECT * FROM user_episodes WHERE user_id = ? AND episode_id = ?')
        .get(uid, Number(episodeId)) || null
    );
  }

  getUserEpisodesMap(userId, itemId) {
    const uid = SebiDatabase.normalizeUserId(userId);
    const rows = this.db
      .prepare('SELECT * FROM user_episodes WHERE user_id = ? AND item_id = ?')
      .all(uid, Number(itemId));
    return new Map(rows.map((r) => [r.episode_id, r]));
  }

  setUserEpisodeState(userId, episodeId, itemId, patch = {}) {
    const uid = SebiDatabase.normalizeUserId(userId);
    const existing = this.getUserEpisode(uid, episodeId);
    const linked = patch.linked !== undefined ? (patch.linked ? 1 : 0) : existing?.linked ?? 0;
    const wanted = patch.wanted !== undefined ? (patch.wanted ? 1 : 0) : existing?.wanted ?? 0;
    const pinned = patch.pinned !== undefined ? (patch.pinned ? 1 : 0) : existing?.pinned ?? 0;
    const watched = patch.watched !== undefined ? (patch.watched ? 1 : 0) : existing?.watched ?? 0;
    let linkedAt = existing?.linked_at ?? null;
    if (patch.linkedAt !== undefined) {
      linkedAt = patch.linkedAt;
    } else if (linked === 1 && !existing?.linked) {
      linkedAt = new Date().toISOString();
    } else if (linked === 0) {
      linkedAt = null;
    }
    this.db
      .prepare(
        `INSERT INTO user_episodes (user_id, episode_id, item_id, linked, wanted, pinned, watched, linked_at, updated_at)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, datetime('now'))
         ON CONFLICT(user_id, episode_id) DO UPDATE SET
           linked = excluded.linked,
           wanted = excluded.wanted,
           pinned = excluded.pinned,
           watched = excluded.watched,
           linked_at = excluded.linked_at,
           updated_at = datetime('now')`
      )
      .run(uid, Number(episodeId), Number(itemId), linked, wanted, pinned, watched, linkedAt);
  }

  isEpisodePinnedForUser(userId, episodeRow) {
    if (!episodeRow) return false;
    const uid = SebiDatabase.normalizeUserId(userId);
    if (uid === 'default') return this.isEpisodeEffectivelyPinned(episodeRow);
    const uEp = this.getUserEpisode(uid, episodeRow.id);
    if (uEp?.pinned) return true;
    const uIt = this.getUserItem(uid, episodeRow.item_id);
    if (uIt?.pinned) return true;
    const uSea = this.db
      .prepare('SELECT pinned FROM user_seasons WHERE user_id = ? AND item_id = ? AND season_number = ?')
      .get(uid, episodeRow.item_id, episodeRow.season_number);
    return Boolean(uSea?.pinned);
  }

  getUsersClaimingEpisode(episodeId) {
    const rows = this.db
      .prepare(
        `SELECT DISTINCT user_id FROM user_episodes
         WHERE episode_id = ? AND (wanted = 1 OR linked = 1 OR pinned = 1)`
      )
      .all(Number(episodeId));
    return rows.map((r) => r.user_id);
  }

  getUsersClaimingItem(itemId) {
    const rows = this.db
      .prepare(
        `SELECT DISTINCT user_id FROM user_items
         WHERE item_id = ? AND (wanted = 1 OR linked = 1 OR pinned = 1)`
      )
      .all(Number(itemId));
    return rows.map((r) => r.user_id);
  }

  getAllUsersForEpisode(episodeId) {
    const rows = this.db
      .prepare("SELECT DISTINCT user_id FROM user_episodes WHERE episode_id = ? AND user_id != 'default'")
      .all(Number(episodeId));
    return rows.map((r) => r.user_id);
  }

  getAllUsersForItem(itemId) {
    const rows = this.db
      .prepare("SELECT DISTINCT user_id FROM user_items WHERE item_id = ? AND user_id != 'default'")
      .all(Number(itemId));
    return rows.map((r) => r.user_id);
  }

  hasAnyActiveUserClaimOnEpisode(episodeId) {
    const row = this.db
      .prepare(
        `SELECT 1 FROM user_episodes
         WHERE episode_id = ? AND user_id != 'default' AND (linked = 1 OR wanted = 1)
         LIMIT 1`
      )
      .get(Number(episodeId));
    return Boolean(row);
  }

  hasAnyActiveUserClaimOnMovie(itemId) {
    const row = this.db
      .prepare(
        `SELECT 1 FROM user_items
         WHERE item_id = ? AND user_id != 'default' AND (linked = 1 OR wanted = 1)
         LIMIT 1`
      )
      .get(Number(itemId));
    return Boolean(row);
  }

  countUserLinkedEpisodesForItem(userId, itemId) {
    const uid = SebiDatabase.normalizeUserId(userId);
    const row = this.db
      .prepare('SELECT COUNT(*) AS cnt FROM user_episodes WHERE user_id = ? AND item_id = ? AND linked = 1')
      .get(uid, Number(itemId));
    return row?.cnt || 0;
  }

  listUserLinkedMovies(itemId) {
    return this.db
      .prepare("SELECT * FROM user_items WHERE item_id = ? AND user_id != 'default' AND linked = 1")
      .all(Number(itemId));
  }

  listAvailableMovies() {
    return this.db
      .prepare("SELECT * FROM catalog_items WHERE media_type = 'movie' AND status = 'available'")
      .all();
  }

  listAvailableEpisodes() {
    return this.db
      .prepare("SELECT * FROM episodes WHERE status = 'available' ORDER BY item_id ASC, season_number ASC, episode_number ASC")
      .all();
  }

  listAllLinkedUserItems() {
    return this.db
      .prepare("SELECT * FROM user_items WHERE user_id != 'default' AND linked = 1")
      .all();
  }

  listAllLinkedUserEpisodes() {
    return this.db
      .prepare("SELECT * FROM user_episodes WHERE user_id != 'default' AND linked = 1")
      .all();
  }

  clearUserSeriesPins(userId, itemId) {
    const uid = SebiDatabase.normalizeUserId(userId);
    this.db.prepare('UPDATE user_seasons SET pinned = 0 WHERE user_id = ? AND item_id = ?').run(uid, Number(itemId));
    this.db.prepare('UPDATE user_items SET pinned = 0 WHERE user_id = ? AND item_id = ?').run(uid, Number(itemId));
  }

  close() {
    this.db.close();
  }
}
