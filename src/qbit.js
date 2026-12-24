const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

export class QbitClient {
  constructor(getConfig) {
    this.getConfig = getConfig;
    this.cookie = null;
  }

  async #login() {
    const cfg = this.getConfig();
    if (!cfg.qbitPass) return;
    const res = await fetch(`${cfg.qbitUrl}/api/v2/auth/login`, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/x-www-form-urlencoded',
        Referer: cfg.qbitUrl,
      },
      body: new URLSearchParams({
        username: cfg.qbitUser || 'admin',
        password: cfg.qbitPass,
      }).toString(),
      signal: AbortSignal.timeout(8000),
    });
    const setCookie = res.headers.get('set-cookie');
    if (setCookie) {
      this.cookie = setCookie.split(';')[0];
    }
  }

  async #request(endpoint, { method = 'GET', form = null, formData = null, retryAuth = true } = {}) {
    const cfg = this.getConfig();
    const headers = { Referer: cfg.qbitUrl };
    if (this.cookie) headers.Cookie = this.cookie;

    let body;
    if (formData) {
      body = formData;
    } else if (form) {
      headers['Content-Type'] = 'application/x-www-form-urlencoded';
      body = new URLSearchParams(form).toString();
    }

    const res = await fetch(`${cfg.qbitUrl}${endpoint}`, {
      method,
      headers,
      body,
      signal: AbortSignal.timeout(12000),
    });

    if (res.status === 403 && retryAuth && cfg.qbitPass) {
      await this.#login();
      return this.#request(endpoint, { method, form, formData, retryAuth: false });
    }

    if (!res.ok) {
      throw new Error(`qBittorrent API ${endpoint} devolvió HTTP ${res.status}`);
    }
    return res;
  }

  async isHealthy() {
    try {
      const res = await this.#request('/api/v2/app/version');
      const ver = await res.text();
      return { ok: true, version: ver.trim() };
    } catch (err) {
      return { ok: false, error: err.message };
    }
  }

  async addTorrent({
    magnet,
    torrentUrl,
    torrentBuffer = null,
    torrentFilename = null,
    savePath = '/data/downloads',
    category = 'sebitv',
  }) {
    const primaryUrl = torrentUrl || magnet;
    if (!torrentBuffer && !primaryUrl) {
      throw new Error('Se requiere magnet, torrentUrl o archivo .torrent para añadir a qBittorrent.');
    }

    const parseAddResponse = async (res) => {
      const text = await res.text().catch(() => '');
      if (text && text.trim().startsWith('{')) {
        try {
          const data = JSON.parse(text);
          const firstId = Array.isArray(data?.added_torrent_ids) ? data.added_torrent_ids[0] : null;
          if (typeof firstId === 'string' && /^[a-f0-9]{40}$/i.test(firstId.trim())) {
            return { addedHash: firstId.trim().toLowerCase() };
          }
        } catch {
          // ignorar JSON parcial
        }
      }
      return {};
    };

    const tryAdd = async (urls) => {
      try {
        const res = await this.#request('/api/v2/torrents/add', {
          method: 'POST',
          form: {
            urls,
            savepath: savePath,
            category,
            sequentialDownload: 'false',
            firstLastPiecePrio: 'true',
          },
        });
        return await parseAddResponse(res);
      } catch (err) {
        // En qBittorrent v5.x, HTTP 409 significa que ese mismo infoHash ya está añadido en el cliente
        if (!String(err.message).includes('HTTP 409')) {
          throw err;
        }
        return {};
      }
    };

    if (torrentBuffer && torrentBuffer.length > 0) {
      try {
        const fd = new FormData();
        fd.append(
          'torrents',
          new Blob([torrentBuffer], { type: 'application/x-bittorrent' }),
          torrentFilename || 'release.torrent'
        );
        fd.append('savepath', savePath);
        fd.append('category', category);
        fd.append('sequentialDownload', 'false');
        fd.append('firstLastPiecePrio', 'true');
        const res = await this.#request('/api/v2/torrents/add', {
          method: 'POST',
          formData: fd,
        });
        return await parseAddResponse(res);
      } catch (err) {
        if (String(err.message).includes('HTTP 409')) {
          return {};
        }
        if (primaryUrl) {
          return await tryAdd(primaryUrl);
        }
        throw err;
      }
    }

    try {
      return await tryAdd(primaryUrl);
    } catch (err) {
      if (torrentUrl && magnet && primaryUrl === torrentUrl) {
        return await tryAdd(magnet);
      }
      throw err;
    }
  }

  async getTorrents(hashes = null) {
    const query = hashes?.length ? `?hashes=${hashes.map((h) => h.toLowerCase()).join('|')}` : '';
    const res = await this.#request(`/api/v2/torrents/info${query}`);
    return res.json();
  }

  async getTorrentByHash(hash) {
    if (!hash) return null;
    const list = await this.getTorrents([hash]);
    return list[0] || null;
  }

  async getTorrentFiles(hash) {
    const res = await this.#request(`/api/v2/torrents/files?hash=${encodeURIComponent(hash.toLowerCase())}`);
    const files = await res.json();
    return (files || []).map((f, idx) => ({
      ...f,
      index: f.index !== undefined ? f.index : idx,
    }));
  }

  async waitForFilesMetadata(hash, timeoutMs = 45000) {
    const deadline = Date.now() + timeoutMs;
    while (Date.now() < deadline) {
      try {
        const files = await this.getTorrentFiles(hash);
        // Cuando un magnet aún descarga metadatos, files está vacío o solo muestra el hash
        if (files.length > 0 && files.some((f) => (f.size || 0) > 0)) {
          return files;
        }
      } catch {
        // Seguir esperando metadatos
      }
      await sleep(1500);
    }
    return [];
  }

  async setFilePriorities(hash, indices, priority) {
    if (!indices || indices.length === 0) return;
    await this.#request('/api/v2/torrents/filePrio', {
      method: 'POST',
      form: {
        hash: hash.toLowerCase(),
        id: indices.join('|'),
        priority: String(priority),
      },
    });
  }

  /**
   * Activa únicamente los índices deseados (prioridad 7 máxima) y desactiva el resto (prioridad 0)
   * si no están siendo usados por otro capítulo activo del mismo pack.
   */
  async selectOnlyNeededFiles(hash, allFileIndices, activeNeededIndices) {
    const neededSet = new Set(activeNeededIndices);
    const toDisable = allFileIndices.filter((idx) => !neededSet.has(idx));
    const toEnable = allFileIndices.filter((idx) => neededSet.has(idx));

    if (toDisable.length > 0) {
      await this.setFilePriorities(hash, toDisable, 0);
    }
    if (toEnable.length > 0) {
      await this.setFilePriorities(hash, toEnable, 7);
    }
  }

  async pauseTorrents(hashes) {
    const list = (Array.isArray(hashes) ? hashes : [hashes])
      .filter(Boolean)
      .map((h) => String(h).toLowerCase());
    if (list.length === 0) return;
    const joined = [...new Set(list)].join('|');
    try {
      // qBittorrent v5.x reemplazó /pause por /stop
      await this.#request('/api/v2/torrents/stop', {
        method: 'POST',
        form: { hashes: joined },
      });
    } catch (err) {
      if (String(err.message).includes('HTTP 404')) {
        await this.#request('/api/v2/torrents/pause', {
          method: 'POST',
          form: { hashes: joined },
        });
        return;
      }
      throw err;
    }
  }

  async resumeTorrents(hashes) {
    const list = (Array.isArray(hashes) ? hashes : [hashes])
      .filter(Boolean)
      .map((h) => String(h).toLowerCase());
    if (list.length === 0) return;
    const joined = [...new Set(list)].join('|');
    try {
      // qBittorrent v5.x reemplazó /resume por /start
      await this.#request('/api/v2/torrents/start', {
        method: 'POST',
        form: { hashes: joined },
      });
    } catch (err) {
      if (String(err.message).includes('HTTP 404')) {
        await this.#request('/api/v2/torrents/resume', {
          method: 'POST',
          form: { hashes: joined },
        });
        return;
      }
      throw err;
    }
  }

  async setPreferences(prefs = {}) {
    await this.#request('/api/v2/app/setPreferences', {
      method: 'POST',
      form: {
        json: JSON.stringify(prefs),
      },
    });
  }

  async deleteTorrent(hash, deleteFiles = true) {
    if (!hash) return;
    await this.#request('/api/v2/torrents/delete', {
      method: 'POST',
      form: {
        hashes: hash.toLowerCase(),
        deleteFiles: deleteFiles ? 'true' : 'false',
      },
    });
  }
}
