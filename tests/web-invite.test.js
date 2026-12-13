import test from 'node:test';
import assert from 'node:assert/strict';
import { createServer, request } from 'node:http';
import { once } from 'node:events';
import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { runInNewContext } from 'node:vm';
import { createSebiApp } from '../src/server.js';

const guest = { Id: '1'.repeat(32), Name: 'Invitada', Policy: { IsAdministrator: false } };
const admin = { Id: '2'.repeat(32), Name: 'Admin', Policy: { IsAdministrator: true } };
const serverId = 'a'.repeat(32);
const inviteApi = '/api/web-invites';
const invitePath = '/_sebitv_invite';
const outside = { Host: 'sebitv.example.test', 'X-Forwarded-Proto': 'https', Accept: 'text/html' };
const origin = 'https://sebitv.example.test';
const respond = (res, status, data) => res.writeHead(status, { 'Content-Type': 'application/json' }).end(JSON.stringify(data));

async function listen(server) {
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  return server.address().port;
}

function call(port, pathname, { method = 'GET', headers = {}, body } = {}) {
  return new Promise((resolve, reject) => {
    const req = request({ host: '127.0.0.1', port, path: pathname, method, headers }, async (res) => {
      try {
        const chunks = [];
        for await (const chunk of res) chunks.push(chunk);
        const text = Buffer.concat(chunks).toString('utf8');
        resolve({ status: res.statusCode, headers: res.headers, text, json: () => JSON.parse(text) });
      } catch (error) {
        reject(error);
      }
    });
    req.on('error', reject);
    req.end(body === undefined ? undefined : JSON.stringify(body));
  });
}

function cookie(response, name) {
  return response.headers['set-cookie'].find((header) => header.startsWith(`${name}=`)).split(';')[0];
}

test('las invitaciones web ligan Quick Connect a una identidad aprobada y solo se consumen al aceptar', async (t) => {
  const dir = mkdtempSync(path.join(tmpdir(), 'sebitv-web-invite-'));
  const authorized = [];
  const revokedSubjects = new Set();
  let adminRole = true;
  let quickConnectAvailable = true;
  let sessionToken = false;
  const jellyfin = createServer((req, res) => {
    const url = new URL(req.url, 'http://localhost');
    const token = req.headers['x-emby-token'];
    if (url.pathname === '/System/Info/Public') return respond(res, 200, { Id: serverId, ServerName: 'Prueba' });
    if (url.pathname === '/Users/Me') {
      if (token === 'admin') return respond(res, 200, { ...admin, Policy: { IsAdministrator: adminRole } });
      if (token === 'regular' || (token === 'invited' && sessionToken)) return respond(res, 200, guest);
    }
    if (url.pathname === '/Users' && token === 'engine') return respond(res, 200, [guest, admin]);
    if (url.pathname === `/Users/${admin.Id}` && token === 'engine') return respond(res, 200, admin);
    if (url.pathname === `/Users/${guest.Id}` && token === 'engine') return respond(res, 200, guest);
    if (url.pathname === '/QuickConnect/Enabled') return respond(res, 200, quickConnectAvailable);
    if (url.pathname === '/QuickConnect/Initiate') return respond(res, 200, { Code: '123456', Secret: 'upstream-secret' });
    if (url.pathname === '/QuickConnect/Authorize' && token === 'engine') {
      authorized.push(url.searchParams.get('userId'));
      return respond(res, 200, true);
    }
    if (url.pathname === '/Users/AuthenticateWithQuickConnect') {
      sessionToken = true;
      return respond(res, 200, { User: guest, AccessToken: 'invited' });
    }
    if (url.pathname === '/Sessions/Logout' && token === 'invited') {
      sessionToken = false;
      return res.writeHead(204).end();
    }
    return respond(res, 401, {});
  });
  const authentik = createServer(async (req, res) => {
    if (req.url === '/application/o/token/') {
      const chunks = [];
      for await (const chunk of req) chunks.push(chunk);
      const code = new URLSearchParams(Buffer.concat(chunks).toString()).get('code');
      return respond(res, 200, { access_token: code });
    }
    const sub = req.headers.authorization?.replace('Bearer ', '');
    if (!sub || revokedSubjects.has(sub)) return respond(res, 403, {});
    respond(res, 200, { sub, preferred_username: sub, groups: ['sebitv'], asta_device: 'approved' });
  });
  const jfPort = await listen(jellyfin);
  const akPort = await listen(authentik);
  t.after(() => { jellyfin.close(); authentik.close(); });
  const env = {
    DATA_DIR: dir,
    JELLYFIN_URL: `http://127.0.0.1:${jfPort}`,
    JELLYFIN_API_KEY: 'engine',
    SEBITV_PUBLIC_URL: origin,
  };
  for (const [key, value] of Object.entries(env)) {
    const previous = process.env[key];
    t.after(() => { if (previous === undefined) delete process.env[key]; else process.env[key] = previous; });
    process.env[key] = value;
  }
  const app = createSebiApp();
  const port = await listen(app.server);
  t.after(() => { app.server.close(); app.db.close(); });
  // El directorio solo se elimina después de cerrar SQLite, también en Windows.
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  app.db.setSetting('authentikClientId', 'client');
  app.db.setSetting('authentikAuthorizeUrl', 'https://auth.example.test/application/o/authorize/');
  app.db.setSetting('authentikInternalUrl', `http://127.0.0.1:${akPort}`);
  app.db.setSetting('authentikRequiredGroup', 'sebitv');

  const adminHeader = { 'X-Jellyfin-Token': 'admin' };
  const issue = (subject = 'invitada', userId = guest.Id, headers = adminHeader) =>
    call(port, inviteApi, { method: 'POST', headers, body: { subject, userId } });
  assert.equal((await issue('invitada', guest.Id, {})).status, 403);
  assert.equal((await issue('invitada', guest.Id, { 'X-Jellyfin-Token': 'regular' })).status, 403);
  assert.equal((await call(port, `${inviteApi}?userId=${admin.Id}&token=admin`, {
    method: 'POST',
    headers: { 'X-Jellyfin-Token': 'engine', 'X-Jellyfin-User': admin.Id },
    body: { userId: guest.Id, subject: 'invitada', accessToken: 'admin', isAdmin: true },
  })).status, 403);
  assert.equal((await issue('invitada', admin.Id)).status, 400);

  async function signIn(subject, from = '/') {
    const first = await call(port, from, { headers: outside });
    assert.equal(first.status, 302);
    const state = new URL(first.headers.location).searchParams.get('state');
    const callback = await call(port, `/_sebitv_auth/callback?state=${state}&code=${subject}`, {
      headers: { ...outside, Cookie: cookie(first, '__sebitv_state') },
    });
    assert.equal(callback.headers.location, from);
    return cookie(callback, '__sebitv_sess');
  }

  const right = await signIn('invitada');
  const wrong = await signIn('otra-persona');
  assert.equal((await issue('invitada', guest.Id, {
    ...outside, Cookie: right, 'X-Jellyfin-Token': 'regular', 'X-Jellyfin-User': admin.Id,
  })).status, 403);
  const dashboard = (await call(port, inviteApi, { headers: adminHeader })).json();
  assert.deepEqual(dashboard.users, [{ id: guest.Id, name: guest.Name }]);
  assert.ok(dashboard.identities.some(({ subject }) => subject === 'invitada'));
  for (const role of [false, 'false']) {
    adminRole = role;
    assert.equal((await issue()).status, 403);
    assert.equal((await call(port, inviteApi, { headers: adminHeader })).status, 403);
  }
  adminRole = true;

  async function openInvitation(created) {
    const link = new URL(created.url);
    assert.equal(link.origin, origin);
    assert.deepEqual([...link.searchParams.keys()], ['code']);
    const first = await call(port, link.pathname + link.search, { headers: outside });
    assert.equal(first.status, 303);
    assert.equal(first.headers.location, invitePath);
    assert.match(first.headers['set-cookie'][0], /HttpOnly; Secure; SameSite=Lax/);
    return cookie(first, '__sebitv_invite');
  }

  function accept(session, inviteCookie, requestOrigin = origin) {
    return call(port, invitePath, { method: 'POST', headers: { ...outside, Origin: requestOrigin, Cookie: `${session}; ${inviteCookie}` } });
  }

  const issueResult = await issue();
  assert.equal(issueResult.status, 201);
  const created = issueResult.json();
  const linkCookie = await openInvitation(created);
  const preview = await call(port, invitePath, { headers: { ...outside, Cookie: `${right}; ${linkCookie}` } });
  assert.equal(preview.status, 200);
  assert.match(preview.text, /Aceptar invitación/);
  assert.match(preview.text, /<strong>Invitada<\/strong>/);
  const anonymous = await call(port, invitePath, { headers: { ...outside, Cookie: linkCookie } });
  assert.equal(anonymous.status, 302);
  assert.ok(!anonymous.headers.location.includes('code='));
  assert.equal((await accept('', linkCookie)).status, 404);
  assert.equal(authorized.length, 0);
  assert.equal((await accept(wrong, linkCookie)).status, 404);
  assert.equal((await accept(right, linkCookie, 'https://other.example.test')).status, 404);
  revokedSubjects.add('invitada');
  assert.equal((await accept(right, linkCookie)).status, 403);
  revokedSubjects.delete('invitada');

  quickConnectAvailable = false;
  assert.equal((await accept(right, linkCookie)).status, 502);
  quickConnectAvailable = true;
  const concurrent = await Promise.all([accept(right, linkCookie), accept(right, linkCookie)]);
  assert.deepEqual(concurrent.map((r) => r.status).sort(), [200, 404]);
  assert.deepEqual(authorized, [guest.Id]);
  const signedIn = concurrent.find((r) => r.status === 200);
  assert.deepEqual(signedIn.json(), { accessToken: 'invited', userId: guest.Id, serverId, serverName: 'Prueba' });
  assert.match(signedIn.headers['set-cookie'][0], /Max-Age=0/);

  const jfHeaders = { ...outside, Cookie: right, 'X-Emby-Token': 'invited' };
  assert.equal((await call(port, '/Users/Me', { headers: jfHeaders })).json().Id, guest.Id);
  assert.equal((await call(port, '/Sessions/Logout', { method: 'POST', headers: jfHeaders })).status, 204);
  assert.equal((await call(port, '/Users/Me', { headers: jfHeaders })).status, 401);
  assert.equal((await accept(right, linkCookie)).status, 404);

  const revocable = (await issue()).json();
  const revocableCookie = await openInvitation(revocable);
  assert.equal((await call(port, `${inviteApi}/${revocable.id}`, {
    method: 'DELETE', headers: { 'X-Jellyfin-Token': 'regular' },
  })).status, 403);
  assert.equal((await call(port, `${inviteApi}/${revocable.id}`, { method: 'DELETE', headers: adminHeader })).status, 200);
  assert.equal((await accept(right, revocableCookie)).status, 404);
  const expiring = (await issue()).json();
  const expiringCookie = await openInvitation(expiring);
  t.mock.method(Date, 'now', () => expiring.expiresAt + 1);
  assert.equal((await accept(right, expiringCookie)).status, 404);
});

test('el formulario de aceptación guarda una sesión nativa y vuelve al inicio de Jellyfin', async () => {
  const storage = new Map([['jellyfin_credentials', JSON.stringify({ Servers: [{ Id: 'otro-servidor' }] })]]);
  const button = { disabled: false };
  const status = {};
  let onSubmit;
  let redirected;
  const source = readFileSync(new URL('../jellyfin-web/web-invite.js', import.meta.url), 'utf8');
  runInNewContext(source, {
    document: {
      querySelector: () => ({ querySelector: () => button, addEventListener: (_name, listener) => { onSubmit = listener; } }),
      getElementById: () => status,
    },
    localStorage: { getItem: (key) => storage.get(key), setItem: (key, value) => storage.set(key, value) },
    fetch: async (pathname, options) => {
      assert.equal(pathname, invitePath);
      assert.equal(options.method, 'POST');
      return { ok: true, json: async () => ({ serverId, userId: guest.Id, accessToken: 'token-sesion', serverName: 'Prueba' }) };
    },
    window: { location: { origin, pathname: invitePath, replace: (target) => { redirected = target; } } },
  });
  await onSubmit({ preventDefault() {} });
  assert.equal(redirected, '/web/index.html#/home');
  const { Servers } = JSON.parse(storage.get('jellyfin_credentials'));
  assert.equal(Servers[0].Id, serverId);
  assert.equal(Servers[0].UserId, guest.Id);
  assert.equal(Servers[0].AccessToken, 'token-sesion');
  assert.equal(Servers[1].Id, 'otro-servidor');
});
