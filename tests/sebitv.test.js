import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { execFileSync, spawnSync } from 'node:child_process';
import { runInNewContext } from 'node:vm';

import {
  extractInfoHashFromMagnet,
  extractInfoHashFromTorrentBuffer,
  mergeMagnetTrackers,
  parseExtSearchHtml,
  parseMeteorStreams,
  parseNekoBtResults,
  parseNyaaRssXml,
  parseSinSitioDetailHtml,
  parseSinSitioSearchHtml,
  parseTorrentioStreams,
} from '../src/indexers.js';
import { QbitClient } from '../src/qbit.js';
import {
  matchesTitle,
  resolveBroadcastEpisodeCoords,
  scoreAndFilterCandidates,
  selectEpisodeFileFromTorrent,
  selectMovieFileFromTorrent,
} from '../src/scorer.js';
import { getPreferences, inspectReleaseLanguages, normalizeSebiMejora, savePreferences, SEBIMEJORA_OPTIONS } from '../src/preferences.js';
import {
  assertValidProbedVideo,
  ensureUniformAnimeSubtitles,
  uniformAnimeDialogue,
  styleAnimeAss,
  animeSubtitleTrackEvents,
  evaluateMediaStreams,
  extractRar4StoredFiles,
  fetchExternalSpanishSubtitle,
  inspectArchiveMagic,
  mergeMkvTrackMetadata,
  preparePlayableVideoFile,
  translateSrtToSpanish,
} from '../src/media.js';
import { computeSlidingWindowActions, isUnreleasedFutureEpisode, SebiEngine } from '../src/engine.js';
import { SebiDatabase } from '../src/db.js';
import {
  classifyPlaybackCategory,
  createSebiApp,
  originalPlaybackSubtitles,
  SEBIMEJORA_MODEL_META,
  stylePlaybackSubtitles,
} from '../src/server.js';
import { sanitizeAndroidPlaybackInfoPayload, proxyPlaybackInfoToJellyfin } from '../src/remote-gate.js';

test('una fuente manual sin metadatos prueba otra del perfil sin repetir el magnet fallido', async () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'sebitv-episode-fallback-'));
  const db = new SebiDatabase(path.join(tmpDir, 'sebitv.sqlite'));
  try {
    const show = db.upsertCatalogItem({ tmdbId: 84958, mediaType: 'tv', title: 'Loki', folderPath: tmpDir });
    const addEpisode = (episodeNumber) => {
      db.upsertEpisode({ itemId: show.id, seasonNumber: 2, episodeNumber, title: `Capítulo ${episodeNumber}` });
      return db.getEpisodeByCoords(show.id, 2, episodeNumber).id;
    };
    const exact = addEpisode(1);
    const cancelled = addEpisode(2);
    const noAlternative = addEpisode(3);
    const userId = 'usericasen';
    const makeCandidate = (hash, quality) => ({
      source: 'test',
      title: `Loki S02E01 ${quality} Castellano`,
      infoHash: hash.repeat(40),
      magnet: `magnet:?xt=urn:btih:${hash.repeat(40)}`,
    });
    const manual = makeCandidate('a', '1080p');
    const fallback = makeCandidate('b', '720p');
    const attempts = [];
    const deleted = [];
    const engine = new SebiEngine({
      getConfig: () => ({ mediaRoot: tmpDir, downloadsRoot: tmpDir }),
      db, catalog: {}, jellyfin: {},
      indexers: { resolvePlayablePayload: async (candidate) => candidate },
      qbit: {
        addTorrent: async ({ magnet }) => attempts.push(magnet),
        deleteTorrent: async (hash) => deleted.push(hash),
        waitForFilesMetadata: async (hash) => hash === manual.infoHash ? [] : [
          { index: 0, name: 'Loki S02E01 Castellano.mkv', size: 900_000_000, progress: 0 },
        ],
        selectOnlyNeededFiles: async () => {},
      },
    });
    engine.searchEpisodeCandidates = async (_item, ep, options) => {
      assert.deepEqual(options, { userId, extraRejectedHashes: [manual.infoHash] });
      assert.match(db.getEpisodeById(ep.id).status_message, /Buscando otra compatible/);
      if (ep.id === cancelled) db.updateEpisodeState(ep.id, { status: 'missing', statusMessage: null });
      return ep.id === noAlternative ? [] : [{ ...manual }, fallback];
    };

    const download = (id) => engine.requestEpisodeDownload(id, { userId, manualCandidate: manual });
    const result = await download(exact);
    assert.equal(result.status, 'downloading');
    assert.equal(result.torrent_hash, fallback.infoHash);
    assert.equal(result.manual_override, 0);
    assert.equal(db.getUserEpisode(userId, exact).wanted, 1);
    assert.deepEqual(attempts, [manual.magnet, fallback.magnet]);

    assert.equal((await download(cancelled)).status, 'missing');
    const failed = await download(noAlternative);
    assert.equal(failed.status, 'error');
    assert.match(failed.status_message, /no hay otra compatible con tu perfil/);
    assert.deepEqual(attempts, [manual.magnet, fallback.magnet, manual.magnet, manual.magnet]);
    assert.deepEqual(deleted, [manual.infoHash, manual.infoHash, manual.infoHash]);
  } finally {
    db.close();
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

test('Play abre la ficha con el servidor de Jellyfin y se cancela al salir de ella', () => {
  const itemId = '1'.repeat(32);
  const serverId = '2'.repeat(32);
  const targetHash = `#/details?id=${itemId}&serverId=${serverId}`;
  const location = { hash: '#/home' };
  const timers = new Map();
  let nextTimer = 0;
  let clicks = 0;
  const page = {
    offsetParent: {},
    querySelector: () => null,
    querySelectorAll: () => [{ offsetParent: {}, click: () => clicks++ }],
  };
  const window = { location, addEventListener() {} };
  const source = fs.readFileSync(new URL('../jellyfin-web/sebitv-ui.js', import.meta.url), 'utf8');
  runInNewContext(source.replace(/\}\)\(\);\s*$/, 'window.navigateToItem = navigateToJellyfinItem; })();'), {
    window,
    document: {
      readyState: 'loading',
      addEventListener() {},
      getElementById: () => null,
      querySelector: () => null,
      querySelectorAll: (selector) => selector.includes('.page.itemDetailPage') ? [page] : [],
    },
    CSS: { supports: () => false },
    ResizeObserver: class {},
    MutationObserver: class {},
    XMLHttpRequest: class {},
    localStorage: { getItem: () => JSON.stringify({ Servers: [{ Id: serverId, AccessToken: 'session' }] }) },
    URLSearchParams,
    setInterval(callback) {
      timers.set(++nextTimer, callback);
      return nextTimer;
    },
    clearInterval: (id) => timers.delete(id),
    setTimeout() {},
  });

  window.navigateToItem(itemId, { autoPlay: true });
  assert.equal(location.hash, targetHash);
  location.hash = '#/home';
  timers.get(nextTimer)();
  assert.equal(timers.size, 0);
  assert.equal(clicks, 0);

  location.hash = `${targetHash}&context=movies`;
  window.navigateToItem(itemId, { autoPlay: true });
  assert.equal(location.hash, `${targetHash}&context=movies`);
  timers.get(nextTimer)();
  assert.equal(timers.size, 0);
  assert.equal(clicks, 1);
});

test('Cambiar idioma conserva la pista elegida y el mismo estilo ASS de anime', () => {
  const item = '1'.repeat(32);
  const source = '2'.repeat(32);
  const track = (Index, Language, Codec) => ({
    Index, Language, Codec, Type: 'Subtitle', IsTextSubtitleStream: true, DeliveryMethod: 'External',
    DeliveryUrl: `/Videos/${item}/${source}/Subtitles/${Index}/0/Stream.${Codec}?ApiKey=session-token`,
  });
  const spanish = track(3, 'spa', 'ass');
  const english = track(4, 'eng', 'vtt');
  const graphical = { ...track(5, 'jpn', 'sup'), IsTextSubtitleStream: false };
  const regular = track(6, 'eng', 'ass');
  const burn = { ...track(7, 'eng', 'ass'), DeliveryMethod: 'Encode' };
  const media = { Path: '/anime/Episode.mkv', DefaultSubtitleStreamIndex: 4, MediaStreams: [spanish, english, graphical, burn] };
  const payload = { MediaSources: [media, { Path: '/series/Episode.mkv', MediaStreams: [regular] }] };
  assert.equal(stylePlaybackSubtitles(payload, (file) => file.startsWith('/anime/')), payload);
  assert.equal(media.DefaultSubtitleStreamIndex, 4);
  for (const [entry, index, language] of [[spanish, 3, 'spa'], [english, 4, 'eng']]) {
    assert.equal(entry.Index, index);
    assert.equal(entry.Language, language);
    assert.equal(entry.Codec, 'ass');
    assert.equal(entry.DeliveryUrl, `/api/styled-subtitles/${item}/${source}/${index}/0/Stream.ass?ApiKey=session-token`);
  }
  for (const entry of [graphical, burn, regular]) assert.match(entry.DeliveryUrl, /^\/Videos\//);

  const local = { Path: '/anime/Episode.mkv', MediaStreams: [track(3, 'spa', 'ass')] };
  stylePlaybackSubtitles({ MediaSources: [local] }, () => true, 'http://127.0.0.1:8099');
  assert.equal(local.MediaStreams[0].IsExternalUrl, true);
  assert.match(local.MediaStreams[0].DeliveryUrl, /^http:\/\/127\.0\.0\.1:8099\/api\/styled-subtitles\//);

  const browser = { Path: '/anime/Episode.mkv', MediaStreams: [track(3, 'spa', 'ass'), track(4, 'eng', 'vtt')] };
  stylePlaybackSubtitles({ MediaSources: [browser] }, () => true, '', true);
  assert.deepEqual(browser.MediaStreams.map(({ Index, Codec }) => [Index, Codec]), [[3, 'ass'], [4, 'vtt']]);
  assert.match(browser.MediaStreams[0].DeliveryUrl, /^\/api\/styled-subtitles\/.*\/Stream\.ass\?ApiKey=/);
  assert.match(browser.MediaStreams[1].DeliveryUrl, /^\/api\/styled-subtitles\/.*\/Stream\.vtt\?ApiKey=/);

  const generated = { ...track(0, 'spa', 'ass'), IsExternal: true, Path: '/anime/Episode.Estilo uniforme.es.default.ass' };
  const external = { ...track(1, 'spa', 'ass'), IsExternal: true, Title: 'Original' };
  const plain = { ...external, Codec: 'srt', DeliveryUrl: external.DeliveryUrl.replace('.ass', '.srt') };
  for (const [original, codec] of [[external, 'ass'], [plain, 'vtt']]) {
    const source = { Path: '/anime/Episode.mkv', MediaStreams: [{ ...original }, { ...generated }] };
    stylePlaybackSubtitles({ MediaSources: [source] }, () => true, '', true);
    assert.equal(source.MediaStreams[1].Codec, codec);
    assert.match(source.MediaStreams[1].DeliveryUrl, new RegExp('/0/0/Stream\\.' + codec + '\\?'));
  }

  const originalCue = (phrase) => `Dialogue: 1,0:00:01.25,0:00:03.40,Original,,0,0,0,,{\\fnScript\\fs50}${phrase}`;
  const [es, en] = ['Hola', 'Hello'].map((phrase) => uniformAnimeDialogue(originalCue(phrase)));
  assert.equal(es.split('\n').find((line) => line.startsWith('Style:')), en.split('\n').find((line) => line.startsWith('Style:')));
  assert.match(es, /0:00:01\.25,0:00:03\.40,Default,,0,0,0,,Hola/);
  assert.match(en, /0:00:01\.25,0:00:03\.40,Default,,0,0,0,,Hello/);
  assert.doesNotMatch(es + en, /Script\\fs50/);
  assert.deepEqual(animeSubtitleTrackEvents(originalCue('Hola\\NMundo')), [
    { StartPositionTicks: 12500000, EndPositionTicks: 34000000, Text: 'Hola\\NMundo' },
  ]);
});

test('El ASS personalizado conserva el karaoke, los carteles y las máscaras sobre el vídeo', () => {
  const style = 'Arial,48,&H00FFFFFF,&H000000FF,&H00000000,&H80000000,0,0,0,0,100,100,0,0,1,2,0,2,20,20,25,1';
  const karaoke = String.raw`Dialogue: 1,0:03:06.99,0:03:07.87,Romaji,,0,0,0,fx,{\an5\pos(564,68)\kf50\t(\blur3)}da`;
  const vector = String.raw`Dialogue: 0,0:07:04.16,0:07:05.63,Signs,,0,0,0,,{\pos(1533,1056)\p1\1a&H0E&}m 0 0 l 0 100 48 100 48 0`;
  const sign = String.raw`Dialogue: 1,0:07:04.16,0:07:05.63,Signs,,0,0,0,,{\pos(1506,898.5)\fad(151,0)}Fuga de gas`;
  const simpleKaraoke = String.raw`Dialogue: 0,0:03:06.99,0:03:07.87,Default,,0,0,0,,{\k12}mu{\K30}su`;
  const topDialogue = String.raw`Dialogue: 5,0:07:14.17,0:07:18.97,Default,NTP,0,0,0,,{\an8}Según informes`;
  const original = [
    '[Script Info]', 'PlayResX: 1920', 'PlayResY: 1080', '[V4+ Styles]',
    'Format: Name, Fontname, Fontsize, PrimaryColour, SecondaryColour, OutlineColour, BackColour, Bold, Italic, Underline, StrikeOut, ScaleX, ScaleY, Spacing, Angle, BorderStyle, Outline, Shadow, Alignment, MarginL, MarginR, MarginV, Encoding',
    'Style: Default,' + style, 'Style: Romaji,' + style, 'Style: Signs,' + style,
    '[Events]', 'Format: Layer, Start, End, Style, Name, MarginL, MarginR, MarginV, Effect, Text',
    String.raw`Dialogue: 5,0:07:04.16,0:07:05.66,Default,NTP,5,7,10,,{\fnComic Sans\fs60}En nuestra próxima historia, hoy`,
    String.raw`Dialogue: 0,0:03:06.65,0:03:09.07,Default,,0,0,0,,{\fad(150,150)}Siempre estuviste ahí`,
    karaoke, vector, sign, simpleKaraoke, topDialogue, '[Fonts]', 'fontname: original.ttf', '!!',
  ].join('\n');
  const styled = styleAnimeAss(original, { ...getPreferences(null).subtitleAppearance, size: 46, color: '#ffdd88' });
  const lines = styled.split('\n');
  for (const line of [karaoke, vector, sign, 'PlayResX: 1920', 'PlayResY: 1080', 'fontname: original.ttf']) {
    assert.ok(lines.includes(line), line);
  }
  assert.match(styled, /^Style: SebiTV Dialogue,Liberation Sans,144,&H0088DDFF/m);
  assert.ok(lines.includes('Dialogue: 5,0:07:04.16,0:07:05.66,SebiTV Dialogue,NTP,0,0,0,,En nuestra próxima historia, hoy'));
  assert.ok(lines.includes('Dialogue: 0,0:03:06.65,0:03:09.07,SebiTV Dialogue,,0,0,0,,Siempre estuviste ahí'));
  assert.ok(lines.includes(simpleKaraoke.replace(String.raw`{\k12}`, String.raw`{\an8}{\k12}`)));
  assert.ok(lines.includes(String.raw`Dialogue: 5,0:07:14.17,0:07:18.97,SebiTV Dialogue,NTP,0,0,0,,{\an8}Según informes`));
});

test('El modo original excluye el ASS generado y conserva la pista y el estilo del vídeo', () => {
  const generated = { Index: 0, Type: 'Subtitle', Codec: 'ass', Language: 'spa', IsExternal: true,
    Path: '/anime/Episode.Estilo uniforme.es.default.ass' };
  const original = { Index: 1, Type: 'Subtitle', Codec: 'ass', Language: 'spa', IsExternal: true,
    Path: '/anime/Episode.Original.es.ass', Title: 'Original', DeliveryUrl: '/Videos/Original/Stream.ass' };
  const video = { Index: 2, Type: 'Video' };
  const signs = { Index: 3, Type: 'Subtitle', Codec: 'ass', Language: 'spa', Title: 'S&S', IsDefault: true };
  const english = { Index: 4, Type: 'Subtitle', Codec: 'ass', Language: 'eng', DeliveryUrl: '/Videos/English/Stream.ass' };
  const dialogue = { Index: 5, Type: 'Subtitle', Codec: 'ass', Language: 'spa', Title: 'Dialog' };
  const media = { Path: '/anime/Episode.mkv', DefaultSubtitleStreamIndex: 0, DefaultSecondarySubtitleStreamIndex: 1,
    MediaStreams: [generated, original, video, signs, english, dialogue] };
  const uncoupled = { ...media, DefaultSubtitleStreamIndex: -1, DefaultSecondarySubtitleStreamIndex: -1 };
  const embedded = { ...media, DefaultSecondarySubtitleStreamIndex: 4, MediaStreams: [generated, video, signs, english, dialogue] };
  const regular = { ...media, Path: '/series/Episode.mkv' };
  const untouched = structuredClone(regular);
  const payload = { MediaSources: [media, uncoupled, embedded, regular] };
  assert.equal(originalPlaybackSubtitles(payload, (file) => file.startsWith('/anime/')), payload);
  assert.equal(media.DefaultSubtitleStreamIndex, original.Index);
  assert.equal(media.DefaultSecondarySubtitleStreamIndex, -1);
  assert.deepEqual(media.MediaStreams, [{ Index: 0, Type: 'Data' }, original, video, signs, english, dialogue]);
  assert.equal(uncoupled.DefaultSubtitleStreamIndex, -1);
  assert.equal(embedded.DefaultSubtitleStreamIndex, dialogue.Index);
  assert.equal(embedded.DefaultSecondarySubtitleStreamIndex, english.Index);
  assert.deepEqual(regular, untouched);
});

test('Elegir el original es personal y conserva los ajustes de estilo guardados', () => {
  const settings = new Map([['languagePreferences:one', JSON.stringify({ subtitleAppearance: { size: 32 } })]]);
  const db = { getSetting: (key) => settings.get(key), setSetting: (key, value) => settings.set(key, value) };
  assert.equal(getPreferences(db, 'one').subtitleMode, 'custom');
  savePreferences(db, { subtitleMode: 'original' }, 'one');
  assert.equal(getPreferences(db, 'one').subtitleMode, 'original');
  assert.equal(getPreferences(db, 'two').subtitleMode, 'custom');
  savePreferences(db, { subtitleMode: 'custom' }, 'one');
  assert.equal(getPreferences(db, 'one').subtitleAppearance.size, 32);
});

test('La traducción de subtítulos abandona todos los lotes tras un HTTP 429', async () => {
  const srt = [
    '1\n00:00:01,000 --> 00:00:02,000\nWhere are you going?',
    '2\n00:00:04,000 --> 00:00:06,000\nWait here!',
  ].join('\n\n');
  let requests = 0;
  const translated = await translateSrtToSpanish(srt, {
    maxChunkChars: 20,
    delayMs: 0,
    fetchImpl: async () => {
      requests++;
      return new Response(null, { status: 429 });
    },
  });
  assert.equal(translated, null);
  assert.equal(requests, 1);
});

test('Las pistas S&S de anime no cuentan como subtítulos de diálogo', () => {
  const streams = [
    { codec_type: 'video' },
    { codec_type: 'audio', tags: { language: 'jpn' } },
    { codec_type: 'subtitle', tags: { language: 'spa', title: 'S&S' } },
    { codec_type: 'subtitle', tags: { language: 'eng', title: 'Dialog - ENG' } },
  ];
  assert.equal(evaluateMediaStreams(streams, { isAnime: true }).needsExternalSub, true);
});

test('Un anime con opción en castellano puede evitar la traducción externa', () => {
  const context = {
    isAnime: true,
    mediaType: 'tv',
    acceptedTitles: ['Fate Stay Night Unlimited Blade Works'],
    episodeNumber: 1,
    allowExternalSubFallback: true,
    matchedByImdb: true,
  };
  const candidates = [
    { title: '[Tenrai-Sensei] Fate Stay Night Unlimited Blade Works S01E01 [1080p][Dual Audio] ⚙️ NyaaSi', seeders: 238 },
    { title: '[G] Fate Stay Night Unlimited Blade Works S01E01 [1080p][ESP] ⚙️ NyaaSi', seeders: 3 },
  ];
  const ranked = scoreAndFilterCandidates(candidates, context);
  assert.equal(ranked.find((candidate) => candidate.title.startsWith('[G]'))?.usedExternalSubFallback, false);
  assert.equal(ranked.find((candidate) => candidate.title.startsWith('[Tenrai-Sensei]'))?.usedExternalSubFallback, true);
});

test('Un subtítulo local se aplica solo al episodio exacto', async (t) => {
  const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'sebitv-local-subs-'));
  t.after(() => fs.rmSync(dataDir, { recursive: true, force: true }));
  const source = path.join(dataDir, 'subtitles', '61415', 'S01E03.es.srt');
  fs.mkdirSync(path.dirname(source), { recursive: true });
  fs.writeFileSync(source, '1\n00:00:01,000 --> 00:00:02,000\nHola');
  const opts = {
    dataDir,
    tmdbId: 61415,
    seasonNumber: 1,
    destVideoPath: path.join(dataDir, 'library', 'episode.mkv'),
    fetchImpl: async () => assert.fail('El subtítulo está localizado en disco'),
  };
  const subtitle = await fetchExternalSpanishSubtitle({ ...opts, episodeNumber: 3 });
  assert.equal(subtitle, path.join(dataDir, 'library', 'episode.es.default.srt'));
  assert.equal(fs.readFileSync(subtitle, 'utf8'), fs.readFileSync(source, 'utf8'));
  assert.equal(await fetchExternalSpanishSubtitle({ ...opts, episodeNumber: 1 }), null);
});

test('Anime publica un ASS uniforme para subtítulos de texto y conserva la pista original', async (t) => {
  if (spawnSync('ffmpeg', ['-version']).status !== 0 || spawnSync('ffprobe', ['-version']).status !== 0) {
    t.skip('Requiere FFmpeg y ffprobe');
    return;
  }
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'sebitv-uniform-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const input = path.join(dir, 'styled.ass');
  const ass = `[Script Info]
ScriptType: v4.00+
PlayResX: 1280
PlayResY: 720
[V4+ Styles]
Format: Name, Fontname, Fontsize, PrimaryColour, SecondaryColour, OutlineColour, BackColour, Bold, Italic, Underline, StrikeOut, ScaleX, ScaleY, Spacing, Angle, BorderStyle, Outline, Shadow, Alignment, MarginL, MarginR, MarginV, Encoding
Style: Fansub,FancyFont,70,&H0000FFFF,&H000000FF,&H00000000,&H00000000,1,1,0,0,100,100,0,0,1,3,2,8,20,20,20,1
[Events]
Format: Layer, Start, End, Style, Name, MarginL, MarginR, MarginV, Effect, Text
Dialogue: 1,0:00:00.25,0:00:01.75,Fansub,,5,5,5,,{\\pos(20,50)\\fs70\\c&H00FF00&}Hola, ¿qué tal?\\NSegunda línea
Dialogue: 2,0:00:00.60,0:00:01.25,Fansub,,0,0,0,,{\\p1}m 0 0 l 20 20{\\p0}
`;
  fs.writeFileSync(input, ass);
  const video = path.join(dir, 'Episodio.mkv');
  execFileSync('ffmpeg', [
    '-v', 'error', '-f', 'lavfi', '-i', 'color=gray:s=320x180:d=2', '-i', input,
    '-c:v', 'mpeg4', '-c:s', 'copy', '-metadata:s:s:0', 'language=spa', '-disposition:s:0', 'default', video,
  ]);
  const styled = await ensureUniformAnimeSubtitles(video);
  assert.equal(styled, path.join(dir, 'Episodio.Estilo uniforme.es.default.ass'));
  const actual = fs.readFileSync(styled, 'utf8');
  assert.match(actual, /Style: Default,Arial,23,&H00FFFFFF/);
  assert.ok(actual.includes('Dialogue: 0,0:00:00.25,0:00:01.75,Default,,0,0,0,,Hola, ¿qué tal?\\NSegunda línea'));
  assert.doesNotMatch(actual, /FancyFont|\\pos|\\fs70|m 0 0 l 20 20/);
  assert.match(execFileSync('ffmpeg', ['-v', 'error', '-i', video, '-map', '0:s:0', '-c:s', 'copy', '-f', 'ass', 'pipe:1'], { encoding: 'utf8' }), /FancyFont/);
  assert.equal(await ensureUniformAnimeSubtitles(video), styled);

  const externalVideo = path.join(dir, 'Otro.mkv');
  fs.copyFileSync(video, externalVideo);
  const external = path.join(dir, 'Otro.es.default.srt');
  const srt = '1\n00:00:00,250 --> 00:00:01,750\n¡Subtítulo externo!\n';
  fs.writeFileSync(external, srt);
  const styledExternal = await ensureUniformAnimeSubtitles(externalVideo);
  assert.match(fs.readFileSync(styledExternal, 'utf8'), /¡Subtítulo externo!/);
  assert.equal(fs.readFileSync(path.join(dir, 'Otro.Original.es.srt'), 'utf8'), srt);
  assert.equal(fs.existsSync(external), false);

  const graphical = [{ codec_type: 'subtitle', codec_name: 'hdmv_pgs_subtitle', disposition: { default: 1 } }];
  assert.equal(await ensureUniformAnimeSubtitles(path.join(dir, 'PGS.mkv'), { streams: graphical, trackNumber: 1 }), null);
});

test('Parser de ext.to y Nyaa extraen filas, tamaños, semillas e IDs correctamente', () => {
  const sampleExtHtml = `
    <table>
      <tbody>
        <tr>
          <td class="text-left">
            <div class="torrent-title-line">
              <a class="torrent-title-link" href="/juego-de-tronos-s01e01-castellano-1080p-149283/">Juego de Tronos S01E01 [Castellano] [1080p]</a>
              <div class="btn-blocks float-right">
                <a href="javascript:void(0);" class="dwn-btn search-magnet-btn" data-id="149283"></a>
              </div>
            </div>
          </td>
          <td class="nowrap-td hide-on-mob"><span>2.50 GB</span></td>
          <td class="hide-on-mob"><span>1</span></td>
          <td class="nowrap-td hide-on-mob"><span title="10 May 2026">2 weeks ago</span></td>
          <td class="hide-on-mob"><span class="text-success">48</span></td>
          <td class="hide-on-mob"><span class="text-danger">5</span></td>
          <td class="hide-on-mob"><a href="/juego-de-tronos-s01e01-castellano-1080p-149283/#technical"></a></td>
        </tr>
      </tbody>
    </table>
  `;

  const parsedExt = parseExtSearchHtml(sampleExtHtml, 'https://ext.to');
  assert.equal(parsedExt.length, 1);
  assert.equal(parsedExt[0].extId, '149283');
  assert.equal(parsedExt[0].seeders, 48);
  assert.equal(parsedExt[0].filesCount, 1);
  assert.ok(parsedExt[0].sizeBytes > 2_000_000_000);

  const sampleNyaaXml = `
    <rss xmlns:nyaa="https://nyaa.si/xmlns/nyaa">
      <channel>
        <item>
          <title>[Erai-raws] Sousou no Frieren - 01 [1080p][Multiple Subtitle].mkv</title>
          <link>https://nyaa.si/download/12345.torrent</link>
          <guid>https://nyaa.si/view/12345</guid>
          <nyaa:seeders>620</nyaa:seeders>
          <nyaa:leechers>14</nyaa:leechers>
          <nyaa:infoHash>0123456789abcdef0123456789abcdef01234567</nyaa:infoHash>
          <nyaa:size>1.4 GiB</nyaa:size>
        </item>
      </channel>
    </rss>
  `;

  const parsedNyaa = parseNyaaRssXml(sampleNyaaXml);
  assert.equal(parsedNyaa.length, 1);
  assert.equal(parsedNyaa[0].seeders, 620);
  assert.ok(parsedNyaa[0].magnet.startsWith('magnet:?xt=urn:btih:0123456789abcdef0123456789abcdef01234567'));
});

test('Filtro de idiomas: Anime exige MultiSub/Español y Series comerciales exigen Castellano (rechazando Latino y VOSE)', () => {
  const animeCandidates = [
    { title: '[SubsPlease] Sousou no Frieren - 05 (1080p).mkv', seeders: 900, sizeBytes: 1.4e9 },
    { title: '[Erai-raws] Sousou no Frieren - 05 [1080p][Multiple Subtitle].mkv', seeders: 650, sizeBytes: 1.4e9 },
    { title: 'Frieren - S01E05 [English Dub Only] [1080p].mkv', seeders: 400, sizeBytes: 1.2e9 },
  ];

  const rankedAnime = scoreAndFilterCandidates(animeCandidates, {
    isAnime: true,
    mediaType: 'tv',
    acceptedTitles: ['Sousou no Frieren', 'Frieren'],
    seasonNumber: 1,
    episodeNumber: 5,
    allowExternalSubFallback: false,
  });

  assert.equal(rankedAnime.length, 1);
  assert.match(rankedAnime[0].title, /Erai-raws/);

  const seriesCandidates = [
    { title: 'Game of Thrones S01E01 1080p BluRay x265-ENG', seeders: 500, sizeBytes: 2e9 },
    { title: 'Juego de Tronos S01E01 Audio Latino 1080p', seeders: 300, sizeBytes: 2e9 },
    { title: 'Juego de Tronos S01E01 VOSE Sub Esp 1080p', seeders: 200, sizeBytes: 2e9 },
    { title: 'Juego de Tronos - Temporada 1 Cap.101 [Castellano] [1080p]', seeders: 45, sizeBytes: 2.1e9 },
  ];

  const rankedSeries = scoreAndFilterCandidates(seriesCandidates, {
    isAnime: false,
    mediaType: 'tv',
    acceptedTitles: ['Juego de Tronos', 'Game of Thrones'],
    seasonNumber: 1,
    episodeNumber: 1,
  });

  assert.equal(rankedSeries.length, 1);
  assert.match(rankedSeries[0].title, /Castellano/);
});

test('Selección de archivo individual dentro de Pack de Temporada ignora samples/openings y elige el capítulo exacto', () => {
  const packFiles = [
    { index: 0, name: 'Frieren S01/NCOP1.mkv', size: 90_000_000 },
    { index: 1, name: 'Frieren S01/[Erai-raws] Sousou no Frieren - 01 [1080p].mkv', size: 1_400_000_000 },
    { index: 2, name: 'Frieren S01/[Erai-raws] Sousou no Frieren - 05 [1080p].mkv', size: 1_420_000_000 },
    { index: 3, name: 'Frieren S01/Sample - 05.mkv', size: 20_000_000 },
  ];

  const chosen = selectEpisodeFileFromTorrent(packFiles, {
    seasonNumber: 1,
    episodeNumber: 5,
    absNumber: 5,
    isAnime: true,
  });
  assert.ok(chosen);
  assert.equal(chosen.index, 2);
});

test('Validador ffprobe (evaluateMediaStreams) prioriza Castellano > Latino en Anime y exige Audio Castellano sin subs en Series', () => {
  // 1. MKV de Crunchyroll / Erai-raws con Japonés + Inglés y ambos subtítulos españoles (Latino y España)
  const eraiStreams = [
    { codec_type: 'video' },
    { codec_type: 'audio', tags: { language: 'eng', title: 'English' } },
    { codec_type: 'audio', tags: { language: 'jpn', title: 'Japanese' } },
    { codec_type: 'subtitle', tags: { language: 'eng', title: 'English' } },
    { codec_type: 'subtitle', tags: { language: 'spa', title: 'Spanish (Latin America)' } },
    { codec_type: 'subtitle', tags: { language: 'spa', title: 'Spanish' } },
  ];

  const animeEval = evaluateMediaStreams(eraiStreams, { isAnime: true });
  assert.equal(animeEval.valid, true);
  assert.equal(animeEval.subKind, 'es-ES');
  assert.equal(animeEval.preferredAudioTrackNumber, 2); // Japonés
  assert.equal(animeEval.preferredSubTrackNumber, 3); // Español de España (no Latin America)

  // 2. Anime que solo tiene Español Latino -> válido como segundo fallback
  const latinoFallbackEval = evaluateMediaStreams(eraiStreams.slice(0, 5), { isAnime: true });
  assert.equal(latinoFallbackEval.valid, true);
  assert.equal(latinoFallbackEval.subKind, 'es-419');
  assert.equal(latinoFallbackEval.preferredSubTrackNumber, 2);

  // 3. Anime solo con subtítulo en inglés -> inválido ("no me sirve")
  const engOnlyAnimeEval = evaluateMediaStreams(eraiStreams.slice(0, 4), { isAnime: true });
  assert.equal(engOnlyAnimeEval.valid, false);

  // 4. Película comercial Dual (Inglés + Castellano + Subtítulos) -> activa Castellano y apaga subtítulos
  const movieDualStreams = [
    { codec_type: 'video' },
    { codec_type: 'audio', tags: { language: 'eng', title: 'English TrueHD' } },
    { codec_type: 'audio', tags: { language: 'spa', title: 'Castellano AC3' } },
    { codec_type: 'subtitle', tags: { language: 'spa', title: 'Completos Castellano' } },
  ];
  const movieEval = evaluateMediaStreams(movieDualStreams, { isAnime: false });
  assert.equal(movieEval.valid, true);
  assert.equal(movieEval.preferredAudioTrackNumber, 2);
  assert.equal(movieEval.disableAllFullSubs, true);

  // 5. Película solo en Español Latino -> rechazada para cine comercial
  const movieLatinoOnly = [
    { codec_type: 'video' },
    { codec_type: 'audio', tags: { language: 'spa', title: 'Español Latino' } },
  ];
  assert.equal(evaluateMediaStreams(movieLatinoOnly, { isAnime: false }).valid, false);

  // 6. Rip español Dual (MejorTorrent/Wolfmax) donde la pista Castellano viene como 'und' junto a 'eng' -> aceptada como pista 1 y marca repairAudioLang='spa'
  const spanishUntaggedDual = [
    { codec_type: 'video' },
    { codec_type: 'audio', tags: { language: 'und', title: 'AC3 5.1' } },
    { codec_type: 'audio', tags: { language: 'eng', title: 'English' } },
  ];
  const untaggedEval = evaluateMediaStreams(spanishUntaggedDual, { isAnime: false });
  assert.equal(untaggedEval.valid, true);
  assert.equal(untaggedEval.preferredAudioTrackNumber, 1);
  assert.equal(untaggedEval.repairAudioLang, 'spa');

  // 7. Anime MKV antiguo (Erai-raws Shingeki S2) con subtítulos sin código ISO ('') pero title 'Español (España)' -> repara language='spa'
  const untaggedSubAnime = [
    { codec_type: 'video' },
    { codec_type: 'audio', tags: { language: 'jpn', title: '' } },
    { codec_type: 'subtitle', tags: { language: '', title: 'English' } },
    { codec_type: 'subtitle', tags: { language: '', title: 'Español (España)' } },
    { codec_type: 'subtitle', tags: { language: '', title: 'Português (Brasil)' } },
  ];
  const untaggedSubEval = evaluateMediaStreams(untaggedSubAnime, { isAnime: true });
  assert.equal(untaggedSubEval.valid, true);
  assert.equal(untaggedSubEval.preferredSubTrackNumber, 2);
  assert.equal(untaggedSubEval.repairSubLang, 'spa');

  // 8. v1.6.12 (Spy x Family Erai-raws): anime con 1 pista de audio sin código ISO ('') y subtítulos múltiples -> repara audio como 'jpn', NUNCA como 'spa'
  const untaggedAudAnime = [
    { codec_type: 'video' },
    { codec_type: 'audio', tags: { language: '', title: '' } },
    { codec_type: 'subtitle', tags: { language: 'spa', title: 'Spanish' } },
    { codec_type: 'subtitle', tags: { language: 'eng', title: 'English' } },
  ];
  const untaggedAudEval = evaluateMediaStreams(untaggedAudAnime, { isAnime: true });
  assert.equal(untaggedAudEval.valid, true);
  assert.equal(untaggedAudEval.repairAudioLang, 'jpn');
});

test('Ventana deslizante [N-1, N, N+1]: en el Cap 5 pre-descarga el 6, conserva el 4 y desinstala 1, 2 y 3 (respetando fijados)', () => {
  const episodes = [
    { id: 1, season_number: 1, episode_number: 1, status: 'available', pinned: 0 },
    { id: 2, season_number: 1, episode_number: 2, status: 'available', pinned: 1 }, // Fijado manualmente
    { id: 3, season_number: 1, episode_number: 3, status: 'available', pinned: 0 },
    { id: 4, season_number: 1, episode_number: 4, status: 'available', pinned: 0 },
    { id: 5, season_number: 1, episode_number: 5, status: 'available', pinned: 0 }, // Viendo ahora (Cap 5)
    { id: 6, season_number: 1, episode_number: 6, status: 'missing', pinned: 0 },
    { id: 7, season_number: 1, episode_number: 7, status: 'missing', pinned: 0 },
  ];

  const { prefetch, prune, keepIds } = computeSlidingWindowActions(episodes, 5, {
    behind: 1,
    ahead: 1,
    isPinnedFn: (e) => Boolean(e.pinned),
  });

  // Debe pre-descargar exclusivamente el Cap 6 (+1)
  assert.deepEqual(
    prefetch.map((e) => e.id),
    [6]
  );
  // Ventana conservada: [4, 5, 6]
  assert.deepEqual([...keepIds], [4, 5, 6]);
  // Del 3 hacia atrás: borra 1 y 3, pero respeta el 2 porque está fijado
  assert.deepEqual(
    prune.map((e) => e.id),
    [1, 3]
  );
});

test('Servidor API y SQLite arrancan y guardan ajustes dinámicos correctamente', async () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'sebitv-test-'));
  process.env.DATA_DIR = path.join(tmpDir, 'config');
  process.env.MEDIA_ROOT = path.join(tmpDir, 'library');
  process.env.DOWNLOADS_ROOT = path.join(tmpDir, 'downloads');

  const { server, db, engine } = createSebiApp();
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  const addr = server.address();
  const baseUrl = `http://127.0.0.1:${addr.port}`;

  try {
    const saveRes = await fetch(`${baseUrl}/api/settings`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ windowBehind: 1, windowAhead: 1, extBaseUrl: 'https://ext.to' }),
    });
    assert.equal(saveRes.status, 200);

    const healthRes = await fetch(`${baseUrl}/api/health`);
    assert.equal(healthRes.status, 200);
    const health = await healthRes.json();
    assert.equal(health.ok, true);
    assert.equal(health.windowBehind, 1);
    assert.equal(health.windowAhead, 1);

    // Verificar registro completo de eventos de UI y lectura por API / raw
    const logUiRes = await fetch(`${baseUrl}/api/logs/ui`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        level: 'INFO',
        action: 'ui.click_download_episode',
        message: 'Pulsó Descargar en "Naruto" Temporada 2 Capítulo 8',
        context: { tmdbId: 46260, seasonNumber: 2, episodeNumber: 8 },
      }),
    });
    assert.equal(logUiRes.status, 200);

    const logsRes = await fetch(`${baseUrl}/api/logs?limit=10`);
    const logsData = await logsRes.json();
    assert.ok(logsData.logs.some((l) => l.action === 'ui.click_download_episode'));

    const rawRes = await fetch(`${baseUrl}/api/logs/raw?lines=20`);
    const rawText = await rawRes.text();
    assert.match(rawText, /Temporada 2 Capítulo 8/);
    assert.match(rawText, /\[USER\]/);

    // Verificar guardado y lectura de perfiles separados de idioma y calidad de vídeo (Anime vs Series/Películas)
    const prefSaveRes = await fetch(`${baseUrl}/api/preferences`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        anime: {
          audioPrimary: 'ja',
          audioSecondary: 'es-ES',
          subPrimary: 'es-ES',
          subSecondary: 'es-419',
          videoQuality: '720p',
          allowQualityFallback: true,
        },
        regular: {
          audioPrimary: 'es-ES',
          audioSecondary: 'none',
          subPrimary: 'off',
          videoQuality: 'best',
          allowQualityFallback: false,
        },
      }),
    });
    assert.equal(prefSaveRes.status, 200);
    const prefGet = await (await fetch(`${baseUrl}/api/preferences`)).json();
    assert.equal(prefGet.preferences.anime.audioPrimary, 'ja');
    assert.equal(prefGet.preferences.anime.videoQuality, '720p');
    assert.equal(prefGet.preferences.regular.subPrimary, 'off');
    assert.equal(prefGet.preferences.regular.videoQuality, 'best');
    assert.equal(prefGet.preferences.regular.allowQualityFallback, false);
  } finally {
    engine.stop();
    await new Promise((resolve) => server.close(resolve));
    db.close();
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

test('Desambiguación de sagas (Dragon Ball Z != DAIMA/Kai), soporte 3 dígitos/rangos y modo Lupa Multi-Idioma', () => {
  const dbzPool = [
    { title: '[Z-A] Dragon Ball DAIMA - 01 [WEB] [1080p] [Sub. Español]', seeders: 10, sizeBytes: 1e9 },
    { title: 'Dragon Ball Z Kai S01E01 [MultiSub] [1080p]', seeders: 50, sizeBytes: 1e9 },
    { title: 'Dragon Ball Z 001 Remaster [V4 CC] (BDRip 1080p x265 Multi) - Ryujin', seeders: 186, sizeBytes: 2.5e9 },
  ];

  // En descarga normal: bloquea DAIMA y Kai, y acepta DBZ 001 Multi
  const normalFiltered = scoreAndFilterCandidates(dbzPool, {
    isAnime: true,
    mediaType: 'tv',
    acceptedTitles: ['Dragon Ball Z', 'Bola de Dragón Z', 'Dragón Z'],
    seasonNumber: 1,
    episodeNumber: 1,
    absNumber: 1,
    allLanguages: false,
  });
  assert.equal(normalFiltered.length, 1);
  assert.match(normalFiltered[0].title, /Dragon Ball Z 001 Remaster/);

  // Doraemon clásico doblado al Castellano (rango Cap.101_113) es aceptado gracias a audioSecondary: 'es-ES'
  const doraPool = [
    {
      title: 'Doraemon - Temporada 1 [HDTV][S01E01-S01E13][[Cap.101_113]][Castellano]',
      seeders: 3,
      sizeBytes: 550e6,
    },
    { title: 'Doraemon (1979) - 01 [English Sub]', seeders: 18, sizeBytes: 300e6 },
  ];

  const doraAuto = scoreAndFilterCandidates(doraPool, {
    isAnime: true,
    mediaType: 'tv',
    acceptedTitles: ['Doraemon (1979)', 'Doraemon'],
    seasonNumber: 1,
    episodeNumber: 1,
    allLanguages: false,
  });
  assert.equal(doraAuto.length, 1);
  assert.match(doraAuto[0].title, /Castellano/);

  // En modo Lupa Multi-Idioma (allLanguages: true): devuelve AMBOS idiomas etiquetados para que el usuario elija
  const doraLupa = scoreAndFilterCandidates(doraPool, {
    isAnime: true,
    mediaType: 'tv',
    acceptedTitles: ['Doraemon (1979)', 'Doraemon'],
    seasonNumber: 1,
    episodeNumber: 1,
    allLanguages: true,
  });
  assert.equal(doraLupa.length, 2);
  assert.ok(doraLupa.some((c) => c.languageBadges.some((b) => b.includes('Inglés'))));
});

test('Series AMZN/NF (ej. Fallout / ESDLA): descarta falsos positivos MultiSub de 26 banderas, Dual.YG Latino y enlaces erróneos', () => {
  const falloutPool = [
    {
      source: 'imdb:ThePirateBay',
      matchedExactImdbEpisode: true,
      title:
        'Torrentio 1080p — Fallout S01E01 The End 1080p AMZN WEB-DL DDP5 1 Atmos H 264-FLUX | 👤 78 💾 4.64 GB ⚙️ ThePirateBay | 🇬🇧 / 🇯🇵 / 🇷🇺 / 🇮🇹 / 🇵🇹 / 🇪🇸 / 🇰🇷 / 🇨🇳 / 🇫🇷 / 🇩🇪',
      seeders: 78,
      sizeBytes: 4.64e9,
    },
    {
      source: 'imdb:ThePirateBay',
      matchedExactImdbEpisode: true,
      title:
        'Torrentio 1080p — Fallout.2024.S01.COMPLETE.1080p.AMZN.WEB-DL.h264.Dual.YG⭐ | Fallout.S01E01.The.End.mkv | 👤 19 💾 1.7 GB ⚙️ ThePirateBay | Dual Audio / 🇪🇸',
      seeders: 19,
      sizeBytes: 1.7e9,
    },
    {
      source: 'imdb:1337x',
      matchedExactImdbEpisode: true,
      title:
        'Torrentio 1080p — Il.Rimpatriato.S01E01-10.DLMux.1080p.ITA.SPA.SUBS | Il Rimpatriato S01E01.mkv | 👤 5 💾 1.7 GB ⚙️ 1337x | 🇮🇹 / 🇪🇸',
      seeders: 5,
      sizeBytes: 1.7e9,
    },
    {
      source: 'imdb:Wolfmax4k',
      matchedExactImdbEpisode: true,
      title: 'Torrentio 1080p — Fallout [HDTV 1080p][Cap.101] | 👤 3 💾 5.01 GB ⚙️ Wolfmax4k | 🇪🇸',
      seeders: 3,
      sizeBytes: 5.01e9,
    },
  ];

  const ranked = scoreAndFilterCandidates(falloutPool, {
    isAnime: false,
    mediaType: 'tv',
    acceptedTitles: ['Fallout'],
    seasonNumber: 1,
    episodeNumber: 1,
    allLanguages: false,
  });

  // Solo Wolfmax4k (Castellano real) pasa: FLUX (26 subs), Dual.YG (Latino) e Il Rimpatriato (otra serie) quedan descartados antes de descargar
  assert.equal(ranked.length, 1);
  assert.match(ranked[0].source, /Wolfmax4k/);

  // Y las siglas españolas como "ESDLA" en MejorTorrent siguen pasando aunque abreviadas
  const esdlaPool = [
    {
      source: 'imdb:MejorTorrent',
      matchedExactImdbEpisode: true,
      title:
        'Torrentio 720p — ESDLA Los Anillos De Poder - Temporada 1 [HDTV 720p][Cap.101][AC3 5.1 Castellano] | 👤 22 💾 2.5 GB ⚙️ MejorTorrent | 🇪🇸',
      seeders: 22,
      sizeBytes: 2.5e9,
    },
  ];
  const rankedEsdla = scoreAndFilterCandidates(esdlaPool, {
    isAnime: false,
    mediaType: 'tv',
    acceptedTitles: ['El Señor de los Anillos: Los Anillos de Poder', 'The Lord of the Rings: The Rings of Power'],
    seasonNumber: 1,
    episodeNumber: 1,
    allLanguages: false,
  });
  assert.equal(rankedEsdla.length, 1);
});

test('v1.5.0: Anime multitemporada (S01 vs Final Season/Vigilantes/4th Season), OVAs S00, Películas de saga y MultiAudio SGF', () => {
  // 1. Torrentio con 👤 0 mantiene 0 semillas (no se convierte artificialmente en 1)
  const zeroSeedParsed = parseTorrentioStreams([
    {
      infoHash: '1111111111111111111111111111111111111111',
      name: 'Torrentio HDTV',
      title: 'Black.Mirror.3x04.HDTV.avi\n👤 0 💾 700 MB ⚙️ MejorTorrent | 🇪🇸',
    },
  ]);
  assert.equal(zeroSeedParsed[0].seeders, 0);

  // 2. My Hero Academia S01E06 NO debe confundirse con "Final Season - 06", "2nd Season - 06" ni "Vigilantes"
  const mhaS1Pool = [
    { title: '[Erai-raws] Boku no Hero Academia Final Season - 06 [1080p][MultiSub]', seeders: 45, sizeBytes: 1.3e9 },
    { title: '[Erai-raws] Boku no Hero Academia 2nd Season - 06 [1080p][MultiSub]', seeders: 30, sizeBytes: 1.3e9 },
    { title: '[Erai-raws] Vigilante: Boku no Hero Academia Illegals - 06 [1080p][MultiSub]', seeders: 35, sizeBytes: 1.3e9 },
    { title: '[Erai-raws] Boku no Hero Academia - 06 [1080p][Multiple Subtitle].mkv', seeders: 20, sizeBytes: 1.3e9 },
  ];
  const mhaS1Ranked = scoreAndFilterCandidates(mhaS1Pool, {
    isAnime: true,
    mediaType: 'tv',
    acceptedTitles: ['My Hero Academia', 'Boku no Hero Academia'],
    seasonNumber: 1,
    episodeNumber: 6,
    absNumber: 6,
    totalRegularSeasons: 8,
  });
  assert.equal(mhaS1Ranked.length, 1);
  assert.equal(mhaS1Ranked[0].title, '[Erai-raws] Boku no Hero Academia - 06 [1080p][Multiple Subtitle].mkv');

  // 3. Temporada 4 Cap 10 (abs 73): rechaza "- 10" sin temporada, acepta "4th Season - 10"
  const mhaS4Pool = [
    { title: '[Erai-raws] Boku no Hero Academia - 10 [1080p][MultiSub]', seeders: 25, sizeBytes: 1.3e9 },
    { title: '[Erai-raws] Boku no Hero Academia 4th Season - 10 [1080p][MultiSub]', seeders: 15, sizeBytes: 1.3e9 },
  ];
  const mhaS4Ranked = scoreAndFilterCandidates(mhaS4Pool, {
    isAnime: true,
    mediaType: 'tv',
    acceptedTitles: ['My Hero Academia', 'Boku no Hero Academia'],
    seasonNumber: 4,
    episodeNumber: 10,
    absNumber: 73,
    totalRegularSeasons: 8,
  });
  assert.equal(mhaS4Ranked.length, 1);
  assert.match(mhaS4Ranked[0].title, /4th Season - 10/);

  // 4. OVA S00E01: rechaza "Final Season - 01" y acepta OVA real
  const mhaOvaPool = [
    { title: '[Erai-raws] Boku no Hero Academia Final Season - 01 [1080p][MultiSub]', seeders: 50, sizeBytes: 1.3e9 },
    { title: '[Subs] Boku no Hero Academia OVA 01 - Save! Rescue Training! [1080p][MultiSub]', seeders: 12, sizeBytes: 800e6 },
  ];
  const mhaOvaRanked = scoreAndFilterCandidates(mhaOvaPool, {
    isAnime: true,
    mediaType: 'tv',
    acceptedTitles: ['My Hero Academia', 'Boku no Hero Academia'],
    seasonNumber: 0,
    episodeNumber: 1,
    totalRegularSeasons: 8,
    episodeTitle: 'Save! Rescue Training!',
  });
  assert.equal(mhaOvaRanked.length, 1);
  assert.match(mhaOvaRanked[0].title, /OVA 01/);

  // 5. Películas de saga y comerciales: bloquea mezcla entre películas ("You're Next" en "Dos héroes") y episodios sueltos ("Hierro 08.mp4" en "Iron Man")
  const mhaMovie1Pool = [
    { title: "[Erai-raws] Boku no Hero Academia - You're Next - Movie [1080p][MultiSub]", seeders: 40, sizeBytes: 2e9 },
    { title: '[Erai-raws] My Hero Academia - Two Heroes [1080p][MultiSub]', seeders: 18, sizeBytes: 2.4e9 },
  ];
  const mhaMovie1Ranked = scoreAndFilterCandidates(mhaMovie1Pool, {
    isAnime: true,
    mediaType: 'movie',
    acceptedTitles: ['My Hero Academia: Dos héroes', 'My Hero Academia: Two Heroes', 'Boku no Hero Academia THE MOVIE: Futari no Hero'],
    year: 2018,
  });
  assert.equal(mhaMovie1Ranked.length, 1);
  assert.match(mhaMovie1Ranked[0].title, /Two Heroes/);

  const ironManPool = [
    {
      source: 'imdb:MejorTorrent',
      matchedExactImdbEpisode: true,
      title: 'Torrentio — Hierro 08.mp4 | 👤 5 💾 280 MB ⚙️ MejorTorrent | 🇪🇸',
      seeders: 5,
      sizeBytes: 280_000_000,
    },
    {
      source: 'imdb:Cinecalidad',
      matchedExactImdbEpisode: true,
      title: 'Torrentio 1080p — Iron Man (2008) Dual Audio | 👤 15 💾 2.1 GB ⚙️ Cinecalidad | 🇪🇸',
      seeders: 15,
      sizeBytes: 2.1e9,
    },
    {
      source: 'imdb:MejorTorrent',
      matchedExactImdbEpisode: true,
      title: 'Torrentio 1080p — Iron Man (2008) [BluRay 1080p][Castellano] | 👤 12 💾 3.4 GB ⚙️ MejorTorrent | 🇪🇸',
      seeders: 12,
      sizeBytes: 3.4e9,
    },
  ];
  const ironManRanked = scoreAndFilterCandidates(ironManPool, {
    isAnime: false,
    mediaType: 'movie',
    acceptedTitles: ['Iron Man'],
    year: 2008,
    allLanguages: false,
  });
  assert.equal(ironManRanked.length, 1);
  assert.match(ironManRanked[0].title, /Castellano/);

  // 6. The Boys S03E07 SGF Multi-Audio europeo con "Spa" + 6 banderas se reconoce como 🇪🇸 Castellano
  const boysPool = [
    {
      source: 'imdb:TorrentGalaxy',
      matchedExactImdbEpisode: true,
      hintFileIndex: 6,
      title:
        'Torrentio 4k — The.Boys.S03.Eng.Fre.Ger.Ita.Por.Spa.2160p.WEBMux.HEVC-SGF | The.Boys.S03E07.mkv | 👤 18 💾 14 GB ⚙️ TorrentGalaxy | 🇬🇧 / 🇮🇹 / 🇵🇹 / 🇪🇸 / 🇫🇷 / 🇩🇪',
      seeders: 18,
      sizeBytes: 14e9,
    },
  ];
  const boysRanked = scoreAndFilterCandidates(boysPool, {
    isAnime: false,
    mediaType: 'tv',
    acceptedTitles: ['The Boys'],
    seasonNumber: 3,
    episodeNumber: 7,
    allLanguages: false,
  });
  assert.equal(boysRanked.length, 1);
  assert.ok(boysRanked[0].languageBadges.includes('🇪🇸 Castellano'));

  // 7. v1.5.1: Bloquea FINAL.SEASON incluso cuando Torrentio lo enlaza por error bajo S01E06, y bloquea "El juego de la piramide" en "Juego de tronos"
  const imdbMislinkedPool = [
    {
      source: 'imdb:TorrentGalaxy',
      matchedExactImdbEpisode: true,
      title: 'Torrentio 1080p — My.Hero.Academia.FINAL.SEASON.E06.MULTi.1080p.WEB.x264-AMB3R | 👤 20 💾 1.3 GB ⚙️ TorrentGalaxy | Multi Subs / 🇪🇸',
      seeders: 20,
      sizeBytes: 1.3e9,
    },
  ];
  const mhaImdbCheck = scoreAndFilterCandidates(imdbMislinkedPool, {
    isAnime: true,
    mediaType: 'tv',
    acceptedTitles: ['My Hero Academia', 'Boku no Hero Academia'],
    seasonNumber: 1,
    episodeNumber: 6,
    totalRegularSeasons: 8,
  });
  assert.equal(mhaImdbCheck.length, 0);

  const gotMislinkedPool = [
    {
      source: 'imdb:Wolfmax4k',
      matchedExactImdbEpisode: true,
      title: 'Torrentio 1080p — El juego de la piramide [HDTV 1080p][Cap.101] | 👤 10 💾 1.8 GB ⚙️ Wolfmax4k | 🇪🇸',
      seeders: 10,
      sizeBytes: 1.8e9,
    },
    {
      source: 'imdb:Wolfmax4k',
      matchedExactImdbEpisode: true,
      title: 'Torrentio 1080p — Juego de Tronos [HDTV 1080p][Cap.101] | 👤 14 💾 3.7 GB ⚙️ Wolfmax4k | 🇪🇸',
      seeders: 14,
      sizeBytes: 3.7e9,
    },
  ];
  const gotCheck = scoreAndFilterCandidates(gotMislinkedPool, {
    isAnime: false,
    mediaType: 'tv',
    acceptedTitles: ['Juego de tronos', 'Game of Thrones'],
    seasonNumber: 1,
    episodeNumber: 1,
  });
  assert.equal(gotCheck.length, 1);
  assert.match(gotCheck[0].title, /Juego de Tronos/);

  // 8. v1.5.2: Película "Tren infinito" bloquea packs S02/Batch/Mugen Train Arc y prioriza 23 seeds (2.66 GB) sobre 7 seeds (5.31 GB);
  //    y en series comerciales prioriza 720p con 24 seeds sobre 4K pesado con 1 seed
  const mugenMoviePool = [
    {
      source: 'nyaa.si',
      title: 'Demon Slayer Kimetsu no Yaiba S02 MULTi 1080p WEB x264 AAC (Multi-Subs, Mugen Train Arc)',
      seeders: 46,
      sizeBytes: 4e9,
    },
    {
      source: 'nyaa.si',
      title: '[Judas] Kimetsu no Yaiba - Mugen Ressha-hen (Demon Slayer - Mugen Train Arc) [1080p][Multi-Subs] (Batch)',
      seeders: 32,
      sizeBytes: 3.5e9,
    },
    {
      source: 'imdb:NyaaSi',
      matchedExactImdbEpisode: true,
      title: 'Torrentio 1080p — [Erai-raws] Kimetsu no Yaiba - Mugen Ressha Hen - Movie [BD][1080p][Multiple Subtitle] | 👤 7 💾 5.31 GB ⚙️ NyaaSi | Multi Subs',
      seeders: 7,
      sizeBytes: 5.31e9,
    },
    {
      source: 'imdb:NyaaSi',
      matchedExactImdbEpisode: true,
      title: 'Torrentio 1080p — [Judas] Kimetsu no Yaiba (Demon Slayer) - Movie 01 - Mugen Train [1080p][Dual-Audio][Multi-Subs] (Movie) | 👤 23 💾 2.66 GB ⚙️ NyaaSi | Multi Subs',
      seeders: 23,
      sizeBytes: 2.66e9,
    },
  ];
  const mugenRanked = scoreAndFilterCandidates(mugenMoviePool, {
    isAnime: true,
    mediaType: 'movie',
    acceptedTitles: ['Guardianes de la Noche: Tren infinito', 'Kimetsu no Yaiba: Mugen Ressha-hen', 'Demon Slayer Mugen Train'],
    year: 2020,
  });
  assert.equal(mugenRanked.length, 2); // S02 y Batch quedan descartados
  assert.match(mugenRanked[0].title, /\[Judas\].*Movie 01/); // 23 seeds 2.66 GB gana al de 7 seeds 5.31 GB

  const slowHorsesPool = [
    {
      source: 'imdb:Wolfmax4k',
      matchedExactImdbEpisode: true,
      title: 'Torrentio 4k — Slow horses [4k 2160p][Cap.303] | 👤 1 💾 7.82 GB ⚙️ Wolfmax4k | 🇪🇸',
      seeders: 1,
      sizeBytes: 7.82e9,
    },
    {
      source: 'imdb:MejorTorrent',
      matchedExactImdbEpisode: true,
      title: 'Torrentio 720p — Slow Horses [HDTV 720p][Cap.303] | 👤 24 💾 1.29 GB ⚙️ MejorTorrent | 🇪🇸',
      seeders: 24,
      sizeBytes: 1.29e9,
    },
  ];
  const shRanked = scoreAndFilterCandidates(slowHorsesPool, {
    isAnime: false,
    mediaType: 'tv',
    acceptedTitles: ['Slow Horses'],
    seasonNumber: 3,
    episodeNumber: 3,
  });
  assert.match(shRanked[0].title, /720p/);

  // 9. v1.5.3: Ataque a los Titanes S02E06 (abs 31) bloquea el Batch de Temporada 1 "01 ~ 25" y elige S2 - 06;
  //    y Tren Infinito (Mugen Ressha-hen, 2020) bloquea Mugen-jou Hen (Infinity Castle, 2025) incluso desde imdb:NyaaSi
  const aotS2Pool = [
    {
      source: 'nyaa.si',
      title: '[Erai-raws] Shingeki no Kyojin - 01 ~ 25 [1080p][BATCH][Multiple Subtitle]',
      seeders: 19,
      sizeBytes: 12e9,
    },
    {
      source: 'imdb:NyaaSi',
      matchedExactImdbEpisode: true,
      title: 'Torrentio 1080p — [Erai-raws] Shingeki no Kyojin S2 - 01~12 [1080p][Multiple Subtitle] | [Erai-raws] Shingeki no Kyojin S2 - 06 [1080p].mkv | 👤 8 💾 1.09 GB ⚙️ NyaaSi | Multi Subs',
      seeders: 8,
      sizeBytes: 1.09e9,
    },
  ];
  const aotRanked = scoreAndFilterCandidates(aotS2Pool, {
    isAnime: true,
    mediaType: 'tv',
    acceptedTitles: ['Ataque a los Titanes', 'Shingeki no Kyojin', 'Attack on Titan'],
    seasonNumber: 2,
    episodeNumber: 6,
    absNumber: 31,
    totalRegularSeasons: 4,
  });
  assert.equal(aotRanked.length, 1);
  assert.match(aotRanked[0].title, /S2 - 06/);

  // Y dentro de un pack "01 ~ 25" sin etiqueta S02, selectEpisodeFileFromTorrent NO elige "- 06.mkv" para S02E06 (abs 31)
  const s1PackFiles = [
    { index: 0, name: '[Erai-raws] Shingeki no Kyojin - 01 ~ 25/[Erai-raws] Shingeki no Kyojin - 06 [1080p].mkv', size: 1e9 },
    { index: 1, name: '[Erai-raws] Shingeki no Kyojin - 01 ~ 25/[Erai-raws] Shingeki no Kyojin - 07 [1080p].mkv', size: 1e9 },
  ];
  assert.equal(
    selectEpisodeFileFromTorrent(s1PackFiles, { seasonNumber: 2, episodeNumber: 6, absNumber: 31, isAnime: true }),
    null
  );

  // Película Mugen Train (2020) rechaza Mugen-jou Hen (Infinity Castle) mal enlazado en imdb:NyaaSi
  const infinityCastleLeak = [
    {
      source: 'imdb:NyaaSi',
      matchedExactImdbEpisode: true,
      title:
        'Torrentio 1080p — [Judas] Gekijouban Kimetsu no Yaiba Mugen-jou Hen (Demon Slayer Infinity Castle) [1080p][Multi-Subs] (Movie) | 👤 69 💾 2.7 GB ⚙️ NyaaSi | Multi Subs',
      seeders: 69,
      sizeBytes: 2.7e9,
    },
    {
      source: 'imdb:NyaaSi',
      matchedExactImdbEpisode: true,
      title:
        'Torrentio 1080p — [Erai-raws] Kimetsu no Yaiba - Mugen Ressha Hen - Movie [BD][1080p][Multiple Subtitle].mkv | 👤 7 💾 5.31 GB ⚙️ NyaaSi | Multi Subs',
      seeders: 7,
      sizeBytes: 5.31e9,
    },
  ];
  const mugenClean = scoreAndFilterCandidates(infinityCastleLeak, {
    isAnime: true,
    mediaType: 'movie',
    acceptedTitles: ['Guardianes de la Noche: Tren infinito', 'Kimetsu no Yaiba: Mugen Ressha-hen', 'Demon Slayer: Mugen Train'],
    year: 2020,
  });
  assert.equal(mugenClean.length, 1);
  assert.match(mugenClean[0].title, /Mugen Ressha Hen/);

  // 10. v1.5.4: Chernobyl BluRay X264-REWARD (8 banderas nórdicas/europeas de subtítulos sin Multi Audio ni Spa) queda descartado antes de bajar 7.9 GB
  const chernobylPool = [
    {
      source: 'imdb:ThePirateBay',
      matchedExactImdbEpisode: true,
      title:
        'Torrentio 1080p — Chernobyl.S01.PROPER.1080p.BluRay.X264-REWARD | Chernobyl.S01E03.mkv | 👤 250 💾 7.9 GB ⚙️ ThePirateBay | 🇬🇧 / 🇪🇸 / 🇫🇷 / 🇳🇱 / 🇨🇿 / 🇩🇰 / 🇸🇪 / 🇳🇴',
      seeders: 250,
      sizeBytes: 7.9e9,
    },
    {
      source: 'imdb:MejorTorrent',
      matchedExactImdbEpisode: true,
      title: 'Torrentio 720p — Chernobyl - Temporada 1 [HDTV 720p][Cap.103][AC3 5.1 Castellano] | 👤 15 💾 1.79 GB ⚙️ MejorTorrent | 🇪🇸',
      seeders: 15,
      sizeBytes: 1.79e9,
    },
  ];
  const chernobylRanked = scoreAndFilterCandidates(chernobylPool, {
    isAnime: false,
    mediaType: 'tv',
    acceptedTitles: ['Chernobyl'],
    seasonNumber: 1,
    episodeNumber: 3,
  });
  assert.equal(chernobylRanked.length, 1);
  assert.match(chernobylRanked[0].source, /MejorTorrent/);

  // 11. v1.5.5: Anime con año de temporada entre paréntesis ("One Punch Man (2025) - 09" S3 != S1 2015) y protección anti-BDRemux 38 GB en disco de 120 GB
  const opmS1Pool = [
    {
      source: 'knaben:nyaasi',
      title: '[Erai-raws] One Punch Man (2025) - 09 [1080p CR WEB-DL AVC AAC][MultiSub]',
      seeders: 294,
      sizeBytes: 1.3e9,
    },
    {
      source: 'imdb:NyaaSi',
      matchedExactImdbEpisode: true,
      title: 'Torrentio 1080p — [Judas] One Punch Man (Seasons 1-2) [BD 1080p][Multi-Subs] | [Judas] One-Punch Man - S01E09.mkv | 👤 173 💾 431 MB ⚙️ NyaaSi | Multi Subs',
      seeders: 173,
      sizeBytes: 431e6,
    },
  ];
  const opmS1Ranked = scoreAndFilterCandidates(opmS1Pool, {
    isAnime: true,
    mediaType: 'tv',
    acceptedTitles: ['One Punch Man', 'One-Punch Man'],
    seasonNumber: 1,
    episodeNumber: 9,
    absNumber: 9,
    totalRegularSeasons: 3,
    episodeYear: 2015,
  });
  assert.equal(opmS1Ranked.length, 1);
  assert.match(opmS1Ranked[0].title, /S01E09/);

  const hungerGamesPool = [
    {
      source: 'imdb:MejorTorrent',
      matchedExactImdbEpisode: true,
      title: 'Torrentio 1080p — Pack Los Juegos Del Hambre [BDremux 1080p][Castellano] | JuegosDelHambre1BDR1080.mkv | 👤 218 💾 38.57 GB ⚙️ MejorTorrent | 🇪🇸',
      seeders: 218,
      sizeBytes: 38.57e9,
    },
    {
      source: 'imdb:ThePirateBay',
      matchedExactImdbEpisode: true,
      title: 'Torrentio DVDRip — los juegos del hambre.dvdrip.castellano.avi | 👤 11 💾 1.63 GB ⚙️ ThePirateBay | 🇪🇸',
      seeders: 11,
      sizeBytes: 1.63e9,
    },
  ];
  const hgRanked = scoreAndFilterCandidates(hungerGamesPool, {
    isAnime: false,
    mediaType: 'movie',
    acceptedTitles: ['Los Juegos del Hambre', 'The Hunger Games'],
    year: 2012,
  });
  assert.match(hgRanked[0].title, /1\.63 GB/); // Evita el BDRemux gigante de 38.57 GB cuando existe versión ligera activa

  // 12. v1.6.0: Preferencias de calidad de vídeo por perfil (720p, Mejor resolución posible 4K > 1080p, modo estricto sin respaldo y metadatos limpios para Lupa)
  const multiResMoviePool = [
    {
      source: 'imdb:Wolfmax4k',
      matchedExactImdbEpisode: true,
      title:
        'Torrentio 4k — Dune Parte Dos (2024) [4K UHD 2160p HEVC HDR10][Castellano] | Dune2_2160p.mkv | 👤 14 💾 18.4 GB ⚙️ Wolfmax4k | 🇪🇸',
      seeders: 14,
      sizeBytes: 18.4e9,
    },
    {
      source: 'imdb:MejorTorrent',
      matchedExactImdbEpisode: true,
      title:
        'Torrentio 1080p — Dune Parte Dos (2024) [BluRay 1080p x264][Castellano] | Dune2_1080p.mkv | 👤 45 💾 4.8 GB ⚙️ MejorTorrent | 🇪🇸',
      seeders: 45,
      sizeBytes: 4.8e9,
    },
    {
      source: 'imdb:MejorTorrent',
      matchedExactImdbEpisode: true,
      title:
        'Torrentio 720p — Dune Parte Dos (2024) [MicroHD 720p][Castellano] | Dune2_720p.mkv | 👤 16 💾 2.1 GB ⚙️ MejorTorrent | 🇪🇸',
      seeders: 16,
      sizeBytes: 2.1e9,
    },
  ];

  // a) Con calidad por defecto '1080p' -> gana 1080p
  const duneDefault = scoreAndFilterCandidates(multiResMoviePool, {
    isAnime: false,
    mediaType: 'movie',
    acceptedTitles: ['Dune: Parte Dos', 'Dune Part Two'],
    year: 2024,
  });
  assert.equal(duneDefault[0].resolution, '1080p');
  assert.equal(duneDefault[0].displayTitle, 'Dune Parte Dos (2024) [BluRay 1080p x264][Castellano]');
  assert.equal(duneDefault[0].subFileTitle, 'Dune2_1080p.mkv');
  assert.ok(duneDefault[0].codecTags.includes('BluRay'));

  // b) Con 'best' (Mejor resolución posible) -> gana 4K UHD (18.4 GB HEVC HDR) sin ser penalizado
  const duneBest = scoreAndFilterCandidates(multiResMoviePool, {
    isAnime: false,
    mediaType: 'movie',
    acceptedTitles: ['Dune: Parte Dos', 'Dune Part Two'],
    year: 2024,
    preferences: { regular: { videoQuality: 'best', allowQualityFallback: true } },
  });
  assert.equal(duneBest[0].resolution, '4K');
  assert.ok(duneBest[0].codecTags.includes('HEVC'));
  assert.ok(duneBest[0].codecTags.includes('HDR'));

  // c) Con '720p' -> gana 720p aunque 1080p tenga más semillas
  const dune720 = scoreAndFilterCandidates(multiResMoviePool, {
    isAnime: false,
    mediaType: 'movie',
    acceptedTitles: ['Dune: Parte Dos', 'Dune Part Two'],
    year: 2024,
    preferences: { regular: { videoQuality: '720p', allowQualityFallback: true } },
  });
  assert.equal(dune720[0].resolution, '720p');

  // d) Modo estricto (allowQualityFallback: false): si exige '4k' y solo existen 1080p/720p en Castellano + un 4K en Inglés + un BDMV -> descarta todos y reporta exactamente 2 qualityRejected (las copias válidas en idioma)
  const strictStats = {
    raw: 0,
    noSeeds: 0,
    rejectedHash: 0,
    titleMismatch: 0,
    episodeOrYearMismatch: 0,
    languageRejected: 0,
    qualityRejected: 0,
    accepted: 0,
  };
  const duneStrictPool = [
    ...multiResMoviePool.slice(1), // 1080p y 720p en Castellano
    {
      source: 'nyaa.si',
      title: 'Dune Part Two (2024) 2160p UHD BluRay x265 English',
      seeders: 60,
      sizeBytes: 18e9,
    },
    {
      source: 'nyaa.si',
      title: 'Dune.Part.Two.2024.MULTI.Castellano.BDMV.2160p.HEVC',
      seeders: 10,
      sizeBytes: 40e9,
    },
  ];
  const duneStrict4kMissing = scoreAndFilterCandidates(duneStrictPool, {
    isAnime: false,
    mediaType: 'movie',
    acceptedTitles: ['Dune: Parte Dos', 'Dune Part Two'],
    year: 2024,
    preferences: { regular: { videoQuality: '4k', allowQualityFallback: false } },
    statsOut: strictStats,
  });
  assert.equal(duneStrict4kMissing.length, 0);
  assert.equal(strictStats.languageRejected, 1); // El 4K en inglés cae por idioma
  assert.equal(strictStats.episodeOrYearMismatch, 1); // El BDMV crudo cae como estructura no reproducible directa
  assert.equal(strictStats.qualityRejected, 2); // Solo las 2 copias en Castellano (1080p y 720p) cuentan como rechazadas por calidad

  // e) En modo Lupa (allLanguages: true) devuelve siempre todas las calidades sin bloquear por calidad estricta
  const duneLupaAll = scoreAndFilterCandidates(multiResMoviePool.slice(1), {
    isAnime: false,
    mediaType: 'movie',
    acceptedTitles: ['Dune: Parte Dos', 'Dune Part Two'],
    year: 2024,
    allLanguages: true,
    preferences: { regular: { videoQuality: '4k', allowQualityFallback: false } },
  });
  assert.equal(duneLupaAll.length, 2);

  // 13. v1.6.2 + v1.8.39: The Last of Us S01E05 bloquea releases ingleses "🇬🇧 / 🇪🇸" de 2 banderas sin Dual/Multi/Spa (Kitsune "with ASL"), elige MejorTorrent Castellano (26 seeds) #1 y conserva MIRCrew "Ita Eng Spa ... SubS" (2 seeds) como respaldo europeo Multi-Audio válido
  const tlouPool = [
    {
      source: 'imdb:TorrentGalaxy',
      matchedExactImdbEpisode: true,
      title:
        'Torrentio 1080p — The Last of Us S01E05 Endure and Survive with ASL 1080p AMZN WEB… | 👤 19 💾 3.61 GB ⚙️ TorrentGalaxy | 🇬🇧 / 🇪🇸',
      seeders: 19,
      sizeBytes: 3.61e9,
    },
    {
      source: 'imdb:TorrentGalaxy',
      matchedExactImdbEpisode: true,
      title:
        'Torrentio 1080p — The Last of Us S01e05 [1080p Ita Eng Spa h265 10bit SubS] byMe7alh [MIRCrew] | 👤 2 💾 1010.9 MB ⚙️ TorrentGalaxy | 🇬🇧 / 🇮🇹 / 🇪🇸',
      seeders: 2,
      sizeBytes: 1.01e9,
    },
    {
      source: 'imdb:MejorTorrent',
      matchedExactImdbEpisode: true,
      title:
        'Torrentio 720p — The Last of Us - Temporada 1 [HDTV 720p][Cap.105][AC3 5.1 Castellano][www.AtomoHD.beer] | 👤 26 💾 1.66 GB ⚙️ MejorTorrent | 🇪🇸',
      seeders: 26,
      sizeBytes: 1.66e9,
    },
  ];
  const tlouRanked = scoreAndFilterCandidates(tlouPool, {
    isAnime: false,
    mediaType: 'tv',
    acceptedTitles: ['The Last of Us'],
    seasonNumber: 1,
    episodeNumber: 5,
  });
  assert.equal(tlouRanked.length, 2);
  assert.match(tlouRanked[0].source, /MejorTorrent/);
  assert.equal(tlouRanked.some((c) => /with ASL/i.test(c.title)), false);

  // 14. v1.6.4 (Hallazgos Haikyuu!! / Mob Psycho):
  //     a) Descarta grupos franceses .MULTi. (KAF / Tsundere-Raws / AMB3R) y evita confundir "To the Top 2nd Season" (S4P2) con S2;
  //     b) Reconoce CR WEB-DL como MultiSub Crunchyroll;
  //     c) En OVA S00E01 ("Aparece Lev Haiba"), prioriza "Lev Appears!" sobre un OVA genérico sin número ("Haru Kou Volley");
  //     d) Soporta temporadas en números romanos ("Mob Psycho 100 II - 05" = Temporada 2).
  const haikyuuS2Pool = [
    {
      source: 'imdb:TorrentGalaxy',
      matchedExactImdbEpisode: true,
      title: 'Torrentio 1080p — Haikyu.S02.MULTi.1080p.BluRay.x265-KAF | Haikyu.S02E11.mkv | 👤 72 💾 349 MB ⚙️ TorrentGalaxy | Dubbed / Multi Audio',
      seeders: 72,
      sizeBytes: 349e6,
    },
    {
      source: 'nyaa.si',
      title: '[Erai-raws] Haikyuu!! To the Top 2nd Season - 11 [1080p][Multiple Subtitle].mkv',
      seeders: 18,
      sizeBytes: 1.3e9,
    },
    {
      source: 'imdb:ThePirateBay',
      matchedExactImdbEpisode: true,
      title: 'Torrentio 1080p — Haikyu S02E11 Above 1080p CR WEB-DL DUAL DDP2 0 H 264-Kitsune | 👤 14 💾 1.41 GB ⚙️ ThePirateBay | Dubbed / Dual Audio',
      seeders: 14,
      sizeBytes: 1.41e9,
    },
  ];
  const hkS2Ranked = scoreAndFilterCandidates(haikyuuS2Pool, {
    isAnime: true,
    mediaType: 'tv',
    acceptedTitles: ['Haikyuu!! Los ases del vóley', 'Haikyuu!!', 'Haikyu!!', 'Haikyu'],
    seasonNumber: 2,
    episodeNumber: 11,
    absNumber: 36,
    totalRegularSeasons: 4,
  });
  assert.equal(hkS2Ranked.length, 1);
  assert.match(hkS2Ranked[0].title, /CR WEB-DL/);

  const haikyuuOvaPool = [
    {
      source: 'nyaa.si',
      title: '[Erai-raws] Haikyuu!! Tokushuu! Haru Kou Volley ni Kaketa Seishun - OVA [1080p].mkv',
      seeders: 8,
      sizeBytes: 1.3e9,
    },
    {
      source: 'imdb:NyaaSi',
      matchedExactImdbEpisode: true,
      title: 'Torrentio 1080p — [Erai-raws] Haikyuu!! OADs - Lev Appears! (v2) [1080p].mkv | 👤 5 💾 1.38 GB ⚙️ NyaaSi',
      seeders: 5,
      sizeBytes: 1.38e9,
    },
  ];
  const hkOvaRanked = scoreAndFilterCandidates(haikyuuOvaPool, {
    isAnime: true,
    mediaType: 'tv',
    acceptedTitles: ['Haikyuu!!', 'Haikyu!!'],
    seasonNumber: 0,
    episodeNumber: 1,
    totalRegularSeasons: 4,
    episodeTitle: 'Aparece Lev Haiba',
  });
  assert.match(hkOvaRanked[0].title, /Lev Appears/);

  const mobPool = [
    { title: '[Erai-raws] Mob Psycho 100 - 05 [1080p][Multiple Subtitle].mkv', seeders: 30, sizeBytes: 1.2e9 },
    { title: '[Erai-raws] Mob Psycho 100 III - 05 [1080p][Multiple Subtitle].mkv', seeders: 40, sizeBytes: 1.2e9 },
    { title: '[Erai-raws] Mob Psycho 100 II - 05 [1080p][Multiple Subtitle].mkv', seeders: 25, sizeBytes: 1.2e9 },
  ];
  const mobS2Ranked = scoreAndFilterCandidates(mobPool, {
    isAnime: true,
    mediaType: 'tv',
    acceptedTitles: ['Mob Psycho 100'],
    seasonNumber: 2,
    episodeNumber: 5,
    absNumber: 17,
    totalRegularSeasons: 3,
  });
  assert.equal(mobS2Ranked.length, 1);
  assert.match(mobS2Ranked[0].title, /Mob Psycho 100 II - 05/);

  // 15. v1.6.5 (Hallazgos Stranger Things):
  //     a) En series con "Mejor resolución posible" ('best'), penaliza capítulos BDRemux gigantes (30 GB por episodio) frente a 1080p Castellano (2.3 GB);
  //     b) Excluye packs centroeuropeos "PHDTeam ... Multi 6 lang" y grupos "-AFG"/"-mSD" sin español.
  const stS3Pool = [
    {
      source: 'imdb:ThePirateBay',
      matchedExactImdbEpisode: true,
      hintFileIndex: 4,
      title: 'Torrentio 4k — Stranger Things S03 2160p UHD BluRay BDRemux HEVC Castellano | S03E05.mkv | 👤 17 💾 30.18 GB ⚙️ ThePirateBay | 🇪🇸',
      seeders: 17,
      sizeBytes: 30.18e9,
    },
    {
      source: 'imdb:MejorTorrent',
      matchedExactImdbEpisode: true,
      title: 'Torrentio 1080p — Stranger Things - Temporada 3 [HDTV 1080p][Cap.305][Castellano] | 👤 18 💾 2.32 GB ⚙️ MejorTorrent | 🇪🇸',
      seeders: 18,
      sizeBytes: 2.32e9,
    },
    {
      source: 'imdb:TorrentGalaxy',
      matchedExactImdbEpisode: true,
      title: 'Torrentio 1080p — Stranger Things S03 1080p Multi 6 lang-PHDTeam | S03E05.mkv | 👤 12 💾 790 MB ⚙️ TorrentGalaxy',
      seeders: 12,
      sizeBytes: 790e6,
    },
  ];
  const stRanked = scoreAndFilterCandidates(stS3Pool, {
    isAnime: false,
    mediaType: 'tv',
    acceptedTitles: ['Stranger Things'],
    seasonNumber: 3,
    episodeNumber: 5,
    preferences: { regular: { videoQuality: 'best', allowQualityFallback: true } },
  });
  assert.equal(stRanked.length, 2); // PHDTeam descartado
  assert.match(stRanked[0].source, /MejorTorrent/); // 2.32 GB 1080p gana sobre el BDRemux de 30.18 GB por episodio

  // 16. v1.6.6 (Hallazgo Mob Psycho 100 Season 0): localiza archivos en subcarpeta Extras/ ("Extras/[Judas] Mob Psycho Mini - S01E01.mkv") sin confundirlos con el S01E01 principal
  const mobExtrasPack = [
    { index: 0, name: '[Judas] Mob Psycho 100/[Judas] Mob Psycho 100 - S01E01.mkv', size: 320e6 },
    { index: 12, name: '[Judas] Mob Psycho 100/Extras/[Judas] Mob Psycho Mini - S01E01.mkv', size: 45e6 },
  ];
  const pickedMini = selectEpisodeFileFromTorrent(mobExtrasPack, {
    seasonNumber: 0,
    episodeNumber: 1,
    isAnime: true,
  });
  assert.ok(pickedMini);
  assert.equal(pickedMini.index, 12);

  // 17. v1.6.7 (Hallazgo Separación / Severance): los releases "DUAL SPA-ENG" de dem3nt3 / DMnT en 1337x son Español Latino y no deben superar a MejorTorrent/Wolfmax Castellano
  const sevPool = [
    {
      source: 'imdb:1337x',
      matchedExactImdbEpisode: true,
      title: 'Torrentio 4k — Severance S01 2160p ATVP WEB-DL DDP5.1 Atmos DV HDR10+ Dual-Audio SPA-ENG-dem3nt3 | S01E04.mkv | 👤 24 💾 8.21 GB ⚙️ 1337x | Dual Audio / 🇬🇧 / 🇪🇸',
      seeders: 24,
      sizeBytes: 8.21e9,
    },
    {
      source: 'imdb:Wolfmax4k',
      matchedExactImdbEpisode: true,
      title: 'Torrentio 1080p — Separacion [1080p][Cap.104][Castellano] | 👤 5 💾 3.8 GB ⚙️ Wolfmax4k | 🇪🇸',
      seeders: 5,
      sizeBytes: 3.8e9,
    },
  ];
  const sevRanked = scoreAndFilterCandidates(sevPool, {
    isAnime: false,
    mediaType: 'tv',
    acceptedTitles: ['Separación', 'Severance'],
    seasonNumber: 1,
    episodeNumber: 4,
  });
  assert.equal(sevRanked.length, 1);
  assert.match(sevRanked[0].source, /Wolfmax4k/);

  // 18. v1.6.8 (Hallazgo Suzume): prioriza MultiSub con español verificado (Judas/Erai-raws/Audio: ES) sobre "[Anime Time] [Multi Sub]" asiático (EN/ZH/ID/MS/TH)
  const suzumePool = [
    {
      source: 'nyaa.si',
      title: '[Anime Time] Suzume No Tojimari [1080p][HEVC 10bit x265][AAC][Multi Sub]',
      seeders: 70,
      sizeBytes: 2.5e9,
    },
    {
      source: 'nyaa.si',
      title: '[Judas] Suzume no Tojimari (Suzume) [1080p][HEVC x265 10bit][Multi-Subs]',
      seeders: 35,
      sizeBytes: 2.2e9,
    },
  ];
  const suzumeRanked = scoreAndFilterCandidates(suzumePool, {
    isAnime: true,
    mediaType: 'movie',
    acceptedTitles: ['Suzume', 'Suzume no Tojimari'],
    year: 2022,
  });
  assert.match(suzumeRanked[0].title, /\[Judas\]/);

  // 19. v1.6.9 (Hallazgo Dr. STONE Lupa S01E10): bloquea arcos posteriores nombrados por subtítulo ("Dr. Stone Science Future - 10", "New World - 10") al buscar Temporada 1
  const drStoneS1Pool = [
    { title: '[Erai-raws] Dr. Stone Science Future - 10 [1080p][Multiple Subtitle].mkv', seeders: 45, sizeBytes: 1.3e9 },
    { title: '[Erai-raws] Dr. Stone New World - 10 [1080p][Multiple Subtitle].mkv', seeders: 25, sizeBytes: 1.3e9 },
    { title: '[Erai-raws] Dr. Stone - 10 [1080p][Multiple Subtitle].mkv', seeders: 18, sizeBytes: 1.3e9 },
  ];
  const drStoneLupaS1 = scoreAndFilterCandidates(drStoneS1Pool, {
    isAnime: true,
    mediaType: 'tv',
    acceptedTitles: ['Dr. STONE', 'Dr. Stone'],
    seasonNumber: 1,
    episodeNumber: 10,
    absNumber: 10,
    totalRegularSeasons: 4,
    allLanguages: true,
  });
  assert.equal(drStoneLupaS1.length, 1);
  assert.equal(drStoneLupaS1[0].title, '[Erai-raws] Dr. Stone - 10 [1080p][Multiple Subtitle].mkv');

  // 20. v1.6.10 (Hallazgo The Mandalorian): reconoce etiquetas concatenadas "[4KWebRip]" como 4K y "x264 1080" / "[1080]" sin "p" como 1080p
  const mandoResPool = [
    {
      source: 'imdb:Wolfmax4k',
      matchedExactImdbEpisode: true,
      title: 'Torrentio — The Mandalorian [4KWebRip][Cap.307][Castellano] | 👤 10 💾 4.2 GB ⚙️ Wolfmax4k | 🇪🇸',
      seeders: 10,
      sizeBytes: 4.2e9,
    },
    {
      source: 'imdb:ThePirateBay',
      matchedExactImdbEpisode: true,
      title: 'Torrentio — The Mandalorian S03E07 x264 1080 Castellano | 👤 8 💾 1.8 GB ⚙️ ThePirateBay | 🇪🇸',
      seeders: 8,
      sizeBytes: 1.8e9,
    },
  ];
  const mandoRes = scoreAndFilterCandidates(mandoResPool, {
    isAnime: false,
    mediaType: 'tv',
    acceptedTitles: ['The Mandalorian'],
    seasonNumber: 3,
    episodeNumber: 7,
    allLanguages: true,
  });
  const resMap = Object.fromEntries(mandoRes.map((c) => [c.source, c.resolution]));
  assert.equal(resMap['imdb:Wolfmax4k'], '4K');
  assert.equal(resMap['imdb:ThePirateBay'], '1080p');

  // 21. v1.6.11 (Hallazgo Interstellar): un encode "1080p.UHD.BluRay" (reescalado desde master UHD) es 1080p, no 4K
  const uhdDownscale = scoreAndFilterCandidates(
    [
      {
        source: 'imdb:TorrentGalaxy',
        matchedExactImdbEpisode: true,
        title: 'Interstellar.2014.PROPER.IMAX.1080p.UHD.BluRay.x265.HDR.DV.DD+5.1',
        seeders: 120,
        sizeBytes: 4.2e9,
      },
    ],
    {
      isAnime: false,
      mediaType: 'movie',
      acceptedTitles: ['Interstellar'],
      year: 2014,
      allLanguages: true,
    }
  );
  assert.equal(uhdDownscale[0].resolution, '1080p');

  // 22. v1.6.12 (Spy x Family S03E04): "[Erai-raws] Spy x Family Season 3 - 10 [41837A15]" NO debe colarse como Pack de Temporada 3 al pedir S03E04 (abs 41)
  const sxfPool = [
    {
      source: 'nyaa.si',
      title: '[Erai-raws] Spy x Family Season 3 - 10 [1080p][Multiple Subtitle][41837A15].mkv',
      seeders: 35,
      sizeBytes: 1.3e9,
    },
    {
      source: 'imdb:NyaaSi',
      matchedExactImdbEpisode: true,
      title: 'Torrentio 4k — [Feibanyama] SPY x FAMILY S3 [2160p AV1 Multi-Subs] | S03E04.mkv | 👤 12 💾 552 MB ⚙️ NyaaSi | Multi Subs',
      seeders: 12,
      sizeBytes: 552e6,
    },
  ];
  const sxfRanked = scoreAndFilterCandidates(sxfPool, {
    isAnime: true,
    mediaType: 'tv',
    acceptedTitles: ['Spy x Family', 'SPY×FAMILY'],
    seasonNumber: 3,
    episodeNumber: 4,
    absNumber: 41,
    totalRegularSeasons: 3,
    allLanguages: true,
  });
  assert.equal(sxfRanked.length, 1);
  assert.match(sxfRanked[0].title, /Feibanyama/);

  // 23. v1.6.13 (Arcane): etiquetar grupos scene ingleses (-FLUX, -GalaxyTV, -SuccessfulCrab) como 🇬🇧 Inglés en Lupa y descartar ITA-ENG V3SP4EV3R
  const fluxLang = inspectReleaseLanguages(
    'Torrentio 1080p — Arcane.S02.COMPLETE.REPACK.1080p.NF.WEB-DL.DDP5.1.Atmos.H.264-FLUX[TGx]'
  );
  assert.equal(fluxLang.hasEnglishAudio, true);
  assert.ok(fluxLang.badges.includes('🇬🇧 Inglés'));

  const itaEngLang = inspectReleaseLanguages('Arcane.S02.720p.ITA-ENG.MULTI.WEBRip.x265.AAC-V3SP4EV3R');
  assert.equal(itaEngLang.hasMultiSub, false);
  assert.equal(itaEngLang.hasSpanishSub, false);

  // 24. v1.6.14 (Jujutsu Kaisen 0): conservar dígitos sueltos ('0', '2') en matchesTitle, bloquear capítulos TV "- 09" / "2nd Season" en cine y premiar [Judas] Movie
  const jjk0Pool = [
    {
      source: 'nyaa.si',
      title: '[Erai-raws] Jujutsu Kaisen: Shimetsu Kaiyuu - Zenpen - 09 [1080p CR WEB-DL AVC AAC][MultiSub][DB9CE67A]',
      seeders: 154,
      sizeBytes: 1.4e9,
    },
    {
      source: 'nyaa.si',
      title: '[Erai-raws] Jujutsu Kaisen 2nd Season - 05 [1080p][Multiple Subtitle]',
      seeders: 90,
      sizeBytes: 1.3e9,
    },
    {
      source: 'imdb:NyaaSi',
      matchedExactImdbEpisode: true,
      title:
        'Torrentio 1080p — [Judas] Jujutsu Kaisen - Movie 01 - Jujutsu Kaisen 0 [BD 1080p][HEVC x265 10bit][Dual-Audio][Multi-Subs] (Movie) | 👤 180 💾 1.56 GB ⚙️ NyaaSi | Dubbed / Multi Subs / Dual Audio',
      seeders: 180,
      sizeBytes: 1.56 * 1024 ** 3,
    },
  ];
  const jjk0Ranked = scoreAndFilterCandidates(jjk0Pool, {
    isAnime: true,
    mediaType: 'movie',
    acceptedTitles: ['Jujutsu Kaisen 0', 'Gekijou-ban Jujutsu Kaisen 0', 'Jujutsu Kaisen Zero'],
    year: 2021,
    allLanguages: false,
  });
  assert.equal(jjk0Ranked.length, 1);
  assert.match(jjk0Ranked[0].title, /\[Judas\].*Movie 01/);
  assert.ok(jjk0Ranked[0].languageBadges.includes('🇯🇵 Japonés'));

  // 25. v1.6.15 (Dark): títulos cortos de 1 palabra ("Dark") exigen inicio exacto y bloquean homónimos compuestos (Dark Matter, Dark Winds, His Dark Materials, Clevatess The Dark Tower)
  const darkPool = [
    { source: 'knaben:nyaasi', title: '[SubsPlease] Clevatess S02E04 - The Dark Tower (1080p) [ABCD1234].mkv', seeders: 210, sizeBytes: 1.2e9 },
    { source: 'knaben:thepiratebay', title: 'Dark Matter 2024 S02E04 1080p WEB H264-ETHEL', seeders: 140, sizeBytes: 1.5e9 },
    { source: 'imdb:EZTV', title: 'His.Dark.Materials.S02E04.1080p.WEB.H264', seeders: 85, sizeBytes: 1.4e9 },
    { source: 'knaben:nyaasi', title: '[Erai-raws] Re ZERO S02E04 - A Dark Torrent [1080p].mkv', seeders: 95, sizeBytes: 1.3e9 },
    { source: 'imdb:MejorTorrent', matchedExactImdbEpisode: true, title: 'Torrentio SD — Dark - Temporada 2 [HDTV][Cap.204][Castellano] | 👤 3 💾 686 MB ⚙️ MejorTorrent | 🇪🇸', seeders: 3, sizeBytes: 686e6 },
    { source: 'imdb:1337x', title: 'Dark.S02E04.German.DL.1080p.NF.WEB-DL.x264', seeders: 45, sizeBytes: 1.8e9 },
  ];
  const darkLupa = scoreAndFilterCandidates(darkPool, {
    isAnime: false,
    mediaType: 'tv',
    acceptedTitles: ['Dark'],
    seasonNumber: 2,
    episodeNumber: 4,
    totalRegularSeasons: 3,
    allLanguages: true,
  });
  assert.equal(darkLupa.length, 2);
  assert.ok(darkLupa.every((c) => !/Clevatess|Dark Matter|Materials|Re ZERO/i.test(c.title)));

  // 26. v1.6.16 (Spider-Man: Cruzando el Multiverso): detectar ".Dual.Y" truncado (Yamil .Dual.YG) como Latino y typo "wolfamax4k" como Castellano verificado
  const truncYamil = inspectReleaseLanguages(
    'Torrentio 1080p — Spider-Man.Across.the.Spider-Verse.2023.1080p.MA.WEB-DL.x265.10Bit.DD+5.1.Dual.Y | 👤 3 💾 3.99 GB ⚙️ ThePirateBay | 🇪🇸'
  );
  assert.equal(truncYamil.hasExplicitLatino, true);
  assert.equal(truncYamil.hasExplicitCastellano, false);

  const wolfTypo = inspectReleaseLanguages(
    'Torrentio 1080p — Spider-Man Cruzando el Multiverso (2023) [Bluray 1080p][Esp](wolfamax4k com) | 👤 44 💾 10.73 GB ⚙️ MejorTorrent | 🇪🇸'
  );
  assert.equal(wolfTypo.hasVerifiedCastellano, true);

  // 27. v1.6.22 (One Piece S23E1180 / S22E1155): episodios de 4 dígitos (>=1000), rangos EP1144-EP1155 / 1169-1180, S01E1180 VARYG, bloqueo SUBFRENCH y desfase TVDB 1152 != 1155
  const op1180Pool = [
    {
      source: 'knaben:tokyotosho',
      title: '[Erai-raws] One Piece - 1180 [1080p CR WEB-DL AVC AAC][6447A9D6].mkv',
      seeders: 462,
      sizeBytes: 1.38 * 1024 ** 3,
    },
    {
      source: 'nyaa.si',
      title: '[Erai-raws] One Piece - 1180 [1080p CR WEBRip HEVC AAC][MultiSub][F01B2367]',
      seeders: 132,
      sizeBytes: 710 * 1024 ** 2,
    },
    {
      source: 'nyaa.si',
      title: '[Judas] One Piece - 1180 [1080p][HEVC x265 10bit][Multi-Subs] (Weekly)',
      seeders: 105,
      sizeBytes: 377 * 1024 ** 2,
    },
    {
      source: 'nyaa.si',
      title: '[ToonsHub] One Piece EP1180 2160p BILI WEB-DL AAC2.0 H.264 (Multi-Subs)',
      seeders: 48,
      sizeBytes: 1.2 * 1024 ** 3,
    },
    {
      source: 'nyaa.si',
      title: 'One Piece S01E1180 1080p NF WEB-DL AAC2.0 H.264-VARYG (Multi-Subs)',
      seeders: 11,
      sizeBytes: 860 * 1024 ** 2,
    },
    {
      source: 'nyaa.si',
      title: '[Erai-raws] One Piece: Gyojin Tou-hen - 07 [1080p CR WEB-DL AVC EAC3][MultiSub][BD118001]',
      seeders: 15,
      sizeBytes: 1.4 * 1024 ** 3,
    },
    {
      source: 'imdb:EXT',
      matchedExactImdbEpisode: true,
      title:
        'Torrentio 1080p — One Piece EP1180 REPACK SUBFRENCH 1080p ADN WEB-DL AAC2.0 x264-Tsundere-Raws (READNFO VOSTFR Multi Subs) | 👤 134 💾 818 MB ⚙️ EXT | Multi Subs / 🇫🇷 / 🇵🇱',
      seeders: 134,
      sizeBytes: 818 * 1024 ** 2,
    },
    {
      source: 'imdb:NyaaSi',
      matchedExactImdbEpisode: true,
      title: 'Torrentio 1080p — [Erai-raws] One Piece - 1152 [1080p CR WEBRip HEVC AAC][MultiSub][41E1934D].mkv | 👤 37 💾 1.02 GB ⚙️ NyaaSi | Multi Subs / 🇪🇸',
      seeders: 37,
      sizeBytes: 1.02 * 1024 ** 3,
    },
  ];
  const opRanked = scoreAndFilterCandidates(op1180Pool, {
    isAnime: true,
    mediaType: 'tv',
    acceptedTitles: ['One Piece', 'ONE PIECE'],
    seasonNumber: 23,
    episodeNumber: 1180,
    absNumber: 1180,
    seasonRelEp: 25,
    totalRegularSeasons: 23,
    episodeYear: 2026,
    allLanguages: false,
  });
  assert.equal(opRanked.length, 4);
  assert.ok(opRanked.every((c) => !/Gyojin|SUBFRENCH|1152|BILI/i.test(c.title)));
  assert.match(opRanked[0].title, /\[MultiSub\]/);

  // TokyoTosho / Knaben magnets en Base32 (32 chars) deben convertirse al infoHash hex de 40 chars que usa qBittorrent
  assert.equal(
    extractInfoHashFromMagnet('magnet:?xt=urn:btih:W4ZWAHHOPHAFTF5YNGS7TCLFKIATUR2G&dn=One+Piece+1180'),
    'b733601cee79c05997b869a5f9896552013a4746'
  );
  assert.equal(
    extractInfoHashFromMagnet('magnet:?xt=urn:btih:77777777777777777777777777777777'),
    'ffffffffffffffffffffffffffffffffffffffff'
  );

  const opPackPicked = selectEpisodeFileFromTorrent(
    [
      { index: 0, name: '[ToonsHub] One Piece EP1144-EP1155/One.Piece.EP1154.1080p.mkv', size: 1.3e9 },
      { index: 1, name: '[ToonsHub] One Piece EP1144-EP1155/One.Piece.EP1155.1080p.mkv', size: 1.37e9 },
    ],
    { seasonNumber: 22, episodeNumber: 1155, absNumber: 1155, seasonRelEp: 67, isAnime: true }
  );
  assert.equal(opPackPicked?.index, 1);
});

test('Guardián Zero-Trust Authentik: devuelve 404 fantasma (0 bytes) a no invitados/sin permiso y enruta Jellyfin a invitados autorizados', async () => {
  const httpMod = await import('node:http');
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'sebitv-gate-test-'));

  // 1. Mock Jellyfin interno (:8096) y Mock Authentik (:9000)
  let mockIdpState = { loggedIn: false, groups: [] };
  let lastAuthorizedQcUserToken = null;
  const mockJellyfin = httpMod.createServer((req, res) => {
    if (req.url === '/System/Info/Public') {
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(
        JSON.stringify({
          LocalAddress: 'http://172.19.0.2:8096',
          ServerName: 'SebiTV-Mock',
          Version: '12.4.0',
          Id: 'srv-mock-1234',
        })
      );
      return;
    }
    if (req.url === '/QuickConnect/Enabled') {
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end('true');
      return;
    }
    if (req.url === '/QuickConnect/Initiate' && req.method === 'POST') {
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ Secret: 'qc-secret-xyz', Code: '778899' }));
      return;
    }
    if (req.url?.startsWith('/QuickConnect/Authorize') && req.method === 'POST') {
      lastAuthorizedQcUserToken = req.headers['x-emby-token'] || '';
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end('true');
      return;
    }
    if (req.url === '/Users/AuthenticateWithQuickConnect' && req.method === 'POST') {
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(
        JSON.stringify({
          AccessToken: 'jf-paired-mobile-token-999',
          ServerId: 'srv-mock-1234',
          User: { Id: 'jf-user-pedro', Name: 'Pedro' },
        })
      );
      return;
    }
    if (req.url === '/Users/Me' || req.url === '/Users/jf-user-pedro') {
      const tok = req.headers['x-emby-token'] || '';
      if (tok === 'jf-browser-token-pedro' || tok === 'jf-paired-mobile-token-999' || tok) {
        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.end(
          JSON.stringify({
            Id: 'jf-user-pedro',
            Name: 'Pedro',
            Policy: { IsAdministrator: false, IsDisabled: false },
          })
        );
        return;
      }
      res.writeHead(401);
      res.end();
      return;
    }
    if (req.url?.startsWith('/Videos/')) {
      res.writeHead(200, { 'Content-Type': 'text/plain' });
      res.end('VIDEO_STREAM_OK');
      return;
    }
    res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8' });
    res.end('<html><body>JELLYFIN_HOME_OK</body></html>');
  });

  const mockAuthentik = httpMod.createServer((req, res) => {
    const u = new URL(req.url, 'http://localhost');
    if (u.pathname === '/application/o/token/' && req.method === 'POST') {
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ access_token: 'ak-test-token', token_type: 'Bearer' }));
      return;
    }
    if (u.pathname === '/application/o/userinfo/') {
      if (!mockIdpState.loggedIn) {
        res.writeHead(401, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ error: 'revoked' }));
        return;
      }
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(
        JSON.stringify({
          sub: 'user-pedro',
          preferred_username: 'Pedro',
          groups: mockIdpState.groups,
          ...(mockIdpState.astaDevice !== undefined ? { asta_device: mockIdpState.astaDevice } : {}),
        })
      );
      return;
    }
    res.writeHead(404);
    res.end();
  });

  await new Promise((r) => mockJellyfin.listen(0, '127.0.0.1', r));
  await new Promise((r) => mockAuthentik.listen(0, '127.0.0.1', r));
  const jfPort = mockJellyfin.address().port;
  const akPort = mockAuthentik.address().port;

  const prevDataDir = process.env.DATA_DIR;
  const prevMediaRoot = process.env.MEDIA_ROOT;
  const prevJfUrl = process.env.JELLYFIN_URL;
  const prevReverify = process.env.AUTHENTIK_REVERIFY_SECONDS;
  process.env.DATA_DIR = path.join(tmpDir, 'config');
  process.env.MEDIA_ROOT = path.join(tmpDir, 'library');
  process.env.JELLYFIN_URL = `http://127.0.0.1:${jfPort}`;
  process.env.AUTHENTIK_REVERIFY_SECONDS = '0';
  fs.mkdirSync(process.env.DATA_DIR, { recursive: true });
  fs.mkdirSync(process.env.MEDIA_ROOT, { recursive: true });

  const app = createSebiApp();
  await new Promise((r) => app.server.listen(0, '127.0.0.1', r));
  const sebiPort = app.server.address().port;

  const rawReq = (urlPath, headers = {}, { method = 'GET', body = null } = {}) =>
    new Promise((resolve, reject) => {
      const reqHeaders = { ...headers };
      if (body !== null) {
        reqHeaders['Content-Type'] = reqHeaders['Content-Type'] || 'application/json';
        reqHeaders['Content-Length'] = Buffer.byteLength(body);
      }
      const req = httpMod.request(
        { hostname: '127.0.0.1', port: sebiPort, path: urlPath, method, headers: reqHeaders },
        (res) => {
          const chunks = [];
          res.on('data', (c) => chunks.push(c));
          res.on('end', () =>
            resolve({
              status: res.statusCode,
              headers: res.headers,
              body: Buffer.concat(chunks).toString('utf8'),
            })
          );
        }
      );
      req.on('error', reject);
      if (body !== null) req.write(body);
      req.end();
    });

  try {
    // A. En LAN (127.0.0.1 sin cabeceras externas), /api/health responde 200 normal
    const lanHealth = await rawReq('/api/health', { Host: `127.0.0.1:${sebiPort}` });
    assert.equal(lanHealth.status, 200);

    // B. Desde dominio externo (sebitv.sebilebi.dev) sin Authentik configurado -> 404 vacío (0 bytes) incluso en /api/health
    const extUnconf = await rawReq('/api/health', {
      Host: 'sebitv.sebilebi.dev',
      'CF-Connecting-IP': '88.1.2.3',
    });
    assert.equal(extUnconf.status, 404);
    assert.equal(extUnconf.body, '');

    // Configurar Authentik OIDC en DB
    app.db.setSetting('authentikClientId', 'sebitv-client');
    app.db.setSetting('authentikAuthorizeUrl', 'https://auth.sebilebi.dev/application/o/authorize/');
    app.db.setSetting('authentikInternalUrl', `http://127.0.0.1:${akPort}`);
    app.db.setSetting('authentikRequiredGroup', 'sebitv');

    // C. Visitante no invitado en navegador HTML -> redirige con prompt=none; cuando Authentik devuelve login_required -> termina en 404 vacío
    const step1 = await rawReq('/', {
      Host: 'sebitv.sebilebi.dev',
      'CF-Connecting-IP': '88.1.2.3',
      'X-Forwarded-Proto': 'https',
      Accept: 'text/html',
    });
    assert.equal(step1.status, 302);
    assert.match(step1.headers.location, /prompt=none/);
    const authRedirectUrl = new URL(step1.headers.location);
    const stateVal = authRedirectUrl.searchParams.get('state');
    const stateCookie = step1.headers['set-cookie'][0].split(';')[0];

    const cbDenied = await rawReq(`/_sebitv_auth/callback?error=login_required&state=${encodeURIComponent(stateVal)}`, {
      Host: 'sebitv.sebilebi.dev',
      'CF-Connecting-IP': '88.1.2.3',
      'X-Forwarded-Proto': 'https',
      Cookie: stateCookie,
    });
    assert.equal(cbDenied.status, 302);
    const nxCookie = cbDenied.headers['set-cookie'].find((c) => c.startsWith('__sebitv_nx=1')).split(';')[0];

    const deadPage = await rawReq('/', {
      Host: 'sebitv.sebilebi.dev',
      'CF-Connecting-IP': '88.1.2.3',
      Accept: 'text/html',
      Cookie: nxCookie,
    });
    assert.equal(deadPage.status, 404);
    assert.equal(deadPage.body, '');

    // D. Usuario invitado en Authentik PERO sin el rol/grupo "sebitv" -> denegado con 404 vacío
    mockIdpState = { loggedIn: true, groups: ['asta'] };
    const stepNoGrp = await rawReq('/', {
      Host: 'sebitv.sebilebi.dev',
      'CF-Connecting-IP': '88.1.2.3',
      'X-Forwarded-Proto': 'https',
      Accept: 'text/html',
    });
    const st2 = new URL(stepNoGrp.headers.location).searchParams.get('state');
    const stCookie2 = stepNoGrp.headers['set-cookie'][0].split(';')[0];
    const cbNoGrp = await rawReq(`/_sebitv_auth/callback?code=valid-code&state=${encodeURIComponent(st2)}`, {
      Host: 'sebitv.sebilebi.dev',
      'CF-Connecting-IP': '88.1.2.3',
      'X-Forwarded-Proto': 'https',
      Cookie: stCookie2,
    });
    assert.equal(cbNoGrp.status, 302);
    assert.ok(cbNoGrp.headers['set-cookie'].some((c) => c.startsWith('__sebitv_nx=1')));

    // E. Usuario invitado CON el grupo "sebitv" -> entra a Jellyfin y a la API de SebiTV bajo el mismo dominio
    mockIdpState = { loggedIn: true, groups: ['asta', 'SebiTV'] };
    const stepOk = await rawReq('/', {
      Host: 'sebitv.sebilebi.dev',
      'CF-Connecting-IP': '88.1.2.3',
      'X-Forwarded-Proto': 'https',
      Accept: 'text/html',
    });
    const st3 = new URL(stepOk.headers.location).searchParams.get('state');
    const stCookie3 = stepOk.headers['set-cookie'][0].split(';')[0];
    const cbOk = await rawReq(`/_sebitv_auth/callback?code=valid-code&state=${encodeURIComponent(st3)}`, {
      Host: 'sebitv.sebilebi.dev',
      'CF-Connecting-IP': '88.1.2.3',
      'X-Forwarded-Proto': 'https',
      Cookie: stCookie3,
    });
    assert.equal(cbOk.status, 302);
    const sessCookie = cbOk.headers['set-cookie'].find((c) => c.startsWith('__sebitv_sess=')).split(';')[0];

    const jfHome = await rawReq('/', {
      Host: 'sebitv.sebilebi.dev',
      'CF-Connecting-IP': '88.1.2.3',
      Cookie: sessCookie,
    });
    assert.equal(jfHome.status, 200);
    assert.match(jfHome.body, /JELLYFIN_HOME_OK/);

    const extApiHealth = await rawReq('/api/health', {
      Host: 'sebitv.sebilebi.dev',
      'CF-Connecting-IP': '88.1.2.3',
      Cookie: sessCookie,
    });
    assert.equal(extApiHealth.status, 200);

    // F. Vinculación de App Oficial de Jellyfin (Móvil / Desktop):
    // F.1 Sin pulsar "Vincular App", la App móvil recibe 404 vacío en /System/Info/Public
    const appBlockedBefore = await rawReq('/System/Info/Public', {
      Host: 'sebitv.sebilebi.dev',
      'CF-Connecting-IP': '88.1.2.3',
      'User-Agent': 'Jellyfin Android/2.6.2',
      Accept: 'application/json',
    });
    assert.equal(appBlockedBefore.status, 404);
    assert.equal(appBlockedBefore.body, '');

    // F.2 El usuario autorizado (Pedro) pulsa "Vincular App de Jellyfin" en su sesión web
    const startPair = await rawReq(
      '/api/app-pair/start',
      {
        Host: 'sebitv.sebilebi.dev',
        'CF-Connecting-IP': '88.1.2.3',
        'X-Forwarded-Proto': 'https',
        Cookie: sessCookie,
      },
      {
        method: 'POST',
        body: JSON.stringify({ accessToken: 'jf-browser-token-pedro', userId: 'jf-user-pedro' }),
      }
    );
    assert.equal(startPair.status, 200);
    const pairInfo = JSON.parse(startPair.body);
    assert.equal(pairInfo.ok, true);
    assert.equal(pairInfo.userName, 'Pedro');
    assert.equal(pairInfo.recommendedHost, 'https://sebitv.sebilebi.dev');

    // F.3 Durante los 3 min: /System/Info/Public responde 200 con LocalAddress reescrita al dominio HTTPS público,
    //     mientras que rutas privadas como /Items siguen devolviendo 404 fantasma
    const pubDuringPair = await rawReq('/System/Info/Public', {
      Host: 'sebitv.sebilebi.dev',
      'CF-Connecting-IP': '88.1.2.3',
      'X-Forwarded-Proto': 'https',
      'User-Agent': 'Jellyfin Android/2.6.2',
      Accept: 'application/json',
    });
    assert.equal(pubDuringPair.status, 200);
    assert.equal(JSON.parse(pubDuringPair.body).LocalAddress, 'https://sebitv.sebilebi.dev');

    const itemsBlockedDuringPair = await rawReq('/Items', {
      Host: 'sebitv.sebilebi.dev',
      'CF-Connecting-IP': '88.1.2.3',
      Accept: 'application/json',
    });
    assert.equal(itemsBlockedDuringPair.status, 404);

    // F.4 En la misma IP móvil, probe no exige PIN; desde otra IP distinta sí exige PIN
    const probeSameIp = JSON.parse(
      (
        await rawReq('/api/app-pair/probe', {
          Host: 'sebitv.sebilebi.dev',
          'CF-Connecting-IP': '88.1.2.3',
        })
      ).body
    );
    assert.equal(probeSameIp.pending, true);
    assert.equal(probeSameIp.requirePin, false);
    assert.equal(probeSameIp.userName, 'Pedro');

    const probeOtherIp = JSON.parse(
      (
        await rawReq('/api/app-pair/probe', {
          Host: 'sebitv.sebilebi.dev',
          'CF-Connecting-IP': '95.99.88.77',
        })
      ).body
    );
    assert.equal(probeOtherIp.pending, true);
    assert.equal(probeOtherIp.requirePin, true);

    // F.5 Reclamar vinculación desde la App móvil (autoriza QuickConnect con el token de Pedro y cierra la ventana al instante)
    const claimRes = await rawReq(
      '/api/app-pair/claim',
      {
        Host: 'sebitv.sebilebi.dev',
        'CF-Connecting-IP': '88.1.2.3',
        'X-Forwarded-Proto': 'https',
      },
      {
        method: 'POST',
        body: JSON.stringify({
          pairingId: pairInfo.pairingId,
          deviceId: 'pixel-9-pro-devid',
          deviceName: 'Pixel 9 Pro',
          appName: 'Jellyfin Android',
          appVersion: '2.6.2',
          completeOnServer: true,
        }),
      }
    );
    assert.equal(claimRes.status, 200);
    const claimJson = JSON.parse(claimRes.body);
    assert.equal(claimJson.ok, true);
    assert.equal(claimJson.userName, 'Pedro');
    assert.equal(lastAuthorizedQcUserToken, 'jf-browser-token-pedro');
    assert.equal(claimJson.fallbackAuth.accessToken, 'jf-paired-mobile-token-999');

    const finalizeNav = await rawReq(`/_sebitv_app/finalize?t=${encodeURIComponent(claimJson.finalizeToken)}`, {
      Host: 'sebitv.sebilebi.dev',
      'CF-Connecting-IP': '88.1.2.3',
      'X-Forwarded-Proto': 'https',
    });
    assert.equal(finalizeNav.status, 302);
    assert.equal(finalizeNav.headers.location, '/web/index.html#/home');
    const appCookie = finalizeNav.headers['set-cookie'].find((c) => c.startsWith('__sebitv_app=')).split(';')[0];

    // F.6 Un tercero sin cookie ni token ya recibe 404 al instante (la ventana se cerró nada más reclamar),
    //     mientras que la App de Pedro sigue funcionando incluso cambiando de IP móvil 5G (109.55.44.33)
    //     tanto en WebView (__sebitv_app) como en ExoPlayer nativo (?api_key= sin cookies)
    const strangerAfterClaim = await rawReq('/web/index.html', {
      Host: 'sebitv.sebilebi.dev',
      'CF-Connecting-IP': '77.11.22.33',
    });
    assert.equal(strangerAfterClaim.status, 404);

    const appWebViewOnNew5gIp = await rawReq('/', {
      Host: 'sebitv.sebilebi.dev',
      'CF-Connecting-IP': '109.55.44.33',
      Cookie: appCookie,
    });
    assert.equal(appWebViewOnNew5gIp.status, 200);
    assert.match(appWebViewOnNew5gIp.body, /JELLYFIN_HOME_OK/);

    const exoPlayerStreamNoCookie = await rawReq('/Videos/ep1/stream.mkv?api_key=jf-paired-mobile-token-999', {
      Host: 'sebitv.sebilebi.dev',
      'CF-Connecting-IP': '109.55.44.33',
      'User-Agent': 'ExoPlayerLib/2.19.1',
    });
    assert.equal(exoPlayerStreamNoCookie.status, 200);
    assert.equal(exoPlayerStreamNoCookie.body, 'VIDEO_STREAM_OK');

    // G. Si Sebilebi le quita el permiso "sebitv" en Authentik (o asta_device pasa a vacío) -> 404 vacío al instante TANTO en navegador COMO en la App móvil vinculada
    mockIdpState = { loggedIn: true, groups: ['SebiTV'], astaDevice: '' };
    const afterRevoke = await rawReq('/', {
      Host: 'sebitv.sebilebi.dev',
      'CF-Connecting-IP': '88.1.2.3',
      Cookie: sessCookie,
    });
    assert.equal(afterRevoke.status, 404);
    assert.equal(afterRevoke.body, '');

    const appAfterAkRevoke = await rawReq('/', {
      Host: 'sebitv.sebilebi.dev',
      'CF-Connecting-IP': '109.55.44.33',
      Cookie: appCookie,
    });
    assert.equal(appAfterAkRevoke.status, 404);
    assert.equal(appAfterAkRevoke.body, '');
  } finally {
    app.server.close();
    app.db.close();
    mockJellyfin.close();
    mockAuthentik.close();
    if (prevDataDir === undefined) delete process.env.DATA_DIR;
    else process.env.DATA_DIR = prevDataDir;
    if (prevMediaRoot === undefined) delete process.env.MEDIA_ROOT;
    else process.env.MEDIA_ROOT = prevMediaRoot;
    if (prevJfUrl === undefined) delete process.env.JELLYFIN_URL;
    else process.env.JELLYFIN_URL = prevJfUrl;
    if (prevReverify === undefined) delete process.env.AUTHENTIK_REVERIFY_SECONDS;
    else process.env.AUTHENTIK_REVERIFY_SECONDS = prevReverify;
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

test('v1.8.0: Aislamiento multi-usuario por perfil, activación instantánea por hardlink (0 doble descarga) y ventana [N-1, N, N+1] multi-usuario', async () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'sebitv-multiuser-test-'));
  const mediaRoot = path.join(tmpDir, 'library');
  const dataDir = path.join(tmpDir, 'config');
  fs.mkdirSync(mediaRoot, { recursive: true });
  fs.mkdirSync(dataDir, { recursive: true });

  const db = new SebiDatabase(path.join(dataDir, 'sebitv.sqlite'));
  db.setSetting('multiUserMigratedV1', '1');

  let activeSessionsMock = [];
  let qbitDeleteCalls = 0;
  let indexerSearchCalls = 0;

  const mockJellyfin = {
    ensureBootstrap: async () => {},
    notifyMediaUpdated: async () => {},
    refreshLibraries: async () => {},
    refreshItem: async () => {},
    findItemByTmdb: async () => null,
    getActiveSessions: async () => activeSessionsMock,
  };
  const mockQbit = {
    deleteTorrent: async () => {
      qbitDeleteCalls++;
    },
  };
  const mockIndexers = {
    searchNyaa: async () => {
      indexerSearchCalls++;
      return [];
    },
  };

  const { SebiEngine } = await import('../src/engine.js');
  const { getPreferences, savePreferences } = await import('../src/preferences.js');

  const engine = new SebiEngine({
    getConfig: () => ({
      mediaRoot,
      jellyfinMediaRoot: '/data/media',
      downloadsRoot: path.join(tmpDir, 'downloads'),
      windowBehind: 1,
      windowAhead: 1,
      movieRetentionHours: 48,
      pollIntervalSeconds: 5,
    }),
    db,
    catalog: {},
    indexers: mockIndexers,
    qbit: mockQbit,
    jellyfin: mockJellyfin,
  });

  try {
    // 1. Crear Naruto en _pool y simular que Sebilebi tiene descargados los capítulos 1..5 y ya vio el Cap 1
    const poolShowDir = path.join(mediaRoot, '_pool', 'anime', 'Naruto (2002)');
    fs.mkdirSync(path.join(poolShowDir, 'Season 01'), { recursive: true });
    const item = db.upsertCatalogItem({
      tmdbId: 46260,
      mediaType: 'tv',
      isAnime: true,
      title: 'Naruto',
      originalTitle: 'NARUTO',
      year: 2002,
      folderPath: poolShowDir,
      searchTitles: ['Naruto'],
    });
    db.upsertSeason({ itemId: item.id, seasonNumber: 1, title: 'Temporada 1', episodeCount: 5 });

    const epIds = [];
    for (let n = 1; n <= 5; n++) {
      db.upsertEpisode({
        itemId: item.id,
        seasonNumber: 1,
        episodeNumber: n,
        absNumber: n,
        isSpecial: false,
        title: `Capítulo ${n}`,
      });
      const epRow = db.getEpisodeByCoords(item.id, 1, n);
      const poolEpFile = path.join(poolShowDir, 'Season 01', `Naruto - S01E0${n}.mkv`);
      fs.writeFileSync(poolEpFile, `FAKE_MKV_DATA_EP_${n}`);
      if (n === 1) {
        fs.writeFileSync(poolEpFile.replace(/\.mkv$/, '.Estilo uniforme.es.default.ass'), [
          'Style: Default,Arial,23,&H00FFFFFF,&H00FFFFFF,&H00000000,&H80000000,0,0,0,0,100,100,0,0,1,2,0.6,2,26,26,21,1',
          'Dialogue: 0,0:00:00.25,0:00:01.75,Default,,0,0,0,,Hola',
        ].join('\n'));
      }
      db.updateEpisodeState(epRow.id, {
        status: 'available',
        filePath: poolEpFile,
        torrentHash: `hash-ep-${n}`,
      });
      await engine.linkEpisodeForUser('user-sebilebi', item, db.getEpisodeById(epRow.id), { notify: false });
      epIds.push(epRow.id);
    }
    db.setUserEpisodeState('user-sebilebi', epIds[0], item.id, { watched: true });

    // 2. Otro usuario (iCasen) entra: su carpeta personal está vacía, NO le sale Visto, pero SebiTV detecta que ya está en caché ('cached')
    const icasenShowDir = engine.getUserItemFolderPath('user-icasen', item);
    assert.equal(fs.existsSync(icasenShowDir), false);

    const viewForSebi = await engine.getRichCatalogItem(item.id, { userId: 'user-sebilebi' });
    const viewForIcasenBefore = await engine.getRichCatalogItem(item.id, { userId: 'user-icasen' });

    assert.equal(viewForSebi.episodes[0].status, 'available');
    assert.equal(viewForSebi.episodes[0].watched, true);

    assert.equal(viewForIcasenBefore.episodes[0].status, 'cached');
    assert.equal(viewForIcasenBefore.episodes[0].poolAvailable, true);
    assert.equal(viewForIcasenBefore.episodes[0].linkedForUser, false);
    assert.equal(viewForIcasenBefore.episodes[0].watched, false);

    // 3. Preferencias independientes por cuenta
    savePreferences(db, { anime: { videoQuality: '4k' }, subtitleAppearance: { size: 30, color: '#FFD700', position: 'top', bold: true } }, 'user-icasen');
    assert.equal(getPreferences(db, 'user-icasen').anime.videoQuality, '4k');
    assert.equal(getPreferences(db, 'user-sebilebi').anime.videoQuality, '1080p');
    const defaults = getPreferences(db, 'user-sebilebi').subtitleAppearance;
    assert.equal(defaults.size, 23);
    const invalid = savePreferences(db, { subtitleAppearance: { size: 300, color: '#fffff\n', font: 'Line\n,break' } }, 'user-icasen');
    assert.equal(invalid.subtitleAppearance.size, 30);
    assert.equal(invalid.subtitleAppearance.color, '#ffd700');
    assert.equal(invalid.subtitleAppearance.font, 'Arial');

    // 4. iCasen pulsa Descargar/Activar en el Capítulo 1 -> se enlaza por hardlink en 0 s SIN buscar ni descargar torrents otra vez
    await engine.requestEpisodeDownload(epIds[0], { userId: 'user-icasen' });
    assert.equal(indexerSearchCalls, 0);

    const poolEp1Path = db.getEpisodeById(epIds[0]).file_path;
    const icasenEp1Path = engine.getUserEpisodeFilePath('user-icasen', item, db.getEpisodeById(epIds[0]));
    assert.equal(fs.existsSync(icasenEp1Path), true);
    assert.equal(fs.statSync(poolEp1Path).ino, fs.statSync(icasenEp1Path).ino); // Mismo inodo físico (0 MB extra)
    const subtitlePath = (video) => video.replace(/\.mkv$/, '.Estilo uniforme.es.default.ass');
    const poolSubtitle = subtitlePath(poolEp1Path);
    const personalized = subtitlePath(icasenEp1Path);
    const sebiSubtitle = subtitlePath(engine.getUserEpisodeFilePath('user-sebilebi', item, db.getEpisodeById(epIds[0])));
    assert.match(fs.readFileSync(personalized, 'utf8'), /Style: Default,Arial,30,&H0000D7FF,.*,&H80000000,-1,0,0,0,100,100,0,0,1,2,0.6,8,/);
    assert.match(fs.readFileSync(personalized, 'utf8'), /Dialogue: 0,0:00:00.25,0:00:01.75,Default,,0,0,0,,Hola/);
    assert.match(fs.readFileSync(sebiSubtitle, 'utf8'), /Style: Default,Arial,23,&H00FFFFFF/);
    savePreferences(db, { subtitleAppearance: { size: 46 } }, 'user-icasen');
    engine.applySubtitleAppearanceForUser('user-icasen');
    assert.match(fs.readFileSync(personalized, 'utf8'), /Style: Default,Arial,46,&H0000D7FF/);
    savePreferences(db, { subtitleAppearance: defaults }, 'user-icasen');
    engine.applySubtitleAppearanceForUser('user-icasen');
    assert.equal(fs.statSync(personalized).ino, fs.statSync(poolSubtitle).ino);

    const viewForIcasenAfter = await engine.getRichCatalogItem(item.id, { userId: 'user-icasen' });
    assert.equal(viewForIcasenAfter.episodes[0].status, 'available');
    assert.equal(viewForIcasenAfter.episodes[0].watched, false);

    // 5. Ventana deslizante multi-usuario: Sebilebi salta al Capítulo 5 -> desenlaza 1, 2, 3 de Sebilebi,
    //    BORRA de _pool el 2 y el 3 (nadie los usa), pero CONSERVA en _pool el Capítulo 1 porque iCasen lo tiene activo
    activeSessionsMock = [
      {
        UserId: 'user-sebilebi',
        UserName: 'Sebilebi',
        NowPlayingItem: {
          Type: 'Episode',
          Path: engine.getUserEpisodeFilePath('user-sebilebi', item, db.getEpisodeById(epIds[4])),
          ParentIndexNumber: 1,
          IndexNumber: 5,
        },
      },
    ];
    await engine.enforceSlidingWindowFromSessions();

    assert.equal(fs.existsSync(engine.getUserEpisodeFilePath('user-sebilebi', item, db.getEpisodeById(epIds[0]))), false);
    assert.equal(fs.existsSync(icasenEp1Path), true); // iCasen conserva su Cap 1 intacto
    assert.equal(fs.existsSync(poolEp1Path), true); // _pool conserva Cap 1
    assert.equal(db.getEpisodeById(epIds[1]).status, 'missing'); // Cap 2 sí se liberó del disco
    assert.equal(db.getEpisodeById(epIds[2]).status, 'missing'); // Cap 3 sí se liberó del disco
    assert.equal(qbitDeleteCalls, 2);

    // 6. Cuando iCasen también quita el Cap 1 de su perfil -> 0 usuarios restantes -> ahora sí se libera de _pool y qBittorrent
    activeSessionsMock = [];
    await engine.deleteEpisodeMedia(epIds[0], { userId: 'user-icasen' });
    assert.equal(fs.existsSync(icasenEp1Path), false);
    assert.equal(fs.existsSync(poolEp1Path), false);
    assert.equal(db.getEpisodeById(epIds[0]).status, 'missing');
    assert.equal(qbitDeleteCalls, 3);
  } finally {
    db.close();
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

test('v1.8.1 (Narnia 1 y 2): acepta AVI Dual sin etiquetas ISO, parsea Peerflix, rescata semillas vivas UDP y limpia hashes rechazados al reintentar', async () => {
  // 1. AVI Dual Castellano+Inglés (ambas pistas sin etiqueta ISO language='', típico de MejorTorrent/LoKoTorrents)
  const aviDualUntagged = [
    { codec_type: 'video', codec_name: 'mpeg4' },
    { codec_type: 'audio', codec_name: 'ac3', tags: {} },
    { codec_type: 'audio', codec_name: 'ac3', tags: {} },
  ];
  const aviEval = evaluateMediaStreams(aviDualUntagged, { isAnime: false });
  assert.equal(aviEval.valid, true);
  assert.equal(aviEval.preferredAudioTrackNumber, 1);
  assert.equal(aviEval.disableAllFullSubs, true);

  // Pero si tiene pistas etiquetadas en inglés/italiano únicamente -> sigue rechazándose
  const engOnlyDual = [
    { codec_type: 'video' },
    { codec_type: 'audio', tags: { language: 'eng', title: 'English 5.1' } },
    { codec_type: 'audio', tags: { language: 'eng', title: 'Commentary' } },
  ];
  assert.equal(evaluateMediaStreams(engOnlyDual, { isAnime: false }).valid, false);

  // 2. Parser de Peerflix (🌐 Tracker + limpieza de etiqueta falsa "Peerflix 1080p" sobre BDrip XviD .avi)
  const peerflixParsed = parseTorrentioStreams(
    [
      {
        name: 'Peerflix 1080p',
        title:
          'Las crónicas de Narnia El príncipe Caspian (2008 fantastico) BDrip XviD Castellano\nLas crónicas de Narnia El príncipe Caspian (2008 fantastico) BDrip XviD Castellano.avi\n🇪🇸\n  👤 2 💾 1.89 GB 🌐 Peerflix',
        infoHash: '7d733ce485715ab481f2d96e4273e18289ca2762',
        fileIdx: 0,
        sources: ['tracker:udp://tracker.opentrackr.org:1337/announce'],
      },
      {
        name: 'Peerflix 720p',
        title:
          'Las cronicas de Narnia.El principe Caspian[HDrip][AC3 Spanish-English][www.lokotorrents.com]\nLas cronicas de Narnia- El principe Caspian.avi\n🇪🇸\n  👤 1 💾 1.81 GB 🌐 Peerflix',
        infoHash: '93cf9ea6e2e6b431abb9c62947ee67df56d08251',
        fileIdx: 0,
        sources: ['tracker:udp://tracker.opentrackr.org:1337/announce'],
      },
    ],
    { providerPrefix: 'peerflix' }
  );
  assert.equal(peerflixParsed.length, 2);
  assert.equal(peerflixParsed[0].source, 'peerflix:Peerflix');
  assert.equal(inspectReleaseLanguages(peerflixParsed[0].title).resolution, 'SD'); // No engañar con 1080p en XviD AVI
  assert.equal(inspectReleaseLanguages(peerflixParsed[1].title).hasVerifiedCastellano, true); // lokotorrents verificado

  // 3. Flujo de motor para Narnia 2 (El príncipe Caspian):
  //    - Torrentio reporta 1 seed en DVD-Screener muerto y 0 (desactualizado) en LoKoTorrents
  //    - Peerflix + búsquedas ASCII sin tildes en Apibay/Knaben + scrape UDP colocan el torrent vivo en #1
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'sebitv-narnia-test-'));
  const db = new SebiDatabase(path.join(tmpDir, 'sebitv.sqlite'));
  db.setSetting('multiUserMigratedV1', '1');
  const seenKnabenQueries = [];
  const seenApibayQueries = [];

  const mockIndexers = {
    searchTorrentioByImdb: async () => [
      {
        source: 'imdb:ThePirateBay',
        matchedExactImdbEpisode: true,
        title:
          'Torrentio SCR — Las Cronicas De Narnia 2 El Principe Caspian [DVD-Screener] [Spa | 👤 1 💾 1.02 GB ⚙️ ThePirateBay | 🇪🇸',
        seeders: 1,
        sizeBytes: 1.02e9,
        infoHash: '70b115ff30b1434cc7aced7db350eabf69f0cfb9',
        magnet: 'magnet:?xt=urn:btih:70b115ff30b1434cc7aced7db350eabf69f0cfb9',
      },
      {
        source: 'imdb:ThePirateBay',
        matchedExactImdbEpisode: true,
        title:
          'Torrentio HDRip — Las cronicas de Narnia.El principe Caspian[HDrip][AC3 Spanish-En | Las cronicas de Narnia- El principe Caspian.avi | 👤 0 💾 1.81 GB ⚙️ ThePirateBay | 🇬🇧 / 🇪🇸',
        seeders: 0,
        sizeBytes: 1.81e9,
        infoHash: '93cf9ea6e2e6b431abb9c62947ee67df56d08251',
        magnet: 'magnet:?xt=urn:btih:93cf9ea6e2e6b431abb9c62947ee67df56d08251',
      },
    ],
    searchPeerflixByImdb: async () => peerflixParsed,
    searchExt: async () => [],
    searchKnaben: async (q) => {
      seenKnabenQueries.push(q);
      return [];
    },
    searchApibay: async (q) => {
      seenApibayQueries.push(q);
      return [];
    },
    searchProwlarr: async () => [],
    scrapeUdpSeeders: async (hashes) => {
      const m = new Map();
      if (hashes.includes('93cf9ea6e2e6b431abb9c62947ee67df56d08251')) {
        m.set('93cf9ea6e2e6b431abb9c62947ee67df56d08251', { seeders: 2, leechers: 1 });
      }
      return m;
    },
    resolvePlayablePayload: async (c) => ({ magnet: c.magnet, infoHash: c.infoHash }),
  };

  const { SebiEngine } = await import('../src/engine.js');
  const engine = new SebiEngine({
    getConfig: () => ({
      mediaRoot: path.join(tmpDir, 'library'),
      jellyfinMediaRoot: '/data/media',
      downloadsRoot: path.join(tmpDir, 'downloads'),
      windowBehind: 1,
      windowAhead: 1,
      movieRetentionHours: 48,
      pollIntervalSeconds: 5,
    }),
    db,
    catalog: {},
    indexers: mockIndexers,
    qbit: {},
    jellyfin: { findItemByTmdb: async () => null },
  });

  try {
    const n2Item = db.upsertCatalogItem({
      tmdbId: 2454,
      mediaType: 'movie',
      isAnime: false,
      imdbId: 'tt0499448',
      title: 'Las crónicas de Narnia: El príncipe Caspian',
      originalTitle: 'The Chronicles of Narnia: Prince Caspian',
      year: 2008,
      folderPath: path.join(tmpDir, 'library', '_pool', 'movies', 'Narnia 2 (2008)'),
      searchTitles: [
        'Las crónicas de Narnia: El príncipe Caspian',
        'The Chronicles of Narnia: Prince Caspian',
        'Prince Caspian',
      ],
    });

    const rankedN2 = await engine.searchMovieCandidates(n2Item);
    assert.ok(rankedN2.length >= 2);
    assert.equal(rankedN2[0].infoHash, '93cf9ea6e2e6b431abb9c62947ee67df56d08251'); // El torrent vivo verificado por UDP sube a #1
    assert.ok(seenKnabenQueries.includes('Las cronicas de Narnia El principe Caspian')); // Búsqueda ASCII sin tildes ni ":" ni "Castellano" forzado
    assert.ok(seenApibayQueries.includes('El principe Caspian')); // Subtítulo distintivo ASCII en Apibay

    // 4. Rescate UDP cuando Peerflix falla y Torrentio tiene 👤 0 desactualizado en el único torrent vivo
    mockIndexers.searchPeerflixByImdb = async () => [];
    const rescuedN2 = await engine.searchMovieCandidates(n2Item);
    assert.equal(rescuedN2[0].infoHash, '93cf9ea6e2e6b431abb9c62947ee67df56d08251');

    // 5. Reintento manual desde estado 'error' limpia rejected_hashes_json antiguos (como Narnia 1 tras el falso rechazo AVI)
    db.updateMovieDownloadState(n2Item.id, {
      status: 'error',
      rejectedHashesJson: JSON.stringify(['93cf9ea6e2e6b431abb9c62947ee67df56d08251']),
    });
    engine.qbit = {
      addTorrent: async () => {},
      waitForFilesMetadata: async () => [{ index: 0, name: 'Las cronicas de Narnia- El principe Caspian.avi', size: 1.8e9, progress: 0 }],
      selectOnlyNeededFiles: async () => {},
      deleteTorrent: async () => {},
    };
    const retried = await engine.requestMovieDownload(2454, { resetRejected: true });
    assert.equal(retried.status, 'downloading');
    assert.equal(retried.torrent_hash, '93cf9ea6e2e6b431abb9c62947ee67df56d08251');
  } finally {
    db.close();
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

test('v1.8.2: Pausar todas, Reanudar todas y Cancelar todas eliminan el 100% de archivos parciales (50%, .!qB, .parts) sin tocar capítulos ya instalados', async () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'sebitv-pause-cancel-test-'));
  const db = new SebiDatabase(path.join(tmpDir, 'sebitv.sqlite'));
  db.setSetting('multiUserMigratedV1', '1');

  const downloadsRoot = path.join(tmpDir, 'downloads');
  const mediaRoot = path.join(tmpDir, 'library');
  fs.mkdirSync(downloadsRoot, { recursive: true });
  fs.mkdirSync(mediaRoot, { recursive: true });

  const pausedCalls = [];
  const resumedCalls = [];
  const deletedTorrents = [];
  const packHash = 'aaaa1111bbbb2222cccc3333dddd4444eeee5555';
  const movieHash = 'ffff6666aaaa7777bbbb8888cccc9999dddd0000';

  const packFiles = [
    { index: 0, name: 'Naruto.S01.Pack/Naruto - S01E01.mkv', size: 800e6, progress: 1 },
    { index: 1, name: 'Naruto.S01.Pack/Naruto - S01E02.mkv', size: 800e6, progress: 0.5 },
    { index: 2, name: 'Naruto.S01.Pack/Naruto - S01E03.mkv', size: 800e6, progress: 0.25 },
  ];
  const movieFiles = [{ index: 0, name: 'Inception.2010.1080p.Castellano.mkv', size: 4e9, progress: 0.5 }];

  const mockQbit = {
    getTorrentByHash: async (h) => ({ hash: h.toLowerCase(), state: 'pausedDL' }),
    getTorrentFiles: async (h) => {
      if (h.toLowerCase() === packHash) return packFiles;
      if (h.toLowerCase() === movieHash) return movieFiles;
      return [];
    },
    selectOnlyNeededFiles: async () => {},
    pauseTorrents: async (hashes) => {
      pausedCalls.push(...hashes);
    },
    resumeTorrents: async (hashes) => {
      resumedCalls.push(...hashes);
    },
    deleteTorrent: async (h, deleteFiles) => {
      deletedTorrents.push({ hash: h.toLowerCase(), deleteFiles });
    },
  };

  const { SebiEngine } = await import('../src/engine.js');
  const engine = new SebiEngine({
    getConfig: () => ({
      mediaRoot,
      jellyfinMediaRoot: '/data/media',
      downloadsRoot,
      windowBehind: 1,
      windowAhead: 1,
      movieRetentionHours: 48,
      pollIntervalSeconds: 5,
    }),
    db,
    catalog: {},
    indexers: {
      searchTorrentioByImdb: async () => [],
      searchNyaa: async () => [],
      searchNyaaNonEnglish: async () => [],
      searchKnaben: async () => [],
      searchApibay: async () => [],
      searchExt: async () => [],
      searchProwlarr: async () => [],
    },
    qbit: mockQbit,
    jellyfin: {
      findItemByTmdb: async () => null,
      notifyMediaUpdated: async () => {},
      refreshLibraries: async () => {},
    },
  });

  try {
    const show = db.upsertCatalogItem({
      tmdbId: 46260,
      mediaType: 'tv',
      isAnime: true,
      imdbId: 'tt0409591',
      title: 'Naruto',
      originalTitle: 'Naruto',
      year: 2002,
      folderPath: path.join(mediaRoot, '_pool', 'anime', 'Naruto (2002)'),
      searchTitles: ['Naruto'],
    });
    db.upsertSeason({ itemId: show.id, seasonNumber: 1, title: 'Temporada 1', episodeCount: 5 });
    const epIds = [];
    for (let e = 1; e <= 5; e++) {
      db.upsertEpisode({ itemId: show.id, seasonNumber: 1, episodeNumber: e, absNumber: e, title: `Cap ${e}` });
      epIds.push(db.getEpisodeByCoords(show.id, 1, e).id);
    }

    // Crear en disco la carpeta del pack en /downloads:
    // - Cap 1 ya instalado (100% hardlinkeado en _pool y en carpeta personal de Sebilebi)
    // - Cap 2 al 50% parcial + .!qB
    // - Cap 3 al 25% parcial + .!qB + archivo .parts de libtorrent
    const packDir = path.join(downloadsRoot, 'Naruto.S01.Pack');
    fs.mkdirSync(packDir, { recursive: true });
    const dlEp1 = path.join(packDir, 'Naruto - S01E01.mkv');
    const dlEp2 = path.join(packDir, 'Naruto - S01E02.mkv');
    const dlEp2Qb = `${dlEp2}.!qB`;
    const dlEp3 = path.join(packDir, 'Naruto - S01E03.mkv');
    const dlParts = path.join(packDir, `.${packHash}.parts`);
    fs.writeFileSync(dlEp1, 'FULL_VIDEO_EPISODE_1_VALIDATED');
    fs.writeFileSync(dlEp2, 'HALF_50_PERCENT_PARTIAL_EP2');
    fs.writeFileSync(dlEp2Qb, 'HALF_50_PERCENT_QB_TEMP_EP2');
    fs.writeFileSync(dlEp3, 'QUARTER_25_PERCENT_PARTIAL_EP3');
    fs.writeFileSync(dlParts, 'LIBTORRENT_BOUNDARY_PARTS');

    const poolEp1Dir = path.join(show.folder_path, 'Season 01');
    fs.mkdirSync(poolEp1Dir, { recursive: true });
    const poolEp1 = path.join(poolEp1Dir, 'Naruto - S01E01.mkv');
    fs.linkSync(dlEp1, poolEp1);
    db.updateEpisodeState(epIds[0], {
      status: 'available',
      statusMessage: 'Disponible en Jellyfin',
      progress: 100,
      pinned: true,
      torrentHash: packHash,
      torrentFileIndex: 0,
      torrentIsPack: true,
      filePath: poolEp1,
    });
    await engine.linkEpisodeForUser('user-sebilebi', show, db.getEpisodeById(epIds[0]), { notify: false });
    db.setUserSeasonPinned('user-sebilebi', show.id, 1, true);

    // Cap 2 (50%) y Cap 3 (25%) descargándose; Cap 4 y Cap 5 en cola ('queued')
    db.updateEpisodeState(epIds[1], {
      status: 'downloading',
      statusMessage: 'Descargando 50%',
      progress: 50,
      downloadSpeed: 1_500_000,
      torrentHash: packHash,
      torrentFileIndex: 1,
      torrentIsPack: true,
    });
    db.setUserEpisodeState('user-sebilebi', epIds[1], show.id, { wanted: true, pinned: true });

    db.updateEpisodeState(epIds[2], {
      status: 'downloading',
      statusMessage: 'Descargando 25%',
      progress: 25,
      downloadSpeed: 900_000,
      torrentHash: packHash,
      torrentFileIndex: 2,
      torrentIsPack: true,
    });
    db.setUserEpisodeState('user-sebilebi', epIds[2], show.id, { wanted: true, pinned: true });

    for (const qId of [epIds[3], epIds[4]]) {
      db.updateEpisodeState(qId, { status: 'queued', statusMessage: 'En cola', progress: 0 });
      db.setUserEpisodeState('user-sebilebi', qId, show.id, { wanted: true, pinned: true });
    }

    // También una película al 50% en descarga
    const mov = db.upsertCatalogItem({
      tmdbId: 27205,
      mediaType: 'movie',
      isAnime: false,
      imdbId: 'tt1375666',
      title: 'Origen',
      originalTitle: 'Inception',
      year: 2010,
      folderPath: path.join(mediaRoot, '_pool', 'movies', 'Origen (2010)'),
      searchTitles: ['Origen', 'Inception'],
    });
    const dlMov = path.join(downloadsRoot, 'Inception.2010.1080p.Castellano.mkv');
    fs.writeFileSync(`${dlMov}.!qB`, 'MOVIE_50_PERCENT_PARTIAL_DATA');
    db.updateMovieDownloadState(mov.id, {
      status: 'downloading',
      statusMessage: 'Descargando 50%',
      progress: 50,
      torrentHash: movieHash,
      torrentFileIndex: 0,
    });
    db.setUserItemState('user-sebilebi', mov.id, { wanted: true });

    // 1. Pausar todas -> pausa torrents activos y congela capítulos en descarga y en cola, sin tocar Cap 1 ('available')
    const pRes = await engine.pauseAllDownloads({ userId: 'user-sebilebi' });
    assert.equal(pRes.pausedCount, 5); // Ep 2, 3, 4, 5 + Película
    assert.equal(db.getEpisodeById(epIds[0]).status, 'available');
    assert.equal(db.getEpisodeById(epIds[1]).status, 'paused');
    assert.equal(db.getEpisodeById(epIds[1]).progress, 50);
    assert.equal(db.getEpisodeById(epIds[3]).status, 'paused');
    assert.equal(db.getCatalogItemById(mov.id).status, 'paused');
    assert.ok(pausedCalls.includes(packHash));
    assert.ok(pausedCalls.includes(movieHash));

    // 2. Reanudar todas -> reanuda Cap 2, Cap 3 y Película en qBittorrent, y devuelve Cap 4 y 5 a cola
    //    (anulamos #drainQueuedEpisodes simulando queueDrainRunning=true para inspeccionar el estado exacto antes de buscar)
    engine.queueDrainRunning = true;
    const rRes = await engine.resumeAllDownloads({ userId: 'user-sebilebi' });
    assert.equal(rRes.resumedCount, 5);
    assert.equal(db.getEpisodeById(epIds[1]).status, 'downloading');
    assert.equal(db.getEpisodeById(epIds[2]).status, 'downloading');
    assert.equal(db.getEpisodeById(epIds[3]).status, 'queued');
    assert.equal(db.getCatalogItemById(mov.id).status, 'downloading');
    assert.ok(resumedCalls.includes(packHash));
    assert.ok(resumedCalls.includes(movieHash));

    // 3. Cancelación individual del Cap 2 (50%) mientras el Cap 3 (25%) sigue activo en el mismo pack:
    //    borra el 50% parcial y el .!qB del Cap 2 sin borrar el Cap 3 ni el Cap 1
    await engine.cancelDownload({ kind: 'episode', id: epIds[1], userId: 'user-sebilebi' });
    assert.equal(db.getEpisodeById(epIds[1]).status, 'missing');
    assert.equal(db.getEpisodeById(epIds[1]).progress, 0);
    assert.equal(fs.existsSync(dlEp2), false);
    assert.equal(fs.existsSync(dlEp2Qb), false);
    assert.equal(fs.existsSync(dlEp3), true); // Cap 3 sigue descargándose
    assert.equal(deletedTorrents.length, 0); // El pack sigue vivo para Cap 3

    // 4. Cancelar todas -> cancela Cap 3 (25%), Cap 4-5 (en cola) y Película (50%):
    //    - Elimina 100% de archivos residuales en /downloads (.mkv parcial, .!qB, .parts y subcarpeta vacía del pack)
    //    - Mantiene el Cap 1 YA INSTALADO ('available') 100% intacto y fijado en _pool y en el perfil de Sebilebi
    const cRes = await engine.cancelAllDownloads({ userId: 'user-sebilebi' });
    assert.equal(cRes.cancelledCount, 4); // Ep 3, 4, 5 + Película
    assert.equal(fs.existsSync(dlEp3), false);
    assert.equal(fs.existsSync(dlParts), false);
    assert.equal(fs.existsSync(packDir), false); // Carpeta del pack limpia por completo
    assert.equal(fs.existsSync(`${dlMov}.!qB`), false); // Película al 50% limpia por completo
    assert.equal(deletedTorrents.length, 2);
    assert.ok(deletedTorrents.every((d) => d.deleteFiles === true));

    // Verificar que el Cap 1 ya instalado NO se tocó en absoluto
    const ep1After = db.getEpisodeById(epIds[0]);
    const sebiEp1Path = engine.getUserEpisodeFilePath('user-sebilebi', show, ep1After);
    assert.equal(ep1After.status, 'available');
    assert.equal(fs.existsSync(poolEp1), true);
    assert.equal(fs.readFileSync(poolEp1, 'utf8'), 'FULL_VIDEO_EPISODE_1_VALIDATED');
    assert.equal(fs.existsSync(sebiEp1Path), true);
    assert.equal(db.isEpisodePinnedForUser('user-sebilebi', ep1After), true);
    assert.equal(db.isEpisodePinnedForUser('user-sebilebi', db.getEpisodeById(epIds[1])), false);
    assert.equal(db.getActiveEpisodeDownloads().length, 0);
    assert.equal(db.getActiveMovieDownloads().length, 0);
  } finally {
    engine.queueDrainRunning = false;
    db.close();
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

test('v1.8.3: Logs y Ajustes solo son visibles y accesibles para cuentas de Jellyfin con permisos de administrador', async () => {
  const httpMod = await import('node:http');
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'sebitv-admin-rbac-test-'));
  const prevDataDir = process.env.DATA_DIR;
  const prevMediaRoot = process.env.MEDIA_ROOT;
  const prevDlRoot = process.env.DOWNLOADS_ROOT;
  const prevJfUrl = process.env.JELLYFIN_URL;

  const mockJf = httpMod.createServer((req, res) => {
    const tok = req.headers['x-emby-token'] || '';
    if (req.url === '/System/Info/Public') {
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ Id: 'srv-1', ServerName: 'SebiTV', Version: '12.4.0' }));
      return;
    }
    if (req.url === '/Users/Me') {
      if (tok === 'tok-admin-sebi') {
        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.end(
          JSON.stringify({
            Id: '11111111-2222-3333-4444-555555555555',
            Name: 'Sebilebi',
            Policy: { IsAdministrator: true, IsDisabled: false },
          })
        );
        return;
      }
      if (tok === 'tok-guest-amigo') {
        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.end(
          JSON.stringify({
            Id: 'aaaaaaaa-bbbb-cccc-dddd-eeeeeeeeeeee',
            Name: 'Amigo',
            Policy: { IsAdministrator: false, IsDisabled: false },
          })
        );
        return;
      }
      res.writeHead(401);
      res.end();
      return;
    }
    if (req.url === '/Users') {
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify([]));
      return;
    }
    if (req.url?.startsWith('/Library/Refresh')) {
      res.writeHead(204);
      res.end();
      return;
    }
    res.writeHead(404);
    res.end();
  });

  await new Promise((r) => mockJf.listen(0, '127.0.0.1', r));
  const jfPort = mockJf.address().port;

  process.env.DATA_DIR = path.join(tmpDir, 'config');
  process.env.MEDIA_ROOT = path.join(tmpDir, 'library');
  process.env.DOWNLOADS_ROOT = path.join(tmpDir, 'downloads');
  process.env.JELLYFIN_URL = `http://127.0.0.1:${jfPort}`;

  const app = createSebiApp();
  app.db.setSetting('multiUserMigratedV1', '1');
  await new Promise((r) => app.server.listen(0, '127.0.0.1', r));
  const baseUrl = `http://127.0.0.1:${app.server.address().port}`;

  try {
    // 1. Verificar estado por defecto en sebitv-ui.js: isJellyfinAdmin arranca en false y exige === true
    const uiSource = fs.readFileSync(path.join(process.cwd(), 'jellyfin-web', 'sebitv-ui.js'), 'utf8');
    assert.match(uiSource, /isJellyfinAdmin:\s*false/);
    assert.equal(uiSource.includes('state.isJellyfinAdmin !== false'), false);

    // 2. El administrador inicia sesión -> /api/jellyfin-auth devuelve isAdmin: true
    const adminAuthRes = await fetch(`${baseUrl}/api/jellyfin-auth`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ accessToken: 'tok-admin-sebi', userId: '11111111-2222-3333-4444-555555555555' }),
    });
    const adminAuth = await adminAuthRes.json();
    assert.equal(adminAuth.ok, true);
    assert.equal(adminAuth.isAdmin, true);

    // 3. Un usuario registrado SIN permisos de administrador inicia sesión -> isAdmin: false (incluso pasando un userId ajeno/antiguo)
    const guestAuthRes = await fetch(`${baseUrl}/api/jellyfin-auth`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ accessToken: 'tok-guest-amigo', userId: '11111111-2222-3333-4444-555555555555' }),
    });
    const guestAuth = await guestAuthRes.json();
    assert.equal(guestAuth.ok, true);
    assert.equal(guestAuth.isAdmin, false);

    // 4. Usuario NO administrador recibe HTTP 403 en /api/logs, /api/logs/raw y GET/POST /api/settings
    for (const ep of ['/api/logs', '/api/logs/raw', '/api/settings']) {
      const rGuest = await fetch(`${baseUrl}${ep}`, {
        headers: { 'X-Jellyfin-Token': 'tok-guest-amigo' },
      });
      assert.equal(rGuest.status, 403, `Se esperaba 403 para usuario no-admin en ${ep}`);

      const rAnon = await fetch(`${baseUrl}${ep}`);
      assert.equal(rAnon.status, 403, `Se esperaba 403 sin token en ${ep}`);
    }

    const postCfgGuest = await fetch(`${baseUrl}/api/settings`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', 'X-Jellyfin-Token': 'tok-guest-amigo' },
      body: JSON.stringify({ windowAhead: 9 }),
    });
    assert.equal(postCfgGuest.status, 403);

    // Pero el usuario NO administrador SÍ puede usar normalmente sus Preferencias y Descargas
    const guestPrefs = await fetch(`${baseUrl}/api/preferences`, {
      headers: { 'X-Jellyfin-Token': 'tok-guest-amigo' },
    });
    assert.equal(guestPrefs.status, 200);
    const guestDefaults = await guestPrefs.json();
    assert.deepEqual(guestDefaults.preferences.subtitleAppearance, guestDefaults.subtitleAppearanceOptions.defaults);
    assert.deepEqual(guestDefaults.subtitleAppearanceOptions.size.scales, [1, 1.25, 1.5, 2]);
    assert.equal(guestDefaults.subtitleAppearanceOptions.size.max, guestDefaults.preferences.subtitleAppearance.size * 2);
    const guestAppearance = await fetch(`${baseUrl}/api/preferences`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', 'X-Jellyfin-Token': 'tok-guest-amigo' },
      body: JSON.stringify({ subtitleAppearance: { size: 28, color: '#ffdd88' } }),
    });
    assert.equal(guestAppearance.status, 200);
    assert.equal((await guestAppearance.json()).preferences.subtitleAppearance.size, 28);
    const spoofedAppearance = await fetch(`${baseUrl}/api/preferences`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', 'X-Jellyfin-User': '11111111-2222-3333-4444-555555555555' },
      body: JSON.stringify({ subtitleAppearance: { size: 30 } }),
    });
    assert.equal(spoofedAppearance.status, 401);
    const spoofedMode = await fetch(`${baseUrl}/api/preferences`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', 'X-Jellyfin-User': '11111111-2222-3333-4444-555555555555' },
      body: JSON.stringify({ subtitleMode: 'original' }),
    });
    assert.equal(spoofedMode.status, 401);
    const adminPreferences = await fetch(`${baseUrl}/api/preferences`, { headers: { 'X-Jellyfin-Token': 'tok-admin-sebi' } });
    assert.equal((await adminPreferences.json()).preferences.subtitleAppearance.size, 23);

    // 5. El usuario ADMINISTRADOR sí tiene acceso completo (200 OK) a /api/logs, /api/logs/raw y /api/settings
    for (const ep of ['/api/logs', '/api/logs/raw', '/api/settings']) {
      const rAdmin = await fetch(`${baseUrl}${ep}`, {
        headers: { 'X-Jellyfin-Token': 'tok-admin-sebi' },
      });
      assert.equal(rAdmin.status, 200, `Se esperaba 200 para admin en ${ep}`);
    }
  } finally {
    app.engine.stop();
    await new Promise((r) => app.server.close(r));
    app.db.close();
    await new Promise((r) => mockJf.close(r));
    if (prevDataDir === undefined) delete process.env.DATA_DIR;
    else process.env.DATA_DIR = prevDataDir;
    if (prevMediaRoot === undefined) delete process.env.MEDIA_ROOT;
    else process.env.MEDIA_ROOT = prevMediaRoot;
    if (prevDlRoot === undefined) delete process.env.DOWNLOADS_ROOT;
    else process.env.DOWNLOADS_ROOT = prevDlRoot;
    if (prevJfUrl === undefined) delete process.env.JELLYFIN_URL;
    else process.env.JELLYFIN_URL = prevJfUrl;
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

test('v1.8.4: Reproducción Android ExoPlayer con token rotado/DeviceId compuesto (OsK4r.exe), desambiguación Pokémon 1997, capítulos futuros y cooldown ext.to', async () => {
  const httpMod = await import('node:http');
  const { RemoteAuthGate } = await import('../src/remote-gate.js');
  const { JellyfinClient } = await import('../src/jellyfin.js');
  const { IndexerHub } = await import('../src/indexers.js');

  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'sebitv-v184-test-'));
  const db = new SebiDatabase(path.join(tmpDir, 'sebitv.sqlite'));

  let usersMeAuthHeaderSawEngine = false;
  const mockJf = httpMod.createServer((req, res) => {
    const tok = req.headers['x-emby-token'] || '';
    if (req.url === '/System/Info/Public') {
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ Id: 'srv-sebi', ServerName: 'SebiTV', Version: '12.4.0' }));
      return;
    }
    if (req.url === '/Users/Me') {
      if (String(req.headers.authorization || '').includes('SebiTV-Engine')) {
        usersMeAuthHeaderSawEngine = true;
      }
      if (tok === 'tok-osk4r-rotated-exoplayer') {
        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.end(
          JSON.stringify({
            Id: '0687906e10cc4ea98e32ebf6bded9ab6',
            Name: 'OsK4r.exe',
            Policy: { IsAdministrator: false, IsDisabled: false },
          })
        );
        return;
      }
      if (tok === 'tok-unpaired-stranger') {
        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.end(
          JSON.stringify({
            Id: '99999999111122223333444455556666',
            Name: 'NoVinculado',
            Policy: { IsAdministrator: false, IsDisabled: false },
          })
        );
        return;
      }
      res.writeHead(401);
      res.end();
      return;
    }
    if (req.url?.startsWith('/Users/0687906e')) {
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ Id: '0687906e10cc4ea98e32ebf6bded9ab6', Policy: { IsDisabled: false } }));
      return;
    }
    res.writeHead(200, { 'Content-Type': 'application/json' });
    res.end(JSON.stringify({ ok: true }));
  });

  await new Promise((r) => mockJf.listen(0, '127.0.0.1', r));
  const jfPort = mockJf.address().port;

  try {
    const getCfg = () => ({
      jellyfinUrl: `http://127.0.0.1:${jfPort}`,
      authentikClientId: 'sebitv-client',
      authentikAuthorizeUrl: 'https://auth.sebilebi.dev/application/o/authorize/',
      extBaseUrl: `http://127.0.0.1:${jfPort}`,
      extUserAgent: 'SebiTV-Test',
      extCookie: '',
    });
    const jf = new JellyfinClient(getCfg, db);
    const gate = new RemoteAuthGate(db, getCfg, jf);

    // 1. Simular vinculación previa de OsK4r.exe (con UUID con guiones y deviceId corto de WebView)
    db.upsertPairedApp({
      id: 'a0287a899ceef3cc1e4eaec7',
      deviceId: 'aecd621dee22cb89',
      deviceName: 'Redmi+Note+13+Pro',
      appName: 'Jellyfin for Android',
      jfUserId: '0687906e-10cc-4ea9-8e32-ebf6bded9ab6',
      jfUserName: 'OsK4r.exe',
      tokenHash: RemoteAuthGate.sha256Hex('tok-initial-old-quickconnect'),
    });

    const makeMockRes = () => ({
      statusCode: 200,
      headers: {},
      writeHead(code, hdrs = {}) {
        this.statusCode = code;
        this.headers = hdrs;
      },
      end() {},
    });

    // a) ExoPlayer pide /Items/ep1/PlaybackInfo SIN cookies, con Token rotado y DeviceId compuesto (<androidId><dashedUserId>)
    const exoPlaybackReq = {
      method: 'POST',
      url: '/Items/ep1/PlaybackInfo',
      headers: {
        host: 'sebitv.sebilebi.dev',
        'cf-ray': '12345-MAD',
        'user-agent': 'Jellyfin Android/2.7.3 (Linux; Android 14; Redmi Note 13 Pro) ExoPlayerLib/2.19.1',
        authorization:
          'MediaBrowser Client="Jellyfin Android", Device="Redmi Note 13 Pro", DeviceId="aecd621dee22cb890687906e-10cc-4ea9-8e32-ebf6bded9ab6", Version="2.7.3", Token="tok-osk4r-rotated-exoplayer"',
      },
    };
    const res1 = makeMockRes();
    const allowExoInfo = await gate.checkHttpAccess(
      exoPlaybackReq,
      res1,
      new URL('https://sebitv.sebilebi.dev/Items/ep1/PlaybackInfo')
    );
    assert.equal(allowExoInfo, true, 'ExoPlayer PlaybackInfo debe ser autorizado sin devolver 404');
    assert.equal(
      usersMeAuthHeaderSawEngine,
      false,
      'verifyUserToken NO debe enviar cabecera SebiTV-Engine que sobrescriba el DeviceName móvil'
    );

    // b) ExoPlayer / MediaHTTPConnection pide /Videos/ep1/master.m3u8?api_key=... SIN cookies y SIN DeviceId
    const hlsReq = {
      method: 'GET',
      url: '/Videos/ep1/master.m3u8?api_key=tok-osk4r-rotated-exoplayer',
      headers: {
        host: 'sebitv.sebilebi.dev',
        'cf-ray': '12346-MAD',
        'user-agent': 'Dalvik/2.1.0 (Linux; U; Android 14; Redmi Note 13 Pro)',
      },
    };
    const res2 = makeMockRes();
    const allowHls = await gate.checkHttpAccess(
      hlsReq,
      res2,
      new URL('https://sebitv.sebilebi.dev/Videos/ep1/master.m3u8?api_key=tok-osk4r-rotated-exoplayer')
    );
    assert.equal(allowHls, true, 'Stream HLS/directo con api_key de cuenta vinculada debe pasar');

    // c) WebSocket nativo con api_key rotado sin cookies también pasa
    const wsOk = await gate.checkWebSocketAccess({
      url: '/socket?api_key=tok-osk4r-rotated-exoplayer&deviceId=aecd621dee22cb890687906e-10cc-4ea9-8e32-ebf6bded9ab6',
      headers: { host: 'sebitv.sebilebi.dev', 'cf-ray': '12347-MAD' },
    });
    assert.equal(wsOk, true);

    // d) Cuenta sin App vinculada o visitante externo sigue recibiendo Ghost 404 (0 bytes)
    const strangerReq = {
      method: 'GET',
      url: '/Videos/ep1/master.m3u8?api_key=tok-unpaired-stranger',
      headers: { host: 'sebitv.sebilebi.dev', 'cf-ray': '12348-MAD' },
    };
    const resStranger = makeMockRes();
    const allowStranger = await gate.checkHttpAccess(
      strangerReq,
      resStranger,
      new URL('https://sebitv.sebilebi.dev/Videos/ep1/master.m3u8?api_key=tok-unpaired-stranger')
    );
    assert.equal(allowStranger, false);
    assert.equal(resStranger.statusCode, 404);

    // 2. Desambiguación Pokémon (1997, Indigo League) vs Sun & Moon / Master Journeys / S20v2 + [English-Dubbed]
    const engDubLang = inspectReleaseLanguages(
      '[AnimeRG] Pokémon (EP 0001-0059) Indigo League Part 1 [1080p] [English-Dubbed] [Multi-Sub] | 👤 4 ⚙️ NyaaSi | Dubbed / Multi Subs / 🇬🇧'
    );
    assert.equal(engDubLang.hasEngDubOnly, true);
    assert.equal(engDubLang.hasJapaneseAudio, false);

    const pkPool = [
      {
        source: 'imdb:NyaaSi',
        matchedExactImdbEpisode: true,
        title:
          'Torrentio 1080p — [DragsterPS] Pokémon Sun & Moon S01 [1080p] [Multi-Audio] [Multi-Subs] | [DragsterPS] Pokémon Sun & Moon S01E02.mkv | 👤 11 ⚙️ NyaaSi | Multi Audio / Multi Subs',
        seeders: 11,
        sizeBytes: 1e9,
      },
      {
        source: 'imdb:NyaaSi',
        matchedExactImdbEpisode: true,
        title:
          'Torrentio 1080p — Pokemon.Master.Journeys.The.Series.S01.1080p.NF.WEB-DL-NanDesuKa | S01E02.mkv | 👤 4 ⚙️ NyaaSi',
        seeders: 4,
        sizeBytes: 700e6,
      },
      {
        source: 'imdb:NyaaSi',
        matchedExactImdbEpisode: true,
        title:
          'Torrentio 1080p — Pokemon S01-21 Dubbed-Dual Audio | Pokemon Seasons 20-/S20v2/[DragsterPS] Pokémon Sun & Moon S01E02.mkv | 👤 4 ⚙️ NyaaSi | Multi Subs',
        seeders: 4,
        sizeBytes: 1e9,
      },
      {
        source: 'imdb:NyaaSi',
        matchedExactImdbEpisode: true,
        title:
          'Torrentio 1080p — [DragsterPS] Pokémon Indigo League [1080p] [Multi-Audio] [Multi-Subs] [v2] | [DragsterPS] Pokémon Indigo League E02.mkv | 👤 5 ⚙️ NyaaSi | Multi Audio / Multi Subs',
        seeders: 5,
        sizeBytes: 800e6,
      },
    ];
    const pkRanked = scoreAndFilterCandidates(pkPool, {
      isAnime: true,
      mediaType: 'tv',
      acceptedTitles: ['Pokémon', 'Pokemon', 'Pocket Monsters'],
      seasonNumber: 1,
      episodeNumber: 2,
      totalRegularSeasons: 25,
    });
    assert.equal(pkRanked.length, 1);
    assert.match(pkRanked[0].title, /Indigo League/);

    // 3. Capítulos futuros aún no estrenados (ej. Black Clover S02E11..S02E26 en 2027) no entran en prefetch ni cola
    const nowRef = Date.parse('2026-12-04T15:00:00Z');
    assert.equal(isUnreleasedFutureEpisode({ air_date: '2026-12-05' }, nowRef), false);
    assert.equal(isUnreleasedFutureEpisode({ air_date: '2027-03-27' }, nowRef), true);
    const winActions = computeSlidingWindowActions(
      [
        { id: 10, season_number: 2, episode_number: 10, status: 'available', air_date: '2026-12-05' },
        { id: 11, season_number: 2, episode_number: 11, status: 'missing', air_date: '2099-12-12' },
      ],
      10,
      { behind: 1, ahead: 1, isPinnedFn: () => false }
    );
    assert.equal(winActions.prefetch.length, 0);

    // 4. Cooldown de 10 min ante reto Cloudflare 403 en ext.to evita inundar los logs con llamadas repetidas
    let extHits = 0;
    const mockCf = httpMod.createServer((_req, res) => {
      extHits++;
      res.writeHead(403, { 'cf-mitigated': 'challenge', 'Content-Type': 'text/html' });
      res.end('<html>Just a moment...</html>');
    });
    await new Promise((r) => mockCf.listen(0, '127.0.0.1', r));
    const cfPort = mockCf.address().port;
    try {
      let curCookie = '';
      const hub = new IndexerHub(() => ({
        extBaseUrl: `http://127.0.0.1:${cfPort}`,
        extUserAgent: 'SebiTV',
        extCookie: curCookie,
      }));
      await hub.searchExt({ query: 'Black Clover 01', category: 7 });
      await hub.searchExt({ query: 'Black Clover S01E01', category: 7 });
      await hub.searchExt({ query: 'Black Clover Castellano', category: 2 });
      assert.equal(extHits, 1, 'Tras el primer 403 de Cloudflare, las consultas paralelas/sucesivas quedan en pausa sin golpear ext.to');
      curCookie = 'cf_clearance=nueva_cookie';
      await hub.searchExt({ query: 'Black Clover 01', category: 7 });
      assert.equal(extHits, 2, 'Al configurar una nueva cookie en Ajustes se reactiva al instante');
    } finally {
      await new Promise((r) => mockCf.close(r));
    }
  } finally {
    db.close();
    await new Promise((r) => mockJf.close(r));
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

test('v1.8.5 (Solo Leveling: ReAwakening): bloquea falsos homónimos Wolfmax4k, sanitiza guiones Nyaa, prioriza 1080p WEBRip sobre TeleSync y genera/enlaza .es.default.srt', async () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'sebitv-v185-test-'));
  let db = null;

  try {
    // 1. Scorer: bloquea "Despertar (Reawakening) (2023)" (Wolfmax4k), prioriza WEBRip-WORLD / YTS.MX sobre TeleSync y Dual-Lat,
    //    y mantiene a los MultiSub nativos ([Judas]/[Erai-raws]) estrictamente por encima cuando existen
    const soloPool = [
      {
        source: 'imdb:Wolfmax4k',
        matchedExactImdbEpisode: true,
        title: 'Torrentio 1080p — Despertar (Reawakening) (2023) [Bluray][Esp] | 👤 2 💾 11.4 GB ⚙️ Wolfmax4k | 🇪🇸',
        seeders: 2,
        sizeBytes: 11.4e9,
      },
      {
        source: 'apibay',
        title: '[Spanish].Solo.Leveling.ReAwakening.2024.1080p.TeleSync.X264.COLLECTiVE',
        seeders: 10,
        sizeBytes: 3.47e9,
      },
      {
        source: 'knaben:solidtorrents',
        title: 'Solo.Leveling.Reawakening.2024.1080P-Dual-Lat.mkv',
        seeders: 24,
        sizeBytes: 2.29e9,
      },
      {
        source: 'imdb:YTS',
        matchedExactImdbEpisode: true,
        title: 'Torrentio 1080p — Solo.Leveling.ReAwakening.2024.1080p.WEBRip.x264.AAC-[YTS.MX] | 👤 62 💾 1.5 GB ⚙️ YTS',
        seeders: 62,
        sizeBytes: 1.5e9,
      },
      {
        source: 'apibay',
        title: 'Solo Leveling ReAwakening (2024) 1080p WEBRip-WORLD',
        seeders: 76,
        sizeBytes: 1.61e9,
      },
    ];
    const soloRanked = scoreAndFilterCandidates(soloPool, {
      isAnime: true,
      mediaType: 'movie',
      acceptedTitles: ['Solo Leveling: ReAwakening', 'Solo Leveling -ReAwakening-', 'Ore dake Level Up na Ken: ReAwakening'],
      year: 2024,
      allowExternalSubFallback: true,
      preferences: { anime: { videoQuality: 'best', allowQualityFallback: true } },
    });
    assert.ok(soloRanked.every((c) => !/Despertar/i.test(c.title)), 'No debe colarse Despertar (Reawakening) (2023)');
    assert.match(soloRanked[0].title, /WEBRip-WORLD|YTS\.MX/);
    assert.ok(soloRanked[0].score > soloRanked.find((c) => /TeleSync/.test(c.title)).score);

    // Si existiera un MultiSub nativo con muchas menos semillas, SIEMPRE gana al fallback de subtítulo externo
    const withNativeMulti = scoreAndFilterCandidates(
      [
        ...soloPool,
        {
          source: 'nyaa.si',
          title: '[Judas] Solo Leveling -ReAwakening- (2024) [1080p][Multi-Subs]',
          seeders: 4,
          sizeBytes: 1.8e9,
        },
      ],
      {
        isAnime: true,
        mediaType: 'movie',
        acceptedTitles: ['Solo Leveling: ReAwakening', 'Solo Leveling -ReAwakening-'],
        year: 2024,
        allowExternalSubFallback: true,
        preferences: { anime: { videoQuality: 'best', allowQualityFallback: true } },
      }
    );
    assert.match(withNativeMulti[0].title, /\[Judas\]/);

    // 2. Validador ffprobe: MP4 anime con 1 pista 'und' y 0 subs embebidos -> audio Japonés + needsExternalSub: true (NO falso doblaje Castellano)
    const worldMp4Eval = evaluateMediaStreams(
      [
        { codec_type: 'video' },
        { codec_type: 'audio', tags: { language: 'und', title: '' } },
      ],
      {
        isAnime: true,
        fileName: 'Solo.Leveling.ReAwakening.2024.1080p.WEBRip.x264.AAC-WORLD.mp4',
      }
    );
    assert.equal(worldMp4Eval.valid, false);
    assert.equal(worldMp4Eval.needsExternalSub, true);
    assert.equal(worldMp4Eval.preferredAudioTrackNumber, 1);

    // En cambio un anime explícitamente Castellano con 1 pista 'und' sigue pasando como doblado sin exigir subs
    const doraCastEval = evaluateMediaStreams(
      [
        { codec_type: 'video' },
        { codec_type: 'audio', tags: { language: 'und', title: '' } },
      ],
      {
        isAnime: true,
        fileName: 'Doraemon - Pelicula [Castellano].avi',
      }
    );
    assert.equal(doraCastEval.valid, true);
    assert.equal(doraCastEval.subKind, 'dubbed-es-ES');

    // 3. Traductor SRT preserva timestamps e índices intactos y fetchExternalSpanishSubtitle usa OpenSubtitles v3 (sin API key) o traduce Subs/English.srt
    const sampleEnSrt = [
      '1',
      '00:00:10,250 --> 00:00:13,500',
      '<i>Arise.</i>',
      'My shadow soldiers.',
      '',
      '2',
      '00:00:14,000 --> 00:00:17,800',
      'Welcome to the Double Dungeon.',
      '',
    ].join('\n');

    const mockTranslateFetch = async (url, opts) => {
      const u = String(url);
      if (u.includes('opensubtitles-v3.strem.io')) {
        return { ok: true, json: async () => ({ subtitles: [{ lang: 'bul', url: 'https://example.com/bg.srt' }] }) };
      }
      if (u.includes('translate.googleapis.com')) {
        const bodyParams = new URLSearchParams(opts?.body || '');
        const q = bodyParams.get('q') || '';
        const out = q
          .replace('Arise.\nMy shadow soldiers.', 'Levántate.\nMis soldados de la sombra.')
          .replace('Welcome to the Double Dungeon.', 'Bienvenido a la Doble Mazmorra.');
        return { ok: true, json: async () => [[[out, q]]] };
      }
      return { ok: false, status: 404 };
    };

    const trSrt = await translateSrtToSpanish(sampleEnSrt, { fetchImpl: mockTranslateFetch, delayMs: 0 });
    assert.ok(trSrt);
    assert.match(trSrt, /^1\n00:00:10,250 --> 00:00:13,500\nLevántate\.\nMis soldados de la sombra\./);
    assert.match(trSrt, /2\n00:00:14,000 --> 00:00:17,800\nBienvenido a la Doble Mazmorra\./);

    // 3a. Fallback Tier 3: OpenSubtitles v3 sin español -> elige Subs/English.srt (sobre SDH.eng.HI.srt) y genera .es.default.srt
    const dlDir = path.join(tmpDir, 'downloads', 'SoloLeveling');
    const subsDir = path.join(dlDir, 'Subs');
    const poolMovieDir = path.join(tmpDir, 'library', '_pool', 'movies', 'Solo Leveling ReAwakening (2024)');
    fs.mkdirSync(subsDir, { recursive: true });
    fs.mkdirSync(poolMovieDir, { recursive: true });
    const engSrtPath = path.join(subsDir, 'English.srt');
    const sdhSrtPath = path.join(subsDir, 'SDH.eng.HI.srt');
    fs.writeFileSync(engSrtPath, `${sampleEnSrt}${'\n3\n00:00:20,000 --> 00:00:25,000\nSung Jinwoo.\n'.repeat(3)}`, 'utf8');
    fs.writeFileSync(sdhSrtPath, `${sampleEnSrt}[DRAMATIC MUSIC PLAYING]\n`.repeat(3), 'utf8');
    const destMp4 = path.join(poolMovieDir, 'Solo Leveling ReAwakening (2024).mp4');
    fs.writeFileSync(destMp4, 'FAKE_MP4');

    const generatedSub = await fetchExternalSpanishSubtitle({
      subdlApiKey: '',
      imdbId: 'tt33428606',
      destVideoPath: destMp4,
      releaseName: 'Solo.Leveling.ReAwakening.2024.1080p.WEBRip.x264.AAC-WORLD.mp4',
      localSubtitleCandidates: [sdhSrtPath, engSrtPath],
      fetchImpl: mockTranslateFetch,
    });
    assert.equal(generatedSub, path.join(poolMovieDir, 'Solo Leveling ReAwakening (2024).es.default.srt'));
    const subBody = fs.readFileSync(generatedSub, 'utf8');
    assert.match(subBody, /Bienvenido a la Doble Mazmorra/);
    assert.equal(subBody.includes('DRAMATIC MUSIC'), false, 'Debe preferir English.srt limpio sobre SDH.eng.HI.srt');

    // 3b. Fallback Tier 2: OpenSubtitles v3 con español nativo (sin API key) -> descarga directa sin traducir
    const destOsv3Mp4 = path.join(poolMovieDir, 'Mugen Train (2020).mp4');
    const osv3Sub = await fetchExternalSpanishSubtitle({
      subdlApiKey: '',
      imdbId: 'tt11032374',
      destVideoPath: destOsv3Mp4,
      releaseName: 'Mugen.Train.2020.1080p.WEBRip.YTS.MX.mp4',
      fetchImpl: async (url) => {
        const u = String(url);
        if (u.includes('opensubtitles-v3.strem.io')) {
          return {
            ok: true,
            json: async () => ({
              subtitles: [
                {
                  lang: 'spa',
                  url: 'https://subs5.strem.io/file/es-castellano',
                  subtitleFileName: 'Mugen.Train.YTS.Castellano.srt',
                },
              ],
            }),
          };
        }
        return {
          ok: true,
          text: async () =>
            '1\n00:00:05,000 --> 00:00:08,000\n¡Aliento de la Llama!\n\n2\n00:00:09,000 --> 00:00:12,000\nSubtítulo nativo de OpenSubtitles.\n\n3\n00:00:13,000 --> 00:00:16,000\nListo para reproducir.\n',
        };
      },
    });
    assert.equal(osv3Sub, path.join(poolMovieDir, 'Mugen Train (2020).es.default.srt'));
    assert.match(fs.readFileSync(osv3Sub, 'utf8'), /Subtítulo nativo de OpenSubtitles/);

    // 4. Engine: sanitiza guiones en Nyaa ("-ReAwakening-"), prioriza .srt acompañantes en qBittorrent y linkMovieForUser enlaza .es.default.srt al usuario
    db = new SebiDatabase(path.join(tmpDir, 'sebitv.sqlite'));
    const nyaaQueries = [];
    const apibayQueries = [];
    let selectedIndices = null;
    const engine = new SebiEngine({
      getConfig: () => ({
        mediaRoot: path.join(tmpDir, 'library'),
        downloadsRoot: path.join(tmpDir, 'downloads'),
        subdlApiKey: '',
      }),
      db,
      catalog: {},
      indexers: {
        searchTorrentioByImdb: async () => [],
        searchPeerflixByImdb: async () => [],
        searchNyaa: async (q) => {
          nyaaQueries.push(q);
          return [];
        },
        searchNyaaNonEnglish: async () => [],
        searchKnaben: async () => [],
        searchApibay: async (q) => {
          apibayQueries.push(q);
          return [
            {
              source: 'apibay',
              infoHash: '8516e303287a5540cf2fe93783d24989846de108',
              magnet: 'magnet:?xt=urn:btih:8516e303287a5540cf2fe93783d24989846de108',
              title: 'Solo Leveling ReAwakening (2024) 1080p WEBRip-WORLD',
              seeders: 76,
              sizeBytes: 1.61e9,
            },
          ];
        },
        searchExt: async () => [],
        searchProwlarr: async () => [],
        resolvePlayablePayload: async (c) => c,
      },
      qbit: {
        addTorrent: async () => {},
        waitForFilesMetadata: async () => [
          { index: 0, name: 'Solo/Solo.mp4', size: 1_611_000_000, progress: 0 },
          { index: 1, name: 'Solo/info.txt', size: 120, progress: 0 },
          { index: 2, name: 'Solo/Subs/English.srt', size: 80_000, progress: 0 },
        ],
        selectOnlyNeededFiles: async (_hash, _all, needed) => {
          selectedIndices = needed;
        },
      },
      jellyfin: {
        notifyMediaUpdated: async () => {},
        findItemByTmdb: async () => null,
        ensureUserLibraries: async () => {},
        refreshLibraries: async () => {},
      },
    });

    const item = db.upsertCatalogItem({
      tmdbId: 1357633,
      imdbId: 'tt33428606',
      mediaType: 'movie',
      isAnime: true,
      title: 'Solo Leveling: ReAwakening',
      originalTitle: 'Solo Leveling -ReAwakening-',
      year: 2024,
      searchTitles: ['Solo Leveling: ReAwakening', 'Solo Leveling -ReAwakening-'],
      folderPath: poolMovieDir,
    });

    const found = await engine.searchMovieCandidates(item);
    assert.ok(nyaaQueries.length === 1 && nyaaQueries[0] === 'Solo Leveling ReAwakening', `Nyaa query sanitizada: ${nyaaQueries}`);
    assert.deepEqual(apibayQueries, ['Solo Leveling ReAwakening']);
    assert.equal(found.length, 1);
    assert.match(found[0].title, /WEBRip-WORLD/);

    await engine.requestMovieDownload(1357633, { userId: 'usersebi01' });
    assert.deepEqual(selectedIndices, [0, 2], 'Debe priorizar el MP4 y el .srt acompañante dentro del torrent');

    db.updateMovieDownloadState(item.id, { status: 'available', filePath: destMp4 });
    const linkedMoviePath = await engine.linkMovieForUser('usersebi01', db.getCatalogItemById(item.id), { notify: false });
    const linkedSubPath = path.join(path.dirname(linkedMoviePath), 'Solo Leveling ReAwakening (2024).es.default.srt');
    assert.equal(fs.existsSync(linkedMoviePath), true);
    assert.equal(fs.existsSync(linkedSubPath), true, 'linkMovieForUser debe enlazar también el .es.default.srt para multi-usuario');
  } finally {
    try {
      db?.close();
    } catch {
      // ignore
    }
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

test('v1.8.9: Protección anti-película errónea (runtime TMDB, filtro SDH/HI inglés en metadatos, bloqueo -09-1080p, grupo -WORLD y prioridad .torrentUrl)', async () => {
  const { validateMovieDuration } = await import('../src/media.js');
  const { IndexerHub } = await import('../src/indexers.js');

  // 1. Validación de duración contra runtime TMDB/AniList
  //    Caso real Solo Leveling: ReAwakening (116 min) vs Reawakening 2024 live-action (89 min) -> rechazado
  const fakeReawakening = validateMovieDuration(89 * 60, 116);
  assert.equal(fakeReawakening.valid, false);
  assert.equal(fakeReawakening.code, 'runtime_mismatch');

  //    Episodio TV de 24 min -> rechazado
  const tvEp = validateMovieDuration(24 * 60, 116);
  assert.equal(tvEp.valid, false);
  assert.equal(tvEp.code, 'tv_episode_duration');

  //    Película errónea mucho más larga (170 min vs 90 min esperados) -> rechazado
  const tooLong = validateMovieDuration(170 * 60, 90);
  assert.equal(tooLong.valid, false);
  assert.equal(tooLong.code, 'runtime_mismatch');

  //    Casos legítimos: speedup PAL 4% (111 min vs 116), créditos recortados (106 min vs 116) y LOTR Extendida (263 vs 201) -> aceptados
  assert.equal(validateMovieDuration(111 * 60, 116).valid, true);
  assert.equal(validateMovieDuration(106 * 60, 116).valid, true);
  assert.equal(validateMovieDuration(263 * 60, 201).valid, true);

  // 2. Clasificación -WORLD / UIndex sin falsos positivos en títulos con "World"
  const worldLang = inspectReleaseLanguages('Solo Leveling ReAwakening (2024) 1080p WEBRip-WORLD');
  assert.equal(worldLang.hasEnglishAudio, true);
  const jurassicLang = inspectReleaseLanguages('Jurassic World (2015) [1080p] [Castellano]');
  assert.equal(jurassicLang.hasExplicitCastellano, true);
  assert.equal(jurassicLang.hasEnglishAudio, false);
  const mhaWorldLang = inspectReleaseLanguages('[Judas] My Hero Academia World Heroes Mission (2021) [1080p][Multi-Subs]');
  assert.equal(mhaWorldLang.hasJapaneseAudio, true);
  assert.equal(mhaWorldLang.hasEnglishAudio, false);

  // 3. Scorer películas: bloquea slug de episodio TV "-09-1080p" (Cinecalidad) y mantiene películas numeradas ("Spider-Man 2", "Jujutsu Kaisen 0")
  const cinecalidadEp = scoreAndFilterCandidates(
    [
      {
        source: 'imdb:Cinecalidad',
        matchedExactImdbEpisode: true,
        title: 'Torrentio 1080p — solo-leveling-09-1080p-lat-cast-jap-subs | 👤 4 💾 11.16 GB ⚙️ Cinecalidad | 🇲🇽',
        seeders: 4,
        sizeBytes: 11.16e9,
      },
    ],
    {
      isAnime: true,
      mediaType: 'movie',
      acceptedTitles: ['Solo Leveling: ReAwakening', 'Solo Leveling -ReAwakening-'],
      year: 2024,
      allowExternalSubFallback: true,
    }
  );
  assert.equal(cinecalidadEp.length, 0, 'Nunca debe aceptar solo-leveling-09-1080p como película');

  const numberedMovieOk = scoreAndFilterCandidates(
    [
      {
        source: 'imdb:MejorTorrent',
        matchedExactImdbEpisode: true,
        title: 'Torrentio 1080p — spider-man-2-1080p-castellano | 👤 15 💾 3.5 GB ⚙️ MejorTorrent | 🇪🇸',
        seeders: 15,
        sizeBytes: 3.5e9,
      },
    ],
    {
      isAnime: false,
      mediaType: 'movie',
      acceptedTitles: ['Spider-Man 2'],
      year: 2004,
    }
  );
  assert.equal(numberedMovieOk.length, 1, 'Películas con número en el título (Spider-Man 2) deben seguir pasando');

  // 4. resolvePlayablePayload conserva torrentUrl junto a magnet para metadatos instantáneos en Nyaa
  const hub = new IndexerHub(() => ({}));
  const resolvedNyaa = await hub.resolvePlayablePayload({
    source: 'nyaa.si',
    infoHash: '4d0e3f8c1083dd7acffcbbba0f60786b6e5dd5bd',
    magnet: 'magnet:?xt=urn:btih:4d0e3f8c1083dd7acffcbbba0f60786b6e5dd5bd',
    torrentUrl: 'https://nyaa.si/download/1910165.torrent',
  });
  assert.equal(resolvedNyaa.torrentUrl, 'https://nyaa.si/download/1910165.torrent');
  assert.equal(resolvedNyaa.magnet, 'magnet:?xt=urn:btih:4d0e3f8c1083dd7acffcbbba0f60786b6e5dd5bd');

  // 5. Engine: rechazo instantáneo (0 MB) en metadatos para fuentes inglesas con Subs/SDH.eng.HI.srt (Solo Leveling WORLD/YTS)
  //    y aceptación normal para anime YTS real multi-sub (The Boy and the Heron) + persistencia de runtime_minutes
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'sebitv-v189-test-'));
  let db = null;
  try {
    db = new SebiDatabase(path.join(tmpDir, 'sebitv.db'));
    const deletedHashes = [];
    const engine = new SebiEngine({
      getConfig: () => ({
        mediaRoot: path.join(tmpDir, 'library'),
        downloadsRoot: path.join(tmpDir, 'downloads'),
        subdlApiKey: '',
      }),
      db,
      catalog: {},
      indexers: {
        searchTorrentioByImdb: async () => [],
        searchPeerflixByImdb: async () => [],
        searchNyaa: async () => [],
        searchNyaaNonEnglish: async () => [],
        searchKnaben: async () => [
          {
            source: 'knaben:thepiratebay',
            infoHash: '8516e303287a5540cf2fe93783d24989846de108',
            magnet: 'magnet:?xt=urn:btih:8516e303287a5540cf2fe93783d24989846de108',
            title: 'Solo Leveling ReAwakening (2024) 1080p WEBRip-WORLD',
            seeders: 90,
            sizeBytes: 1.61e9,
          },
          {
            source: 'knaben:yts',
            infoHash: '3eff131d6e4327b26b66523471a5a1ab822d9d12',
            magnet: 'magnet:?xt=urn:btih:3eff131d6e4327b26b66523471a5a1ab822d9d12',
            title: 'Solo Leveling ReAwakening (2024) 1080p WEBRip x264 -YTS',
            seeders: 66,
            sizeBytes: 1.61e9,
          },
        ],
        searchApibay: async () => [],
        searchExt: async () => [],
        searchProwlarr: async () => [],
        resolvePlayablePayload: async (c) => c,
      },
      qbit: {
        addTorrent: async () => {},
        waitForFilesMetadata: async (hash) => {
          if (hash === '8516e303287a5540cf2fe93783d24989846de108' || hash === '3eff131d6e4327b26b66523471a5a1ab822d9d12') {
            return [
              { index: 0, name: 'Solo/Solo.Leveling.ReAwakening.2024.1080p.WEBRip-WORLD.mp4', size: 1_611_270_000, progress: 0 },
              { index: 1, name: 'Solo/Subs/English.srt', size: 80_000, progress: 0 },
              { index: 2, name: 'Solo/Subs/SDH.eng.HI.srt', size: 85_000, progress: 0 },
            ];
          }
          return [
            { index: 0, name: 'Heron/The.Boy.And.The.Heron.2023.1080p.WEBRip-[YTS.MX].mp4', size: 2_453_000_000, progress: 0 },
            { index: 1, name: 'Heron/Subs/English.eng.srt', size: 90_000, progress: 0 },
            { index: 2, name: 'Heron/Subs/Latin America Spanish.spa.srt', size: 60_000, progress: 0 },
          ];
        },
        selectOnlyNeededFiles: async () => {},
        deleteTorrent: async (hash) => {
          deletedHashes.push(hash);
        },
      },
      jellyfin: {
        notifyMediaUpdated: async () => {},
        findItemByTmdb: async () => null,
        ensureUserLibraries: async () => {},
        refreshLibraries: async () => {},
      },
    });

    const soloItem = db.upsertCatalogItem({
      tmdbId: 1357633,
      imdbId: 'tt33428606',
      mediaType: 'movie',
      isAnime: true,
      title: 'Solo Leveling: ReAwakening',
      originalTitle: 'Solo Leveling -ReAwakening-',
      year: 2024,
      runtimeMinutes: 116,
      searchTitles: ['Solo Leveling: ReAwakening', 'Solo Leveling -ReAwakening-'],
      folderPath: path.join(tmpDir, 'library', '_pool', 'movies', 'Solo Leveling ReAwakening (2024)'),
    });
    assert.equal(soloItem.runtime_minutes, 116);
    assert.equal(soloItem.catalog_schema_ver, 6);

    const soloRes = await engine.requestMovieDownload(1357633, { userId: 'usersebi01' });
    assert.equal(soloRes.status, 'error', 'No debe descargar las copias falsas inglesas con SDH.eng.HI.srt');
    assert.match(soloRes.status_message, /SDH\/HI/i);
    assert.deepEqual(deletedHashes, [
      '8516e303287a5540cf2fe93783d24989846de108',
      '3eff131d6e4327b26b66523471a5a1ab822d9d12',
    ]);
    const savedRejected = JSON.parse(db.getCatalogItemById(soloItem.id).rejected_hashes_json || '[]');
    assert.ok(savedRejected.includes('8516e303287a5540cf2fe93783d24989846de108'));
    assert.ok(savedRejected.includes('3eff131d6e4327b26b66523471a5a1ab822d9d12'));

    // Control positivo: anime YTS legítimo con subtítulos multi-idioma (sin SDH exclusivo inglés) SÍ se descarga
    const heronItem = db.upsertCatalogItem({
      tmdbId: 508883,
      imdbId: 'tt6587046',
      mediaType: 'movie',
      isAnime: true,
      title: 'El chico y la garza',
      originalTitle: 'The Boy and the Heron',
      year: 2023,
      runtimeMinutes: 124,
      searchTitles: ['The Boy and the Heron', 'El chico y la garza'],
      folderPath: path.join(tmpDir, 'library', '_pool', 'movies', 'El chico y la garza (2023)'),
    });
    engine.indexers.searchKnaben = async () => [
      {
        source: 'knaben:yts',
        infoHash: '89ea71ae8741a83e43c4880d15e30767cd494ee4',
        magnet: 'magnet:?xt=urn:btih:89ea71ae8741a83e43c4880d15e30767cd494ee4',
        title: 'The Boy and the Heron (2023) 1080p WEBRip x264 -YTS',
        seeders: 90,
        sizeBytes: 2.45e9,
      },
    ];
    const heronRes = await engine.requestMovieDownload(508883, { userId: 'usersebi01' });
    assert.equal(heronRes.status, 'downloading', 'Un anime legítimo en YTS sin SDH inglés exclusivo debe descargarse');
    assert.equal(heronItem.runtime_minutes, 124);
  } finally {
    try {
      db?.close();
    } catch {
      // ignore
    }
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

test('v1.8.6: Jellyfin 12.4 exige Authorization: MediaBrowser Token="..." (sin Device=SebiTV-Engine), evita recrear hardlinks idénticos y resuelve /api/play-target por usuario', async () => {
  const httpMod = await import('node:http');
  const { JellyfinClient } = await import('../src/jellyfin.js');
  const { hardlinkOrCopy } = await import('../src/media.js');

  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'sebitv-v186-test-'));
  let db = null;
  let sawAuthHeader = '';
  let sawUserItemsEndpoint = false;

  const mockJf124 = httpMod.createServer((req, res) => {
    const auth = String(req.headers.authorization || '');
    if (req.url === '/System/Info/Public') {
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ Id: 'srv-124', ServerName: 'SebiTV', Version: '12.4.0' }));
      return;
    }
    if (req.url === '/Users/Me') {
      sawAuthHeader = auth;
      // Comportamiento real de Jellyfin 12.4.0: rechaza X-Emby-Token en solitario (401) y exige Authorization: MediaBrowser Token="..."
      if (!/^MediaBrowser\s+Token="tok-sebi-124"$/i.test(auth)) {
        res.writeHead(401);
        res.end();
        return;
      }
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(
        JSON.stringify({
          Id: '86bcf66f-bd70-4701-b49b-a8457d5287b7',
          Name: 'Sebilebi',
          Policy: { IsAdministrator: true, IsDisabled: false },
        })
      );
      return;
    }
    if (req.url?.startsWith('/Users/86bcf66fbd704701b49ba8457d5287b7/Items')) {
      sawUserItemsEndpoint = true;
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(
        JSON.stringify({
          Items: [
            {
              Id: 'jf-solo-reawakening-id',
              Path: '/data/media/users/86bcf66fbd704701b49ba8457d5287b7/movies/Solo Leveling ReAwakening (2024)/Solo Leveling ReAwakening (2024).mp4',
            },
          ],
        })
      );
      return;
    }
    res.writeHead(404);
    res.end();
  });

  await new Promise((r) => mockJf124.listen(0, '127.0.0.1', r));
  const jfPort = mockJf124.address().port;

  try {
    db = new SebiDatabase(path.join(tmpDir, 'sebitv.db'));
    db.setSetting('jellyfinServerApiKey', 'srv-api-key');
    const jf = new JellyfinClient(
      () => ({
        jellyfinUrl: `http://127.0.0.1:${jfPort}`,
        mediaRoot: path.join(tmpDir, 'library'),
        jellyfinMediaRoot: '/data/media',
      }),
      db
    );

    const verified = await jf.verifyUserToken('tok-sebi-124');
    assert.equal(verified.ok, true, 'verifyUserToken debe autenticar contra Jellyfin 12.4.0');
    assert.equal(verified.isAdmin, true);
    assert.equal(verified.userName, 'Sebilebi');
    assert.equal(sawAuthHeader, 'MediaBrowser Token="tok-sebi-124"');
    assert.equal(sawAuthHeader.includes('SebiTV-Engine'), false, 'No debe incluir Device="SebiTV-Engine"');

    // findPlayableItemByPath consulta /Users/<uid>/Items primero para encontrar la copia aislada del usuario
    const localMoviePath = path.join(
      tmpDir,
      'library',
      'users',
      '86bcf66fbd704701b49ba8457d5287b7',
      'movies',
      'Solo Leveling ReAwakening (2024)',
      'Solo Leveling ReAwakening (2024).mp4'
    );
    const found = await jf.findPlayableItemByPath(localMoviePath, {
      maxWaitMs: 1000,
      strictExactPath: true,
      userId: '86bcf66f-bd70-4701-b49b-a8457d5287b7',
    });
    assert.equal(sawUserItemsEndpoint, true);
    assert.equal(found?.Id, 'jf-solo-reawakening-id');

    // hardlinkOrCopy es idempotente: no borra ni recrea un hardlink que ya apunta al mismo inodo
    const srcFile = path.join(tmpDir, 'src.mp4');
    const dstFile = path.join(tmpDir, 'dst.mp4');
    fs.writeFileSync(srcFile, 'VIDEO_DATA');
    hardlinkOrCopy(srcFile, dstFile);
    const stBefore = fs.statSync(dstFile);
    hardlinkOrCopy(srcFile, dstFile);
    const stAfter = fs.statSync(dstFile);
    assert.equal(stAfter.ino, stBefore.ino);
    assert.equal(stAfter.ctimeMs, stBefore.ctimeMs);
  } finally {
    try {
      db?.close();
    } catch {
      // ignore
    }
    await new Promise((r) => mockJf124.close(r));
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

test('v1.8.7: Stack incluye contenedor Tracearr + plugin Tracearr SSE y autogenera API Key dedicada en Jellyfin', async () => {
  const httpMod = await import('node:http');
  const { JellyfinClient } = await import('../src/jellyfin.js');

  const composeRaw = fs.readFileSync(path.join(process.cwd(), 'docker-compose.yml'), 'utf8');
  assert.match(composeRaw, /tracearr:\s*\r?\n\s*image:\s*ghcr\.io\/connorgallopo\/tracearr:supervised/);
  assert.match(composeRaw, /\$\{TRACEARR_PORT:-3005\}:3000/);

  const entrypointRaw = fs.readFileSync(path.join(process.cwd(), 'docker', 'jellyfin-entrypoint.sh'), 'utf8');
  assert.match(entrypointRaw, /plugins\/Tracearr SSE/);

  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'sebitv-v187-test-'));
  let db = null;
  const keys = [{ AppName: 'SebiTV-Engine', AccessToken: 'srv-engine-key' }];

  const mockJf = httpMod.createServer((req, res) => {
    if (req.url === '/Auth/Keys' && req.method === 'GET') {
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ Items: keys }));
      return;
    }
    if (req.url === '/Auth/Keys?app=Tracearr' && req.method === 'POST') {
      keys.push({ AppName: 'Tracearr', AccessToken: 'tracearr-auto-key-999' });
      res.writeHead(204);
      res.end();
      return;
    }
    res.writeHead(404);
    res.end();
  });

  await new Promise((r) => mockJf.listen(0, '127.0.0.1', r));
  const jfPort = mockJf.address().port;

  try {
    db = new SebiDatabase(path.join(tmpDir, 'sebitv.db'));
    db.setSetting('jellyfinServerApiKey', 'srv-engine-key');
    const jf = new JellyfinClient(() => ({ jellyfinUrl: `http://127.0.0.1:${jfPort}` }), db);
    const tracearrKey = await jf.ensureTracearrApiKey();
    assert.equal(tracearrKey, 'tracearr-auto-key-999');
    assert.equal(db.getSetting('tracearrJellyfinApiKey'), 'tracearr-auto-key-999');
  } finally {
    try {
      db?.close();
    } catch {
      // ignore
    }
    await new Promise((r) => mockJf.close(r));
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

test('v1.8.8: App Jellyfin iOS (jellyfin-expo) — /system/info/public en minúsculas, promoción HTTP->HTTPS, protección anti-secuestro de Safari y gracia WKWebView/AVPlayer', async () => {
  const httpMod = await import('node:http');
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'sebitv-v188-ios-test-'));

  const mockJellyfin = httpMod.createServer((req, res) => {
    const pLow = (req.url || '/').split('?')[0].toLowerCase();
    if (pLow === '/system/info/public') {
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(
        JSON.stringify({
          LocalAddress: 'http://172.19.0.2:8096',
          ServerName: 'SebiTV',
          Version: '12.4.0',
          ProductName: 'Jellyfin Server',
          Id: 'srv-ios-1234',
        })
      );
      return;
    }
    if (pLow === '/quickconnect/enabled') {
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end('true');
      return;
    }
    if (pLow === '/quickconnect/initiate' && req.method === 'POST') {
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ Secret: 'qc-ios-secret', Code: '123456' }));
      return;
    }
    if (pLow.startsWith('/quickconnect/authorize') && req.method === 'POST') {
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end('true');
      return;
    }
    if (pLow === '/users/authenticatewithquickconnect' && req.method === 'POST') {
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(
        JSON.stringify({
          AccessToken: 'jf-ios-avplayer-token-777',
          ServerId: 'srv-ios-1234',
          User: { Id: 'jf-user-moreno', Name: 'Moreno' },
        })
      );
      return;
    }
    if (pLow === '/users/me' || pLow === '/users/jf-user-moreno') {
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(
        JSON.stringify({
          Id: 'jf-user-moreno',
          Name: 'Moreno',
          Policy: { IsAdministrator: false, IsDisabled: false },
        })
      );
      return;
    }
    if (pLow.startsWith('/videos/')) {
      res.writeHead(200, { 'Content-Type': 'video/mp2t' });
      res.end('HLS_SEGMENT_OK');
      return;
    }
    res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8' });
    res.end('<html><body>JELLYFIN_IOS_OK</body></html>');
  });

  const mockAuthentik = httpMod.createServer((req, res) => {
    const u = new URL(req.url, 'http://localhost');
    if (u.pathname === '/application/o/token/' && req.method === 'POST') {
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ access_token: 'ak-moreno-tok', token_type: 'Bearer' }));
      return;
    }
    if (u.pathname === '/application/o/userinfo/') {
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ sub: 'ak-sub-moreno', preferred_username: 'Moreno', groups: ['SebiTV'] }));
      return;
    }
    res.writeHead(404);
    res.end();
  });

  await new Promise((r) => mockJellyfin.listen(0, '127.0.0.1', r));
  await new Promise((r) => mockAuthentik.listen(0, '127.0.0.1', r));
  const jfPort = mockJellyfin.address().port;
  const akPort = mockAuthentik.address().port;

  const prevDataDir = process.env.DATA_DIR;
  const prevMediaRoot = process.env.MEDIA_ROOT;
  const prevJfUrl = process.env.JELLYFIN_URL;
  const prevReverify = process.env.AUTHENTIK_REVERIFY_SECONDS;
  process.env.DATA_DIR = path.join(tmpDir, 'config');
  process.env.MEDIA_ROOT = path.join(tmpDir, 'library');
  process.env.JELLYFIN_URL = `http://127.0.0.1:${jfPort}`;
  process.env.AUTHENTIK_REVERIFY_SECONDS = '60';
  fs.mkdirSync(process.env.DATA_DIR, { recursive: true });
  fs.mkdirSync(process.env.MEDIA_ROOT, { recursive: true });

  const app = createSebiApp();
  await new Promise((r) => app.server.listen(0, '127.0.0.1', r));
  const sebiPort = app.server.address().port;

  const rawReq = (urlPath, headers = {}, { method = 'GET', body = null } = {}) =>
    new Promise((resolve, reject) => {
      const reqHeaders = { ...headers };
      if (body !== null) {
        reqHeaders['Content-Type'] = reqHeaders['Content-Type'] || 'application/json';
        reqHeaders['Content-Length'] = Buffer.byteLength(body);
      }
      const req = httpMod.request(
        { hostname: '127.0.0.1', port: sebiPort, path: urlPath, method, headers: reqHeaders },
        (res) => {
          const chunks = [];
          res.on('data', (c) => chunks.push(c));
          res.on('end', () =>
            resolve({ status: res.statusCode, headers: res.headers, body: Buffer.concat(chunks).toString('utf8') })
          );
        }
      );
      req.on('error', reject);
      if (body !== null) req.write(body);
      req.end();
    });

  try {
    app.db.setSetting('authentikClientId', 'sebitv-client');
    app.db.setSetting('authentikAuthorizeUrl', 'https://auth.sebilebi.dev/application/o/authorize/');
    app.db.setSetting('authentikInternalUrl', `http://127.0.0.1:${akPort}`);
    app.db.setSetting('authentikRequiredGroup', 'sebitv');

    const iosUa = 'Jellyfin/25061501 CFNetwork/1498.700.2 Darwin/23.6.0';

    // 1. Antes de abrir vinculación y sin apps vinculadas: tanto HTTPS como HTTP /system/info/public devuelven 404 fantasma
    const preHttps = await rawReq('/system/info/public', {
      Host: 'sebitv.sebilebi.dev',
      'CF-Connecting-IP': '79.117.217.7',
      'X-Forwarded-Proto': 'https',
      'User-Agent': iosUa,
    });
    assert.equal(preHttps.status, 404);
    const preHttp = await rawReq('/system/info/public', {
      Host: 'sebitv.sebilebi.dev',
      'CF-Connecting-IP': '79.117.217.7',
      'X-Forwarded-Proto': 'http',
      'User-Agent': iosUa,
    });
    assert.equal(preHttp.status, 404);

    // 2. Moreno inicia sesión en Safari iPhone vía Authentik y abre ventana "Vincular App"
    const s1 = await rawReq('/', {
      Host: 'sebitv.sebilebi.dev',
      'CF-Connecting-IP': '79.117.217.7',
      'X-Forwarded-Proto': 'https',
      Accept: 'text/html',
    });
    const st = new URL(s1.headers.location).searchParams.get('state');
    const stCookie = s1.headers['set-cookie'][0].split(';')[0];
    const cb = await rawReq(`/_sebitv_auth/callback?code=ok&state=${encodeURIComponent(st)}`, {
      Host: 'sebitv.sebilebi.dev',
      'CF-Connecting-IP': '79.117.217.7',
      'X-Forwarded-Proto': 'https',
      Cookie: stCookie,
    });
    const sessCookie = cb.headers['set-cookie'].find((c) => c.startsWith('__sebitv_sess=')).split(';')[0];

    const startRes = await rawReq(
      '/api/app-pair/start',
      {
        Host: 'sebitv.sebilebi.dev',
        'CF-Connecting-IP': '79.117.217.7',
        'X-Forwarded-Proto': 'https',
        Cookie: sessCookie,
      },
      { method: 'POST', body: JSON.stringify({ accessToken: 'jf-browser-moreno', userId: 'jf-user-moreno' }) }
    );
    assert.equal(startRes.status, 200);
    const pairInfo = JSON.parse(startRes.body);

    // 3. Safari iPhone (que ya tiene __sebitv_sess) NO debe secuestrar su propia ventana de vinculación
    const safariProbe = JSON.parse(
      (
        await rawReq('/api/app-pair/probe', {
          Host: 'sebitv.sebilebi.dev',
          'CF-Connecting-IP': '79.117.217.7',
          'X-Forwarded-Proto': 'https',
          Cookie: sessCookie,
        })
      ).body
    );
    assert.equal(safariProbe.pending, false, 'Safari con __sebitv_sess nunca debe consumir la ventana de la App');

    // 4. App oficial de Jellyfin en iPhone (jellyfin-expo) consulta /system/info/public en minúsculas
    //    - Si el usuario omitió "https://" (normalizeUrl usa http://), responde 301 -> https://
    const iosHttpProbe = await rawReq('/system/info/public', {
      Host: 'sebitv.sebilebi.dev',
      'CF-Connecting-IP': '79.117.217.7',
      'X-Forwarded-Proto': 'http',
      'User-Agent': iosUa,
    });
    assert.equal(iosHttpProbe.status, 301);
    assert.equal(iosHttpProbe.headers.location, 'https://sebitv.sebilebi.dev/system/info/public');

    //    - Sobre HTTPS, /system/info/public responde 200 con ProductName y LocalAddress reescrita
    const iosHttpsProbe = await rawReq('/system/info/public', {
      Host: 'sebitv.sebilebi.dev',
      'CF-Connecting-IP': '79.117.217.7',
      'X-Forwarded-Proto': 'https',
      'User-Agent': iosUa,
    });
    assert.equal(iosHttpsProbe.status, 200);
    const pubJson = JSON.parse(iosHttpsProbe.body);
    assert.equal(pubJson.ProductName, 'Jellyfin Server');
    assert.equal(pubJson.LocalAddress, 'https://sebitv.sebilebi.dev');

    // 5. El WKWebView de la App iOS (sin __sebitv_sess) reclama sin pasar completeOnServer (usa client QuickConnect)
    const appProbe = JSON.parse(
      (
        await rawReq('/api/app-pair/probe', {
          Host: 'sebitv.sebilebi.dev',
          'CF-Connecting-IP': '79.117.217.7',
          'X-Forwarded-Proto': 'https',
        })
      ).body
    );
    assert.equal(appProbe.pending, true);
    assert.equal(appProbe.requirePin, false);

    const claimRes = await rawReq(
      '/api/app-pair/claim',
      {
        Host: 'sebitv.sebilebi.dev',
        'CF-Connecting-IP': '79.117.217.7',
        'X-Forwarded-Proto': 'https',
      },
      {
        method: 'POST',
        body: JSON.stringify({
          pairingId: pairInfo.pairingId,
          deviceId: 'iphone-uuid-moreno-01',
          deviceName: 'iPhone de Moreno',
          appName: 'Jellyfin iOS',
          appVersion: '1.7.0',
          completeOnServer: false,
        }),
      }
    );
    assert.equal(claimRes.status, 200);
    const claimJson = JSON.parse(claimRes.body);

    // 6. Incluso si iOS WKWebView aún no adjunta la cookie del fetch /claim, QuickConnect y confirm-token funcionan,
    //    mientras cualquier extraño en /web/index.html ya recibe 404 inmediato
    const strangerNow = await rawReq('/web/index.html', {
      Host: 'sebitv.sebilebi.dev',
      'CF-Connecting-IP': '91.92.93.94',
      'X-Forwarded-Proto': 'https',
    });
    assert.equal(strangerNow.status, 404);

    const qcExchangeNoCookie = await rawReq(
      '/users/authenticatewithquickconnect',
      {
        Host: 'sebitv.sebilebi.dev',
        'CF-Connecting-IP': '79.117.217.7',
        'X-Forwarded-Proto': 'https',
      },
      { method: 'POST', body: JSON.stringify({ Secret: claimJson.quickConnectSecret }) }
    );
    assert.equal(qcExchangeNoCookie.status, 200);

    const confirmNoCookie = await rawReq(
      '/api/app-pair/confirm-token',
      {
        Host: 'sebitv.sebilebi.dev',
        'CF-Connecting-IP': '79.117.217.7',
        'X-Forwarded-Proto': 'https',
      },
      {
        method: 'POST',
        body: JSON.stringify({
          pairId: claimJson.pairId,
          finalizeToken: claimJson.finalizeToken,
          jfAccessToken: 'jf-ios-avplayer-token-777',
          deviceId: 'iphone-uuid-moreno-01',
        }),
      }
    );
    assert.equal(confirmNoCookie.status, 200);

    const finRes = await rawReq(`/_sebitv_app/finalize?t=${encodeURIComponent(claimJson.finalizeToken)}`, {
      Host: 'sebitv.sebilebi.dev',
      'CF-Connecting-IP': '79.117.217.7',
      'X-Forwarded-Proto': 'https',
    });
    assert.equal(finRes.status, 302);
    const appSetCookie = finRes.headers['set-cookie'].find((c) => c.startsWith('__sebitv_app='));
    assert.match(appSetCookie, /Expires=/i, 'La cookie persistente debe incluir Expires además de Max-Age para iOS WKWebView');

    // 7. Tras cerrar la ventana: al reabrir la App iOS, /system/info/public en frío y AVPlayer HLS (?ApiKey=) responden 200 OK
    const coldReopenIos = await rawReq('/system/info/public', {
      Host: 'sebitv.sebilebi.dev',
      'CF-Connecting-IP': '85.12.34.56',
      'X-Forwarded-Proto': 'https',
      'User-Agent': iosUa,
    });
    assert.equal(coldReopenIos.status, 200);

    const avPlayerHls = await rawReq('/Videos/mov1/hls1/main/0.ts?ApiKey=jf-ios-avplayer-token-777', {
      Host: 'sebitv.sebilebi.dev',
      'CF-Connecting-IP': '85.12.34.56',
      'X-Forwarded-Proto': 'https',
      'User-Agent': 'AppleCoreMedia/1.0.0.22D68 (iPhone; U; CPU OS 18_3 like Mac OS X; es_es)',
    });
    assert.equal(avPlayerHls.status, 200);
    assert.equal(avPlayerHls.body, 'HLS_SEGMENT_OK');
  } finally {
    app.server.close();
    app.db.close();
    mockJellyfin.close();
    mockAuthentik.close();
    if (prevDataDir === undefined) delete process.env.DATA_DIR;
    else process.env.DATA_DIR = prevDataDir;
    if (prevMediaRoot === undefined) delete process.env.MEDIA_ROOT;
    else process.env.MEDIA_ROOT = prevMediaRoot;
    if (prevJfUrl === undefined) delete process.env.JELLYFIN_URL;
    else process.env.JELLYFIN_URL = prevJfUrl;
    if (prevReverify === undefined) delete process.env.AUTHENTIK_REVERIFY_SECONDS;
    else process.env.AUTHENTIK_REVERIFY_SECONDS = prevReverify;
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

test('v1.8.10: eliminación inmediata de torrents completados (sin semilla), borrado real en _pool con temporada fijada y bloqueo de Black Clover S02 vs Wolfmax4k Cap.2xx / T1', async () => {
  // 1. Scorer: Black Clover S02E10 / S02E11 (TMDB T1=170 eps -> T2 absNumber=180/181)
  //    Debe rechazar Wolfmax4k/Peerflix [Cap.210]/[Cap.211] (TVDB T2 = ep 61/62 de 2018), episodios sueltos de T1 y números largos desfasados,
  //    tanto en descarga automática como en Lupa (allLanguages: true), conservando los capítulos reales de S02
  const bcS2E11Pool = [
    {
      source: 'imdb:Wolfmax4k',
      matchedExactImdbEpisode: true,
      title: 'Torrentio 1080p — Black Clover [HDTV 1080p][Cap.211] | 👤 4 💾 307.17 MB ⚙️ Wolfmax4k | 🇪🇸',
      seeders: 4,
      sizeBytes: 307e6,
      hintFileIndex: 0,
    },
    {
      source: 'peerflix:Wolfmax4k',
      matchedExactImdbEpisode: true,
      title: 'Peerflix 1080p — Black Clover [HDTV 1080p][Cap.211] | Black Clover [HDTV 1080p][Cap.211].mkv | 🇪🇸 🇲🇽 🇯🇵 |   👤 7 💾 307.17 MB 🌐 Wolfmax4k',
      seeders: 7,
      sizeBytes: 307e6,
      hintFileIndex: 0,
    },
    {
      source: 'knaben:wolfmax',
      title: 'Black Clover [HDTV 1080p][Cap.211] Castellano',
      seeders: 5,
      sizeBytes: 307e6,
    },
    {
      source: 'imdb:NyaaSi',
      matchedExactImdbEpisode: true,
      title: 'Torrentio 1080p — [Erai-raws] Black Clover - 11 [1080p][MultiSub] | 👤 30 💾 1.3 GB ⚙️ NyaaSi | Multi Subs / 🇪🇸',
      seeders: 30,
      sizeBytes: 1.3e9,
    },
    {
      source: 'imdb:NyaaSi',
      matchedExactImdbEpisode: true,
      title: 'Torrentio 1080p — [SubsPlease] Black Clover - 161 (1080p) [AABBCCDD].mkv | 👤 40 💾 1.4 GB ⚙️ NyaaSi',
      seeders: 40,
      sizeBytes: 1.4e9,
    },
  ];

  const bcS2E11Auto = scoreAndFilterCandidates(bcS2E11Pool, {
    isAnime: true,
    mediaType: 'tv',
    acceptedTitles: ['Black Clover'],
    seasonNumber: 2,
    episodeNumber: 11,
    absNumber: 181,
    totalRegularSeasons: 2,
    episodeYear: 2026,
    allLanguages: false,
  });
  assert.equal(bcS2E11Auto.length, 0, 'Un episodio S02E11 aún no emitido no debe aceptar jamás Cap.211 ni episodios de T1');

  const bcS2E11Lupa = scoreAndFilterCandidates(bcS2E11Pool, {
    isAnime: true,
    mediaType: 'tv',
    acceptedTitles: ['Black Clover'],
    seasonNumber: 2,
    episodeNumber: 11,
    absNumber: 181,
    totalRegularSeasons: 2,
    episodeYear: 2026,
    allLanguages: true,
  });
  assert.equal(bcS2E11Lupa.length, 0, 'Ni siquiera en la Lupa debe colarse Wolfmax4k Cap.211 o T1 en Black Clover S02E11');

  const bcS2E10Pool = [
    {
      source: 'imdb:Wolfmax4k',
      matchedExactImdbEpisode: true,
      title: 'Torrentio 1080p — Black Clover [HDTV 1080p][Cap.210] | 👤 2 💾 381.87 MB ⚙️ Wolfmax4k | 🇪🇸',
      seeders: 2,
      sizeBytes: 381e6,
      hintFileIndex: 0,
    },
    {
      source: 'nyaa.si',
      title: '[Erai-raws] Black Clover 2nd Season - 10 [1080p CR WEB-DL AVC AAC][MultiSub][88A3B514]',
      seeders: 509,
      sizeBytes: 1.4e9,
    },
    {
      source: 'imdb:NyaaSi',
      matchedExactImdbEpisode: true,
      title: 'Torrentio 1080p — [Judas] Black Clover - S02E10 [1080p][HEVC x265 10bit][Multi-Subs] (Weekly) | 👤 255 💾 649 MB ⚙️ NyaaSi | Multi Subs / 🇪🇸',
      seeders: 255,
      sizeBytes: 649e6,
    },
    {
      source: 'imdb:NyaaSi',
      matchedExactImdbEpisode: true,
      title: 'Torrentio 1080p — [SubsPlease] Black Clover - 180 (1080p) [E5EC8FB1].mkv | 👤 710 💾 1.69 GB ⚙️ NyaaSi',
      seeders: 710,
      sizeBytes: 1.69e9,
    },
  ];
  const bcS2E10Ranked = scoreAndFilterCandidates(bcS2E10Pool, {
    isAnime: true,
    mediaType: 'tv',
    acceptedTitles: ['Black Clover'],
    seasonNumber: 2,
    episodeNumber: 10,
    absNumber: 180,
    totalRegularSeasons: 2,
    episodeYear: 2026,
    allowExternalSubFallback: true,
  });
  assert.equal(bcS2E10Ranked.length, 3);
  assert.equal(
    bcS2E10Ranked.some((c) => /Cap\.210/i.test(c.title)),
    false,
    'Wolfmax4k Cap.210 debe quedar descartado incluso cuando S02E10 ya existe'
  );
  assert.match(bcS2E10Ranked[0].title, /2nd Season - 10|S02E10/);

  // Margen estricto de episodios no emitidos (12h antes de medianoche UTC, nunca 2 días antes)
  assert.equal(isUnreleasedFutureEpisode({ air_date: '2026-12-05' }, Date.parse('2026-12-03T15:00:00Z')), true);
  assert.equal(isUnreleasedFutureEpisode({ air_date: '2026-12-05' }, Date.parse('2026-12-04T10:00:00Z')), true);
  assert.equal(isUnreleasedFutureEpisode({ air_date: '2026-12-05' }, Date.parse('2026-12-04T15:00:00Z')), false);

  // 2. Motor: qBittorrent sin semilla (max_ratio=0), borrado inmediato al finalizar, limpieza de huérfanos completados
  //    y borrado real en _pool aunque el usuario tenga la temporada/serie fijada (user_seasons.pinned = 1)
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'sebitv-v1810-test-'));
  const mediaRoot = path.join(tmpDir, 'library');
  const downloadsRoot = path.join(tmpDir, 'downloads');
  fs.mkdirSync(downloadsRoot, { recursive: true });
  const db = new SebiDatabase(path.join(tmpDir, 'sebitv.sqlite'));
  db.setSetting('multiUserMigratedV1', '1');

  const appliedPrefs = [];
  const deletedTorrents = [];
  const liveTorrents = new Map(); // hash -> { hash, name, state, progress, category, files }

  const mockQbit = {
    setPreferences: async (prefs) => {
      appliedPrefs.push(prefs);
    },
    getTorrents: async (hashes = null) => {
      const list = [...liveTorrents.values()];
      if (!hashes?.length) return list;
      const set = new Set(hashes.map((h) => h.toLowerCase()));
      return list.filter((t) => set.has(t.hash.toLowerCase()));
    },
    getTorrentFiles: async (hash) => liveTorrents.get(String(hash).toLowerCase())?.files || [],
    deleteTorrent: async (hash, deleteFiles) => {
      deletedTorrents.push({ hash: String(hash).toLowerCase(), deleteFiles });
      liveTorrents.delete(String(hash).toLowerCase());
    },
  };
  const mockJellyfin = {
    isHealthy: async () => ({ ok: true, authenticated: true }),
    ensureBootstrap: async () => {},
    notifyMediaUpdated: async () => {},
    refreshLibraries: async () => {},
    getActiveSessions: async () => [],
  };

  const engine = new SebiEngine({
    getConfig: () => ({
      mediaRoot,
      jellyfinMediaRoot: '/data/media',
      downloadsRoot,
      windowBehind: 1,
      windowAhead: 1,
      movieRetentionHours: 48,
      pollIntervalSeconds: 5,
    }),
    db,
    catalog: {},
    indexers: {},
    qbit: mockQbit,
    jellyfin: mockJellyfin,
  });

  try {
    // 2a. Preparar Black Clover S02E10 en descarga activa + 1 torrent completado huérfano en semilla + 1 torrent activo externo
    const poolShowDir = path.join(mediaRoot, '_pool', 'anime', 'Black Clover (2017)');
    const item = db.upsertCatalogItem({
      tmdbId: 73223,
      mediaType: 'tv',
      isAnime: true,
      title: 'Black Clover',
      originalTitle: 'ブラッククローバー',
      year: 2017,
      folderPath: poolShowDir,
      searchTitles: ['Black Clover'],
    });
    db.upsertSeason({ itemId: item.id, seasonNumber: 2, title: 'Temporada 2', episodeCount: 12 });
    db.upsertEpisode({
      itemId: item.id,
      seasonNumber: 2,
      episodeNumber: 10,
      absNumber: 180,
      title: 'Episodio 10',
      airDate: '2026-12-05',
    });
    const ep10 = db.getEpisodeByCoords(item.id, 2, 10);

    const epDlRel = 'BlackClover_S02E10/Black Clover - S02E10.mkv';
    const epDlAbs = path.join(downloadsRoot, epDlRel);
    fs.mkdirSync(path.dirname(epDlAbs), { recursive: true });
    const hasFfmpeg = spawnSync('ffmpeg', ['-version']).status === 0;
    if (hasFfmpeg) {
      const subtitle = path.join(tmpDir, 'dialogue.srt');
      fs.writeFileSync(subtitle, '1\n00:00:00,250 --> 00:00:01,750\nHola\n');
      execFileSync('ffmpeg', [
        '-v', 'error', '-f', 'lavfi', '-i', 'color=gray:s=320x180:d=2',
        '-f', 'lavfi', '-i', 'sine=d=2', '-i', subtitle, '-c:v', 'mpeg4', '-c:a', 'aac', '-c:s', 'srt',
        '-metadata:s:a:0', 'language=jpn', '-metadata:s:s:0', 'language=spa', epDlAbs,
      ]);
    } else {
      fs.writeFileSync(epDlAbs, 'VIDEO_DATA_EP10');
    }

    const epHash = 'aaaa1111bbbb2222cccc3333dddd4444eeee5555';
    liveTorrents.set(epHash, {
      hash: epHash,
      name: '[Erai-raws] Black Clover 2nd Season - 10',
      state: 'stoppedUP',
      progress: 1,
      dlspeed: 0,
      category: 'sebitv',
      files: [{ index: 0, name: epDlRel, progress: 1, size: 1500 }],
    });

    // Torrent huérfano completado en semilla (como Spider-Man / Narnia en captura) + torrent descargando de otra categoría
    const orphanHash = '9999888877776666555544443333222211110000';
    const orphanRel = 'Spider-Man/Spider-Man.mkv';
    fs.mkdirSync(path.join(downloadsRoot, 'Spider-Man'), { recursive: true });
    fs.writeFileSync(path.join(downloadsRoot, orphanRel), 'ORPHAN_DATA');
    liveTorrents.set(orphanHash, {
      hash: orphanHash,
      name: 'Spider-Man Brand New Day [4k 2160p][Esp]',
      state: 'uploading',
      progress: 1,
      dlspeed: 0,
      category: 'sebitv',
      files: [{ index: 0, name: orphanRel, progress: 1, size: 28000 }],
    });
    const externalHash = '111122223333444455556666777788889999aaaa';
    liveTorrents.set(externalHash, {
      hash: externalHash,
      name: 'Ubuntu ISO manual',
      state: 'uploading',
      progress: 1,
      dlspeed: 0,
      category: 'manual',
      files: [],
    });

    // Fijar temporada 2 y serie para Sebilebi (exactamente como ocurre al pulsar "Descargar Temporada 2")
    db.setUserPinItem('user-sebilebi', item.id, true);
    db.setUserSeasonPinned('user-sebilebi', item.id, 2, true);
    db.setUserEpisodeState('user-sebilebi', ep10.id, item.id, { wanted: true, pinned: true });
    db.updateEpisodeState(ep10.id, {
      status: 'processing',
      progress: 97.6,
      torrentHash: epHash,
      torrentFileIndex: 0,
      torrentIsPack: false,
    });

    // Ejecutar tick(): configura qBittorrent sin semilla, finaliza ep10 -> lo borra de qBittorrent, y barre el torrent huérfano
    await engine.tick();

    assert.equal(appliedPrefs.length, 1);
    assert.equal(appliedPrefs[0].max_ratio_enabled, true);
    assert.equal(appliedPrefs[0].max_ratio, 0);
    assert.equal(appliedPrefs[0].max_ratio_act, 0);

    // El torrent huérfano en categoría 'sebitv' debe haberse eliminado de qBittorrent y purgado de /downloads
    assert.equal(liveTorrents.has(orphanHash), false, 'Torrent completado huérfano en semilla debe eliminarse de qBittorrent');
    assert.equal(fs.existsSync(path.join(downloadsRoot, orphanRel)), false);
    // El torrent externo de categoría 'manual' NO se toca
    assert.equal(liveTorrents.has(externalHash), true, 'Torrents manuales fuera de categoría sebitv no deben tocarse');

    const ep10AfterTick = db.getEpisodeById(ep10.id);
    assert.equal(ep10AfterTick.status, 'available');
    assert.equal(liveTorrents.has(epHash), false, 'Al finalizar el episodio su torrent se elimina al instante de qBittorrent');
    assert.equal(ep10AfterTick.torrent_hash, null);
    assert.equal(fs.existsSync(ep10AfterTick.file_path), true, 'El archivo en _pool sigue intacto tras borrar de qBittorrent');
    assert.equal(fs.existsSync(epDlAbs), false, 'El duplicado/enlace en /downloads queda purgado');
    if (hasFfmpeg) {
      const userVideo = engine.getUserEpisodeFilePath('user-sebilebi', item, ep10AfterTick);
      const userSubtitle = userVideo.replace(/\.mkv$/, '.Estilo uniforme.es.default.ass');
      assert.match(fs.readFileSync(userSubtitle, 'utf8'), /Dialogue:.*Hola/);
    }

    // 2b. REGRESIÓN CRÍTICA BLACK CLOVER: con user_seasons.pinned = 1 y user_items.pinned = 1 activos para Sebilebi,
    //     al borrar Ep 10 (incluso SIN forceServerDelete), DEBE borrarse físicamente de _pool y quedar 'missing' (NO 'cached' / Activar 0 s)
    const poolPathBeforeDel = db.getEpisodeById(ep10.id).file_path;
    const sebiLinkBeforeDel = engine.getUserEpisodeFilePath('user-sebilebi', item, db.getEpisodeById(ep10.id));
    assert.equal(fs.existsSync(poolPathBeforeDel), true);
    assert.equal(fs.existsSync(sebiLinkBeforeDel), true);

    await engine.deleteEpisodeMedia(ep10.id, { userId: 'user-sebilebi', forceServerDelete: false });

    assert.equal(fs.existsSync(sebiLinkBeforeDel), false, 'Enlace local del usuario eliminado');
    assert.equal(fs.existsSync(poolPathBeforeDel), false, 'Archivo físico de _pool eliminado pese a tener la temporada fijada');
    assert.equal(db.getEpisodeById(ep10.id).status, 'missing');
    const richAfterDel = await engine.getRichCatalogItem(item.id, { userId: 'user-sebilebi' });
    assert.equal(richAfterDel.episodes[0].status, 'missing', 'NO debe quedar como cached (Activar 0 s) tras borrarlo');

    // 2c. Multi-usuario: si Sebilebi (admin) e iCasen (usuario normal) tienen el episodio enlazado:
    //     - iCasen al borrar solo lo quita de su perfil (forceServerDelete: false)
    //     - Admin (Sebilebi) al borrar con forceServerDelete: true lo elimina físicamente del servidor y de TODOS los perfiles
    fs.mkdirSync(path.dirname(poolPathBeforeDel), { recursive: true });
    fs.writeFileSync(poolPathBeforeDel, 'POOL_DATA_V2');
    db.updateEpisodeState(ep10.id, { status: 'available', filePath: poolPathBeforeDel });
    await engine.linkEpisodeForUser('user-sebilebi', item, db.getEpisodeById(ep10.id), { notify: false });
    await engine.linkEpisodeForUser('user-icasen', item, db.getEpisodeById(ep10.id), { notify: false });

    const icasenLink = engine.getUserEpisodeFilePath('user-icasen', item, db.getEpisodeById(ep10.id));
    assert.equal(fs.existsSync(icasenLink), true);

    // iCasen borra -> solo desaparece de iCasen; Sebilebi y _pool siguen intactos
    await engine.deleteEpisodeMedia(ep10.id, { userId: 'user-icasen', forceServerDelete: false });
    assert.equal(fs.existsSync(icasenLink), false);
    assert.equal(fs.existsSync(poolPathBeforeDel), true);
    assert.equal(fs.existsSync(sebiLinkBeforeDel), true);

    // Re-enlazar para iCasen y ahora borrar como Admin (forceServerDelete: true) -> desaparece de _pool, de Sebilebi y de iCasen
    await engine.linkEpisodeForUser('user-icasen', item, db.getEpisodeById(ep10.id), { notify: false });
    assert.equal(fs.existsSync(icasenLink), true);
    await engine.deleteEpisodeMedia(ep10.id, { userId: 'user-sebilebi', forceServerDelete: true });
    assert.equal(fs.existsSync(poolPathBeforeDel), false, 'Admin borra físicamente de _pool');
    assert.equal(fs.existsSync(sebiLinkBeforeDel), false, 'Admin desenlaza de su perfil');
    assert.equal(fs.existsSync(icasenLink), false, 'Admin desenlaza de los demás perfiles');
    assert.equal(db.getEpisodeById(ep10.id).status, 'missing');
  } finally {
    db.close();
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

function buildTestRar4Archive(entries = []) {
  const chunks = [
    Buffer.from([0x52, 0x61, 0x72, 0x21, 0x1a, 0x07, 0x00]), // RAR4 signature
    Buffer.from([0xcf, 0x90, 0x73, 0x00, 0x00, 0x0d, 0x00, 0x00, 0x00, 0x00, 0x00, 0x00, 0x00]), // MAIN_HEAD
  ];
  for (const e of entries) {
    const nameBuf = Buffer.from(e.name, 'utf8');
    const dataBuf = Buffer.isBuffer(e.data) ? e.data : Buffer.from(e.data || '');
    const headSize = 32 + nameBuf.length;
    const hdr = Buffer.alloc(headSize);
    hdr[2] = 0x74; // FILE_HEAD
    const flags = (e.encrypted ? 0x0004 : 0) | 0x80c0;
    hdr.writeUInt16LE(flags, 3);
    hdr.writeUInt16LE(headSize, 5);
    hdr.writeUInt32LE(dataBuf.length, 7);
    hdr.writeUInt32LE(dataBuf.length, 11);
    hdr[15] = 0x02; // Win32
    hdr[24] = 20; // UNP_VER
    hdr[25] = e.method ?? 0x30; // Store
    hdr.writeUInt16LE(nameBuf.length, 26);
    nameBuf.copy(hdr, 32);
    chunks.push(hdr, dataBuf);
  }
  chunks.push(Buffer.from([0xc4, 0x3d, 0x7b, 0x00, 0x40, 0x07, 0x00])); // ENDARC
  return Buffer.concat(chunks);
}

test('v1.8.11: Detección y extracción de RAR4 disfrazado de .avi (caso Narnia Parte1+Parte2), unión sin recodificar, bloqueo probe_score bajo y fallback .rar en películas', async () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'sebitv-rar-extract-test-'));
  try {
    // 1. Archivo normal AVI no dispara desempaquetado
    const plainAvi = path.join(tmpDir, 'normal.avi');
    fs.writeFileSync(plainAvi, Buffer.from('RIFF\x00\x00\x00\x00AVI LIST'));
    assert.equal(inspectArchiveMagic(plainAvi), null);
    const plainRes = await preparePlayableVideoFile(plainAvi, { workRoot: tmpDir });
    assert.equal(plainRes.extracted, false);
    assert.equal(plainRes.playablePath, plainAvi);

    // 2. RAR4 Store renombrado a .avi con Parte2 antes que Parte1 (debe ordenar Parte1 -> Parte2), subtítulo .srt y sample ignorado
    const part1Data = Buffer.from('RIFF_PART1_VIDEO_PAYLOAD_0001');
    const part2Data = Buffer.from('RIFF_PART2_VIDEO_PAYLOAD_0002');
    const subData = Buffer.from('1\n00:00:01,000 --> 00:00:04,000\nHola Narnia desde subtítulo interno con longitud suficiente para pasar validación.\n');
    const fakeAviRar = path.join(tmpDir, 'LAs cronicas del Narnia.El leon, la bruja y el armario.avi');
    fs.writeFileSync(
      fakeAviRar,
      buildTestRar4Archive([
        {
          name: 'Las.Cronicas.De.Narnia.El.Leon.La.Bruja.Y.El.Armario.Parte2.Spanish.Dual.XviD.AC3.HDRip..avi',
          data: part2Data,
        },
        { name: 'sample.avi', data: Buffer.from('SAMPLE_IGNORE') },
        {
          name: 'Las.Cronicas.De.Narnia.El.Leon.La.Bruja.Y.El.Armario.Parte1.Spanish.Dual.XviD.AC3.HDRip..avi',
          data: part1Data,
        },
        { name: 'subtitulo.es.srt', data: subData },
      ])
    );

    assert.equal(inspectArchiveMagic(fakeAviRar), 'rar4');
    const stages = [];
    let mergedInputs = null;
    const prepared = await preparePlayableVideoFile(fakeAviRar, {
      workRoot: tmpDir,
      onStage: (m) => stages.push(m),
      concatImpl: async (parts, outMkv) => {
        mergedInputs = parts.map((p) => ({ base: path.basename(p), content: fs.readFileSync(p, 'utf8') }));
        fs.writeFileSync(outMkv, Buffer.concat([part1Data, part2Data]));
        return outMkv;
      },
    });
    assert.equal(prepared.extracted, true);
    assert.equal(prepared.archiveType, 'rar4');
    assert.equal(prepared.mergedParts, 2);
    assert.ok(prepared.playablePath.endsWith('merged.mkv'));
    assert.equal(mergedInputs.length, 2);
    assert.match(mergedInputs[0].base, /Parte1/i);
    assert.match(mergedInputs[1].base, /Parte2/i);
    assert.equal(mergedInputs[0].content, part1Data.toString('utf8'));
    assert.equal(mergedInputs[1].content, part2Data.toString('utf8'));
    assert.equal(prepared.extractedSubtitlePaths.length, 1);
    assert.ok(stages.some((s) => /Extrayendo/i.test(s)));
    assert.ok(stages.some((s) => /Uniendo 2 partes/i.test(s)));

    // Las partes intermedias se eliminan tras la unión y cleanup() elimina el directorio temporal completo
    const extractDir = path.dirname(prepared.playablePath);
    assert.equal(fs.readdirSync(extractDir).filter((f) => f.endsWith('.avi')).length, 0);
    prepared.cleanup();
    assert.equal(fs.existsSync(extractDir), false);

    // 3. RAR4 Store con un único vídeo interno -> devuelve directamente el vídeo sin invocar concat
    const singleRar = path.join(tmpDir, 'single-movie.avi');
    fs.writeFileSync(
      singleRar,
      buildTestRar4Archive([{ name: 'Pelicula.Castellano.mkv', data: Buffer.from('SINGLE_MKV_CONTENT') }])
    );
    let concatCalled = false;
    const singlePrep = await preparePlayableVideoFile(singleRar, {
      workRoot: tmpDir,
      concatImpl: async () => {
        concatCalled = true;
      },
    });
    assert.equal(concatCalled, false);
    assert.equal(singlePrep.extracted, true);
    assert.equal(singlePrep.mergedParts, 0);
    assert.ok(singlePrep.playablePath.endsWith('Pelicula.Castellano.mkv'));
    singlePrep.cleanup();

    // 4. RAR4 cifrado con contraseña -> lanza error limpio y no deja carpeta temporal
    const encRar = path.join(tmpDir, 'encrypted.avi');
    fs.writeFileSync(
      encRar,
      buildTestRar4Archive([{ name: 'secret.avi', data: Buffer.from('ENCRYPTED'), encrypted: true }])
    );
    await assert.rejects(() => preparePlayableVideoFile(encRar, { workRoot: tmpDir }), /contrase[ñn]a/i);
    assert.equal(
      fs.readdirSync(tmpDir).filter((f) => f.startsWith('.sebitv-extract-')).length,
      0,
      'No deben quedar carpetas temporales tras error'
    );

    // 5. RAR4 con método comprimido (!= 0x30) solicita extractor externo (bsdtar/7z/unrar)
    const compRar = path.join(tmpDir, 'compressed.rar');
    fs.writeFileSync(
      compRar,
      buildTestRar4Archive([{ name: 'movie.avi', data: Buffer.from('COMPRESSED'), method: 0x33 }])
    );
    const compCheck = extractRar4StoredFiles(compRar, tmpDir);
    assert.equal(compCheck.needsExternalExtractor, true);

    // 6. assertValidProbedVideo bloquea falsos positivos tipo m4v con probe_score <= 10 sin audio ni duración
    const bogusM4v = [{ codec_type: 'video', codec_name: 'mpeg4' }];
    bogusM4v.durationSeconds = 0;
    bogusM4v.formatName = 'm4v';
    bogusM4v.probeScore = 5;
    assert.throws(() => assertValidProbedVideo(bogusM4v), /ilegible o no v[áa]lido/i);

    const validMkv = [
      { codec_type: 'video', codec_name: 'mpeg4' },
      { codec_type: 'audio', codec_name: 'ac3' },
    ];
    validMkv.durationSeconds = 8220;
    validMkv.formatName = 'matroska,webm';
    validMkv.probeScore = 100;
    assert.doesNotThrow(() => assertValidProbedVideo(validMkv));

    // 7. selectMovieFileFromTorrent acepta un único .rar/.zip grande como fallback si no hay vídeos sueltos
    const rarOnlyFiles = [
      { index: 0, name: 'Leeme.txt', size: 1200 },
      { index: 1, name: 'Narnia.2005.Castellano.rar', size: 2_360_000_000 },
    ];
    assert.equal(selectMovieFileFromTorrent(rarOnlyFiles)?.index, 1);

    // Rechaza archivos divididos multi-volumen (.part01.rar + .part02.rar) para no descargar volúmenes incompletos
    const multiVolFiles = [
      { index: 0, name: 'Narnia.part01.rar', size: 700_000_000 },
      { index: 1, name: 'Narnia.part02.rar', size: 700_000_000 },
    ];
    assert.equal(selectMovieFileFromTorrent(multiVolFiles), null);
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

test('v1.8.12: Bloqueo de Blu-rays Región A (QxR/SAMPA/NTSC "English French Spanish" = Latino), fusión de trackers al deduplicar y UDP scrape en Lupa (caso Acero puro)', async () => {
  // 1. Real Steel [QxR] SAMPA "English French Spanish" (Región A Norteamérica) -> Latino, NUNCA Castellano
  const qxrSampa = inspectReleaseLanguages(
    'Torrentio 1080p — Real Steel (2011) Extras (1080p BluRay x265 HEVC 10bit EAC3 7.1 English French Spanish SAMPA) [QxR] | Real Steel (2011) (1080p BluRay x265 SAMPA).mkv | 👤 42 💾 6.99 GB ⚙️ 1337x | 🇬🇧 / 🇪🇸 / 🇫🇷'
  );
  assert.equal(qxrSampa.hasExplicitCastellano, false, 'QxR SAMPA English+French+Spanish no debe marcarse como Castellano');
  assert.equal(qxrSampa.hasExplicitLatino, true, 'QxR SAMPA English+French+Spanish debe marcarse como Latino');
  assert.ok(qxrSampa.badges.includes('🇲🇽 Latino'));
  assert.ok(!qxrSampa.badges.includes('🇪🇸 Castellano'));

  // 2. Otros discos Región A / NTSC (Eng+Fre+Spa sin idiomas europeos de Región B) -> Latino, no Castellano
  const ntscDvd = inspectReleaseLanguages(
    'Torrentio DVD — Scarface (1983) DVD-R NTSC WS -eng/spa/fre- [TwiztidxxNinja] | 👤 2 💾 4.37 GB ⚙️ ThePirateBay | 🇬🇧 / 🇪🇸 / 🇫🇷'
  );
  assert.equal(ntscDvd.hasExplicitCastellano, false);
  assert.equal(ntscDvd.hasExplicitLatino, true);

  // 3. Multi-Audio europeo Región B (con Ger/Ita/Por) y trackers españoles verificados -> siguen siendo Castellano
  const euroMulti = inspectReleaseLanguages(
    'Torrentio 1080p — Breaking.Bad.S02E05.1080p.BluRay.Eng.Fre.Ger.Ita.Por.Spa-SGF | 👤 18 💾 3.1 GB ⚙️ 1337x | Multi Audio / 🇬🇧 / 🇫🇷 / 🇩🇪 / 🇮🇹 / 🇵🇹 / 🇪🇸'
  );
  assert.equal(euroMulti.hasExplicitCastellano, true);
  assert.equal(euroMulti.hasExplicitLatino, false);

  const pelisPanda4k = inspectReleaseLanguages(
    'Peerflix 4K — Acero puro [4K UHDreescalado][2160p][HDR10][DTS-HD 5.1 Castellano-DTS-HD 5.1-Ingles+Subs][ES-EN] | Acero puro 4Kreescalado2160.atomixhq.net.mkv | 🇪🇸 | 👤 5 💾 56.46 GB 🌐 PelisPanda'
  );
  assert.equal(pelisPanda4k.hasVerifiedCastellano, true);
  assert.equal(pelisPanda4k.hasExplicitCastellano, true);
  assert.equal(pelisPanda4k.resolution, '4K');

  // 4. Rip Hollywood "- Judas" no debe etiquetarse como Japonés (solo "[Judas]" fansub anime)
  const hollywoodJudas = inspectReleaseLanguages('Torrentio 1080p — Real Steel (2011) 1080p 5.1 BrRip x264 - Judas | 👤 168 💾 2.25 GB ⚙️ ThePirateBay');
  assert.equal(hollywoodJudas.hasJapaneseAudio, false);
  const animeJudas = inspectReleaseLanguages('[Judas] Suzume no Tojimari (Suzume) [1080p][Multi-Subs]');
  assert.equal(animeJudas.hasJapaneseAudio, true);
  assert.equal(animeJudas.hasVerifiedSpanishInMultiSub, true);

  // 5. En búsqueda automática de Acero puro (Castellano + Mejor resolución 4K > 1080p):
  //    QxR SAMPA queda descartado y ganan las versiones verificadas en Castellano real
  const aceroPool = [
    {
      source: 'imdb:1337x',
      matchedExactImdbEpisode: true,
      infoHash: '556a260ed7e314609f4d6507051c254259977f84',
      title:
        'Torrentio 1080p — Real Steel (2011) Extras (1080p BluRay x265 HEVC 10bit EAC3 7.1 English French Spanish SAMPA) [QxR] | Real Steel (2011) (1080p BluRay x265 SAMPA).mkv | 👤 42 💾 6.99 GB ⚙️ 1337x | 🇬🇧 / 🇪🇸 / 🇫🇷',
      seeders: 55,
      sizeBytes: 6.99 * 1024 ** 3,
    },
    {
      source: 'imdb:MejorTorrent',
      matchedExactImdbEpisode: true,
      infoHash: 'c2aabc32867b86629c277469b560e1e38455e585',
      title:
        'Torrentio 1080p — Acero Puro [MicroHD 1080p][DTS-MA 5.1-Castellano-AC3 5.1 Ingles+Subs][ES-EN] | 👤 1 💾 9.62 GB ⚙️ MejorTorrent | 🇬🇧 / 🇪🇸',
      seeders: 1,
      sizeBytes: 9.62 * 1024 ** 3,
    },
    {
      source: 'peerflix:PelisPanda',
      matchedExactImdbEpisode: true,
      infoHash: '9e49c3b794167520e6ca41e9da06e0e1d48f743b',
      title:
        'Peerflix 4K — Acero puro [4K UHDreescalado][2160p][HDR10][DTS-HD 5.1 Castellano-DTS-HD 5.1-Ingles+Subs][ES-EN] | Acero puro 4Kreescalado2160.atomixhq.net.mkv | 🇪🇸 | 👤 8 💾 56.46 GB 🌐 PelisPanda',
      seeders: 8,
      sizeBytes: 56.46 * 1024 ** 3,
    },
    {
      source: 'peerflix:GranTorrent',
      matchedExactImdbEpisode: true,
      infoHash: '726fbc9ca4e824d9c3b6aa781714d84d3eeeba2f',
      title:
        'Peerflix — Acero Puro [BluRay RIP][Spanish AC3 5.1][2012] | Acero Puro [BluRay RIP][Spanish AC3 5.1][2012][www.newpct.com].avi | 🇪🇸 | 👤 3 💾 2.12 GB 🌐 GranTorrent',
      seeders: 3,
      sizeBytes: 2.12 * 1024 ** 3,
    },
  ];
  const aceroAuto = scoreAndFilterCandidates(aceroPool, {
    isAnime: false,
    mediaType: 'movie',
    acceptedTitles: ['Acero puro', 'Real Steel'],
    year: 2011,
    preferences: { regular: { audioPrimary: 'es-ES', audioSecondary: 'none', videoQuality: 'best' } },
  });
  assert.equal(aceroAuto.length, 3);
  assert.ok(aceroAuto.every((c) => !/SAMPA|QxR/i.test(c.title)), 'QxR SAMPA no debe entrar en descarga Castellano');
  assert.equal(aceroAuto[0].resolution, '4K', 'En modo best con 8 semillas, 4K Castellano supera al SD de 2.12 GB');

  // 6. mergeMagnetTrackers combina trackers sin duplicar
  const mA = 'magnet:?xt=urn:btih:c2aabc32867b86629c277469b560e1e38455e585&tr=udp%3A%2F%2Ftracker.opentrackr.org%3A1337';
  const mB =
    'magnet:?xt=urn:btih:c2aabc32867b86629c277469b560e1e38455e585&tr=udp%3A%2F%2Ftracker.opentrackr.org%3A1337&tr=udp%3A%2F%2Fopen.tracker.cl%3A1337';
  const mergedMagnet = mergeMagnetTrackers(mA, mB);
  assert.match(mergedMagnet, /open\.tracker\.cl/);
  assert.equal((mergedMagnet.match(/opentrackr\.org/g) || []).length, 1);

  // 7. searchMovieCandidates fusiona trackers al deduplicar Torrentio+Peerflix y aplica UDP scrape también en la Lupa (allLanguages: true)
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'sebitv-acero-test-'));
  const db = new SebiDatabase(path.join(tmpDir, 'sebitv.db'));
  try {
    const hashMicro = 'c2aabc32867b86629c277469b560e1e38455e585';
    const hashDead = '9f076677936995746c9c9214ae702e517a6fe94e';
    const mockIndexers = {
      searchTorrentioByImdb: async () => [
        {
          source: 'imdb:MejorTorrent',
          infoHash: hashMicro,
          matchedExactImdbEpisode: true,
          title: 'Torrentio 1080p — Acero Puro [MicroHD 1080p][Castellano] | 👤 1 💾 9.62 GB ⚙️ MejorTorrent | 🇪🇸',
          seeders: 1,
          sizeBytes: 9.62 * 1024 ** 3,
          magnet: `magnet:?xt=urn:btih:${hashMicro}&tr=udp%3A%2F%2Ftracker.opentrackr.org%3A1337`,
        },
      ],
      searchPeerflixByImdb: async () => [
        {
          source: 'peerflix:Peerflix',
          infoHash: hashMicro,
          matchedExactImdbEpisode: true,
          title: 'Peerflix 1080p — Acero Puro [MicroHD 1080p][Castellano] | 🇪🇸 | 👤 1 💾 9.62 GB 🌐 Peerflix',
          seeders: 1,
          sizeBytes: 9.62 * 1024 ** 3,
          magnet: `magnet:?xt=urn:btih:${hashMicro}&tr=https%3A%2F%2Ftracker.aburaya.live%3A443%2Fannounce`,
        },
        {
          source: 'peerflix:Zonapelis',
          infoHash: hashDead,
          matchedExactImdbEpisode: true,
          title: 'Peerflix 1080p — Acero Puro (2011) BluRay 1080p Castellano 5.1 | 🇪🇸 | 👤 9 💾 5.50 GB 🌐 Zonapelis',
          seeders: 9,
          sizeBytes: 5.5 * 1024 ** 3,
          magnet: `magnet:?xt=urn:btih:${hashDead}&tr=udp%3A%2F%2Ftracker.opentrackr.org%3A1337`,
        },
      ],
      searchExt: async () => [],
      searchKnaben: async () => [],
      searchApibay: async () => [],
      searchProwlarr: async () => [],
      scrapeUdpSeeders: async () => new Map([[hashMicro, { seeders: 2, leechers: 1 }]]),
    };
    const eng = new SebiEngine({
      getConfig: () => ({ mediaRoot: tmpDir, downloadsRoot: tmpDir }),
      db,
      catalog: {},
      indexers: mockIndexers,
      qbit: {},
      jellyfin: {},
    });
    const fakeMovie = {
      id: 111,
      tmdb_id: 39254,
      imdb_id: 'tt0433035',
      title: 'Acero puro',
      original_title: 'Real Steel',
      search_titles_json: JSON.stringify(['Acero puro', 'Real Steel']),
      year: 2011,
      is_anime: 0,
      rejected_hashes_json: '[]',
    };

    const lupaList = await eng.searchMovieCandidates(fakeMovie, { allLanguages: true });
    assert.equal(lupaList.length, 2);
    assert.equal(lupaList[0].infoHash, hashMicro, 'El candidato vivo por UDP debe quedar por encima del torrent muerto Zonapelis en Lupa');
    assert.equal(lupaList[0].liveVerifiedSeeds, 2);
    assert.match(lupaList[0].magnet, /tracker\.aburaya\.live/, 'Debe conservar los trackers extra de Peerflix al deduplicar con Torrentio');
  } finally {
    db.close();
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

test('v1.8.13: sanea DeviceProfile de Jellyfin for Android en PlaybackInfo para evitar MediaCodecVideoRenderer error en transcodificación 4K H.264', async () => {
  const { default: http } = await import('node:http');

  // 1. Móvil Android sin HEVC Main 10 (ej. Redmi Note 13 Pro 4G Helio G99 / OUKITEL WP4 Helio A22):
  //    DeviceProfileBuilder.kt envía TranscodingProfiles h264/ts sin condiciones y CodecProfiles solo en "mpegts" (no "ts")
  const nonMain10Payload = {
    MaxStreamingBitrate: 120000000,
    DeviceProfile: {
      Name: 'Jellyfin for Android',
      MaxStreamingBitrate: 120000000,
      TranscodingProfiles: [
        { Type: 'Video', Container: 'ts', VideoCodec: 'h264', AudioCodec: 'aac,ac3,eac3', Protocol: 'hls', Conditions: [] },
        { Type: 'Video', Container: 'mkv', VideoCodec: 'h264', AudioCodec: 'aac,ac3,eac3', Protocol: 'hls', Conditions: [] },
        { Type: 'Audio', Container: 'mp3', VideoCodec: '', AudioCodec: 'mp3', Protocol: 'http', Conditions: [] },
      ],
      CodecProfiles: [
        {
          Type: 'Video',
          Container: 'mkv',
          Codec: 'hevc',
          ApplyConditions: [],
          Conditions: [{ Condition: 'EqualsAny', Property: 'VideoProfile', Value: 'main', IsRequired: false }],
        },
        {
          Type: 'Video',
          Container: 'mpegts',
          Codec: 'h264',
          ApplyConditions: [],
          Conditions: [{ Condition: 'EqualsAny', Property: 'VideoProfile', Value: 'high 10|high|main|baseline', IsRequired: false }],
        },
      ],
    },
  };

  const res1 = sanitizeAndroidPlaybackInfoPayload(nonMain10Payload);
  assert.equal(res1.modified, true);
  assert.equal(res1.hasHevcMain10, false);
  assert.equal(res1.directPlayCapped, true);

  // TranscodingProfiles de vídeo limitados a 1920x1080 <= 16 Mbps (audio intacto)
  const tsTranscode = res1.payload.DeviceProfile.TranscodingProfiles[0];
  assert.equal(tsTranscode.Conditions.find((c) => c.Property === 'Width')?.Value, '1920');
  assert.equal(tsTranscode.Conditions.find((c) => c.Property === 'Height')?.Value, '1080');
  assert.equal(tsTranscode.Conditions.find((c) => c.Property === 'VideoBitrate')?.Value, '16000000');
  assert.equal(res1.payload.DeviceProfile.TranscodingProfiles[2].Conditions.length, 0);

  // CodecProfile dedicado para ts/h264 añadido (corrige el desajuste mpegts vs ts de DeviceProfileBuilder.kt)
  const tsCodec = res1.payload.DeviceProfile.CodecProfiles.find((cp) => cp.Container === 'ts' && cp.Codec === 'h264');
  assert.ok(tsCodec, 'Debe inyectar CodecProfile para container=ts y codec=h264');
  assert.equal(tsCodec.Conditions.find((c) => c.Property === 'VideoProfile')?.Value, 'high|main|baseline');
  assert.equal(tsCodec.Conditions.find((c) => c.Property === 'VideoLevel')?.Value, '41');
  assert.equal(tsCodec.Conditions.find((c) => c.Property === 'Width')?.Value, '1920');
  assert.equal(tsCodec.Conditions.find((c) => c.Property === 'Height')?.Value, '1080');
  assert.equal(tsCodec.Conditions.find((c) => c.Property === 'VideoBitrate')?.Value, '16000000');

  // En móvil sin Main 10: Direct Play limitado a 1080p y high 10 eliminado de h264
  const mkvHevc = res1.payload.DeviceProfile.CodecProfiles.find((cp) => cp.Container === 'mkv' && cp.Codec === 'hevc');
  assert.equal(mkvHevc.Conditions.find((c) => c.Property === 'Width')?.Value, '1920');
  assert.equal(mkvHevc.Conditions.find((c) => c.Property === 'Height')?.Value, '1080');
  const mpegtsH264 = res1.payload.DeviceProfile.CodecProfiles.find((cp) => cp.Container === 'mpegts' && cp.Codec === 'h264');
  assert.equal(mpegtsH264.Conditions.find((c) => c.Property === 'VideoProfile')?.Value, 'high|main|baseline');
  assert.equal(mpegtsH264.Conditions.find((c) => c.Property === 'VideoLevel')?.Value, '41');

  // 2. Móvil Android CON HEVC Main 10 (ej. gama alta): mantiene Direct Play 4K HEVC intacto pero protege transcodificación H.264
  const main10Payload = {
    DeviceProfile: {
      Name: 'Jellyfin for Android',
      TranscodingProfiles: [
        {
          Type: 'Video',
          Container: 'ts',
          VideoCodec: 'h264',
          AudioCodec: 'aac,eac3',
          Protocol: 'hls',
          Conditions: [{ Condition: 'LessThanEqual', Property: 'VideoBitrate', Value: '8000000', IsRequired: false }],
        },
      ],
      CodecProfiles: [
        {
          Type: 'Video',
          Container: 'mkv',
          Codec: 'hevc',
          ApplyConditions: [],
          Conditions: [{ Condition: 'EqualsAny', Property: 'VideoProfile', Value: 'main|main 10', IsRequired: false }],
        },
      ],
    },
  };
  const res2 = sanitizeAndroidPlaybackInfoPayload(main10Payload);
  assert.equal(res2.modified, true);
  assert.equal(res2.hasHevcMain10, true);
  assert.equal(res2.directPlayCapped, false);
  // Conserva límites más estrictos ya impuestos por el cliente (8 Mbps < 16 Mbps)
  assert.equal(res2.payload.DeviceProfile.TranscodingProfiles[0].Conditions.find((c) => c.Property === 'VideoBitrate')?.Value, '8000000');
  // No limita Direct Play 4K HEVC en móviles compatibles con Main 10
  assert.equal(res2.payload.DeviceProfile.CodecProfiles[0].Conditions.find((c) => c.Property === 'Width'), undefined);

  // 3. Reproductor externo (VLC/MPV) y Jellyfin Web no deben modificarse jamás
  const extRes = sanitizeAndroidPlaybackInfoPayload({
    DeviceProfile: { Name: 'Jellyfin for Android External Player', TranscodingProfiles: [] },
  });
  assert.equal(extRes.modified, false);

  const webRes = sanitizeAndroidPlaybackInfoPayload({
    DeviceProfile: {
      Name: 'Chrome Android',
      TranscodingProfiles: [{ Type: 'Video', Container: 'mp4', VideoCodec: 'hevc', Conditions: [] }],
    },
  });
  assert.equal(webRes.modified, false);

  // 4. Integración HTTP real de proxyPlaybackInfoToJellyfin (Content-Length actualizado y passthrough sin tocar Web)
  let receivedBody = null;
  let receivedContentLength = null;
  const upstreamSrv = http.createServer(async (req, res) => {
    const chunks = [];
    for await (const c of req) chunks.push(c);
    receivedBody = Buffer.concat(chunks).toString('utf8');
    receivedContentLength = Number(req.headers['content-length']);
    res.writeHead(200, { 'Content-Type': 'application/json' });
    res.end(JSON.stringify({ ok: true }));
  });
  await new Promise((r) => upstreamSrv.listen(0, '127.0.0.1', r));
  const upPort = upstreamSrv.address().port;

  const proxySrv = http.createServer((req, res) => {
    proxyPlaybackInfoToJellyfin(req, res, `http://127.0.0.1:${upPort}`, '/Items/abc/PlaybackInfo');
  });
  await new Promise((r) => proxySrv.listen(0, '127.0.0.1', r));
  const pxPort = proxySrv.address().port;

  try {
    const androidPost = {
      DeviceProfile: {
        Name: 'Jellyfin for Android',
        TranscodingProfiles: [{ Type: 'Video', Container: 'ts', VideoCodec: 'h264', AudioCodec: 'eac3', Protocol: 'hls', Conditions: [] }],
        CodecProfiles: [],
      },
    };
    const r1 = await fetch(`http://127.0.0.1:${pxPort}/Items/abc/PlaybackInfo`, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        Authorization: 'MediaBrowser Client="Jellyfin for Android", Device="OUKITEL WP4", DeviceId="dev1", Version="2.7.3"',
      },
      body: JSON.stringify(androidPost),
    });
    assert.equal(r1.status, 200);
    assert.equal(receivedContentLength, Buffer.byteLength(receivedBody));
    const fwdJson = JSON.parse(receivedBody);
    assert.equal(fwdJson.DeviceProfile.TranscodingProfiles[0].Conditions.find((c) => c.Property === 'Width')?.Value, '1920');
    assert.ok(fwdJson.DeviceProfile.CodecProfiles.some((cp) => cp.Container === 'ts' && cp.Codec === 'h264'));
  } finally {
    await new Promise((r) => proxySrv.close(r));
    await new Promise((r) => upstreamSrv.close(r));
  }
});

test('v1.8.14: Panel Almacenamiento exclusivo para administradores con desglose por usuario, 3 bibliotecas, fecha exacta de descarga, última visualización y borrado por usuario/servidor', async () => {
  const httpMod = await import('node:http');
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'sebitv-admin-storage-test-'));
  const prevDataDir = process.env.DATA_DIR;
  const prevMediaRoot = process.env.MEDIA_ROOT;
  const prevDlRoot = process.env.DOWNLOADS_ROOT;
  const prevJfUrl = process.env.JELLYFIN_URL;

  const adminRawId = '11111111-2222-3333-4444-555555555555';
  const adminUid = '11111111222233334444555555555555';
  const evaRawId = 'eeeeeeee-1111-2222-3333-444444444444';
  const evaUid = 'eeeeeeee111122223333444444444444';

  const extractTok = (req) => {
    const auth = String(req.headers.authorization || '');
    const m = auth.match(/Token="([^"]+)"/i);
    return m ? m[1] : String(req.headers['x-emby-token'] || '');
  };

  const mockJf = httpMod.createServer((req, res) => {
    const tok = extractTok(req);
    const u = new URL(req.url, 'http://127.0.0.1');
    if (u.pathname === '/System/Info/Public') {
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ Id: 'srv-1', ServerName: 'SebiTV', Version: '12.4.0' }));
      return;
    }
    if (u.pathname === '/Users/Me') {
      if (tok === 'tok-admin') {
        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ Id: adminRawId, Name: 'Sebilebi', Policy: { IsAdministrator: true } }));
        return;
      }
      if (tok === 'tok-eva') {
        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ Id: evaRawId, Name: 'Eva', Policy: { IsAdministrator: false } }));
        return;
      }
      res.writeHead(401);
      res.end();
      return;
    }
    if (u.pathname === '/Users') {
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(
        JSON.stringify([
          { Id: adminRawId, Name: 'Sebilebi', Policy: { IsAdministrator: true } },
          { Id: evaRawId, Name: 'Eva', Policy: { IsAdministrator: false } },
        ])
      );
      return;
    }
    if (u.pathname === `/Users/${evaRawId}/Items`) {
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(
        JSON.stringify({
          Items: [
            {
              Type: 'Movie',
              Path: `/data/media/users/${evaUid}/movies/Shared Movie (2026)/Shared Movie (2026).mkv`,
              ProviderIds: { Tmdb: '9001' },
              RunTimeTicks: 72000000000,
              UserData: {
                Played: true,
                PlayCount: 1,
                LastPlayedDate: '2026-12-09T21:15:30.000Z',
              },
            },
          ],
        })
      );
      return;
    }
    if (u.pathname === `/Users/${adminRawId}/Items`) {
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(
        JSON.stringify({
          Items: [
            {
              Type: 'Episode',
              Path: `/data/media/users/${adminUid}/anime/Slime (2018)/Season 01/Slime - S01E01.mkv`,
              ParentIndexNumber: 1,
              IndexNumber: 1,
              RunTimeTicks: 14000000000,
              UserData: {
                Played: false,
                PlaybackPositionTicks: 7000000000,
                PlayCount: 1,
                LastPlayedDate: '2026-12-10T10:05:00.000Z',
              },
            },
          ],
        })
      );
      return;
    }
    if (u.pathname === '/Sessions') {
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify([]));
      return;
    }
    if (u.pathname === '/Library/Refresh' || u.pathname === '/Library/Media/Updated') {
      res.writeHead(204);
      res.end();
      return;
    }
    res.writeHead(404);
    res.end();
  });

  await new Promise((r) => mockJf.listen(0, '127.0.0.1', r));
  const jfPort = mockJf.address().port;

  const mediaRoot = path.join(tmpDir, 'library');
  const dlRoot = path.join(tmpDir, 'downloads');
  fs.mkdirSync(mediaRoot, { recursive: true });
  fs.mkdirSync(dlRoot, { recursive: true });

  process.env.DATA_DIR = path.join(tmpDir, 'config');
  process.env.MEDIA_ROOT = mediaRoot;
  process.env.DOWNLOADS_ROOT = dlRoot;
  process.env.JELLYFIN_URL = `http://127.0.0.1:${jfPort}`;

  const app = createSebiApp();
  app.db.setSetting('multiUserMigratedV1', '1');
  app.db.setSetting('jellyfinAccessToken', 'tok-admin');
  await new Promise((r) => app.server.listen(0, '127.0.0.1', r));
  const baseUrl = `http://127.0.0.1:${app.server.address().port}`;

  try {
    // Crear ficheros físicos reales en _pool y hardlinks en bibliotecas personales
    const sharedMovieDir = path.join(mediaRoot, '_pool', 'movies', 'Shared Movie (2026)');
    const sharedMoviePath = path.join(sharedMovieDir, 'Shared Movie (2026).mkv');
    fs.mkdirSync(sharedMovieDir, { recursive: true });
    fs.writeFileSync(sharedMoviePath, Buffer.alloc(1024 * 600, 1)); // 600 KB

    const evaMovieDir = path.join(mediaRoot, '_pool', 'movies', 'Eva Unwatched (2026)');
    const evaMoviePath = path.join(evaMovieDir, 'Eva Unwatched (2026).mkv');
    fs.mkdirSync(evaMovieDir, { recursive: true });
    fs.writeFileSync(evaMoviePath, Buffer.alloc(1024 * 400, 2)); // 400 KB

    const orphanMovieDir = path.join(mediaRoot, '_pool', 'movies', 'Orphan Film (2020)');
    const orphanMoviePath = path.join(orphanMovieDir, 'Orphan Film (2020).mkv');
    fs.mkdirSync(orphanMovieDir, { recursive: true });
    fs.writeFileSync(orphanMoviePath, Buffer.alloc(1024 * 250, 3)); // 250 KB

    const animeShowDir = path.join(mediaRoot, '_pool', 'anime', 'Slime (2018)');
    const animeEp1Path = path.join(animeShowDir, 'Season 01', 'Slime - S01E01.mkv');
    const animeEp2Path = path.join(animeShowDir, 'Season 01', 'Slime - S01E02.mkv');
    fs.mkdirSync(path.dirname(animeEp1Path), { recursive: true });
    fs.writeFileSync(animeEp1Path, Buffer.alloc(1024 * 200, 4));
    fs.writeFileSync(animeEp2Path, Buffer.alloc(1024 * 300, 5));

    // Residuo antiguo en /data/downloads (> 120s de antigüedad)
    const staleDlDir = path.join(dlRoot, 'OldStaleRelease');
    fs.mkdirSync(staleDlDir, { recursive: true });
    const staleFile = path.join(staleDlDir, 'stale.mkv');
    fs.writeFileSync(staleFile, Buffer.alloc(1024 * 150, 6));
    const oldDate = new Date(Date.now() - 3600 * 1000);
    fs.utimesSync(staleFile, oldDate, oldDate);
    fs.utimesSync(staleDlDir, oldDate, oldDate);

    // Registrar en SQLite y enlazar por hardlink
    const mShared = app.db.upsertCatalogItem({
      tmdbId: 9001,
      mediaType: 'movie',
      isAnime: false,
      title: 'Shared Movie',
      year: 2026,
      folderPath: sharedMovieDir,
    });
    app.db.updateMovieDownloadState(mShared.id, {
      status: 'available',
      progress: 100,
      filePath: sharedMoviePath,
      downloadedAt: '2026-12-08T14:20:10.000Z',
    });
    await app.engine.linkMovieForUser(evaUid, app.db.getCatalogItemById(mShared.id), { notify: false });
    await app.engine.linkMovieForUser(adminUid, app.db.getCatalogItemById(mShared.id), { notify: false });

    const mEva = app.db.upsertCatalogItem({
      tmdbId: 9002,
      mediaType: 'movie',
      isAnime: false,
      title: 'Eva Unwatched',
      year: 2026,
      folderPath: evaMovieDir,
    });
    app.db.updateMovieDownloadState(mEva.id, {
      status: 'available',
      progress: 100,
      filePath: evaMoviePath,
      downloadedAt: '2026-12-09T18:30:00.000Z',
    });
    await app.engine.linkMovieForUser(evaUid, app.db.getCatalogItemById(mEva.id), { notify: false });

    const mOrphan = app.db.upsertCatalogItem({
      tmdbId: 9003,
      mediaType: 'movie',
      isAnime: false,
      title: 'Orphan Film',
      year: 2020,
      folderPath: orphanMovieDir,
    });
    app.db.updateMovieDownloadState(mOrphan.id, {
      status: 'available',
      progress: 100,
      filePath: orphanMoviePath,
      downloadedAt: '2026-12-01T11:00:00.000Z',
    });

    const animeItem = app.db.upsertCatalogItem({
      tmdbId: 8001,
      mediaType: 'tv',
      isAnime: true,
      title: 'Slime',
      year: 2018,
      folderPath: animeShowDir,
    });
    app.db.upsertSeason({ itemId: animeItem.id, seasonNumber: 1, title: 'Temporada 1', episodeCount: 2 });
    app.db.upsertEpisode({ itemId: animeItem.id, seasonNumber: 1, episodeNumber: 1, absNumber: 1, title: 'Ep 1' });
    app.db.upsertEpisode({ itemId: animeItem.id, seasonNumber: 1, episodeNumber: 2, absNumber: 2, title: 'Ep 2' });
    const ep1 = app.db.getEpisodeByCoords(animeItem.id, 1, 1);
    const ep2 = app.db.getEpisodeByCoords(animeItem.id, 1, 2);
    app.db.updateEpisodeState(ep1.id, {
      status: 'available',
      progress: 100,
      filePath: animeEp1Path,
      downloadedAt: '2026-12-09T09:00:00.000Z',
    });
    app.db.updateEpisodeState(ep2.id, {
      status: 'available',
      progress: 100,
      filePath: animeEp2Path,
      downloadedAt: '2026-12-10T09:15:45.000Z',
    });
    await app.engine.linkEpisodeForUser(adminUid, animeItem, app.db.getEpisodeById(ep1.id), { notify: false });
    await app.engine.linkEpisodeForUser(adminUid, animeItem, app.db.getEpisodeById(ep2.id), { notify: false });

    // 1. Seguridad RBAC estricta: invitados y anónimos reciben HTTP 403
    assert.equal((await fetch(`${baseUrl}/api/admin/storage`)).status, 403);
    assert.equal(
      (await fetch(`${baseUrl}/api/admin/storage`, { headers: { 'X-Jellyfin-Token': 'tok-eva' } })).status,
      403
    );
    assert.equal(
      (
        await fetch(`${baseUrl}/api/admin/storage/delete`, {
          method: 'POST',
          headers: { 'Content-Type': 'application/json', 'X-Jellyfin-Token': 'tok-eva' },
          body: JSON.stringify({ kind: 'movie', itemId: mEva.id, scope: 'server' }),
        })
      ).status,
      403
    );

    // 2. El administrador obtiene el informe completo sin duplicar hardlinks
    const repRes = await fetch(`${baseUrl}/api/admin/storage`, {
      headers: { 'X-Jellyfin-Token': 'tok-admin' },
    });
    assert.equal(repRes.status, 200);
    const rep = await repRes.json();
    assert.equal(rep.ok, true);
    // Físicamente en _pool: 600KB (shared solo 1 vez) + 400KB + 250KB = 1250 KB películas; 500 KB anime
    assert.equal(rep.breakdown.moviesBytes, 1024 * 1250);
    assert.equal(rep.breakdown.animeBytes, 1024 * 500);
    assert.equal(rep.breakdown.poolTotalBytes, 1024 * 1750);
    assert.equal(rep.breakdown.downloadsBytes, 1024 * 150);

    const sebiUser = rep.users.find((u) => u.userId === adminUid);
    const evaUser = rep.users.find((u) => u.userId === evaUid);
    assert.ok(sebiUser && evaUser);

    // Sebilebi: 600KB peli compartida + 500KB anime propio = 1100KB total (500KB exclusivo, 600KB compartido)
    assert.equal(sebiUser.totalBytes, 1024 * 1100);
    assert.equal(sebiUser.exclusiveBytes, 1024 * 500);
    assert.equal(sebiUser.sharedBytes, 1024 * 600);
    assert.equal(sebiUser.libraries.anime.count, 1);
    assert.equal(sebiUser.libraries.anime.episodeCount, 2);
    const slimeRow = sebiUser.libraries.anime.items[0];
    assert.equal(slimeRow.downloadedAt, '2026-12-10T09:15:45.000Z');
    assert.equal(slimeRow.lastPlayedAt, '2026-12-10T10:05:00.000Z');
    assert.equal(slimeRow.episodes[0].playedPct, 50);
    assert.equal(slimeRow.episodes[1].lastPlayedAt, null); // Ep 2 nunca visto -> null (UI muestra "—")

    // Eva: 600KB peli vista + 400KB peli sin ver = 1000KB total (400KB exclusivo, 600KB compartido)
    assert.equal(evaUser.totalBytes, 1024 * 1000);
    assert.equal(evaUser.exclusiveBytes, 1024 * 400);
    const evaSharedMov = evaUser.libraries.movies.items.find((m) => m.tmdbId === 9001);
    const evaUnwatchedMov = evaUser.libraries.movies.items.find((m) => m.tmdbId === 9002);
    assert.equal(evaSharedMov.downloadedAt, '2026-12-08T14:20:10.000Z');
    assert.equal(evaSharedMov.lastPlayedAt, '2026-12-09T21:15:30.000Z');
    assert.equal(evaSharedMov.played, true);
    assert.equal(evaSharedMov.sharedWith[0].name, 'Sebilebi');
    assert.equal(evaUnwatchedMov.downloadedAt, '2026-12-09T18:30:00.000Z');
    assert.equal(evaUnwatchedMov.lastPlayedAt, null);
    assert.equal(evaUnwatchedMov.played, false);

    // Huérfanos detectados: Orphan Film (250KB) + OldStaleRelease (150KB)
    assert.equal(rep.orphans.length, 2);
    assert.ok(rep.orphans.some((o) => o.kind === 'movie' && o.tmdbId === 9003));
    assert.ok(rep.orphans.some((o) => o.kind === 'orphan_download' && o.entryName === 'OldStaleRelease'));

    // 3. Quitar película compartida SOLO de Eva (scope: 'user') conserva el archivo en _pool para Sebilebi
    const unlinkEvaRes = await fetch(`${baseUrl}/api/admin/storage/delete`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', 'X-Jellyfin-Token': 'tok-admin' },
      body: JSON.stringify({ kind: 'movie', itemId: mShared.id, scope: 'user', targetUserId: evaUid }),
    });
    assert.equal(unlinkEvaRes.status, 200);
    assert.equal(fs.existsSync(sharedMoviePath), true, 'El archivo físico debe seguir en _pool para Sebilebi');

    // 4. Eliminar toda una serie/anime del servidor + eliminar huérfanos limpia el disco por completo
    const delAnimeRes = await fetch(`${baseUrl}/api/admin/storage/delete`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', 'X-Jellyfin-Token': 'tok-admin' },
      body: JSON.stringify({ kind: 'series', itemId: animeItem.id, scope: 'server' }),
    });
    assert.equal(delAnimeRes.status, 200);
    assert.equal(fs.existsSync(animeEp1Path), false);
    assert.equal(fs.existsSync(animeEp2Path), false);

    const delOrphanDl = await fetch(`${baseUrl}/api/admin/storage/delete`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', 'X-Jellyfin-Token': 'tok-admin' },
      body: JSON.stringify({ kind: 'orphan_download', entryName: 'OldStaleRelease' }),
    });
    assert.equal(delOrphanDl.status, 200);
    assert.equal(fs.existsSync(staleDlDir), false);

    const delOrphanMov = await fetch(`${baseUrl}/api/admin/storage/delete`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', 'X-Jellyfin-Token': 'tok-admin' },
      body: JSON.stringify({ kind: 'movie', itemId: mOrphan.id, scope: 'server' }),
    });
    assert.equal(delOrphanMov.status, 200);
    assert.equal(fs.existsSync(orphanMoviePath), false);

    // Verificar pestaña UI restringida exclusivamente a administradores
    const uiSource = fs.readFileSync(path.join(process.cwd(), 'jellyfin-web', 'sebitv-ui.js'), 'utf8');
    assert.ok(uiSource.includes('id="sebitv-nav-storage"'));
    assert.ok(uiSource.includes("if (state.isJellyfinAdmin !== true)"));
  } finally {
    await new Promise((r) => app.server.close(r));
    await new Promise((r) => mockJf.close(r));
    app.db.close();
    process.env.DATA_DIR = prevDataDir;
    process.env.MEDIA_ROOT = prevMediaRoot;
    process.env.DOWNLOADS_ROOT = prevDlRoot;
    process.env.JELLYFIN_URL = prevJfUrl;
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

test('v1.8.16: cualquier película, serie o capítulo ya descargado por otro usuario muestra Play directo y reproduce en 1 clic sin tocar el perfil del dueño original', async () => {
  const httpMod = await import('node:http');
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'sebitv-direct-play-cached-'));
  const prevDataDir = process.env.DATA_DIR;
  const prevMediaRoot = process.env.MEDIA_ROOT;
  const prevDlRoot = process.env.DOWNLOADS_ROOT;
  const prevJfUrl = process.env.JELLYFIN_URL;

  const evaRawId = 'eeeeeeee-1111-2222-3333-444444444444';
  const evaUid = 'eeeeeeee111122223333444444444444';
  const sebiRawId = '11111111-2222-3333-4444-555555555555';
  const sebiUid = '11111111222233334444555555555555';

  const notifiedPaths = [];
  const extractTok = (req) => {
    const auth = String(req.headers.authorization || '');
    const m = auth.match(/Token="([^"]+)"/i);
    return m ? m[1] : String(req.headers['x-emby-token'] || '');
  };

  const mockJf = httpMod.createServer(async (req, res) => {
    const tok = extractTok(req);
    const u = new URL(req.url, 'http://127.0.0.1');
    if (u.pathname === '/System/Info/Public') {
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ Id: 'srv-1', ServerName: 'SebiTV', Version: '12.4.0' }));
      return;
    }
    if (u.pathname === '/Users/Me') {
      if (tok === 'tok-sebi') {
        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ Id: sebiRawId, Name: 'Sebilebi', Policy: { IsAdministrator: true } }));
        return;
      }
      if (tok === 'tok-eva') {
        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ Id: evaRawId, Name: 'Eva', Policy: { IsAdministrator: false } }));
        return;
      }
      res.writeHead(401);
      res.end();
      return;
    }
    if (u.pathname === '/Users') {
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(
        JSON.stringify([
          { Id: sebiRawId, Name: 'Sebilebi', Policy: { IsAdministrator: true } },
          { Id: evaRawId, Name: 'Eva', Policy: { IsAdministrator: false } },
        ])
      );
      return;
    }
    if (u.pathname === '/Library/Media/Updated') {
      const chunks = [];
      for await (const c of req) chunks.push(c);
      const parsed = JSON.parse(Buffer.concat(chunks).toString('utf8') || '{}');
      for (const upd of parsed.Updates || []) {
        if (upd.Path) notifiedPaths.push(upd.Path);
      }
      res.writeHead(204);
      res.end();
      return;
    }
    if (u.pathname === `/Users/${sebiUid}/Items` || u.pathname === '/Items') {
      // Simula que Jellyfin indexa el archivo del usuario en cuanto recibe notifyMediaUpdated
      const items = [];
      if (notifiedPaths.some((p) => p.includes(`/users/${sebiUid}/movies/La Odisea (2026)/La Odisea (2026).mkv`))) {
        items.push({
          Id: 'jf-sebi-odisea',
          Path: `/data/media/users/${sebiUid}/movies/La Odisea (2026)/La Odisea (2026).mkv`,
          LocationType: 'FileSystem',
          MediaSources: [{ Id: 'ms-1' }],
        });
      }
      if (notifiedPaths.some((p) => p.includes(`/users/${sebiUid}/series/Test Show (2025)/Season 01/Test Show - S01E01.mkv`))) {
        items.push({
          Id: 'jf-sebi-ep1',
          Path: `/data/media/users/${sebiUid}/series/Test Show (2025)/Season 01/Test Show - S01E01.mkv`,
          LocationType: 'FileSystem',
          MediaSources: [{ Id: 'ms-2' }],
        });
      }
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ Items: items }));
      return;
    }
    if (u.pathname === '/Library/Refresh' || u.pathname === '/Library/VirtualFolders') {
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify([]));
      return;
    }
    res.writeHead(404);
    res.end();
  });

  await new Promise((r) => mockJf.listen(0, '127.0.0.1', r));
  const jfPort = mockJf.address().port;

  const mediaRoot = path.join(tmpDir, 'library');
  const dlRoot = path.join(tmpDir, 'downloads');
  fs.mkdirSync(mediaRoot, { recursive: true });
  fs.mkdirSync(dlRoot, { recursive: true });

  process.env.DATA_DIR = path.join(tmpDir, 'config');
  process.env.MEDIA_ROOT = mediaRoot;
  process.env.DOWNLOADS_ROOT = dlRoot;
  process.env.JELLYFIN_URL = `http://127.0.0.1:${jfPort}`;

  const app = createSebiApp();
  app.db.setSetting('multiUserMigratedV1', '1');
  app.db.setSetting('jellyfinAccessToken', 'tok-sebi');
  await new Promise((r) => app.server.listen(0, '127.0.0.1', r));
  const baseUrl = `http://127.0.0.1:${app.server.address().port}`;

  try {
    // 1. Verificar en UI que NO queda ningún botón de "Activar en mi perfil" ni "Activar (0 s)"
    const uiSource = fs.readFileSync(path.join(process.cwd(), 'jellyfin-web', 'sebitv-ui.js'), 'utf8');
    assert.equal(uiSource.includes('Activar en mi perfil'), false);
    assert.equal(uiSource.includes('Activar (0 s)'), false);
    assert.equal(uiSource.includes('Activar Capítulo'), false);
    assert.ok(uiSource.includes("if (item.status === 'available' || item.status === 'cached')"));
    assert.ok(uiSource.includes("if (ep.status === 'available' || ep.status === 'cached')"));

    // 2. Eva tiene descargada una película y un capítulo de serie (Sebilebi NO los ha descargado todavía)
    const poolMovDir = path.join(mediaRoot, '_pool', 'movies', 'La Odisea (2026)');
    const poolMovPath = path.join(poolMovDir, 'La Odisea (2026).mkv');
    fs.mkdirSync(poolMovDir, { recursive: true });
    fs.writeFileSync(poolMovPath, 'MOVIE_DATA_ODISEA');

    const mov = app.db.upsertCatalogItem({
      tmdbId: 50001,
      mediaType: 'movie',
      isAnime: false,
      title: 'La Odisea',
      year: 2026,
      folderPath: poolMovDir,
    });
    app.db.updateMovieDownloadState(mov.id, { status: 'available', progress: 100, filePath: poolMovPath });
    await app.engine.linkMovieForUser(evaUid, app.db.getCatalogItemById(mov.id), { notify: false });

    const poolShowDir = path.join(mediaRoot, '_pool', 'series', 'Test Show (2025)');
    const poolEpPath = path.join(poolShowDir, 'Season 01', 'Test Show - S01E01.mkv');
    fs.mkdirSync(path.dirname(poolEpPath), { recursive: true });
    fs.writeFileSync(poolEpPath, 'EPISODE_DATA_S01E01');

    const show = app.db.upsertCatalogItem({
      tmdbId: 50002,
      mediaType: 'tv',
      isAnime: false,
      title: 'Test Show',
      year: 2025,
      folderPath: poolShowDir,
    });
    app.db.upsertSeason({ itemId: show.id, seasonNumber: 1, title: 'Temporada 1', episodeCount: 1 });
    app.db.upsertEpisode({ itemId: show.id, seasonNumber: 1, episodeNumber: 1, absNumber: 1, title: 'Piloto' });
    const ep1 = app.db.getEpisodeByCoords(show.id, 1, 1);
    app.db.updateEpisodeState(ep1.id, { status: 'available', progress: 100, filePath: poolEpPath });
    await app.engine.linkEpisodeForUser(evaUid, show, app.db.getEpisodeById(ep1.id), { notify: false });

    // 3. Sebilebi pulsa Play directamente sobre la película de Eva (sin ningún botón de "Activar")
    const playMovRes = await fetch(`${baseUrl}/api/play-target`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', 'X-Jellyfin-Token': 'tok-sebi' },
      body: JSON.stringify({ mediaType: 'movie', itemId: mov.id }),
    });
    const playMovData = await playMovRes.json();
    assert.equal(playMovRes.status, 200);
    assert.equal(playMovData.jellyfinId, 'jf-sebi-odisea');

    // Hardlink de 0 MB creado para Sebilebi y la copia de Eva sigue 100% intacta
    const sebiMovPath = app.engine.getUserMovieFilePath(sebiUid, app.db.getCatalogItemById(mov.id));
    const evaMovPath = app.engine.getUserMovieFilePath(evaUid, app.db.getCatalogItemById(mov.id));
    assert.equal(fs.existsSync(sebiMovPath), true);
    assert.equal(fs.existsSync(evaMovPath), true);
    assert.equal(fs.statSync(sebiMovPath).ino, fs.statSync(poolMovPath).ino);
    assert.equal(fs.statSync(evaMovPath).ino, fs.statSync(poolMovPath).ino);
    assert.equal(app.db.getUserItem(evaUid, mov.id)?.linked, 1);

    // 4. Sebilebi pulsa Play directamente sobre el capítulo de serie descargado por Eva
    const playEpRes = await fetch(`${baseUrl}/api/play-target`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', 'X-Jellyfin-Token': 'tok-sebi' },
      body: JSON.stringify({ mediaType: 'tv', itemId: show.id, episodeId: ep1.id }),
    });
    const playEpData = await playEpRes.json();
    assert.equal(playEpRes.status, 200);
    assert.equal(playEpData.jellyfinId, 'jf-sebi-ep1');

    const evaEpPath = app.engine.getUserEpisodeFilePath(evaUid, show, app.db.getEpisodeById(ep1.id));
    const sebiEpPath = app.engine.getUserEpisodeFilePath(sebiUid, show, app.db.getEpisodeById(ep1.id));
    assert.equal(fs.existsSync(evaEpPath), true);
    assert.equal(fs.existsSync(sebiEpPath), true);
    assert.equal(fs.statSync(sebiEpPath).ino, fs.statSync(poolEpPath).ino);
    assert.equal(app.db.getUserEpisode(evaUid, ep1.id)?.linked, 1);
  } finally {
    await new Promise((r) => app.server.close(r));
    await new Promise((r) => mockJf.close(r));
    app.db.close();
    process.env.DATA_DIR = prevDataDir;
    process.env.MEDIA_ROOT = prevMediaRoot;
    process.env.DOWNLOADS_ROOT = prevDlRoot;
    process.env.JELLYFIN_URL = prevJfUrl;
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

test('v1.8.35: barra de navegación móvil con scroll horizontal, indicadores de desbordamiento y foco en pestaña activa', () => {
  const uiJs = fs.readFileSync(new URL('../jellyfin-web/sebitv-ui.js', import.meta.url), 'utf8');
  const uiCss = fs.readFileSync(new URL('../jellyfin-web/sebitv-ui.css', import.meta.url), 'utf8');

  assert.match(uiCss, /\.sebitv-modal\s*\{[^}]*overflow:\s*clip;/s);
  assert.match(uiCss, /\.sebitv-nav-tabs\s*\{[^}]*overflow-x:\s*auto;/s);
  assert.match(uiCss, /\.sebitv-nav-tab\s*\{[^}]*flex-shrink:\s*0;[^}]*white-space:\s*nowrap;/s);
  assert.match(uiCss, /grid-template-areas:\s*'brand tools'\s*'nav nav';/s);
  assert.match(uiCss, /\.sebitv-pref-grid\s*\{[^}]*minmax\(min\(100%,\s*310px\),\s*1fr\)/s);

  const shellClasses = new Set();
  const shell = {
    classList: {
      toggle(cls, force) {
        if (force) shellClasses.add(cls);
        else shellClasses.delete(cls);
      },
    },
  };
  const nav = { scrollWidth: 740, clientWidth: 370, scrollLeft: 0 };
  const scrolled = [];
  const makeTab = (navName) => {
    const classes = new Set();
    return {
      getAttribute: (attr) => (attr === 'data-nav' ? navName : null),
      classList: {
        toggle: (cls, force) => (force ? classes.add(cls) : classes.delete(cls)),
        contains: (cls) => classes.has(cls),
      },
      scrollIntoView: (opts) => scrolled.push({ navName, opts }),
    };
  };
  const tabs = ['discover', 'downloads', 'preferences', 'pair', 'storage', 'logs', 'settings'].map(makeTab);
  const window = { location: { hash: '#/home' }, addEventListener() {} };

  runInNewContext(
    uiJs.replace(/\}\)\(\);\s*$/, 'window.__test = { syncNavScrollHints, updateActiveNavTab }; })();'),
    {
      window,
      document: {
        readyState: 'loading',
        addEventListener() {},
        getElementById: (id) => (id === 'sebitv-nav-shell' ? shell : id === 'sebitv-nav-tabs' ? nav : null),
        querySelector: () => null,
        querySelectorAll: (sel) => (sel === '.sebitv-nav-tab[data-nav]' ? tabs : []),
      },
      CSS: { supports: () => false },
      ResizeObserver: class {},
      MutationObserver: class {},
      XMLHttpRequest: class {},
      localStorage: { getItem: () => null },
      setInterval() {},
      clearInterval() {},
      setTimeout() {},
    }
  );

  // Al inicio (izquierda): solo indica desplazamiento a la derecha
  window.__test.syncNavScrollHints();
  assert.equal(shellClasses.has('can-scroll-left'), false);
  assert.equal(shellClasses.has('can-scroll-right'), true);

  // En mitad de la barra: indica ambos lados
  nav.scrollLeft = 180;
  window.__test.syncNavScrollHints();
  assert.equal(shellClasses.has('can-scroll-left'), true);
  assert.equal(shellClasses.has('can-scroll-right'), true);

  // Al final derecho: solo indica desplazamiento a la izquierda
  nav.scrollLeft = 370;
  window.__test.syncNavScrollHints();
  assert.equal(shellClasses.has('can-scroll-left'), true);
  assert.equal(shellClasses.has('can-scroll-right'), false);

  // En escritorio ancho (cabe todo): sin indicadores
  nav.clientWidth = 800;
  nav.scrollLeft = 0;
  window.__test.syncNavScrollHints();
  assert.equal(shellClasses.has('can-scroll-left'), false);
  assert.equal(shellClasses.has('can-scroll-right'), false);

  // Seleccionar pestaña lejana la marca activa y la centra/desplaza a vista
  window.__test.updateActiveNavTab('settings');
  assert.equal(tabs[6].classList.contains('active'), true);
  assert.equal(tabs[0].classList.contains('active'), false);
  assert.equal(scrolled.length, 1);
  assert.equal(scrolled[0].navName, 'settings');
  assert.equal(scrolled[0].opts.inline, 'nearest');
});

test('v1.8.39 (Reporte #2 Loki T2): Multi-Audio europeo MIRCrew/SGF en 1080p/4K reconocido como Castellano sin falsos positivos', () => {
  // 1. Pack 1080p MIRCrew (Ita Eng Spa h265 10bit SubS) servido por Peerflix con 3 banderas (🇪🇸 🇬🇧 🇮🇹) debe etiquetarse como Castellano + Multi-Audio
  const mircrew1080 = inspectReleaseLanguages(
    'Peerflix 1080p — Loki S02e01-06 (1080p Ita Eng Spa h265 10bit SubS) byMe7alh | Loki.S02e02.Ita.Eng.Spa.1080p.h265.10bit.SubS-Me7alh.mkv | 🇪🇸 🇬🇧 🇮🇹 |   👤 14 💾 1.01 GB 🌐 Peerflix'
  );
  assert.equal(mircrew1080.hasEuropeanMultiAudio, true);
  assert.equal(mircrew1080.hasExplicitCastellano, true);
  assert.equal(mircrew1080.hasExplicitLatino, false);
  assert.equal(mircrew1080.resolution, '1080p');
  assert.ok(mircrew1080.badges.includes('🇪🇸 Castellano'));
  assert.ok(mircrew1080.badges.includes('🌐 Multi-Audio'));

  // 2. Pack 4K DV | HDR europeo SGF con "Multi Subs" en Torrentio (el "|" de "DV | HDR" no debe truncar filenamePart)
  const sgfDvHdr = inspectReleaseLanguages(
    'Torrentio 4k DV | HDR — Fallout.S01.Eng.Fre.Ger.Ita.Por.Spa.2160p.WEBMux.DV.HDR.HEVC.Atmos-SGF | Fallout.S01E02.Eng.Fre.Ger.Ita.Por.Spa.2160p.WEBMux.DV.HDR.HEVC.Atmos-SGF.mkv | 👤 12 💾 5.8 GB ⚙️ TorrentGalaxy | Multi Subs / 🇬🇧 / 🇫🇷 / 🇩🇪 / 🇮🇹 / 🇵🇹 / 🇪🇸'
  );
  assert.equal(sgfDvHdr.hasEuropeanMultiAudio, true);
  assert.equal(sgfDvHdr.hasExplicitCastellano, true);
  assert.equal(sgfDvHdr.resolution, '4K');

  const sgfPeerflixBoth = inspectReleaseLanguages(
    'Peerflix 1080p — Star.Wars.Andor.S01.Eng.Fre.Ger.Ita.Por.Spa.1080p.WEBMux.AVC.Atmos-SGF | Star.Wars.Andor.S01E03.Eng.Fre.Ger.Ita.Por.Spa.1080p.WEBMux.AVC.Atmos-SGF.mkv | 🇪🇸 🇲🇽 🇬🇧 🇫🇷 🇩🇪 🇮🇹 🇵🇹 |   👤 6 💾 2.8 GB 🌐 Peerflix'
  );
  assert.equal(sgfPeerflixBoth.hasEuropeanMultiAudio, true);
  assert.equal(sgfPeerflixBoth.hasExplicitCastellano, true);
  assert.equal(sgfPeerflixBoth.hasExplicitLatino, true);

  // 3. Guardas anti falsos positivos: títulos españoles con "Por", subtítulos explícitos "Sub Ita Eng Spa", "SpaSub", Región A "Eng.Fre.Spa" y anime Erai-raws
  const porTitleSubs = inspectReleaseLanguages(
    'Torrentio 1080p — Por.trece.razones.S01E01.1080p.WEB-DL.Spa.Subs | 👤 20 💾 1.4 GB ⚙️ 1337x | 🇬🇧 / 🇪🇸'
  );
  assert.equal(porTitleSubs.hasEuropeanMultiAudio, false);
  assert.equal(porTitleSubs.hasExplicitCastellano, false);

  const subPrefixLangs = inspectReleaseLanguages(
    'Torrentio 1080p — Movie.2024.1080p.WEB-DL.Sub.Ita.Eng.Spa.mkv | 👤 20 💾 1.4 GB ⚙️ 1337x | 🇬🇧 / 🇮🇹 / 🇪🇸'
  );
  assert.equal(subPrefixLangs.hasEuropeanMultiAudio, false);
  assert.equal(subPrefixLangs.hasExplicitCastellano, false);

  const regionAFreSpa = inspectReleaseLanguages(
    'Torrentio 1080p — Movie.2024.1080p.BluRay.Eng.Fre.Spa.x265-QxR | 👤 25 💾 2.1 GB ⚙️ 1337x | 🇬🇧 / 🇫🇷 / 🇪🇸'
  );
  assert.equal(regionAFreSpa.hasEuropeanMultiAudio, false);
  assert.equal(regionAFreSpa.hasExplicitCastellano, false);
  assert.equal(regionAFreSpa.hasExplicitLatino, true);

  const eraiMultiSub = inspectReleaseLanguages(
    '[Erai-raws] Show - 05 [1080p][Multiple Subtitle] [ENG][ITA][POR-BR][SPA-LA][SPA].mkv'
  );
  assert.equal(eraiMultiSub.hasEuropeanMultiAudio, false);
  assert.equal(eraiMultiSub.hasExplicitCastellano, false);

  // 4. Ranking real de Loki S02E02 con perfil "es-ES · best":
  //    MIRCrew 1080p (16 semillas vivas) gana a Wolfmax4k 720p (19 semillas) y al Wolfmax4k 1080p muerto (1 semilla sin UDP)
  const lokiS02E02Pool = [
    {
      source: 'peerflix:Peerflix',
      matchedExactImdbEpisode: true,
      hintFileIndex: 1,
      infoHash: '80a0e7e0fe6f9ee2f17600e5305944ad08f68972',
      title:
        'Peerflix 1080p — Loki S02e01-06 (1080p Ita Eng Spa h265 10bit SubS) byMe7alh | Loki.S02e02.Ita.Eng.Spa.1080p.h265.10bit.SubS-Me7alh.mkv | 🇪🇸 🇬🇧 🇮🇹 |   👤 14 💾 1.01 GB 🌐 Peerflix',
      seeders: 16,
      liveVerifiedSeeds: 16,
      sizeBytes: 1.01e9,
    },
    {
      source: 'peerflix:Peerflix',
      matchedExactImdbEpisode: true,
      hintFileIndex: 0,
      infoHash: 'b921f1581041fecba2181ca7441cbb1ab5dd9d1c',
      title:
        'Peerflix 720p — Loki [HDTV 720p][Cap.202](wolfmax4k.com) | Loki [HDTV 720p][Cap.202](wolfmax4k.com).mkv | 🇪🇸 |   👤 19 💾 1.12 GB 🌐 Peerflix',
      seeders: 19,
      liveVerifiedSeeds: 15,
      sizeBytes: 1.12e9,
    },
    {
      source: 'peerflix:Peerflix',
      matchedExactImdbEpisode: true,
      hintFileIndex: 0,
      infoHash: '79c99a27987b94d3467bc8413945027961c7b529',
      title:
        'Peerflix 1080p — Loki [HDTV 1080p][Cap.202](wolfmax4k.com) | Loki [HDTV 1080p][Cap.202](wolfmax4k.com).mkv | 🇪🇸 |   👤 1 💾 2.82 GB 🌐 Peerflix',
      seeders: 1,
      liveVerifiedSeeds: 0,
      sizeBytes: 2.82e9,
    },
  ];
  const lokiAuto = scoreAndFilterCandidates(lokiS02E02Pool, {
    isAnime: false,
    mediaType: 'tv',
    acceptedTitles: ['Loki', "Marvel Studios' Loki"],
    seasonNumber: 2,
    episodeNumber: 2,
    preferences: { regular: { audioPrimary: 'es-ES', audioSecondary: 'none', subPrimary: 'off', videoQuality: 'best' } },
  });
  assert.equal(lokiAuto.length, 3);
  assert.equal(lokiAuto[0].infoHash, '80a0e7e0fe6f9ee2f17600e5305944ad08f68972');
  assert.equal(lokiAuto[0].resolution, '1080p');
  assert.equal(lokiAuto[1].infoHash, 'b921f1581041fecba2181ca7441cbb1ab5dd9d1c');

  // 5. Cuando existe una copia nativa española 1080p viva (ej. Loki S02E05 Wolfmax4k 1080p con 23 semillas), sigue ganando a MIRCrew 1080p
  const lokiS02E05Pool = [
    lokiS02E02Pool[0],
    {
      source: 'peerflix:Peerflix',
      matchedExactImdbEpisode: true,
      hintFileIndex: 0,
      infoHash: '9120c01f41836ac71f15e70872d5c9855c4cc14f',
      title:
        'Peerflix 1080p — Loki [HDTV 1080p][Cap.205] | Loki [HDTV 1080p][Cap.205](wolfmax4k.com).mkv | 🇪🇸 |   👤 23 💾 2.26 GB 🌐 Peerflix',
      seeders: 23,
      liveVerifiedSeeds: 16,
      sizeBytes: 2.26e9,
    },
  ];
  const lokiE05Auto = scoreAndFilterCandidates(lokiS02E05Pool, {
    isAnime: false,
    mediaType: 'tv',
    acceptedTitles: ['Loki', "Marvel Studios' Loki"],
    seasonNumber: 2,
    episodeNumber: 5,
    preferences: { regular: { audioPrimary: 'es-ES', audioSecondary: 'none', subPrimary: 'off', videoQuality: 'best' } },
  });
  assert.equal(lokiE05Auto[0].infoHash, '9120c01f41836ac71f15e70872d5c9855c4cc14f');
});

test('SebiMejora: preferencias por categoría desactivadas por defecto, aislamiento por usuario y saneamiento', () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'sebitv-sm-prefs-'));
  const db = new SebiDatabase(path.join(tmpDir, 'sebitv.sqlite'));
  try {
    const u1 = '11111111222233334444555555555555';
    const u2 = '99999999888877776666555555555555';

    // Por defecto desactivada para todos los usuarios
    const def1 = getPreferences(db, u1);
    assert.deepEqual(def1.sebiMejora, {
      movies: { fps: 'original', quality: 'original' },
      series: { fps: 'original', quality: 'original' },
      anime: { fps: 'original', quality: 'original' },
    });

    // Guardar perfiles separados por Películas, Series y Anime en u1 + sanitizar valores inválidos
    const saved = savePreferences(
      db,
      {
        sebiMejora: {
          movies: { fps: '120', quality: '2160p' },
          series: { fps: 'display', quality: 'screen' },
          anime: { fps: '60', quality: '1080p' },
        },
      },
      u1
    );
    assert.deepEqual(saved.sebiMejora, {
      movies: { fps: '120', quality: '2160p' },
      series: { fps: 'display', quality: 'screen' },
      anime: { fps: '60', quality: '1080p' },
    });

    // Aislamiento estricto: u2 sigue con SebiMejora desactivada por defecto
    const def2 = getPreferences(db, u2);
    assert.deepEqual(def2.sebiMejora, SEBIMEJORA_OPTIONS.defaults);

    // Saneamiento frente a entradas no válidas
    assert.deepEqual(
      normalizeSebiMejora({
        movies: { fps: '999', quality: '8k' },
        series: { fps: '60', quality: '1440p' },
        anime: null,
      }),
      {
        movies: { fps: 'original', quality: 'original' },
        series: { fps: '60', quality: '1440p' },
        anime: { fps: 'original', quality: 'original' },
      }
    );
  } finally {
    db.close();
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

test('SebiMejora: detección estricta de navegador PC, cálculo de resoluciones y empaquetado safetensors RIFE', () => {
  const src = fs.readFileSync(path.join(process.cwd(), 'jellyfin-web', 'sebimejora.js'), 'utf8');
  const sandbox = { module: { exports: {} }, exports: {}, TextDecoder, DataView, Uint8Array, Uint16Array, Uint32Array, Float32Array };
  runInNewContext(src, sandbox);
  const sm = sandbox.module.exports;

  // 1. Detección de navegador PC (Fase 1 oculta en móvil, tablet, TV y apps nativas)
  assert.equal(
    sm.detectPcBrowser({
      userAgent: 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 Chrome/136.0.0.0 Safari/537.36',
      platform: 'Win32',
      maxTouchPoints: 10, // Portátil Windows con pantalla táctil sigue siendo PC
      hasNativeShell: false,
      hasJmpInfo: false,
      matchPointerFine: true,
    }),
    true
  );
  assert.equal(
    sm.detectPcBrowser({
      userAgent: 'Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/605.1.15 Safari/605.1.15',
      platform: 'MacIntel',
      maxTouchPoints: 0,
      hasNativeShell: false,
      matchPointerFine: true,
    }),
    true
  );
  assert.equal(
    sm.detectPcBrowser({
      userAgent: 'Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/605.1.15 Safari/605.1.15',
      platform: 'MacIntel',
      maxTouchPoints: 5, // iPadOS en modo escritorio
      hasNativeShell: false,
      matchPointerFine: false,
    }),
    false
  );
  assert.equal(
    sm.detectPcBrowser({
      userAgent: 'Mozilla/5.0 (Linux; Android 15; Pixel 9) AppleWebKit/537.36 Mobile Safari/537.36',
      platform: 'Linux armv81',
      maxTouchPoints: 5,
      hasNativeShell: false,
      matchPointerFine: false,
    }),
    false
  );
  assert.equal(
    sm.detectPcBrowser({
      userAgent: 'Mozilla/5.0 (SMART-TV; LINUX; Tizen 7.0) AppleWebKit/537.36',
      platform: 'Linux',
      maxTouchPoints: 0,
      hasNativeShell: false,
      matchPointerFine: false,
    }),
    false
  );
  assert.equal(
    sm.detectPcBrowser({
      userAgent: 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 Chrome/136.0.0.0',
      platform: 'Win32',
      maxTouchPoints: 0,
      hasNativeShell: true, // App nativa / Jellyfin Desktop (libmpv)
      matchPointerFine: true,
    }),
    false
  );

  // 2. Resoluciones objetivo (conserva relación de aspecto, nunca degrada por debajo de la fuente)
  const cinema4k = sm.computeTargetResolution({ videoWidth: 1920, videoHeight: 804, quality: '2160p' });
  assert.equal(cinema4k.width, 3840);
  assert.equal(cinema4k.height, 1608);
  assert.equal(cinema4k.upscaling, true);

  const hdTo2k = sm.computeTargetResolution({ videoWidth: 1280, videoHeight: 720, quality: '1440p' });
  assert.equal(hdTo2k.width, 2560);
  assert.equal(hdTo2k.height, 1440);

  const screenFit = sm.computeTargetResolution({
    videoWidth: 1280,
    videoHeight: 720,
    quality: 'screen',
    screenWidth: 1920,
    screenHeight: 1080,
    devicePixelRatio: 1.5,
  });
  assert.equal(screenFit.width, 2880);
  assert.equal(screenFit.height, 1620);

  const neverDownscale = sm.computeTargetResolution({ videoWidth: 3840, videoHeight: 2160, quality: '1080p' });
  assert.equal(neverDownscale.width, 3840);
  assert.equal(neverDownscale.height, 2160);
  assert.equal(neverDownscale.upscaling, false);
  assert.equal(neverDownscale.enhanceOnly, true);

  // 3. Dimensiones de flujo RIFE siempre múltiplos de 64
  const flow169 = sm.computeFlowDimensions(1920, 1080, 448);
  assert.equal(flow169.width % 64, 0);
  assert.equal(flow169.height % 64, 0);
  assert.equal(flow169.width, 448);
  assert.equal(flow169.height, 256);

  // 4. Parser safetensors + empaquetado Conv2d / ConvTranspose2d con plegado de beta
  const wConv = new Uint16Array(4 * 3 * 3 * 3);
  wConv[0] = sm.f32ToF16(0.5); // oc=0, ic=0, ky=0, kx=0
  const bConv = new Float32Array([1.0, 2.0, 3.0, 4.0]);
  const betaConv = new Uint16Array([sm.f32ToF16(2.0), sm.f32ToF16(0.5), sm.f32ToF16(1.0), sm.f32ToF16(1.0)]);

  const wDeconv = new Uint16Array(4 * 4 * 4 * 4);
  // ConvTranspose2d shape [inC=4, outC=4, 4, 4]: ic=2, oc=1, ky=1, kx=3
  wDeconv[(((2 * 4 + 1) * 4 + 1) * 4 + 3)] = sm.f32ToF16(-0.75);
  const bDeconv = new Float32Array([0.25, -0.5, 0.75, 1.25]);

  const chunks = [
    Buffer.from(wConv.buffer),
    Buffer.from(bConv.buffer),
    Buffer.from(betaConv.buffer),
    Buffer.from(wDeconv.buffer),
    Buffer.from(bDeconv.buffer),
  ];
  let off = 0;
  const nextRange = (buf) => {
    const s = off;
    off += buf.length;
    return [s, off];
  };
  const headerJson = Buffer.from(
    JSON.stringify({
      'block0.conv.weight': { dtype: 'F16', shape: [4, 3, 3, 3], data_offsets: nextRange(chunks[0]) },
      'block0.conv.bias': { dtype: 'F32', shape: [4], data_offsets: nextRange(chunks[1]) },
      'block0.beta': { dtype: 'F16', shape: [1, 4, 1, 1], data_offsets: nextRange(chunks[2]) },
      'encode.cnn3.weight': { dtype: 'F16', shape: [4, 4, 4, 4], data_offsets: nextRange(chunks[3]) },
      'encode.cnn3.bias': { dtype: 'F32', shape: [4], data_offsets: nextRange(chunks[4]) },
    }),
    'utf8'
  );
  const headerLenBuf = Buffer.alloc(8);
  headerLenBuf.writeBigUInt64LE(BigInt(headerJson.length), 0);
  const fullBuf = Buffer.concat([headerLenBuf, headerJson, ...chunks]);
  const ab = fullBuf.buffer.slice(fullBuf.byteOffset, fullBuf.byteOffset + fullBuf.byteLength);

  const parsed = sm.parseSafetensors(ab);
  assert.equal(parsed.tensors.size, 5);

  const packedConv = sm.packConvLayerWeights(parsed, 'block0.conv.weight', 'block0.conv.bias', { betaName: 'block0.beta' });
  assert.equal(packedConv.ic4, 1);
  assert.equal(packedConv.oc4, 1);
  // beta[0]=2.0 * w[0]=0.5 => 1.0 en packedWeights[0] low16; bias[0]=1.0*2.0=2.0, bias[1]=2.0*0.5=1.0
  assert.ok(Math.abs(sm.f16ToF32(packedConv.packedWeights[0] & 0xffff) - 1.0) < 1e-3);
  assert.ok(Math.abs(packedConv.packedBias[0] - 2.0) < 1e-5);
  assert.ok(Math.abs(packedConv.packedBias[1] - 1.0) < 1e-5);

  const packedDeconv = sm.packConvLayerWeights(parsed, 'encode.cnn3.weight', 'encode.cnn3.bias', { isTranspose: true });
  // ob=0, kIdx=1*4+3=7, ib=0, oj=1 (oc=1), lane 2 (ic=2) -> u32 offset = (7*1 + 0)*8 + 1*2 + 1 = 59 (low16)
  const deconvWord = packedDeconv.packedWeights[7 * 8 + 1 * 2 + 1];
  assert.ok(Math.abs(sm.f16ToF32(deconvWord & 0xffff) - -0.75) < 1e-3);

  // 5. Detección de frames repetidos de anime (on twos/threes), micro-movimiento de boca, corte de escena y cadencia PLL
  const baseLuma = new Uint8Array(64 * 36).fill(100);
  const noisyDupLuma = new Uint8Array(64 * 36);
  for (let i = 0; i < noisyDupLuma.length; i++) noisyDupLuma[i] = 100 + ((i % 3) - 1); // ruido compresión ±1
  const dupDiff = sm.analyzeFrameDiff(baseLuma, noisyDupLuma, 64, 36, 'anime');
  assert.equal(dupDiff.isDuplicate, true);
  assert.equal(dupDiff.isSceneCut, false);

  // Movimiento pequeño localizado (ej. boca hablando en 1 bloque): NO debe marcarse como duplicado
  const mouthLuma = new Uint8Array(baseLuma);
  for (let y = 12; y < 18; y++) for (let x = 24; x < 32; x++) mouthLuma[y * 64 + x] = 220;
  const mouthDiff = sm.analyzeFrameDiff(baseLuma, mouthLuma, 64, 36, 'anime');
  assert.equal(mouthDiff.isDuplicate, false);
  assert.equal(mouthDiff.isSceneCut, false);

  // Corte de escena completo
  const cutLuma = new Uint8Array(64 * 36).fill(210);
  const cutDiff = sm.analyzeFrameDiff(baseLuma, cutLuma, 64, 36, 'anime');
  assert.equal(cutDiff.isSceneCut, true);
  assert.equal(cutDiff.isDuplicate, false);

  // Cadencia de anime "on twos" [A1, A2, B1, B2, C1, C2] a 24 FPS:
  // B1 debe transicionar en ~83.3 ms (2 frames), B2 debe devolver 'hold' sin congelar, y alpha en B2 debe ser ~0.50 (velocidad 1.0x)
  const tracker = new sm.AnimeCadenceTracker('anime');
  const dt = 1 / 24;
  assert.equal(tracker.onFrame(0 * dt, 1000 + 0 * 41.67, { isDuplicate: false, isSceneCut: false }).action, 'init');
  assert.equal(tracker.onFrame(1 * dt, 1000 + 1 * 41.67, { isDuplicate: true, isSceneCut: false }).action, 'hold');
  const b1 = tracker.onFrame(2 * dt, 1000 + 2 * 41.67, { isDuplicate: false, isSceneCut: false });
  assert.equal(b1.action, 'transition');
  assert.equal(b1.cadenceFrames, 2);
  assert.ok(Math.abs(b1.durationSec - 2 * dt) < 0.005);
  // Al llegar B2 (41.67ms después de B1), el duplicado se mantiene y alpha va justo por la mitad (~0.50), NO a 1.0 (sin doble velocidad)
  assert.equal(tracker.onFrame(3 * dt, 1000 + 3 * 41.67, { isDuplicate: true, isSceneCut: false }).action, 'hold');
  const alphaMid = tracker.getAlpha(1000 + 3 * 41.67, 1);
  assert.ok(alphaMid > 0.42 && alphaMid < 0.58, `alpha esperado ~0.50 en B2, obtenido ${alphaMid}`);
  const alphaEnd = tracker.getAlpha(1000 + 4 * 41.67, 1);
  assert.ok(alphaEnd > 0.92 && alphaEnd <= 1.0, `alpha esperado ~1.0 al llegar C1, obtenido ${alphaEnd}`);
});

test('SebiMejora: clasificación de categoría en PlaybackInfo y rutas HTTP de script, modelo y preferencias', async () => {
  assert.equal(
    classifyPlaybackCategory(
      { MediaSources: [{ Path: '/data/media/users/aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa/anime/Frieren/ep01.mkv' }] },
      (p) => (p.includes('/anime/') ? 'anime' : p.includes('/series/') ? 'series' : p.includes('/movies/') ? 'movies' : null)
    ),
    'anime'
  );
  assert.equal(
    classifyPlaybackCategory(
      { MediaSources: [{ Path: '/data/media/users/aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa/movies/Dune/Dune.mkv' }] },
      (p) => (p.includes('/anime/') ? 'anime' : p.includes('/series/') ? 'series' : p.includes('/movies/') ? 'movies' : null)
    ),
    'movies'
  );

  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'sebitv-sm-http-'));
  const fakeModel = path.join(tmpDir, SEBIMEJORA_MODEL_META.fileName);
  fs.writeFileSync(fakeModel, Buffer.alloc(2048, 0x42));

  const prevDataDir = process.env.DATA_DIR;
  const prevModelPath = process.env.SEBIMEJORA_MODEL_PATH;
  const prevLazy = process.env.SEBIMEJORA_ALLOW_LAZY_FETCH;
  const prevJfUrl = process.env.JELLYFIN_URL;

  const uidA = 'aaaa1111bbbb2222cccc3333dddd4444';
  const uidB = 'ffff1111eeee2222dddd3333cccc4444';
  const httpMod = await import('node:http');
  const fakeJf = httpMod.createServer((req, res) => {
    const tok = req.headers['x-emby-token'] || '';
    if (req.url === '/Users/Me') {
      if (tok === 'tok-user-a') {
        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ Id: uidA, Name: 'UserA', Policy: { IsAdministrator: false } }));
        return;
      }
      if (tok === 'tok-user-b') {
        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ Id: uidB, Name: 'UserB', Policy: { IsAdministrator: false } }));
        return;
      }
      res.writeHead(401);
      res.end();
      return;
    }
    if (req.method === 'POST' && /^\/Items\/[a-f0-9-]+\/PlaybackInfo/i.test(req.url || '')) {
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(
        JSON.stringify({
          MediaSources: [
            {
              Id: 'src1',
              Path: `/data/media/users/${uidA}/series/Loki/Season 02/Loki S02E01.mkv`,
              MediaStreams: [],
            },
          ],
        })
      );
      return;
    }
    res.writeHead(200, { 'Content-Type': 'application/json' });
    res.end(JSON.stringify({ ok: true }));
  });

  await new Promise((resolve) => fakeJf.listen(0, '127.0.0.1', resolve));
  const jfPort = fakeJf.address().port;

  process.env.DATA_DIR = tmpDir;
  process.env.SEBIMEJORA_MODEL_PATH = fakeModel;
  process.env.SEBIMEJORA_ALLOW_LAZY_FETCH = 'false';
  process.env.JELLYFIN_URL = `http://127.0.0.1:${jfPort}`;

  const app = createSebiApp();
  await new Promise((resolve) => app.server.listen(0, '127.0.0.1', resolve));
  const port = app.server.address().port;
  const base = `http://127.0.0.1:${port}`;

  try {
    // 1. /ui/sebimejora.js servido en vivo sin caché
    const jsRes = await fetch(`${base}/ui/sebimejora.js`);
    assert.equal(jsRes.status, 200);
    assert.match(jsRes.headers.get('content-type') || '', /javascript/i);
    assert.match(jsRes.headers.get('cache-control') || '', /no-store/i);
    assert.match(await jsRes.text(), /SebiMejoraPlayerEngine/);

    // 2. /ui/models/rife-4.25-fp16.safetensors con caché inmutable
    const modelRes = await fetch(`${base}/ui/models/${SEBIMEJORA_MODEL_META.fileName}`);
    assert.equal(modelRes.status, 200);
    assert.match(modelRes.headers.get('cache-control') || '', /immutable/i);
    assert.equal((await modelRes.arrayBuffer()).byteLength, 2048);

    // 3. GET /api/preferences devuelve sebiMejoraOptions y estado inicial apagado
    const prefGet = await (await fetch(`${base}/api/preferences`, { headers: { 'X-Jellyfin-Token': 'tok-user-a' } })).json();
    assert.equal(prefGet.ok, true);
    assert.equal(prefGet.sebiMejoraOptions.categories.length, 3);
    assert.deepEqual(prefGet.preferences.sebiMejora, SEBIMEJORA_OPTIONS.defaults);

    // 4. POST /api/preferences sin sesión rechaza cambios personales de SebiMejora con 401
    const unauth = await fetch(`${base}/api/preferences`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ sebiMejora: { movies: { fps: '120', quality: '2160p' } } }),
    });
    assert.equal(unauth.status, 401);

    // 5. POST /api/preferences autenticado guarda por usuario sin afectar a otro usuario
    const saveRes = await fetch(`${base}/api/preferences`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', 'X-Jellyfin-Token': 'tok-user-a' },
      body: JSON.stringify({
        sebiMejora: {
          movies: { fps: '120', quality: '2160p' },
          series: { fps: '60', quality: '1440p' },
          anime: { fps: 'display', quality: 'screen' },
        },
      }),
    });
    assert.equal(saveRes.status, 200);
    const savedJson = await saveRes.json();
    assert.equal(savedJson.preferences.sebiMejora.movies.fps, '120');
    assert.equal(savedJson.preferences.sebiMejora.anime.quality, 'screen');

    const userBPrefs = await (await fetch(`${base}/api/preferences`, { headers: { 'X-Jellyfin-Token': 'tok-user-b' } })).json();
    assert.deepEqual(userBPrefs.preferences.sebiMejora, SEBIMEJORA_OPTIONS.defaults);

    // 6. POST /api/web-playback/:id inyecta SebiTVMediaCategory='series'
    const pbRes = await fetch(`${base}/api/web-playback/11112222333344445555666677778888`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', 'X-Emby-Token': 'tok-user-a' },
      body: JSON.stringify({}),
    });
    assert.equal(pbRes.status, 200);
    const pbJson = await pbRes.json();
    assert.equal(pbJson.SebiTVMediaCategory, 'series');
  } finally {
    await new Promise((resolve) => app.server.close(resolve));
    app.db.close();
    await new Promise((resolve) => fakeJf.close(resolve));
    if (prevDataDir === undefined) delete process.env.DATA_DIR;
    else process.env.DATA_DIR = prevDataDir;
    if (prevModelPath === undefined) delete process.env.SEBIMEJORA_MODEL_PATH;
    else process.env.SEBIMEJORA_MODEL_PATH = prevModelPath;
    if (prevLazy === undefined) delete process.env.SEBIMEJORA_ALLOW_LAZY_FETCH;
    else process.env.SEBIMEJORA_ALLOW_LAZY_FETCH = prevLazy;
    if (prevJfUrl === undefined) delete process.env.JELLYFIN_URL;
    else process.env.JELLYFIN_URL = prevJfUrl;
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

test('v1.9.1 (Reporte #3 Entrega al límite / Runner 2026): bloquea "Runner Runner" (2013) en títulos de 1 palabra, acumula stats.accepted y evita bucle/error genérico con ext.to rechazado', async () => {
  // 1. Títulos de películas de 1 sola palabra >= 6 letras no deben colisionar con otra obra que empiece igual
  assert.equal(
    matchesTitle('Runner Runner [BluRay 1080 px][AC3 5.1-DTS Castellano-DTS 5.1 Ingles+Subs]', ['Entrega al límite', 'Runner'], { mediaType: 'movie' }),
    false
  );
  assert.equal(matchesTitle('Runner 2 (2026) 1080p WEB-DL Castellano', ['Entrega al límite', 'Runner'], { mediaType: 'movie' }), false);
  assert.equal(matchesTitle('Frozen II (2019) 1080p Castellano', ['Frozen'], { mediaType: 'movie' }), false);
  assert.equal(matchesTitle('Avatar Fire and Ash 1080p Castellano', ['Avatar'], { mediaType: 'movie' }), false);
  assert.equal(matchesTitle('Runner 2026 2160p WEBRip', ['Entrega al límite', 'Runner'], { mediaType: 'movie' }), true);
  assert.equal(matchesTitle('Runner (2026) 1080p WEBRip 5.1 x264 -YTS', ['Entrega al límite', 'Runner'], { mediaType: 'movie' }), true);
  assert.equal(matchesTitle('Runner [2026] (Alan Ritchson) BluRay x264', ['Entrega al límite', 'Runner'], { mediaType: 'movie' }), true);
  assert.equal(matchesTitle('Haikyuu!! To the Top - 05 [1080p]', ['Haikyuu!!'], { mediaType: 'tv' }), true);
  assert.equal(matchesTitle('Overlord III - 08 [1080p]', ['Overlord'], { mediaType: 'tv' }), true);
  assert.equal(matchesTitle('Bleach 161 1080p', ['Bleach'], { mediaType: 'tv' }), true);

  // 2. scoreAndFilterCandidates: rechaza "Runner Runner" (2013) tanto en perfil usuario como en la Lupa y acumula stats.accepted
  const rawNormal = [
    {
      source: 'ext.to',
      extId: '18438753',
      title: 'Runner Runner [BluRay 1080 px][AC3 5.1-DTS Castellano-DTS 5.1 Ingles+Subs]',
      seeders: 1,
      sizeBytes: 11_780_000_000,
      infoHash: null,
    },
  ];
  const rawImdb = [
    {
      source: 'imdb:YTS',
      title: 'Torrentio 4k — Runner 2026 2160p WEBRip | 👤 253 💾 4.37 GB ⚙️ YTS | 🇬🇧 / 🇪🇸',
      seeders: 253,
      sizeBytes: 4_370_000_000,
      infoHash: 'fcf37664560a5349ece3ef1fec3e5f56a74a4dfb',
      matchedExactImdbEpisode: true,
    },
    {
      source: 'imdb:Cinecalidad',
      title: 'Torrentio 1080p — Entrega.al.limite.2026.1080p-Dual-Lat | 👤 39 💾 2.83 GB ⚙️ Cinecalidad | Dual Audio / 🇲🇽',
      seeders: 39,
      sizeBytes: 2_830_000_000,
      infoHash: 'aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa',
      matchedExactImdbEpisode: true,
    },
  ];

  const statsProfile = {
    raw: 0,
    noSeeds: 0,
    rejectedHash: 0,
    titleMismatch: 0,
    episodeOrYearMismatch: 0,
    languageRejected: 0,
    qualityRejected: 0,
    accepted: 0,
  };
  const scoredNormal = scoreAndFilterCandidates(rawNormal, {
    isAnime: false,
    mediaType: 'movie',
    acceptedTitles: ['Entrega al límite', 'Runner'],
    year: 2026,
    allLanguages: false,
    statsOut: statsProfile,
  });
  const scoredImdb = scoreAndFilterCandidates(rawImdb, {
    isAnime: false,
    mediaType: 'movie',
    acceptedTitles: ['Entrega al límite', 'Runner'],
    year: 2026,
    matchedByImdb: true,
    allLanguages: false,
    statsOut: statsProfile,
  });
  assert.equal(scoredNormal.length, 0);
  assert.equal(scoredImdb.length, 0);
  assert.equal(statsProfile.titleMismatch, 1);
  assert.equal(statsProfile.languageRejected, 2);
  assert.equal(statsProfile.accepted, 0);

  // Lupa (allLanguages=true): acepta las 2 copias reales de 2026, rechaza Runner Runner (2013) y acumula stats.accepted
  const statsLupa = { raw: 0, noSeeds: 0, rejectedHash: 0, titleMismatch: 0, episodeOrYearMismatch: 0, languageRejected: 0, qualityRejected: 0, accepted: 0 };
  const lupaNormal = scoreAndFilterCandidates(
    [
      ...rawNormal,
      {
        source: 'knaben:yts',
        title: 'Runner (2026) 1080p WEBRip 5.1 x264 -YTS',
        seeders: 2014,
        sizeBytes: 1_950_000_000,
        infoHash: '115dd06d80fc0581b1f3b3926caac10aa5749df4',
      },
    ],
    {
      isAnime: false,
      mediaType: 'movie',
      acceptedTitles: ['Entrega al límite', 'Runner'],
      year: 2026,
      allLanguages: true,
      statsOut: statsLupa,
    }
  );
  const lupaImdb = scoreAndFilterCandidates(rawImdb, {
    isAnime: false,
    mediaType: 'movie',
    acceptedTitles: ['Entrega al límite', 'Runner'],
    year: 2026,
    matchedByImdb: true,
    allLanguages: true,
    statsOut: statsLupa,
  });
  assert.equal(lupaNormal.length, 1);
  assert.equal(lupaImdb.length, 2);
  assert.equal(statsLupa.accepted, 3, 'stats.accepted debe acumular los aceptados de ambas pasadas');

  // 3. Candidato ext.to ya rechazado por extId o cuyo infoHash resuelto ya estaba en rejected_hashes_json:
  //    no debe repetirse ni terminar con "Error iniciando descarga de película."
  const extBlocked = scoreAndFilterCandidates(
    [
      {
        source: 'ext.to',
        extId: '998877',
        title: 'Entrega al limite (2026) [BluRay 1080p Castellano]',
        seeders: 2,
        sizeBytes: 5_000_000_000,
        infoHash: null,
      },
    ],
    {
      isAnime: false,
      mediaType: 'movie',
      acceptedTitles: ['Entrega al límite', 'Runner'],
      year: 2026,
      rejectedHashes: ['ext:998877'],
    }
  );
  assert.equal(extBlocked.length, 0);

  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'sebitv-report3-test-'));
  const db = new SebiDatabase(path.join(tmpDir, 'sebitv.db'));
  try {
    const extHash = '85e589fca59e1a414884aabbd85bc0875c64392d';
    let qbitAddCalls = 0;
    let resolveCalls = 0;
    const fakeIndexers = {
      searchTorrentioByImdb: async () => rawImdb,
      searchPeerflixByImdb: async () => [],
      searchExt: async ({ query }) =>
        query.includes('Entrega al limite 2026')
          ? [
              {
                source: 'ext.to',
                extId: '998877',
                title: 'Entrega al limite (2026) [BluRay 1080p Castellano]',
                seeders: 1,
                sizeBytes: 5_000_000_000,
                infoHash: null,
                magnet: null,
              },
            ]
          : [],
      searchKnaben: async () => [],
      searchApibay: async () => [],
      searchProwlarr: async () => [],
      resolvePlayablePayload: async (cand) => {
        resolveCalls++;
        return { ...cand, infoHash: extHash, magnet: `magnet:?xt=urn:btih:${extHash}` };
      },
    };
    const fakeCatalog = {
      getFullDetails: async () => ({
        tmdbId: 1377237,
        mediaType: 'movie',
        isAnime: false,
        imdbId: 'tt31349844',
        title: 'Entrega al límite',
        originalTitle: 'Runner',
        searchTitles: ['Entrega al límite', 'Runner'],
        year: 2026,
        runtimeMinutes: 97,
        seasons: [],
        episodes: [],
      }),
    };
    const fakeQbit = {
      addTorrent: async () => {
        qbitAddCalls++;
      },
      waitForFilesMetadata: async () => [],
      deleteTorrent: async () => {},
    };
    const fakeJellyfin = {
      findItemByTmdb: async () => null,
      refreshLibraries: async () => {},
    };

    const engine = new SebiEngine({
      getConfig: () => ({ mediaRoot: path.join(tmpDir, 'media'), downloadsRoot: path.join(tmpDir, 'dl'), dataDir: tmpDir }),
      db,
      catalog: fakeCatalog,
      indexers: fakeIndexers,
      qbit: fakeQbit,
      jellyfin: fakeJellyfin,
    });

    const reg = await engine.ensureRegistered('movie', 1377237);
    // Simular que el hash de ext.to ya se había estancado y rechazado previamente (sin extId aún en JSON)
    db.updateMovieDownloadState(reg.id, {
      status: 'virtual',
      rejectedHashesJson: JSON.stringify([extHash]),
    });

    const result = await engine.requestMovieDownload(1377237, { userId: 'oskar123', isAutoRetry: true });
    assert.equal(qbitAddCalls, 0, 'No debe volver a añadir a qBittorrent un hash ya rechazado');
    assert.equal(resolveCalls, 1);
    assert.equal(result.status, 'error');
    assert.notEqual(result.status_message, 'Error iniciando descarga de película.');
    assert.match(result.status_message, /Español Castellano/i);
    assert.match(result.status_message, /hay 2 en otros idiomas/i);
  } finally {
    db.close();
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

test('v1.9.3 (Reporte #4 Bridget Jones): persiste rechazos de timeout de metadatos sin bucles, fallback manual en películas, mensaje claro con otros idiomas, ext.to sin Castellano forzado, SolidTorrents y boost UDP graduado', async () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'sebitv-report4-test-'));
  const db = new SebiDatabase(path.join(tmpDir, 'sebitv.db'));
  try {
    const hDead1 = '1d5b93565efecea5df38957a77508b0eb62ddf02';
    const hStall = 'b6d596e968119a14741d3c40cc479789c62a6812';
    const hDead2 = '583140b52e16d3831dc6a03e71d1867d14993b5b';
    const hGood = '2f79c84937f2293821ff55a66f7e0d9bd150425e';
    const hHybridV1 = '16a183a6de07e25893f3f159e3971db2763afac5';
    const hHybridV2 = '755874c557a890b1dab7c53b166fe6bde1bb9997';

    const extQueries = [];
    const solidQueries = [];
    const addedHashes = [];
    const deletedHashes = [];
    let allowGood = false;

    const fakeCatalog = {
      getFullDetails: async () => ({
        tmdbId: 1272149,
        mediaType: 'movie',
        isAnime: false,
        imdbId: 'tt32063050',
        title: 'Bridget Jones: Loca por él',
        originalTitle: 'Bridget Jones: Mad About the Boy',
        searchTitles: ['Bridget Jones: Loca por él', 'Bridget Jones: Mad About the Boy'],
        year: 2025,
        runtimeMinutes: 125,
        seasons: [],
        episodes: [],
      }),
    };

    const fakeIndexers = {
      searchTorrentioByImdb: async () => [
        {
          source: 'imdb:Wolfmax4k',
          title: 'Torrentio 1080p — Bridget Jones Loca por el (2025) [Bluray 1080p][Esp] | 👤 2 💾 8.5 GB ⚙️ Wolfmax4k | 🇵🇹 / 🇪🇸',
          seeders: 2,
          sizeBytes: 8_500_000_000,
          infoHash: hDead1,
          magnet: `magnet:?xt=urn:btih:${hDead1}`,
          matchedExactImdbEpisode: true,
        },
        {
          source: 'imdb:Wolfmax4k',
          title: 'Torrentio 720p — Bridget Jones Loca por el (2025) [Bluray 720p][Esp] | 👤 1 💾 5.41 GB ⚙️ Wolfmax4k | 🇵🇹 / 🇪🇸',
          seeders: 1,
          sizeBytes: 5_410_000_000,
          infoHash: hStall,
          magnet: `magnet:?xt=urn:btih:${hStall}`,
          matchedExactImdbEpisode: true,
        },
        {
          source: 'imdb:1337x',
          title:
            'Torrentio 1080p — Bridget Jones: Mad About the Boy (2025) (1080p BluRay x265 10bit EAC3 7.1 English German Italian Spanish r00t) [QxR] | 👤 3 💾 8.33 GB ⚙️ 1337x | 🇬🇧 / 🇮🇹 / 🇪🇸 / 🇩🇪',
          seeders: 3,
          sizeBytes: 8_330_000_000,
          infoHash: hDead2,
          magnet: `magnet:?xt=urn:btih:${hDead2}`,
          matchedExactImdbEpisode: true,
        },
        {
          source: 'imdb:1337x',
          title:
            'Torrentio 1080p — Bridget Jones: Mad About the Boy (2025) PROPER (1080p BluRay x265 10bit EAC3 7.1 English Spanish r00t) [QxR] | 👤 22 💾 7.68 GB ⚙️ 1337x | 🇬🇧 / 🇪🇸',
          seeders: 22,
          sizeBytes: 7_680_000_000,
          infoHash: '58bd22f5c5a2404d90ce42f3319f432324136a15',
          magnet: 'magnet:?xt=urn:btih:58bd22f5c5a2404d90ce42f3319f432324136a15',
          matchedExactImdbEpisode: true,
        },
        {
          source: 'imdb:YTS',
          title: 'Torrentio 1080p — Bridget Jones: Mad About the Boy 2025 1080p BluRay | 👤 52 💾 2.21 GB ⚙️ YTS',
          seeders: 52,
          sizeBytes: 2_210_000_000,
          infoHash: '4f85bfac870e9ae724b6f59b8a9ad77d69f23eec',
          magnet: 'magnet:?xt=urn:btih:4f85bfac870e9ae724b6f59b8a9ad77d69f23eec',
          matchedExactImdbEpisode: true,
        },
      ],
      searchPeerflixByImdb: async () =>
        allowGood
          ? [
              {
                source: 'peerflix:Peerflix',
                title:
                  'Peerflix 1080p — Bridget Jones Mad About The Boy (2025) [1080p][Castellano][Ver-Peliculas-Online.org].mp4 | 🇪🇸 | 👤 1 💾 2.02 GB 🌐 Peerflix',
                seeders: 1,
                sizeBytes: 2_020_000_000,
                infoHash: hGood,
                magnet: `magnet:?xt=urn:btih:${hGood}`,
                matchedExactImdbEpisode: true,
              },
            ]
          : [],
      searchExt: async (params) => {
        extQueries.push(params);
        return [];
      },
      searchKnaben: async () => [],
      searchApibay: async () => [],
      searchSolidTorrents: async (q) => {
        solidQueries.push(q);
        return [];
      },
      searchProwlarr: async () => [],
      scrapeUdpSeeders: async (hashes) => {
        const m = new Map();
        if (hashes.includes(hDead1)) m.set(hDead1, { seeders: 1, leechers: 4 });
        if (hashes.includes(hDead2)) m.set(hDead2, { seeders: 14, leechers: 2 });
        if (hashes.includes(hStall)) m.set(hStall, { seeders: 2, leechers: 1 });
        if (hashes.includes(hGood)) m.set(hGood, { seeders: 8, leechers: 1 });
        return m;
      },
      resolvePlayablePayload: async (cand) => ({
        magnet: cand.magnet,
        torrentUrl: cand.torrentUrl || null,
        infoHash: cand.infoHash,
      }),
    };

    const fakeQbit = {
      addTorrent: async ({ magnet }) => {
        const hash = magnet.match(/btih:([a-f0-9]{40})/i)?.[1]?.toLowerCase() || '';
        addedHashes.push(hash);
        if (hash === hHybridV1) return { addedHash: hHybridV2 };
        return {};
      },
      waitForFilesMetadata: async (hash) => {
        if (hash === hStall) {
          return [{ index: 0, name: 'Bridget Jones Loca por el (2025) [Bluray 720p][Esp].mkv', size: 5_410_000_000, progress: 0 }];
        }
        if (hash === hGood || hash === hHybridV2) {
          return [{ index: 0, name: 'Bridget Jones Loca por el (2025) [1080p][Castellano].mkv', size: 2_020_000_000, progress: 0 }];
        }
        return [];
      },
      selectOnlyNeededFiles: async () => {},
      deleteTorrent: async (hash) => {
        deletedHashes.push(hash);
      },
    };

    const engine = new SebiEngine({
      getConfig: () => ({ mediaRoot: path.join(tmpDir, 'media'), downloadsRoot: path.join(tmpDir, 'dl'), dataDir: tmpDir }),
      db,
      catalog: fakeCatalog,
      indexers: fakeIndexers,
      qbit: fakeQbit,
      jellyfin: { findItemByTmdb: async () => null, refreshLibraries: async () => {} },
    });

    // 1. Verificar consultas ampliadas (ext.to por imdbId sin Castellano forzado + SolidTorrents) y boost UDP graduado
    const reg = await engine.ensureRegistered('movie', 1272149);
    const ranked = await engine.searchMovieCandidates(db.getCatalogItemById(reg.id), { userId: 'oskar123' });
    assert.ok(
      extQueries.some((p) => p.imdbId === 'tt32063050' && !p.query),
      'Debe consultar ext.to por imdbId sin forzar la palabra Castellano'
    );
    assert.ok(
      extQueries.some((p) => p.query === 'Bridget Jones Loca por el' && !p.imdbId),
      'Debe consultar ext.to por título español sin forzar Castellano'
    );
    assert.ok(
      solidQueries.some((q) => q === 'Bridget Jones Loca por el'),
      'Debe consultar SolidTorrents con el título español'
    );
    assert.equal(ranked[0].infoHash, hDead2, 'Un enjambre con 14 semillas UDP vivas debe adelantarse a una copia con 1 semilla');

    // 2. Primer intento automático: hDead2 y hDead1 agotan metadatos (y SE PERSISTEN en rejected_hashes_json), luego hStall arranca
    const r1 = await engine.requestMovieDownload(1272149, { userId: 'oskar123' });
    assert.equal(r1.status, 'downloading');
    assert.equal(r1.torrent_hash, hStall);
    const storedAfterR1 = JSON.parse(db.getCatalogItemById(reg.id).rejected_hashes_json || '[]');
    assert.ok(storedAfterR1.includes(hDead2), 'hDead2 debe quedar persistido tras timeout de metadatos');
    assert.ok(storedAfterR1.includes(hDead1), 'hDead1 debe quedar persistido tras timeout de metadatos');

    // 3. Simular stalled_switch sobre hStall: al reintentar (isAutoRetry: true), NO debe repetir hDead1 ni hDead2
    const rejectedBeforeRetry = new Set(storedAfterR1);
    rejectedBeforeRetry.add(hStall);
    db.updateMovieDownloadState(reg.id, {
      status: 'virtual',
      torrentHash: null,
      rejectedHashesJson: JSON.stringify([...rejectedBeforeRetry]),
    });
    const addsBeforeRetry = addedHashes.length;
    const r2 = await engine.requestMovieDownload(1272149, { userId: 'oskar123', isAutoRetry: true });
    assert.equal(addedHashes.length, addsBeforeRetry, 'NO debe reintentar hashes que ya fallaron por timeout de metadatos');
    assert.equal(r2.status, 'error');
    assert.match(r2.status_message, /hay 2 en otros idiomas en el Explorador de Versiones/i);

    // 4. Si todos los candidatos agotan metadatos en el primer intento (sin ninguno que arranque), el mensaje debe mencionar otros idiomas
    db.updateMovieDownloadState(reg.id, { status: 'virtual', rejectedHashesJson: '[]' });
    const prevWait = fakeQbit.waitForFilesMetadata;
    fakeQbit.waitForFilesMetadata = async () => [];
    const rAllTimeout = await engine.requestMovieDownload(1272149, { userId: 'oskar123', resetRejected: true });
    assert.equal(rAllTimeout.status, 'error');
    assert.match(rAllTimeout.status_message, /Ninguna de las 3 fuentes encontradas en audio Español Castellano tiene semillas activas ahora mismo/i);
    assert.match(rAllTimeout.status_message, /hay 2 en otros idiomas en el Explorador de Versiones/i);
    fakeQbit.waitForFilesMetadata = prevWait;

    // 5. Selección manual desde Lupa que agota metadatos -> fallback automático a alternativa compatible del perfil (hGood)
    allowGood = true;
    db.updateMovieDownloadState(reg.id, { status: 'virtual', rejectedHashesJson: '[]' });
    const manualDead = {
      source: 'imdb:1337x',
      title: 'Bridget Jones QxR Orig Castellano',
      infoHash: hDead2,
      magnet: `magnet:?xt=urn:btih:${hDead2}`,
      seeders: 3,
    };
    const rManualFallback = await engine.requestMovieDownload(1272149, {
      userId: 'oskar123',
      manualCandidate: manualDead,
    });
    assert.equal(rManualFallback.status, 'downloading');
    assert.equal(rManualFallback.torrent_hash, hGood);
    assert.equal(rManualFallback.manual_override, 0);

    // 6. Resolución de hash híbrido BitTorrent v2 devuelto por qBittorrent v5 (added_torrent_ids)
    db.updateMovieDownloadState(reg.id, { status: 'virtual', torrentHash: null, rejectedHashesJson: '[]' });
    const rHybrid = await engine.requestMovieDownload(1272149, {
      userId: 'oskar123',
      manualCandidate: {
        source: 'solidtorrents',
        title: 'Bridget Jones 4 Loca por él HDrip 1080p.mkv',
        infoHash: hHybridV1,
        magnet: `magnet:?xt=urn:btih:${hHybridV1}`,
        seeders: 18,
      },
    });
    assert.equal(rHybrid.status, 'downloading');
    assert.equal(rHybrid.torrent_hash, hHybridV2, 'Debe rastrear el hash v2 real asignado por qBittorrent v5');

    // 7. Episodio: un candidato automático que agota metadatos queda persistido en rejected_hashes_json para no repetirse
    const tvShow = db.upsertCatalogItem({ tmdbId: 99001, mediaType: 'tv', title: 'Serie Test', folderPath: tmpDir });
    db.upsertEpisode({ itemId: tvShow.id, seasonNumber: 1, episodeNumber: 1, title: 'Piloto' });
    const epRow = db.getEpisodeByCoords(tvShow.id, 1, 1);
    const epDeadHash = 'aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa';
    const epEngine = new SebiEngine({
      getConfig: () => ({ mediaRoot: path.join(tmpDir, 'media'), downloadsRoot: path.join(tmpDir, 'dl'), dataDir: tmpDir }),
      db,
      catalog: {},
      jellyfin: {},
      indexers: { resolvePlayablePayload: async (c) => c },
      qbit: {
        addTorrent: async () => ({}),
        waitForFilesMetadata: async () => [],
        deleteTorrent: async () => {},
      },
    });
    epEngine.searchEpisodeCandidates = async (_it, _ep, { statsOut } = {}) => {
      if (statsOut) statsOut.languageRejected = 5;
      return [
        {
          source: 'imdb:Wolfmax4k',
          title: 'Serie Test S01E01 1080p Castellano',
          infoHash: epDeadHash,
          magnet: `magnet:?xt=urn:btih:${epDeadHash}`,
          seeders: 1,
        },
      ];
    };
    const epFail = await epEngine.requestEpisodeDownload(epRow.id, { userId: 'oskar123' });
    assert.equal(epFail.status, 'error');
    assert.ok(
      JSON.parse(epFail.rejected_hashes_json || '[]').includes(epDeadHash),
      'El episodio debe persistir el hash tras timeout de metadatos'
    );
    assert.match(epFail.status_message, /hay 5 en otros idiomas en el Explorador de Versiones/i);
  } finally {
    db.close();
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

test('v1.9.4: 7 proveedores sin configuración (Meteor, TorrentsDB, SinSitio .torrent, NekoBT, Torrents-CSV, YTS, EZTV), bencode infoHash y separación audio/subs', async () => {
  const crypto = await import('node:crypto');
  const http = await import('node:http');

  // 1. Extractor BEP 3 de infoHash desde un archivo .torrent bencodeado
  const infoDict = 'd6:lengthi12345e4:name12:test.mkv.bin12:piece lengthi16384e6:pieces20:01234567890123456789e';
  const expectedHash = crypto.createHash('sha1').update(Buffer.from(infoDict, 'latin1')).digest('hex');
  const torrentBuf = Buffer.from(`d8:announce23:http://tracker.test/ann4:info${infoDict}e`, 'latin1');
  assert.equal(extractInfoHashFromTorrentBuffer(torrentBuf), expectedHash);
  assert.equal(extractInfoHashFromTorrentBuffer(Buffer.from('not-a-torrent')), null);

  // 2. Parser de Meteor: separa audio verificado (🔊🌐) de subtítulos (💬🌐) sin falsos positivos
  const meteorStreams = parseMeteorStreams([
    {
      name: 'Meteor - No results',
      description: 'No releases found',
      externalUrl: 'https://meteor.test/no_results.mp4',
    },
    {
      name: '[P2P] Meteor\n1080p',
      description:
        '📄 Real.Steel.2011.BluRay.1080p.REMUX-FraMeSToR.mkv\n📺 1080p | remux | h264\n🌐 🇬🇧\n💬 🇬🇧 🇩🇪 🇪🇸 🇲🇽\n💾 26.84 GiB   👥 27 seeders   ⚙️ FraMeSToR',
      infoHash: 'ada65ffe5f202fd2a025ea4421c5e9a3df99ba35',
      fileIdx: 1,
      behaviorHints: { filename: 'Real.Steel.2011.BluRay.1080p.REMUX-FraMeSToR.mkv', videoSize: 28817813527, seeders: 27 },
    },
    {
      name: '[P2P] Meteor\n2160p',
      description:
        '📁 Loki_S02E02_Breaking Brad.mkv\n📺 2160p | webdl | hdr10 | h265\n🌐 🇬🇧 🇩🇪 🇪🇸 🇫🇷 🇮🇹 🇯🇵\n💬 🇬🇧 🇪🇸 🇫🇷\n💾 5.83 GiB / 35.60 GiB   👥 49 seeders   ⚙️ AOC',
      infoHash: 'b4ea69a837527e8c4b218858b44b987bff40c64f',
      fileIdx: 1,
      behaviorHints: { filename: 'Loki_S02E02_Breaking Brad.mkv', videoSize: 6259915325, seeders: 49 },
    },
    {
      name: '[P2P] Meteor\n1080p',
      description:
        '📄 Bridget Jones Loca por él (2025)- 1920x800 - Español.mkv\n📺 1080p\n🌐 🇪🇸\n💾 1.46 GiB   👥 2 seeders',
      infoHash: '24c4f7d53d111111111111111111111111111111',
      behaviorHints: { filename: 'Bridget Jones Loca por él (2025)- 1920x800 - Español.mkv', videoSize: 1567663063, seeders: 2 },
    },
    {
      name: '[P2P] Meteor\n1080p',
      description:
        '📄 Bridget Jones - Mad About the Boy (2025) PROPER (1080p BluRay x265 10bit r00t).mkv\n📺 1080p | bluray | h265\n🌐 🇬🇧 🇪🇸\n💬 🇬🇧 🇫🇷 🇪🇸\n💾 7.68 GiB   👥 12 seeders',
      infoHash: '58bd22f5c5a2404d90ce42f3319f432324136a15',
      behaviorHints: { seeders: 12 },
    },
    {
      name: '[P2P] Meteor\n1080p',
      description:
        '📄 One.Piece.1999.S23E25.1080p.CR.WEB-DL.AAC2.0.H.264-AnoZu.mkv\n📺 1080p | webdl | h264\n🌐 🇯🇵\n💬 🇬🇧\n💾 1.35 GiB   👥 3058 seeders   ⚙️ AnoZu',
      infoHash: '8cf49ef107cd1d8f1a097092edf7afef9c4d147c',
      behaviorHints: { seeders: 3058 },
    },
  ]);
  assert.equal(meteorStreams.length, 5, 'Debe omitir placeholders sin infoHash');

  const framestorLang = inspectReleaseLanguages(meteorStreams[0].title);
  assert.equal(framestorLang.hasExplicitCastellano, false, '💬🌐 con 🇪🇸 NO debe marcar audio Castellano');
  assert.equal(framestorLang.hasEnglishAudio, true);
  assert.equal(framestorLang.hasSpanishSub, true);
  assert.equal(framestorLang.displayTitle, 'Real.Steel.2011.BluRay.1080p.REMUX-FraMeSToR.mkv');

  const loki4kLang = inspectReleaseLanguages(meteorStreams[1].title);
  assert.equal(loki4kLang.hasExplicitCastellano, true, 'Audio verificado europeo 🇩🇪🇮🇹🇪🇸 en Meteor es Castellano');
  assert.equal(loki4kLang.hasEuropeanMultiAudio, true);
  assert.equal(loki4kLang.resolution, '4K');

  const locaPorElLang = inspectReleaseLanguages(meteorStreams[2].title);
  assert.equal(locaPorElLang.hasExplicitCastellano, true);
  assert.equal(locaPorElLang.hasMultiAudio, false, 'La preposición "por" en "Loca por él" no debe activar Multi-Audio');

  const r00tProperLang = inspectReleaseLanguages(meteorStreams[3].title);
  assert.equal(r00tProperLang.hasExplicitLatino, true, 'r00t PROPER sin idiomas Región B es Español Latino');
  assert.equal(r00tProperLang.hasExplicitCastellano, false);

  const crEngOnlyLang = inspectReleaseLanguages(meteorStreams[4].title);
  assert.equal(crEngOnlyLang.hasJapaneseAudio, true);
  assert.equal(crEngOnlyLang.hasSpanishSub, false, 'CR.WEB-DL con subtítulos verificados solo 🇬🇧 no tiene sub español');
  assert.equal(crEngOnlyLang.hasMultiSub, false);

  // VFQ / MULTi CA (francés canadiense de TorrentsDB/LimeTorrent) no debe colarse como español
  const caFrench = inspectReleaseLanguages('Hope.2026.MULTi.CA.VFQ.1080p.WEB-DL.x264-GROUP');
  assert.equal(caFrench.hasExplicitCastellano, false);
  assert.equal(caFrench.hasMultiSub, false);

  // 3. Parser de SinSitio (búsqueda y ficha .torrent directa, excluyendo música/navbar CAMRip, penalizando AUDIO MIC real)
  const ssSearchHtml = `
    <div class="shortstory-in"><h4 class="short-link"><a href="https://www.sinsitio.site/dvdrip-bdrip/38991-hope-2026-castellano-clyon.html">Hope (2026) CASTELLANO [CLYON]</a></h4></div>
    <div class="shortstory-in"><h4 class="short-link"><a href="https://www.sinsitio.site/musica/39124-va-hope-mp3.html">Hope MP3</a></h4></div>
    <div class="shortstory-in"><h4 class="short-link"><a href="https://www.sinsitio.site/estrenos/19619-haz-tu-pedido-aqu.html">Haz tu pedido</a></h4></div>
  `;
  const ssCards = parseSinSitioSearchHtml(ssSearchHtml);
  assert.equal(ssCards.length, 1);
  assert.equal(ssCards[0].category, 'dvdrip-bdrip');

  const ssDetailClean = `
    <ul class="dropdown-menu"><li><a href="/estrenos/">CAMRip</a></li></ul>
    <h1>Hope (2026) CASTELLANO [CLYON]</h1>
    <div class="full-text">Audio: Castellano AC3 5.1</div>
    <a href="https://www.sinsitio.site/index.php?do=download&amp;id=76149">🎬 Hope 2026 Castellano Clyon Mkv 4.11 GB</a>
  `;
  const ssParsedClean = parseSinSitioDetailHtml(ssDetailClean, ssCards[0]);
  assert.equal(ssParsedClean.length, 1);
  assert.equal(ssParsedClean[0].sinsitioId, '76149');
  assert.equal(ssParsedClean[0].title.includes('AUDIO MIC'), false, 'El enlace CAMRip del menú de navegación no debe marcar AUDIO MIC');
  assert.equal(inspectReleaseLanguages(ssParsedClean[0].title).hasVerifiedCastellano, true);

  const ssDetailMic = `
    <h1>Hope (2026) Audio MIC Castellano</h1>
    <div class="full-text">Versión con AUDIO MIC grabado en sala</div>
    <a href="https://www.sinsitio.site/index.php?do=download&id=74617">🎬 Hope 2026 1080p Audio Mic Castellano 3.12 GB</a>
  `;
  const ssParsedMic = parseSinSitioDetailHtml(ssDetailMic, { detailUrl: 'https://www.sinsitio.site/estrenos/38266-hope.html', category: 'estrenos' });
  const scoredHope = scoreAndFilterCandidates([...ssParsedClean, ...ssParsedMic], {
    isAnime: false,
    mediaType: 'movie',
    acceptedTitles: ['Hope'],
    year: 2026,
  });
  assert.equal(scoredHope.length, 2);
  assert.equal(scoredHope[0].sinsitioId, '76149', 'La copia limpia debe superar claramente a la versión AUDIO MIC');
  assert.ok(scoredHope[1].codecTags.includes('AUDIO MIC'));

  const ssDetailLatino = parseSinSitioDetailHtml(
    '<h1>Hope (2026) Latino</h1><a href="https://www.sinsitio.site/index.php?do=download&id=75220">🎬 Hope 2026 Latino 2.1 GB</a>',
    { detailUrl: 'https://www.sinsitio.site/audiolatino/38504-hope.html', category: 'audiolatino' }
  );
  assert.equal(inspectReleaseLanguages(ssDetailLatino[0].title).hasExplicitLatino, true);
  assert.equal(inspectReleaseLanguages(ssDetailLatino[0].title).hasExplicitCastellano, false);

  // 4. Parser de NekoBT: usa audio_lang y sub_lang reales sin falsos positivos de Castellano en "[Sub. Español]"
  const nekoParsed = parseNekoBtResults([
    {
      id: '1',
      title: '[Kakumei Subs] Sousou no Frieren - S02 [1080p WEB HEVC] [Sub. Español]',
      infohash: '1111111111111111111111111111111111111111',
      filesize: 5000000000,
      seeders: 12,
      leechers: 2,
      audio_lang: 'ja',
      sub_lang: 'es-es',
      batch: true,
    },
    {
      id: '2',
      title: '[Ironclad] Frieren - S02 (WEB 1080p AV1) (Multi-Audio, Multi-Subs)',
      infohash: '2222222222222222222222222222222222222222',
      filesize: 6774925994,
      seeders: 43,
      leechers: 5,
      audio_lang: 'ja,en,de,it,es-es,es-419',
      sub_lang: 'en,es-es,es-419,fr-fr',
      batch: true,
    },
  ]);
  const kakumeiLang = inspectReleaseLanguages(nekoParsed[0].title);
  assert.equal(kakumeiLang.hasJapaneseAudio, true);
  assert.equal(kakumeiLang.hasSpanishSub, true);
  assert.equal(kakumeiLang.hasExplicitCastellano, false, 'NekoBT audio_lang="ja" con [Sub. Español] NO tiene doblaje Castellano');
  const ironcladLang = inspectReleaseLanguages(nekoParsed[1].title);
  assert.equal(ironcladLang.hasExplicitCastellano, true);
  assert.equal(ironcladLang.hasExplicitLatino, true);
  assert.equal(ironcladLang.hasJapaneseAudio, true);

  // 5. QbitClient.addTorrent soporta subida directa de torrentBuffer vía multipart/form-data
  let receivedMultipart = '';
  const mockQbitSrv = http.createServer((req, res) => {
    const chunks = [];
    req.on('data', (c) => chunks.push(c));
    req.on('end', () => {
      receivedMultipart = Buffer.concat(chunks).toString('latin1');
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ added_torrent_ids: [expectedHash] }));
    });
  });
  await new Promise((resolve) => mockQbitSrv.listen(0, '127.0.0.1', resolve));
  try {
    const qbit = new QbitClient(() => ({ qbitUrl: `http://127.0.0.1:${mockQbitSrv.address().port}` }));
    const addRes = await qbit.addTorrent({
      torrentBuffer: torrentBuf,
      torrentFilename: 'sinsitio-76149.torrent',
      savePath: '/data/downloads',
    });
    assert.equal(addRes.addedHash, expectedHash);
    assert.ok(receivedMultipart.includes('name="torrents"; filename="sinsitio-76149.torrent"'));
    assert.ok(receivedMultipart.includes(infoDict));
  } finally {
    await new Promise((resolve) => mockQbitSrv.close(resolve));
  }

  // 6. Integración en SebiEngine: consulta los 7 nuevos proveedores y persiste rechazos sinsitioId
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'sebitv-v194-'));
  const db = new SebiDatabase(path.join(tmpDir, 'sebitv.sqlite'));
  try {
    const called = new Set();
    const engine = new SebiEngine({
      getConfig: () => ({ mediaRoot: path.join(tmpDir, 'media'), downloadsRoot: path.join(tmpDir, 'dl'), dataDir: tmpDir }),
      db,
      catalog: {},
      jellyfin: {},
      qbit: {},
      indexers: {
        searchTorrentioByImdb: async () => [],
        searchPeerflixByImdb: async () => [],
        searchTorrentsDbByImdb: async () => { called.add('torrentsdb'); return []; },
        searchMeteorByImdb: async () => { called.add('meteor'); return []; },
        searchYtsByImdb: async () => { called.add('yts'); return []; },
        searchEztvByImdb: async () => { called.add('eztv'); return []; },
        searchNekoBt: async () => { called.add('nekobt'); return []; },
        searchTorrentsCsv: async () => { called.add('torrents-csv'); return []; },
        searchSinSitio: async () => { called.add('sinsitio'); return ssParsedClean; },
        searchExt: async () => [],
        searchKnaben: async () => [],
        searchApibay: async () => [],
        searchNyaa: async () => [],
        searchNyaaNonEnglish: async () => [],
        searchSolidTorrents: async () => [],
        searchProwlarr: async () => [],
        scrapeUdpSeeders: async () => new Map(),
      },
    });
    const mov = db.upsertCatalogItem({
      tmdbId: 1058424,
      mediaType: 'movie',
      isAnime: false,
      imdbId: 'tt27369017',
      title: 'Hope',
      originalTitle: 'Hope',
      year: 2026,
      folderPath: tmpDir,
      searchTitles: ['Hope'],
    });
    const movCands = await engine.searchMovieCandidates(mov);
    assert.equal(movCands.length, 1);
    assert.equal(movCands[0].source, 'sinsitio');
    assert.ok(called.has('torrentsdb') && called.has('meteor') && called.has('yts') && called.has('torrents-csv') && called.has('sinsitio'));

    // Si sinsitio:76149 está rechazado, no vuelve a ofrecerse
    db.updateMovieDownloadState(mov.id, { rejectedHashesJson: JSON.stringify(['sinsitio:76149']) });
    const afterRej = await engine.searchMovieCandidates(db.getCatalogItemById(mov.id));
    assert.equal(afterRej.length, 0, 'Debe respetar rechazos persistidos por sinsitio:<id>');

    const anime = db.upsertCatalogItem({
      tmdbId: 209867,
      mediaType: 'tv',
      isAnime: true,
      imdbId: 'tt22248376',
      title: 'Frieren',
      originalTitle: 'Sousou no Frieren',
      year: 2023,
      folderPath: tmpDir,
      searchTitles: ['Frieren', 'Sousou no Frieren'],
    });
    db.upsertEpisode({ itemId: anime.id, seasonNumber: 1, episodeNumber: 1, title: 'Ep 1' });
    await engine.searchEpisodeCandidates(anime, db.getEpisodeByCoords(anime.id, 1, 1), { allLanguages: true });
    assert.ok(called.has('nekobt') && called.has('eztv'));
  } finally {
    db.close();
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

test('v1.9.5 (Reporte #5 Harry Potter T01E01): mutación de hash híbrido v1->v2 en qBittorrent v5, propagación de MediaInfo entre proveedores, filtro Dual PT-BR y bloqueo de spin-offs de TV', async () => {
  const http = await import('node:http');

  // 1. Defensa en profundidad en inspectReleaseLanguages (sin Meteor):
  //    Torrentio "DUAL 5.1 | Dual Audio / 🇬🇧 / 🇵🇹 / 🇪🇸" (PT-BR + EN con subtítulos ES) NO debe marcarse como audio Castellano
  const brDual = inspectReleaseLanguages(
    'Torrentio 4k DV | HDR10+ — Harry Potter S01E01-02 WEB-DL 2160p x265 DV HDR10+ DUAL 5.1 | Harry Potter S01E01 WEB-DL 2160p x265 DV HDR10+ DUAL 5.1.mkv | 👤 22 💾 6.98 GB ⚙️ EXT | Dual Audio / 🇬🇧 / 🇵🇹 / 🇪🇸'
  );
  assert.equal(brDual.hasExplicitCastellano, false, 'Dual Audio 🇬🇧/🇵🇹/🇪🇸 sin ESP/SPA en nombre no es Castellano');
  assert.equal(brDual.hasEnglishAudio, true);
  assert.equal(brDual.hasSpanishSub, true);

  // Pero Dual real EN+ES (2 banderas), DUAL.ESP.ENG y Multi-Audio europeo siguen siendo Castellano
  const realDual = inspectReleaseLanguages('Torrentio 1080p — Avatar (2009) 1080p BluRay DUAL | 👤 15 💾 4.2 GB ⚙️ 1337x | Dual Audio / 🇬🇧 / 🇪🇸');
  assert.equal(realDual.hasExplicitCastellano, true);
  const albonDual = inspectReleaseLanguages(
    'Meteor — Harry.Potter.and.the.Philosophers.Stone.S01E01.1080p.WEB-DL.DUAL.ESP.ENG.DDP5.1.H264-ALBON.mkv | 📺 1080p webdl h264 | 🔊🌐 🇬🇧 🇪🇸'
  );
  assert.equal(albonDual.hasExplicitCastellano, true);
  assert.equal(albonDual.hasProbedAudio, true);

  // Si se propaga MediaInfo verificado (🔊🌐 🇧🇷 🇬🇧) sobre una cadena Torrentio con 🇪🇸, manda 🔊🌐
  const propagatedBr = inspectReleaseLanguages(
    'Torrentio 4k DV | HDR10+ — Harry Potter S01E01 WEB-DL DUAL 5.1 | Dual Audio / 🇬🇧 / 🇵🇹 / 🇪🇸 | 🔊🌐 🇧🇷 🇬🇧 | 💬🌐 🇧🇷 🇬🇧 🇪🇸'
  );
  assert.equal(propagatedBr.hasProbedAudio, true);
  assert.equal(propagatedBr.hasExplicitCastellano, false);
  assert.equal(propagatedBr.hasSpanishSub, true);

  // 2. matchesTitle: normaliza apóstrofos ("Philosopher's" == "Philosophers") y bloquea spin-offs/concursos en series TV
  const hpTitles = ['Harry Potter', 'Harry Potter y la Piedra Filosofal', "Harry Potter and the Philosopher's Stone"];
  assert.equal(
    matchesTitle('Harry.Potter.and.the.Philosophers.Stone.S01E01.1080p.WEB-DL.DUAL.ESP.ENG.DDP5.1.H264-ALBON.mkv', hpTitles, {
      mediaType: 'tv',
      isAnime: false,
    }),
    true
  );
  assert.equal(
    matchesTitle('Peerflix 720p — Harry Potter [HDTV 720p][Cap.101]', hpTitles, { mediaType: 'tv', isAnime: false }),
    true
  );
  assert.equal(
    matchesTitle('Harry Potter (2026) WEB-DL 2160p S01E01-E02', hpTitles, { mediaType: 'tv', isAnime: false }),
    true
  );
  assert.equal(
    matchesTitle('Harry Potter / Season: 1 / Episodes: 1-2 of 8', hpTitles, { mediaType: 'tv', isAnime: false }),
    true
  );
  assert.equal(
    matchesTitle(
      'Harry Potter El Torneo de las Casas de Hogwarts - Temporada 1 [HDTV 720p][S01E01][[Cap.101]][AC3 5.1 Castellano]',
      hpTitles,
      { mediaType: 'tv', isAnime: false }
    ),
    false,
    'El concurso "El Torneo de las Casas de Hogwarts" no debe coincidir con la serie Harry Potter'
  );
  assert.equal(
    matchesTitle('Harry Potter Wizards of Baking S01E01 1080p HEVC x265-MeGusta', hpTitles, {
      mediaType: 'tv',
      isAnime: false,
    }),
    false,
    'El programa "Wizards of Baking" no debe coincidir con la serie Harry Potter'
  );
  assert.equal(
    matchesTitle('The Walking Dead Daryl Dixon S01E01 1080p WEB-DL', ['The Walking Dead'], {
      mediaType: 'tv',
      isAnime: false,
    }),
    false
  );
  assert.equal(
    matchesTitle('True Detective Night Country S04E01 1080p WEB-DL', ['True Detective'], {
      mediaType: 'tv',
      isAnime: false,
      seasonTitle: 'Night Country',
    }),
    true,
    'Una temporada con subtítulo oficial en TMDB (seasonTitle) debe seguir aceptándose'
  );

  // 3. QbitClient + SebiEngine: mutación de hash híbrido BitTorrent v1 -> v2 tras llegar metadatos en qBittorrent v5
  const hV1 = '4e604c2f40d97b9941ef2ef893f1f36a86b0fa82';
  const hV2 = '1bd0c8b14e694e5072ee0671a1d29354b3049f7e';
  const hV2Full = '1bd0c8b14e694e5072ee0671a1d29354b3049f7eb28f82d3f9967c7ab439fc9f';
  const hBr = 'dd69e0363ad221ed3ef72c7be79919aef489a352';
  const hWolf = '6b58525e622b6578cbac268cafffee048707cf6a';

  let metadataReady = false;
  let filesCallsForV1 = 0;
  let prioHashUsed = null;
  let deletedHashesParam = null;
  const torrentsState = new Map();

  const mockQbitSrv = http.createServer((req, res) => {
    const u = new URL(req.url, 'http://127.0.0.1');
    const chunks = [];
    req.on('data', (c) => chunks.push(c));
    req.on('end', () => {
      const bodyStr = Buffer.concat(chunks).toString('utf8');
      const params = new URLSearchParams(bodyStr);

      if (u.pathname === '/api/v2/torrents/add') {
        // Al añadir magnet btih:<hV1>, qBittorrent v5 empieza con hash=hV1 y al llegar metadatos muta hash -> hV2
        torrentsState.set(hV1, {
          hash: hV1,
          infohash_v1: hV1,
          infohash_v2: '',
          name: hV1,
          state: 'metaDL',
          progress: 0,
          dlspeed: 0,
          category: 'sebitv',
        });
        res.writeHead(200, { 'Content-Type': 'text/plain' });
        res.end('Ok.');
        return;
      }

      if (u.pathname === '/api/v2/torrents/files') {
        const reqHash = (u.searchParams.get('hash') || '').toLowerCase();
        if (reqHash === hV1) {
          filesCallsForV1++;
          if (!metadataReady) {
            // Simular que tras la 1ª comprobación llegan metadatos y qBittorrent v5 re-indexa el torrent bajo hV2
            metadataReady = true;
            torrentsState.delete(hV1);
            torrentsState.set(hV2, {
              hash: hV2,
              infohash_v1: hV1,
              infohash_v2: hV2Full,
              name: 'Harry.Potter.and.the.Philosophers.Stone.S01E01.1080p.WEB-DL.DUAL.ESP.ENG.DDP5.1.H264-ALBON.mkv',
              state: 'downloading',
              progress: 0.25,
              dlspeed: 2_600_000,
              category: 'sebitv',
            });
            res.writeHead(200, { 'Content-Type': 'application/json' });
            res.end(JSON.stringify([]));
            return;
          }
          // Una vez mutado a v2, qBittorrent devuelve HTTP 404 para el hash v1 antiguo
          res.writeHead(404);
          res.end('Not Found');
          return;
        }
        if (reqHash === hV2 && torrentsState.has(hV2)) {
          res.writeHead(200, { 'Content-Type': 'application/json' });
          res.end(
            JSON.stringify([
              {
                index: 0,
                name: 'Harry.Potter.and.the.Philosophers.Stone.S01E01.1080p.WEB-DL.DUAL.ESP.ENG.DDP5.1.H264-ALBON.mkv',
                size: 4_455_399_309,
                progress: 0.25,
              },
            ])
          );
          return;
        }
        res.writeHead(404);
        res.end('Not Found');
        return;
      }

      if (u.pathname === '/api/v2/torrents/info') {
        const hashesParam = u.searchParams.get('hashes');
        const all = [...torrentsState.values()];
        const out = hashesParam
          ? all.filter((t) => hashesParam.toLowerCase().split('|').includes(t.hash.toLowerCase()))
          : all;
        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify(out));
        return;
      }

      if (u.pathname === '/api/v2/torrents/filePrio') {
        prioHashUsed = params.get('hash');
        if (!torrentsState.has(prioHashUsed)) {
          res.writeHead(404);
          res.end('Not Found');
          return;
        }
        res.writeHead(200);
        res.end('Ok.');
        return;
      }

      if (u.pathname === '/api/v2/torrents/delete') {
        deletedHashesParam = params.get('hashes');
        for (const h of String(deletedHashesParam || '').split('|')) {
          torrentsState.delete(h.toLowerCase());
        }
        res.writeHead(200);
        res.end('Ok.');
        return;
      }

      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({}));
    });
  });

  await new Promise((resolve) => mockQbitSrv.listen(0, '127.0.0.1', resolve));
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'sebitv-report5-'));
  const db = new SebiDatabase(path.join(tmpDir, 'sebitv.db'));
  try {
    const qbit = new QbitClient(() => ({ qbitUrl: `http://127.0.0.1:${mockQbitSrv.address().port}` }));
    const uid = '86bcf66fbd704701b49ba8457d5287b7';
    savePreferences(db, { regular: { audioPrimary: 'es-ES', audioSecondary: 'none', subPrimary: 'off', videoQuality: 'best' } }, uid);

    const engine = new SebiEngine({
      getConfig: () => ({ mediaRoot: path.join(tmpDir, 'media'), downloadsRoot: path.join(tmpDir, 'dl'), dataDir: tmpDir }),
      db,
      catalog: {},
      jellyfin: { refreshLibraries: async () => {} },
      qbit,
      indexers: {
        searchTorrentioByImdb: async () => [
          {
            source: 'imdb:EXT',
            title:
              'Torrentio 4k DV | HDR10+ — Harry Potter S01E01-02 WEB-DL 2160p x265 DV HDR10+ DUAL 5.1 | Harry Potter S01E01 WEB-DL 2160p x265 DV HDR10+ DUAL 5.1.mkv | 👤 22 💾 6.98 GB ⚙️ EXT | Dual Audio / 🇬🇧 / 🇵🇹 / 🇪🇸',
            infoHash: hBr,
            hintFileIndex: 3,
            magnet: `magnet:?xt=urn:btih:${hBr}`,
            seeders: 22,
            sizeBytes: 6_980_000_000,
            matchedExactImdbEpisode: true,
          },
        ],
        searchMeteorByImdb: async () => [
          {
            source: 'meteor:p2p',
            title:
              'Meteor — Harry Potter S01E01 WEB-DL 2160p x265 DV HDR10+ DUAL 5.1.mkv | 📺 2160p webdl hdr10 dovi h265 | 🔊🌐 🇧🇷 🇬🇧 | 💬🌐 🇧🇷 🇬🇧 🇲🇽 🇪🇸',
            infoHash: hBr,
            hintFileIndex: 3,
            magnet: `magnet:?xt=urn:btih:${hBr}`,
            seeders: 22,
            sizeBytes: 6_980_000_000,
            matchedExactImdbEpisode: true,
          },
          {
            source: 'meteor:ALBON',
            title:
              'Meteor — Harry.Potter.and.the.Philosophers.Stone.S01E01.1080p.WEB-DL.DUAL.ESP.ENG.DDP5.1.H264-ALBON.mkv | 📺 1080p webdl h264 | 🔊🌐 🇬🇧 🇪🇸',
            infoHash: hV1,
            hintFileIndex: 0,
            magnet: `magnet:?xt=urn:btih:${hV1}`,
            seeders: 1, // Conteo desactualizado en Meteor; UDP confirmará 28 semillas reales
            sizeBytes: 4_455_399_309,
            matchedExactImdbEpisode: true,
          },
        ],
        searchPeerflixByImdb: async () => [
          {
            source: 'peerflix:Wolfmax4k',
            title: 'Peerflix 720p — Harry Potter [HDTV 720p][Cap.101] | Harry Potter [HDTV 720p][Cap.101].mkv | 🇪🇸 | 👤 103 💾 1.74 GB 🌐 Wolfmax4k',
            infoHash: hWolf,
            hintFileIndex: 0,
            magnet: `magnet:?xt=urn:btih:${hWolf}`,
            seeders: 103,
            sizeBytes: 1_740_000_000,
            matchedExactImdbEpisode: true,
          },
        ],
        searchTorrentsDbByImdb: async () => [],
        searchEztvByImdb: async () => [],
        searchExt: async () => [
          {
            source: 'ext.to',
            extId: '18349357',
            title: 'Harry Potter El Torneo de las Casas de Hogwarts - Temporada 1 [HDTV 720p][S01E01][[Cap.101]][AC3 5.1 Castellano]',
            seeders: 1,
            sizeBytes: 1_290_000_000,
            infoHash: null,
            magnet: null,
          },
        ],
        searchKnaben: async () => [
          {
            source: 'knaben:thepiratebay',
            title: 'Harry Potter Wizards of Baking S01E01 1080p HEVC x265-MeGusta',
            seeders: 42,
            sizeBytes: 1_100_000_000,
            infoHash: '555bf71d430d0a19b3987d2d43abe04b9488e5c6',
            magnet: 'magnet:?xt=urn:btih:555bf71d430d0a19b3987d2d43abe04b9488e5c6',
          },
        ],
        searchApibay: async () => [],
        searchSolidTorrents: async () => [],
        searchTorrentsCsv: async () => [],
        searchSinSitio: async () => [],
        searchProwlarr: async () => [],
        scrapeUdpSeeders: async (hashes) => {
          const m = new Map();
          if (hashes.includes(hV1)) m.set(hV1, { seeders: 28, leechers: 40 });
          if (hashes.includes(hWolf)) m.set(hWolf, { seeders: 153, leechers: 20 });
          if (hashes.includes(hBr)) m.set(hBr, { seeders: 262, leechers: 10 });
          return m;
        },
        resolvePlayablePayload: async (cand) => ({
          magnet: cand.magnet,
          torrentUrl: cand.torrentUrl || null,
          infoHash: cand.infoHash,
        }),
      },
    });

    const show = db.upsertCatalogItem({
      tmdbId: 224377,
      mediaType: 'tv',
      isAnime: false,
      imdbId: 'tt13918446',
      title: 'Harry Potter',
      originalTitle: 'Harry Potter',
      year: 2026,
      folderPath: tmpDir,
      searchTitles: hpTitles,
    });
    db.upsertSeason({ itemId: show.id, seasonNumber: 1, title: 'Harry Potter y la Piedra Filosofal', episodeCount: 8 });
    db.upsertEpisode({ itemId: show.id, seasonNumber: 1, episodeNumber: 1, absNumber: 1, title: 'Episodio 1', airDate: '2026-12-25' });
    const ep1 = db.getEpisodeByCoords(show.id, 1, 1);

    // 3a. Búsqueda automática para Sergio (es-ES · best):
    //     Descarta Torrentio PT-BR (dd69e0...) y "Torneo de las Casas", y posiciona ALBON 1080p (#1) por delante de Wolfmax4k 720p (#2)
    const ranked = await engine.searchEpisodeCandidates(show, ep1, { userId: uid });
    assert.equal(ranked.length, 2, 'Solo deben pasar ALBON 1080p y Wolfmax4k 720p');
    assert.equal(ranked[0].infoHash, hV1, 'ALBON 1080p WEB-DL (28 semillas vivas) debe ganar a Wolfmax4k 720p en perfil best');
    assert.equal(ranked[1].infoHash, hWolf);

    // 3b. En la Lupa (allLanguages=true), dd69e0... hereda MediaInfo de Meteor y NO miente diciendo Castellano, y los spin-offs se excluyen
    const lupa = await engine.searchEpisodeCandidates(show, ep1, { allLanguages: true, userId: uid });
    assert.equal(lupa.some((c) => /Torneo|Wizards of Baking/i.test(c.title)), false, 'La Lupa tampoco debe mezclar concursos/spin-offs');
    const brInLupa = lupa.find((c) => c.infoHash === hBr);
    assert.ok(brInLupa, 'dd69e0... debe seguir apareciendo en la Lupa bajo sus idiomas reales');
    assert.equal(brInLupa.languageBadges.includes('🇪🇸 Castellano'), false, 'dd69e0... no debe llevar insignia Castellano en la Lupa');
    assert.ok(brInLupa.languageBadges.includes('🇧🇷 Portugués'));

    // 3c. Descarga real sobre ALBON híbrido v1->v2: qBittorrent v5 muta hV1 -> hV2 tras llegar metadatos;
    //     SebiTV debe detectarlo sin timeout, guardar hV2 en SQLite, aplicar prioridades sobre hV2 y seguir progreso en syncActiveDownloads
    const started = await engine.requestEpisodeDownload(ep1.id, { userId: uid });
    assert.equal(started.status, 'downloading', 'El magnet híbrido v1->v2 NO debe agotar timeout de metadatos');
    assert.equal(started.torrent_hash, hV2, 'Debe persistir el hash v2 canónico de qBittorrent v5');
    assert.equal(prioHashUsed, hV2, 'selectOnlyNeededFiles debe usar el hash v2');
    assert.ok(filesCallsForV1 >= 2, 'Debe haber recibido 404 en hV1 y resuelto el alias hacia hV2');

    await engine.syncActiveDownloads();
    const synced = db.getEpisodeById(ep1.id);
    assert.equal(synced.progress, 25);
    assert.equal(synced.download_speed, 2_600_000);

    // 3d. Borrar usando el hash v1 antiguo debe resolver y eliminar también el hash v2 activo en qBittorrent sin dejar huérfanos
    const qbitFresh = new QbitClient(() => ({ qbitUrl: `http://127.0.0.1:${mockQbitSrv.address().port}` }));
    await qbitFresh.deleteTorrent(hV1, true);
    assert.equal(torrentsState.size, 0, 'deleteTorrent(hV1) debe borrar el torrent mutado bajo hV2 sin dejar huérfanos');
    assert.ok(String(deletedHashesParam || '').includes(hV2));
  } finally {
    await new Promise((resolve) => mockQbitSrv.close(resolve));
    db.close();
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

test('v1.9.6 (Reporte #6 Harry Potter T01E02): bloquea packs de películas SERIES 1-7/1-8, spin-offs con guiones bajos y series de 1 palabra >=6 letras, Dual con 3ª bandera no-ES, años pre-estreno y resetea rechazados al reintentar temporada/serie', async () => {
  const hpTitles = ['Harry Potter', 'Harry Potter y la Piedra Filosofal', "Harry Potter and the Philosopher's Stone"];

  // 1. Spin-offs con guiones bajos (_) y series de 1 palabra >= 6 letras ("Dexter" vs "Dexter New Blood")
  assert.equal(
    matchesTitle('Harry_Potter_Wizards_of_Baking_S01E02_1080p_WEB_H264-GROUP', hpTitles, {
      mediaType: 'tv',
      isAnime: false,
      seasonTitle: 'Harry Potter y la Piedra Filosofal',
    }),
    false,
    'Guiones bajos no deben burlar la guarda de spin-offs de TV'
  );
  assert.equal(
    matchesTitle('Harry_Potter_El_Torneo_De_Las_Casas_De_Hogwarts_S01E02_Castellano', hpTitles, {
      mediaType: 'tv',
      isAnime: false,
      seasonTitle: 'Harry Potter y la Piedra Filosofal',
    }),
    false
  );
  assert.equal(
    matchesTitle('Dexter New Blood S01E01 1080p WEB-DL Castellano', ['Dexter'], { mediaType: 'tv', isAnime: false }),
    false,
    'Series comerciales de 1 palabra >= 6 letras deben rechazar spin-offs (Dexter New Blood)'
  );
  assert.equal(
    matchesTitle('Dexter S01E01 1080p BluRay Castellano', ['Dexter'], { mediaType: 'tv', isAnime: false }),
    true
  );

  // 2. Dual Audio con cualquier 3ª bandera extranjera (ej. Hebreo 🇮🇱 + 🇬🇧 + 🇪🇸) sin marca española en el nombre
  const hebrewDual = inspectReleaseLanguages(
    'Torrentio 4k — Harry.Potter.and.the.Philosophers.Stone.S01E02.2160p.HMAX.WEB-DL.HebDub.Also.English.DUAL-HBRW | 👤 16 💾 3.88 GB ⚙️ EXT | Dual Audio / 🇮🇱 / 🇬🇧 / 🇪🇸'
  );
  assert.equal(hebrewDual.hasExplicitCastellano, false, 'Dual Audio 🇮🇱/🇬🇧/🇪🇸 sin marca española no es audio Castellano');
  assert.equal(hebrewDual.hasSpanishSub, true);

  // 3. Packs de películas "HARRY POTTER SERIES 1-7 / 1-8" mal enlazados bajo IMDb y años previos al estreno (< 2025)
  const s2Polluted = [
    {
      source: 'imdb:ThePirateBay',
      matchedExactImdbEpisode: true,
      title: 'Torrentio 720p — HARRY POTTER SERIES 1-7 720p BluRay QEBS AAC WDTV MP4-FASM | 👤 112 💾 9.1 GB ⚙️ ThePirateBay',
      seeders: 112,
      sizeBytes: 9.1e9,
      infoHash: '1111111111111111111111111111111111111111',
    },
    {
      source: 'imdb:ThePirateBay',
      matchedExactImdbEpisode: true,
      title: 'Torrentio 1080p — HARRY_POTTER_SERIES_1-8_1080p_BluRay_QEBS_AAC_PS3_MP4-FASM | 👤 51 💾 18.2 GB ⚙️ ThePirateBay',
      seeders: 51,
      sizeBytes: 18.2e9,
      infoHash: '2222222222222222222222222222222222222222',
    },
    {
      source: 'ext.to',
      title: 'Harry Potter (2021) S01E02 1080p Castellano',
      seeders: 10,
      sizeBytes: 1.5e9,
      infoHash: '3333333333333333333333333333333333333333',
    },
    {
      source: 'meteor:ALBON',
      matchedExactImdbEpisode: true,
      title:
        'Meteor — Harry.Potter.and.the.Philosophers.Stone.S01E02.1080p.WEB-DL.DUAL.ESP.ENG.DDP5.1.H264-ALBON.mkv | 📺 1080p webdl h264 | 🔊🌐 🇬🇧 🇪🇸',
      seeders: 17,
      sizeBytes: 4.32e9,
      infoHash: '051bda402ee6bd24b05248c762ec61cf376fa96e',
    },
  ];
  const s2Lupa = scoreAndFilterCandidates(s2Polluted, {
    isAnime: false,
    mediaType: 'tv',
    acceptedTitles: hpTitles,
    year: 2026,
    seasonNumber: 1,
    episodeNumber: 2,
    absNumber: 2,
    totalRegularSeasons: 1,
    seasonTitle: 'Harry Potter y la Piedra Filosofal',
    allLanguages: true,
  });
  assert.equal(s2Lupa.length, 1, 'Packs de películas SERIES 1-7/1-8 y años pre-estreno deben quedar excluidos incluso en la Lupa');
  assert.equal(s2Lupa[0].infoHash, '051bda402ee6bd24b05248c762ec61cf376fa96e');

  // Asegurar que una serie real de >= 7 temporadas (Doctor Who Series 1-7) y títulos con año propio ("1899") siguen funcionando
  const drWhoValid = scoreAndFilterCandidates(
    [
      {
        source: 'imdb:ThePirateBay',
        matchedExactImdbEpisode: true,
        title: 'Torrentio 1080p — Doctor Who Series 1-7 Complete 1080p BluRay | 👤 20 💾 120 GB ⚙️ ThePirateBay',
        seeders: 20,
        sizeBytes: 120e9,
        infoHash: '4444444444444444444444444444444444444444',
      },
    ],
    {
      isAnime: false,
      mediaType: 'tv',
      acceptedTitles: ['Doctor Who'],
      year: 2005,
      seasonNumber: 1,
      episodeNumber: 2,
      totalRegularSeasons: 13,
      allLanguages: true,
    }
  );
  assert.equal(drWhoValid.length, 1);

  const series1899 = scoreAndFilterCandidates(
    [
      {
        source: 'imdb:MejorTorrent',
        matchedExactImdbEpisode: true,
        title: 'Torrentio 1080p — 1899 S01E02 1080p Castellano | 👤 15 💾 2.1 GB ⚙️ MejorTorrent | 🇪🇸',
        seeders: 15,
        sizeBytes: 2.1e9,
        infoHash: '5555555555555555555555555555555555555555',
      },
    ],
    {
      isAnime: false,
      mediaType: 'tv',
      acceptedTitles: ['1899'],
      year: 2022,
      seasonNumber: 1,
      episodeNumber: 2,
      totalRegularSeasons: 1,
      allLanguages: false,
    }
  );
  assert.equal(series1899.length, 1, 'El año propio del título ("1899") no debe activar el bloqueo de año pre-estreno');

  // 4. requestSeasonDownload y requestSeriesDownload deben limpiar rejected_hashes_json de episodios en error
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'sebitv-report6-season-reset-'));
  const db = new SebiDatabase(path.join(tmpDir, 'sebitv.sqlite'));
  try {
    const engine = new SebiEngine({
      getConfig: () => ({ mediaRoot: path.join(tmpDir, 'media'), downloadsRoot: path.join(tmpDir, 'dl'), dataDir: tmpDir }),
      db,
      catalog: {},
      indexers: {},
      qbit: {},
      jellyfin: { refreshLibraries: async () => {} },
    });
    // Evitar que el drenado en segundo plano corra tras db.close() para inspeccionar el estado recién encolado
    engine.queueDrainRunning = true;

    const show = db.upsertCatalogItem({
      tmdbId: 224377,
      mediaType: 'tv',
      isAnime: false,
      imdbId: 'tt13918446',
      title: 'Harry Potter',
      year: 2026,
      folderPath: tmpDir,
      searchTitles: hpTitles,
    });
    db.upsertSeason({ itemId: show.id, seasonNumber: 1, title: 'Harry Potter y la Piedra Filosofal', episodeCount: 2 });
    db.upsertEpisode({ itemId: show.id, seasonNumber: 1, episodeNumber: 1, absNumber: 1, title: 'Episodio 1', airDate: '2026-12-25' });
    db.upsertEpisode({ itemId: show.id, seasonNumber: 1, episodeNumber: 2, absNumber: 2, title: 'Episodio 2', airDate: '2026-12-25' });
    const ep1 = db.getEpisodeByCoords(show.id, 1, 1);
    const ep2 = db.getEpisodeByCoords(show.id, 1, 2);

    db.updateEpisodeState(ep1.id, {
      status: 'error',
      downloadSpeed: 49801,
      rejectedHashesJson: JSON.stringify(['4e604c2f40d97b9941ef2ef893f1f36a86b0fa82']),
    });
    db.updateEpisodeState(ep2.id, {
      status: 'error',
      rejectedHashesJson: JSON.stringify(['051bda402ee6bd24b05248c762ec61cf376fa96e']),
    });

    await engine.requestSeasonDownload(show.id, 1, { userId: 'sergio123' });
    assert.equal(db.getEpisodeById(ep1.id).rejected_hashes_json, '[]', 'requestSeasonDownload debe limpiar hashes rechazados previos en error');
    assert.equal(db.getEpisodeById(ep2.id).rejected_hashes_json, '[]');
    assert.equal(db.getEpisodeById(ep1.id).download_speed, 0);

    // Mismo chequeo en requestSeriesDownload
    db.updateEpisodeState(ep2.id, {
      status: 'error',
      rejectedHashesJson: JSON.stringify(['051bda402ee6bd24b05248c762ec61cf376fa96e']),
    });
    await engine.requestSeriesDownload(show.id, { userId: 'sergio123' });
    assert.equal(db.getEpisodeById(ep2.id).rejected_hashes_json, '[]', 'requestSeriesDownload debe limpiar hashes rechazados previos en error');
  } finally {
    db.close();
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

test('v1.9.7 (Reporte #7 La guerra de los mundos 2025): lee Matroska LanguageIETF (es-419 vs es-ES), etiqueta pistas para Jellyfin, rechaza MULTI con spa ambiguo y filtra falsos títulos de cine', () => {
  // 1. Réplica exacta de War.of.the.Worlds.2025.2160p.MULTI.WEB-DL.SDR.H265-AOC.mkv:
  //    ffprobe oculta LanguageIETF y reporta pistas #7 y #8 ambas como { language: "spa", title: "" }
  const makeAocFfprobeStreams = () => [
    { codec_type: 'video', codec_name: 'hevc' },
    { codec_type: 'audio', codec_name: 'eac3', channels: 6, tags: { language: 'eng', title: '' }, disposition: { original: 1 } },
    { codec_type: 'audio', codec_name: 'eac3', channels: 6, tags: { language: 'ger', title: '' } },
    { codec_type: 'audio', codec_name: 'eac3', channels: 6, tags: { language: 'eng', title: '' } },
    { codec_type: 'audio', codec_name: 'eac3', channels: 6, tags: { language: 'eng', title: '' } },
    { codec_type: 'audio', codec_name: 'eac3', channels: 6, tags: { language: 'eng', title: '' } },
    { codec_type: 'audio', codec_name: 'eac3', channels: 6, tags: { language: 'eng', title: '' } },
    { codec_type: 'audio', codec_name: 'eac3', channels: 6, tags: { language: 'spa', title: '' } }, // #7 -> es-419 (Latino)
    { codec_type: 'audio', codec_name: 'eac3', channels: 6, tags: { language: 'spa', title: '' } }, // #8 -> es-ES (Castellano)
    { codec_type: 'audio', codec_name: 'eac3', channels: 6, tags: { language: 'fre', title: '' } },
    { codec_type: 'audio', codec_name: 'eac3', channels: 6, tags: { language: 'fre', title: '' } },
    { codec_type: 'audio', codec_name: 'eac3', channels: 6, tags: { language: 'ita', title: '' } },
    { codec_type: 'audio', codec_name: 'eac3', channels: 6, tags: { language: 'pol', title: '' } },
    { codec_type: 'audio', codec_name: 'eac3', channels: 6, tags: { language: 'por', title: '' } },
    { codec_type: 'audio', codec_name: 'eac3', channels: 6, tags: { language: 'tur', title: '' } },
    { codec_type: 'subtitle', codec_name: 'subrip', tags: { language: 'spa', title: '' } }, // #1 sub -> es-419
    { codec_type: 'subtitle', codec_name: 'subrip', tags: { language: 'spa', title: '' } }, // #2 sub -> es-ES
  ];

  const mkvJsonWithIetf = {
    tracks: [
      { type: 'video', properties: { language: 'und' } },
      { type: 'audio', properties: { language: 'eng', language_ietf: 'en-US', flag_original: true } },
      { type: 'audio', properties: { language: 'ger', language_ietf: 'de-DE' } },
      { type: 'audio', properties: { language: 'eng', language_ietf: 'en-US', flag_visual_impaired: true } },
      { type: 'audio', properties: { language: 'eng', language_ietf: 'en-US' } },
      { type: 'audio', properties: { language: 'eng', language_ietf: 'en-US' } },
      { type: 'audio', properties: { language: 'eng', language_ietf: 'en-US' } },
      { type: 'audio', properties: { language: 'spa', language_ietf: 'es-419' } },
      { type: 'audio', properties: { language: 'spa', language_ietf: 'es-ES' } },
      { type: 'audio', properties: { language: 'fre', language_ietf: 'fr-CA' } },
      { type: 'audio', properties: { language: 'fre', language_ietf: 'fr-FR' } },
      { type: 'audio', properties: { language: 'ita', language_ietf: 'it-IT' } },
      { type: 'audio', properties: { language: 'pol', language_ietf: 'pl-PL' } },
      { type: 'audio', properties: { language: 'por', language_ietf: 'pt-BR' } },
      { type: 'audio', properties: { language: 'tur', language_ietf: 'tr-TR' } },
      { type: 'subtitles', properties: { language: 'spa', language_ietf: 'es-419' } },
      { type: 'subtitles', properties: { language: 'spa', language_ietf: 'es-ES' } },
    ],
  };

  const enrichedStreams = mergeMkvTrackMetadata(makeAocFfprobeStreams(), mkvJsonWithIetf);
  const castEval = evaluateMediaStreams(enrichedStreams, {
    isAnime: false,
    preferences: { regular: { audioPrimary: 'es-ES', audioSecondary: 'none', audioOther: 'none', subPrimary: 'off' } },
    fileName: 'War.of.the.Worlds.2025.2160p.MULTI.WEB-DL.SDR.H265-AOC.mkv',
  });
  assert.equal(castEval.valid, true);
  assert.equal(castEval.preferredAudioTrackNumber, 8, 'Debe elegir la pista #8 (es-ES) y NUNCA la #7 (es-419)');
  assert.deepEqual(castEval.trackNameUpdates, {
    a7: 'Español (Latino)',
    a8: 'Español (España)',
    s1: 'Español (Latino)',
    s2: 'Español (España)',
  });

  // Si un usuario SÍ pide Latino (es-419), elige exactamente la pista #7
  const latEval = evaluateMediaStreams(enrichedStreams, {
    isAnime: false,
    preferences: { regular: { audioPrimary: 'es-419', audioSecondary: 'none', audioOther: 'none', subPrimary: 'off' } },
    fileName: 'War.of.the.Worlds.2025.2160p.MULTI.WEB-DL.SDR.H265-AOC.mkv',
  });
  assert.equal(latEval.valid, true);
  assert.equal(latEval.preferredAudioTrackNumber, 7);

  // 2. MKV con UNA sola pista spa etiquetada LanguageIETF=es-419 (sin título) -> RECHAZADO cuando se exige es-ES
  const latinoOnlyIetf = mergeMkvTrackMetadata(
    [
      { codec_type: 'video' },
      { codec_type: 'audio', codec_name: 'eac3', channels: 6, tags: { language: 'eng', title: '' } },
      { codec_type: 'audio', codec_name: 'eac3', channels: 6, tags: { language: 'spa', title: '' } },
    ],
    {
      tracks: [
        { type: 'video', properties: { language: 'und' } },
        { type: 'audio', properties: { language: 'eng', language_ietf: 'en-US' } },
        { type: 'audio', properties: { language: 'spa', language_ietf: 'es-419' } },
      ],
    }
  );
  assert.equal(
    evaluateMediaStreams(latinoOnlyIetf, {
      isAnime: false,
      preferences: { regular: { audioPrimary: 'es-ES', audioSecondary: 'none', audioOther: 'none', subPrimary: 'off' } },
    }).valid,
    false,
    'Un MKV con LanguageIETF=es-419 y título vacío debe rechazarse si el usuario pide Castellano'
  );

  // 3. MKV MULTI con dos pistas `spa` idénticas SIN LanguageIETF ni título (ambigüedad Castellano/Latino) -> RECHAZADO
  const ambiguousMulti = makeAocFfprobeStreams();
  const ambiguousEval = evaluateMediaStreams(ambiguousMulti, {
    isAnime: false,
    preferences: { regular: { audioPrimary: 'es-ES', audioSecondary: 'none', audioOther: 'none', subPrimary: 'off' } },
    fileName: 'War.of.the.Worlds.2025.2160p.MULTI.WEB-DL.SDR.H265-AOC.mkv',
  });
  assert.equal(ambiguousEval.valid, false, 'Un MULTI con 2 pistas spa idénticas sin es-ES/es-419 ni título debe rechazarse');
  assert.match(ambiguousEval.reason, /Castellano\/Latino/i);

  // 4. Rip Blu-ray español verificado con 2 pistas Castellano (AC3 5.1 + DTS-MA 7.1) -> SÍ se acepta
  const spanishDualCodec = [
    { codec_type: 'video' },
    { codec_type: 'audio', codec_name: 'ac3', channels: 6, tags: { language: 'spa', title: '' } },
    { codec_type: 'audio', codec_name: 'dts', channels: 8, tags: { language: 'spa', title: '' } },
    { codec_type: 'audio', codec_name: 'truehd', channels: 8, tags: { language: 'eng', title: '' } },
  ];
  const dualCodecEval = evaluateMediaStreams(spanishDualCodec, {
    isAnime: false,
    fileName: 'Pelicula [4K UHDrip][AC3 5.1-DTS-MA 7.1 Castellano-TrueHD 7.1-Ingles].mkv',
  });
  assert.equal(dualCodecEval.valid, true);
  assert.equal(dualCodecEval.preferredAudioTrackNumber, 1);

  // 5. Pista de Audiodescripción (flag_visual_impaired) nunca gana sobre el doblaje normal
  const adStreams = mergeMkvTrackMetadata(
    [
      { codec_type: 'video' },
      { codec_type: 'audio', codec_name: 'eac3', channels: 6, tags: { language: 'spa', title: '' } },
      { codec_type: 'audio', codec_name: 'eac3', channels: 6, tags: { language: 'spa', title: '' } },
    ],
    {
      tracks: [
        { type: 'video', properties: {} },
        { type: 'audio', properties: { language: 'spa', flag_visual_impaired: true } },
        { type: 'audio', properties: { language: 'spa' } },
      ],
    }
  );
  const adEval = evaluateMediaStreams(adStreams, { isAnime: false });
  assert.equal(adEval.valid, true);
  assert.equal(adEval.preferredAudioTrackNumber, 2);

  // 6. Subtítulos Anime con LanguageIETF es-419 vs es-ES (sin título) -> elige es-ES
  const animeIetfSubs = mergeMkvTrackMetadata(
    [
      { codec_type: 'video' },
      { codec_type: 'audio', tags: { language: 'jpn', title: '' } },
      { codec_type: 'subtitle', tags: { language: 'spa', title: '' } },
      { codec_type: 'subtitle', tags: { language: 'spa', title: '' } },
    ],
    {
      tracks: [
        { type: 'video', properties: {} },
        { type: 'audio', properties: { language: 'jpn', language_ietf: 'ja' } },
        { type: 'subtitles', properties: { language: 'spa', language_ietf: 'es-419' } },
        { type: 'subtitles', properties: { language: 'spa', language_ietf: 'es-ES' } },
      ],
    }
  );
  const animeSubEval = evaluateMediaStreams(animeIetfSubs, { isAnime: true });
  assert.equal(animeSubEval.valid, true);
  assert.equal(animeSubEval.subKind, 'es-ES');
  assert.equal(animeSubEval.preferredSubTrackNumber, 2);

  // 7. Scorer de películas (La guerra de los mundos 2025): bloquea Revival, Arthur III y episodios 3X7X8, y prioriza copias confirmadas (2025) frente a remakes sin año
  const wotwTitles = ['La guerra de los mundos', 'War of the Worlds'];
  const wotwCandidates = [
    {
      source: 'peerflix:PeerflixBot',
      matchedExactImdbEpisode: true,
      title: 'Peerflix 1080p — War Of The Worlds Revival (2025) [1080p][Castellano][Ver-Peliculas-Online.org].mp4 | 🇪🇸 | 👤 5 💾 1.43 GB 🌐 PeerflixBot',
      seeders: 5,
      sizeBytes: 1.43e9,
      infoHash: '2bce90fe952f06c5e020a42257dc9a5e9b7396e8',
    },
    {
      source: 'solidtorrents',
      title: 'La Guerra De Los Mundos 3X7X8 HDTV XviD Castellano',
      seeders: 18,
      sizeBytes: 0.88e9,
      infoHash: '75c87235d35153caa8c0b2965e75da2fbe3ebe38',
    },
    {
      source: 'apibay',
      title: 'Arthur y La Guerra de los Mundos[DVDrip][Castellano]',
      seeders: 10,
      sizeBytes: 1.06e9,
      infoHash: 'a9b4350d27a7f12fd1a94842b4944648e8d7fe0b',
    },
    {
      source: 'ext.to',
      title: 'Arthur III - Y la guerra de los mundos [dvdrip][spanish]',
      seeders: 10,
      sizeBytes: 1.05e9,
      infoHash: 'eefe891b198d4783a25b9fbcb3a9eca56c4d6cd5',
    },
    {
      source: 'solidtorrents',
      title: 'La guerra de los mundos [4K UHDrip][2160p][HDR10][AC3 5.1-DTS-MA 7.1 Castellano-TrueHD 7.1-Ingles+Subs][ES-EN]',
      seeders: 28,
      sizeBytes: 27.53e9,
      infoHash: '709b4299b35a6e56ebe956ece365d29fef0a21b5',
    },
    {
      source: 'imdb:Wolfmax4k',
      matchedExactImdbEpisode: true,
      title: 'Torrentio 4k — War of the Worlds (La guerra de los mundos) (2025) [4k 2160p][Esp] | 👤 3 💾 13.35 GB ⚙️ Wolfmax4k | 🇪🇸 | 🔊🌐 🇪🇸 🇬🇧 | 💬🌐 🇪🇸 🇬🇧',
      seeders: 3,
      sizeBytes: 13.35e9,
      infoHash: 'f181b355bd1fe2cbf8f01e7583e51f5083265af2',
    },
    {
      source: 'peerflix:Wolfmax4k',
      matchedExactImdbEpisode: true,
      title:
        'Peerflix 1080p — War of the Worlds (La guerra de los mundos) (2025) [Bluray]][Esp] | War of the Worlds (La guerra de los mundos) (2025) [Bluray]][Esp].avi | 🇪🇸 | 👤 22 💾 1.10 GB 🌐 Wolfmax4k | 🔊🌐 🇪🇸',
      seeders: 22,
      sizeBytes: 1.1e9,
      infoHash: 'ae4fd2db160e474575143a805ab767c1d8da0721',
    },
    {
      source: 'torrentsdb:1337x',
      matchedExactImdbEpisode: true,
      title:
        'TorrentsDB 2160p — War.of.the.Worlds.2025.2160p.MULTI.WEB-DL.SDR.H265-AOC | 👤 67 💾 14.90 GB ⚙️ 1337x | 🔊🌐 🇬🇧 🇩🇪 🇪🇸 🇫🇷 🇮🇹 🇵🇱 🇵🇹 🇹🇷 | 💬🌐 🇰🇷 🇯🇵 🇨🇳 🇪🇸 🇬🇧',
      seeders: 67,
      sizeBytes: 14.9e9,
      infoHash: 'da78b14b1df21883eda2569df0b091a51358c8b0',
    },
    {
      source: 'peerflix:Zonapelis',
      matchedExactImdbEpisode: true,
      title: 'Peerflix 1080p — War of the Worlds (2025) WEB-DL 1080p Castellano 5.1 | 🇪🇸 🇬🇧 | 👤 7 💾 4.34 GB 🌐 Zonapelis | 🔊🌐 🇪🇸 🇬🇧 | 💬🌐 🇪🇸 🇬🇧',
      seeders: 7,
      sizeBytes: 4.34e9,
      infoHash: '5e201286feb2c58b792a61cfd950b8359d4efdef',
    },
  ];
  const wotwRanked = scoreAndFilterCandidates(wotwCandidates, {
    isAnime: false,
    mediaType: 'movie',
    acceptedTitles: wotwTitles,
    year: 2025,
    preferences: { regular: { audioPrimary: 'es-ES', audioSecondary: 'none', videoQuality: 'best' } },
  });
  const hashes = wotwRanked.map((c) => c.infoHash);
  assert.equal(hashes.includes('2bce90fe952f06c5e020a42257dc9a5e9b7396e8'), false, 'War Of The Worlds Revival debe quedar bloqueada');
  assert.equal(hashes.includes('75c87235d35153caa8c0b2965e75da2fbe3ebe38'), false, 'La Guerra De Los Mundos 3X7X8 (serie TV) debe quedar bloqueada');
  assert.equal(hashes.includes('a9b4350d27a7f12fd1a94842b4944648e8d7fe0b'), false, 'Arthur y La Guerra de los Mundos debe quedar bloqueada');
  assert.equal(hashes.includes('eefe891b198d4783a25b9fbcb3a9eca56c4d6cd5'), false, 'Arthur III debe quedar bloqueada');
  assert.equal(wotwRanked[0].infoHash, 'f181b355bd1fe2cbf8f01e7583e51f5083265af2', 'Wolfmax4k 4K (2025) debe superar al mega-MULTI sin verificar y al remake sin año');
  assert.ok(
    hashes.indexOf('5e201286feb2c58b792a61cfd950b8359d4efdef') < hashes.indexOf('da78b14b1df21883eda2569df0b091a51358c8b0'),
    'Zonapelis Castellano (2025) debe priorizarse sobre un mega-MULTI internacional (AOC) sin etiqueta Castellano'
  );
  assert.ok(
    hashes.indexOf('ae4fd2db160e474575143a805ab767c1d8da0721') < hashes.indexOf('da78b14b1df21883eda2569df0b091a51358c8b0'),
    'Wolfmax4k (2025) verificado Castellano debe priorizarse sobre un mega-MULTI internacional (AOC) sin etiqueta Castellano'
  );
});

test('v1.9.10 (Jujutsu Kaisen completo): mapeo TMDB 1 temporada -> Cinemeta T1/T2/T3 y S00, bloqueo de arco S3 en T1 y películas en S00, y límite de concurrencia en packs', async () => {
  // 1. Mapa Cinemeta real de Jujutsu Kaisen (S0 + S1:24 + S2:23 + S3:12 + S4:1 placeholder sin emitir)
  const cmVideos = [
    { season: 0, episode: 1, released: '2021-01-08', name: "New Year's Special" },
    { season: 0, episode: 2, released: '2021-12-23', name: 'Jujutsu Kaisen 0' },
    { season: 0, episode: 3, released: '2023-08-10', name: 'Pillow Talk (1)' },
    { season: 0, episode: 4, released: '2023-08-17', name: 'Pillow Talk (2)' },
    { season: 0, episode: 6, released: '2025-11-06', name: 'JUJUTSU KAISEN: Execution' },
    { season: 0, episode: 7, released: '2025-05-29', name: 'Jujutsu Kaisen: Hidden Inventory / Premature Death - The Movie' },
    { season: 0, episode: 8, released: '2026-02-19', name: 'The Culling Game Special Episode' },
  ];
  const allTmdbEps = [];
  for (let i = 1; i <= 24; i++) {
    const d = new Date(Date.UTC(2020, 9, 3) + (i - 1) * 7 * 86400_000).toISOString().slice(0, 10);
    cmVideos.push({ season: 1, episode: i, released: d, name: `S1 Ep ${i}` });
    allTmdbEps.push({ season_number: 1, episode_number: i, abs_number: i, air_date: d, title: `Ep ${i}` });
  }
  for (let i = 1; i <= 23; i++) {
    const d = new Date(Date.UTC(2023, 6, 6) + (i - 1) * 7 * 86400_000).toISOString().slice(0, 10);
    cmVideos.push({ season: 2, episode: i, released: d, name: `S2 Ep ${i}` });
    allTmdbEps.push({ season_number: 1, episode_number: 24 + i, abs_number: 24 + i, air_date: d, title: `Ep ${24 + i}` });
  }
  for (let i = 1; i <= 12; i++) {
    const d = new Date(Date.UTC(2026, 0, 9) + (i - 1) * 7 * 86400_000).toISOString().slice(0, 10);
    cmVideos.push({ season: 3, episode: i, released: d, name: `S3 Ep ${i}` });
    allTmdbEps.push({ season_number: 1, episode_number: 47 + i, abs_number: 47 + i, air_date: d, title: `Ep ${47 + i}` });
  }
  cmVideos.push({ season: 4, episode: 1, released: '', name: 'Episode 1' });

  // 1a. Mapeo con Cinemeta: T1 (1..24), T2 (25..47 -> 2:1..23), T3 (48..59 -> 3:1..12)
  const c1 = resolveBroadcastEpisodeCoords(allTmdbEps[3], allTmdbEps, cmVideos, { isAnime: true });
  assert.deepEqual({ s: c1.imdbSeason, e: c1.imdbEpisode, tot: c1.effectiveTotalSeasons, rem: c1.remapped }, { s: 1, e: 4, tot: 3, rem: false });

  const c25 = resolveBroadcastEpisodeCoords(allTmdbEps[24], allTmdbEps, cmVideos, { isAnime: true });
  assert.deepEqual({ s: c25.imdbSeason, e: c25.imdbEpisode, tot: c25.effectiveTotalSeasons, rem: c25.remapped }, { s: 2, e: 1, tot: 3, rem: true });

  const c47 = resolveBroadcastEpisodeCoords(allTmdbEps[46], allTmdbEps, cmVideos, { isAnime: true });
  assert.deepEqual({ s: c47.imdbSeason, e: c47.imdbEpisode, tot: c47.effectiveTotalSeasons, rem: c47.remapped }, { s: 2, e: 23, tot: 3, rem: true });

  const c48 = resolveBroadcastEpisodeCoords(allTmdbEps[47], allTmdbEps, cmVideos, { isAnime: true });
  assert.deepEqual({ s: c48.imdbSeason, e: c48.imdbEpisode, tot: c48.effectiveTotalSeasons, rem: c48.remapped }, { s: 3, e: 1, tot: 3, rem: true });

  const c59 = resolveBroadcastEpisodeCoords(allTmdbEps[58], allTmdbEps, cmVideos, { isAnime: true });
  assert.deepEqual({ s: c59.imdbSeason, e: c59.imdbEpisode, tot: c59.effectiveTotalSeasons, rem: c59.remapped }, { s: 3, e: 12, tot: 3, rem: true });

  // 1b. Respaldo offline por saltos de fecha >= 120 días sin Cinemeta
  const off25 = resolveBroadcastEpisodeCoords(allTmdbEps[24], allTmdbEps, [], { isAnime: true });
  assert.deepEqual({ s: off25.imdbSeason, e: off25.imdbEpisode, tot: off25.effectiveTotalSeasons }, { s: 2, e: 1, tot: 3 });
  const off59 = resolveBroadcastEpisodeCoords(allTmdbEps[58], allTmdbEps, [], { isAnime: true });
  assert.deepEqual({ s: off59.imdbSeason, e: off59.imdbEpisode, tot: off59.effectiveTotalSeasons }, { s: 3, e: 12, tot: 3 });

  // 1c. Temporada 0: bloquear colisiones con películas y remapear S00E10 -> 0:8
  const s0e1 = resolveBroadcastEpisodeCoords(
    { season_number: 0, episode_number: 1, air_date: '2021-01-09', title: 'Especial de año nuevo' },
    allTmdbEps,
    cmVideos,
    { isAnime: true }
  );
  assert.equal(s0e1.allowImdbLookup, true);
  assert.equal(s0e1.imdbEpisode, 1);

  const s0e2 = resolveBroadcastEpisodeCoords(
    { season_number: 0, episode_number: 2, air_date: '2023-07-01', title: 'Movie & Season 2 Pre-Broadcast Special' },
    allTmdbEps,
    cmVideos,
    { isAnime: true }
  );
  assert.equal(s0e2.allowImdbLookup, false, 'S00E02 Pre-Broadcast Special no debe consultar 0:2 (Película JJK 0 en Cinemeta)');

  const s0e7 = resolveBroadcastEpisodeCoords(
    { season_number: 0, episode_number: 7, air_date: '2024-03-20', title: 'Gokumonkyō Saikoro Talk 2' },
    allTmdbEps,
    cmVideos,
    { isAnime: true }
  );
  assert.equal(s0e7.allowImdbLookup, false, 'S00E07 Saikoro Talk 2 no debe consultar 0:7 (Película Hidden Inventory)');

  const s0e10 = resolveBroadcastEpisodeCoords(
    { season_number: 0, episode_number: 10, air_date: '2026-02-20', title: 'JUJUTSU KAISEN The Culling Game Special Episode' },
    allTmdbEps,
    cmVideos,
    { isAnime: true }
  );
  assert.equal(s0e10.allowImdbLookup, true);
  assert.equal(s0e10.imdbEpisode, 8);
  assert.equal(s0e10.remapped, true);

  // 2. Scorer: S01E04 debe rechazar "Shimetsu Kaiyuu - Zenpen - 04" (incluso con totalRegularSeasons=1)
  const jjkTitles = ['Jujutsu Kaisen', 'JUJUTSU KAISEN', 'Sorcery Fight', 'JJK'];
  const s1e4Scored = scoreAndFilterCandidates(
    [
      {
        source: 'nyaa.si',
        title: '[Erai-raws] Jujutsu Kaisen: Shimetsu Kaiyuu - Zenpen - 04 [1080p CR WEB-DL AVC AAC][MultiSub][1C6CDF27]',
        seeders: 150,
        sizeBytes: 1.6e9,
        infoHash: 'b6ffc3946738bfc3c890676e53e07212b45831df',
      },
      {
        source: 'nyaa.si',
        title: '[Judas] Jujutsu Kaisen (Season 1) [1080p][HEVC x265 10bit][Multi-Subs] (Batch)',
        seeders: 340,
        sizeBytes: 8.5e9,
        infoHash: 'd7ab19032670b9de22e83df9cb26358cb4005df2',
      },
    ],
    {
      isAnime: true,
      mediaType: 'tv',
      acceptedTitles: jjkTitles,
      year: 2020,
      seasonNumber: 1,
      episodeNumber: 4,
      absNumber: 4,
      totalRegularSeasons: 1,
      episodeYear: 2020,
    }
  );
  assert.deepEqual(
    s1e4Scored.map((c) => c.infoHash),
    ['d7ab19032670b9de22e83df9cb26358cb4005df2'],
    'S01E04 jamás debe aceptar Shimetsu Kaiyuu - Zenpen - 04 (Temporada 3)'
  );

  // 3. Scorer: S02E01 (abs=25) rechaza Season 1 Batch y acepta S02 / (2023) - 01 / (25-47)
  const s2e1Scored = scoreAndFilterCandidates(
    [
      {
        source: 'nyaa.si',
        title: '[Judas] Jujutsu Kaisen (Season 1) [1080p][HEVC x265 10bit][Multi-Subs] (Batch)',
        seeders: 340,
        sizeBytes: 8.5e9,
        infoHash: 'd7ab19032670b9de22e83df9cb26358cb4005df2',
      },
      {
        source: 'nyaa.si',
        title: '[CameEsp] Jujutsu Kaisen (2023) - 01 [1080p][ESP-ENG][mkv]',
        seeders: 40,
        sizeBytes: 1.4e9,
        infoHash: '1111111111111111111111111111111111111111',
      },
      {
        source: 'imdb:NyaaSi',
        matchedExactImdbEpisode: true,
        title: 'Torrentio 1080p — [Judas] Jujutsu Kaisen (Season 2) [1080p][HEVC x265 10bit][Multi-Subs] | [Judas] Jujutsu Kaisen - S02E01.mkv | 👤 210 💾 450 MB ⚙️ NyaaSi | Multi Subs',
        seeders: 210,
        sizeBytes: 450e6,
        infoHash: '2222222222222222222222222222222222222222',
      },
    ],
    {
      isAnime: true,
      mediaType: 'tv',
      acceptedTitles: jjkTitles,
      year: 2020,
      seasonNumber: 2,
      episodeNumber: 1,
      absNumber: 25,
      totalRegularSeasons: 3,
      episodeYear: 2023,
    }
  );
  assert.equal(s2e1Scored.some((c) => c.infoHash === 'd7ab19032670b9de22e83df9cb26358cb4005df2'), false, 'Season 1 Batch bloqueado en T2');
  assert.equal(s2e1Scored.length, 2, 'T2 acepta Season 2 y (2023) - 01');

  // 4. Scorer: S03E05 (abs=52) rechaza Season 1 Batch y acepta Shimetsu Kaiyuu 05 de Meteor + Season 3
  const s3e5Scored = scoreAndFilterCandidates(
    [
      {
        source: 'nyaa.si',
        title: '[Judas] Jujutsu Kaisen (Season 1) [1080p][HEVC x265 10bit][Multi-Subs] (Batch)',
        seeders: 340,
        sizeBytes: 8.5e9,
        infoHash: 'd7ab19032670b9de22e83df9cb26358cb4005df2',
      },
      {
        source: 'meteor:Erai-raws',
        matchedExactImdbEpisode: true,
        title: 'Meteor — [Erai-raws] Jujutsu Kaisen - Shimetsu Kaiyuu - Zenpen - 05 [1080p CR WEB-DL AVC AAC][MultiSub].mkv | 🔊🌐 🇯🇵 | 💬🌐 🇪🇸 🇲🇽 🇬🇧',
        seeders: 317,
        sizeBytes: 1.4e9,
        infoHash: '3333333333333333333333333333333333333333',
      },
    ],
    {
      isAnime: true,
      mediaType: 'tv',
      acceptedTitles: jjkTitles,
      year: 2020,
      seasonNumber: 3,
      episodeNumber: 5,
      absNumber: 52,
      totalRegularSeasons: 3,
      episodeYear: 2026,
    }
  );
  assert.deepEqual(s3e5Scored.map((c) => c.infoHash), ['3333333333333333333333333333333333333333']);

  // 5. Scorer Temporada 0: bloquear películas cinematográficas y S02SP1 en S00E10, permitir S3 - 07.5
  const s0Scored = scoreAndFilterCandidates(
    [
      {
        source: 'meteor:Judas',
        matchedExactImdbEpisode: true,
        title: 'Meteor — [Judas] Jujutsu Kaisen - Movie 01 - Jujutsu Kaisen 0 [BD 1080p][HEVC x265 10bit][Dual-Audio][Multi-Subs].mkv | 🔊🌐 🇯🇵 | 💬🌐 🇪🇸',
        seeders: 208,
        sizeBytes: 1.6e9,
        infoHash: '4444444444444444444444444444444444444444',
      },
      {
        source: 'nyaa.si',
        title: 'Jujutsu Kaisen S02SP1 1080p B-GLOBAL WEB-DL AAC2.0 H.264-Satoru (Specials 1) (Multi-Subs)',
        seeders: 4,
        sizeBytes: 500e6,
        infoHash: '5555555555555555555555555555555555555555',
      },
      {
        source: 'meteor:NanakoRaws',
        matchedExactImdbEpisode: true,
        title: 'Meteor — [NanakoRaws] Jujutsu Kaisen S3 - 07.5 (TBS TV 1080p HEVC AAC).mkv | 🔊🌐 🇯🇵 | 💬🌐 🇪🇸',
        seeders: 12,
        sizeBytes: 700e6,
        infoHash: '6666666666666666666666666666666666666666',
      },
    ],
    {
      isAnime: true,
      mediaType: 'tv',
      acceptedTitles: jjkTitles,
      year: 2020,
      seasonNumber: 0,
      episodeNumber: 8,
      absNumber: null,
      totalRegularSeasons: 3,
      episodeTitle: 'JUJUTSU KAISEN The Culling Game Special Episode',
      episodeYear: 2026,
    }
  );
  assert.deepEqual(
    s0Scored.map((c) => c.infoHash),
    ['6666666666666666666666666666666666666666'],
    'S00E10 debe rechazar Movie 0 y S02SP1 y aceptar el especial S3 - 07.5'
  );

  // 6. selectEpisodeFileFromTorrent: seleccionar - 05 en pack de arco S3 sin confundirlo con pack S01
  const s3PackFiles = [
    { index: 0, name: '[Erai-raws] Jujutsu Kaisen: Shimetsu Kaiyuu - Zenpen - 04 [1080p].mkv', size: 1.4e9 },
    { index: 1, name: '[Erai-raws] Jujutsu Kaisen: Shimetsu Kaiyuu - Zenpen - 05 [1080p].mkv', size: 1.4e9 },
  ];
  const pickedS3 = selectEpisodeFileFromTorrent(s3PackFiles, {
    seasonNumber: 3,
    episodeNumber: 5,
    absNumber: 52,
    isAnime: true,
    episodeYear: 2026,
  });
  assert.equal(pickedS3?.index, 1);

  const s1PackFiles = [
    { index: 0, name: '[Judas] Jujutsu Kaisen - S01E04.mkv', size: 400e6 },
    { index: 1, name: '[Judas] Jujutsu Kaisen - S01E05.mkv', size: 400e6 },
  ];
  const wrongPick = selectEpisodeFileFromTorrent(s1PackFiles, {
    seasonNumber: 3,
    episodeNumber: 5,
    absNumber: 52,
    isAnime: true,
    episodeYear: 2026,
  });
  assert.equal(wrongPick, null, 'Un pack explícito de S01 jamás debe seleccionarse al pedir S03E05');
});

test('v1.9.16: sistema multi-tema extensible (Netflix 1:1 por defecto, Crunchyroll 1:1, Jellyfin original, selector en Ajustes y Ajustes SebiTV solo admin)', async () => {
  // 1. Verificar archivos CSS/JS locales de Crunchyroll + Netflix + Jellyfin y selector multi-tema
  const crThemeCss = fs.readFileSync(new URL('../jellyfin-web/crunchyroll-theme.css', import.meta.url), 'utf8');
  const nfThemeCss = fs.readFileSync(new URL('../jellyfin-web/netflix-theme.css', import.meta.url), 'utf8');
  const uiCss = fs.readFileSync(new URL('../jellyfin-web/sebitv-ui.css', import.meta.url), 'utf8');
  const uiJs = fs.readFileSync(new URL('../jellyfin-web/sebitv-ui.js', import.meta.url), 'utf8');
  const entrySh = fs.readFileSync(new URL('../docker/jellyfin-entrypoint.sh', import.meta.url), 'utf8');

  assert.match(crThemeCss, /--cr-bg:\s*#000000;/);
  assert.match(crThemeCss, /--cr-orange:\s*#f47521;/);
  assert.match(crThemeCss, /--cr-surface-2:\s*#23252b;/);
  assert.match(crThemeCss, /--cr-teal:\s*#2abdbb;/);
  assert.match(crThemeCss, /sebitv-cr-home-active #indexPage \.homeSectionsContainer/);
  assert.match(nfThemeCss, /--nf-bg:\s*#141414;/);
  assert.match(nfThemeCss, /--nf-red:\s*#e50914;/);
  assert.match(nfThemeCss, /--sebitv-nf-wordmark:/);
  assert.match(nfThemeCss, /sebitv-nf-home-active #indexPage \.homeSectionsContainer/);
  assert.match(uiCss, /html\[data-sebitv-theme="crunchyroll"\]/);
  assert.match(uiCss, /html\[data-sebitv-theme="jellyfin"\]/);
  assert.match(uiCss, /\.sebitv-cr-navbar\s*\{/);
  assert.match(uiCss, /\.sebitv-cr-hero\s*\{/);
  assert.match(uiCss, /\.sebitv-cr-poster-card\s*\{/);
  assert.match(uiCss, /\.sebitv-cr-hover-overlay\s*\{/);
  assert.match(uiCss, /\.sebitv-cr-spotlight\s*\{/);
  assert.match(uiCss, /\.sebitv-theme-grid\s*\{/);
  assert.match(uiCss, /\.sebitv-nf-navbar\s*\{/);
  assert.match(uiCss, /\.sebitv-nf-hero\s*\{/);
  assert.match(uiCss, /\.sebitv-nf-top10-card\s*\{/);
  assert.match(uiCss, /\.sebitv-nf-hover-portal\s*\{/);
  assert.match(uiCss, /\.sebitv-nf-cw-bar\s*\{/);
  assert.match(uiCss, /@keyframes nf-kenburns/);
  assert.match(uiCss, /@keyframes cr-pill-fill/);
  assert.match(uiCss, /\.sebitv-title-overlay\s*\{/);
  assert.match(uiCss, /\.sebitv-embedded-panel\s*\{/);
  assert.match(uiJs, /DEFAULT_UI_THEME\s*=\s*'netflix'/);
  assert.match(uiJs, /sebitv-cr-navbar/);
  assert.match(uiJs, /sebitv-theme-switcher/);
  assert.match(uiJs, /sebitv-nf-navbar/);
  assert.match(uiJs, /sebitv-nf-hover-portal/);
  assert.match(uiJs, /sebitv-title-overlay/);
  assert.match(uiJs, /sebitv-embedded-preferences/);
  assert.match(uiJs, /sebitv-embedded-pair/);
  assert.match(entrySh, /\/ui\/crunchyroll-theme\.css/);
  assert.match(entrySh, /\/ui\/netflix-theme\.css/);
  assert.match(entrySh, /var theme = 'netflix';/);
  assert.match(entrySh, /insertAdjacentElement\('afterend'/);

  // 2. Verificar renderizado condicional estricto en cliente: para usuarios NO admin jamás existen nodos admin en el DOM (ni display:none ni hidden)
  const createMockNode = (tag = 'div', attrs = {}) => {
    const node = {
      tagName: tag.toUpperCase(),
      id: attrs.id || '',
      className: attrs.className || '',
      attrs: { ...attrs },
      style: {},
      children: [],
      parentNode: null,
      textContent: '',
      _html: '',
      setAttribute(k, v) {
        this.attrs[k] = String(v);
        if (k === 'id') this.id = String(v);
      },
      getAttribute(k) {
        return this.attrs[k] ?? null;
      },
      removeAttribute(k) {
        delete this.attrs[k];
      },
      addEventListener() {},
      cloneNode() {
        const clone = createMockNode(this.tagName, { ...this.attrs });
        clone.children = [
          createMockNode('svg', {}),
          createMockNode('span', { className: 'MuiListItemText-primary' }),
        ];
        return clone;
      },
      appendChild(child) {
        child.parentNode = this;
        this.children.push(child);
        return child;
      },
      insertAdjacentElement(pos, sibling) {
        if (!this.parentNode) return sibling;
        const arr = this.parentNode.children;
        const idx = arr.indexOf(this);
        sibling.parentNode = this.parentNode;
        if (pos === 'afterend' && idx >= 0) arr.splice(idx + 1, 0, sibling);
        else arr.push(sibling);
        return sibling;
      },
      insertAdjacentHTML() {},
      remove() {
        if (!this.parentNode) return;
        const idx = this.parentNode.children.indexOf(this);
        if (idx >= 0) this.parentNode.children.splice(idx, 1);
        this.parentNode = null;
      },
      querySelector(sel) {
        return this.querySelectorAll(sel)[0] || null;
      },
      querySelectorAll(sel) {
        const out = [];
        const walk = (n) => {
          for (const c of n.children || []) {
            const matchId = sel.startsWith('#') && c.id === sel.slice(1);
            const matchAdmin = sel.includes('[data-sebitv-admin-only="1"]') && c.attrs['data-sebitv-admin-only'] === '1';
            const matchPrefs = sel.includes('mypreferencesmenu') && c.attrs.href === '#/mypreferencesmenu';
            const matchSpan = sel === '.MuiListItemText-primary' && c.attrs.className === 'MuiListItemText-primary';
            if (matchId || matchAdmin || matchPrefs || matchSpan) out.push(c);
            walk(c);
          }
        };
        walk(this);
        return out;
      },
    };
    return node;
  };

  const menuList = createMockNode('ul', { role: 'menu' });
  const prefsAnchor = createMockNode('a', { href: '#/mypreferencesmenu' });
  menuList.appendChild(prefsAnchor);

  const mockWin = { location: { hash: '#/home', port: '8096', protocol: 'http:', hostname: 'localhost' }, addEventListener() {} };
  const mockDoc = {
    readyState: 'loading',
    addEventListener() {},
    getElementById: () => null,
    querySelector: () => null,
    querySelectorAll: (sel) => {
      if (sel.includes('MuiMenu-list')) return [menuList];
      if (sel.includes('[data-sebitv-admin-only="1"]')) return menuList.querySelectorAll('[data-sebitv-admin-only="1"]');
      return [];
    },
    createElement: (tag) => createMockNode(tag),
  };

  runInNewContext(
    uiJs.replace(
      /\}\)\(\);\s*$/,
      'window.__nfTest = { state, injectProfileMenuOption, purgeAdminOnlyDomNodes, reportBadgeHtml }; })();'
    ),
    {
      window: mockWin,
      document: mockDoc,
      CSS: { supports: () => false },
      ResizeObserver: class {},
      MutationObserver: class {},
      XMLHttpRequest: class {},
      localStorage: { getItem: () => null },
      setInterval() {},
      clearInterval() {},
      setTimeout() {},
    }
  );

  // Caso A: Usuario normal (NO admin) -> ZERO entradas SebiTV ni admin en el menú de perfil y reportBadgeHtml vacío
  mockWin.__nfTest.state.isJellyfinAdmin = false;
  mockWin.__nfTest.state.pendingReports = 5;
  mockWin.__nfTest.injectProfileMenuOption();
  assert.equal(menuList.querySelector('#sebitv-profile-menu-item'), null, 'No debe existir un menú duplicado de Catálogo SebiTV');
  assert.equal(menuList.querySelector('#sebitv-profile-prefs-item'), null, 'Preferencias vive dentro de Ajustes generales');
  assert.equal(menuList.querySelector('#sebitv-profile-pair-item'), null, 'Vincular App vive dentro de Cuenta / Perfil');
  assert.equal(menuList.querySelector('#sebitv-profile-admin-settings'), null, 'Ajustes SebiTV jamás se renderiza para no administradores');
  assert.equal(
    menuList.querySelectorAll('[data-sebitv-admin-only="1"]').length,
    0,
    'Para usuarios no administradores no debe renderizarse ningún nodo admin en el DOM'
  );
  assert.equal(mockWin.__nfTest.reportBadgeHtml(), '', 'reportBadgeHtml debe devolver vacío para no administradores');

  // Caso B: Usuario administrador -> aparece ÚNICAMENTE la entrada "Ajustes SebiTV" y al dejar de ser admin se purga físicamente del DOM
  mockWin.__nfTest.state.isJellyfinAdmin = true;
  mockWin.__nfTest.injectProfileMenuOption();
  const adminSettingsItem = menuList.querySelector('#sebitv-profile-admin-settings');
  assert.ok(adminSettingsItem !== null, 'El administrador debe ver la entrada exclusiva Ajustes SebiTV');
  assert.equal(adminSettingsItem.querySelector('.MuiListItemText-primary')?.textContent, 'Ajustes SebiTV');
  assert.equal(menuList.querySelectorAll('[data-sebitv-admin-only="1"]').length, 1);
  assert.match(mockWin.__nfTest.reportBadgeHtml(), /data-sebitv-admin-only="1"/);

  mockWin.__nfTest.state.isJellyfinAdmin = false;
  mockWin.__nfTest.injectProfileMenuOption();
  assert.equal(menuList.querySelector('#sebitv-profile-admin-settings'), null);
  assert.equal(
    menuList.querySelectorAll('[data-sebitv-admin-only="1"]').length,
    0,
    'Al perder permisos de admin todos los nodos admin deben eliminarse físicamente del DOM'
  );

  // 3. Verificar servidor: /ui/netflix-theme.css y /api/netflix-home (con Resume, Vistos, Favoritos, Descargas y Mi lista)
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'sebitv-nf-'));
  const prevEnv = {
    DATA_DIR: process.env.DATA_DIR,
    MEDIA_ROOT: process.env.MEDIA_ROOT,
    DOWNLOADS_ROOT: process.env.DOWNLOADS_ROOT,
    JELLYFIN_URL: process.env.JELLYFIN_URL,
    TMDB_API_KEY: process.env.TMDB_API_KEY,
  };
  const uid = 'a'.repeat(32);
  const mockJf = http.createServer((req, res) => {
    const u = new URL(req.url, 'http://127.0.0.1');
    res.writeHead(200, { 'Content-Type': 'application/json' });
    if (u.pathname === '/System/Info/Public') {
      res.end(JSON.stringify({ Id: 'srv1', ServerName: 'SebiTV', Version: '12.4.0' }));
      return;
    }
    if (u.pathname === '/Users/Me' || u.pathname === `/Users/${uid}`) {
      res.end(JSON.stringify({ Id: uid, Name: 'Eva', Policy: { IsAdministrator: false, IsDisabled: false } }));
      return;
    }
    if (u.pathname === `/Users/${uid}/Items/Resume`) {
      res.end(
        JSON.stringify({
          Items: [
            {
              Id: 'jf-ep-1',
              Name: 'Episodio 1',
              SeriesName: 'Dark',
              Type: 'Episode',
              ParentIndexNumber: 1,
              IndexNumber: 1,
              RunTimeTicks: 30_000_000_000,
              UserData: { PlaybackPositionTicks: 15_000_000_000 },
              ProviderIds: { Tmdb: '70523' },
            },
          ],
        })
      );
      return;
    }
    if (u.pathname === `/Users/${uid}/Items`) {
      const filter = u.searchParams.get('Filters');
      if (filter === 'IsPlayed') {
        res.end(JSON.stringify({ Items: [{ Id: 'jf-mov-1', Name: 'Origen', Type: 'Movie', ProductionYear: 2010, ProviderIds: { Tmdb: '27205' } }] }));
        return;
      }
      if (filter === 'IsFavorite') {
        res.end(JSON.stringify({ Items: [{ Id: 'jf-mov-2', Name: 'Interstellar', Type: 'Movie', ProductionYear: 2014, ProviderIds: { Tmdb: '157336' } }] }));
        return;
      }
    }
    res.end(JSON.stringify({ Items: [] }));
  });
  await new Promise((r) => mockJf.listen(0, '127.0.0.1', r));
  const jfPort = mockJf.address().port;

  process.env.DATA_DIR = path.join(tmpDir, 'config');
  process.env.MEDIA_ROOT = path.join(tmpDir, 'library');
  process.env.DOWNLOADS_ROOT = path.join(tmpDir, 'downloads');
  process.env.JELLYFIN_URL = `http://127.0.0.1:${jfPort}`;
  process.env.TMDB_API_KEY = '';

  const app = createSebiApp();
  await new Promise((r) => app.server.listen(0, '127.0.0.1', r));
  const baseUrl = `http://127.0.0.1:${app.server.address().port}`;
  try {
    const cssRes = await fetch(`${baseUrl}/ui/netflix-theme.css`);
    assert.equal(cssRes.status, 200);
    assert.match(cssRes.headers.get('content-type') || '', /text\/css/);
    assert.match(cssRes.headers.get('cache-control') || '', /no-store/);
    const cssBody = await cssRes.text();
    assert.match(cssBody, /--nf-red:\s*#e50914;/);

    const crCssRes = await fetch(`${baseUrl}/ui/crunchyroll-theme.css`);
    assert.equal(crCssRes.status, 200);
    assert.match(crCssRes.headers.get('content-type') || '', /text\/css/);
    assert.match(crCssRes.headers.get('cache-control') || '', /no-store/);
    const crCssBody = await crCssRes.text();
    assert.match(crCssBody, /--cr-orange:\s*#f47521;/);

    // Verificar preferencias multi-tema: por defecto 'netflix', persistencia en 'crunchyroll' y 'jellyfin', rechazo de valores inválidos
    const prefDefaultRes = await fetch(`${baseUrl}/api/preferences`, {
      headers: { 'X-Jellyfin-Token': 'tok-eva', 'X-Jellyfin-User': uid },
    });
    assert.equal(prefDefaultRes.status, 200);
    const prefDefault = await prefDefaultRes.json();
    assert.equal(prefDefault.preferences.uiTheme, 'netflix', 'El tema por defecto debe ser netflix');
    assert.deepEqual(
      prefDefault.uiThemeOptions.themes.map((t) => t.id),
      ['netflix', 'crunchyroll', 'jellyfin']
    );

    const saveCrRes = await fetch(`${baseUrl}/api/preferences`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', 'X-Jellyfin-Token': 'tok-eva', 'X-Jellyfin-User': uid },
      body: JSON.stringify({ uiTheme: 'crunchyroll' }),
    });
    assert.equal(saveCrRes.status, 200);
    assert.equal((await saveCrRes.json()).preferences.uiTheme, 'crunchyroll');

    const saveJfRes = await fetch(`${baseUrl}/api/preferences`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', 'X-Jellyfin-Token': 'tok-eva', 'X-Jellyfin-User': uid },
      body: JSON.stringify({ uiTheme: 'jellyfin' }),
    });
    assert.equal(saveJfRes.status, 200);
    assert.equal((await saveJfRes.json()).preferences.uiTheme, 'jellyfin');

    const saveInvalidRes = await fetch(`${baseUrl}/api/preferences`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', 'X-Jellyfin-Token': 'tok-eva', 'X-Jellyfin-User': uid },
      body: JSON.stringify({ uiTheme: 'desconocido' }),
    });
    assert.equal(saveInvalidRes.status, 200);
    assert.equal((await saveInvalidRes.json()).preferences.uiTheme, 'jellyfin', 'Un tema no válido debe mantener el actual');

    const nfRes = await fetch(`${baseUrl}/api/netflix-home`, {
      headers: { 'X-Jellyfin-Token': 'tok-eva', 'X-Jellyfin-User': uid },
    });
    assert.equal(nfRes.status, 200);
    const nf = await nfRes.json();
    assert.equal(nf.userName, 'Eva');
    assert.equal(nf.continueWatching.length, 1);
    assert.equal(nf.continueWatching[0].title, 'Dark');
    assert.equal(nf.continueWatching[0].progressPct, 50);
    assert.equal(nf.recentlyWatched.length, 1);
    assert.equal(nf.recentlyWatched[0].title, 'Origen');
    assert.equal(nf.myList.length, 1);
    assert.equal(nf.myList[0].title, 'Interstellar');
    assert.ok(nf.categoryHeroes && 'movies' in nf.categoryHeroes && 'series' in nf.categoryHeroes && 'anime' in nf.categoryHeroes);
    assert.ok(Array.isArray(nf.genres) && nf.genres.length >= 10);
  } finally {
    await new Promise((r) => app.server.close(r));
    await new Promise((r) => mockJf.close(r));
    app.db.close();
    for (const [k, v] of Object.entries(prevEnv)) {
      if (v === undefined) delete process.env[k];
      else process.env[k] = v;
    }
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

test('v1.9.17: bloquea releases franceses MULTi (Darki / FRiTCHi571 / 🇫🇷 sin 🇪🇸) como MultiSub y sufijos TorrentsDB "| 📅 S01E06" en Season 3', () => {
  // 1. FRiTCHi571 y Darki MULTi (solo JP+FR) jamás deben marcarse como MultiSub/Sub Español
  const fritchi = inspectReleaseLanguages(
    'Meteor — Jujutsu.Kaisen.S01.MULTi.1080p.WEB.x264-FRiTCHi571 | Jujutsu.Kaisen.S01E13.MULTi.1080p.WEB.x264-FRiTCHi571.mkv | 📺 1080p webdl h264'
  );
  assert.equal(fritchi.hasMultiSub, false, 'FRiTCHi571 francés MULTi no es MultiSub español');
  assert.equal(fritchi.hasSpanishSub, false);

  const darki = inspectReleaseLanguages(
    'Torrentio 1080p — Jujutsu Kaisen - S01 MULTi [BD 1080p Opus] (Darki) | Jujutsu Kaisen - S01E06 MULTi [BD 1080p Opus] (Darki).mkv | 👤 72 💾 2.36 GB ⚙️ NyaaSi | 🇫🇷 / 🇯🇵'
  );
  assert.equal(darki.hasMultiSub, false, 'Darki francés MULTi no es MultiSub español');
  assert.equal(darki.hasSpanishSub, false);

  // Pero DSNP Multi-Audio real con 🇪🇸 verificado por Meteor (Tsundere-Raws S02 DSNP) SÍ debe conservarse
  const dsnpMulti = inspectReleaseLanguages(
    'Torrentio 1080p — JUJUTSU KAISEN S02 MULTi 1080p DSNP WEB-DL AAC2.0 H.264-Tsundere-Raws | 🔊🌐 🇫🇷 🇬🇧 🇩🇪 🇲🇽 🇪🇸 🇮🇹 🇧🇷 🇯🇵 | 💬🌐 🇫🇷 🇬🇧 🇩🇪 🇲🇽 🇪🇸 🇮🇹 🇧🇷'
  );
  assert.equal(dsnpMulti.hasExplicitCastellano, true);
  assert.equal(dsnpMulti.hasSpanishSub, true);

  // 2. TorrentsDB "[Anime Time] Jujutsu Kaisen - Season 3 ... | 📅 S01E06" debe detectarse como Season 3 y rechazarse en S01E06
  const scored = scoreAndFilterCandidates(
    [
      {
        source: 'torrentsdb:nyaa',
        matchedExactImdbEpisode: true,
        title:
          'TorrentsDB 1080p — [Anime Time] Jujutsu Kaisen - Season 3 [1080p][HEVC 10bit x265][AAC][Dual-Audio] [Multi Sub] [Batch] | 📅 S01E06 👤 114 💾 551.16 MB ⚙️ nyaa',
        seeders: 114,
        sizeBytes: 551e6,
        infoHash: 'aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa',
      },
      {
        source: 'meteor:FRiTCHi571',
        matchedExactImdbEpisode: true,
        title:
          'Meteor — Jujutsu.Kaisen.S01.MULTi.1080p.WEB.x264-FRiTCHi571 | Jujutsu.Kaisen.S01E06.MULTi.1080p.WEB.x264-FRiTCHi571.mkv | 📺 1080p webdl h264',
        seeders: 40,
        sizeBytes: 1.4e9,
        infoHash: 'bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb',
      },
      {
        source: 'imdb:NyaaSi',
        matchedExactImdbEpisode: true,
        title:
          'Torrentio 4k — [Dubs-Empire] Jujutsu Kaisen (2020) S01 v3 [2160p][B-Global][H.264][Multi-Dub][Multi-Sub][Frixy-Subs] | Jujutsu Kaisen (2020) S01E06.4k.h264.mkv | 👤 67 💾 1.26 GB ⚙️ NyaaSi | 🔊🌐 🇯🇵 🇬🇧 🇫🇷 🇩🇪 🇮🇳 🇮🇹 🇧🇷 🇲🇽 🇪🇸 | 💬🌐 🇬🇧 🇫🇷 🇩🇪 🇮🇹 🇲🇽 🇪🇸',
        seeders: 67,
        sizeBytes: 1.26e9,
        infoHash: 'cccccccccccccccccccccccccccccccccccccccc',
      },
    ],
    {
      isAnime: true,
      mediaType: 'tv',
      acceptedTitles: ['Jujutsu Kaisen', 'JUJUTSU KAISEN'],
      year: 2020,
      seasonNumber: 1,
      episodeNumber: 6,
      absNumber: 6,
      totalRegularSeasons: 3,
      episodeYear: 2020,
    }
  );
  assert.deepEqual(
    scored.map((c) => c.infoHash),
    ['cccccccccccccccccccccccccccccccccccccccc'],
    'En S01E06 deben descartarse tanto Season 3 (| 📅 S01E06) como FRiTCHi571 francés, dejando solo Dubs-Empire S01'
  );
});
