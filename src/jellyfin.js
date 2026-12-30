import fs from 'node:fs';
import path from 'node:path';

export class JellyfinClient {
  constructor(getConfig, db) {
    this.getConfig = getConfig;
    this.db = db;
    this.bootstrapped = false;
    this.provisionedUserIds = new Set();
    this.cachedPublicInfo = null;
  }

  static normalizeId(id = '') {
    return String(id || '')
      .replace(/-/g, '')
      .trim()
      .toLowerCase();
  }

  #authHeader(token = null) {
    const base = 'MediaBrowser Client="SebiTV", Device="SebiTV-Engine", DeviceId="sebitv-docker-engine", Version="1.0.0"';
    return token ? `${base}, Token="${token}"` : base;
  }

  async #ensureServerApiKey(adminToken, appName = 'SebiTV-Engine', settingKey = 'jellyfinServerApiKey') {
    if (!adminToken) return null;
    const existingKey = this.db.getSetting(settingKey);
    if (existingKey) return existingKey;
    try {
      const cfg = this.getConfig();
      const headers = {
        Accept: 'application/json',
        Authorization: this.#authHeader(adminToken),
        'X-Emby-Authorization': this.#authHeader(adminToken),
        'X-Emby-Token': adminToken,
      };
      let res = await fetch(`${cfg.jellyfinUrl}/Auth/Keys`, {
        headers,
        signal: AbortSignal.timeout(6000),
      });
      if (!res.ok) return null;
      let data = await res.json().catch(() => null);
      let found = (data?.Items || []).find((k) => k.AppName === appName && k.AccessToken);
      if (!found) {
        const createRes = await fetch(`${cfg.jellyfinUrl}/Auth/Keys?app=${encodeURIComponent(appName)}`, {
          method: 'POST',
          headers,
          signal: AbortSignal.timeout(6000),
        });
        if (createRes.ok) {
          res = await fetch(`${cfg.jellyfinUrl}/Auth/Keys`, { headers, signal: AbortSignal.timeout(6000) });
          data = res.ok ? await res.json().catch(() => null) : null;
          found = (data?.Items || []).find((k) => k.AppName === appName && k.AccessToken);
        }
      }
      if (found?.AccessToken) {
        this.db.setSetting(settingKey, found.AccessToken);
        return found.AccessToken;
      }
    } catch {
      // Ignorar en entornos mock de test sin /Auth/Keys
    }
    return null;
  }

  async ensureTracearrApiKey() {
    const token = await this.getToken();
    return this.#ensureServerApiKey(token, 'Tracearr', 'tracearrJellyfinApiKey');
  }

  async saveBrowserToken(accessToken, userId = '') {
    if (!accessToken) return { ok: false, isAdmin: false };
    try {
      // Verificar siempre contra /Users/Me que la sesión pertenezca a una cuenta registrada activa
      // y comprobar estrictamente Policy.IsAdministrator === true (nunca asumir admin por defecto)
      const verified = await this.verifyUserToken(accessToken, userId);
      if (!verified.ok) return { ok: false, isAdmin: false };

      const isAdmin = verified.isAdmin === true;
      const resolvedUserId = JellyfinClient.normalizeId(verified.userId);
      const resolvedUserName = verified.userName || '';

      // Solo sobrescribir el token maestro del motor si el usuario es Administrador (nunca con cuentas de amigos)
      if (isAdmin) {
        this.db.setSetting('jellyfinAccessToken', accessToken);
        if (resolvedUserId) this.db.setSetting('jellyfinUserId', resolvedUserId);
        await this.#ensureServerApiKey(accessToken);
        this.bootstrapped = false;
        await this.ensureBootstrap();
      } else if (resolvedUserId && !this.provisionedUserIds.has(resolvedUserId)) {
        this.bootstrapped = false;
        await this.ensureBootstrap();
      }
      return { ok: true, isAdmin, userId: resolvedUserId, userName: resolvedUserName };
    } catch {
      return { ok: false, isAdmin: false };
    }
  }

  async getToken() {
    const cfg = this.getConfig();
    if (cfg.jellyfinApiKey) return cfg.jellyfinApiKey;
    const serverKey = this.db.getSetting('jellyfinServerApiKey');
    if (serverKey) return serverKey;
    const saved = this.db.getSetting('jellyfinAccessToken');
    if (saved) return saved;
    return this.authenticateByPassword();
  }

  async authenticateByPassword() {
    const cfg = this.getConfig();
    if (!cfg.jellyfinUser || !cfg.jellyfinPass || cfg.jellyfinPass.startsWith('PON_AQUI')) {
      return null;
    }

    try {
      const res = await fetch(`${cfg.jellyfinUrl}/Users/AuthenticateByName`, {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          Authorization: this.#authHeader(),
          'X-Emby-Authorization': this.#authHeader(),
        },
        body: JSON.stringify({
          Username: cfg.jellyfinUser,
          Pw: cfg.jellyfinPass,
        }),
        signal: AbortSignal.timeout(10000),
      });
      if (!res.ok) return null;
      const data = await res.json();
      if (data?.AccessToken) {
        this.db.setSetting('jellyfinAccessToken', data.AccessToken);
        if (data.User?.Id) {
          this.db.setSetting('jellyfinUserId', data.User.Id);
        }
        return data.AccessToken;
      }
    } catch {
      // Jellyfin puede estar terminando de arrancar
    }
    return null;
  }

  async #request(endpoint, { method = 'GET', json = undefined, retry = true } = {}) {
    const cfg = this.getConfig();
    const token = await this.getToken();
    if (!token) {
      throw new Error('Jellyfin aún no tiene credenciales configuradas.');
    }

    const headers = {
      Accept: 'application/json',
      Authorization: this.#authHeader(token),
      'X-Emby-Authorization': this.#authHeader(token),
      'X-Emby-Token': token,
    };
    let body;
    if (json !== undefined) {
      headers['Content-Type'] = 'application/json';
      body = JSON.stringify(json);
    }

    const res = await fetch(`${cfg.jellyfinUrl}${endpoint}`, {
      method,
      headers,
      body,
      signal: AbortSignal.timeout(12000),
    });

    if (res.status === 401 && retry && !cfg.jellyfinApiKey) {
      this.db.setSetting('jellyfinAccessToken', '');
      await this.authenticateByPassword();
      return this.#request(endpoint, { method, json, retry: false });
    }

    if (!res.ok) {
      throw new Error(`Jellyfin API ${endpoint} devolvió HTTP ${res.status}`);
    }
    const text = await res.text();
    return text ? JSON.parse(text) : null;
  }

  async isHealthy() {
    try {
      const cfg = this.getConfig();
      const pubRes = await fetch(`${cfg.jellyfinUrl}/System/Info/Public`, {
        signal: AbortSignal.timeout(6000),
      });
      if (!pubRes.ok) return { ok: false, error: `HTTP ${pubRes.status}` };
      const pubInfo = await pubRes.json();
      const token = await this.getToken();
      return {
        ok: true,
        authenticated: Boolean(token),
        serverName: pubInfo.ServerName,
        version: pubInfo.Version,
      };
    } catch (err) {
      return { ok: false, authenticated: false, error: err.message };
    }
  }

  async getUsers() {
    try {
      return (await this.#request('/Users')) || [];
    } catch {
      return [];
    }
  }

  async getUserPlayedOrResumedItems(rawUserId) {
    if (!rawUserId) return [];
    try {
      const qs = new URLSearchParams({
        Recursive: 'true',
        IncludeItemTypes: 'Movie,Episode,Series',
        Fields: 'ProviderIds,Path,UserData,RunTimeTicks',
      });
      const data = await this.#request(`/Users/${encodeURIComponent(rawUserId)}/Items?${qs.toString()}`);
      return (data?.Items || []).filter(
        (it) =>
          it.UserData?.Played ||
          (it.UserData?.PlaybackPositionTicks || 0) > 0 ||
          (it.UserData?.PlayCount || 0) > 0 ||
          Boolean(it.UserData?.LastPlayedDate)
      );
    } catch {
      return [];
    }
  }

  async getUserHomeContext(rawUserId, userToken = '') {
    const empty = { userName: '', resumeItems: [], watchedItems: [], favoriteItems: [], latestItems: [] };
    if (!rawUserId || rawUserId === 'default') return empty;
    const cfg = this.getConfig();
    const token = String(userToken || '').replace(/["\r\n]/g, '').trim() || (await this.getToken());
    if (!token) return empty;

    const headers = {
      Accept: 'application/json',
      Authorization: `MediaBrowser Token="${token}"`,
      'X-Emby-Token': token,
    };
    const jfGet = async (ep) => {
      try {
        const res = await fetch(`${cfg.jellyfinUrl}${ep}`, { headers, signal: AbortSignal.timeout(4500) });
        if (!res.ok) return null;
        return res.json();
      } catch {
        return null;
      }
    };

    const uid = encodeURIComponent(rawUserId);
    const fields = 'ProviderIds,Overview,Genres,RunTimeTicks,UserData,SeriesId,ParentId,Path';
    const [me, resume, watched, favorites, latest] = await Promise.all([
      jfGet(`/Users/${uid}`),
      jfGet(`/Users/${uid}/Items/Resume?Limit=15&Recursive=true&MediaTypes=Video&Fields=${fields}`),
      jfGet(
        `/Users/${uid}/Items?Recursive=true&Filters=IsPlayed&SortBy=DatePlayed&SortOrder=Descending&Limit=20&IncludeItemTypes=Movie,Series,Episode&Fields=${fields}`
      ),
      jfGet(
        `/Users/${uid}/Items?Recursive=true&Filters=IsFavorite&Limit=24&IncludeItemTypes=Movie,Series&Fields=${fields}`
      ),
      jfGet(`/Users/${uid}/Items/Latest?Limit=18&Fields=${fields}`),
    ]);

    return {
      userName: me?.Name || '',
      resumeItems: Array.isArray(resume?.Items) ? resume.Items : [],
      watchedItems: Array.isArray(watched?.Items) ? watched.Items : [],
      favoriteItems: Array.isArray(favorites?.Items) ? favorites.Items : [],
      latestItems: Array.isArray(latest) ? latest : Array.isArray(latest?.Items) ? latest.Items : [],
    };
  }

  /**
   * Configura automáticamente en Jellyfin bibliotecas aisladas por usuario:
   * - Cada cuenta dispone de sus propias 3 carpetas en `/data/media/users/<uid>/{movies,series,anime}`
   *   asignadas exclusivamente mediante `UserPolicy.EnableAllFolders = false` + `EnabledFolders`,
   *   mientras los archivos pesados viven una sola vez en `/data/library/_pool/...` enlazados por hardlink (0 MB extra).
   */
  async ensureBootstrap() {
    if (this.bootstrapped) return;
    const savedAdminTok = this.db.getSetting('jellyfinAccessToken');
    if (savedAdminTok && !this.db.getSetting('jellyfinServerApiKey')) {
      await this.#ensureServerApiKey(savedAdminTok);
    }
    const token = await this.getToken();
    if (!token) return;
    await this.#ensureServerApiKey(token, 'Tracearr', 'tracearrJellyfinApiKey');

    if (this.db.getSetting('multiUserMigratedV1') !== '1') {
      return;
    }

    const cfg = this.getConfig();
    try {
      const users = (await this.#request('/Users')) || [];
      if (users.length === 0) {
        this.bootstrapped = true;
        return;
      }

      const primaryAdmin =
        users.find((u) => String(u.Name || '').toLowerCase() === 'sebilebi') ||
        users.find((u) => u.Policy?.IsAdministrator) ||
        users[0];
      const primaryAdminUid = JellyfinClient.normalizeId(primaryAdmin?.Id);
      if (primaryAdminUid) {
        this.db.setSetting('primaryAdminUserId', primaryAdminUid);
      }

      let virtualFolders = (await this.#request('/Library/VirtualFolders')) || [];
      const legacyGlobalRoots = new Set([
        `${cfg.jellyfinMediaRoot}/movies`,
        `${cfg.jellyfinMediaRoot}/series`,
        `${cfg.jellyfinMediaRoot}/anime`,
      ]);

      let removedLegacy = false;
      for (const vf of virtualFolders) {
        const locs = vf.Locations || [];
        const isLegacyRoot = locs.some((l) => legacyGlobalRoots.has(l));
        const isEmptyDefault = locs.length === 0 && ['Películas', 'Series', 'Anime'].includes(vf.Name);
        if (isLegacyRoot || isEmptyDefault) {
          await this.#request(`/Library/VirtualFolders?name=${encodeURIComponent(vf.Name)}&refreshLibrary=false`, {
            method: 'DELETE',
          }).catch(() => {});
          removedLegacy = true;
        }
      }
      if (removedLegacy) {
        virtualFolders = (await this.#request('/Library/VirtualFolders')) || [];
      }

      const existingPaths = new Set();
      for (const vf of virtualFolders) {
        for (const loc of vf.Locations || []) existingPaths.add(loc);
      }

      let createdAny = false;
      for (const u of users) {
        const uid = JellyfinClient.normalizeId(u.Id);
        if (!uid) continue;
        const cleanUserName = String(u.Name || uid.slice(0, 6)).replace(/[<>:"/\\|?*]/g, '').trim();
        const isPrimary = uid === primaryAdminUid;
        const suffix = isPrimary ? '' : ` · ${cleanUserName}`;

        for (const sub of ['movies', 'series', 'anime']) {
          fs.mkdirSync(path.join(cfg.mediaRoot, 'users', uid, sub), { recursive: true });
        }

        const userLibs = [
          {
            name: `Películas${suffix}`,
            collectionType: 'movies',
            folderPath: `${cfg.jellyfinMediaRoot}/users/${uid}/movies`,
            isTv: false,
          },
          {
            name: `Series${suffix}`,
            collectionType: 'tvshows',
            folderPath: `${cfg.jellyfinMediaRoot}/users/${uid}/series`,
            isTv: true,
          },
          {
            name: `Anime${suffix}`,
            collectionType: 'tvshows',
            folderPath: `${cfg.jellyfinMediaRoot}/users/${uid}/anime`,
            isTv: true,
          },
        ];

        for (const lib of userLibs) {
          if (existingPaths.has(lib.folderPath)) continue;

          const libraryOptions = {
            EnableRealtimeMonitor: true,
            PreferredMetadataLanguage: 'es',
            MetadataCountryCode: 'ES',
            SaveLocalMetadata: false,
            TypeOptions: lib.isTv
              ? [
                  {
                    Type: 'Series',
                    MetadataFetchers: ['TheMovieDb', 'The Open Movie Database', 'Missing Episode Fetcher'],
                    MetadataFetcherOrder: ['TheMovieDb', 'The Open Movie Database', 'Missing Episode Fetcher'],
                  },
                ]
              : [],
          };

          const qs = new URLSearchParams({
            name: lib.name,
            collectionType: lib.collectionType,
            paths: lib.folderPath,
            refreshLibrary: 'false',
          });

          await this.#request(`/Library/VirtualFolders?${qs.toString()}`, {
            method: 'POST',
            json: { LibraryOptions: libraryOptions },
          });
          existingPaths.add(lib.folderPath);
          createdAny = true;
          console.log(`[SebiTV] Biblioteca personal creada para ${cleanUserName}: ${lib.name} (${lib.folderPath})`);
        }
      }

      if (createdAny) {
        virtualFolders = (await this.#request('/Library/VirtualFolders')) || [];
      }

      for (const u of users) {
        const uid = JellyfinClient.normalizeId(u.Id);
        if (!uid) continue;
        const userPrefix = `${cfg.jellyfinMediaRoot}/users/${uid}/`;
        const allowedFolderIds = virtualFolders
          .filter((vf) => vf.ItemId && (vf.Locations || []).some((loc) => loc.startsWith(userPrefix)))
          .map((vf) => vf.ItemId);

        if (allowedFolderIds.length > 0) {
          const curEnabled = (u.Policy?.EnabledFolders || []).map((x) => JellyfinClient.normalizeId(x)).sort().join(',');
          const nextEnabled = allowedFolderIds.map((x) => JellyfinClient.normalizeId(x)).sort().join(',');
          if (u.Policy?.EnableAllFolders !== false || curEnabled !== nextEnabled) {
            await this.#request(`/Users/${encodeURIComponent(u.Id)}/Policy`, {
              method: 'POST',
              json: {
                ...(u.Policy || {}),
                EnableAllFolders: false,
                EnabledFolders: allowedFolderIds,
              },
            });
          }
        }

        if (!u.Configuration?.DisplayMissingEpisodes) {
          await this.#request(`/Users/${encodeURIComponent(u.Id)}/Configuration`, {
            method: 'POST',
            json: {
              ...(u.Configuration || {}),
              DisplayMissingEpisodes: true,
              RememberAudioSelections: true,
              RememberSubtitleSelections: true,
            },
          });
        }

        this.provisionedUserIds.add(uid);
      }

      if (createdAny || removedLegacy) {
        await this.refreshLibraries();
      }

      this.bootstrapped = true;
    } catch (err) {
      console.warn(`[SebiTV] Aviso en autoconfiguración multi-usuario de Jellyfin: ${err.message}`);
    }
  }

  toJellyfinPath(localMediaPath) {
    const cfg = this.getConfig();
    const normLocal = localMediaPath.replace(/\\/g, '/');
    const normRoot = cfg.mediaRoot.replace(/\\/g, '/').replace(/\/+$/, '');
    if (normLocal.startsWith(normRoot)) {
      return `${cfg.jellyfinMediaRoot.replace(/\/+$/, '')}${normLocal.slice(normRoot.length)}`;
    }
    return normLocal;
  }

  async notifyMediaUpdated(localMediaPath, updateType = 'Created') {
    try {
      const jfPath = this.toJellyfinPath(localMediaPath);
      await this.#request('/Library/Media/Updated', {
        method: 'POST',
        json: {
          Updates: [{ Path: jfPath, UpdateType: updateType }],
        },
      });
    } catch {
      try {
        await this.refreshLibraries();
      } catch {
        // Ignorar si Jellyfin no responde
      }
    }
  }

  async refreshLibraries() {
    try {
      await this.#request('/Library/Refresh', { method: 'POST' });
    } catch {
      // Ignorar
    }
  }

  async refreshItem(jellyfinItemId) {
    if (!jellyfinItemId) return;
    try {
      const qs = new URLSearchParams({
        Recursive: 'true',
        MetadataRefreshMode: 'Default',
        ImageRefreshMode: 'Default',
        ReplaceAllMetadata: 'false',
      });
      await this.#request(`/Items/${jellyfinItemId}/Refresh?${qs.toString()}`, { method: 'POST' });
    } catch {
      // Ignorar
    }
  }

  async deleteItem(jellyfinItemId) {
    if (!jellyfinItemId) return;
    try {
      await this.#request(`/Items/${encodeURIComponent(jellyfinItemId)}`, { method: 'DELETE' });
    } catch {
      // Si el token pertenece a un usuario sin permiso de borrado en Jellyfin, el escaneo de carpeta limpia la ficha
    }
  }

  async getActiveSessions() {
    try {
      return (await this.#request('/Sessions')) || [];
    } catch {
      return [];
    }
  }

  async findItemByTmdb(tmdbId, mediaType) {
    try {
      const includeTypes = mediaType === 'movie' ? 'Movie' : 'Series';
      const qs = new URLSearchParams({
        Recursive: 'true',
        IncludeItemTypes: includeTypes,
        Fields: 'ProviderIds,Path',
      });
      const data = await this.#request(`/Items?${qs.toString()}`);
      const items = data?.Items || [];
      return (
        items.find((it) => String(it.ProviderIds?.Tmdb || '') === String(tmdbId)) || null
      );
    } catch {
      return null;
    }
  }

  async getItemDetails(jellyfinItemId) {
    try {
      const qs = new URLSearchParams({
        Fields: 'ProviderIds,Path,MediaSources,LocationType',
      });
      const data = await this.#request(`/Items?Ids=${encodeURIComponent(jellyfinItemId)}&${qs.toString()}`);
      return data?.Items?.[0] || null;
    } catch {
      return null;
    }
  }

  async getUserItemDetails(itemId, token, userId) {
    const query = new URLSearchParams({ userId });
    try {
      const response = await fetch(`${this.getConfig().jellyfinUrl}/Items/${encodeURIComponent(itemId)}?${query}`, {
        headers: { Authorization: `MediaBrowser Token="${String(token).replace(/["\r\n]/g, '').trim()}"` },
        signal: AbortSignal.timeout(6000),
        redirect: 'error',
      });
      return response.ok ? await response.json() : null;
    } catch {
      return null;
    }
  }

  async getSeriesEpisodesInJellyfin(seriesJellyfinId) {
    if (!seriesJellyfinId) return [];
    try {
      const qs = new URLSearchParams({
        Fields: 'ProviderIds,Path,MediaSources,LocationType,UserData',
        EnableMissing: 'true',
      });
      const data = await this.#request(`/Shows/${encodeURIComponent(seriesJellyfinId)}/Episodes?${qs.toString()}`);
      return data?.Items || [];
    } catch {
      return [];
    }
  }

  /**
   * Busca en Jellyfin el elemento exacto por ruta de archivo físico (/data/media/.../S04E220.mkv),
   * independientemente de cómo numere Jellyfin las temporadas, esperando si está escaneando.
   */
  async findPlayableItemByPath(localFilePath, { maxWaitMs = 14000, strictExactPath = false, userId = null } = {}) {
    if (!localFilePath) return null;
    const expectedJfPath = this.toJellyfinPath(localFilePath).replace(/\\/g, '/');
    const mustBeExact = strictExactPath || expectedJfPath.includes('/users/');
    const fileName = expectedJfPath.split('/').pop();
    const normUid = userId && userId !== 'default' ? JellyfinClient.normalizeId(userId) : null;
    const deadline = Date.now() + maxWaitMs;
    let triggeredScan = false;

    while (Date.now() <= deadline) {
      try {
        const qs = new URLSearchParams({
          Recursive: 'true',
          IncludeItemTypes: 'Episode,Movie,Video',
          Fields: 'Path,LocationType,MediaSources',
        });
        const endpoints = normUid ? [`/Users/${encodeURIComponent(normUid)}/Items?${qs.toString()}`, `/Items?${qs.toString()}`] : [`/Items?${qs.toString()}`];
        for (const ep of endpoints) {
          let data = null;
          try {
            data = await this.#request(ep);
          } catch {
            continue;
          }
          const items = data?.Items || [];
          const exact =
            items.find((it) => it.Path && it.Path.replace(/\\/g, '/') === expectedJfPath) ||
            (!mustBeExact
              ? items.find((it) => it.Path && fileName && it.Path.replace(/\\/g, '/').endsWith(`/${fileName}`))
              : null);
          if (exact?.Id) {
            return exact;
          }
        }
      } catch {
        // Ignorar errores transitorios
      }

      if (!triggeredScan) {
        triggeredScan = true;
        await this.notifyMediaUpdated(localFilePath, 'Created');
        await this.refreshLibraries();
      }
      await new Promise((r) => setTimeout(r, 1000));
    }
    return null;
  }

  #clientAuthHeader({ appName = 'Jellyfin App', deviceName = 'Mobile', deviceId = 'sebitv-paired-app', appVersion = '1.0.0', token = null } = {}) {
    const clean = (s) => String(s || '').replace(/["\r\n]/g, '').trim() || 'Jellyfin';
    const base = `MediaBrowser Client="${clean(appName)}", Device="${clean(deviceName)}", DeviceId="${clean(deviceId)}", Version="${clean(appVersion)}"`;
    return token ? `${base}, Token="${clean(token)}"` : base;
  }

  async getPublicServerInfo() {
    const cfg = this.getConfig();
    const res = await fetch(`${cfg.jellyfinUrl}/System/Info/Public`, {
      headers: { Accept: 'application/json' },
      signal: AbortSignal.timeout(6000),
    });
    if (!res.ok) throw new Error(`Jellyfin /System/Info/Public devolvió HTTP ${res.status}`);
    const info = await res.json();
    if (info?.Id) this.cachedPublicInfo = info;
    return info;
  }

  async verifyUserToken(accessToken, userIdHint = '') {
    if (!accessToken) return { ok: false };
    try {
      const cfg = this.getConfig();
      const cleanToken = String(accessToken).replace(/["\r\n]/g, '').trim();
      if (!cleanToken) return { ok: false };
      // Jellyfin 12.x exige Authorization: MediaBrowser Token="..." (rechaza X-Emby-Token en solitario con 401),
      // pero sin Device="SebiTV-Engine" para no sobrescribir nunca el DeviceName/AppVersion real del móvil o navegador.
      const headers = {
        Accept: 'application/json',
        Authorization: `MediaBrowser Token="${cleanToken}"`,
        'X-Emby-Token': cleanToken,
      };
      const [pubInfo, meRes] = await Promise.all([
        this.cachedPublicInfo
          ? Promise.resolve(this.cachedPublicInfo)
          : fetch(`${cfg.jellyfinUrl}/System/Info/Public`, {
              headers: { Accept: 'application/json' },
              signal: AbortSignal.timeout(6000),
            })
              .then((r) => (r.ok ? r.json() : {}))
              .then((info) => {
                if (info?.Id) this.cachedPublicInfo = info;
                return info;
              })
              .catch(() => ({})),
        fetch(`${cfg.jellyfinUrl}/Users/Me`, { headers, signal: AbortSignal.timeout(6000) }),
      ]);
      let userObj = meRes.ok ? await meRes.json().catch(() => null) : null;
      if (!userObj && userIdHint) {
        const uRes = await fetch(`${cfg.jellyfinUrl}/Users/${encodeURIComponent(userIdHint)}`, {
          headers,
          signal: AbortSignal.timeout(6000),
        });
        if (uRes.ok) userObj = await uRes.json().catch(() => null);
      }
      if (!userObj?.Id || userObj?.Policy?.IsDisabled) {
        return { ok: false };
      }
      return {
        ok: true,
        userId: userObj.Id,
        userName: userObj.Name || 'Usuario',
        isAdmin: userObj.Policy?.IsAdministrator === true,
        serverId: pubInfo?.Id || '',
        serverName: pubInfo?.ServerName || 'SebiTV',
      };
    } catch {
      return { ok: false };
    }
  }

  async isUserActive(jfUserId) {
    if (!jfUserId) return false;
    try {
      const token = await this.getToken();
      if (!token) return true;
      const cfg = this.getConfig();
      const res = await fetch(`${cfg.jellyfinUrl}/Users/${encodeURIComponent(jfUserId)}`, {
        headers: {
          Accept: 'application/json',
          Authorization: this.#authHeader(token),
          'X-Emby-Authorization': this.#authHeader(token),
          'X-Emby-Token': token,
        },
        signal: AbortSignal.timeout(5000),
      });
      if (res.status === 404) return false;
      if (!res.ok) return true;
      const userObj = await res.json().catch(() => null);
      return Boolean(userObj?.Id && !userObj?.Policy?.IsDisabled);
    } catch {
      return true;
    }
  }

  async getWebInviteUser(userId) {
    return this.#request(`/Users/${encodeURIComponent(userId)}`, { retry: false });
  }

  async logoutWebInviteSession(token) {
    if (!token) return;
    await fetch(`${this.getConfig().jellyfinUrl}/Sessions/Logout`, {
      method: 'POST',
      headers: { Authorization: `MediaBrowser Token="${token}"`, 'X-Emby-Token': token },
      signal: AbortSignal.timeout(6000),
    });
  }

  async authorizeQuickConnectForDevice({ seedToken, appName, deviceName, deviceId, appVersion, targetUserId }) {
    const cfg = this.getConfig();
    const clientHdr = this.#clientAuthHeader({ appName, deviceName, deviceId, appVersion });

    // Asegurar que QuickConnect esté habilitado en el servidor si tenemos token admin
    const enabledRes = await fetch(`${cfg.jellyfinUrl}/QuickConnect/Enabled`, {
      signal: AbortSignal.timeout(5000),
    }).catch(() => null);
    if (targetUserId && (!enabledRes?.ok || (await enabledRes.text()).trim() !== 'true')) {
      throw new Error('Quick Connect no está disponible en Jellyfin.');
    }
    if (!targetUserId && enabledRes?.ok) {
      const isEnabled = (await enabledRes.text().catch(() => '')).trim().toLowerCase() === 'true';
      if (!isEnabled) {
        try {
          const sysCfg = await this.#request('/System/Configuration');
          if (sysCfg && !sysCfg.QuickConnectAvailable) {
            await this.#request('/System/Configuration', {
              method: 'POST',
              json: { ...sysCfg, QuickConnectAvailable: true },
            });
          }
        } catch {
          // Continuar si el token maestro no estaba disponible
        }
      }
    }

    const initRes = await fetch(`${cfg.jellyfinUrl}/QuickConnect/Initiate`, {
      method: 'POST',
      headers: {
        Accept: 'application/json',
        Authorization: clientHdr,
        'X-Emby-Authorization': clientHdr,
      },
      signal: AbortSignal.timeout(8000),
    });
    if (!initRes.ok) {
      throw new Error(`QuickConnect/Initiate devolvió HTTP ${initRes.status}`);
    }
    const initData = await initRes.json();
    const secret = initData?.Secret;
    const code = initData?.Code;
    if (!secret || !code) {
      throw new Error('Jellyfin no devolvió código QuickConnect válido.');
    }

    const userHdr = this.#authHeader(seedToken);
    const params = new URLSearchParams({ code });
    if (targetUserId) params.set('userId', targetUserId);
    const authRes = await fetch(`${cfg.jellyfinUrl}/QuickConnect/Authorize?${params}`, {
      method: 'POST',
      headers: {
        Accept: 'application/json',
        Authorization: userHdr,
        'X-Emby-Authorization': userHdr,
        'X-Emby-Token': seedToken,
      },
      signal: AbortSignal.timeout(8000),
    });
    if (!authRes.ok || (targetUserId && (await authRes.json().catch(() => false)) !== true)) {
      throw new Error(`No se pudo autorizar QuickConnect para la cuenta activa (HTTP ${authRes.status}).`);
    }

    return { ok: true, secret, code };
  }

  async exchangeQuickConnectSecret({ secret, appName, deviceName, deviceId, appVersion }) {
    const cfg = this.getConfig();
    const clientHdr = this.#clientAuthHeader({ appName, deviceName, deviceId, appVersion });
    const res = await fetch(`${cfg.jellyfinUrl}/Users/AuthenticateWithQuickConnect`, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        Accept: 'application/json',
        Authorization: clientHdr,
        'X-Emby-Authorization': clientHdr,
      },
      body: JSON.stringify({ Secret: secret }),
      signal: AbortSignal.timeout(8000),
    });
    if (!res.ok) {
      throw new Error(`AuthenticateWithQuickConnect devolvió HTTP ${res.status}`);
    }
    return res.json();
  }
}
