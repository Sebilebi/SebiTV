/**
 * Perfiles separados de preferencias de idioma, subtítulos y calidad de vídeo:
 * 1. Perfil Anime (Series, OVAs y Películas de Anime)
 * 2. Perfil Series y Películas (Cine comercial y series occidentales)
 */

const VALID_VIDEO_QUALITIES = new Set(['best', '4k', '1080p', '720p', 'sd']);
const DEFAULT_SUBTITLE_SIZE = 23;

export const UI_THEME_OPTIONS = {
  defaultTheme: 'netflix',
  themes: [
    {
      id: 'netflix',
      label: 'Netflix',
      badge: 'Predeterminado',
      accent: '#e50914',
      accent2: '#46d369',
      bg: '#141414',
      surface: '#181818',
      description: 'Hero inmersivo, Top 10 numerado, tarjetas 16:9 y mini-modal flotante en hover.',
    },
    {
      id: 'crunchyroll',
      label: 'Crunchyroll',
      badge: '1:1',
      accent: '#f47521',
      accent2: '#2abdbb',
      bg: '#000000',
      surface: '#23252b',
      description: 'Negro puro, cabecera #23252B, acento naranja #F47521 y pósteres verticales 2:3 con sinopsis en hover.',
    },
    {
      id: 'jellyfin',
      label: 'Jellyfin',
      badge: 'Original',
      accent: '#00a4dc',
      accent2: '#aa5cc3',
      bg: '#101010',
      surface: '#202020',
      description: 'Interfaz y estructura originales de Jellyfin 12 con el catálogo SebiTV integrado debajo.',
    },
  ],
};

const VALID_UI_THEMES = new Set(UI_THEME_OPTIONS.themes.map((t) => t.id));

export function normalizeUiTheme(raw, fallback = UI_THEME_OPTIONS.defaultTheme) {
  const val = String(raw || '').trim().toLowerCase();
  if (VALID_UI_THEMES.has(val)) return val;
  const fb = String(fallback || UI_THEME_OPTIONS.defaultTheme).trim().toLowerCase();
  return VALID_UI_THEMES.has(fb) ? fb : UI_THEME_OPTIONS.defaultTheme;
}

export const SEBIMEJORA_OPTIONS = {
  categories: [
    { key: 'movies', label: 'Películas' },
    { key: 'series', label: 'Series' },
    { key: 'anime', label: 'Anime' },
  ],
  fps: [
    { v: 'original', l: 'Original (Apagado)' },
    { v: '60', l: 'Fluido (60 FPS)' },
    { v: '120', l: 'Muy fluido (120 FPS)' },
    { v: 'display', l: 'Hz de pantalla' },
  ],
  quality: [
    { v: 'original', l: 'Original' },
    { v: '1080p', l: '1080p (Full HD)' },
    { v: '1440p', l: '2K (1440p)' },
    { v: '2160p', l: '4K (2160p)' },
    { v: 'screen', l: 'Resolución de tu pantalla' },
  ],
  defaults: {
    movies: { fps: 'original', quality: 'original' },
    series: { fps: 'original', quality: 'original' },
    anime: { fps: 'original', quality: 'original' },
  },
};

const VALID_SEBIMEJORA_FPS = new Set(SEBIMEJORA_OPTIONS.fps.map((o) => o.v));
const VALID_SEBIMEJORA_QUALITY = new Set(SEBIMEJORA_OPTIONS.quality.map((o) => o.v));

function normalizeSebiMejoraCategory(raw, fallback = { fps: 'original', quality: 'original' }) {
  const fps = String(raw?.fps ?? fallback?.fps ?? 'original').trim().toLowerCase();
  const quality = String(raw?.quality ?? fallback?.quality ?? 'original').trim().toLowerCase();
  return {
    fps: VALID_SEBIMEJORA_FPS.has(fps) ? fps : 'original',
    quality: VALID_SEBIMEJORA_QUALITY.has(quality) ? quality : 'original',
  };
}

export function normalizeSebiMejora(raw, defaults = SEBIMEJORA_OPTIONS.defaults) {
  return {
    movies: normalizeSebiMejoraCategory(raw?.movies, defaults.movies),
    series: normalizeSebiMejoraCategory(raw?.series, defaults.series),
    anime: normalizeSebiMejoraCategory(raw?.anime, defaults.anime),
  };
}

export const SUBTITLE_APPEARANCE_OPTIONS = {
  defaults: { font: 'Arial', size: DEFAULT_SUBTITLE_SIZE, color: '#ffffff', outlineColor: '#000000', outlineWidth: 2, position: 'bottom', bold: false },
  fonts: [
    { v: 'Arial', l: 'Trebuchet MS (Crunchyroll)', previewFamily: '"Trebuchet MS", "Liberation Sans", sans-serif' },
    { v: 'Liberation Serif', l: 'Con remates', previewFamily: '"Times New Roman", serif' },
    { v: 'Liberation Mono', l: 'Monoespaciada', previewFamily: '"Courier New", monospace' },
  ],
  positions: [{ v: 'bottom', l: 'Abajo' }, { v: 'middle', l: 'Centro' }, { v: 'top', l: 'Arriba' }],
  size: { min: 16, max: DEFAULT_SUBTITLE_SIZE * 2, scales: [1, 1.25, 1.5, 2] },
  outlineWidth: { min: 0, max: 4 },
};

function normalizeSubtitleAppearance(raw, defaults = SUBTITLE_APPEARANCE_OPTIONS.defaults) {
  const { fonts, positions, size, outlineWidth } = SUBTITLE_APPEARANCE_OPTIONS;
  const color = (value, fallback) => typeof value === 'string' && /^#[\da-f]{6}$/i.test(value) ? value.toLowerCase() : fallback;
  const integer = (value, bounds, fallback) => Number.isInteger(value) && value >= bounds.min && value <= bounds.max ? value : fallback;
  return {
    font: fonts.some(({ v }) => v === raw?.font) ? raw.font : defaults.font,
    size: integer(raw?.size, size, defaults.size),
    color: color(raw?.color, defaults.color),
    outlineColor: color(raw?.outlineColor, defaults.outlineColor),
    outlineWidth: integer(raw?.outlineWidth, outlineWidth, defaults.outlineWidth),
    position: positions.some(({ v }) => v === raw?.position) ? raw.position : defaults.position,
    bold: typeof raw?.bold === 'boolean' ? raw.bold : defaults.bold,
  };
}

export const DEFAULT_PREFERENCES = {
  uiTheme: UI_THEME_OPTIONS.defaultTheme,
  subtitleMode: 'custom',
  subtitleAppearance: SUBTITLE_APPEARANCE_OPTIONS.defaults,
  sebiMejora: SEBIMEJORA_OPTIONS.defaults,
  anime: {
    audioPrimary: 'ja', // 'ja' | 'es-ES' | 'es-419' | 'en' | 'any'
    audioSecondary: 'es-ES', // 'ja' | 'es-ES' | 'es-419' | 'en' | 'any' | 'none'
    audioOther: 'any', // 'ja' | 'es-ES' | 'es-419' | 'en' | 'any' | 'none'
    subPrimary: 'es-ES', // 'es-ES' | 'es-419' | 'en' | 'off' | 'any'
    subSecondary: 'es-419', // 'es-ES' | 'es-419' | 'en' | 'off' | 'any' | 'none'
    subOther: 'none', // 'es-ES' | 'es-419' | 'en' | 'off' | 'any' | 'none'
    allowSpanishAudioWithoutSubs: true, // Si está doblado al Castellano (ej. Doraemon), no exigir subtítulos
    videoQuality: '1080p', // 'best' | '4k' | '1080p' | '720p' | 'sd'
    allowQualityFallback: true, // Si no existe esa resolución en el idioma elegido, aceptar otra calidad disponible
  },
  regular: {
    audioPrimary: 'es-ES',
    audioSecondary: 'none',
    audioOther: 'none',
    subPrimary: 'off',
    subSecondary: 'none',
    subOther: 'none',
    allowSpanishAudioWithoutSubs: true,
    videoQuality: '1080p',
    allowQualityFallback: true,
  },
};

function normalizeProfile(defaults, raw = {}) {
  const merged = { ...defaults, ...(raw || {}) };
  const q = String(merged.videoQuality || defaults.videoQuality || '1080p').toLowerCase();
  merged.videoQuality = VALID_VIDEO_QUALITIES.has(q) ? q : '1080p';
  merged.allowQualityFallback = merged.allowQualityFallback !== false;
  merged.allowSpanishAudioWithoutSubs = Boolean(merged.allowSpanishAudioWithoutSubs);
  return merged;
}

function normalizePrefUserId(userId) {
  const clean = String(userId || '')
    .replace(/-/g, '')
    .trim()
    .toLowerCase();
  return clean && clean !== 'default' ? clean : null;
}

export function getPreferences(db, userId = null) {
  const uid = normalizePrefUserId(userId);
  const personal = uid ? db?.getSetting?.(`languagePreferences:${uid}`) : null;
  const raw = personal || db?.getSetting?.('languagePreferences');
  if (!raw) return structuredClone(DEFAULT_PREFERENCES);
  try {
    const parsed = JSON.parse(raw);
    return {
      uiTheme: normalizeUiTheme(personal ? parsed.uiTheme : parsed.uiTheme, DEFAULT_PREFERENCES.uiTheme),
      anime: normalizeProfile(DEFAULT_PREFERENCES.anime, parsed.anime),
      regular: normalizeProfile(DEFAULT_PREFERENCES.regular, parsed.regular),
      subtitleMode: personal && parsed.subtitleMode === 'original' ? 'original' : DEFAULT_PREFERENCES.subtitleMode,
      subtitleAppearance: normalizeSubtitleAppearance(personal ? parsed.subtitleAppearance : null),
      sebiMejora: normalizeSebiMejora(personal ? parsed.sebiMejora : null),
    };
  } catch {
    return structuredClone(DEFAULT_PREFERENCES);
  }
}

export function savePreferences(db, incoming = {}, userId = null) {
  const uid = normalizePrefUserId(userId);
  const current = getPreferences(db, uid);
  const next = {
    uiTheme: Object.hasOwn(incoming, 'uiTheme') ? normalizeUiTheme(incoming.uiTheme, current.uiTheme) : current.uiTheme,
    anime: normalizeProfile(current.anime, incoming.anime),
    regular: normalizeProfile(current.regular, incoming.regular),
    subtitleMode: ['custom', 'original'].includes(incoming.subtitleMode) ? incoming.subtitleMode : current.subtitleMode,
    subtitleAppearance: normalizeSubtitleAppearance(incoming.subtitleAppearance, current.subtitleAppearance),
    sebiMejora: incoming.sebiMejora ? normalizeSebiMejora(incoming.sebiMejora, current.sebiMejora) : current.sebiMejora,
  };
  if (uid) {
    db.setSetting(`languagePreferences:${uid}`, JSON.stringify(next));
  } else {
    db.setSetting('languagePreferences', JSON.stringify(next));
  }
  return next;
}

export function summarizeProfileRule(preferences = DEFAULT_PREFERENCES, isAnime = false) {
  const prof = isAnime
    ? normalizeProfile(DEFAULT_PREFERENCES.anime, preferences?.anime)
    : normalizeProfile(DEFAULT_PREFERENCES.regular, preferences?.regular);

  const audioMap = {
    ja: '🇯🇵 Audio Japonés',
    'es-ES': '🇪🇸 Audio Castellano',
    'es-419': '🇲🇽 Audio Latino',
    en: '🇬🇧 Audio Inglés',
    any: '🔓 Cualquier audio',
  };
  const subMap = {
    off: '🚫 Sin subtítulos',
    'es-ES': '💬 Sub Español',
    'es-419': '💬 Sub Latino',
    en: '💬 Sub Inglés',
    any: '💬 Sub Opcional',
  };
  const strict = !prof.allowQualityFallback && prof.videoQuality !== 'best';
  const qualityMap = {
    best: '✨ Mejor resolución (4K > 1080p)',
    '4k': strict ? '💎 Solo 4K UHD' : '💎 Calidad 4K UHD',
    '1080p': strict ? '🎯 Solo 1080p' : '🎯 Calidad 1080p',
    '720p': strict ? '⚡ Solo 720p' : '⚡ Calidad 720p',
    sd: strict ? '📦 Solo SD' : '📦 Calidad SD',
  };

  return `${audioMap[prof.audioPrimary] || '🔊 Audio'} • ${subMap[prof.subPrimary] || '💬 Subs'} • ${
    qualityMap[prof.videoQuality] || '🎯 Calidad 1080p'
  }`;
}

function parseCleanCandidateNames(rawTitle = '') {
  const stripped = String(rawTitle || '')
    .replace(/^(?:Torrentio|Peerflix|TorrentsDB|Meteor)[^—]*—\s*/i, '')
    .trim();
  const segments = stripped
    .split(/\s*\|\s*/)
    .map((s) => s.trim())
    .filter(
      (s) =>
        s &&
        !/^(?:👤|💾|⚙️|🔊|🌐|💬|📺)/.test(s) &&
        !/^(?:multi\s*subs?|dual\s*audio|[\u{1F1E6}-\u{1F1FF}\s/+•-]+)$/iu.test(s)
    );

  const displayTitle = segments[0] || stripped;
  const subFileTitle = segments.length > 1 && segments[1] !== displayTitle ? segments[1] : '';
  return { displayTitle, subFileTitle };
}

/**
 * Detecta qué audios, subtítulos y calidades anuncia el título/metadatos de un torrent
 * (usado tanto por el Scorer como por la Lupa 🔍 multi-idioma).
 */
export function inspectReleaseLanguages(rawTitle = '') {
  const t = String(rawTitle);

  // Metadatos verificados por MediaInfo/API (Meteor, NekoBT) que separan estrictamente audio (🔊🌐) de subtítulos (💬🌐)
  const probedAudioMatch = t.match(/🔊🌐\s*([^|\n]+)/);
  const probedSubMatch = t.match(/💬🌐\s*([^|\n]+)/);
  const hasProbedAudio = Boolean(probedAudioMatch);
  const hasProbedSubs = Boolean(probedSubMatch);
  const probedAudioText = probedAudioMatch ? probedAudioMatch[1] : '';
  const probedSubText = probedSubMatch ? probedSubMatch[1] : '';
  const tAudio = hasProbedSubs ? t.replace(/\s*\|\s*💬🌐[^|\n]+|💬🌐[^|\n]+/g, '') : t;

  const flagSource = hasProbedAudio ? probedAudioText : tAudio;
  const flagCount = (flagSource.match(/[\u{1F1E6}-\u{1F1FF}]{2}/gu) || []).length;
  const hasEsFlag = flagSource.includes('🇪🇸');
  const hasMxFlag = flagSource.includes('🇲🇽');
  const hasJpFlag = flagSource.includes('🇯🇵');
  const hasGbFlag = flagSource.includes('🇬🇧') || flagSource.includes('🇺🇸');
  const hasFrFlag = flagSource.includes('🇫🇷');
  const hasItFlag = flagSource.includes('🇮🇹');
  const hasDeFlag = flagSource.includes('🇩🇪');
  const hasPtFlag = flagSource.includes('🇵🇹') || flagSource.includes('🇧🇷');
  const hasRuFlag = flagSource.includes('🇷🇺');

  const strippedTitle = tAudio.replace(/^(?:Torrentio|Peerflix|TorrentsDB|Meteor)[^—]*—\s*/i, '');
  const filenamePart = strippedTitle.split('|')[0] || strippedTitle;
  const hasBracketedSubLangList =
    /\[(?:eng|ita|fre|fra|ger|deu|por|spa|spa-la)\]\s*\[(?:eng|ita|fre|fra|ger|deu|por|spa|spa-la)\]/i.test(
      filenamePart
    );
  const hasSubsBeforeLangs =
    /\b(?:subs?|subtitles?)[\s._:-]+(?:(?:eng|ita|fre|fra|ger|deu|por|spa|esp|lat)[\s._/-]+){1,4}(?:spa|esp)\b/i.test(
      filenamePart
    );
  const hasProbedEuropeanFlag =
    hasItFlag ||
    hasDeFlag ||
    hasRuFlag ||
    flagSource.includes('🇵🇹') ||
    flagSource.includes('🇳🇱') ||
    flagSource.includes('🇵🇱') ||
    flagSource.includes('🇨🇿');
  const hasEuropeanRegionBLang =
    hasProbedEuropeanFlag ||
    /\b(italian|italiano|\bita\b|german|deutsch|\bger\b|\bdeu\b|dutch|\bdut\b|\bnld\b|polish|\bpol\b|czech|\bcze\b|russian|\brus\b|portuguese|\bpal\b)\b/i.test(
      tAudio
    );
  const euroLangToken =
    '(?:ita|fre|fra|ger|deu|por|cze|pol|dut|nld|rus|hun|tur|rum|ron|dan|swe|nor|fin|gre|ell|eng|jpn|hin|kor|chi|zho|spa|esp)';
  const langChainMatches =
    filenamePart.match(new RegExp(`\\b${euroLangToken}(?:[\\s._/+-]+${euroLangToken}){1,12}\\b`, 'gi')) || [];
  // En releases europeos Región B (ej. MIRCrew "Ita Eng Spa h265 10bit SubS", SGF "Eng.Fre.Ger.Ita.Por.Spa"
  // o Meteor/NekoBT con MediaInfo verificado 🔊🌐 🇩🇪 🇮🇹 🇪🇸), la presencia de idioma europeo Región B + Spa/🇪🇸 identifica Castellano real.
  const hasEuropeanMultiAudio =
    (hasProbedAudio && hasEsFlag && hasProbedEuropeanFlag) ||
    (!hasBracketedSubLangList &&
      !hasSubsBeforeLangs &&
      !/\b(erai-raws|subsplease|toonshub|multiple[\s._-]*subtitles?|multi[\s._-]*subs?|msubs?|vostfr)\b/i.test(
        filenamePart
      ) &&
      langChainMatches.some(
        (chain) =>
          /\b(?:ita|ger|deu|por|cze|pol|dut|nld)\b/i.test(chain) && /\b(?:spa|esp)\b/i.test(chain)
      ) &&
      !/\b(?:spa|esp)(?:subs?|[\s._-]*subtitles?)\b/i.test(filenamePart));

  const isMultiSubWithoutMultiAudio =
    !hasEuropeanMultiAudio &&
    !hasProbedAudio &&
    /\b(multiple[\s._-]*subtitles?|multi[\s._-]*subs?|msubs?|erai-raws|subsplease|toonshub)\b/i.test(tAudio) &&
    !/\b(multi[\s._-]*audio|dual[\s._-]*audio|castellano)\b/i.test(tAudio);
  const isSpaSubTagInFilename =
    !hasEuropeanMultiAudio &&
    (hasSubsBeforeLangs ||
      isMultiSubWithoutMultiAudio ||
      /\b(?:spa|esp|spanish)[\s._-]*(?:[a-z0-9]+\s+){0,3}subs?\b/i.test(filenamePart));
  const hasFilenameSpaAudio =
    hasEuropeanMultiAudio ||
    (!isSpaSubTagInFilename && /\b(multi|dual|\bspa\b|\besp\b|spanish|castellano)\b/i.test(filenamePart));
  const isEnglishSceneWebDl =
    /\bwith\s+asl\b|-(?:kitsune|flux|ntb|ethel|successfulcrab|tepes|peculate|edith|fenix|rawr|cakes|ggwp|playweb)\b/i.test(
      tAudio
    );

  const hasExplicitCastellanoKeyword = /\b(castellano|espa[ñn]ol\s+de\s+espa[ñn]a|es-es)\b/i.test(tAudio);
  const hasSpanishTracker =
    /\b(dontorrent|mejortorrent|wolfa?max\w*|atomohd|pctnew|newpct\d*|pctmix|pctreload|lokotorrents|zonatorrent|pelispanda|grantorrent|zonapelis|sinsitio|torrenflix|atomixhq|divxtotal|elitetorrent|descargas2020|selecta[\s._-]*visi[oó]n|eth@n|bryan_122|mony2007)\b/i.test(
      tAudio
    );
  const hasVerifiedCastellano = hasExplicitCastellanoKeyword || hasSpanishTracker;

  // En releases internacionales en inglés o anime MultiSub (Erai-raws "[ENG][SPA-LA][SPA]"), Torrentio lista banderas de subtítulos, no audios doblados
  const flagsAreSubtitlesOnly =
    !hasProbedAudio &&
    (isMultiSubWithoutMultiAudio ||
      ((flagCount >= 4 || (hasGbFlag && flagCount >= 2) || isEnglishSceneWebDl) &&
        !/\b(multi[\s._-]*audio|dual[\s._-]*audio)\b/i.test(tAudio) &&
        !hasFilenameSpaAudio &&
        !hasVerifiedCastellano));

  const isVoseOnly =
    !hasProbedAudio &&
    /\b(vose|v\.o\.s\.e\.?|subtitulad[oa]|sub[\s._-]*esp(?:a[ñn]ol)?)\b/i.test(tAudio) &&
    !/\b(dual|multi[\s._-]*audio|castellano\s+ac3|ac3.*castellano)\b/i.test(tAudio) &&
    !hasVerifiedCastellano;

  // En discos/encodes norteamericanos Región A / NTSC (ej. [QxR]/SAMPA/Tigole o tríada "English French Spanish" sin idiomas europeos de Región B como Ita/Ger/Por),
  // la pista "Spanish" es Español Latino (es-419), nunca Castellano de España.
  const hasSpanishMention = hasEsFlag || /\b(spanish|espa[ñn]ol|\besp\b|\bspa\b)\b/i.test(tAudio);
  const hasEngAndFre =
    (hasGbFlag || /\b(english|\beng\b)\b/i.test(tAudio)) && (hasFrFlag || /\b(french|\bfre\b|\bfra\b)\b/i.test(tAudio));
  const isNorthAmericanGroupOrNtsc = /\b(qxr|r00t|sampa|tigole|vyndros|taoe|utr|rzerox|afm72|edge2020|ntsc)\b/i.test(tAudio);
  const isNorthAmericanSpanishAudio =
    !hasVerifiedCastellano &&
    !hasEuropeanRegionBLang &&
    !isMultiSubWithoutMultiAudio &&
    !flagsAreSubtitlesOnly &&
    !isVoseOnly &&
    hasSpanishMention &&
    (hasEngAndFre || isNorthAmericanGroupOrNtsc);

  const latinoKeywordRe =
    /\b(latino|latam|es-la|es-419|spa-la|dual[\s._-]*lat|audio[\s._-]*latino|cinecalidad|pelisenhd|hackstore|megapeliculas\w*|somosmovies|yaske|dual[\s._-]*yg|dem3nt3|dmnt)\b/i;

  const hasExplicitLatino = hasProbedAudio
    ? hasMxFlag ||
      (hasEsFlag &&
        (isNorthAmericanSpanishAudio ||
          latinoKeywordRe.test(tAudio) ||
          /\.dual\.y(?:\s*\||$)/i.test(tAudio) ||
          /\.yg(?:\b|⭐|\s|$)/i.test(tAudio)))
    : !isMultiSubWithoutMultiAudio &&
      (hasMxFlag ||
        isNorthAmericanSpanishAudio ||
        latinoKeywordRe.test(tAudio) ||
        /\.dual\.y(?:\s*\||$)/i.test(tAudio) ||
        /\.yg(?:\b|⭐|\s|$)/i.test(tAudio));

  const hasBothSpaVariants =
    hasExplicitLatino &&
    (hasExplicitCastellanoKeyword ||
      (hasEuropeanMultiAudio && hasEsFlag) ||
      (hasProbedAudio && hasEsFlag && hasMxFlag) ||
      (/\bspa-la\b/i.test(tAudio) && /\[spa\]/i.test(tAudio)));

  // En Torrentio, releases extranjeros "DUAL 5.1" (ej. brasileño PT-BR + EN) aparecen como "Dual Audio / 🇬🇧 / 🇵🇹 / 🇪🇸"
  // con 3+ banderas porque 🇪🇸 proviene de las pistas de subtítulos; si es Dual (no Multi Audio) sin marca española en el nombre
  // y ya combina inglés + otro idioma extranjero (PT/FR/IT/DE/RU), 🇪🇸 es subtítulo, no doblaje Castellano.
  const hasExplicitSpaWordInFilename =
    !isSpaSubTagInFilename && /\b(spa|esp|spanish|espa[ñn]ol|castellano)\b/i.test(filenamePart);
  const isNonSpanishDualWithExtraSubFlags =
    !hasProbedAudio &&
    !hasVerifiedCastellano &&
    !hasEuropeanMultiAudio &&
    !hasExplicitSpaWordInFilename &&
    /\bdual[\s._-]*audio\b|\bdual\b/i.test(tAudio) &&
    !/\bmulti[\s._-]*audio\b/i.test(tAudio) &&
    hasGbFlag &&
    hasEsFlag &&
    (hasPtFlag || hasFrFlag || hasItFlag || hasDeFlag || hasRuFlag || (flagCount >= 3 && !hasMxFlag));

  const isUnverifiedMegaMulti =
    !hasVerifiedCastellano &&
    !flagsAreSubtitlesOnly &&
    flagCount >= 5 &&
    !/\b(?:spa|esp|spanish|espa[ñn]ol|castellano|es-es)\b/i.test(filenamePart);

  const hasExplicitCastellano = hasProbedAudio
    ? hasBothSpaVariants || (hasEsFlag && !hasExplicitLatino)
    : !isNonSpanishDualWithExtraSubFlags &&
      (hasBothSpaVariants ||
        (hasVerifiedCastellano && !hasExplicitLatino) ||
        (!hasExplicitLatino && /\baudio\s*:\s*[^\]|]*\b(?:es|esp|spa)\b/i.test(tAudio)) ||
        (hasEsFlag && !flagsAreSubtitlesOnly && !hasExplicitLatino) ||
        (!isVoseOnly &&
          !hasExplicitLatino &&
          !flagsAreSubtitlesOnly &&
          /\b(spanish|espa[ñn]ol|\besp\b|\bspa\b|dual[\s._-]*(?:esp|cast|spa))\b/i.test(tAudio)));

  const isFrenchOnlyMulti =
    (/\b(truefrench|subfrench|vff|vfi|vfq|vf2|vostfr|multi[\s._-]*ca|tsundere[\s._-]*raws|darki|yggtorrent|saison\s*\d)\b/i.test(
      tAudio
    ) ||
      /-(?:kaf|amb3r|fw|serqph|ulysse|slay3r|franime|fritchi\w*)(?:\b|\.|\[|\s|\||$)/i.test(tAudio) ||
      (hasFrFlag &&
        !hasEsFlag &&
        !hasMxFlag &&
        /\bmulti\b/i.test(tAudio) &&
        !/\b(multisub|multi-subs|multi[\s._-]*subs?|multiple[\s._-]*subtitle)\b/i.test(tAudio))) &&
    !hasEsFlag &&
    !hasMxFlag &&
    !/\b(castellano|spanish|espa[ñn]ol|\bspa\b)\b/i.test(tAudio);

  const isOtherNonSpanishMulti =
    (/\b(phdteam|v3sp4ev3r|b-global)\b/i.test(tAudio) ||
      /\bbili(?:bili)?[\s._-]*(?:web-?dl|webrip)\b/i.test(tAudio) ||
      /\bita[\s._-]+eng\b/i.test(tAudio) ||
      /-(?:afg|msd)(?:\b|\.|\[|\s|\||$)/i.test(tAudio)) &&
    !hasEsFlag &&
    !/\b(castellano|spanish|espa[ñn]ol|\bspa\b)\b/i.test(tAudio);

  const probedSubFlagCount = hasProbedSubs
    ? (probedSubText.match(/[\u{1F1E6}-\u{1F1FF}]{2}/gu) || []).length
    : 0;
  const probedHasSpaSub = hasProbedSubs && (probedSubText.includes('🇪🇸') || probedSubText.includes('🇲🇽'));
  const probedHasEngSub = hasProbedSubs && (probedSubText.includes('🇬🇧') || probedSubText.includes('🇺🇸'));

  const isCrunchyrollImplicitSub =
    !hasProbedSubs &&
    !isFrenchOnlyMulti &&
    !isOtherNonSpanishMulti &&
    !/\b(eng(?:lish)?[\s._-]*subs?(?:[\s._-]*only)?|dubbed[\s._-]*only)\b/i.test(tAudio) &&
    /\bcr[\s._-]*(?:web-?dl|webrip)\b/i.test(tAudio) &&
    !/\b(erai-raws|toonshub|nandesuka|multisub|multi-subs|multi[\s._-]*subs?|multiple[\s._-]*subtitle)\b/i.test(tAudio);

  const hasMultiSub = hasProbedSubs
    ? probedSubFlagCount >= 3 && probedHasSpaSub
    : !isFrenchOnlyMulti &&
      !isOtherNonSpanishMulti &&
      ((flagsAreSubtitlesOnly && hasEsFlag) ||
        isCrunchyrollImplicitSub ||
        /\b(erai-raws|toonshub|nandesuka|multisub|multi-subs|multi[\s._-]*subs?|multiple[\s._-]*subtitle|multi[\s._-]*language)\b/i.test(
          t
        ) ||
        /(?<![-\w])multi(?![-\w])/i.test(t));

  const hasVerifiedSpanishInMultiSub = hasProbedSubs
    ? hasMultiSub && probedHasSpaSub
    : hasMultiSub &&
      (hasEsFlag ||
        isCrunchyrollImplicitSub ||
        /\[judas\]|\b(erai-raws|toonshub|nandesuka|\bspa\b|\besp\b|spanish|castellano|espa[ñn]ol)\b/i.test(t));

  const hasSpanishSub = hasProbedSubs
    ? probedHasSpaSub
    : hasMultiSub ||
      isVoseOnly ||
      isNonSpanishDualWithExtraSubFlags ||
      /\b(sub[\s._-]*(?:esp|spa|castellano|latino|espa[ñn]ol)|subs?[\s._-]*(?:es\b|es-en|spa\b)|\[sub\.?\s*espa[ñn]ol\])\b/i.test(
        t
      );

  const probedAudioFlagCount = hasProbedAudio
    ? (probedAudioText.match(/[\u{1F1E6}-\u{1F1FF}]{2}/gu) || []).length
    : 0;
  const hasMultiAudio =
    !isFrenchOnlyMulti &&
    (hasEuropeanMultiAudio ||
      probedAudioFlagCount >= 2 ||
      (/\b(multi[\s._-]*audio|dual[\s._-]*audio|\bdual\b|\bmulti\b)\b/i.test(tAudio) &&
        !/\b(multisub|multi-subs|multi[\s._-]*sub)\b/i.test(tAudio)) ||
      (hasFilenameSpaAudio && flagCount >= 3 && !flagsAreSubtitlesOnly));

  const hasDualOrMultiAudioTag = /\b(dual[\s._-]*audio|multi[\s._-]*audio)\b/i.test(tAudio);
  const hasEngDubOnly =
    !hasDualOrMultiAudioTag &&
    !hasJpFlag &&
    /\b(eng(?:lish)?[\s._-]*dub(?:bed)?(?:[\s._-]*only)?|dubbed[\s._-]*only)\b/i.test(tAudio);
  const hasJapaneseAudio =
    !hasEngDubOnly &&
    (hasJpFlag ||
      (!hasProbedAudio &&
        (/\[judas\]|\b(japanese|japon[eé]s|\bjpn\b|\bjap\b|erai-raws|subsplease|toonshub|ember|feibanyama|nandesuka|gekijou?[\s-]*ban)\b/i.test(
          tAudio
        ) ||
          (!hasVerifiedCastellano && !hasExplicitLatino && /⚙️\s*(?:nyaasi|animetosho|nekobt)\b/i.test(tAudio)))));

  const isKnownEnglishGroup =
    !hasProbedAudio &&
    !hasEsFlag &&
    !hasJpFlag &&
    !hasExplicitCastellano &&
    !hasExplicitLatino &&
    (isEnglishSceneWebDl ||
      /\b(yts|yify|uindex\.org|galaxyrg\w*|galaxytv|psa|rarbg|qxr|vyndros|tigole|rmteam|megusta|ezx)\b/i.test(tAudio) ||
      /-world(?:\b|\[|\s|\||$)/i.test(tAudio));

  const hasEnglishAudio =
    !isMultiSubWithoutMultiAudio &&
    (hasGbFlag ||
      hasEngDubOnly ||
      isKnownEnglishGroup ||
      (!hasProbedAudio && /\b(english|\beng\b|truehd\s+eng|eac3.*eng)\b/i.test(tAudio)));

  const hasEnglishSub = hasProbedSubs
    ? probedHasEngSub
    : hasMultiSub || /\b(subsplease|eng(?:lish)?[\s._-]*subs?|sub[\s._-]*eng|es-en)\b/i.test(t);

  const badges = [];
  if (hasExplicitCastellano) badges.push('🇪🇸 Castellano');
  if (hasExplicitLatino) badges.push('🇲🇽 Latino');
  if (hasJapaneseAudio) badges.push('🇯🇵 Japonés');
  if (hasEnglishAudio) badges.push('🇬🇧 Inglés');
  if (hasMultiAudio) badges.push('🌐 Multi-Audio');
  if (!flagsAreSubtitlesOnly) {
    if (isFrenchOnlyMulti || hasFrFlag || /\b(french|truefrench|vff|vfq|vf\b|vostfr)\b/i.test(tAudio)) badges.push('🇫🇷 Francés');
    if (hasItFlag || /\b(\bita\b|italiano)\b/i.test(tAudio)) badges.push('🇮🇹 Italiano');
    if (hasDeFlag || /\b(german|deutsch|\bger\b)\b/i.test(tAudio)) badges.push('🇩🇪 Alemán');
    if (hasPtFlag) badges.push('🇧🇷 Portugués');
    if (hasRuFlag || /\b(\brus\b|russian)\b/i.test(tAudio)) badges.push('🇷🇺 Ruso');
  }

  if (hasMultiSub) badges.push(hasVerifiedSpanishInMultiSub ? '💬 MultiSub (incl. ES)' : '💬 MultiSub');
  else if (hasSpanishSub) badges.push('💬 Sub Español');
  else if (hasEnglishSub) badges.push('💬 Sub Inglés');

  let resolution = 'SD';
  if (/\b(2160[pi]?|3840x2160)\b|\b4k(?:web-?rip|web-?dl|microhd|hdr\w*|uhd|bdremux|remux|\b)/i.test(t)) {
    resolution = '4K';
  } else if (
    /\b(1080[pi]|1920x1080|fhd)\b|(?:x26[45]|h\.?26[45]|hevc|avc|bluray|bdrip|bd|web-?dl|webrip|\[)[\s._-]*1080(?:\]|\b)/i.test(
      t
    )
  ) {
    resolution = '1080p';
  } else if (
    /\b(720[pi]|1280x720|hdrip|microhd)\b|(?:x26[45]|h\.?26[45]|hevc|bluray|bd|web-?dl|webrip|\[)[\s._-]*720(?:\]|\b)/i.test(
      t
    )
  ) {
    resolution = '720p';
  } else if (/\buhd\b/i.test(t)) {
    resolution = '4K';
  }

  const codecTags = [];
  if (/\bav1\b/i.test(t)) codecTags.push('AV1');
  else if (/\b(hevc|x265|h\.?265)\b/i.test(t)) codecTags.push('HEVC');
  else if (/\b(avc|x264|h\.?264)\b/i.test(t)) codecTags.push('H.264');

  if (/\b(dovi|dolby[\s._-]*vision|\bdv\b)\b/i.test(t)) codecTags.push('DV');
  if (/\b(hdr10\+?|hdr)\b/i.test(t)) codecTags.push('HDR');
  if (/\b10[\s._-]*bits?\b/i.test(t)) codecTags.push('10-bit');

  if (/\b(bdremux|uhdremux|remux)\b/i.test(t)) codecTags.push('BDRemux');
  else if (/\bmicrohd\b/i.test(t)) codecTags.push('MicroHD');
  else if (/\b(bluray|bdrip|brrip|\bbd\b)\b/i.test(t)) codecTags.push('BluRay');
  else if (/\b(web-dl|webdl|webrip|amzn|nf|dsnp|atvp|hmax)\b/i.test(t)) codecTags.push('WEB-DL');
  else if (/\bhdtv\b/i.test(t)) codecTags.push('HDTV');
  else if (/\bdvdrip\b/i.test(t)) codecTags.push('DVDRip');
  if (/\b(audio[\s._-]*mic|mic[\s._-]*dub|line[\s._-]*audio)\b/i.test(t)) codecTags.push('AUDIO MIC');
  else if (/\b(hdcam|camrip|ts-screener|hdts|telesync)\b/i.test(t)) codecTags.push('CAM/TS');

  const { displayTitle, subFileTitle } = parseCleanCandidateNames(t);

  return {
    hasProbedAudio,
    isUnverifiedMegaMulti,
    hasExplicitCastellano,
    hasVerifiedCastellano,
    hasEuropeanMultiAudio,
    hasExplicitLatino,
    hasJapaneseAudio,
    hasEnglishAudio,
    hasMultiAudio,
    hasEngDubOnly,
    hasMultiSub,
    hasVerifiedSpanishInMultiSub,
    isCrunchyrollImplicitSub,
    hasSpanishSub,
    hasEnglishSub,
    isVoseOnly,
    resolution,
    codecTags,
    displayTitle,
    subFileTitle,
    badges: badges.length > 0 ? badges : ['🌐 Idioma sin especificar'],
  };
}
