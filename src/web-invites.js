import { randomBytes, randomUUID } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { JellyfinClient } from './jellyfin.js';
import { RemoteAuthGate, sendGhost404 } from './remote-gate.js';

export const INVITE_PATH = '/_sebitv_invite';
export const INVITE_API = '/api/web-invites';
const CLIENT_PATH = `${INVITE_PATH}/client.js`;
const COOKIE = '__sebitv_invite';
const EXPIRY_MS = 15 * 60_000;
const CLAIM_MS = 60_000;
const TOKEN = /^[A-Za-z0-9_-]{43}$/;
const JELLYFIN_ID = /^[a-f0-9]{32}$/i;
const INVITE_ID = /^[-a-f0-9]{36}$/i;
const UNAVAILABLE = 'La invitación no está disponible para esta cuenta de authentik. Comprueba que estás usando el navegador y la cuenta aprobados.';
const client = readFileSync(new URL('../jellyfin-web/web-invite.js', import.meta.url), 'utf8');

function renderInvitePage(invite) {
  const username = invite?.jellyfin_username.replace(/[&<>]/g, (char) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;' })[char]);
  return `<!doctype html>
<html lang="es"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width, initial-scale=1">
<title>Invitación de SebiTV</title>
<style>
body{margin:0;min-height:100vh;display:grid;place-items:center;background:#10131a;color:#f5f7fb;font:1rem/1.5 system-ui,sans-serif}
main{width:min(27rem,calc(100% - 5rem));padding:1.75rem;background:#1a2030;border:1px solid #343e51;border-radius:1rem}
h1{font-size:1.45rem;margin:0 0 .75rem}p{color:#d5dce7}button{font:inherit;font-weight:650;background:#9bd5ff;color:#10131a;border:0;border-radius:.5rem;padding:.65rem 1rem;cursor:pointer}
button:disabled{opacity:.55;cursor:default}#status:empty{margin:0}
</style><script src="${CLIENT_PATH}" defer></script></head>
<body><main><h1>Invitación de SebiTV</h1>
<p>${invite ? `Al aceptar, se iniciará sesión como <strong>${username}</strong> en este navegador.` : UNAVAILABLE}</p>
<form><button type="submit"${invite ? '' : ' disabled'}>Aceptar invitación</button></form>
<p id="status" role="status" aria-live="polite"></p></main></body></html>`;
}

function publicOrigin(cfg) {
  if (!cfg.authentikAuthorizeUrl || !cfg.authentikClientId) return null;
  try {
    const authentik = new URL(cfg.authentikAuthorizeUrl);
    const labels = authentik.hostname.split('.');
    const configured = cfg.publicUrl || (labels.length >= 3 ? `https://sebitv.${labels.slice(1).join('.')}` : '');
    const url = new URL(configured);
    return url.protocol === 'https:' && !url.username && !url.password ? url.origin : null;
  } catch {
    return null;
  }
}

function publicRequest(req, origin) {
  if (!origin || req.headers.host?.toLowerCase() !== new URL(origin).host) return false;
  return String(req.headers['x-forwarded-proto'] || '').split(',')[0].trim().toLowerCase() === 'https' ||
    req.socket?.encrypted === true;
}

function tokenCookie(token, lifetime) {
  return `${COOKIE}=${token}; Path=${INVITE_PATH}; HttpOnly; Secure; SameSite=Lax; Max-Age=${lifetime}`;
}

function readToken(req) {
  const cookie = (req.headers.cookie || '').split(';').map((part) => part.trim())
    .find((part) => part.startsWith(`${COOKIE}=`));
  const token = cookie?.slice(COOKIE.length + 1);
  return TOKEN.test(token || '') ? token : null;
}

function guestResponse(res, status, type, content, headers = {}) {
  res.writeHead(status, {
    'Content-Type': type,
    'Cache-Control': 'private, no-store',
    'Referrer-Policy': 'no-referrer',
    'X-Content-Type-Options': 'nosniff',
    'Content-Security-Policy': "default-src 'none'; script-src 'self'; style-src 'unsafe-inline'; connect-src 'self'; form-action 'none'; frame-ancestors 'none'; base-uri 'none'",
    ...headers,
  });
  res.end(content);
}

function guestJson(res, status, data, headers) {
  guestResponse(res, status, 'application/json; charset=utf-8', JSON.stringify(data), headers);
}

function isGuestAccount(user, userId) {
  return user?.Id && JellyfinClient.normalizeId(user.Id) === userId && user.Policy?.IsAdministrator === false &&
    user.Policy.IsDisabled !== true && user.Policy.EnableRemoteAccess !== false;
}

async function readAdminBody(req) {
  let length = 0;
  const chunks = [];
  for await (const chunk of req) {
    length += chunk.length;
    if (length <= 4096) chunks.push(chunk);
  }
  if (length > 4096 || length === 0) return null;
  try {
    return JSON.parse(Buffer.concat(chunks).toString('utf8'));
  } catch {
    return null;
  }
}

export function prepareWebInviteNavigation(req, res, url, cfg) {
  if (url.pathname !== INVITE_PATH || !url.searchParams.has('code')) return false;
  const token = url.searchParams.get('code');
  if (req.method !== 'GET' || !TOKEN.test(token) || !publicRequest(req, publicOrigin(cfg))) {
    sendGhost404(res);
    return true;
  }
  guestResponse(res, 303, 'text/plain; charset=utf-8', '', {
    Location: INVITE_PATH,
    'Set-Cookie': tokenCookie(token, EXPIRY_MS / 1000),
  });
  return true;
}

export async function handleWebInviteAdmin(req, res, url, { cfg, db, jellyfin, sendJson }) {
  // Consultar /Users/Me en cada petición, sin usar el ID enviado por el cliente ni la clave del motor.
  const auth = await jellyfin.verifyUserToken(req.headers['x-jellyfin-token']);
  if (!auth.ok || auth.isAdmin !== true) {
    return sendJson(res, 403, { error: 'Esta función es exclusiva de administradores de Jellyfin.' });
  }

  const origin = publicOrigin(cfg);
  const now = Date.now();
  if (req.method === 'GET' && url.pathname === INVITE_API) {
    const users = await jellyfin.getUsers();
    return sendJson(res, 200, {
      enabled: Boolean(origin),
      users: users.filter((user) => isGuestAccount(user, JellyfinClient.normalizeId(user.Id))).map(({ Id, Name }) => ({ id: Id, name: Name })),
      identities: db.listWebInviteIdentities(),
      pending: db.listPendingWebInvites(now),
    });
  }
  if (req.method === 'DELETE' && url.pathname.startsWith(`${INVITE_API}/`)) {
    const id = url.pathname.slice(INVITE_API.length + 1);
    const revoked = INVITE_ID.test(id) && db.revokeWebInvite(id, now);
    return sendJson(res, revoked ? 200 : 404, revoked ? { ok: true } : { error: 'La invitación ya no está pendiente.' });
  }
  if (req.method !== 'POST' || url.pathname !== INVITE_API) return sendJson(res, 405, { error: 'Método no permitido.' });
  if (!origin) return sendJson(res, 409, { error: 'Configura authentik y la URL pública HTTPS de SebiTV.' });
  const body = await readAdminBody(req);
  const userId = JellyfinClient.normalizeId(typeof body?.userId === 'string' ? body.userId : '');
  const subject = typeof body?.subject === 'string' ? body.subject.trim() : '';
  if (!JELLYFIN_ID.test(userId) || !subject || subject.length > 255 || /[\s\u0000-\u001f]/u.test(subject)) {
    return sendJson(res, 400, { error: 'Elige una cuenta de Jellyfin e indica la identidad de authentik.' });
  }
  const user = (await jellyfin.getUsers()).find((entry) => isGuestAccount(entry, userId));
  if (!user) return sendJson(res, 400, { error: 'Selecciona una cuenta activa, con acceso remoto y sin permisos de administrador.' });
  const username = db.listWebInviteIdentities().find((identity) => identity.subject === subject)?.username || subject;
  const token = randomBytes(32).toString('base64url');
  const id = randomUUID();
  const expiresAt = now + EXPIRY_MS;
  db.createWebInvite({ id, tokenHash: RemoteAuthGate.sha256Hex(token), user, subject, username, expiresAt }, now);
  return sendJson(res, 201, { id, expiresAt, url: `${origin}${INVITE_PATH}?code=${token}` });
}

export async function handleWebInviteGuest(req, res, url, { cfg, db, jellyfin, remoteGate }) {
  const origin = publicOrigin(cfg);
  const browser = remoteGate.getBrowserAuthentikSession(req);
  if (!publicRequest(req, origin) || !browser?.sub) return sendGhost404(res);

  if (req.method === 'GET' && url.pathname === CLIENT_PATH) {
    return guestResponse(res, 200, 'application/javascript; charset=utf-8', client);
  }

  const token = readToken(req);
  const hash = token && RemoteAuthGate.sha256Hex(token);
  if (req.method === 'GET' && url.pathname === INVITE_PATH) {
    const valid = hash && db.findWebInvite(hash, browser.sub, Date.now());
    return guestResponse(res, valid ? 200 : 404, 'text/html; charset=utf-8', renderInvitePage(valid));
  }
  if (req.method !== 'POST' || url.pathname !== INVITE_PATH || req.headers.origin !== origin || !hash) {
    return sendGhost404(res);
  }

  const identity = await remoteGate.verifyBrowserAuthentikIdentity(req);
  if (!identity) return guestJson(res, 403, { error: 'No se pudo verificar tu sesión de authentik.' });
  const now = Date.now();
  const claimId = randomUUID();
  const invite = db.reserveWebInvite(hash, identity.sub, now, claimId, now + CLAIM_MS);
  if (!invite) return guestJson(res, 404, { error: UNAVAILABLE });

  let accessToken;
  let complete = false;
  try {
    const userId = JellyfinClient.normalizeId(invite.jellyfin_user_id);
    const user = await jellyfin.getWebInviteUser(invite.jellyfin_user_id);
    if (!isGuestAccount(user, userId)) return guestJson(res, 403, { error: 'La cuenta de Jellyfin ya no admite esta invitación.' });
    const seedToken = await jellyfin.getToken();
    if (!seedToken) throw new Error('Falta la autorización del servidor Jellyfin.');
    const metadata = { appName: 'Jellyfin Web', deviceName: 'Navegador SebiTV', deviceId: randomUUID(), appVersion: '1.0.0' };
    const { secret } = await jellyfin.authorizeQuickConnectForDevice({ ...metadata, seedToken, targetUserId: user.Id });
    const auth = await jellyfin.exchangeQuickConnectSecret({ ...metadata, secret });
    accessToken = auth?.AccessToken;
    const verified = await jellyfin.verifyUserToken(accessToken);
    const returnedUser = JellyfinClient.normalizeId(auth?.User?.Id);
    if (!verified.ok || verified.isAdmin || !verified.serverId || returnedUser !== userId ||
        JellyfinClient.normalizeId(verified.userId) !== userId) {
      throw new Error('Jellyfin no confirmó la cuenta invitada.');
    }
    complete = db.finishWebInvite(invite.id, claimId, Date.now());
    if (!complete) return guestJson(res, 404, { error: UNAVAILABLE });
    return guestJson(res, 200, {
      accessToken,
      userId: verified.userId,
      serverId: verified.serverId,
      serverName: verified.serverName,
    }, { 'Set-Cookie': tokenCookie('', 0) });
  } catch {
    return guestJson(res, 502, { error: 'Jellyfin no pudo iniciar la sesión. Puedes volver a intentarlo con el mismo enlace.' });
  } finally {
    if (!complete) {
      if (accessToken) await jellyfin.logoutWebInviteSession(accessToken).catch(() => {});
      db.releaseWebInvite(invite.id, claimId);
    }
  }
}
