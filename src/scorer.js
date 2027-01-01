import { DEFAULT_PREFERENCES, inspectReleaseLanguages } from './preferences.js';

const VIDEO_EXT_RE = /\.(mkv|mp4|avi|webm|m4v|ts)$/i;
const CAM_RE =
  /\b(hdcam|camrip|cam|ts-screener|hdts|telesync|telecine|workprint|screener|audio[\s._-]*mic|mic[\s._-]*dub|line[\s._-]*audio)\b/i;
const RAW_DISC_RE = /\b(bdmv|bdiso|dvd5|dvd9)\b|\.iso(?:\b|\s|\||$)/i;
const ANIME_RAW_RE = /\b(\[raw\]|raw-raws|\braw\b)\b/i;

// Sagas/secuelas/spin-offs que NO deben confundirse entre sí (ej. Dragon Ball Z != DAIMA/Kai, MHA != Vigilantes)
const SEQUEL_TOKENS = [
  'daima',
  'super',
  'gt',
  'kai',
  'shippuden',
  'boruto',
  'brotherhood',
  'vigilante',
  'vigilantes',
  'illegals',
  'horizons',
  'journeys',
  'xyz',
  'z',
];

const POKEMON_SPINOFF_RE =
  /\b(sun[\s._-]*(?:&|and)[\s._-]*moon|diamond[\s._-]*(?:&|and)[\s._-]*pearl|black[\s._-]*(?:&|and)[\s._-]*white|advanced[\s._-]*(?:generation|battle|challenge)|best[\s._-]*wishes|master[\s._-]*journeys|ultimate[\s._-]*journeys|xy(?:\s|&|\b))\b/i;

function normalizeText(s = '') {
  return String(s || '')
    .replace(/\[[^\]]*\]/g, ' ') // Ignorar etiquetas entre corchetes como "[Z-A]" al comparar el título de la obra
    .normalize('NFD')
    .replace(/[\u0300-\u036f]/g, '')
    .replace(/['’]/g, '') // Unificar posesivos/contracciones ("Philosopher's" == "Philosophers", "You're" == "Youre")
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, ' ')
    .trim();
}

function pad2(n) {
  return String(n).padStart(2, '0');
}

export function cleanSearchQueryTitle(title = '') {
  return String(title)
    .replace(/\s*\(\d{4}\)\s*$/g, '')
    .trim();
}

function parseIsoDateMs(raw = '') {
  const s = String(raw || '').trim().slice(0, 10);
  if (!/^\d{4}-\d{2}-\d{2}$/.test(s)) return null;
  const ms = Date.parse(`${s}T00:00:00Z`);
  return Number.isFinite(ms) ? ms : null;
}

function isStandaloneMovieSpecialTitle(title = '') {
  const t = String(title || '').trim();
  if (!t) return false;
  if (/\b(pre[\s-]*broadcast|recap|resumen|talk|orchestra|fes\b|special|especial|ova|oad|preview|making|behind)\b/i.test(t)) {
    return false;
  }
  return /\b(movie|film|pel[ií]cula|gekijou?[\s-]*ban)\b/i.test(t);
}

function isTheatricalMovieRelease(releaseTitle = '') {
  const t = String(releaseTitle || '');
  if (/\b(ova|oad|sp\s*\d|special\s+episode|recap|0?\d\.5)\b/i.test(t)) return false;
  return /\b(movie\s*0*\d*|the\s+movie|film\s*0*\d*|films\s+\d|gekijou?[\s-]*ban|telesync|\bhdts\b|\bts\b|camrip|hdcam)\b/i.test(t);
}

function specialTitleWords(title = '') {
  const stop = new Set([
    'the', 'and', 'for', 'with', 'from', 'episode', 'episodio', 'special', 'especial',
    'ova', 'oad', 'part', 'parte', 'season', 'temporada', 'movie', 'film', 'del', 'los', 'las', 'una',
  ]);
  return normalizeText(title)
    .split(' ')
    .filter((w) => w.length >= 3 && !/^\d+$/.test(w) && !stop.has(w));
}

/**
 * Traduce las coordenadas TMDB de un episodio a sus coordenadas reales de emisión IMDb/TVDB
 * (Cinemeta / Torrentio / Meteor / Nyaa) cuando TMDB aplana varias temporadas en Temporada 1
 * (ej. Jujutsu Kaisen S01E25..E47 -> S02E01..E23, S01E48..E59 -> S03E01..E12; Demon Slayer; Frieren)
 * o cuando la Temporada 0 (Especiales) de TMDB difiere de la de IMDb/TVDB.
 */
export function resolveBroadcastEpisodeCoords(ep, allEpisodes = [], cinemetaVideos = [], { isAnime = false } = {}) {
  const tmdbSeason = Number(ep?.season_number ?? 1);
  const tmdbEp = Number(ep?.episode_number ?? 1);
  const absNum = Number(ep?.abs_number || (tmdbSeason > 0 ? tmdbEp : 0)) || null;
  const epDateMs = parseIsoDateMs(ep?.air_date || ep?.airDate);

  const tmdbRegularSeasonSet = new Set();
  for (const e of allEpisodes || []) {
    if (Number(e.season_number) > 0) tmdbRegularSeasonSet.add(Number(e.season_number));
  }
  const tmdbRegularSeasons = Math.max(tmdbRegularSeasonSet.size, tmdbSeason > 0 ? 1 : 0);

  const cmVideos = Array.isArray(cinemetaVideos) ? cinemetaVideos : [];
  const cmRegularBySeason = new Map();
  for (const v of cmVideos) {
    if (v.season > 0 && v.episode > 0) {
      if (!cmRegularBySeason.has(v.season)) cmRegularBySeason.set(v.season, []);
      cmRegularBySeason.get(v.season).push(v);
    }
  }
  // Excluir temporadas futuras vacías de relleno ("Season 4: 1 ep sin fecha llamado Episode 1") al contar temporadas emitidas
  const cmSeasonNums = [...cmRegularBySeason.keys()].sort((a, b) => a - b);
  let cmActiveRegularSeasons = 0;
  for (const sNum of cmSeasonNums) {
    const list = cmRegularBySeason.get(sNum);
    const isEmptyPlaceholder =
      list.length === 1 && !list[0].released && /^episode\s*1$/i.test(String(list[0].name || ''));
    if (!isEmptyPlaceholder) cmActiveRegularSeasons++;
  }
  const effectiveTotalFromCm = Math.max(tmdbRegularSeasons, cmActiveRegularSeasons);

  // 1. Temporada 0 (OVAs / Especiales): emparejar con Cinemeta por fecha o título, nunca ciegamente por índice si choca con una película
  if (tmdbSeason === 0) {
    const cmSpecials = cmVideos.filter((v) => v.season === 0 && v.episode > 0);
    if (cmSpecials.length > 0) {
      const epIsMovie = isStandaloneMovieSpecialTitle(ep?.title || '');
      const epWords = specialTitleWords(ep?.title || '');
      const epWordSet = new Set(epWords);
      let bestMatch = null;
      let bestScore = 0;

      for (const cm of cmSpecials) {
        const cmIsMovie = isStandaloneMovieSpecialTitle(cm.name) || isTheatricalMovieRelease(cm.name);
        if (cmIsMovie && !epIsMovie) continue;
        const cmDateMs = parseIsoDateMs(cm.released);
        const dayDiff =
          epDateMs !== null && cmDateMs !== null ? Math.abs(epDateMs - cmDateMs) / 86_400_000 : null;
        const cmWords = specialTitleWords(cm.name);
        const sharedWords = cmWords.filter((w) => epWordSet.has(w)).length;

        let sc = 0;
        if (dayDiff !== null && dayDiff <= 7) sc += 100 - dayDiff * 5;
        else if (dayDiff !== null && dayDiff <= 21 && sharedWords >= 1) sc += 50;
        if (sharedWords >= 2) sc += 80 + sharedWords * 15;
        else if (sharedWords === 1 && (dayDiff === null || dayDiff <= 14)) sc += 35;

        if (sc > bestScore) {
          bestScore = sc;
          bestMatch = cm;
        }
      }

      if (bestMatch && bestScore >= 60) {
        return {
          imdbSeason: 0,
          imdbEpisode: bestMatch.episode,
          effectiveTotalSeasons: effectiveTotalFromCm,
          seasonEpisodeCount: cmSpecials.length,
          remapped: bestMatch.episode !== tmdbEp,
          allowImdbLookup: true,
        };
      }

      // Si el slot exacto en Cinemeta pertenece a una película o a otra fecha distinta (>21 días), bloquear lookup por IMDb para no bajar otra obra
      const sameSlot = cmSpecials.find((v) => v.episode === tmdbEp);
      if (sameSlot) {
        const slotIsMovie = isStandaloneMovieSpecialTitle(sameSlot.name) || isTheatricalMovieRelease(sameSlot.name);
        const slotDateMs = parseIsoDateMs(sameSlot.released);
        const slotDayDiff =
          epDateMs !== null && slotDateMs !== null ? Math.abs(epDateMs - slotDateMs) / 86_400_000 : null;
        if ((slotIsMovie && !epIsMovie) || (slotDayDiff !== null && slotDayDiff > 21)) {
          return {
            imdbSeason: 0,
            imdbEpisode: tmdbEp,
            effectiveTotalSeasons: effectiveTotalFromCm,
            seasonEpisodeCount: 0,
            remapped: false,
            allowImdbLookup: false,
          };
        }
      }
    }
    return {
      imdbSeason: 0,
      imdbEpisode: tmdbEp,
      effectiveTotalSeasons: effectiveTotalFromCm,
      seasonEpisodeCount: 0,
      remapped: false,
      allowImdbLookup: true,
    };
  }

  // 2. Temporadas regulares: si Cinemeta tiene más temporadas reales que TMDB (ej. TMDB 1 vs Cinemeta 3)
  if (cmActiveRegularSeasons > tmdbRegularSeasons && absNum && absNum >= 1) {
    const orderedCm = [];
    for (const sNum of cmSeasonNums) {
      const list = [...cmRegularBySeason.get(sNum)].sort((a, b) => a.episode - b.episode);
      for (const v of list) orderedCm.push(v);
    }

    let matched = orderedCm[absNum - 1] || null;
    if (matched && epDateMs !== null) {
      const mDateMs = parseIsoDateMs(matched.released);
      if (mDateMs !== null && Math.abs(epDateMs - mDateMs) > 45 * 86_400_000) {
        const byDate = orderedCm.filter((v) => {
          const d = parseIsoDateMs(v.released);
          return d !== null && Math.abs(epDateMs - d) <= 7 * 86_400_000;
        });
        if (byDate.length === 1) matched = byDate[0];
      }
    }

    if (matched) {
      return {
        imdbSeason: matched.season,
        imdbEpisode: matched.episode,
        effectiveTotalSeasons: cmActiveRegularSeasons,
        seasonEpisodeCount: cmRegularBySeason.get(matched.season)?.length || 0,
        remapped: matched.season !== tmdbSeason || matched.episode !== tmdbEp,
        allowImdbLookup: true,
      };
    }
  }

  // 3. Respaldo offline por saltos de fecha de emisión (>=120 días) en animes aplanados en Temporada 1
  if (isAnime && tmdbRegularSeasons === 1 && tmdbSeason === 1 && Array.isArray(allEpisodes) && allEpisodes.length >= 24) {
    const s1Eps = allEpisodes
      .filter((e) => Number(e.season_number) === 1)
      .sort((a, b) => Number(a.episode_number) - Number(b.episode_number));
    const blocks = [];
    let cur = [];
    let prevMs = null;
    for (const e of s1Eps) {
      const ms = parseIsoDateMs(e.air_date || e.airDate);
      if (prevMs !== null && ms !== null && ms - prevMs >= 120 * 86_400_000 && cur.length >= 10) {
        blocks.push(cur);
        cur = [];
      }
      cur.push(e);
      if (ms !== null) prevMs = ms;
    }
    if (cur.length > 0) blocks.push(cur);

    if (blocks.length >= 2) {
      for (let bi = 0; bi < blocks.length; bi++) {
        const idx = blocks[bi].findIndex((e) => Number(e.episode_number) === tmdbEp);
        if (idx >= 0) {
          const effSeason = bi + 1;
          const effEp = idx + 1;
          return {
            imdbSeason: effSeason,
            imdbEpisode: effEp,
            effectiveTotalSeasons: blocks.length,
            seasonEpisodeCount: blocks[bi].length,
            remapped: effSeason !== tmdbSeason || effEp !== tmdbEp,
            allowImdbLookup: true,
          };
        }
      }
    }
  }

  return {
    imdbSeason: tmdbSeason,
    imdbEpisode: tmdbEp,
    effectiveTotalSeasons: tmdbRegularSeasons,
    seasonEpisodeCount: 0,
    remapped: false,
    allowImdbLookup: true,
  };
}

const TV_META_STOPPER_RE =
  /^(?:__stop__|s\d{1,2}(?:e\d{1,4})?|\d{1,2}x\d{1,4}|e\d{1,4}|ep\d*|episode|episodio|cap\d*|capitulo|temporada|season|series|serie|tv|miniseries|part|parte|vol|box|special|specials|ova|oad|complete|completa|integrale|batch|pack|repack|proper|extended|uncut|remastered|us|uk|es|(?:19|20)\d{2}|\d{3,4}[pi]|4k|uhd|hdr\w*|dv|sdr|hdtv|web|webdl|webrip|bluray|bdrip|brrip|remux|bdremux|dvdrip|microhd|hdrip|amzn|nf|dsnp|atvp|hmax|x26[45]|h26[45]|hevc|av1|avc|aac|ac3|ddp?5|dts|atmos|10bit|multi|dual|castellano|spanish|espanol|latino|english|french|italian|german|japanese|vose|sub|subs|subtitulado|subtitulada)$/;

const TV_SUBTITLE_STOPWORDS = new Set([
  'the',
  'and',
  'for',
  'with',
  'from',
  'los',
  'las',
  'del',
  'con',
  'una',
  'por',
  'para',
  'que',
  'les',
  'des',
  'der',
  'die',
  'das',
]);

const MOVIE_META_STOPPER_RE =
  /^(?:__stop__|(?:19|20)\d{2}|\d{3,4}[pi]|4k|uhd|fhd|hd|sd|hdr\w*|sdr|dv|dovi|dolby|vision|imax|open|matte|3d|sbs|hsbs|ou|hou|10bit|8bit|web|webdl|webrip|bluray|blu|ray|bd|bdrip|brrip|bdremux|uhdremux|uhdrip|remux|dvdrip|dvd|hdrip|microhd|hdtv|cam|camrip|hdcam|hdts|ts|telesync|screener|line|mic|rip|x26[45]|h26[45]|hevc|av1|avc|xvid|divx|aac|ac3|eac3|ddp?\d*|dd\d*|dts|dtshd|truehd|atmos|flac|mp3|opus|amzn|nf|netflix|dsnp|disney|atvp|apple|hmax|max|sky|movistar|prime|multi|dual|castellano|cast|spanish|espanol|esp|spa|latino|latam|lat|english|eng|ing|ingles|french|fre|fra|italian|ita|german|ger|deu|japanese|jpn|jap|korean|kor|russian|rus|portuguese|por|polish|pol|turkish|tur|vose|sub|subs|subt|subtitulado|subtitulada|audio|extended|extendida|unrated|uncut|remastered|remasterizada|directors?|montaje|cut|special|especial|edition|edicion|version|theatrical|movie|film|pelicula|gekijouban|proper|repack|hybrid|internal|real|sync|fixed|restored|complete|completa|full|anniversary|collectors?|ultimate|definitive|criterion|part|parte|vol|tmdbid|imdb|www|com|org|net|es|en|mkv|mp4|avi)$/;

function hasUnexpectedMovieTitleWords(releaseTitle, normTarget, allowedTitleWords) {
  const primary = String(releaseTitle || '')
    .replace(/^(?:Torrentio|Peerflix|TorrentsDB|Meteor)[^—]*—\s*/i, '')
    .split('|')[0]
    .replace(/\b(?:www\.)?[a-z0-9-]+\.(?:com|org|net|es|tv|to|site|me|info)\b/gi, ' \x00 ')
    .replace(/\[[^\]]*\]|\([^)]*\)|\//g, ' \x00 ');

  const tokens = primary
    .normalize('NFD')
    .replace(/[\u0300-\u036f]/g, '')
    .replace(/['’]/g, '')
    .toLowerCase()
    .replace(/[^a-z0-9\x00]+/g, ' ')
    .trim()
    .split(/\s+/)
    .filter(Boolean);

  const targetToks = normTarget.split(' ').filter(Boolean);
  if (targetToks.length < 2 || tokens.length < targetToks.length) return false;

  let matchStart = -1;
  let matchEnd = -1;
  for (let i = 0; i <= tokens.length - targetToks.length; i++) {
    let ok = true;
    for (let j = 0; j < targetToks.length; j++) {
      if (tokens[i + j] !== targetToks[j]) {
        ok = false;
        break;
      }
    }
    if (ok) {
      matchStart = i;
      matchEnd = i + targetToks.length;
      break;
    }
  }
  if (matchStart < 0) return false;

  // Palabras ajenas justo ANTES del título (ej. "Arthur y La Guerra de los Mundos", "Arthur III - Y la guerra de los mundos")
  for (let i = matchStart - 1; i >= 0; i--) {
    const tok = tokens[i];
    if (tok === '\x00' || MOVIE_META_STOPPER_RE.test(tok)) break;
    if (
      (tok.length >= 3 || /^(?:ii|iii|iv|v)$/.test(tok)) &&
      !/^\d+$/.test(tok) &&
      !TV_SUBTITLE_STOPWORDS.has(tok) &&
      !allowedTitleWords.has(tok)
    ) {
      return true;
    }
  }

  // Palabras ajenas justo DESPUÉS del título antes del año/resolución/corchetes (ej. "War Of The Worlds Revival (2025)")
  for (let i = matchEnd; i < tokens.length; i++) {
    const tok = tokens[i];
    if (tok === '\x00' || MOVIE_META_STOPPER_RE.test(tok)) break;
    if (
      (tok.length >= 3 || /^(?:ii|iii|iv|v)$/.test(tok)) &&
      !/^\d+$/.test(tok) &&
      !TV_SUBTITLE_STOPWORDS.has(tok) &&
      !allowedTitleWords.has(tok)
    ) {
      return true;
    }
  }

  return false;
}

function hasUnexpectedTvSpinoffSubtitle(releaseTitle, normTarget, allowedTitleWords) {
  const primary = String(releaseTitle || '')
    .replace(/^(?:Torrentio|Peerflix|TorrentsDB|Meteor)[^—]*—\s*/i, '')
    .split('|')[0]
    .replace(/\[[^\]]*\]|\([^)]*\)|\//g, ' \x00 ');

  const tokens = primary
    .normalize('NFD')
    .replace(/[\u0300-\u036f]/g, '')
    .replace(/['’]/g, '')
    .toLowerCase()
    .replace(/[^a-z0-9\x00]+/g, ' ')
    .trim()
    .split(/\s+/)
    .filter(Boolean);

  const targetToks = normTarget.split(' ').filter(Boolean);
  if (targetToks.length < 1 || tokens.length < targetToks.length) return false;

  let matchEnd = -1;
  for (let i = 0; i <= tokens.length - targetToks.length; i++) {
    let ok = true;
    for (let j = 0; j < targetToks.length; j++) {
      if (tokens[i + j] !== targetToks[j]) {
        ok = false;
        break;
      }
    }
    if (ok) {
      matchEnd = i + targetToks.length;
      break;
    }
  }
  if (matchEnd < 0) return false;

  const extraWords = [];
  for (let i = matchEnd; i < tokens.length; i++) {
    const tok = tokens[i];
    if (tok === '\x00' || TV_META_STOPPER_RE.test(tok)) break;
    if (tok.length >= 3 && !/^\d+$/.test(tok) && !TV_SUBTITLE_STOPWORDS.has(tok) && !allowedTitleWords.has(tok)) {
      extraWords.push(tok);
    }
  }
  return extraWords.length >= 2;
}

export function matchesTitle(releaseTitle, acceptedTitles = [], { mediaType = 'tv', isAnime = false, seasonTitle = '' } = {}) {
  const normRelease = normalizeText(releaseTitle);
  const releaseTokens = new Set(normRelease.split(' ').filter(Boolean));

  // Título limpio sin prefijo "Torrentio/Peerflix/TorrentsDB/Meteor ... —" ni etiquetas iniciales "[Judas]" / "(2020)" para validar títulos de 1 sola palabra
  const coreTitle = String(releaseTitle || '')
    .replace(/^(?:Torrentio|Peerflix|TorrentsDB|Meteor)[^—]*—\s*/i, '')
    .replace(/^(?:\s*(?:\[[^\]]*\]|\([^)]*\))\s*)+/, '')
    .normalize('NFD')
    .replace(/[\u0300-\u036f]/g, '')
    .trim();

  const allTargetNorms = acceptedTitles.map((t) => normalizeText(cleanSearchQueryTitle(t))).filter(Boolean);
  const allowedSequelTokens = new Set();
  const allowedTitleWords = new Set();
  for (const tn of allTargetNorms) {
    for (const tok of tn.split(' ')) {
      if (SEQUEL_TOKENS.includes(tok)) allowedSequelTokens.add(tok);
      if (tok) allowedTitleWords.add(tok);
    }
  }
  if (seasonTitle) {
    for (const tok of normalizeText(seasonTitle).split(' ')) {
      if (tok) allowedTitleWords.add(tok);
    }
  }

  for (const normTarget of allTargetNorms) {
    const words = normTarget.split(' ').filter((w) => w.length >= 2 || w === 'z' || /^\d+$/.test(w));
    if (words.length === 0) continue;

    // Si el torrent incluye un marcador de secuela/saga distinta (ej. "daima", "kai", "shippuden") que NO pertenece a la serie buscada -> rechazar
    let hasConflictingSaga = false;
    for (const seqTok of SEQUEL_TOKENS) {
      if (releaseTokens.has(seqTok) && !allowedSequelTokens.has(seqTok)) {
        // Solo bloquear si comparten la raíz (ej. Dragon Ball -> DAIMA, Naruto -> Shippuden)
        hasConflictingSaga = true;
        break;
      }
    }
    if (hasConflictingSaga) continue;

    // Desambiguar Pokémon clásico (1997, Indigo League) frente a secuelas independientes indexadas bajo el mismo IMDb (Sun & Moon, XY, Journeys...)
    if (
      (normTarget === 'pokemon' || normTarget === 'pocket monsters') &&
      POKEMON_SPINOFF_RE.test(releaseTitle) &&
      !acceptedTitles.some((at) => POKEMON_SPINOFF_RE.test(at))
    ) {
      continue;
    }

    if (words.length === 1) {
      const w = words[0];
      const startMatch = coreTitle.match(new RegExp(`^${w}(?![a-z0-9])(.*)$`, 'i'));
      if (!startMatch) continue;
      if (w.length <= 5 || mediaType === 'movie') {
        const rest = startMatch[1] || '';
        const romanFollow = mediaType === 'movie' ? '' : '|ii\\b|iii\\b|iv\\b|v\\b';
        const validSingleWordFollow =
          rest === '' ||
          /^\s*[-–—:|(\[_!?,]/.test(rest) ||
          new RegExp(
            `^[\\s.]+(?:s?\\d{1,2}[ex]\\d{1,3}|s\\d{1,2}\\b|e\\d{1,3}\\b|ep\\.?\\s*\\d+\\b|(?:0\\d|\\d{3,4})\\b|\\d{3,4}[pi]\\b|4k\\b|uhd\\b|hdr\\w*\\b|dv\\b|sdr\\b|imax\\b|season\\b|temporada\\b|cap(?:itulo)?\\b|complete\\b|completa\\b|integrale\\b|batch\\b|pack\\b${romanFollow}|part\\b|parte\\b|cour\\b|ova\\b|oad\\b|special\\b|movie\\b|the\\s+movie\\b|film\\b|pelicula\\b|web(?:-?dl|rip)?\\b|blu-?ray\\b|bdrip\\b|brrip\\b|remux\\b|bdremux\\b|hdtv\\b|dvdrip\\b|microhd\\b|hdrip\\b|amzn\\b|nf\\b|dsnp\\b|atvp\\b|hmax\\b|v\\d+\\b|extended\\b|unrated\\b|remastered\\b|directors?[\\s._-]*cut\\b|x26[45]\\b|h\\.?26[45]\\b|hevc\\b|av1\\b|aac\\b|ac3\\b|ddp?5\\b|dts\\b|atmos\\b|10bit\\b|multi\\w*\\b|dual\\w*\\b|castellano\\b|spanish\\b|espa[ñn]ol\\b|latino\\b|german\\b|deutsch\\b|english\\b|french\\b|italian\\b|japanese\\b|vose\\b|sub\\w*\\b|esub\\b)`,
            'i'
          ).test(rest);
        if (!validSingleWordFollow) continue;
      } else if (mediaType === 'tv' && !isAnime && hasUnexpectedTvSpinoffSubtitle(releaseTitle, normTarget, allowedTitleWords)) {
        continue;
      }
      return true;
    }

    if (` ${normRelease} `.includes(` ${normTarget} `)) {
      // En series comerciales (no-anime), bloquear spin-offs/concursos que añaden un subtítulo distinto antes de SxxExx/Temporada
      // (ej. "Harry Potter El Torneo de las Casas de Hogwarts", "Harry Potter Wizards of Baking", "The Walking Dead Daryl Dixon")
      if (mediaType === 'tv' && !isAnime && hasUnexpectedTvSpinoffSubtitle(releaseTitle, normTarget, allowedTitleWords)) {
        continue;
      }
      // En películas, bloquear títulos ajenos que contienen la frase buscada con prefijo o subtítulo distinto
      // (ej. "Arthur y La Guerra de los Mundos", "War Of The Worlds Revival (2025)")
      if (mediaType === 'movie' && hasUnexpectedMovieTitleWords(releaseTitle, normTarget, allowedTitleWords)) {
        continue;
      }
      return true;
    }

    const significantWords = words.filter((w) => w.length >= 3 || w === 'z' || /^\d+$/.test(w));
    if (significantWords.length >= 2) {
      const allPresent = significantWords.every((w) => releaseTokens.has(w));
      if (allPresent) {
        if (mediaType === 'tv' && !isAnime && hasUnexpectedTvSpinoffSubtitle(releaseTitle, normTarget, allowedTitleWords)) {
          continue;
        }
        if (mediaType === 'movie' && hasUnexpectedMovieTitleWords(releaseTitle, normTarget, allowedTitleWords)) {
          continue;
        }
        return true;
      }
    }
  }
  return false;
}

function numberInRangePattern(releaseTitle, targetNum) {
  // Detecta rangos tipo "01-50", "001-291", "1169-1180", "EP1144-EP1155", "S01E1144-E1155", "Cap.101_113"
  // Ignorar prefijos "Season 3 - 10" / "Part 2 - 08" para no confundir "Temporada - Episodio" con un rango 3..10
  const cleaned = String(releaseTitle || '').replace(
    /\b(?:season|temporada|part|parte|cour|box|vol(?:ume)?)\s*0*\d{1,2}(?=\s*[-_~])/gi,
    ' '
  );
  const rangeRegexes = [
    /\b(?:s\d{1,2}e|ep?\.?\s*)?0*(\d{1,4})\s*[-_~]\s*(?:s?\d{0,2}e|ep?\.?\s*)?0*(\d{1,4})\b/gi,
    /\bcap\.?\s*\d(\d{2})\s*[-_]\s*\d(\d{2})\b/gi,
  ];
  for (const re of rangeRegexes) {
    let m;
    while ((m = re.exec(cleaned)) !== null) {
      const start = Number(m[1]);
      const end = Number(m[2]);
      if (Number.isFinite(start) && Number.isFinite(end) && end > start && end - start <= 1500) {
        if (targetNum >= start && targetNum <= end) return true;
      }
    }
  }
  return false;
}

function extractExplicitLongEpisodeNumbers(releaseTitle = '') {
  // Extrae números de episodio explícitos de 3-4 dígitos (>=100, ej. "- 1152", "EP1180", "S01E1180") ignorando CRC32, resoluciones y años
  const cleaned = String(releaseTitle || '')
    .replace(/\[[0-9a-f]{8}\]/gi, ' ')
    .replace(/\b(?:2160|1440|1080|720|576|480)[pi]\b/gi, ' ')
    .replace(/[\(\[](?:19|20)\d{2}(?:\s+web-?dl)?[\)\]]/gi, ' ')
    .replace(/\b(?:s\d{1,2}e|ep?\.?\s*)?\d{1,4}\s*[-_~]\s*(?:s?\d{0,2}e|ep?\.?\s*)?\d{1,4}\b/gi, ' ');
  const out = [];
  const re = /(?:\s-\s*|\bep(?:isode)?[\s._-]*|\bs\d{1,2}[\s._-]*e|\s)(0*[1-9]\d{2,3})(?:v\d)?(?=\s|\]|\[|\(|\.|$)/gi;
  let m;
  while ((m = re.exec(cleaned)) !== null) {
    const n = Number(m[1]);
    if (n >= 100 && n <= 9999) out.push(n);
  }
  return out;
}

function extractExplicitSeasonInfo(releaseTitle = '', acceptedTitles = []) {
  // Limpiar sufijos de metadatos añadidos por TorrentsDB/Torrentio ("| 📅 S01E06 👤 114...")
  // para que "Season 3 | 📅 S01E06" se detecte como Season 3 y no como S01.
  const cleanTitle = String(releaseTitle || '')
    .replace(/\s*\|\s*(?:📅|👤|💾|⚙️|📺|🔊|💬)[\s\S]*$/u, '')
    .trim();
  const hasFinalSeason = /\b(final[\s._-]*season|the[\s._-]*final)\b/i.test(cleanTitle);

  const directPatterns = [
    /\bs0*(\d{1,2})(?:[\s._-]*e\d|\b)/i,
    /\b(?:season|temporada|box)\s*0*(\d{1,2})\b/i,
    /\b0*(\d{1,2})x\d{1,3}\b/i,
  ];
  for (const re of directPatterns) {
    const m = cleanTitle.match(re);
    if (m) return { explicitSeason: Number(m[1]), hasFinalSeason, hasArcNamedSubSeason: false };
  }

  // Ordinales en inglés ("2nd Season", "Second Season", "3rd Season", "Third Season"...)
  const wordOrdMap = { first: 1, second: 2, third: 3, fourth: 4, fifth: 5, sixth: 6 };
  const ordMatch =
    cleanTitle.match(/\b(\d{1,2})(?:st|nd|rd|th)\s+season\b/i) ||
    cleanTitle.match(/\b(first|second|third|fourth|fifth|sixth)\s+season\b/i);

  if (ordMatch) {
    const rawVal = ordMatch[1].toLowerCase();
    const num = wordOrdMap[rawVal] || Number(rawVal);

    // Detectar si antes de "2nd Season" hay un subtítulo de arco ajeno al título raíz (ej. "Haikyuu!! To the Top 2nd Season" = S4 Parte 2, NO S2)
    if (acceptedTitles.length > 0 && num >= 2) {
      const baseWords = new Set();
      for (const t of acceptedTitles) {
        const cleanT = normalizeText(cleanSearchQueryTitle(t));
        const toks = cleanT.split(' ').filter(Boolean);
        if (toks.length <= 5) {
          for (const w of toks) baseWords.add(w);
        }
      }
      const prefixRaw = cleanTitle
        .slice(0, ordMatch.index)
        .replace(/^(?:Torrentio|Peerflix|TorrentsDB|Meteor)[^—]*—\s*/i, '')
        .replace(/\[[^\]]*\]|\([^)]*\)/g, ' ');
      const prefixWords = normalizeText(prefixRaw)
        .split(' ')
        .filter(
          (w) =>
            w.length >= 3 &&
            !baseWords.has(w) &&
            !['the', 'tv', 'bd', 'web', 'ova', 'part', 'cour', 'season', 'series'].includes(w)
        );
      if (prefixWords.length >= 1) {
        return { explicitSeason: null, hasFinalSeason, hasArcNamedSubSeason: true };
      }
    }
    return { explicitSeason: num, hasFinalSeason, hasArcNamedSubSeason: false };
  }

  // Números romanos tras el título en Anime ("Mob Psycho 100 II - 05", "Overlord III - 08", "Overlord IV")
  const romanAllowedInBase = acceptedTitles.some((t) => /\b(ii|iii|iv|v)\b/i.test(t));
  if (!romanAllowedInBase) {
    const romanMap = { ii: 2, iii: 3, iv: 4, v: 5 };
    const romMatch = cleanTitle.match(/(?:^|\s)(II|III|IV|V)(?=\s*-\s*\d|\s*\[|\s*\(|\s+(?:s\d|ep?\d|1080p|720p|2160p|bd|web))/);
    if (romMatch) {
      return {
        explicitSeason: romanMap[romMatch[1].toLowerCase()] || null,
        hasFinalSeason,
        hasArcNamedSubSeason: false,
      };
    }
  }

  return { explicitSeason: null, hasFinalSeason, hasArcNamedSubSeason: false };
}

function matchesMovieDistinctiveSubtitle(releaseTitle, acceptedTitles = [], year = null) {
  if (year) {
    const ym = releaseTitle.match(/\b(19\d{2}|20\d{2})\b/);
    if (ym && Math.abs(Number(ym[1]) - year) <= 1) return true;
  }

  // Si la película pertenece a una saga y tiene subtítulo tras ":" o "-" (ej. "My Hero Academia: Dos héroes" / "Demon Slayer Mugen Train"),
  // exigir que coincida con alguno de los subtítulos distintivos cuando el torrent no indica año, evitando mezclar películas de la saga.
  const stopWords = new Set([
    'the',
    'movie',
    'pelicula',
    'film',
    'ova',
    'gekijouban',
    'de',
    'la',
    'el',
    'los',
    'las',
    'no',
    'to',
  ]);
  const franchiseWords = new Set();
  const subtitleTokenSets = [];

  for (const raw of acceptedTitles) {
    const cleaned = cleanSearchQueryTitle(raw);
    const parts = cleaned.split(/\s*(?::|-\s+|–\s+|\bthe\s+movie\b)\s*/i);
    if (parts.length >= 2) {
      for (const pw of normalizeText(parts[0]).split(' ')) {
        if (pw.length >= 3 && !stopWords.has(pw)) franchiseWords.add(pw);
      }
      const subNorm = normalizeText(parts.slice(1).join(' '));
      const toks = subNorm.split(' ').filter((w) => w.length >= 3 && !stopWords.has(w));
      if (toks.length > 0) subtitleTokenSets.push(toks);
    }
  }

  if (subtitleTokenSets.length === 0) return true;

  // Incluir también palabras distintivas (no pertenecientes a la raíz de la franquicia) de títulos alternativos sin ":"
  for (const raw of acceptedTitles) {
    const cleaned = cleanSearchQueryTitle(raw);
    if (!/\s*(?::|-\s+|–\s+|\bthe\s+movie\b)\s*/i.test(cleaned)) {
      const extraToks = normalizeText(cleaned)
        .split(' ')
        .filter((w) => w.length >= 3 && !stopWords.has(w) && !franchiseWords.has(w));
      if (extraToks.length > 0) subtitleTokenSets.push(extraToks);
    }
  }

  const relTokens = new Set(normalizeText(releaseTitle).split(' ').filter(Boolean));
  return subtitleTokenSets.some((toks) => toks.every((w) => relTokens.has(w)));
}

function isMismatchedSpanishTvSeasonSplit(
  title = '',
  source = '',
  { isAnime = false, seasonNumber = 1, episodeNumber = 1, absNumber = null, episodeYear = null } = {}
) {
  if (!isAnime || seasonNumber <= 1 || !absNumber || absNumber <= episodeNumber) return false;
  const avgPrevSeasonEps = (absNumber - episodeNumber) / (seasonNumber - 1);
  // En animes con temporada 1 larga en TMDB (>=60 eps/temporada previa, ej. Black Clover S1=170, Bleach S1=366, Fairy Tail S1=175),
  // los trackers TV españoles (Wolfmax4k/MejorTorrent/Dontorrent/Peerflix) usan temporadas cortas de TVDB (Cap.210 = ep 61, NO ep 180).
  if (avgPrevSeasonEps < 60) return false;

  const isSpanishTvRelease =
    /\b(wolfmax\w*|mejortorrent|dontorrent|atomohd|pctnew|newpct|pctmix|lokotorrents)\b/i.test(`${source} ${title}`) ||
    /\bcap(?:itulo)?\.?\s*\d{3,4}\b/i.test(title) ||
    (/\bhdtv\b/i.test(title) && /🇪🇸|castellano|espa[ñn]ol/i.test(title));
  if (!isSpanishTvRelease) return false;

  const confirmsAbs = new RegExp(`(?<!\\d)0*${absNumber}(?!\\d)`).test(title);
  const confirmsYear = episodeYear ? new RegExp(`\\b${episodeYear}\\b`).test(title) : false;
  return !confirmsAbs && !confirmsYear;
}

function isBareSeasonOneAnimeMismatch(
  title = '',
  { isAnime = false, seasonNumber = 1, episodeNumber = 1, absNumber = null, episodeYear = null, explicitSeason = null, hasFinalSeason = false, acceptedTitles = [] } = {}
) {
  if (!isAnime || seasonNumber <= 1 || explicitSeason !== null || hasFinalSeason) return false;
  if (!absNumber || absNumber === episodeNumber) return false;

  const titleNoCrc = String(title || '').replace(/\[[0-9a-f]{8}\]/gi, ' ');
  if (new RegExp(`(?<!\\d)0*${absNumber}(?!\\d)`).test(titleNoCrc) || numberInRangePattern(titleNoCrc, absNumber)) {
    return false;
  }
  if (episodeYear && new RegExp(`\\b${episodeYear}\\b`).test(titleNoCrc)) return false;
  if (/\bs0*1\s*[-~]\s*s?0*[2-9]\b|\bcomplete\s+series\b|\bserie\s+completa\b/i.test(titleNoCrc)) return false;

  const barePart = titleNoCrc
    .replace(/^(?:Torrentio|Peerflix|TorrentsDB|Meteor)[^—]*—\s*/i, '')
    .split('|')[0];
  const epSplit = barePart.match(
    new RegExp(`^(.*?)(?:\\s-\\s*|\\bep(?:isode)?[\\s._-]*|\\[)0*${episodeNumber}(?:v\\d)?(?:\\s|\\]|\\[|\\(|\\.|$)`, 'i')
  );
  if (!epSplit) return false;

  const baseWords = new Set();
  for (const t of acceptedTitles) {
    for (const w of normalizeText(cleanSearchQueryTitle(t)).split(' ')) {
      if (w) baseWords.add(w);
    }
  }
  const strippedPrefix = epSplit[1].replace(/\[[^\]]*\]|\([^)]*\)/g, ' ');
  const extraArcWords = normalizeText(strippedPrefix)
    .split(' ')
    .filter(
      (w) =>
        w.length >= 3 &&
        !/^\d+$/.test(w) &&
        !baseWords.has(w) &&
        !['the', 'tv', 'bd', 'web', 'dvd', 'remaster', 'remastered', 'uncensored', 'animation', 'anime'].includes(w)
    );
  // Si no hay palabras de arco posterior (ej. "Science Future", "Sennen Kessen-hen"), es un episodio suelto de la Temporada 1
  return extraArcWords.length === 0;
}

export function classifyEpisodeMatch(
  releaseTitle,
  {
    seasonNumber,
    episodeNumber,
    absNumber,
    seasonRelEp = null,
    isAnime,
    totalRegularSeasons = 0,
    seasonTitle = '',
    episodeTitle = '',
    year = null,
    episodeYear = null,
    acceptedTitles = [],
  }
) {
  const s2 = pad2(seasonNumber);
  const e2 = pad2(episodeNumber);
  const { explicitSeason, hasFinalSeason, hasArcNamedSubSeason } = extractExplicitSeasonInfo(
    releaseTitle,
    acceptedTitles
  );
  const isLongContinuousEp = episodeNumber >= 100 || (absNumber && absNumber >= 100);

  // En Anime corto por temporadas, grupos como Erai-raws usan "(2019)" o "(2025)" para indicar T2 o T3 sin escribir S02/S03;
  // no aplicar en animes de numeración continua >=100 (ej. "One Piece (1999) - 1180", donde 1999 es el año de estreno de la serie).
  if (
    isAnime &&
    !isLongContinuousEp &&
    episodeYear &&
    explicitSeason === null &&
    !/\b(?:19|20)\d{2}\s*[-~]\s*(?:19|20)\d{2}\b/.test(releaseTitle)
  ) {
    const parenYear = releaseTitle.match(/\((19\d{2}|20\d{2})\)/);
    if (parenYear && Math.abs(Number(parenYear[1]) - episodeYear) > 1) {
      return { matched: false, isPack: false };
    }
  }

  // 0. Temporada 0 (OVAs / Especiales): NUNCA confundir con temporadas regulares ni películas cinematográficas ajenas
  if (seasonNumber === 0) {
    if (!isStandaloneMovieSpecialTitle(episodeTitle) && isTheatricalMovieRelease(releaseTitle)) {
      return { matched: false, isPack: false };
    }
    if (/\bs0*0[\s._-]*e0*\d+\b|\b0x0*\d+\b/i.test(releaseTitle)) {
      const exactZero =
        new RegExp(`\\bs0*0[\\s._-]*e0*${episodeNumber}(?!\\d)`, 'i').test(releaseTitle) ||
        new RegExp(`\\b0x0*${episodeNumber}(?!\\d)`, 'i').test(releaseTitle);
      return { matched: exactZero, isPack: false, exactOvaMatch: exactZero };
    }
    const hasSeasonSpecialTag = /\bs0*\d{1,2}\s*sp\s*0*\d{1,2}\b|\b\d{1,2}\.5\b/i.test(releaseTitle);
    if (((explicitSeason !== null && explicitSeason > 0) && !hasSeasonSpecialTag) || hasFinalSeason || hasArcNamedSubSeason) {
      return { matched: false, isPack: false };
    }
    const hasOvaMarker = /\b(ovas?|oads?|onas?|specials?|especiales?|sp\d*|jump[\s._-]*festa|recap)\b|\b\d{1,2}\.5\b/i.test(
      releaseTitle
    );
    if (!hasOvaMarker) return { matched: false, isPack: false };

    const ovaStop = new Set([
      'episodio',
      'episode',
      'especial',
      'special',
      'ova',
      'oad',
      'los',
      'las',
      'del',
      'una',
      'por',
      'con',
      'que',
      'the',
      'and',
      'for',
      'aparece',
      'appears',
    ]);
    const epTitleWords = normalizeText(episodeTitle)
      .split(' ')
      .filter((w) => w.length >= 3 && !ovaStop.has(w));
    const relWords = new Set(normalizeText(releaseTitle).split(' ').filter(Boolean));
    const matchedTitleWords = epTitleWords.filter((w) => relWords.has(w)).length;
    if (matchedTitleWords >= 2 || (epTitleWords.length >= 1 && matchedTitleWords >= 1)) {
      return { matched: true, isPack: false, exactOvaMatch: true };
    }

    // Evitar que "S02SP1/S02SP2" de 2023 coincidan con un especial de otro año/número (ej. S00E10 de 2026)
    if (/\bs0*\d{1,2}\s*sp\s*0*\d{1,2}\b/i.test(releaseTitle)) {
      return { matched: false, isPack: false };
    }

    const ovaNumMatch = releaseTitle.match(/\b(?:ova|oad|special|especial|sp)[\s._-]*0*(\d{1,2})\b/i);
    if (ovaNumMatch) {
      const ok = Number(ovaNumMatch[1]) === episodeNumber;
      return { matched: ok, isPack: false, exactOvaMatch: ok };
    }
    const dashNum = new RegExp(`(?:\\s-\\s*|\\[)0*${episodeNumber}(?:\\s|\\]|\\.|$)`, 'i').test(releaseTitle);
    if (dashNum) {
      return { matched: true, isPack: /\b(ovas|specials|batch|complete)\b/i.test(releaseTitle), exactOvaMatch: true };
    }
    if (episodeNumber === 1 && !/\b(mini|short|picture\s+drama)\b/i.test(episodeTitle)) {
      return { matched: true, isPack: /\b(ovas|specials|batch|complete)\b/i.test(releaseTitle), exactOvaMatch: false };
    }
    return { matched: false, isPack: false };
  }

  // Bloquear "To the Top 2nd Season" (arco de S4) cuando se pide S1/S2/S3
  if (hasArcNamedSubSeason && seasonNumber < totalRegularSeasons) {
    return { matched: false, isPack: false };
  }

  // Si es un rango multi-episodio como "S01E01-S01E13", "EP1144-EP1155" o "Cap.101_113", tratarlo como pack
  const isExplicitMultiEpPack =
    /\b(?:s\d{1,2}e|ep)\d{1,4}\s*[-_~]\s*(?:s?\d{0,2}e|ep)?\d{1,4}\b/i.test(releaseTitle) ||
    /\bcap\.?\s*\d{1,4}\s*[-_]\s*\d{1,4}\b/i.test(releaseTitle);

  // En animes con numeración continua >=100 en TMDB (ej. One Piece S23E1180), grupos como VARYG/NF/CR etiquetan "S01E1180" o "S31E1156" o "S01E1144-E1155"
  const titleWithoutCrc = releaseTitle.replace(/\[[0-9a-f]{8}\]/gi, ' ');
  if (isAnime && episodeNumber >= 100 && seasonNumber > 0) {
    if (new RegExp(`\\bs\\d{1,2}[\\s._-]*e0*${episodeNumber}(?!\\d)`, 'i').test(titleWithoutCrc)) {
      return { matched: true, isPack: isExplicitMultiEpPack };
    }
    if (
      !/\b(movie|pel[ií]cula|ova|oad|special|ost|soundtrack)\b/i.test(releaseTitle) &&
      numberInRangePattern(titleWithoutCrc, episodeNumber)
    ) {
      return { matched: true, isPack: true };
    }
  }

  // Bloquear colisión entre temporadas distintas (ej. S01E06 vs "2nd Season - 06" o "Final Season - 06")
  if (explicitSeason !== null && explicitSeason !== seasonNumber) {
    return { matched: false, isPack: false };
  }
  if (hasFinalSeason && (seasonNumber === 1 || (totalRegularSeasons > 1 && seasonNumber < totalRegularSeasons))) {
    return { matched: false, isPack: false };
  }

  // 1. Coincidencia exacta S01E05, 1x05 o Cap.105 (más S23E25 relativo cuando TMDB usa S23E1180 continuo)
  const exactPatterns = [
    new RegExp(`\\bs0*${seasonNumber}[\\s._-]*e0*${episodeNumber}(?!\\d)`, 'i'),
    new RegExp(`\\b0*${seasonNumber}x0*${episodeNumber}(?!\\d)`, 'i'),
    new RegExp(`\\btemporada\\s*0*${seasonNumber}[^\\d]+(?:cap(?:itulo)?|ep(?:isodio)?)\\s*0*${episodeNumber}(?!\\d)`, 'i'),
  ];
  if (seasonRelEp && seasonRelEp !== episodeNumber) {
    const longNums = extractExplicitLongEpisodeNumbers(releaseTitle);
    const hasConflictingLongEp = longNums.length > 0 && !longNums.includes(episodeNumber) && !longNums.includes(absNumber);
    if (!hasConflictingLongEp) {
      exactPatterns.push(new RegExp(`\\bs0*${seasonNumber}[\\s._-]*e0*${seasonRelEp}(?!\\d)`, 'i'));
    }
  }
  if (seasonNumber > 0 && episodeNumber < 100) {
    exactPatterns.push(new RegExp(`\\bcap(?:itulo)?\\.?[\\s._-]*0*${seasonNumber}${e2}(?!\\d)`, 'i'));
  }

  for (const re of exactPatterns) {
    if (re.test(releaseTitle)) {
      return { matched: true, isPack: isExplicitMultiEpPack };
    }
  }

  // 2. Formato Anime numeración directa ("- 05", "[05]", "DBZ 001 ", "4th Season - 10")
  if (isAnime) {
    // Evitar confundir Películas ("Movie 01", "Película 1") u OVAs con episodios de temporada regular
    if (/\b(movie|pel[ií]cula|ova|oad|special|ost|soundtrack|audio\s+only|flac)\b/i.test(releaseTitle)) {
      return { matched: false, isPack: false };
    }

    // En Temporada 1 de anime sin S01 explícito: rechazar siempre si lleva subtítulo de arco posterior antes del "- 10"
    // (ej. "Jujutsu Kaisen: Shimetsu Kaiyuu - Zenpen - 04" o "Dr. Stone Science Future - 10"), incluso si TMDB aplana la serie en 1 temporada
    if (seasonNumber === 1 && explicitSeason === null && acceptedTitles.length > 0) {
      const dashSplit = releaseTitle
        .replace(/^(?:Torrentio|Peerflix|TorrentsDB|Meteor)[^—]*—\s*/i, '')
        .split(/\s+-\s+\d{1,3}\b|\[\d{1,3}\]/)[0];
      if (dashSplit && dashSplit !== releaseTitle) {
        const baseWords = new Set();
        for (const t of acceptedTitles) {
          for (const w of normalizeText(cleanSearchQueryTitle(t)).split(' ')) {
            if (w) baseWords.add(w);
          }
        }
        const strippedPrefix = dashSplit.replace(/\[[^\]]*\]|\([^)]*\)/g, ' ');
        const extraArcWords = normalizeText(strippedPrefix)
          .split(' ')
          .filter(
            (w) =>
              w.length >= 3 &&
              !/^\d+$/.test(w) &&
              !baseWords.has(w) &&
              ![
                'the',
                'tv',
                'bd',
                'web',
                'dvd',
                'remaster',
                'remastered',
                'uncensored',
                'animation',
                'anime',
                'complete',
                'batch',
              ].includes(w)
          );
        if (extraArcWords.length >= 1) {
          return { matched: false, isPack: false };
        }
      }
    }

    const candidates = new Set();
    const matchesLaterSeasonYear =
      seasonNumber > 1 &&
      explicitSeason === null &&
      episodeYear &&
      (!year || episodeYear > year) &&
      new RegExp(`\\(${episodeYear}\\)`).test(releaseTitle);
    // Solo usar episodeNumber relativo si es Temporada 1, nombra explícitamente esa temporada ("4th Season - 10") o lleva el año de la temporada posterior ("(2023) - 07")
    if (
      seasonNumber === 1 ||
      explicitSeason === seasonNumber ||
      matchesLaterSeasonYear ||
      (hasFinalSeason && seasonNumber === totalRegularSeasons)
    ) {
      candidates.add(episodeNumber);
    }
    // Si el torrent NO menciona ninguna temporada específica (numeración continua estilo Naruto/One Piece), usar absNumber o episodeNumber >= 100
    if (explicitSeason === null && !hasFinalSeason) {
      if (absNumber) candidates.add(absNumber);
      if (episodeNumber >= 100) candidates.add(episodeNumber);
    }

    const titleNoParenYears =
      episodeNumber < 1900 ? titleWithoutCrc.replace(/[\(\[](?:19|20)\d{2}[\)\]]/g, ' ') : titleWithoutCrc;
    for (const num of candidates) {
      const n2 = pad2(num);
      const n3 = String(num).padStart(3, '0');
      const animeEpRe = new RegExp(
        `(?:\\s-\\s*|\\[|\\bep(?:isode)?[\\s._-]*|\\s)(?:0*${num}|${n2}|${n3})(?:v\\d)?(?:\\s|\\]|\\[|\\(|\\.|$)`,
        'i'
      );
      if (animeEpRe.test(titleNoParenYears)) {
        return { matched: true, isPack: isExplicitMultiEpPack };
      }
      if (numberInRangePattern(titleWithoutCrc, num)) {
        return { matched: true, isPack: true };
      }
    }
  }

  // 3. ¿Es un Pack de Temporada o Serie Completa?
  const hasExplicitEpisodeRange = /\b0*\d{1,4}\s*[-_~]\s*0*\d{1,4}\b/.test(releaseTitle);
  const seasonPackPatterns = [
    new RegExp(`\\b(s${s2}|season\\s*0*${seasonNumber}|temporada\\s*0*${seasonNumber}|box\\s*0*${seasonNumber})\\b`, 'i'),
    /\b(complete|completa|batch|integrale|full\s*season)\b/i,
  ];
  const hasOtherEpisodeTag =
    /\bs\d{1,2}e\d{1,4}\b|\b\d{1,2}x\d{1,4}\b|\s-\s*\d{1,4}(?:v\d)?(?=\s|\[|\(|\.)|\bep(?:isode)?[\s._-]*\d{1,4}\b/i.test(
      releaseTitle
    );
  const isMultiSeasonCompletePack = /\bs0*1\s*[-~]\s*s?0*[2-9]\b|\bcomplete\s+series\b|\bserie\s+completa\b/i.test(
    releaseTitle
  );

  if (
    !hasExplicitEpisodeRange &&
    (!hasOtherEpisodeTag || isExplicitMultiEpPack) &&
    seasonPackPatterns.some((re) => re.test(releaseTitle))
  ) {
    if (explicitSeason === seasonNumber) {
      return { matched: true, isPack: true };
    }
    if (explicitSeason === null && (seasonNumber === 1 || isMultiSeasonCompletePack)) {
      return { matched: true, isPack: true };
    }
  }

  return { matched: false, isPack: false };
}

function qualityPreferenceScore(resolution = 'SD', seeders = 1, prefQuality = '1080p', { allLanguages = false, sizeBytes = 0 } = {}) {
  if (allLanguages) {
    if (resolution === '1080p') return 130;
    if (resolution === '4K') return seeders <= 3 ? 60 : 120;
    if (resolution === '720p') return 95;
    return 30;
  }

  const q = String(prefQuality || '1080p').toLowerCase();
  if (q === 'best') {
    if (resolution === '4K') return seeders <= 1 ? 185 : 390;
    if (resolution === '1080p') return seeders <= 1 ? 145 : 270;
    if (resolution === '720p') return 85;
    return 25;
  }
  if (q === '4k') {
    if (resolution === '4K') return 330;
    if (resolution === '1080p') return 165;
    if (resolution === '720p') return 80;
    return 20;
  }
  if (q === '720p') {
    let base = 55;
    if (resolution === '720p') base = 260;
    else if (resolution === '1080p') base = 110;
    else if (resolution === '4K') base = -70;
    if (sizeBytes > 0 && sizeBytes <= 3.5 * 1024 ** 3) base += 30;
    else if (sizeBytes > 8 * 1024 ** 3) base -= 80;
    return base;
  }
  if (q === 'sd') {
    if (resolution === 'SD') return 260;
    if (resolution === '720p') return 120;
    if (resolution === '1080p') return 45;
    return -110;
  }

  // Por defecto: '1080p' (Equilibrio ideal calidad / espacio en disco)
  if (resolution === '1080p') return seeders <= 1 ? 145 : 230;
  if (resolution === '720p') return 95;
  if (resolution === '4K') return seeders <= 3 ? 35 : 85;
  return 25;
}

function matchAudioPreferenceTier(langInfo, prefCode, { isAnime = false, mediaType = 'tv', allowExternalSubFallback = false, isCam = false } = {}) {
  if (!prefCode || prefCode === 'none') return false;
  if (prefCode === 'any') return true;
  if (prefCode === 'es-ES') return langInfo.hasExplicitCastellano;
  if (prefCode === 'es-419') return langInfo.hasExplicitLatino;
  if (prefCode === 'ja') {
    return (
      langInfo.hasJapaneseAudio ||
      (!langInfo.hasEngDubOnly &&
        !langInfo.hasExplicitCastellano &&
        !langInfo.hasExplicitLatino &&
        (langInfo.hasMultiSub ||
          langInfo.hasSpanishSub ||
          (isAnime && mediaType === 'movie' && allowExternalSubFallback && !isCam && !langInfo.hasEnglishAudio)))
    );
  }
  if (prefCode === 'en') return langInfo.hasEnglishAudio;
  if (prefCode === 'multi') return langInfo.hasMultiAudio;
  return false;
}

function matchSubtitlePreferenceTier(langInfo, prefCode) {
  if (!prefCode || prefCode === 'none') return false;
  if (prefCode === 'off' || prefCode === 'any') return true;
  if (prefCode === 'es-ES' || prefCode === 'es-419') return langInfo.hasSpanishSub || langInfo.hasMultiSub;
  if (prefCode === 'en') return langInfo.hasEnglishSub || langInfo.hasMultiSub;
  return false;
}

/**
 * Puntúa y filtra candidatos según el Perfil de Preferencias del usuario
 * (o devuelve TODOS los idiomas etiquetados cuando `allLanguages: true` para la Lupa 🔍).
 */
export function scoreAndFilterCandidates(candidates, context) {
  const {
    isAnime,
    mediaType, // 'movie' | 'tv'
    acceptedTitles = [],
    year = null,
    seasonNumber = 1,
    episodeNumber = 1,
    absNumber = null,
    seasonRelEp = null,
    totalRegularSeasons = 0,
    seasonTitle = '',
    episodeTitle = '',
    episodeYear = null,
    rejectedHashes = [],
    allowExternalSubFallback = false,
    matchedByImdb = false,
    allLanguages = false,
    preferences = DEFAULT_PREFERENCES,
    statsOut = null,
  } = context;

  const profile = isAnime
    ? { ...DEFAULT_PREFERENCES.anime, ...(preferences?.anime || {}) }
    : { ...DEFAULT_PREFERENCES.regular, ...(preferences?.regular || {}) };

  const stats = statsOut || {
    raw: 0,
    noSeeds: 0,
    rejectedHash: 0,
    titleMismatch: 0,
    episodeOrYearMismatch: 0,
    languageRejected: 0,
    qualityRejected: 0,
    accepted: 0,
  };

  const rejectedSet = new Set((rejectedHashes || []).map((h) => String(h).toLowerCase()));
  const scored = [];

  for (const cand of candidates) {
    stats.raw++;
    const title = cand.title || '';
    if (!title) continue;
    if ((cand.seeders || 0) <= 0) {
      stats.noSeeds++;
      continue;
    }
    const candExtKey = cand.extId ? `ext:${String(cand.extId).toLowerCase()}` : null;
    const candSinSitioKey = cand.sinsitioId ? `sinsitio:${String(cand.sinsitioId).toLowerCase()}` : null;
    if (
      (cand.infoHash && rejectedSet.has(cand.infoHash.toLowerCase())) ||
      (candExtKey && rejectedSet.has(candExtKey)) ||
      (candSinSitioKey && rejectedSet.has(candSinSitioKey))
    ) {
      stats.rejectedHash++;
      continue;
    }

    const isExactImdbStream = Boolean(cand.matchedExactImdbEpisode || matchedByImdb);
    const ANCHOR_STOP = new Set(['the', 'and', 'for', 'with', 'from', 'los', 'las', 'del', 'con', 'una', 'por', 'para', 'que']);
    const matchesDistinctiveAnchor = (() => {
      const relWords = new Set(
        normalizeText(title)
          .split(' ')
          .filter((w) => w.length >= 3 && !ANCHOR_STOP.has(w))
      );
      return acceptedTitles.some((at) => {
        const uniqueWords = [
          ...new Set(
            normalizeText(cleanSearchQueryTitle(at))
              .split(' ')
              .filter((w) => w.length >= 3 && !ANCHOR_STOP.has(w))
          ),
        ];
        if (uniqueWords.length === 0) return false;
        const matched = uniqueWords.filter((w) => relWords.has(w));
        const longestLen = Math.max(...uniqueWords.map((w) => w.length));
        return matched.length >= Math.min(2, uniqueWords.length) && matched.some((w) => w.length >= Math.min(4, longestLen));
      });
    })();
    const isTrustedRegionalImdbTracker =
      isExactImdbStream &&
      /\b(mejortorrent|wolfmax|dontorrent|cinecalidad|peerflix|pelispanda|torrenflix)/i.test(String(cand.source || '')) &&
      matchesDistinctiveAnchor;

    if (
      !isTrustedRegionalImdbTracker &&
      acceptedTitles.length > 0 &&
      !matchesTitle(title, acceptedTitles, { mediaType, isAnime, seasonTitle })
    ) {
      stats.titleMismatch++;
      continue;
    }

    let isPack = false;
    let exactOvaMatch = false;
    if (mediaType === 'tv') {
      // Bloquear packs de sagas de películas mal enlazados bajo IMDb de serie (ej. "HARRY POTTER SERIES 1-7/1-8 BluRay" en serie de 1 temporada)
      // y releases con año estrictamente anterior al estreno de la serie (ej. "(2021)" o "(2002)" en serie estrenada en 2026)
      const movieSagaRangeMatch = title.match(
        /(?<![a-z0-9])(?:series|movies?|films?)[\s._-]*1\s*[-~]\s*([2-9]\d?)(?![a-z0-9])/i
      );
      const hasExplicitTvEpMarker =
        /(?<![a-z0-9])(?:s\d{1,2}[\s._-]*e\d{1,4}|\d{1,2}x\d{1,4}|cap(?:itulo)?\.?\s*\d{2,4}|temporada\s*\d+|season\s*\d+)(?![a-z0-9])/i.test(
          title
        );
      if (
        movieSagaRangeMatch &&
        !hasExplicitTvEpMarker &&
        totalRegularSeasons > 0 &&
        Number(movieSagaRangeMatch[1]) > totalRegularSeasons
      ) {
        stats.episodeOrYearMismatch++;
        continue;
      }
      if (!isAnime && year) {
        const tvTitleOwnYears = new Set(
          acceptedTitles.flatMap((t) => (String(t || '').match(/(?<![a-z0-9])(?:19|20)\d{2}(?![a-z0-9])/g) || []).map(Number))
        );
        const tvYears = [...title.matchAll(/(?<![a-z0-9])(19\d{2}|20\d{2})(?![a-z0-9])/g)]
          .map((m) => Number(m[1]))
          .filter((y) => !tvTitleOwnYears.has(y));
        if (tvYears.length > 0 && tvYears.every((y) => y < year - 1)) {
          stats.episodeOrYearMismatch++;
          continue;
        }
      }

      if (
        isMismatchedSpanishTvSeasonSplit(title, cand.source, {
          isAnime,
          seasonNumber,
          episodeNumber,
          absNumber,
          episodeYear,
        })
      ) {
        stats.episodeOrYearMismatch++;
        continue;
      }

      if (cand.matchedExactImdbEpisode) {
        const { explicitSeason, hasFinalSeason, hasArcNamedSubSeason } = extractExplicitSeasonInfo(
          title,
          acceptedTitles
        );
        const isLongEp = episodeNumber >= 100 || (absNumber && absNumber >= 100);
        const hasExactLongEpisodeTag =
          episodeNumber >= 100 &&
          (new RegExp(`\\bs\\d{1,2}[\\s._-]*e0*${episodeNumber}(?!\\d)`, 'i').test(title) ||
            numberInRangePattern(title, episodeNumber));
        // Evitar desfase TVDB vs TMDB en Torrentio (ej. One Piece S22E1155 donde TVDB 22:67 devuelve 1152, o Black Clover S02E10 devolviendo ep 161)
        const titleOwnNums = new Set(
          acceptedTitles.flatMap((t) => (String(t || '').match(/\b\d{3,4}\b/g) || []).map(Number))
        );
        const shouldCheckLongEp = episodeNumber >= 100 || (isAnime && absNumber >= 100 && explicitSeason === null);
        const longEpNums = shouldCheckLongEp
          ? extractExplicitLongEpisodeNumbers(title).filter((n) => !titleOwnNums.has(n))
          : [];
        const hasShiftedImdbLongEp =
          longEpNums.length > 0 &&
          !longEpNums.includes(episodeNumber) &&
          (!absNumber || !longEpNums.includes(absNumber)) &&
          !numberInRangePattern(title, episodeNumber) &&
          (!absNumber || !numberInRangePattern(title, absNumber));
        const hasBareSeasonOneLeak = isBareSeasonOneAnimeMismatch(title, {
          isAnime,
          seasonNumber,
          episodeNumber,
          absNumber,
          episodeYear,
          explicitSeason,
          hasFinalSeason,
          acceptedTitles,
        });

        const parenYear =
          isAnime &&
          !isLongEp &&
          episodeYear &&
          explicitSeason === null &&
          !/\b(?:19|20)\d{2}\s*[-~]\s*(?:19|20)\d{2}\b/.test(title)
            ? title.match(/\((19\d{2}|20\d{2})\)/)
            : null;
        // En Temporada 0 (Especiales), bloquear películas cinematográficas ajenas y años desfasados aunque vengan por IMDb/Meteor
        const isWrongS0Movie =
          seasonNumber === 0 && !isStandaloneMovieSpecialTitle(episodeTitle) && isTheatricalMovieRelease(title);
        const s0SpecialMarker =
          seasonNumber === 0 && /\b(?:sp\s*\d|ova|oad|special|recap)\b|\b\d{1,2}\.5\b/i.test(title);
        const s0YearMatch =
          seasonNumber === 0 && episodeYear
            ? title.match(/\b(19\d{2}|20\d{2})\b/)
            : null;
        const hasWrongS0Year = Boolean(
          s0YearMatch &&
            Math.abs(Number(s0YearMatch[1]) - episodeYear) > 1 &&
            !acceptedTitles.some((at) => String(at || '').includes(s0YearMatch[1]))
        );
        // Detectar subcarpetas de otra temporada dentro de packs multi-temporada en Torrentio (ej. "Pokemon S01-21 | Pokemon Seasons 20-/S20v2/...")
        const subFolderSeasonMatch = title.match(/\/s0*(\d{1,2})(?:v\d)?\//i);
        const hasWrongSubFolderSeason =
          seasonNumber > 0 &&
          !hasExactLongEpisodeTag &&
          subFolderSeasonMatch &&
          Number(subFolderSeasonMatch[1]) !== seasonNumber;

        if (
          hasShiftedImdbLongEp ||
          hasBareSeasonOneLeak ||
          hasWrongSubFolderSeason ||
          isWrongS0Movie ||
          hasWrongS0Year ||
          (parenYear && Math.abs(Number(parenYear[1]) - episodeYear) > 1) ||
          (seasonNumber === 0 &&
            (((explicitSeason !== null && explicitSeason > 0) && !s0SpecialMarker) ||
              hasFinalSeason ||
              hasArcNamedSubSeason)) ||
          (seasonNumber > 0 && hasArcNamedSubSeason && seasonNumber < totalRegularSeasons) ||
          (seasonNumber > 0 && !hasExactLongEpisodeTag && explicitSeason !== null && explicitSeason !== seasonNumber) ||
          (seasonNumber > 0 &&
            hasFinalSeason &&
            (seasonNumber === 1 || (totalRegularSeasons > 1 && seasonNumber < totalRegularSeasons)))
        ) {
          stats.episodeOrYearMismatch++;
          continue;
        }
        if (seasonNumber === 0) {
          const epCheckZero = classifyEpisodeMatch(title, {
            seasonNumber: 0,
            episodeNumber,
            absNumber,
            seasonRelEp,
            isAnime,
            totalRegularSeasons,
            episodeTitle,
            year,
            episodeYear,
            acceptedTitles,
          });
          exactOvaMatch = Boolean(epCheckZero.exactOvaMatch);
        }
        isPack = Number.isInteger(cand.hintFileIndex);
      } else {
        const epCheck = classifyEpisodeMatch(title, {
          seasonNumber,
          episodeNumber,
          absNumber,
          seasonRelEp,
          isAnime,
          totalRegularSeasons,
          episodeTitle,
          year,
          episodeYear,
          acceptedTitles,
        });
        if (!epCheck.matched) {
          stats.episodeOrYearMismatch++;
          continue;
        }
        isPack = epCheck.isPack;
        exactOvaMatch = Boolean(epCheck.exactOvaMatch);
      }
    } else {
      // En películas: bloquear capítulos o temporadas de series ("S02", "2nd Season", "- 09 [1080p]", "solo-leveling-09-1080p", "Batch", "Mugen Train Arc") y archivos diminutos
      const hasExplicitMovieToken = /\b(movie|pel[ií]cula|film|gekijou?[\s-]*ban|theatrical)\b/i.test(title);
      const standaloneDashEpMatch = !hasExplicitMovieToken
        ? title.match(
            /(?:\s-\s*|(?<=[a-z0-9])-)(\d{1,3})(?:v\d)?(?=(?:\s*[\[(]|[\s._-]+(?:2160p|1080p|720p|480p|cr\b|web|bd|bluray|aac|avc|hevc|x26[45]|lat|cast|jap|sub)))/i
          )
        : null;
      const standaloneEpNum = standaloneDashEpMatch ? Number(standaloneDashEpMatch[1]) : NaN;
      const hasStandaloneAnimeEpisodeDash = Boolean(
        standaloneDashEpMatch &&
          Number.isFinite(standaloneEpNum) &&
          standaloneEpNum >= 1 &&
          ![264, 265, 480, 576, 720].includes(standaloneEpNum) &&
          !acceptedTitles.some((at) =>
            new RegExp(`\\b0*${standaloneEpNum}(?!\\d)`, 'i').test(cleanSearchQueryTitle(at))
          )
      );
      if (
        /\b(s0*[1-9]\d?(?:[\s._-]*e\d{1,3}|\b)|\d{1,2}x\d{1,3}(?:x\d{1,3})*|temporada\s*\d+|cap(?:itulo)?\.?\s*\d{2,4}|\bova\b|\boad\b|season\s*\d+|(?:\d+(?:st|nd|rd|th)|first|second|third|fourth|fifth|final)\s+season|\bbatch\b|\bcompleta\b|\bmugen\s+train\s+arc\b)\b/i.test(
          title
        ) ||
        hasStandaloneAnimeEpisodeDash ||
        /\b0[1-9]\.(?:mp4|mkv|avi)\b/i.test(title) ||
        (!isAnime && cand.sizeBytes > 0 && cand.sizeBytes < 350_000_000)
      ) {
        stats.episodeOrYearMismatch++;
        continue;
      }

      // Incluso en trackers regionales por IMDb (ej. PeerflixBot "War Of The Worlds Revival (2025)"), bloquear películas con subtítulo/prefijo ajeno
      if (isTrustedRegionalImdbTracker && acceptedTitles.length > 0 && !matchesTitle(title, acceptedTitles, { mediaType: 'movie', isAnime })) {
        const movieAllowedWords = new Set(
          acceptedTitles.flatMap((at) => normalizeText(cleanSearchQueryTitle(at)).split(' ').filter(Boolean))
        );
        const hasAlienMovieWord = acceptedTitles.some((at) =>
          hasUnexpectedMovieTitleWords(title, normalizeText(cleanSearchQueryTitle(at)), movieAllowedWords)
        );
        if (hasAlienMovieWord) {
          stats.titleMismatch++;
          continue;
        }
      }

      if (year) {
        const yearMatch = title.match(/\b(19\d{2}|20\d{2})\b/);
        if (yearMatch && Math.abs(Number(yearMatch[1]) - year) > 1) {
          stats.episodeOrYearMismatch++;
          continue;
        }
      }

      const isSpanishRegionalMovieTracker =
        cand.matchedExactImdbEpisode &&
        /\b(mejortorrent|wolfmax|dontorrent|peerflix|pelispanda|torrenflix)/i.test(String(cand.source || ''));
      if (!isSpanishRegionalMovieTracker && !matchesMovieDistinctiveSubtitle(title, acceptedTitles, year)) {
        stats.episodeOrYearMismatch++;
        continue;
      }
    }

    const langInfo = inspectReleaseLanguages(title);
    const prefQuality = String(profile.videoQuality || '1080p').toLowerCase();
    const allowQualityFallback = profile.allowQualityFallback !== false;
    let score = 0;
    let usedExternalSubFallback = false;

    if (allLanguages) {
      // MODO LUPA 🔍: No descartar ningún idioma, subtítulo ni resolución; devolver todas las opciones etiquetadas
      if (langInfo.hasExplicitCastellano) score += 150;
      if (langInfo.hasSpanishSub) score += 120;
      if (RAW_DISC_RE.test(title)) score -= 400;
    } else {
      // Descartar estructuras crudas de disco (BDMV / ISO / DVD5) que no son un archivo de vídeo reproducible directo
      if (RAW_DISC_RE.test(title)) {
        stats.episodeOrYearMismatch++;
        continue;
      }

      // MODO DESCARGA AUTOMÁTICA: Aplicar primero el Perfil de Idioma y Subtítulos (Primario > Secundario > Otros)
      if (isAnime && ANIME_RAW_RE.test(title) && !allowExternalSubFallback) {
        stats.languageRejected++;
        continue;
      }

      // En no-anime, si el usuario solo quiere Castellano (sin Latino ni VOSE), bloquear falsos positivos
      if (!isAnime && profile.audioPrimary === 'es-ES' && profile.audioSecondary === 'none') {
        if ((langInfo.hasExplicitLatino && !langInfo.hasExplicitCastellano) || langInfo.isVoseOnly) {
          stats.languageRejected++;
          continue;
        }
      }

      const isCam = CAM_RE.test(title);
      const audioMatchCtx = { isAnime, mediaType, allowExternalSubFallback, isCam };
      let audioTierScore = 0;
      let matchedAudioCode = null;
      if (matchAudioPreferenceTier(langInfo, profile.audioPrimary, audioMatchCtx)) {
        audioTierScore = 650;
        if (profile.audioPrimary === 'es-ES') {
          if (langInfo.hasVerifiedCastellano) audioTierScore += 180;
          else if (langInfo.isUnverifiedMegaMulti) audioTierScore -= 520;
          else if (langInfo.hasProbedAudio && !langInfo.hasExplicitLatino) audioTierScore += 120;
          else if (langInfo.hasEuropeanMultiAudio) audioTierScore += 90;
        }
        matchedAudioCode = profile.audioPrimary;
      } else if (matchAudioPreferenceTier(langInfo, profile.audioSecondary, audioMatchCtx)) {
        audioTierScore = 380;
        matchedAudioCode = profile.audioSecondary;
      } else if (matchAudioPreferenceTier(langInfo, profile.audioOther, audioMatchCtx)) {
        audioTierScore = 180;
        matchedAudioCode = profile.audioOther;
      }

      if (audioTierScore === 0) {
        stats.languageRejected++;
        continue;
      }

      // Evaluar subtítulos requeridos según perfil y la excepción para doblaje en Castellano.
      const audioIsAlreadySpanish = matchedAudioCode === 'es-ES' && profile.allowSpanishAudioWithoutSubs;

      let subTierScore = 0;
      if (profile.subPrimary === 'off' || audioIsAlreadySpanish) {
        subTierScore = 200;
      } else if (matchSubtitlePreferenceTier(langInfo, profile.subPrimary)) {
        const isGenericUnverifiedMultiSub =
          langInfo.hasMultiSub && !langInfo.hasVerifiedSpanishInMultiSub && !langInfo.isVoseOnly;
        subTierScore = langInfo.isCrunchyrollImplicitSub ? 225 : isGenericUnverifiedMultiSub ? 220 : 300;
        if (/\b(erai-raws|toonshub|castellano|es-es)\b/i.test(title)) subTierScore += 35;
        if (/\b(multisub|multi-subs|multi[\s._-]*subs?|multiple[\s._-]*subtitle)\b/i.test(title)) subTierScore += 65;
      } else if (matchSubtitlePreferenceTier(langInfo, profile.subSecondary)) {
        subTierScore = 200;
      } else if (matchSubtitlePreferenceTier(langInfo, profile.subOther)) {
        subTierScore = 100;
      } else if (
        isAnime &&
        profile.allowSpanishAudioWithoutSubs &&
        langInfo.hasExplicitCastellano &&
        (profile.audioSecondary === 'es-ES' || profile.audioOther === 'es-ES')
      ) {
        // ffprobe puede aceptar el doblaje aunque el nombre del archivo también anuncie audio japonés.
        subTierScore = 200;
        audioTierScore = profile.audioSecondary === 'es-ES' ? 380 : 180;
      } else if (allowExternalSubFallback) {
        subTierScore = 40;
        usedExternalSubFallback = true;
      }

      if (subTierScore === 0) {
        stats.languageRejected++;
        continue;
      }

      // Evaluar calidad estricta DESPUÉS de validar idioma/subtítulos para saber cuántas copias válidas en idioma se descartaron por resolución
      if (!allowQualityFallback && prefQuality !== 'best') {
        const expectedResMap = { '4k': '4K', '1080p': '1080p', '720p': '720p', sd: 'SD' };
        const expectedRes = expectedResMap[prefQuality];
        if (expectedRes && langInfo.resolution !== expectedRes) {
          stats.qualityRejected = (stats.qualityRejected || 0) + 1;
          continue;
        }
      }

      score += audioTierScore + subTierScore;
      if (usedExternalSubFallback) score -= 240;
    }

    if (CAM_RE.test(title)) score -= 550;
    if (/anidex/i.test(String(cand.source || ''))) score -= 120;
    if (cand.source === 'nyaa.si' || cand.source === 'nekobt') score += 30;
    else if (/tokyotosho/i.test(String(cand.source || ''))) score -= 20;
    if (mediaType === 'tv' && seasonNumber === 0 && exactOvaMatch) score += 200;

    const wants4k = prefQuality === 'best' || prefQuality === '4k';
    score += qualityPreferenceScore(langInfo.resolution, cand.seeders || 1, prefQuality, {
      allLanguages,
      sizeBytes: cand.sizeBytes || 0,
    });
    score += Math.round(Math.log2((cand.seeders || 1) + 1) * 36);
    if ((cand.liveVerifiedSeeds || 0) > 0) score += 260;

    if (isPack && !Number.isInteger(cand.hintFileIndex)) score -= 35;
    if (mediaType === 'tv') {
      const isTvRemux = /\b(bdremux|uhdremux|remux|fullbluray|bd50|bd25)\b/i.test(title);
      const isSingleEpSize = !isPack || Number.isInteger(cand.hintFileIndex);
      if (isTvRemux || (isSingleEpSize && cand.sizeBytes > 12 * 1024 ** 3)) {
        score -= 320; // Evitar que un único capítulo BDRemux de 25-35 GB llene los 120 GB con la ventana [N-1, N, N+1]
      } else if (isSingleEpSize && cand.sizeBytes > (wants4k ? 9.5 : 5.5) * 1024 ** 3) {
        score -= 120;
      }
    }
    if (mediaType === 'movie') {
      const isRemux = /\b(bdremux|uhdremux|remux|fullbluray|bd50|bd25)\b/i.test(title);
      if (year && !allLanguages) {
        const movieYearMatch = title.match(/\b(19\d{2}|20\d{2})\b/);
        const confirmsExactMovieYear = Boolean(movieYearMatch && Number(movieYearMatch[1]) === year);
        if (confirmsExactMovieYear || /\btmdbid-\d+\b/i.test(title)) {
          score += 120;
        } else if (!movieYearMatch && !isExactImdbStream) {
          // Evitar que remakes antiguos sin año en búsquedas por texto (ej. "La guerra de los mundos [4K UHDrip]" de 2005/1953) superen a copias confirmadas del año exacto
          score -= 90;
        }
      }
      if (wants4k) {
        if (cand.sizeBytes > 42 * 1024 ** 3 || (/\b(fullbluray|bd50)\b/i.test(title) && cand.sizeBytes > 32 * 1024 ** 3)) {
          score -= 140;
        } else if (!isAnime && cand.sizeBytes >= 2 * 1024 ** 3 && cand.sizeBytes <= 28 * 1024 ** 3) {
          score += 65;
        }
      } else if (isRemux || cand.sizeBytes > 24 * 1024 ** 3) {
        score -= 340; // Proteger el disco de 120 GB frente a BDRemux de 35-60 GB salvo que sea la única copia
      } else if (cand.sizeBytes > 15 * 1024 ** 3) {
        score -= 140;
      } else if (!isAnime && cand.sizeBytes >= 1.4 * 1024 ** 3 && cand.sizeBytes <= 13 * 1024 ** 3) {
        score += 65; // Tamaño ideal 1080p / MicroHD / BluRay Rip rápido y nítido
      }
      if (isAnime && cand.sizeBytes >= 900 * 1024 ** 2 && cand.sizeBytes <= (wants4k ? 12 : 4.5) * 1024 ** 3) score += 40;
      if (isAnime && /\b(movie|gekijou?[\s-]*ban|theatrical)\b/i.test(title)) score += 55;
      if (isAnime && !wants4k && cand.sizeBytes > 5 * 1024 ** 3 && (cand.seeders || 0) < 15) score -= 45;
    }

    scored.push({
      ...cand,
      isPack,
      score,
      usedExternalSubFallback,
      resolution: langInfo.resolution,
      codecTags: langInfo.codecTags,
      displayTitle: langInfo.displayTitle,
      subFileTitle: langInfo.subFileTitle,
      languageBadges: langInfo.badges,
    });
  }

  stats.accepted = (stats.accepted || 0) + scored.length;
  return scored.sort((a, b) => b.score - a.score);
}

/**
 * Selecciona el archivo exacto de vídeo dentro de un torrent (soportando hintFileIndex de Torrentio o Packs)
 */
export function selectEpisodeFileFromTorrent(
  files = [],
  { seasonNumber, episodeNumber, absNumber, seasonRelEp = null, isAnime, episodeYear = null, hintFileIndex = null }
) {
  const videoFiles = files.filter(
    (f) => VIDEO_EXT_RE.test(f.name) && !/\b(sample|trailer|ncop|nced|creditless|pv)\b/i.test(f.name)
  );
  if (videoFiles.length === 0) return null;
  if (videoFiles.length === 1) return videoFiles[0];

  if (Number.isInteger(hintFileIndex)) {
    const exactHint = files.find((f) => f.index === hintFileIndex && VIDEO_EXT_RE.test(f.name));
    if (exactHint) return exactHint;
  }

  const e2 = pad2(episodeNumber);

  const patterns = [
    new RegExp(`s0*${seasonNumber}[\\s._-]*e0*${episodeNumber}(?!\\d)`, 'i'),
    new RegExp(`0*${seasonNumber}x0*${episodeNumber}(?!\\d)`, 'i'),
    new RegExp(`cap(?:itulo)?\\.?[\\s._-]*0*${seasonNumber}${e2}(?!\\d)`, 'i'),
  ];
  if (episodeNumber >= 100) {
    patterns.push(new RegExp(`s\\d{1,2}[\\s._-]*e0*${episodeNumber}(?!\\d)`, 'i'));
  }
  if (seasonRelEp && seasonRelEp !== episodeNumber) {
    patterns.push(new RegExp(`s0*${seasonNumber}[\\s._-]*e0*${seasonRelEp}(?!\\d)`, 'i'));
  }

  for (const re of patterns) {
    const found = videoFiles.find((f) => re.test(f.name));
    if (found) return found;
  }

  // En Temporada 0 (OVAs / Especiales / Extras): buscar dentro de subcarpetas Extras/Specials/OVAs sin confundir con capítulos regulares
  if (seasonNumber === 0) {
    const specialFiles = videoFiles.filter((f) =>
      /(?:^|\/)(?:extras?|specials?|ovas?|oads?)\/|\b(?:ova|oad|special|mini|sp)\b/i.test(f.name)
    );
    const s0Patterns = [
      new RegExp(`s0*[01][\\s._-]*e0*${episodeNumber}(?!\\d)`, 'i'),
      new RegExp(`(?:ova|oad|special|mini|sp|-)[\\s._-]*0*${episodeNumber}(?!\\d)`, 'i'),
    ];
    for (const re of s0Patterns) {
      const found = specialFiles.find((f) => re.test(f.name));
      if (found) return found;
    }
    return specialFiles.length === 1 && episodeNumber === 1 ? specialFiles[0] : null;
  }

  const seasonMarkerRe = new RegExp(
    `(?:\\bs0*${seasonNumber}(?:e|\\b)|\\b(?:season|temporada|box)[\\s._-]*0*${seasonNumber}\\b|\\b0*${seasonNumber}(?:st|nd|rd|th)\\s+season\\b)`,
    'i'
  );

  // En Temporadas > 1 de Anime: NUNCA elegir un "- 06.mkv" relativo sin etiqueta de temporada (pertenecería a la Temporada 1);
  // pero si el número es absoluto (absNumber !== episodeNumber o numeración continua >= 100 como One Piece 1180), es único en toda la serie.
  const searchEntries = [];
  if (isAnime && seasonNumber > 1) {
    if ((absNumber && absNumber !== episodeNumber) || episodeNumber >= 100) {
      searchEntries.push({ num: absNumber || episodeNumber, requireSeasonInPath: false });
    }
    searchEntries.push({ num: episodeNumber, requireSeasonInPath: true });
    if (seasonRelEp && seasonRelEp !== episodeNumber) {
      searchEntries.push({ num: seasonRelEp, requireSeasonInPath: true });
    }
  } else {
    searchEntries.push({ num: episodeNumber, requireSeasonInPath: false });
    if (isAnime && absNumber && absNumber !== episodeNumber) {
      searchEntries.push({ num: absNumber, requireSeasonInPath: false });
    }
  }

  for (const { num, requireSeasonInPath } of searchEntries) {
    const n2 = pad2(num);
    const n3 = String(num).padStart(3, '0');
    const looseRe = new RegExp(
      `(?:^|[\\s._\\[-])(?:ep?[\\s._-]*)?(?:0*${num}|${n2}|${n3})(?:v\\d)?(?=[\\s._\\]\\(-]|\\.[a-z0-9]{2,4}$)`,
      'i'
    );
    const candidates = videoFiles.filter((f) => {
      if (requireSeasonInPath && !seasonMarkerRe.test(f.name)) return false;
      const base = f.name.split('/').pop() || f.name;
      return looseRe.test(base);
    });
    if (candidates.length === 1) return candidates[0];
    if (candidates.length > 1) {
      const inSeasonFolder = candidates.find((f) => seasonMarkerRe.test(f.name));
      if (inSeasonFolder) return inSeasonFolder;
      return candidates.sort((a, b) => (b.size || 0) - (a.size || 0))[0];
    }
  }

  // Respaldo seguro para packs de una sola temporada > 1 sin etiqueta "S02/S03" en los nombres de archivo individuales
  // (ej. "[CameEsp] Jujutsu Kaisen (2023) - 07.mkv" o "[Erai-raws] Jujutsu Kaisen: Shimetsu Kaiyuu - Zenpen - 05.mkv")
  if (isAnime && seasonNumber > 1 && videoFiles.length > 1 && videoFiles.length <= 36) {
    const hasConflictingSeasonTag = videoFiles.some((f) => {
      const m = f.name.match(/(?:\bs0*(\d{1,2})(?:[\s._-]*e\d|\b)|\b(?:season|temporada)\s*0*(\d{1,2})\b)/i);
      const sn = m ? Number(m[1] || m[2]) : null;
      return sn !== null && sn > 0 && sn !== seasonNumber;
    });
    const yearConfirm =
      episodeYear && videoFiles.some((f) => new RegExp(`\\(${episodeYear}\\)`).test(f.name));
    const hasArcSubInFiles = videoFiles.some((f) => {
      const base = (f.name.split('/').pop() || f.name).replace(/\[[^\]]*\]|\([^)]*\)/g, ' ');
      return /(?::|\s[-–—]\s)\s*[a-z]{4,}.*\s-\s*\d{2}(?:v\d)?(?=\s|\.)/i.test(base);
    });
    if (!hasConflictingSeasonTag && (yearConfirm || hasArcSubInFiles)) {
      const n2 = pad2(episodeNumber);
      const n3 = String(episodeNumber).padStart(3, '0');
      const looseRe = new RegExp(
        `(?:^|[\\s._\\[-])(?:ep?[\\s._-]*)?(?:0*${episodeNumber}|${n2}|${n3})(?:v\\d)?(?=[\\s._\\]\\(-]|\\.[a-z0-9]{2,4}$)`,
        'i'
      );
      const matches = videoFiles.filter((f) => looseRe.test(f.name.split('/').pop() || f.name));
      if (matches.length === 1) return matches[0];
    }
  }

  return null;
}

const ARCHIVE_MOVIE_EXT_RE = /\.(rar|zip)$/i;

export function selectMovieFileFromTorrent(files = [], hintFileIndex = null) {
  if (Number.isInteger(hintFileIndex)) {
    const exactHint = files.find((f) => f.index === hintFileIndex && VIDEO_EXT_RE.test(f.name));
    if (exactHint) return exactHint;
  }
  const videoFiles = files.filter(
    (f) => VIDEO_EXT_RE.test(f.name) && !/\b(sample|trailer|extras?)\b/i.test(f.name)
  );
  if (videoFiles.length > 0) {
    return [...videoFiles].sort((a, b) => (b.size || 0) - (a.size || 0))[0];
  }
  // Respaldo: torrents clásicos que contienen un único archivo .rar/.zip autónomo grande con la película dentro (excluyendo multi-volumen .partXX.rar / .r00)
  const hasSplitVolumes = files.some((f) => /\.part\d+\.rar$|\.r\d{2}$/i.test(f.name));
  if (!hasSplitVolumes) {
    const archiveFiles = files.filter((f) => ARCHIVE_MOVIE_EXT_RE.test(f.name) && (f.size || 0) >= 350_000_000);
    if (archiveFiles.length === 1) return archiveFiles[0];
  }
  return null;
}
