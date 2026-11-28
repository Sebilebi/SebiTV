export class JellyfinClient {
  constructor(getConfig, db) {
    this.getConfig = getConfig;
    this.db = db;
    this.bootstrapped = false;
  }

  #authHeader(token = null) {
    const base = 'MediaBrowser Client="SebiTV", Device="SebiTV-Engine", DeviceId="sebitv-docker-engine", Version="1.0.0"';
    return token ? `${base}, Token="${token}"` : base;
  }

  async saveBrowserToken(accessToken, userId = '') {
    if (!accessToken) return { ok: false, isAdmin: false };
    try {
      const cfg = this.getConfig();
      const headers = {
        Accept: 'application/json',
        Authorization: this.#authHeader(accessToken),
        'X-Emby-Authorization': this.#authHeader(accessToken),
        'X-Emby-Token': accessToken,
      };

      // Verificar identidad y si la sesión del navegador pertenece a un Administrador de Jellyfin
      let isAdmin = null;
      const userEndpoint = userId ? `/Users/${encodeURIComponent(userId)}` : '/Users/Me';
      const userRes = await fetch(`${cfg.jellyfinUrl}${userEndpoint}`, {
        headers,
        signal: AbortSignal.timeout(6000),
      }).catch(() => null);

      if (userRes?.ok) {
        const userObj = await userRes.json().catch(() => null);
        isAdmin = Boolean(userObj?.Policy?.IsAdministrator);
      } else {
        const verifyRes = await fetch(`${cfg.jellyfinUrl}/System/Info`, {
          headers,
          signal: AbortSignal.timeout(6000),
        });
        if (!verifyRes.ok) return { ok: false, isAdmin: false };
        isAdmin = true;
      }

      // Solo sobrescribir el token maestro del motor si el usuario es Administrador (nunca con cuentas de amigos)
      if (isAdmin) {
        this.db.setSetting('jellyfinAccessToken', accessToken);
        if (userId) this.db.setSetting('jellyfinUserId', userId);
        this.bootstrapped = false;
        await this.ensureBootstrap();
      }
      return { ok: true, isAdmin };
    } catch {
      return { ok: false, isAdmin: false };
    }
  }

  async getToken() {
    const cfg = this.getConfig();
    if (cfg.jellyfinApiKey) return cfg.jellyfinApiKey;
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

  /**
   * Configura automáticamente en Jellyfin:
   * 1. Las 3 bibliotecas (Películas, Series, Anime) con metadatos en Español (ES)
   *    y "Missing Episode Fetcher" activado para mostrar capítulos sin botón Play cuando no hay archivo.
   * 2. "DisplayMissingEpisodes = true" en todos los perfiles de usuario.
   */
  async ensureBootstrap() {
    if (this.bootstrapped) return;
    const token = await this.getToken();
    if (!token) return;

    const cfg = this.getConfig();
    try {
      const virtualFolders = (await this.#request('/Library/VirtualFolders')) || [];
      const existingPaths = new Set();
      for (const vf of virtualFolders) {
        const locs = vf.Locations || [];
        if (locs.length === 0 && ['Películas', 'Series', 'Anime'].includes(vf.Name)) {
          // Limpiar librería vacía si se creó sin ruta anteriormente
          await this.#request(`/Library/VirtualFolders?name=${encodeURIComponent(vf.Name)}&refreshLibrary=false`, {
            method: 'DELETE',
          }).catch(() => {});
          continue;
        }
        for (const loc of locs) existingPaths.add(loc);
      }

      const desiredLibraries = [
        {
          name: 'Películas',
          collectionType: 'movies',
          folderPath: `${cfg.jellyfinMediaRoot}/movies`,
          isTv: false,
        },
        {
          name: 'Series',
          collectionType: 'tvshows',
          folderPath: `${cfg.jellyfinMediaRoot}/series`,
          isTv: true,
        },
        {
          name: 'Anime',
          collectionType: 'tvshows',
          folderPath: `${cfg.jellyfinMediaRoot}/anime`,
          isTv: true,
        },
      ];

      let createdAny = false;
      for (const lib of desiredLibraries) {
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

        // En Jellyfin 12.x `paths` DEBE viajar como query parameter en POST /Library/VirtualFolders
        const qs = new URLSearchParams({
          name: lib.name,
          collectionType: lib.collectionType,
          paths: lib.folderPath,
          refreshLibrary: 'true',
        });

        await this.#request(`/Library/VirtualFolders?${qs.toString()}`, {
          method: 'POST',
          json: {
            LibraryOptions: libraryOptions,
          },
        });
        createdAny = true;
        console.log(`[SebiTV] Biblioteca Jellyfin creada automáticamente: ${lib.name} (${lib.folderPath})`);
      }

      if (createdAny) {
        await this.refreshLibraries();
      }

      // Activar DisplayMissingEpisodes=true en todos los usuarios para que vean los capítulos virtuales sin botón Play
      const users = (await this.#request('/Users')) || [];
      for (const u of users) {
        if (!u.Configuration?.DisplayMissingEpisodes) {
          await this.#request(`/Users/${u.Id}/Configuration`, {
            method: 'POST',
            json: {
              ...(u.Configuration || {}),
              DisplayMissingEpisodes: true,
              RememberAudioSelections: true,
              RememberSubtitleSelections: true,
            },
          });
        }
      }

      this.bootstrapped = true;
    } catch (err) {
      console.warn(`[SebiTV] Aviso en autoconfiguración de Jellyfin: ${err.message}`);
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
  async findPlayableItemByPath(localFilePath, { maxWaitMs = 12000 } = {}) {
    if (!localFilePath) return null;
    const expectedJfPath = this.toJellyfinPath(localFilePath).replace(/\\/g, '/');
    const fileName = expectedJfPath.split('/').pop();
    const deadline = Date.now() + maxWaitMs;
    let triggeredScan = false;

    while (Date.now() <= deadline) {
      try {
        const qs = new URLSearchParams({
          Recursive: 'true',
          IncludeItemTypes: 'Episode,Movie,Video',
          Fields: 'Path,LocationType,MediaSources',
        });
        const data = await this.#request(`/Items?${qs.toString()}`);
        const items = data?.Items || [];
        const exact =
          items.find((it) => it.Path && it.Path.replace(/\\/g, '/') === expectedJfPath) ||
          items.find((it) => it.Path && fileName && it.Path.replace(/\\/g, '/').endsWith(`/${fileName}`));
        if (exact?.Id) {
          return exact;
        }
      } catch {
        // Ignorar errores transitorios
      }

      if (!triggeredScan) {
        triggeredScan = true;
        await this.notifyMediaUpdated(localFilePath, 'Created');
        await this.refreshLibraries();
      }
      await new Promise((r) => setTimeout(r, 2000));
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
    return res.json();
  }

  async verifyUserToken(accessToken, userIdHint = '') {
    if (!accessToken) return { ok: false };
    try {
      const cfg = this.getConfig();
      const headers = {
        Accept: 'application/json',
        Authorization: this.#authHeader(accessToken),
        'X-Emby-Authorization': this.#authHeader(accessToken),
        'X-Emby-Token': accessToken,
      };
      const [pubRes, meRes] = await Promise.all([
        fetch(`${cfg.jellyfinUrl}/System/Info/Public`, { headers: { Accept: 'application/json' }, signal: AbortSignal.timeout(6000) }),
        fetch(`${cfg.jellyfinUrl}/Users/Me`, { headers, signal: AbortSignal.timeout(6000) }),
      ]);
      const pubInfo = pubRes.ok ? await pubRes.json().catch(() => ({})) : {};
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
        isAdmin: Boolean(userObj?.Policy?.IsAdministrator),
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

  async authorizeQuickConnectForDevice({ seedToken, appName, deviceName, deviceId, appVersion }) {
    const cfg = this.getConfig();
    const clientHdr = this.#clientAuthHeader({ appName, deviceName, deviceId, appVersion });

    // Asegurar que QuickConnect esté habilitado en el servidor si tenemos token admin
    const enabledRes = await fetch(`${cfg.jellyfinUrl}/QuickConnect/Enabled`, {
      signal: AbortSignal.timeout(5000),
    }).catch(() => null);
    if (enabledRes?.ok) {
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
    const authRes = await fetch(`${cfg.jellyfinUrl}/QuickConnect/Authorize?code=${encodeURIComponent(code)}`, {
      method: 'POST',
      headers: {
        Accept: 'application/json',
        Authorization: userHdr,
        'X-Emby-Authorization': userHdr,
        'X-Emby-Token': seedToken,
      },
      signal: AbortSignal.timeout(8000),
    });
    if (!authRes.ok) {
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
