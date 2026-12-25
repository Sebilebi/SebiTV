const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

export class QbitClient {
  constructor(getConfig) {
    this.getConfig = getConfig;
    this.cookie = null;
    this.hashAliases = new Map(); // infohash_v1 (o solicitado) -> hash activo en qBittorrent v5 (p.ej. truncado v2)
  }

  getCanonicalHash(hash) {
    if (!hash) return null;
    const h = String(hash).toLowerCase();
    return this.hashAliases.get(h) || h;
  }

  #matchesTorrentHash(tor, targetHash) {
    if (!tor || !targetHash) return false;
    const h = String(targetHash).toLowerCase();
    const active = String(tor.hash || '').toLowerCase();
    const v1 = String(tor.infohash_v1 || '').toLowerCase();
    const v2 = String(tor.infohash_v2 || '').toLowerCase();
    return active === h || (v1 && v1 === h) || (v2 && v2.startsWith(h));
  }

  #recordTorrents(list = []) {
    for (const t of list || []) {
      const active = String(t?.hash || '').toLowerCase();
      if (!active) continue;
      const v1 = String(t?.infohash_v1 || '').toLowerCase();
      const v2 = String(t?.infohash_v2 || '').toLowerCase();
      if (v1 && v1 !== active) this.hashAliases.set(v1, active);
      if (v2 && v2.length >= 40) {
        const v2Short = v2.slice(0, 40);
        if (v2Short !== active) this.hashAliases.set(v2Short, active);
      }
    }
  }

  async resolveActiveHash(hash) {
    if (!hash) return null;
    const h = String(hash).toLowerCase();
    const cached = this.hashAliases.get(h);
    if (cached) return cached;
    try {
      const all = await this.getTorrents();
      const match = (all || []).find((t) => this.#matchesTorrentHash(t, h));
      if (match?.hash) {
        const active = String(match.hash).toLowerCase();
        if (active !== h) this.hashAliases.set(h, active);
        return active;
      }
    } catch {
      // Ignorar fallo puntual al consultar lista completa
    }
    return h;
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
    if (!hashes?.length) {
      const res = await this.#request('/api/v2/torrents/info');
      const list = await res.json();
      this.#recordTorrents(list);
      return list;
    }

    const clean = [...new Set(hashes.filter(Boolean).map((h) => String(h).toLowerCase()))];
    const mapped = [...new Set(clean.map((h) => this.getCanonicalHash(h)))];
    const res = await this.#request(`/api/v2/torrents/info?hashes=${mapped.join('|')}`);
    const list = await res.json();
    this.#recordTorrents(list);

    // En qBittorrent v5, un magnet v1 que resulta híbrido v1+v2 cambia su `hash` principal al v2 truncado al llegar los metadatos.
    // Si algún hash solicitado no apareció en la consulta directa, comprobar la lista completa por `infohash_v1` / `infohash_v2`.
    const allMatched = clean.every((h) => list.some((t) => this.#matchesTorrentHash(t, h)));
    if (allMatched) return list;

    try {
      const allRes = await this.#request('/api/v2/torrents/info');
      const all = await allRes.json();
      this.#recordTorrents(all);
      return (all || []).filter((t) => clean.some((h) => this.#matchesTorrentHash(t, h) || this.#matchesTorrentHash(t, this.getCanonicalHash(h))));
    } catch {
      return list;
    }
  }

  async getTorrentByHash(hash) {
    if (!hash) return null;
    const list = await this.getTorrents([hash]);
    return list[0] || null;
  }

  async getTorrentFiles(hash) {
    const h = String(hash || '').toLowerCase();
    const target = this.getCanonicalHash(h);
    const fetchFiles = async (targetHash) => {
      const res = await this.#request(`/api/v2/torrents/files?hash=${encodeURIComponent(targetHash)}`);
      const files = await res.json();
      return (files || []).map((f, idx) => ({
        ...f,
        index: f.index !== undefined ? f.index : idx,
      }));
    };

    try {
      return await fetchFiles(target);
    } catch (err) {
      if (!String(err.message).includes('HTTP 404')) throw err;
      if (target !== h) this.hashAliases.delete(h);
      const resolved = await this.resolveActiveHash(h);
      if (resolved && resolved !== target) {
        return await fetchFiles(resolved);
      }
      throw err;
    }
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
    const h = String(hash || '').toLowerCase();
    const target = this.getCanonicalHash(h);
    const sendPrio = (targetHash) =>
      this.#request('/api/v2/torrents/filePrio', {
        method: 'POST',
        form: {
          hash: targetHash,
          id: indices.join('|'),
          priority: String(priority),
        },
      });

    try {
      await sendPrio(target);
    } catch (err) {
      if (!String(err.message).includes('HTTP 404')) throw err;
      if (target !== h) this.hashAliases.delete(h);
      const resolved = await this.resolveActiveHash(h);
      if (resolved && resolved !== target) {
        await sendPrio(resolved);
        return;
      }
      throw err;
    }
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
      .map((h) => this.getCanonicalHash(h));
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
      .map((h) => this.getCanonicalHash(h));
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
    const h = String(hash).toLowerCase();
    const resolved = await this.resolveActiveHash(h);
    const targets = [...new Set([h, resolved].filter(Boolean))].join('|');
    this.hashAliases.delete(h);
    await this.#request('/api/v2/torrents/delete', {
      method: 'POST',
      form: {
        hashes: targets,
        deleteFiles: deleteFiles ? 'true' : 'false',
      },
    });
  }
}
