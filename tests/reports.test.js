import test from 'node:test';
import assert from 'node:assert/strict';
import { createServer } from 'node:http';
import { once } from 'node:events';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { createSebiApp } from '../src/server.js';

const reportsApi = '/api/reports';
const guest = { Id: '1'.repeat(32), Name: 'Invitada', Policy: { IsAdministrator: false } };
const admin = { Id: '2'.repeat(32), Name: 'Administradora', Policy: { IsAdministrator: true } };
const jfEpisode = '3'.repeat(32);
const jfSeries = '4'.repeat(32);
const respond = (res, status, data) => res.writeHead(status, { 'Content-Type': 'application/json' }).end(JSON.stringify(data));

async function listen(server) {
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  return `http://127.0.0.1:${server.address().port}`;
}

test('reporta el capítulo exacto y exige administración vigente para consultar y resolver', async (t) => {
  const dir = mkdtempSync(path.join(tmpdir(), 'sebitv-reports-'));
  let adminRole = true;
  const upstream = createServer((req, res) => {
    const url = new URL(req.url, 'http://localhost');
    const token = req.headers.authorization;
    if (url.pathname === '/System/Info/Public') return respond(res, 200, { Id: 'a'.repeat(32) });
    if (url.pathname === '/Users/Me') {
      if (token === 'MediaBrowser Token="guest"') return respond(res, 200, guest);
      if (token === 'MediaBrowser Token="admin"') return respond(res, 200, { ...admin, Policy: { IsAdministrator: adminRole } });
    }
    if (token === 'MediaBrowser Token="guest"' && url.searchParams.get('userId') === guest.Id) {
      if (url.pathname === `/Items/${jfEpisode}`) {
        return respond(res, 200, { Type: 'Episode', Name: 'Especial', SeriesName: 'Anime de prueba', SeriesId: jfSeries, ParentIndexNumber: 0, IndexNumber: 1 });
      }
      if (url.pathname === `/Items/${jfSeries}`) {
        return respond(res, 200, { Type: 'Series', ProviderIds: { Tmdb: '500' } });
      }
    }
    return respond(res, 401, {});
  });
  const config = { DATA_DIR: dir, JELLYFIN_URL: await listen(upstream), JELLYFIN_API_KEY: 'engine' };
  for (const [key, value] of Object.entries(config)) {
    const previous = process.env[key];
    t.after(() => { if (previous === undefined) delete process.env[key]; else process.env[key] = previous; });
    process.env[key] = value;
  }
  const app = createSebiApp();
  const base = await listen(app.server);
  t.after(() => { app.server.close(); upstream.close(); app.db.close(); rmSync(dir, { recursive: true, force: true }); });
  const { db } = app;
  const show = db.upsertCatalogItem({ tmdbId: 500, mediaType: 'tv', isAnime: true, title: 'Anime de prueba', folderPath: '/anime/prueba' });
  const movie = db.upsertCatalogItem({ tmdbId: 600, mediaType: 'movie', title: 'Película de prueba', folderPath: '/movies/prueba' });
  db.upsertEpisode({ itemId: show.id, seasonNumber: 0, episodeNumber: 1, title: 'Especial', isSpecial: true });
  const episode = db.getEpisodeByCoords(show.id, 0, 1);
  db.upsertEpisode({ itemId: show.id, seasonNumber: 1, episodeNumber: 1, title: 'Otro capítulo' });
  const otherEpisode = db.getEpisodeByCoords(show.id, 1, 1);
  db.updateEpisodeState(episode.id, { status: 'error', statusMessage: 'Sin semillas' });
  for (const [context, message, source, ts] of [
    [{ itemId: show.id, episodeId: episode.id, userId: guest.Id }, 'Fallo del capítulo', 'ENGINE'],
    [{ epId: episode.id }, 'Sin candidato', 'QBIT'],
    [{ itemId: show.id, episodeId: otherEpisode.id }, 'Otro capítulo', 'ENGINE'],
    [{ episodeId: episode.id, userId: admin.Id }, 'Otra cuenta', 'ENGINE'],
    [{ episodeId: episode.id }, 'Entrada de UI sin autenticar', 'UI'],
    [{ episodeId: episode.id }, 'Error antiguo', 'ENGINE', '2020-01-01T00:00:00.000Z'],
  ]) {
    db.insertEventLog({ ts: ts || new Date().toISOString(), level: 'ERROR', action: 'episode.error', source, message, contextJson: JSON.stringify(context) });
  }

  const call = (pathname = reportsApi, token = 'guest', body) => fetch(base + pathname, {
    method: body === undefined ? 'GET' : 'POST',
    headers: token ? { 'X-Jellyfin-Token': token, 'Content-Type': 'application/json' } : {},
    body: body === undefined ? undefined : JSON.stringify(body),
  });
  const jpeg = Buffer.from([255, 216, 255, 224, 255, 217]);
  const submission = {
    itemId: show.id, episodeId: episode.id, reason: 'other', submissionId: '5'.repeat(32),
    screenshot: `data:image/jpeg;base64,${jpeg.toString('base64')}`, userId: admin.Id, userName: 'Suplantada',
    view: 'catalog',
  };
  assert.equal((await call(reportsApi, '', submission)).status, 401);
  assert.equal((await call(reportsApi, 'engine', submission)).status, 401);
  for (const reason of ['', 'inventado', 'constructor', ['other']]) {
    assert.equal((await call(reportsApi, 'guest', { ...submission, reason })).status, 400);
  }
  assert.equal((await call(reportsApi, 'guest', { ...submission, itemId: movie.id })).status, 404);
  assert.equal((await call(reportsApi, 'guest', { ...submission, screenshot: 'data:image/svg+xml;base64,abc' })).status, 400);
  assert.equal((await call(reportsApi, 'guest', { ...submission, details: 'x'.repeat(1_100_000) })).status, 413);
  const sent = await call(reportsApi, 'guest', submission);
  assert.equal(sent.status, 201);
  const { id } = await sent.json();
  const detail = `${reportsApi}/${id}`;
  assert.deepEqual(await (await call(reportsApi, 'guest', submission)).json(), { ok: true, id });
  for (const route of [reportsApi, `${reportsApi}/count`, detail, `${detail}/screenshot`]) {
    assert.equal((await call(route)).status, 403);
    assert.equal((await call(route, 'engine')).status, 403);
    assert.equal((await call(`${route}?token=admin`, '')).status, 403);
  }
  assert.equal((await call(`${detail}/resolve`, 'guest', { accessToken: 'admin' })).status, 403);
  const report = await (await call(detail, 'admin')).json();
  assert.equal(report.reason, 'other');
  assert.equal(report.otherReason, '');
  assert.equal(report.details, '');
  assert.equal(report.userId, guest.Id);
  assert.equal(report.userName, guest.Name);
  assert.equal(report.target.seasonNumber, 0);
  assert.equal(report.target.episodeId, episode.id);
  assert.equal(report.target.statusMessage, 'Sin semillas');
  assert.deepEqual(report.logs.map(({ message }) => message), ['Sin candidato', 'Fallo del capítulo']);
  const attachment = await call(`${detail}/screenshot`, 'admin');
  assert.equal(attachment.headers.get('content-type'), 'image/jpeg');
  assert.deepEqual(Buffer.from(await attachment.arrayBuffer()), jpeg);

  const viaNative = await call(reportsApi, 'guest', {
    jellyfinId: jfEpisode, reason: 'playback', view: 'player', submissionId: '6'.repeat(32),
  });
  assert.equal(viaNative.status, 201);
  const nativeReport = await (await call(`${reportsApi}/${(await viaNative.json()).id}`, 'admin')).json();
  assert.equal(nativeReport.target.episodeId, episode.id);
  assert.equal(nativeReport.target.episodeTitle, 'Especial');
  assert.equal(nativeReport.hasScreenshot, 0);

  const film = await call(reportsApi, 'guest', {
    itemId: movie.id, reason: 'other', submissionId: '7'.repeat(32), otherReason: 'Otro', details: 'Detalle',
  });
  assert.equal(film.status, 201);
  assert.deepEqual(await (await call(`${reportsApi}/count`, 'admin')).json(), { pending: 3 });
  adminRole = false;
  assert.equal((await call(detail, 'admin')).status, 403);
  assert.equal((await call(`${detail}/screenshot`, 'admin')).status, 403);
  assert.equal((await call(`${detail}/resolve`, 'admin', {})).status, 403);
  adminRole = true;
  const resolution = await (await call(`${detail}/resolve`, 'admin', {})).json();
  assert.equal(resolution.pending, 2);
  assert.equal(resolution.resolvedBy, admin.Name);
  assert.deepEqual(await (await call(`${detail}/resolve`, 'admin', {})).json(), resolution);
  assert.equal((await (await call(`${reportsApi}?pending=1`, 'admin')).json()).reports.length, 2);
  assert.equal((await (await call(reportsApi, 'admin')).json()).reports.length, 3);
});
