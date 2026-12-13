import http from 'node:http';
import https from 'node:https';
import net from 'node:net';
import crypto from 'node:crypto';
import { logger } from './logger.js';
import { SebiDatabase } from './db.js';

const PRIVATE_HOST_RE =
  /^(localhost|127\.\d+\.\d+\.\d+|0\.0\.0\.0|::1|\[::1\]|10\.\d+\.\d+\.\d+|192\.168\.\d+\.\d+|172\.(1[6-9]|2\d|3[01])\.\d+\.\d+|sebitv|jellyfin|qbittorrent|.*\.local|.*\.lan|.*\.internal)$/i;

export function extractHostname(hostHeader = '') {
  const raw = String(hostHeader || '').trim();
  if (!raw) return '';
  if (raw.startsWith('[')) {
    const end = raw.indexOf(']');
    return end !== -1 ? raw.slice(0, end + 1).toLowerCase() : raw.toLowerCase();
  }
  return raw.split(':')[0].toLowerCase();
}

export function isExternalDomainRequest(req) {
  if (req.headers['cf-connecting-ip'] || req.headers['cf-ray']) return true;
  const hostname = extractHostname(req.headers.host);
  if (!hostname) return false;
  return !PRIVATE_HOST_RE.test(hostname);
}

export function sendGhost404(res, setCookies = []) {
  const headers = {
    'Content-Length': '0',
    'Cache-Control': 'no-store, no-cache, must-revalidate',
  };
  if (setCookies.length > 0) {
    headers['Set-Cookie'] = setCookies;
  }
  res.writeHead(404, headers);
  res.end();
}

function parseCookies(cookieHeader = '') {
  const out = {};
  for (const part of String(cookieHeader || '').split(';')) {
    const idx = part.indexOf('=');
    if (idx === -1) continue;
    const k = part.slice(0, idx).trim();
    const v = part.slice(idx + 1).trim();
    if (k) out[k] = v;
  }
  return out;
}

function b64urlEncode(bufOrStr) {
  return Buffer.from(bufOrStr).toString('base64url');
}

function signPayload(payloadObj, secret) {
  const data = b64urlEncode(JSON.stringify(payloadObj));
  const sig = crypto.createHmac('sha256', secret).update(data).digest('base64url');
  return `${data}.${sig}`;
}

function verifySignedPayload(token, secret) {
  if (!token || typeof token !== 'string') return null;
  const dot = token.indexOf('.');
  if (dot <= 0) return null;
  const data = token.slice(0, dot);
  const sig = token.slice(dot + 1);
  const expected = crypto.createHmac('sha256', secret).update(data).digest('base64url');
  const sigBuf = Buffer.from(sig);
  const expBuf = Buffer.from(expected);
  if (sigBuf.length !== expBuf.length || !crypto.timingSafeEqual(sigBuf, expBuf)) return null;
  try {
    const parsed = JSON.parse(Buffer.from(data, 'base64url').toString('utf8'));
    if (parsed.exp && Date.now() > parsed.exp) return null;
    return parsed;
  } catch {
    return null;
  }
}

function httpJsonRequest(targetUrl, { method = 'GET', headers = {}, body = null, timeoutMs = 6000 } = {}) {
  return new Promise((resolve, reject) => {
    const u = new URL(targetUrl);
    const lib = u.protocol === 'https:' ? https : http;
    const reqHeaders = { ...headers };
    if (body !== null && reqHeaders['Content-Length'] === undefined) {
      reqHeaders['Content-Length'] = String(Buffer.byteLength(body));
    }
    const req = lib.request(
      {
        protocol: u.protocol,
        hostname: u.hostname,
        port: u.port || (u.protocol === 'https:' ? 443 : 80),
        path: `${u.pathname}${u.search}`,
        method,
        headers: reqHeaders,
        timeout: timeoutMs,
      },
      (res) => {
        const chunks = [];
        res.on('data', (c) => chunks.push(c));
        res.on('end', () => {
          const text = Buffer.concat(chunks).toString('utf8');
          let json = null;
          try {
            json = text ? JSON.parse(text) : null;
          } catch {
            json = null;
          }
          resolve({ status: res.statusCode || 500, json, text });
        });
      }
    );
    req.on('timeout', () => req.destroy(new Error('Timeout conectando con Authentik')));
    req.on('error', reject);
    if (body !== null) req.write(body);
    req.end();
  });
}

export class RemoteAuthGate {
  constructor(db, getConfig, jellyfin = null) {
    this.db = db;
    this.getConfig = getConfig;
    this.jellyfin = jellyfin;
    this.reverifyCache = new Map(); // jti -> timestamp ms
    this.jfUserActiveCache = new Map(); // jfUserId -> timestamp ms
    this.pairedTokenCache = new Map(); // tokenHash -> { pairId, jfUserId, ts }
    this.activePairings = new Map(); // pairingId -> pairing object
    this.finalizeTokens = new Map(); // oneTimeToken -> { pairId, cookieHeader, expiresAt }
  }

  static sha256Hex(val = '') {
    return crypto.createHash('sha256').update(String(val)).digest('hex');
  }

  static extractClientIp(req) {
    const cfIp = String(req.headers['cf-connecting-ip'] || '').trim();
    if (cfIp) return cfIp;
    const xff = String(req.headers['x-forwarded-for'] || '').split(',')[0].trim();
    if (xff) return xff;
    const xri = String(req.headers['x-real-ip'] || '').trim();
    if (xri) return xri;
    return String(req.socket?.remoteAddress || '').replace(/^::ffff:/, '');
  }

  static ipv6Prefix64(ip = '') {
    const clean = String(ip || '').trim().toLowerCase();
    if (!clean.includes(':')) return null;
    const parts = clean.split(':');
    if (parts.length < 4) return null;
    return parts.slice(0, 4).join(':');
  }

  isSameClientNetwork(req, pairing) {
    const reqIp = RemoteAuthGate.extractClientIp(req);
    if (!reqIp || !pairing?.clientIp) return false;
    if (reqIp === pairing.clientIp) return true;
    const p1 = RemoteAuthGate.ipv6Prefix64(reqIp);
    const p2 = RemoteAuthGate.ipv6Prefix64(pairing.clientIp);
    if (p1 && p2 && p1 === p2) return true;
    return false;
  }

  static extractJellyfinAuth(req, url) {
    const authHdr = `${req.headers.authorization || ''} ${req.headers['x-emby-authorization'] || ''}`;
    const tokenMatch = authHdr.match(/Token="([^"]+)"/i);
    const devMatch = authHdr.match(/DeviceId="([^"]+)"/i);
    let qsToken = '';
    let qsDevId = '';
    for (const [k, v] of url.searchParams.entries()) {
      const kl = k.toLowerCase();
      if (!qsToken && (kl === 'api_key' || kl === 'apikey')) qsToken = v;
      if (!qsDevId && kl === 'deviceid') qsDevId = v;
    }
    const token =
      (tokenMatch && tokenMatch[1]) ||
      String(req.headers['x-emby-token'] || req.headers['x-mediabrowser-token'] || '').trim() ||
      qsToken;
    const deviceId = (devMatch && devMatch[1]) || qsDevId;
    const ua = String(req.headers['user-agent'] || '');
    const isNativeJellyfinUa =
      /\b(Jellyfin|Finamp|Swiftfin|Findroid|Streamyfin|okhttp|CFNetwork|Darwin|AppleCoreMedia|Dalvik|QtWebEngine|mpv|ExoPlayer|Lavf)\b/i.test(
        ua
      ) || /MediaBrowser/i.test(authHdr);
    return { token: token.trim(), deviceId: deviceId.trim(), isNativeJellyfinUa };
  }

  #pruneExpiredPairings() {
    const now = Date.now();
    for (const [k, p] of this.activePairings.entries()) {
      const maxEnd = Math.max(p.expiresAt || 0, p.graceUntil || 0);
      if (now > maxEnd) this.activePairings.delete(k);
    }
    for (const [k, f] of this.finalizeTokens.entries()) {
      if (now > f.expiresAt) this.finalizeTokens.delete(k);
    }
  }

  getBrowserAuthentikSession(req) {
    const cookies = parseCookies(req.headers.cookie);
    return verifySignedPayload(cookies.__sebitv_sess, this.#getSecret());
  }

  async verifyBrowserAuthentikIdentity(req) {
    const session = this.getBrowserAuthentikSession(req);
    const cfg = this.getConfig();
    const endpoints = this.#resolveAuthentikEndpoints(cfg);
    if (!session?.sub || !session.accessToken || !endpoints) return null;
    try {
      const user = await this.#fetchUserinfo(endpoints, session.accessToken);
      if (user?.sub === session.sub && this.#matchesRequiredGroup(user.groups, cfg.authentikRequiredGroup)) {
        return user;
      }
    } catch {
      return null;
    }
    return null;
  }

  startAppPairing(req, { jfUserId, jfUserName, jfServerId, jfSeedToken }) {
    this.#pruneExpiredPairings();
    for (const [k, p] of this.activePairings.entries()) {
      if (p.jfUserId === jfUserId && !p.claimed) this.activePairings.delete(k);
    }
    const sess = this.getBrowserAuthentikSession(req);
    const id = crypto.randomBytes(12).toString('hex');
    const pin = String(crypto.randomInt(1000, 10000));
    const now = Date.now();
    const expiresAt = now + 180_000; // 3 minutos
    const clientIp = RemoteAuthGate.extractClientIp(req);
    const pairing = {
      id,
      pin,
      jfUserId,
      jfUserName,
      jfServerId,
      jfSeedToken,
      authentikSub: sess?.sub || null,
      authentikUsername: sess?.username || jfUserName,
      clientIp,
      createdAt: now,
      expiresAt,
      attempts: 0,
      claimed: false,
      claimedDeviceName: null,
      claimedDeviceId: null,
      graceUntil: 0,
    };
    this.activePairings.set(id, pairing);
    logger.info('AUTH', 'app_pair.start', `Ventana de vinculación de App abierta para "${jfUserName}" (3 min)`, {
      jfUserName,
      authentikUsername: pairing.authentikUsername,
      clientIp,
    });
    return {
      pairingId: id,
      pin,
      expiresInSec: 180,
      expiresAt,
      userName: jfUserName,
    };
  }

  getAppPairingStatus(pairingId) {
    this.#pruneExpiredPairings();
    const p = this.activePairings.get(pairingId);
    if (!p) return { active: false, claimed: false, remainingSec: 0 };
    const remainingSec = Math.max(0, Math.ceil((p.expiresAt - Date.now()) / 1000));
    return {
      active: !p.claimed && remainingSec > 0,
      claimed: Boolean(p.claimed),
      claimedDeviceName: p.claimedDeviceName || null,
      userName: p.jfUserName,
      remainingSec,
    };
  }

  cancelAppPairing(pairingId, jfUserId = null) {
    const p = this.activePairings.get(pairingId);
    if (!p) return false;
    if (jfUserId && p.jfUserId !== jfUserId) return false;
    this.activePairings.delete(pairingId);
    return true;
  }

  probeAppPairing(req) {
    this.#pruneExpiredPairings();
    // Un navegador ya autenticado vía Authentik (__sebitv_sess) no es una App nativa aislada;
    // evitar que Safari/Chrome en otra pestaña consuma la ventana destinada a la App móvil.
    if (this.getBrowserAuthentikSession(req)) {
      return { pending: false };
    }
    const now = Date.now();
    const activeList = [...this.activePairings.values()]
      .filter((p) => !p.claimed && now < p.expiresAt)
      .sort((a, b) => b.createdAt - a.createdAt);

    if (activeList.length === 0) {
      return { pending: false };
    }

    const sameNet = activeList.find((p) => this.isSameClientNetwork(req, p));
    if (sameNet) {
      return {
        pending: true,
        pairingId: sameNet.id,
        requirePin: false,
        userName: sameNet.jfUserName,
      };
    }

    return {
      pending: true,
      pairingId: activeList[0].id,
      requirePin: true,
    };
  }

  async claimAppPairing(req, { pairingId, pin = '', deviceId, deviceName, appName, appVersion }) {
    this.#pruneExpiredPairings();
    const now = Date.now();
    let pairing = pairingId ? this.activePairings.get(pairingId) : null;
    if (!pairing) {
      pairing = [...this.activePairings.values()]
        .filter((p) => !p.claimed && now < p.expiresAt)
        .sort((a, b) => b.createdAt - a.createdAt)[0];
    }
    if (!pairing || pairing.claimed || now >= pairing.expiresAt) {
      throw new Error('La ventana de vinculación ha caducado o ya fue utilizada. Pulsa «Vincular App» de nuevo.');
    }

    const sameNet = this.isSameClientNetwork(req, pairing);
    if (!sameNet) {
      pairing.attempts = (pairing.attempts || 0) + 1;
      if (String(pin || '').trim() !== pairing.pin) {
        if (pairing.attempts >= 5) {
          this.activePairings.delete(pairing.id);
          throw new Error('Demasiados intentos incorrectos. Inicia una nueva vinculación desde SebiTV.');
        }
        const err = new Error('Código PIN incorrecto.');
        err.statusCode = 403;
        throw err;
      }
    }

    if (!this.jellyfin) {
      throw new Error('Cliente Jellyfin no inicializado.');
    }

    const safeDeviceId = String(deviceId || '').trim() || `sebitv-app-${crypto.randomBytes(8).toString('hex')}`;
    const safeDeviceName = String(deviceName || 'Dispositivo Móvil').trim().slice(0, 80);
    const safeAppName = String(appName || 'Jellyfin App').trim().slice(0, 60);
    const safeAppVersion = String(appVersion || '1.0.0').trim().slice(0, 30);

    const qc = await this.jellyfin.authorizeQuickConnectForDevice({
      seedToken: pairing.jfSeedToken,
      appName: safeAppName,
      deviceName: safeDeviceName,
      deviceId: safeDeviceId,
      appVersion: safeAppVersion,
    });

    const pairRowId = crypto.randomBytes(12).toString('hex');
    const savedRow = this.db.upsertPairedApp({
      id: pairRowId,
      deviceId: safeDeviceId,
      deviceName: safeDeviceName,
      appName: safeAppName,
      jfUserId: pairing.jfUserId,
      jfUserName: pairing.jfUserName,
      authentikSub: pairing.authentikSub,
      authentikUsername: pairing.authentikUsername,
    });

    const secret = this.#getSecret();
    const appCookieToken = signPayload(
      {
        pairId: savedRow.id,
        deviceId: safeDeviceId,
        jfUserId: pairing.jfUserId,
        authentikSub: pairing.authentikSub,
        exp: now + 365 * 86400 * 1000,
      },
      secret
    );
    const cookieHeader = `__sebitv_app=${appCookieToken}; ${this.#cookieFlags(req, 365 * 86400)}`;

    const finalizeToken = crypto.randomBytes(18).toString('base64url');
    this.finalizeTokens.set(finalizeToken, {
      pairId: savedRow.id,
      cookieHeader,
      expiresAt: now + 90_000,
    });

    pairing.claimed = true;
    pairing.claimedDeviceName = `${safeAppName} (${safeDeviceName})`;
    pairing.claimedDeviceId = safeDeviceId;
    pairing.graceUntil = now + 60_000;

    logger.success(
      'AUTH',
      'app_pair.claimed',
      `App vinculada correctamente: "${safeAppName} (${safeDeviceName})" -> cuenta "${pairing.jfUserName}"`,
      {
        pairId: savedRow.id,
        jfUserName: pairing.jfUserName,
        authentikUsername: pairing.authentikUsername,
        deviceId: safeDeviceId,
        sameNet,
      }
    );

    return {
      ok: true,
      pairId: savedRow.id,
      finalizeToken,
      quickConnectSecret: qc.secret,
      serverId: pairing.jfServerId,
      userId: pairing.jfUserId,
      userName: pairing.jfUserName,
      cookieHeader,
    };
  }

  confirmPairedAppToken({ pairId, finalizeToken, jfAccessToken, deviceId }) {
    this.#pruneExpiredPairings();
    const fin = this.finalizeTokens.get(finalizeToken);
    if (!fin || fin.pairId !== pairId) {
      throw new Error('Token de confirmación inválido o expirado.');
    }
    if (jfAccessToken) {
      this.db.updatePairedAppToken(pairId, {
        tokenHash: RemoteAuthGate.sha256Hex(jfAccessToken),
        deviceId: deviceId ? String(deviceId).trim() : null,
      });
    }
    return { ok: true };
  }

  async #isJellyfinUserStillActive(jfUserId) {
    if (!jfUserId || !this.jellyfin) return true;
    const now = Date.now();
    const last = this.jfUserActiveCache.get(jfUserId) || 0;
    if (now - last < 30_000) return true;
    const active = await this.jellyfin.isUserActive(jfUserId);
    if (active) {
      this.jfUserActiveCache.set(jfUserId, now);
    } else {
      this.jfUserActiveCache.delete(jfUserId);
    }
    return active;
  }

  async #resolvePairedAppByAuth(jfAuth) {
    if (!jfAuth?.token) return null;
    const tokHash = RemoteAuthGate.sha256Hex(jfAuth.token);
    const now = Date.now();

    const cached = this.pairedTokenCache.get(tokHash);
    if (cached && now - cached.ts < 60_000) {
      const cachedRow = this.db.getPairedAppById(cached.pairId);
      if (cachedRow) return cachedRow;
      this.pairedTokenCache.delete(tokHash);
    }

    let row = this.db.findPairedAppByTokenHash(tokHash);
    if (!row && this.jellyfin) {
      // Soportar rotación de AccessToken y DeviceId compuesto (<androidId><userUuid>) en ExoPlayer / OkHttp / MediaHTTPConnection:
      // Si el token es válido en Jellyfin y pertenece a una cuenta que tiene una App vinculada activa en paired_apps, autorizar y cachear.
      const byDev = jfAuth.deviceId ? this.db.findPairedAppByDeviceId(jfAuth.deviceId) : null;
      const verified = await this.jellyfin.verifyUserToken(jfAuth.token, byDev?.jf_user_id || '');
      if (verified.ok && verified.userId) {
        const normUid = SebiDatabase.normalizeUserId(verified.userId);
        if (byDev && SebiDatabase.normalizeUserId(byDev.jf_user_id) === normUid) {
          row = byDev;
          this.db.updatePairedAppToken(byDev.id, { tokenHash: tokHash });
        } else {
          const userApps = this.db.listPairedApps(normUid);
          if (userApps.length > 0) {
            row = userApps[0];
            if (!row.token_hash) {
              this.db.updatePairedAppToken(row.id, { tokenHash: tokHash });
            } else {
              this.db.touchPairedApp(row.id);
            }
          }
        }
      }
    }

    if (!row) return null;
    if (!(await this.#isJellyfinUserStillActive(row.jf_user_id))) {
      this.db.deletePairedApp(row.id);
      this.pairedTokenCache.delete(tokHash);
      return null;
    }

    this.pairedTokenCache.set(tokHash, {
      pairId: row.id,
      jfUserId: SebiDatabase.normalizeUserId(row.jf_user_id),
      ts: now,
    });
    return row;
  }

  async #checkPairedAppAccess(req, res, url) {
    const secret = this.#getSecret();
    const cookies = parseCookies(req.headers.cookie);

    // 1. Cookie firmada de largo plazo en el WebView de la App oficial (__sebitv_app)
    const appCookie = verifySignedPayload(cookies.__sebitv_app, secret);
    if (appCookie?.pairId) {
      const row = this.db.getPairedAppById(appCookie.pairId);
      if (!row) {
        sendGhost404(res, [`__sebitv_app=; ${this.#cookieFlags(req, 0)}`]);
        return 'denied';
      }
      if (!(await this.#isJellyfinUserStillActive(row.jf_user_id))) {
        this.db.deletePairedApp(row.id);
        sendGhost404(res, [`__sebitv_app=; ${this.#cookieFlags(req, 0)}`]);
        return 'denied';
      }
      // Si la petición del WebView ya trae un AccessToken rotado/nuevo, pre-sincronizarlo en caché para ExoPlayer
      const webViewAuth = RemoteAuthGate.extractJellyfinAuth(req, url);
      if (webViewAuth.token) {
        const wHash = RemoteAuthGate.sha256Hex(webViewAuth.token);
        if (row.token_hash !== wHash) {
          this.db.updatePairedAppToken(row.id, { tokenHash: wHash });
        }
        this.pairedTokenCache.set(wHash, {
          pairId: row.id,
          jfUserId: SebiDatabase.normalizeUserId(row.jf_user_id),
          ts: Date.now(),
        });
      }
      return 'allowed';
    }

    // 2. Peticiones nativas del reproductor/SDK (OkHttp, ExoPlayer, AVPlayer, libmpv, MediaHTTPConnection) con Token o api_key
    const jfAuth = RemoteAuthGate.extractJellyfinAuth(req, url);
    if (jfAuth.token) {
      const row = await this.#resolvePairedAppByAuth(jfAuth);
      if (row) {
        return 'allowed';
      }
    }

    const pLower = url.pathname.toLowerCase();

    // 3. Sonda inicial en frío de la App ya vinculada (/System/Info/Public o /system/info/public en iOS/Expo) antes de adjuntar el Token
    const isPublicHandshakePath =
      pLower === '/system/info/public' ||
      pLower === '/branding/configuration' ||
      pLower === '/quickconnect/enabled';
    if (isPublicHandshakePath && req.method === 'GET') {
      if (jfAuth.deviceId && this.db.findPairedAppByDeviceId(jfAuth.deviceId)) {
        return 'allowed';
      }
      if (pLower === '/system/info/public' && jfAuth.isNativeJellyfinUa && this.db.countPairedApps() > 0) {
        return 'allowed';
      }
    }

    // 4. Ventana temporal de 3 minutos tras pulsar "Vincular App" (rutas case-insensitive de arranque/login, se cierra al reclamar)
    this.#pruneExpiredPairings();
    const nowTs = Date.now();
    const hasUnclaimedPairing = [...this.activePairings.values()].some((p) => !p.claimed && nowTs < p.expiresAt);
    if (hasUnclaimedPairing) {
      const isBootstrapAllowedPath =
        pLower === '/' ||
        pLower === '/index.html' ||
        pLower === '/web' ||
        pLower.startsWith('/web/') ||
        pLower === '/system/info/public' ||
        pLower.startsWith('/branding/') ||
        pLower.startsWith('/quickconnect/') ||
        pLower === '/users/public' ||
        pLower === '/users/authenticatewithquickconnect' ||
        pLower.startsWith('/localization/') ||
        pLower === '/favicon.ico' ||
        pLower === '/manifest.json' ||
        pLower.startsWith('/apple-touch-icon') ||
        pLower === '/ui/sebitv-ui.js' ||
        pLower === '/ui/sebitv-ui.css' ||
        pLower.startsWith('/api/app-pair/') ||
        pLower === '/api/logs/ui';
      if (isBootstrapAllowedPath) {
        return 'allowed';
      }
    }

    // 4b. Gracia post-reclamación (en iOS WKWebView la cookie HttpOnly del fetch /claim puede tardar hasta /_sebitv_app/finalize):
    //     permitir solo el canje QuickConnect y confirm-token (protegidos por secretos efímeros) mientras existan finalizeTokens activos.
    if (
      req.method === 'POST' &&
      this.finalizeTokens.size > 0 &&
      (pLower === '/users/authenticatewithquickconnect' || pLower === '/api/app-pair/confirm-token')
    ) {
      return 'allowed';
    }

    return 'none';
  }

  #getSecret() {
    let secret = this.db.getSetting('gateHmacSecret');
    if (!secret) {
      secret = crypto.randomBytes(32).toString('hex');
      this.db.setSetting('gateHmacSecret', secret);
    }
    return secret;
  }

  #isSecureReq(req) {
    const proto = String(req.headers['x-forwarded-proto'] || '').split(',')[0].trim().toLowerCase();
    if (proto) return proto === 'https';
    return Boolean(req.headers['cf-ray']);
  }

  #cookieFlags(req, maxAgeSec) {
    const expiresAt =
      maxAgeSec > 0 ? new Date(Date.now() + maxAgeSec * 1000).toUTCString() : 'Thu, 01 Jan 1970 00:00:00 GMT';
    const parts = ['Path=/', 'HttpOnly', 'SameSite=Lax', `Max-Age=${maxAgeSec}`, `Expires=${expiresAt}`];
    if (this.#isSecureReq(req)) parts.push('Secure');
    return parts.join('; ');
  }

  #matchesRequiredGroup(groups, requiredGroup) {
    const reqGrp = String(requiredGroup || '').trim().toLowerCase();
    if (!reqGrp) return true;
    if (!Array.isArray(groups)) return false;
    return groups.some((g) => String(g || '').trim().toLowerCase() === reqGrp);
  }

  #resolveAuthentikEndpoints(cfg) {
    const authUrlStr = (cfg.authentikAuthorizeUrl || '').trim();
    if (!cfg.authentikClientId || !authUrlStr) return null;
    let authUrl;
    try {
      authUrl = new URL(authUrlStr);
    } catch {
      return null;
    }
    const internalOrigin = (cfg.authentikInternalUrl || `${authUrl.protocol}//${authUrl.host}`).replace(/\/+$/, '');
    return {
      authorizeUrl: authUrlStr,
      authorizeHost: authUrl.host,
      authorizeProto: authUrl.protocol.replace(':', ''),
      tokenUrl: `${internalOrigin}/application/o/token/`,
      userinfoUrl: `${internalOrigin}/application/o/userinfo/`,
    };
  }

  async #fetchUserinfo(endpoints, accessToken) {
    const res = await httpJsonRequest(endpoints.userinfoUrl, {
      method: 'GET',
      headers: {
        Host: endpoints.authorizeHost,
        'X-Forwarded-Proto': endpoints.authorizeProto,
        Authorization: `Bearer ${accessToken}`,
        Accept: 'application/json',
      },
      timeoutMs: 5000,
    });
    if (res.status !== 200 || !res.json?.sub) return null;
    // Si el proveedor incluye el mapeo de dispositivo/aplicación aprobada (asta_device), exigir que no venga vacío
    if (Object.prototype.hasOwnProperty.call(res.json, 'asta_device') && !res.json.asta_device) {
      return null;
    }
    return res.json;
  }

  async handleCallback(req, res, url) {
    const cfg = this.getConfig();
    const endpoints = this.#resolveAuthentikEndpoints(cfg);
    if (!endpoints) {
      sendGhost404(res);
      return;
    }

    const secret = this.#getSecret();
    const cookies = parseCookies(req.headers.cookie);
    const statePayload = verifySignedPayload(cookies.__sebitv_state, secret);
    const clearStateCookie = `__sebitv_state=; ${this.#cookieFlags(req, 0)}`;
    const denyAndRedirect = (target = '/') => {
      const nxCookie = `__sebitv_nx=1; ${this.#cookieFlags(req, 5)}`;
      res.writeHead(302, {
        Location: target,
        'Set-Cookie': [clearStateCookie, nxCookie],
        'Cache-Control': 'no-store',
      });
      res.end();
    };

    const incomingState = url.searchParams.get('state') || '';
    if (!statePayload || statePayload.state !== incomingState) {
      sendGhost404(res, [clearStateCookie]);
      return;
    }

    const returnTo = statePayload.returnTo?.startsWith('/') ? statePayload.returnTo : '/';
    const oidcError = url.searchParams.get('error');
    const code = url.searchParams.get('code');
    if (oidcError || !code) {
      denyAndRedirect(returnTo);
      return;
    }

    try {
      const proto = this.#isSecureReq(req) ? 'https' : 'http';
      const redirectUri = `${proto}://${req.headers.host}/_sebitv_auth/callback`;
      const form = new URLSearchParams({
        grant_type: 'authorization_code',
        client_id: cfg.authentikClientId,
        code,
        redirect_uri: redirectUri,
        code_verifier: statePayload.verifier,
      });
      if (cfg.authentikClientSecret) {
        form.set('client_secret', cfg.authentikClientSecret);
      }

      const tokRes = await httpJsonRequest(endpoints.tokenUrl, {
        method: 'POST',
        headers: {
          Host: endpoints.authorizeHost,
          'X-Forwarded-Proto': endpoints.authorizeProto,
          'Content-Type': 'application/x-www-form-urlencoded',
          Accept: 'application/json',
        },
        body: form.toString(),
        timeoutMs: 6000,
      });

      const accessToken = tokRes.json?.access_token;
      if (tokRes.status !== 200 || !accessToken) {
        denyAndRedirect(returnTo);
        return;
      }

      const userinfo = await this.#fetchUserinfo(endpoints, accessToken);
      if (!userinfo || !this.#matchesRequiredGroup(userinfo.groups, cfg.authentikRequiredGroup)) {
        if (userinfo?.sub) {
          this.db.deletePairedAppsByAuthentikSub(userinfo.sub);
        }
        logger.warn('AUTH', 'remote.denied_group', 'Usuario autenticado en Authentik pero sin permiso/grupo SebiTV', {
          username: userinfo?.preferred_username || userinfo?.sub || 'unknown',
          groups: userinfo?.groups || [],
          requiredGroup: cfg.authentikRequiredGroup,
        });
        denyAndRedirect(returnTo);
        return;
      }

      const jti = crypto.randomBytes(12).toString('hex');
      const now = Date.now();
      const sessToken = signPayload(
        {
          jti,
          sub: userinfo.sub,
          username: userinfo.preferred_username || userinfo.name || userinfo.sub,
          accessToken,
          exp: now + 24 * 3600 * 1000,
        },
        secret
      );
      if (userinfo.preferred_username) {
        this.db.rememberWebInviteIdentity(userinfo.sub, userinfo.preferred_username);
      }
      this.reverifyCache.set(jti, now);
      logger.success('AUTH', 'remote.allow', `Acceso remoto autorizado vía Authentik: ${userinfo.preferred_username || userinfo.sub}`);

      const sessCookie = `__sebitv_sess=${sessToken}; ${this.#cookieFlags(req, 86400)}`;
      const clearNx = `__sebitv_nx=; ${this.#cookieFlags(req, 0)}`;
      res.writeHead(302, {
        Location: returnTo,
        'Set-Cookie': [clearStateCookie, clearNx, sessCookie],
        'Cache-Control': 'no-store',
      });
      res.end();
    } catch (err) {
      logger.error('AUTH', 'remote.callback_error', `Error verificando sesión con Authentik: ${err.message}`);
      denyAndRedirect(returnTo);
    }
  }

  async checkHttpAccess(req, res, url) {
    if (url.pathname === '/_sebitv_auth/callback' && req.method === 'GET') {
      await this.handleCallback(req, res, url);
      return false;
    }

    if (url.pathname === '/_sebitv_app/finalize' && req.method === 'GET') {
      this.#pruneExpiredPairings();
      const tok = url.searchParams.get('t') || '';
      const fin = this.finalizeTokens.get(tok);
      if (!fin) {
        sendGhost404(res);
        return false;
      }
      this.finalizeTokens.delete(tok);
      res.writeHead(302, {
        Location: '/web/index.html#/home',
        'Set-Cookie': [fin.cookieHeader],
        'Cache-Control': 'no-store',
      });
      res.end();
      return false;
    }

    const cfg = this.getConfig();
    const endpoints = this.#resolveAuthentikEndpoints(cfg);
    if (!endpoints) {
      sendGhost404(res);
      return false;
    }

    const secret = this.#getSecret();
    const cookies = parseCookies(req.headers.cookie);
    const sess = verifySignedPayload(cookies.__sebitv_sess, secret);

    if (sess?.accessToken) {
      const reverifyMs = Math.max(0, Number(cfg.authentikReverifySeconds ?? 15)) * 1000;
      const lastOk = this.reverifyCache.get(sess.jti) || 0;
      if (Date.now() - lastOk >= reverifyMs) {
        try {
          const userinfo = await this.#fetchUserinfo(endpoints, sess.accessToken);
          if (!userinfo || !this.#matchesRequiredGroup(userinfo.groups, cfg.authentikRequiredGroup)) {
            this.reverifyCache.delete(sess.jti);
            if (sess.sub) {
              this.db.deletePairedAppsByAuthentikSub(sess.sub);
            }
            logger.warn('AUTH', 'remote.revoked', `Acceso remoto revocado en Authentik para ${sess.username || sess.sub}`);
            sendGhost404(res, [`__sebitv_sess=; ${this.#cookieFlags(req, 0)}`]);
            return false;
          }
          this.reverifyCache.set(sess.jti, Date.now());
        } catch {
          // Si hay un microcorte de red local puntual, permitir sesión firmada unos segundos; si caduca fallará
          if (!lastOk) {
            sendGhost404(res);
            return false;
          }
        }
      }
      return true;
    }

    // Verificar si es una App oficial de Jellyfin vinculada (o en proceso de vinculación activa de 3 min)
    const pairedCheck = await this.#checkPairedAppAccess(req, res, url);
    if (pairedCheck === 'allowed') return true;
    if (pairedCheck === 'denied') return false;

    // Sin sesión: solo iniciar comprobación silenciosa OIDC (prompt=none) en navegación HTML de navegador real
    const accept = String(req.headers.accept || '');
    const isHtmlNav = req.method === 'GET' && accept.includes('text/html') && !url.pathname.startsWith('/api/');
    if (!isHtmlNav || cookies.__sebitv_nx === '1') {
      sendGhost404(res);
      return false;
    }

    const state = crypto.randomBytes(16).toString('base64url');
    const verifier = crypto.randomBytes(32).toString('base64url');
    const challenge = crypto.createHash('sha256').update(verifier).digest('base64url');
    const proto = this.#isSecureReq(req) ? 'https' : 'http';
    const redirectUri = `${proto}://${req.headers.host}/_sebitv_auth/callback`;
    const stateToken = signPayload(
      {
        state,
        verifier,
        returnTo: `${url.pathname}${url.search}`,
        exp: Date.now() + 120_000,
      },
      secret
    );

    const authRedirect = new URL(endpoints.authorizeUrl);
    authRedirect.searchParams.set('client_id', cfg.authentikClientId);
    authRedirect.searchParams.set('response_type', 'code');
    authRedirect.searchParams.set('scope', 'openid profile groups');
    authRedirect.searchParams.set('prompt', 'none');
    authRedirect.searchParams.set('state', state);
    authRedirect.searchParams.set('redirect_uri', redirectUri);
    authRedirect.searchParams.set('code_challenge', challenge);
    authRedirect.searchParams.set('code_challenge_method', 'S256');

    res.writeHead(302, {
      Location: authRedirect.toString(),
      'Set-Cookie': `__sebitv_state=${stateToken}; ${this.#cookieFlags(req, 120)}`,
      'Cache-Control': 'no-store',
    });
    res.end();
    return false;
  }

  async checkWebSocketAccess(req) {
    if (!isExternalDomainRequest(req)) return true;
    const cfg = this.getConfig();
    if (!this.#resolveAuthentikEndpoints(cfg)) return false;
    const secret = this.#getSecret();
    const cookies = parseCookies(req.headers.cookie);
    const sess = verifySignedPayload(cookies.__sebitv_sess, secret);
    if (sess?.accessToken) return true;

    const appCookie = verifySignedPayload(cookies.__sebitv_app, secret);
    if (appCookie?.pairId && this.db.getPairedAppById(appCookie.pairId)) {
      return true;
    }

    const url = new URL(req.url || '/', `http://${req.headers.host || 'localhost'}`);
    const jfAuth = RemoteAuthGate.extractJellyfinAuth(req, url);
    if (jfAuth.token) {
      const row = await this.#resolvePairedAppByAuth(jfAuth);
      if (row) return true;
    }
    return false;
  }
}

function stripInternalCookies(cookieHeader = '') {
  if (!cookieHeader) return '';
  return String(cookieHeader)
    .split(';')
    .map((c) => c.trim())
    .filter((c) => c && !c.startsWith('__sebitv_'))
    .join('; ');
}

const ANDROID_TRANSCODE_MAX_WIDTH = 1920;
const ANDROID_TRANSCODE_MAX_HEIGHT = 1080;
const ANDROID_TRANSCODE_MAX_VIDEO_BITRATE = 16_000_000;
const ANDROID_H264_MAX_LEVEL = 41;
const DEFAULT_H264_PROFILES = 'high|main|baseline|constrained baseline';
const MAX_PLAYBACK_INFO_BODY_BYTES = 1024 * 1024;

function upsertMaxCondition(conditions, property, maxValue) {
  const propLower = property.toLowerCase();
  const existing = conditions.find(
    (c) =>
      String(c?.Property ?? c?.property ?? '').toLowerCase() === propLower &&
      String(c?.Condition ?? c?.condition ?? '').toLowerCase() === 'lessthanequal'
  );
  if (existing) {
    const valKey = Object.prototype.hasOwnProperty.call(existing, 'value') ? 'value' : 'Value';
    const cur = Number(existing[valKey]);
    if (!Number.isFinite(cur) || cur <= 0 || cur > maxValue) {
      existing[valKey] = String(maxValue);
    }
    return;
  }
  conditions.push({
    Condition: 'LessThanEqual',
    Property: property,
    Value: String(maxValue),
    IsRequired: false,
  });
}

function getOrCreateConditions(obj) {
  if (Array.isArray(obj.Conditions)) return obj.Conditions;
  if (Array.isArray(obj.conditions)) return obj.conditions;
  obj.Conditions = [];
  return obj.Conditions;
}

/**
 * Jellyfin for Android (v2.7.x DeviceProfileBuilder.kt) envía TranscodingProfiles h264/ts sin
 * límites de resolución, nivel ni bitrate, y genera CodecProfiles para "mpegts" en lugar de "ts".
 * Al transcodificar 4K HDR/DV (p. ej. 3832x1600 HEVC Main 10) en móviles sin decodificador HW 4K
 * (Helio G99 / Helio A22 / Redmi Note 13 Pro / OUKITEL WP4), Jellyfin emite H.264 4K a ~42 Mbps
 * y ExoPlayer falla con "MediaCodecVideoRenderer error, index=0".
 */
export function sanitizeAndroidPlaybackInfoPayload(payload, authHeader = '') {
  if (!payload || typeof payload !== 'object') return { modified: false, payload };
  const profile = payload.DeviceProfile || payload.deviceProfile;
  if (!profile || typeof profile !== 'object') return { modified: false, payload };

  const profileName = String(profile.Name ?? profile.name ?? '').trim().toLowerCase();
  if (/external\s*player/i.test(profileName)) {
    return { modified: false, payload };
  }
  const isAndroidIntegrated =
    profileName === 'jellyfin for android' ||
    (!profileName && /Client="Jellyfin(?:%20|\+|\s)+for(?:%20|\+|\s)+Android"/i.test(String(authHeader || '')));
  if (!isAndroidIntegrated) {
    return { modified: false, payload };
  }

  const transcodingProfiles = profile.TranscodingProfiles || profile.transcodingProfiles;
  if (!Array.isArray(transcodingProfiles)) return { modified: false, payload };
  const videoTranscodeProfiles = transcodingProfiles.filter(
    (tp) => tp && String(tp.Type ?? tp.type ?? '').toLowerCase() === 'video'
  );
  if (videoTranscodeProfiles.length === 0) return { modified: false, payload };

  for (const tp of videoTranscodeProfiles) {
    const conds = getOrCreateConditions(tp);
    upsertMaxCondition(conds, 'Width', ANDROID_TRANSCODE_MAX_WIDTH);
    upsertMaxCondition(conds, 'Height', ANDROID_TRANSCODE_MAX_HEIGHT);
    upsertMaxCondition(conds, 'VideoBitrate', ANDROID_TRANSCODE_MAX_VIDEO_BITRATE);
  }

  if (!Array.isArray(profile.CodecProfiles) && !Array.isArray(profile.codecProfiles)) {
    profile.CodecProfiles = [];
  }
  const codecProfiles = profile.CodecProfiles || profile.codecProfiles;

  const hasHevcMain10 = codecProfiles.some((cp) => {
    if (!cp || String(cp.Type ?? cp.type ?? '').toLowerCase() !== 'video') return false;
    if (String(cp.Codec ?? cp.codec ?? '').toLowerCase() !== 'hevc') return false;
    const conds = cp.Conditions || cp.conditions || [];
    return conds.some(
      (c) =>
        String(c?.Property ?? c?.property ?? '').toLowerCase() === 'videoprofile' &&
        /\bmain\s*10\b/i.test(String(c?.Value ?? c?.value ?? ''))
    );
  });

  let safeH264Profiles = DEFAULT_H264_PROFILES;
  for (const cp of codecProfiles) {
    if (!cp || String(cp.Type ?? cp.type ?? '').toLowerCase() !== 'video') continue;
    const codec = String(cp.Codec ?? cp.codec ?? '').toLowerCase();
    const conds = getOrCreateConditions(cp);

    if (codec === 'h264') {
      for (const c of conds) {
        if (String(c?.Property ?? c?.property ?? '').toLowerCase() !== 'videoprofile') continue;
        const valKey = Object.prototype.hasOwnProperty.call(c, 'value') ? 'value' : 'Value';
        const parts = String(c[valKey] || '')
          .split('|')
          .map((s) => s.trim())
          .filter((s) => s && !/(?:^|\s)10(?:\s|$)|high\s*10|main\s*10/i.test(s));
        if (parts.length > 0) {
          const joined = parts.join('|');
          c[valKey] = joined;
          if (safeH264Profiles === DEFAULT_H264_PROFILES) safeH264Profiles = joined;
        }
      }
    }

    if (!hasHevcMain10) {
      upsertMaxCondition(conds, 'Width', ANDROID_TRANSCODE_MAX_WIDTH);
      upsertMaxCondition(conds, 'Height', ANDROID_TRANSCODE_MAX_HEIGHT);
      if (codec === 'h264') {
        upsertMaxCondition(conds, 'VideoLevel', ANDROID_H264_MAX_LEVEL);
      }
    }
  }

  let tsH264Profile = codecProfiles.find((cp) => {
    if (!cp || String(cp.Type ?? cp.type ?? '').toLowerCase() !== 'video') return false;
    if (String(cp.Codec ?? cp.codec ?? '').toLowerCase() !== 'h264') return false;
    const containers = String(cp.Container ?? cp.container ?? '')
      .split(',')
      .map((s) => s.trim().toLowerCase());
    return containers.includes('ts');
  });

  if (!tsH264Profile) {
    tsH264Profile = {
      Type: 'Video',
      Container: 'ts',
      Codec: 'h264',
      ApplyConditions: [],
      Conditions: [
        {
          Condition: 'EqualsAny',
          Property: 'VideoProfile',
          Value: safeH264Profiles,
          IsRequired: false,
        },
      ],
    };
    codecProfiles.push(tsH264Profile);
  }

  const tsConds = getOrCreateConditions(tsH264Profile);
  upsertMaxCondition(tsConds, 'VideoLevel', ANDROID_H264_MAX_LEVEL);
  upsertMaxCondition(tsConds, 'Width', ANDROID_TRANSCODE_MAX_WIDTH);
  upsertMaxCondition(tsConds, 'Height', ANDROID_TRANSCODE_MAX_HEIGHT);
  upsertMaxCondition(tsConds, 'VideoBitrate', ANDROID_TRANSCODE_MAX_VIDEO_BITRATE);

  return {
    modified: true,
    hasHevcMain10,
    directPlayCapped: !hasHevcMain10,
    payload,
  };
}

export async function proxyPlaybackInfoToJellyfin(req, res, jellyfinUrl, pathname = '', transformJson) {
  if (req.headers['content-encoding']) {
    proxyHttpToJellyfin(req, res, jellyfinUrl);
    return;
  }

  const chunks = [];
  let total = 0;
  try {
    for await (const chunk of req) {
      total += chunk.length;
      if (total > MAX_PLAYBACK_INFO_BODY_BYTES) {
        if (!res.headersSent) {
          res.writeHead(413, { 'Content-Type': 'text/plain; charset=utf-8' });
        }
        res.end('Payload demasiado grande');
        return;
      }
      chunks.push(chunk);
    }
  } catch {
    return;
  }

  const rawBuf = Buffer.concat(chunks);
  if (rawBuf.length === 0) {
    proxyHttpToJellyfin(req, res, jellyfinUrl, { overrideBody: rawBuf, transformJson });
    return;
  }

  let parsed = null;
  try {
    parsed = JSON.parse(rawBuf.toString('utf8'));
  } catch {
    proxyHttpToJellyfin(req, res, jellyfinUrl, { overrideBody: rawBuf, transformJson });
    return;
  }

  const authHdr = `${req.headers.authorization || ''} ${req.headers['x-emby-authorization'] || ''}`;
  const sanitized = sanitizeAndroidPlaybackInfoPayload(parsed, authHdr);
  if (!sanitized.modified) {
    proxyHttpToJellyfin(req, res, jellyfinUrl, { overrideBody: rawBuf, transformJson });
    return;
  }

  const devMatch = authHdr.match(/Device="([^"]+)"/i);
  let deviceName = devMatch ? devMatch[1] : 'Android';
  try {
    deviceName = decodeURIComponent(deviceName.replace(/\+/g, ' '));
  } catch {
    // mantener valor original si no es URI válido
  }

  logger.info(
    'PLAYBACK',
    'android.profile_sanitized',
    `Perfil ExoPlayer Android ajustado a 1080p H.264 L4.1 <=16 Mbps (${deviceName})`,
    {
      deviceName,
      pathname,
      hasHevcMain10: sanitized.hasHevcMain10,
      directPlayCapped: sanitized.directPlayCapped,
      maxWidth: ANDROID_TRANSCODE_MAX_WIDTH,
      maxHeight: ANDROID_TRANSCODE_MAX_HEIGHT,
      maxVideoBitrate: ANDROID_TRANSCODE_MAX_VIDEO_BITRATE,
    }
  );

  const patchedBuf = Buffer.from(JSON.stringify(sanitized.payload), 'utf8');
  proxyHttpToJellyfin(req, res, jellyfinUrl, { overrideBody: patchedBuf });
}

export function proxyHttpToJellyfin(req, res, jellyfinUrl, { overrideBody = null, transformJson } = {}) {
  const target = new URL(jellyfinUrl);
  const lib = target.protocol === 'https:' ? https : http;
  const fwdHeaders = { ...req.headers };
  const cleanedCookie = stripInternalCookies(fwdHeaders.cookie);
  if (cleanedCookie) fwdHeaders.cookie = cleanedCookie;
  else delete fwdHeaders.cookie;

  fwdHeaders['x-forwarded-host'] = req.headers.host || '';
  fwdHeaders['x-forwarded-proto'] = req.headers['x-forwarded-proto'] || (req.headers['cf-ray'] ? 'https' : 'http');
  if (req.headers['cf-connecting-ip']) {
    fwdHeaders['x-real-ip'] = req.headers['cf-connecting-ip'];
  }
  fwdHeaders.host = target.host;
  if (transformJson) fwdHeaders['accept-encoding'] = 'identity';

  let bodyBuf = null;
  if (overrideBody !== null) {
    bodyBuf = Buffer.isBuffer(overrideBody) ? overrideBody : Buffer.from(String(overrideBody), 'utf8');
    delete fwdHeaders['transfer-encoding'];
    delete fwdHeaders.expect;
    fwdHeaders['content-length'] = String(bodyBuf.length);
  }

  const upstream = lib.request(
    {
      protocol: target.protocol,
      hostname: target.hostname,
      port: target.port || (target.protocol === 'https:' ? 443 : 80),
      path: req.url || '/',
      method: req.method,
      headers: fwdHeaders,
    },
    async (upRes) => {
      if (transformJson && upRes.statusCode === 200 && !upRes.headers['content-encoding']) {
        try {
          const bytes = [];
          for await (const chunk of upRes) bytes.push(chunk);
          const original = Buffer.concat(bytes);
          let output = original;
          try {
            const changed = transformJson(JSON.parse(original));
            if (changed) output = Buffer.from(JSON.stringify(changed));
          } catch {
            // Return the unmodified playback response if it cannot be rewritten.
          }
          const headers = { ...upRes.headers, 'content-length': output.length };
          delete headers['transfer-encoding'];
          if (output !== original) delete headers.etag;
          res.writeHead(200, headers);
          res.end(output);
        } catch {
          if (!res.headersSent) res.writeHead(502);
          res.end();
        }
        return;
      }
      res.writeHead(upRes.statusCode || 502, upRes.headers);
      upRes.pipe(res);
    }
  );

  upstream.on('error', () => {
    if (!res.headersSent) {
      res.writeHead(502, { 'Content-Type': 'text/plain; charset=utf-8' });
    }
    res.end('Jellyfin no disponible temporalmente');
  });

  req.on('aborted', () => upstream.destroy());
  res.on('close', () => {
    if (!res.writableEnded) upstream.destroy();
  });
  if (bodyBuf !== null) {
    upstream.end(bodyBuf);
  } else {
    req.pipe(upstream);
  }
}

export function attachJellyfinWebSocketProxy(server, getConfig, gate) {
  server.on('upgrade', async (req, clientSocket, head) => {
    let allowed = false;
    try {
      allowed = await gate.checkWebSocketAccess(req);
    } catch {
      allowed = false;
    }
    if (!allowed) {
      clientSocket.write('HTTP/1.1 404 Not Found\r\nContent-Length: 0\r\nConnection: close\r\n\r\n');
      clientSocket.destroy();
      return;
    }

    const cfg = getConfig();
    let target;
    try {
      target = new URL(cfg.jellyfinUrl);
    } catch {
      clientSocket.destroy();
      return;
    }

    const port = Number(target.port || (target.protocol === 'https:' ? 443 : 80));
    const upstreamSocket = net.connect(port, target.hostname, () => {
      const lines = [`${req.method || 'GET'} ${req.url || '/'} HTTP/${req.httpVersion || '1.1'}`];
      for (let i = 0; i < req.rawHeaders.length; i += 2) {
        const k = req.rawHeaders[i];
        const v = req.rawHeaders[i + 1];
        if (k.toLowerCase() === 'host') {
          lines.push(`Host: ${target.host}`);
        } else if (k.toLowerCase() === 'cookie') {
          const clean = stripInternalCookies(v);
          if (clean) lines.push(`Cookie: ${clean}`);
        } else {
          lines.push(`${k}: ${v}`);
        }
      }
      lines.push('', '');
      upstreamSocket.write(lines.join('\r\n'));
      if (head?.length) upstreamSocket.write(head);
      upstreamSocket.pipe(clientSocket);
      clientSocket.pipe(upstreamSocket);
    });

    upstreamSocket.on('error', () => clientSocket.destroy());
    clientSocket.on('error', () => upstreamSocket.destroy());
  });
}
