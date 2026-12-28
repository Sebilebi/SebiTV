import fs from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import { DEFAULT_PREFERENCES, inspectReleaseLanguages } from './preferences.js';
import { logger } from './logger.js';

const execFileAsync = promisify(execFile);
const PARTIAL_SUBTITLE_TITLE_RE = /\b(signs|songs|forced|forzado)\b|\bs\s*&\s*s\b/i;

export function sanitizeFileName(name = '') {
  return String(name)
    .replace(/[<>:"/\\|?*\x00-\x1F]/g, '')
    .replace(/\s+/g, ' ')
    .trim();
}

function escapeXml(str = '') {
  return String(str)
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&apos;');
}

function langTag(stream) {
  return (stream?.tags?.language || stream?.tags?.LANGUAGE || '').toLowerCase().trim();
}

function ietfLangTag(stream) {
  return (stream?.tags?.language_ietf || stream?.tags?.LANGUAGE_IETF || '').toLowerCase().trim();
}

function titleTag(stream) {
  return (stream?.tags?.title || stream?.tags?.TITLE || '').toLowerCase().trim();
}

const LATINO_LANG_CODES = new Set([
  'es-419',
  'es-la',
  'es-mx',
  'es-us',
  'es-latam',
  'spa-la',
  'spa-419',
  'es-ar',
  'es-bo',
  'es-cl',
  'es-co',
  'es-cr',
  'es-cu',
  'es-do',
  'es-ec',
  'es-gt',
  'es-hn',
  'es-ni',
  'es-pa',
  'es-pe',
  'es-pr',
  'es-py',
  'es-sv',
  'es-uy',
  'es-ve',
]);
const CASTELLANO_LANG_CODES = new Set(['es-es', 'es-eu', 'castilian', 'spa-es']);

const isSpanishLang = (l, ietf = '') =>
  ['spa', 'es', 'castilian'].includes(l) ||
  LATINO_LANG_CODES.has(l) ||
  CASTELLANO_LANG_CODES.has(l) ||
  ietf === 'es' ||
  ietf === 'spa' ||
  ietf.startsWith('es-');
const isJapaneseLang = (l, ietf = '') => ['jpn', 'ja', 'jp'].includes(l) || ietf === 'ja' || ietf.startsWith('ja-');
const isEnglishLang = (l, ietf = '') =>
  ['eng', 'en', 'en-us', 'en-gb'].includes(l) || ietf === 'en' || ietf.startsWith('en-');

const isLatinoLabel = (t, l, ietf = '') =>
  LATINO_LANG_CODES.has(l) ||
  LATINO_LANG_CODES.has(ietf) ||
  /\b(latin[oa]?|latam|419|mex(?:ic[oa])?|hispan\w*|suram[eé]rica|sudam[eé]rica|es-419|es-mx|es-la|spa-la)\b|\((?:la|lat)\)|\[(?:la|lat)\]|\b(?:spanish|espa[ñn]ol|spa)\s*[-–/]?\s*la\b|^la$/i.test(
    t
  );

const isCastellanoLabel = (t, l, ietf = '') =>
  !isLatinoLabel(t, l, ietf) &&
  (CASTELLANO_LANG_CODES.has(l) ||
    CASTELLANO_LANG_CODES.has(ietf) ||
    /\b(castellano|castilian|espa[ñn]a|spain|european|iberian|ib[eé]ric[oa]|peninsular|es-es|esp\b)\b/i.test(t));

const isDescriptiveOrCommentaryAudio = (stream) => {
  if (stream?.disposition?.visual_impaired || stream?.disposition?.comment || stream?.disposition?.descriptions) {
    return true;
  }
  const t = titleTag(stream);
  return /\b(audio\s*desc(?:ription)?|descripci[oó]n|descriptive|visual(?:ly)?\s*impaired|commentary|comentarios?|\bad\b)\b/i.test(
    t
  );
};

function findAudioStreamForCode(audioStreams, code, { isAnime = false, totalSubTracks = 0, fileName = '' } = {}) {
  if (!code || code === 'none') return { index: -1, ambiguousReason: null };
  if (code === 'any') return { index: audioStreams.length > 0 ? 0 : -1, ambiguousReason: null };
  const fileLang = fileName ? inspectReleaseLanguages(fileName) : null;
  if (code === 'ja') {
    const explicitJa = audioStreams.findIndex(
      (s) =>
        isJapaneseLang(langTag(s), ietfLangTag(s)) || /\b(japanese|japon[eé]s|jpn)\b/i.test(titleTag(s))
    );
    if (explicitJa >= 0) return { index: explicitJa, ambiguousReason: null };
    // En releases de anime (ej. Erai-raws MKV o WEBRip/YTS MP4 con .srt externo) con 1 sola pista de audio sin código ISO ('und'/''), el audio es Japonés original salvo anuncio explícito de otro doblaje
    const allowUntaggedAnimeJa =
      isAnime &&
      audioStreams.length === 1 &&
      (totalSubTracks > 0 ||
        (!fileLang?.hasExplicitCastellano && !fileLang?.hasExplicitLatino && !fileLang?.hasEngDubOnly));
    if (allowUntaggedAnimeJa) {
      const l = langTag(audioStreams[0]);
      const ietf = ietfLangTag(audioStreams[0]);
      const t = titleTag(audioStreams[0]);
      if (
        (!l || l === 'und' || l === 'unk') &&
        !isSpanishLang(l, ietf) &&
        !isCastellanoLabel(t, l, ietf) &&
        !isLatinoLabel(t, l, ietf) &&
        !/\b(english|ingl[eé]s|french|german|italian|spanish|espa[ñn]ol|castellano|latino)\b/i.test(t)
      ) {
        return { index: 0, ambiguousReason: null };
      }
    }
    return { index: -1, ambiguousReason: null };
  }

  const entries = audioStreams.map((s, idx) => ({
    s,
    idx,
    l: langTag(s),
    ietf: ietfLangTag(s),
    t: titleTag(s),
    nonDialogue: isDescriptiveOrCommentaryAudio(s),
  }));

  if (code === 'es-ES') {
    const spanishEntries = entries.filter(
      (e) => isSpanishLang(e.l, e.ietf) || isCastellanoLabel(e.t, e.l, e.ietf) || isLatinoLabel(e.t, e.l, e.ietf)
    );
    const dialogueSpanish = spanishEntries.filter((e) => !e.nonDialogue);
    const pool = dialogueSpanish.length > 0 ? dialogueSpanish : spanishEntries;

    // 1. Prioridad absoluta: pista explícitamente etiquetada Castellano / es-ES (vía LanguageIETF o título)
    const explicitCast = pool.find((e) => isCastellanoLabel(e.t, e.l, e.ietf));
    if (explicitCast) return { index: explicitCast.idx, ambiguousReason: null };

    // 2. Pistas españolas genéricas (sin etiqueta Latino)
    const hasExplicitLatino = pool.some((e) => isLatinoLabel(e.t, e.l, e.ietf));
    const genericSpa = pool.filter((e) => !isLatinoLabel(e.t, e.l, e.ietf));

    if (genericSpa.length === 1) {
      if (!hasExplicitLatino && fileLang?.hasExplicitLatino && !fileLang?.hasExplicitCastellano) {
        return { index: -1, ambiguousReason: null };
      }
      return { index: genericSpa[0].idx, ambiguousReason: null };
    }

    if (genericSpa.length >= 2) {
      // Distinguir rips Blu-ray españoles con dos códecs Castellano (AC3 5.1 + DTS-HD 7.1) frente a
      // releases MULTI internacionales con dos pistas `spa` sin etiquetar (es-419 Latino + es-ES sin metadatos)
      const otherForeignLangs = new Set(
        entries
          .map((e) => e.l || e.ietf.split('-')[0])
          .filter((codeVal) => codeVal && codeVal !== 'und' && codeVal !== 'unk' && !isSpanishLang(codeVal) && !isEnglishLang(codeVal))
      );
      const codecKeys = new Set(
        genericSpa.map((e) => `${String(e.s?.codec_name || '').toLowerCase()}:${Number(e.s?.channels || 0)}`)
      );
      const sameCodecAndChannels = codecKeys.size === 1;
      const isAmbiguousMultiSpa =
        !fileLang?.hasVerifiedCastellano && (otherForeignLangs.size >= 2 || sameCodecAndChannels);

      if (isAmbiguousMultiSpa) {
        return {
          index: -1,
          ambiguousReason:
            'El vídeo contiene varias pistas de audio "spa" sin diferenciar Castellano/Latino (sin etiqueta es-ES/es-419 ni título), por lo que no se puede garantizar audio Castellano.',
        };
      }
      return { index: genericSpa[0].idx, ambiguousReason: null };
    }

    // Si ya había pistas españolas y todas eran explícitamente Latino, NUNCA caer al fallback 'und'
    if (spanishEntries.length > 0) return { index: -1, ambiguousReason: null };

    // Rips españoles (simples o Dual Castellano+Inglés en MejorTorrent/Wolfmax/AVI sin metadatos ISO) donde la pista Castellano viene como 'und'/vacía.
    // En anime con subtítulos embebidos o sin etiqueta Castellano en el archivo, NUNCA asumir que una pista 'und' es Castellano (es Japonés original).
    if (isAnime && (totalSubTracks > 0 || !fileLang?.hasExplicitCastellano)) {
      return { index: -1, ambiguousReason: null };
    }
    const isUntaggedLang = (s) => {
      const l = langTag(s);
      const ietf = ietfLangTag(s);
      return (!l || l === 'und' || l === 'unk') && (!ietf || ietf === 'und');
    };
    const untaggedIdx = audioStreams.findIndex((s) => {
      const l = langTag(s);
      const ietf = ietfLangTag(s);
      const t = titleTag(s);
      if (!isUntaggedLang(s)) return false;
      if (isLatinoLabel(t, l, ietf)) return false;
      if (/\b(english|ingl[eé]s|japanese|japon[eé]s|french|german|italian|russian|commentary)\b/i.test(t)) {
        return false;
      }
      return true;
    });
    const allAudioUntagged = audioStreams.length > 0 && audioStreams.every(isUntaggedLang);
    if (
      untaggedIdx >= 0 &&
      (audioStreams.length === 1 ||
        allAudioUntagged ||
        audioStreams.some((s, i) => i !== untaggedIdx && isEnglishLang(langTag(s), ietfLangTag(s))))
    ) {
      return { index: untaggedIdx, ambiguousReason: null };
    }
    return { index: -1, ambiguousReason: null };
  }

  if (code === 'es-419') {
    const spanishEntries = entries.filter(
      (e) => isSpanishLang(e.l, e.ietf) || isLatinoLabel(e.t, e.l, e.ietf) || isCastellanoLabel(e.t, e.l, e.ietf)
    );
    const dialogueSpanish = spanishEntries.filter((e) => !e.nonDialogue);
    const pool = dialogueSpanish.length > 0 ? dialogueSpanish : spanishEntries;

    const explicitLat = pool.find((e) => isLatinoLabel(e.t, e.l, e.ietf));
    if (explicitLat) return { index: explicitLat.idx, ambiguousReason: null };

    const nonCast = pool.filter((e) => !isCastellanoLabel(e.t, e.l, e.ietf));
    if (nonCast.length >= 1) return { index: nonCast[0].idx, ambiguousReason: null };
    return { index: -1, ambiguousReason: null };
  }

  if (code === 'en') {
    const engEntries = entries.filter(
      (e) => isEnglishLang(e.l, e.ietf) || /\b(english|ingl[eé]s)\b/i.test(e.t)
    );
    const mainEng = engEntries.find((e) => !e.nonDialogue) || engEntries[0];
    return { index: mainEng ? mainEng.idx : -1, ambiguousReason: null };
  }
  return { index: -1, ambiguousReason: null };
}

function findSubtitleStreamForCode(subStreams, code) {
  if (!code || code === 'none' || code === 'off') return null;

  const fullSubs = subStreams
    .map((s, pos) => ({ s, pos, lang: langTag(s), ietf: ietfLangTag(s), title: titleTag(s) }))
    .filter(({ s, title }) => !s.disposition?.forced && !PARTIAL_SUBTITLE_TITLE_RE.test(title));

  if (code === 'any') {
    return fullSubs[0] ? { ...fullSubs[0], subKind: fullSubs[0].lang || 'any' } : null;
  }

  const spanishSubs = fullSubs.filter(
    ({ lang, ietf, title }) =>
      isSpanishLang(lang, ietf) || /\b(spanish|espa[ñn]ol|castellano|castilian|latino)\b/i.test(title)
  );
  const hasExplicitLatino = spanishSubs.some(({ title, lang, ietf }) => isLatinoLabel(title, lang, ietf));

  if (code === 'es-ES') {
    let chosen = spanishSubs.find(({ title, lang, ietf }) => isCastellanoLabel(title, lang, ietf));
    if (!chosen && hasExplicitLatino) {
      chosen = spanishSubs.find(({ title, lang, ietf }) => !isLatinoLabel(title, lang, ietf));
    }
    if (!chosen && spanishSubs.length === 1 && !hasExplicitLatino) {
      chosen = spanishSubs[0];
    }
    return chosen ? { ...chosen, subKind: 'es-ES' } : null;
  }

  if (code === 'es-419') {
    const chosen =
      spanishSubs.find(({ title, lang, ietf }) => isLatinoLabel(title, lang, ietf)) ||
      spanishSubs.find(({ title, lang, ietf }) => !isCastellanoLabel(title, lang, ietf)) ||
      spanishSubs[0] ||
      null;
    return chosen ? { ...chosen, subKind: 'es-419' } : null;
  }

  if (code === 'en') {
    const chosen = fullSubs.find(
      ({ lang, ietf, title }) => isEnglishLang(lang, ietf) || /\b(english|ingl[eé]s)\b/i.test(title)
    );
    return chosen ? { ...chosen, subKind: 'en' } : null;
  }

  return null;
}

function buildSpanishTrackNameUpdates(audioStreams = [], subStreams = []) {
  const updates = {};
  const labelGroup = (list, prefix) => {
    const spaTracks = list
      .map((s, idx) => ({ s, num: idx + 1, l: langTag(s), ietf: ietfLangTag(s), t: titleTag(s) }))
      .filter((e) => isSpanishLang(e.l, e.ietf) || isCastellanoLabel(e.t, e.l, e.ietf) || isLatinoLabel(e.t, e.l, e.ietf));
    if (spaTracks.length < 2) return;
    const hasExplicitLat = spaTracks.some((e) => isLatinoLabel(e.t, e.l, e.ietf));
    const hasExplicitCast = spaTracks.some((e) => isCastellanoLabel(e.t, e.l, e.ietf));
    if (!hasExplicitLat && !hasExplicitCast) return;
    const genericCount = spaTracks.filter((e) => !isLatinoLabel(e.t, e.l, e.ietf) && !isCastellanoLabel(e.t, e.l, e.ietf)).length;
    for (const e of spaTracks) {
      if (e.t) continue;
      if (isCastellanoLabel('', e.l, e.ietf)) {
        updates[`${prefix}${e.num}`] = 'Español (España)';
      } else if (isLatinoLabel('', e.l, e.ietf)) {
        updates[`${prefix}${e.num}`] = 'Español (Latino)';
      } else if (hasExplicitLat && !hasExplicitCast && genericCount === 1) {
        updates[`${prefix}${e.num}`] = 'Español (España)';
      } else if (hasExplicitCast && !hasExplicitLat && genericCount === 1) {
        updates[`${prefix}${e.num}`] = 'Español (Latino)';
      }
    }
  };
  labelGroup(audioStreams, 'a');
  labelGroup(subStreams, 's');
  return Object.keys(updates).length > 0 ? updates : null;
}

/**
 * Analiza las pistas reales de audio y subtítulos con el Perfil de Preferencias del usuario
 * (o respeta cualquier pista si `manualOverride: true` al descargar desde la Lupa 🔍).
 */
export function evaluateMediaStreams(
  streams = [],
  { isAnime, preferences = DEFAULT_PREFERENCES, manualOverride = false, fileName = '' }
) {
  const audioStreams = streams.filter((s) => s.codec_type === 'audio');
  const subStreams = streams.filter((s) => s.codec_type === 'subtitle');

  const profile = isAnime
    ? { ...DEFAULT_PREFERENCES.anime, ...(preferences?.anime || {}) }
    : { ...DEFAULT_PREFERENCES.regular, ...(preferences?.regular || {}) };

  // Si el usuario eligió el torrent manualmente desde la Lupa 🔍, nunca rechazar por idioma
  if (manualOverride) {
    return {
      valid: true,
      manualOverride: true,
      preferredAudioTrackNumber: 1,
      preferredSubTrackNumber: subStreams.length > 0 ? 1 : null,
      disableAllFullSubs: false,
      totalAudioTracks: audioStreams.length,
      totalSubTracks: subStreams.length,
    };
  }

  // 1. Buscar mejor pista de audio según [Primario, Secundario, Otros]
  const audioTiers = [profile.audioPrimary, profile.audioSecondary, profile.audioOther];
  let chosenAudioPos = -1;
  let matchedAudioCode = null;
  let ambiguousAudioReason = null;

  for (const code of audioTiers) {
    const found = findAudioStreamForCode(audioStreams, code, {
      isAnime,
      totalSubTracks: subStreams.length,
      fileName,
    });
    if (found.index >= 0) {
      chosenAudioPos = found.index;
      matchedAudioCode = code;
      break;
    }
    if (found.ambiguousReason && !ambiguousAudioReason) {
      ambiguousAudioReason = found.ambiguousReason;
    }
  }

  if (chosenAudioPos < 0) {
    return {
      valid: false,
      needsExternalSub: false,
      reason:
        ambiguousAudioReason ||
        `El vídeo no contiene ninguna pista de audio compatible con tus preferencias (${audioTiers
          .filter((x) => x && x !== 'none')
          .join(' > ')}).`,
    };
  }

  const isoForCode = { ja: 'jpn', 'es-ES': 'spa', 'es-419': 'spa', en: 'eng' };
  const rawAudLang = String(audioStreams[chosenAudioPos]?.tags?.language || '').trim().toLowerCase();
  const repairAudioLang = !rawAudLang || rawAudLang === 'und' ? isoForCode[matchedAudioCode] || null : null;
  const trackNameUpdates = buildSpanishTrackNameUpdates(audioStreams, subStreams);

  // 2. Si los subtítulos están en 'off' -> desactivar todos los subtítulos completos
  if (profile.subPrimary === 'off') {
    return {
      valid: true,
      preferredAudioTrackNumber: chosenAudioPos + 1,
      preferredSubTrackNumber: null,
      repairAudioLang,
      repairSubLang: null,
      trackNameUpdates,
      disableAllFullSubs: true,
      totalAudioTracks: audioStreams.length,
      totalSubTracks: subStreams.length,
    };
  }

  // 3. Buscar mejor pista de subtítulos según [Primario, Secundario, Otros]
  const subTiers = [profile.subPrimary, profile.subSecondary, profile.subOther];
  let chosenSub = null;
  for (const code of subTiers) {
    if (code === 'off') {
      return {
        valid: true,
        preferredAudioTrackNumber: chosenAudioPos + 1,
        preferredSubTrackNumber: null,
        repairAudioLang,
        repairSubLang: null,
        trackNameUpdates,
        disableAllFullSubs: true,
        totalAudioTracks: audioStreams.length,
        totalSubTracks: subStreams.length,
      };
    }
    const found = findSubtitleStreamForCode(subStreams, code);
    if (found) {
      chosenSub = found;
      break;
    }
    if (code === 'any') {
      return {
        valid: true,
        subKind: 'none-optional',
        preferredAudioTrackNumber: chosenAudioPos + 1,
        preferredSubTrackNumber: null,
        repairAudioLang,
        repairSubLang: null,
        trackNameUpdates,
        disableAllFullSubs: false,
        totalAudioTracks: audioStreams.length,
        totalSubTracks: subStreams.length,
      };
    }
  }

  if (chosenSub) {
    const rawSubLang = String(subStreams[chosenSub.pos]?.tags?.language || '').trim().toLowerCase();
    const repairSubLang = !rawSubLang || rawSubLang === 'und' ? isoForCode[chosenSub.subKind] || null : null;
    return {
      valid: true,
      subKind: chosenSub.subKind,
      preferredAudioTrackNumber: chosenAudioPos + 1,
      preferredSubTrackNumber: chosenSub.pos + 1,
      repairAudioLang,
      repairSubLang,
      trackNameUpdates,
      disableAllFullSubs: false,
      totalAudioTracks: audioStreams.length,
      totalSubTracks: subStreams.length,
    };
  }

  // 4. Si no hay subtítulos requeridos, pero el vídeo ya tiene Audio Español Castellano y el perfil lo permite (ej. Doraemon doblado)
  const castAudioPos = findAudioStreamForCode(audioStreams, 'es-ES', {
    isAnime,
    totalSubTracks: subStreams.length,
    fileName,
  }).index;
  if (profile.allowSpanishAudioWithoutSubs && (matchedAudioCode === 'es-ES' || castAudioPos >= 0)) {
    return {
      valid: true,
      subKind: 'dubbed-es-ES',
      preferredAudioTrackNumber: (castAudioPos >= 0 ? castAudioPos : chosenAudioPos) + 1,
      preferredSubTrackNumber: null,
      trackNameUpdates,
      disableAllFullSubs: true,
      totalAudioTracks: audioStreams.length,
      totalSubTracks: subStreams.length,
    };
  }

  const wantsSpanishSub = subTiers.some((c) => c === 'es-ES' || c === 'es-419');
  return {
    valid: false,
    needsExternalSub: wantsSpanishSub,
    reason: `El archivo no incluye subtítulos compatibles con tus preferencias (${subTiers
      .filter((x) => x && x !== 'none')
      .join(' > ')}).`,
    preferredAudioTrackNumber: chosenAudioPos + 1,
    preferredSubTrackNumber: null,
  };
}

export function validateMovieDuration(durationSeconds, expectedRuntimeMinutes = null) {
  const sec = Number(durationSeconds || 0);
  if (!Number.isFinite(sec) || sec <= 0) return { valid: true };
  const actualMin = sec / 60;
  const expectedMin = Number(expectedRuntimeMinutes || 0);

  if ((!expectedMin || expectedMin >= 45) && sec < 2100) {
    return {
      valid: false,
      code: 'tv_episode_duration',
      reason: `Archivo descartado por tener duración de episodio TV (${Math.round(actualMin)} min < 35 min).`,
    };
  }

  if (expectedMin >= 50) {
    if (actualMin < expectedMin * 0.84 && expectedMin - actualMin >= 14) {
      return {
        valid: false,
        code: 'runtime_mismatch',
        reason: `Archivo descartado: duración real (${Math.round(actualMin)} min) no concuerda con la película esperada (${Math.round(expectedMin)} min); posible archivo de otra película.`,
      };
    }
    if (actualMin > expectedMin * 1.35 && actualMin - expectedMin >= 30) {
      return {
        valid: false,
        code: 'runtime_mismatch',
        reason: `Archivo descartado: duración real (${Math.round(actualMin)} min) excede demasiado la esperada (${Math.round(expectedMin)} min); posible archivo erróneo.`,
      };
    }
  }

  return { valid: true };
}

/**
 * Enriquecer los streams devueltos por `ffprobe` con metadatos Matroska de `mkvmerge -J`,
 * ya que FFmpeg/ffprobe descarta el elemento `LanguageIETF` (BCP-47 `es-419` vs `es-ES`)
 * y banderas modernas de accesibilidad (`flag_visual_impaired`, `flag_commentary`).
 */
export function mergeMkvTrackMetadata(streams = [], mkvJson = null) {
  if (!Array.isArray(streams) || !Array.isArray(mkvJson?.tracks) || mkvJson.tracks.length === 0) {
    return streams;
  }
  const typeMap = { video: 'video', audio: 'audio', subtitles: 'subtitle' };
  const buckets = { video: [], audio: [], subtitle: [] };
  for (const track of mkvJson.tracks) {
    const mapped = typeMap[track?.type];
    if (mapped) buckets[mapped].push(track);
  }
  const counters = { video: 0, audio: 0, subtitle: 0 };
  for (const stream of streams) {
    const bucket = buckets[stream?.codec_type];
    if (!bucket) continue;
    const mkvTrack = bucket[counters[stream.codec_type]++];
    const props = mkvTrack?.properties;
    if (!props) continue;

    if (!stream.tags) stream.tags = {};
    if (props.language_ietf && !stream.tags.language_ietf) {
      stream.tags.language_ietf = String(props.language_ietf).trim();
    }
    if (props.language && !stream.tags.language) {
      stream.tags.language = String(props.language).trim();
    }
    if (props.track_name && !stream.tags.title && !stream.tags.TITLE) {
      stream.tags.title = String(props.track_name).trim();
    }
    if (!stream.disposition) stream.disposition = {};
    if (props.flag_visual_impaired) stream.disposition.visual_impaired = 1;
    if (props.flag_commentary) stream.disposition.comment = 1;
    if (props.flag_hearing_impaired) stream.disposition.hearing_impaired = 1;
    if (props.flag_original) stream.disposition.original = 1;
  }
  return streams;
}

export async function probeMediaStreams(filePath) {
  const { stdout } = await execFileAsync('ffprobe', [
    '-v',
    'quiet',
    '-print_format',
    'json',
    '-show_format',
    '-show_streams',
    filePath,
  ]);
  const parsed = JSON.parse(stdout || '{}');
  const streams = parsed.streams || [];
  streams.durationSeconds = Number(parsed?.format?.duration || 0);
  streams.formatName = String(parsed?.format?.format_name || '').toLowerCase();
  streams.probeScore = Number(parsed?.format?.probe_score || 0);

  const lowPath = String(filePath || '').toLowerCase();
  const isMatroska = lowPath.endsWith('.mkv') || lowPath.endsWith('.mka') || streams.formatName.includes('matroska');
  if (isMatroska && streams.length > 0) {
    try {
      const { stdout: mkvOut } = await execFileAsync('mkvmerge', ['-J', filePath], {
        maxBuffer: 16 * 1024 * 1024,
        timeout: 15000,
      });
      mergeMkvTrackMetadata(streams, JSON.parse(mkvOut || '{}'));
    } catch {
      // Continuar con los metadatos de ffprobe si mkvmerge no está disponible
    }
  }
  return streams;
}

export function assertValidProbedVideo(streams) {
  if (!streams || !streams.some((s) => s.codec_type === 'video')) {
    throw new Error('El contenedor de vídeo no tiene pista de vídeo legible (cabecera incompleta).');
  }
  const hasAudio = streams.some((s) => s.codec_type === 'audio');
  if (
    Number(streams.probeScore || 0) > 0 &&
    Number(streams.probeScore) <= 10 &&
    !Number(streams.durationSeconds || 0) &&
    !hasAudio
  ) {
    throw new Error(
      `Contenedor de vídeo ilegible o no válido (${streams.formatName || 'desconocido'}, confianza ${streams.probeScore}, sin audio ni duración).`
    );
  }
}

const ARCHIVE_VIDEO_EXT_RE = /\.(mkv|mp4|avi|webm|m4v|ts)$/i;
const ARCHIVE_SUB_EXT_RE = /\.(srt|ass|ssa|vtt)$/i;
const ARCHIVE_IGNORE_VIDEO_RE = /\b(sample|trailer|extras?|teaser|preview)\b/i;
const MULTI_PART_NAME_RE = /\b(?:cd|part|parte|disc|disco|pt)[\s._-]*0*\d+\b/i;

export function inspectArchiveMagic(filePath) {
  let fd;
  try {
    fd = fs.openSync(filePath, 'r');
    const buf = Buffer.alloc(8);
    const n = fs.readSync(fd, buf, 0, 8, 0);
    if (n >= 8 && buf.subarray(0, 8).equals(Buffer.from([0x52, 0x61, 0x72, 0x21, 0x1a, 0x07, 0x01, 0x00]))) {
      return 'rar5';
    }
    if (n >= 7 && buf.subarray(0, 7).equals(Buffer.from([0x52, 0x61, 0x72, 0x21, 0x1a, 0x07, 0x00]))) {
      return 'rar4';
    }
    if (n >= 4 && buf[0] === 0x50 && buf[1] === 0x4b && (buf[2] === 0x03 || buf[2] === 0x05) && (buf[3] === 0x04 || buf[3] === 0x06)) {
      return 'zip';
    }
    return null;
  } catch {
    return null;
  } finally {
    if (fd !== undefined) {
      try {
        fs.closeSync(fd);
      } catch {
        // ignore close error
      }
    }
  }
}

function naturalPartSort(a, b) {
  return path.basename(a).localeCompare(path.basename(b), undefined, { numeric: true, sensitivity: 'base' });
}

function collectExtractedMediaFiles(rootDir) {
  const videoFiles = [];
  const subtitleFiles = [];
  const walk = (dir) => {
    for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
      if (entry.name === '__MACOSX' || entry.name.startsWith('._')) continue;
      const full = path.join(dir, entry.name);
      if (entry.isDirectory()) {
        walk(full);
      } else if (entry.isFile()) {
        if (ARCHIVE_VIDEO_EXT_RE.test(entry.name) && !ARCHIVE_IGNORE_VIDEO_RE.test(entry.name)) {
          videoFiles.push(full);
        } else if (ARCHIVE_SUB_EXT_RE.test(entry.name)) {
          const st = fs.statSync(full);
          if (st.size >= 100 && st.size <= 10 * 1024 * 1024) {
            subtitleFiles.push(full);
          }
        }
      }
    }
  };
  walk(rootDir);
  videoFiles.sort(naturalPartSort);
  subtitleFiles.sort(naturalPartSort);
  return { videoFiles, subtitleFiles };
}

/**
 * Extrae archivos sin compresión (method 0x30 = Store) de un archivo RAR4 usando Node puro,
 * habitual en trackers españoles clásicos que empaquetan películas/partes en RAR renombrado a .avi.
 */
export function extractRar4StoredFiles(archivePath, outDir) {
  const fd = fs.openSync(archivePath, 'r');
  try {
    const fileSize = fs.fstatSync(fd).size;
    let pos = 7;
    const entries = [];
    const probeBuf = Buffer.alloc(16);

    while (pos + 7 <= fileSize) {
      const got = fs.readSync(fd, probeBuf, 0, 16, pos);
      if (got < 7) break;
      const type = probeBuf[2];
      const flags = probeBuf.readUInt16LE(3);
      const headSize = probeBuf.readUInt16LE(5);
      if (headSize < 7 || pos + headSize > fileSize) break;

      let addSize = 0n;
      if (type === 0x74) {
        if (flags & 0x0004) {
          throw new Error('El archivo RAR está protegido con contraseña.');
        }
        if (flags & 0x0003) {
          return { needsExternalExtractor: true, videoFiles: [], subtitleFiles: [] };
        }
        const hb = Buffer.alloc(headSize);
        if (fs.readSync(fd, hb, 0, headSize, pos) < headSize) break;

        let packSize = BigInt(hb.readUInt32LE(7));
        let unpSize = BigInt(hb.readUInt32LE(11));
        const method = hb[25];
        const nameSize = hb.readUInt16LE(26);
        let nameOff = 32;
        if (flags & 0x0100) {
          if (headSize < 40) break;
          packSize += BigInt(hb.readUInt32LE(32)) << 32n;
          unpSize += BigInt(hb.readUInt32LE(36)) << 32n;
          nameOff = 40;
        }
        addSize = packSize;
        const isDir = (flags & 0x00e0) === 0x00e0;
        if (!isDir) {
          if (method !== 0x30) {
            return { needsExternalExtractor: true, videoFiles: [], subtitleFiles: [] };
          }
          const rawName = hb.subarray(nameOff, Math.min(headSize, nameOff + nameSize)).toString('utf8');
          const safeBase = sanitizeFileName(path.basename(rawName.replace(/\\/g, '/')));
          const dataPos = pos + headSize;
          const packNum = Number(packSize);
          if (safeBase && dataPos + packNum <= fileSize) {
            entries.push({ safeBase, dataPos, size: packNum });
          }
        }
      } else if (flags & 0x8000) {
        addSize = BigInt(probeBuf.readUInt32LE(7));
      }

      pos += headSize + Number(addSize);
      if (type === 0x7b) break;
    }

    const videoFiles = [];
    const subtitleFiles = [];
    const copyBuf = Buffer.alloc(4 * 1024 * 1024);
    let idx = 0;

    for (const entry of entries) {
      const isVideo = ARCHIVE_VIDEO_EXT_RE.test(entry.safeBase) && !ARCHIVE_IGNORE_VIDEO_RE.test(entry.safeBase);
      const isSub = ARCHIVE_SUB_EXT_RE.test(entry.safeBase) && entry.size >= 100 && entry.size <= 10 * 1024 * 1024;
      if (!isVideo && !isSub) continue;

      let targetPath = path.join(outDir, entry.safeBase);
      if (fs.existsSync(targetPath)) {
        idx++;
        const ext = path.extname(entry.safeBase);
        const stem = entry.safeBase.slice(0, entry.safeBase.length - ext.length);
        targetPath = path.join(outDir, `${stem}_${idx}${ext}`);
      }
      const wfd = fs.openSync(targetPath, 'w');
      try {
        let left = entry.size;
        let cur = entry.dataPos;
        while (left > 0) {
          const toRead = Math.min(copyBuf.length, left);
          const readBytes = fs.readSync(fd, copyBuf, 0, toRead, cur);
          if (readBytes <= 0) break;
          fs.writeSync(wfd, copyBuf, 0, readBytes);
          cur += readBytes;
          left -= readBytes;
        }
      } finally {
        fs.closeSync(wfd);
      }
      if (isVideo) videoFiles.push(targetPath);
      else subtitleFiles.push(targetPath);
    }

    videoFiles.sort(naturalPartSort);
    subtitleFiles.sort(naturalPartSort);
    return { needsExternalExtractor: false, videoFiles, subtitleFiles };
  } finally {
    fs.closeSync(fd);
  }
}

export async function concatVideoPartsLossless(partPaths, outputMkvPath) {
  const listPath = `${outputMkvPath}.concat.txt`;
  const listContent = partPaths
    .map((p) => `file '${String(p).replace(/\\/g, '/').replace(/'/g, "'\\''")}'`)
    .join('\n');
  fs.writeFileSync(listPath, `${listContent}\n`, 'utf8');
  try {
    await execFileAsync(
      'ffmpeg',
      [
        '-y',
        '-v',
        'error',
        '-fflags',
        '+genpts',
        '-f',
        'concat',
        '-safe',
        '0',
        '-i',
        listPath,
        '-map',
        '0',
        '-c',
        'copy',
        outputMkvPath,
      ],
      { maxBuffer: 10 * 1024 * 1024, timeout: 10 * 60 * 1000 }
    );
  } finally {
    fs.rmSync(listPath, { force: true });
  }
  return outputMkvPath;
}

/**
 * Si un archivo descargado (incluso renombrado a .avi/.mkv) resulta ser un contenedor RAR/ZIP,
 * lo extrae en un directorio temporal en el mismo volumen y, si contiene varias partes (Parte1+Parte2 / CD1+CD2),
 * las concatena sin recodificar en un único .mkv listo para Jellyfin.
 */
export async function preparePlayableVideoFile(
  srcPath,
  { workRoot = null, onStage = null, concatImpl = concatVideoPartsLossless } = {}
) {
  const archiveType = inspectArchiveMagic(srcPath);
  if (!archiveType) {
    return {
      playablePath: srcPath,
      extracted: false,
      archiveType: null,
      mergedParts: 0,
      extractedSubtitlePaths: [],
      cleanup: () => {},
    };
  }

  const baseDir = workRoot && fs.existsSync(workRoot) ? workRoot : path.dirname(srcPath);
  const workDir = path.join(baseDir, `.sebitv-extract-${Date.now()}-${crypto.randomBytes(4).toString('hex')}`);
  fs.mkdirSync(workDir, { recursive: true });
  const cleanup = () => {
    try {
      fs.rmSync(workDir, { recursive: true, force: true });
    } catch {
      // ignore cleanup error
    }
  };

  try {
    onStage?.('Extrayendo vídeo empaquetado...');
    let videoFiles = [];
    let subtitleFiles = [];
    let needsExternal = archiveType !== 'rar4';

    if (archiveType === 'rar4') {
      const r = extractRar4StoredFiles(srcPath, workDir);
      needsExternal = r.needsExternalExtractor;
      videoFiles = r.videoFiles;
      subtitleFiles = r.subtitleFiles;
    }

    if (needsExternal) {
      const extractCmds =
        archiveType === 'zip'
          ? [
              ['unzip', ['-oq', srcPath, '-d', workDir]],
              ['bsdtar', ['-xf', srcPath, '-C', workDir]],
            ]
          : [
              ['bsdtar', ['-xf', srcPath, '-C', workDir]],
              ['7z', ['x', '-y', `-o${workDir}`, srcPath]],
              ['unrar', ['x', '-o+', '-p-', srcPath, `${workDir}${path.sep}`]],
            ];
      let extractedOk = false;
      let lastErr = null;
      for (const [cmd, args] of extractCmds) {
        try {
          await execFileAsync(cmd, args, { maxBuffer: 10 * 1024 * 1024, timeout: 5 * 60 * 1000 });
          extractedOk = true;
          break;
        } catch (err) {
          lastErr = err;
          if (err?.code === 'ENOENT') continue;
          throw new Error(`No se pudo descomprimir el archivo ${archiveType.toUpperCase()}: ${err.message}`);
        }
      }
      if (!extractedOk) {
        throw new Error(
          `El archivo está comprimido en formato ${archiveType.toUpperCase()} y no hay descompresor compatible (${lastErr?.message || 'sin herramienta'}).`
        );
      }
      const collected = collectExtractedMediaFiles(workDir);
      videoFiles = collected.videoFiles;
      subtitleFiles = collected.subtitleFiles;
    }

    if (videoFiles.length === 0) {
      throw new Error(`El archivo ${archiveType.toUpperCase()} no contiene ningún vídeo reproducible.`);
    }

    if (videoFiles.length === 1) {
      return {
        playablePath: videoFiles[0],
        extracted: true,
        archiveType,
        mergedParts: 0,
        extractedSubtitlePaths: subtitleFiles,
        cleanup,
      };
    }

    const sized = videoFiles.map((p) => ({ path: p, size: fs.statSync(p).size }));
    const maxSize = Math.max(...sized.map((x) => x.size));
    const explicitParts = sized.filter(
      (x) => MULTI_PART_NAME_RE.test(path.basename(x.path)) && x.size > 0 && x.size >= maxSize * 0.15
    );
    const comparableParts = sized.filter((x) => x.size >= Math.max(100 * 1024 * 1024, maxSize * 0.25));
    const partsToMerge =
      explicitParts.length >= 2
        ? explicitParts.map((x) => x.path)
        : comparableParts.length >= 2 && comparableParts.length <= 4
          ? comparableParts.map((x) => x.path)
          : null;

    if (!partsToMerge) {
      const largest = [...sized].sort((a, b) => b.size - a.size)[0].path;
      return {
        playablePath: largest,
        extracted: true,
        archiveType,
        mergedParts: 0,
        extractedSubtitlePaths: subtitleFiles,
        cleanup,
      };
    }

    onStage?.(`Uniendo ${partsToMerge.length} partes de vídeo sin recodificar...`);
    const mergedMkvPath = path.join(workDir, 'merged.mkv');
    await concatImpl(partsToMerge, mergedMkvPath);
    // Borrar inmediatamente las partes intermedias para liberar espacio en el volumen compartido antes de enlazar
    for (const p of videoFiles) {
      fs.rmSync(p, { force: true });
    }
    return {
      playablePath: mergedMkvPath,
      extracted: true,
      archiveType,
      mergedParts: partsToMerge.length,
      extractedSubtitlePaths: subtitleFiles,
      cleanup,
    };
  } catch (err) {
    cleanup();
    throw err;
  }
}

export async function applyMkvTrackDefaults(filePath, evalResult) {
  if (!filePath.toLowerCase().endsWith('.mkv') || evalResult?.manualOverride) return;
  const args = [filePath];
  const nameUpdates = evalResult?.trackNameUpdates || {};

  for (let i = 1; i <= (evalResult.totalAudioTracks || 0); i++) {
    const isDef = i === evalResult.preferredAudioTrackNumber ? '1' : '0';
    args.push('--edit', `track:a${i}`, '--set', `flag-default=${isDef}`);
    if (isDef === '1' && evalResult.repairAudioLang) {
      args.push('--set', `language=${evalResult.repairAudioLang}`);
    }
    if (nameUpdates[`a${i}`]) {
      args.push('--set', `name=${nameUpdates[`a${i}`]}`);
    }
  }

  for (let i = 1; i <= (evalResult.totalSubTracks || 0); i++) {
    if (evalResult.disableAllFullSubs) {
      args.push('--edit', `track:s${i}`, '--set', 'flag-default=0');
    } else {
      const isDef = i === evalResult.preferredSubTrackNumber ? '1' : '0';
      args.push('--edit', `track:s${i}`, '--set', `flag-default=${isDef}`);
      if (isDef === '1') {
        args.push('--set', 'flag-forced=0');
        if (evalResult.repairSubLang) {
          args.push('--set', `language=${evalResult.repairSubLang}`);
        }
      }
    }
    if (nameUpdates[`s${i}`]) {
      args.push('--set', `name=${nameUpdates[`s${i}`]}`);
    }
  }

  if (args.length <= 1) return;
  try {
    await execFileAsync('mkvpropedit', args);
  } catch {
    // Continuar si el contenedor no admite edición EBML
  }
}

const SRT_TIMING_RE =
  /^(\d{1,2}:\d{2}:\d{2})[,.](\d{3})\s*-->\s*(\d{1,2}:\d{2}:\d{2})[,.](\d{3})/;
const SPANISH_SUB_FILE_RE =
  /\b(spa|esp|spanish|espa[ñn]ol|castellano|latino|es-es|es-la)\b|\.(?:es|spa)\.(?:srt|ass|ssa|vtt)$/i;
const FOREIGN_NON_EN_SUB_FILE_RE =
  /(?:^|[\s._/-])(fre|fra|french|ger|deu|german|ita|italian|por|pt|portuguese|rus|russian|ara|arabic|chi|zho|chinese|kor|korean|tur|turkish|pol|polish|dut|nld|dutch|bul|srp|scc|vie|ind|tha|per|fas|rum|ron|cze|ces|hun|gre|ell|heb|swe|nor|dan|fin|jpn|jap|japanese)(?:$|[\s._/-])/i;
const TEXT_SUB_CODECS = new Set(['subrip', 'srt', 'ass', 'ssa', 'webvtt', 'mov_text', 'text']);
const SUBTITLE_EXTENSIONS = ['srt', 'ass', 'ssa', 'vtt'];
const SUBTITLE_ALIGNMENT = { bottom: 2, middle: 5, top: 8 };
const ASS_STYLE_FORMAT = 'Name, Fontname, Fontsize, PrimaryColour, SecondaryColour, OutlineColour, BackColour, Bold, Italic, Underline, StrikeOut, ScaleX, ScaleY, Spacing, Angle, BorderStyle, Outline, Shadow, Alignment, MarginL, MarginR, MarginV, Encoding';
const embeddedFonts = new Map();

function assStyle({ font, size, color, outlineColor, outlineWidth, position, bold }, {
  name = 'Default', marginX = 26, marginY = 21, shadow = 0.6,
} = {}) {
  const assColor = (hex) => `&H00${hex.slice(5, 7)}${hex.slice(3, 5)}${hex.slice(1, 3)}`.toUpperCase();
  return `Style: ${name},${font},${size},${assColor(color)},${assColor(color)},${assColor(outlineColor)},&H80000000,${bold ? -1 : 0},0,0,0,100,100,0,0,1,${outlineWidth},${shadow},${SUBTITLE_ALIGNMENT[position]},${marginX},${marginX},${marginY},1`;
}

const DEFAULT_ASS_STYLE = assStyle(DEFAULT_PREFERENCES.subtitleAppearance);
const UNIFORM_ASS_HEADER = `[Script Info]
ScriptType: v4.00+
PlayResX: 640
PlayResY: 360
ScaledBorderAndShadow: yes
WrapStyle: 0

[V4+ Styles]
Format: ${ASS_STYLE_FORMAT}
${DEFAULT_ASS_STYLE}

[Events]
Format: Layer, Start, End, Style, Name, MarginL, MarginR, MarginV, Effect, Text
`;

export function isUniformSubtitle(name, videoStem) {
  return name.startsWith(`${videoStem}.Estilo uniforme.`) && name.endsWith('.default.ass');
}

function assFontAttachment(font, bold) {
  const filename = `${font.replaceAll(' ', '')}-${bold ? 'Bold' : 'Regular'}.ttf`;
  if (!embeddedFonts.has(filename)) {
    const bytes = fs.readFileSync(path.join('/usr/share/fonts/liberation', filename));
    // ASS font attachments encode each six-bit group as an ASCII character offset by 33.
    let encoded = '';
    for (let offset = 0; offset < bytes.length; offset += 3) {
      const first = bytes[offset];
      const second = bytes[offset + 1] ?? 0;
      const third = bytes[offset + 2] ?? 0;
      const group = [first >> 2, ((first & 3) << 4) | (second >> 4), ((second & 15) << 2) | (third >> 6), third & 63];
      for (let i = 0; i < Math.min(bytes.length - offset + 1, 4); i++) encoded += String.fromCharCode(group[i] + 33);
    }
    embeddedFonts.set(filename, `fontname: ${filename.toLowerCase()}\n${encoded.match(/.{1,80}/g).join('\n')}`);
  }
  return embeddedFonts.get(filename);
}

export function linkUniformSubtitle(source, destination, appearance) {
  const style = assStyle(appearance);
  const defaultStyle = style === DEFAULT_ASS_STYLE;
  const existing = fs.statSync(destination, { throwIfNoEntry: false });
  if (defaultStyle && existing) {
    const shared = fs.statSync(source);
    if (shared.dev === existing.dev && shared.ino === existing.ino) return;
  }

  let contents;
  if (!defaultStyle) {
    contents = fs.readFileSync(source, 'utf8').replace(/^Style: Default,[^\r\n]*/m, () => style);
    if (appearance.font !== 'Arial') {
      contents = contents.replace('\n[Events]\n', () => `\n[Fonts]\n${assFontAttachment(appearance.font, appearance.bold)}\n\n[Events]\n`);
    }
    if (existing && fs.readFileSync(destination, 'utf8') === contents) return;
  }
  const temporary = `${destination}.${crypto.randomUUID()}.tmp`;
  try {
    if (defaultStyle) hardlinkOrCopy(source, temporary);
    else fs.writeFileSync(temporary, contents, { flag: 'wx' });
    fs.renameSync(temporary, destination);
  } finally {
    fs.rmSync(temporary, { force: true });
  }
}

function normalizedAnimeCues(ass) {
  const dialogue = [];
  for (const line of ass.split(/\r?\n/)) {
    const cue = /^Dialogue:\s*\d+,([^,]+),([^,]+),(?:[^,]*,){6}(.*)$/.exec(line);
    if (!cue) continue;

    // Drop inline styling and vector drawings. The original track keeps the typesetting.
    let drawing = false;
    const text = cue[3].split(/(\{[^}]*\})/).map((chunk, index) => {
      if (index % 2 === 0) return drawing ? '' : chunk;
      for (const mode of chunk.matchAll(/\\(?:p(\d+)|r)/gi)) drawing = Number(mode[1] || 0) > 0;
      return '';
    }).join('').trim();
    if (!text || !text.replace(/\\[Nnh]/g, '').trim()) continue;
    dialogue.push({ start: cue[1], end: cue[2], text });
  }
  return dialogue;
}

export function animeSubtitleTrackEvents(ass) {
  const toTicks = (timestamp) => {
    const [hours, minutes, seconds] = timestamp.split(':').map(Number);
    return Math.round((hours * 3600 + minutes * 60 + seconds) * 10000000);
  };
  return normalizedAnimeCues(ass).map(({ start, end, text }) => ({
    StartPositionTicks: toTicks(start),
    EndPositionTicks: toTicks(end),
    Text: text.replace(/\\h/g, '\u00a0'),
  }));
}

export function uniformAnimeDialogue(ass, appearance = DEFAULT_PREFERENCES.subtitleAppearance) {
  const dialogue = normalizedAnimeCues(ass).map(({ start, end, text }) => `Dialogue: 0,${start},${end},Default,,0,0,0,,${text}`);
  if (!dialogue.length) return null;
  let header = UNIFORM_ASS_HEADER.replace(DEFAULT_ASS_STYLE, assStyle(appearance));
  if (appearance.font !== 'Arial') {
    header = header.replace('\n[Events]\n', () => `\n[Fonts]\n${assFontAttachment(appearance.font, appearance.bold)}\n\n[Events]\n`);
  }
  return header + dialogue.join('\n') + '\n';
}

export function styleAnimeAss(ass, appearance = DEFAULT_PREFERENCES.subtitleAppearance, embedFont = false) {
  const lines = ass.split(/\r?\n/);
  const stylesStart = lines.findIndex((line) => /^\[V4\+ Styles\]\s*$/i.test(line));
  const eventsStart = lines.findIndex((line) => /^\[Events\]\s*$/i.test(line));
  if (stylesStart < 0 || eventsStart <= stylesStart) return ass;
  const format = (start) => (lines[start + 1]?.match(/^Format:\s*(.*)$/i)?.[1] || '').toLowerCase().split(/\s*,\s*/);
  const styles = format(stylesStart);
  const events = format(eventsStart);
  const styleName = styles.indexOf('name');
  const styleAlignment = styles.indexOf('alignment');
  const eventStyle = events.indexOf('style');
  const effect = events.indexOf('effect');
  const eventMargins = ['marginl', 'marginr', 'marginv'].map((margin) => events.indexOf(margin)).filter((index) => index >= 0);
  if ([styleName, styleAlignment, eventStyle, effect].includes(-1) || events.at(-1) !== 'text') return ass;

  const alignments = new Map(lines.slice(stylesStart + 2, eventsStart).flatMap((line) => {
    const style = /^Style:\s*(.*)$/i.exec(line)?.[1]?.split(',');
    return style?.[styleName] ? [[style[styleName].trim().toLowerCase(), Number(style[styleAlignment])]] : [];
  }));
  let name = 'SebiTV Dialogue';
  while (alignments.has(name.toLowerCase())) name += 'X';

  let changed = false;
  for (let i = eventsStart + 2; i < lines.length && !/^\s*\[/.test(lines[i]); i++) {
    const body = /^Dialogue:\s*(.*)$/i.exec(lines[i])?.[1];
    if (!body) continue;
    const fields = body.split(',', events.length - 1);
    if (fields.length !== events.length - 1) continue;
    const text = body.slice(fields.join(',').length + 1);
    const originalStyle = fields[eventStyle].trim().toLowerCase();
    const overrides = (text.match(/\{[^}]*\}/g) || []).join('');
    const alignment = alignments.get(originalStyle) ?? 2;
    const positioned = /\\(?:pos|move|org|i?clip)\s*\(|\\p\s*[1-9]\d*/i.test(overrides);
    const aligned = /\\(?:an[1-9]|a\d+)\b/i.test(overrides);
    const karaoke = /\\k[oft]?\s*\d/i.test(overrides);
    const typesetStyle = /(?:\bsigns?\d*\b|cartel|karaoke|rom[ae]n?ji|kanji|furigana|ruby|logo|title)/i.test(originalStyle);
    const dialogueStyle = /^(?:default|dialog(?:ue|o)?|main)(?:[\s_-]|$)/i.test(originalStyle);
    if (karaoke && !positioned && !aligned && alignment === 2 && !fields[effect].trim()) {
      lines[i] = `Dialogue: ${fields.join(',')},{\\an8}${text}`;
      continue;
    }
    // Keep authored timing, coordinates, vector masks and compositing on the special events.
    if (positioned || karaoke || typesetStyle || fields[effect].trim() || /\\t\s*\(/i.test(overrides)) continue;
    if ((aligned || alignment !== 2) && !dialogueStyle) continue;

    fields[eventStyle] = name;
    for (const index of eventMargins) fields[index] = '0';
    // Explicit dialogue alignment can keep speech clear of an authored sign, even with custom typography.
    const position = overrides.match(/\\(?:an[1-9]|a\d+)\b/i)?.[0] || (alignment !== 2 && alignment ? `\\an${alignment}` : '');
    const plainText = text.replace(/\{[^}]*\}/g, '');
    lines[i] = `Dialogue: ${fields.join(',')},${position ? `{${position}}` : ''}${plainText}`;
    changed = true;
  }
  if (!changed) return lines.join('\n');

  const pixelDimension = (axis) => Number(new RegExp(`^PlayRes${axis}:\\s*(\\d+)`, 'mi').exec(ass)?.[1]);
  const width = pixelDimension('X') || (pixelDimension('Y') || 288) * 4 / 3;
  const height = pixelDimension('Y') || width * 3 / 4;
  const scale = height / 360;
  const font = appearance.font === 'Arial' ? 'Liberation Sans' : appearance.font;
  const presetSize = DEFAULT_PREFERENCES.subtitleAppearance.size;
  const canonical = assStyle({ ...appearance, font, size: appearance.size * 24 / presetSize * scale,
    outlineWidth: appearance.outlineWidth * scale }, {
    name, marginX: Math.round(width / 64), marginY: Math.round(height * 0.05), shadow: 0.75 * scale,
  }).slice('Style: '.length).split(',');
  const settings = new Map(ASS_STYLE_FORMAT.toLowerCase().split(', ').map((field, index) => [field, canonical[index]]));
  lines.splice(stylesStart + 2, 0, `Style: ${styles.map((field) => settings.get(field) ?? '').join(',')}`);
  if (embedFont) {
    const attachment = assFontAttachment(font, appearance.bold);
    const fonts = lines.findIndex((line) => /^\[Fonts\]\s*$/i.test(line));
    if (fonts < 0) lines.push('', '[Fonts]', attachment, '');
    else lines.splice(fonts + 1, 0, attachment, '');
  }
  return lines.join('\n');
}

export async function ensureUniformAnimeSubtitles(videoPath, selection = {}) {
  const base = path.join(path.dirname(videoPath), path.parse(videoPath).name);
  const dir = path.dirname(videoPath);
  const stem = path.basename(base);
  const existing = fs.readdirSync(dir).find((name) => isUniformSubtitle(name, stem));
  if (existing) return path.join(dir, existing);

  const external = selection.externalSubtitle ?? (selection.streams ? null : SUBTITLE_EXTENSIONS
    .map((ext) => `${base}.es.default.${ext}`).find((file) => fs.existsSync(file)));
  let streamIndex = 0;
  let language = 'es';
  if (!external) {
    const subtitles = (selection.streams ?? await probeMediaStreams(videoPath))
      .filter((stream) => stream.codec_type === 'subtitle');
    streamIndex = selection.trackNumber ? selection.trackNumber - 1 : subtitles.findIndex((stream) => stream.disposition?.default);
    const stream = subtitles[streamIndex];
    if (!stream || !TEXT_SUB_CODECS.has(stream.codec_name) || stream.disposition?.forced || /\b(signs|songs|forced|forzado)\b/i.test(titleTag(stream))) {
      return null;
    }
    const tag = langTag(stream);
    language = selection.language || tag;
    if (language === 'spa' || language === 'castilian') language = 'es';
    if (!/^[a-z]{2,3}(?:-[a-z0-9]{2,8})*$/.test(language) || language === 'any') language = 'und';
  }

  const { stdout } = await execFileAsync('ffmpeg', [
    '-nostdin', '-v', 'error', '-i', external || videoPath, '-map', `0:s:${streamIndex}`,
    '-c:s', 'ass', '-f', 'ass', 'pipe:1',
  ], { maxBuffer: 8 * 1024 * 1024, timeout: 25000 });
  const ass = uniformAnimeDialogue(stdout);
  if (!ass || !fs.existsSync(videoPath)) return null;

  const target = `${base}.Estilo uniforme.${language}.default.ass`;
  const temporary = `${target}.${crypto.randomUUID()}.tmp`;
  try {
    fs.writeFileSync(temporary, ass, { flag: 'wx' });
    if (external) {
      const original = external.replace(/\.es\.default(?=\.[^.]+$)/, '.Original.es');
      if (original !== external) hardlinkOrCopy(external, original);
    }
    fs.renameSync(temporary, target);
    if (external && /\.es\.default\.[^.]+$/.test(external)) fs.unlinkSync(external);
    return target;
  } finally {
    fs.rmSync(temporary, { force: true });
  }
}

function parseSrtCues(rawText = '') {
  const normalized = String(rawText || '')
    .replace(/^\uFEFF/, '')
    .replace(/\r\n?/g, '\n')
    .trim();
  if (!normalized) return [];
  const blocks = normalized.split(/\n{2,}/);
  const cues = [];
  for (const block of blocks) {
    const lines = block.split('\n').map((l) => l.trimEnd());
    const timingIdx = lines.findIndex((l) => SRT_TIMING_RE.test(l.trim()));
    if (timingIdx < 0) continue;
    const m = lines[timingIdx].trim().match(SRT_TIMING_RE);
    const padH = (t) => (t.length === 7 ? `0${t}` : t);
    const timing = `${padH(m[1])},${m[2]} --> ${padH(m[3])},${m[4]}`;
    const body = lines
      .slice(timingIdx + 1)
      .join('\n')
      .replace(/\{\\[^}]+\}/g, '')
      .replace(/<\/?[^>]+>/g, '')
      .replace(/[ \t]+\n/g, '\n')
      .trim();
    if (!body) continue;
    cues.push({ timing, text: body });
  }
  return cues;
}

function readSubtitleFileUtf8(filePath) {
  const buf = fs.readFileSync(filePath);
  const utf8 = buf.toString('utf8');
  return utf8.includes('\uFFFD') ? buf.toString('latin1') : utf8;
}

/**
 * Traduce un archivo SRT (p. ej. English.srt incluido en un WEBRip/YTS sin subtítulos españoles
 * en OpenSubtitles/SubDL) preservando al 100% los timestamps e índices originales.
 * Usa lotes secuenciales con un plazo máximo para que el fallo del servicio permita probar otra fuente.
 */
export async function translateSrtToSpanish(
  rawSrt = '',
  { fetchImpl = fetch, sourceLang = 'en', targetLang = 'es', maxChunkChars = 3200, delayMs = 80, signal } = {}
) {
  const cues = parseSrtCues(rawSrt);
  if (cues.length === 0) return null;

  const chunks = [];
  let cur = [];
  let curChars = 0;
  for (const cue of cues) {
    const entryLen = cue.text.length + 14;
    if (cur.length > 0 && (curChars + entryLen > maxChunkChars || cur.length >= 40)) {
      chunks.push(cur);
      cur = [];
      curChars = 0;
    }
    cur.push(cue);
    curChars += entryLen;
  }
  if (cur.length > 0) chunks.push(cur);

  const outCues = [];
  let translatedCount = 0;
  const deadline = AbortSignal.timeout(35000);
  const translationSignal = signal ? AbortSignal.any([signal, deadline]) : deadline;

  for (let ci = 0; ci < chunks.length; ci++) {
    const chunk = chunks[ci];
    const payload = chunk.map((c, j) => `<<<${j}>>>\n${c.text}`).join('\n');
    let translatedMap = null;

    for (let attempt = 0; attempt < 2; attempt++) {
      if (translationSignal.aborted) {
        logger.warn('MEDIA', 'subtitle.translation_timeout', 'Se agotó el tiempo para traducir los subtítulos.');
        return null;
      }
      try {
        const res = await fetchImpl(
          `https://translate.googleapis.com/translate_a/single?client=gtx&sl=${encodeURIComponent(
            sourceLang
          )}&tl=${encodeURIComponent(targetLang)}&dt=t`,
          {
            method: 'POST',
            headers: {
              'Content-Type': 'application/x-www-form-urlencoded;charset=UTF-8',
              'User-Agent': 'Mozilla/5.0',
            },
            body: new URLSearchParams({ q: payload }).toString(),
            signal: AbortSignal.any([translationSignal, AbortSignal.timeout(8000)]),
          }
        );
        if (res.status === 403 || res.status === 429) {
          logger.warn('MEDIA', 'subtitle.translation_unavailable', `El traductor rechazó la petición (HTTP ${res.status}).`);
          return null;
        }
        if (res.ok) {
          const data = await res.json();
          const joined = (Array.isArray(data?.[0]) ? data[0] : []).map((seg) => seg?.[0] || '').join('');
          const map = new Map();
          const re = /<<<\s*(\d+)\s*>>>\s*([\s\S]*?)(?=<<<\s*\d+\s*>>>|$)/g;
          let m;
          while ((m = re.exec(joined)) !== null) {
            const idx = Number(m[1]);
            const txt = m[2].trim();
            if (idx >= 0 && idx < chunk.length && txt) map.set(idx, txt);
          }
          if (map.size > 0) {
            translatedMap = map;
            break;
          }
        }
      } catch {
        // Reintentar una vez ante error transitorio
      }
      if (attempt === 0 && delayMs > 0) {
        await new Promise((r) => setTimeout(r, Math.min(1200, delayMs * 10)));
      }
    }

    for (let j = 0; j < chunk.length; j++) {
      const trText = translatedMap?.get(j);
      if (trText) {
        translatedCount++;
        outCues.push({ timing: chunk[j].timing, text: trText });
      } else {
        outCues.push(chunk[j]);
      }
    }

    if (ci + 1 < chunks.length && delayMs > 0) {
      await new Promise((r) => setTimeout(r, delayMs));
    }
  }

  if (translatedCount / cues.length < 0.5) return null;
  return `${outCues.map((c, idx) => `${idx + 1}\n${c.timing}\n${c.text}`).join('\n\n')}\n`;
}

async function fetchOpenSubtitlesV3Spanish({
  imdbId,
  seasonNumber,
  episodeNumber,
  releaseName = '',
  fetchImpl = fetch,
  signal,
}) {
  if (!imdbId || !/^tt\d+$/i.test(String(imdbId).trim())) return null;
  const isTv = seasonNumber !== undefined && seasonNumber !== null;
  const url = isTv
    ? `https://opensubtitles-v3.strem.io/subtitles/series/${encodeURIComponent(imdbId)}:${seasonNumber}:${episodeNumber}.json`
    : `https://opensubtitles-v3.strem.io/subtitles/movie/${encodeURIComponent(imdbId)}.json`;

  try {
    const res = await fetchImpl(url, { signal: AbortSignal.any([signal, AbortSignal.timeout(10000)]) });
    if (!res.ok) return null;
    const data = await res.json();
    const relLow = String(releaseName || '').toLowerCase();
    const relTokens = relLow.match(/\b(yts|webrip|web-?dl|bluray|bdrip|world|erai|judas|subsplease)\b/g) || [];

    const spanish = (data?.subtitles || []).filter((s) => {
      const l = String(s?.lang || '').toLowerCase();
      if (!isSpanishLang(l)) return false;
      if (!s?.url) return false;
      const fn = String(s.subtitleFileName || s.movieReleaseName || '');
      if (!isTv && ((Number(s.season) > 0 && Number(s.episode) > 0) || /\bs\d{1,2}[\s._-]*e\d{1,3}\b/i.test(fn))) {
        return false;
      }
      return true;
    });
    if (spanish.length === 0) return null;

    const scoreEntry = (s) => {
      const meta = `${s.subtitleFileName || ''} ${s.movieReleaseName || ''} ${s.releaseGroup || ''}`.toLowerCase();
      let sc = 0;
      if (isCastellanoLabel(meta, '') && !isLatinoLabel(meta, '')) sc += 40;
      else if (!isLatinoLabel(meta, '')) sc += 15;
      for (const tok of relTokens) {
        if (meta.includes(tok)) sc += 20;
      }
      if (/\.srt$/i.test(s.subtitleFileName || '')) sc += 10;
      return sc;
    };

    const sorted = [...spanish].sort((a, b) => scoreEntry(b) - scoreEntry(a));
    for (const chosen of sorted.slice(0, 2)) {
      try {
        const subRes = await fetchImpl(chosen.url, { signal: AbortSignal.any([signal, AbortSignal.timeout(12000)]) });
        if (!subRes.ok) continue;
        const text = await subRes.text();
        if (text.length < 100 || (!text.includes('-->') && !text.includes('[Events]'))) continue;
        const ext = text.includes('[Events]') ? '.ass' : '.srt';
        return { content: text, ext };
      } catch {
        // Probar siguiente candidato
      }
    }
    return null;
  } catch {
    return null;
  }
}

async function extractEmbeddedEnglishSrt(sourceVideoPath, streams, signal) {
  if (!sourceVideoPath || !fs.existsSync(sourceVideoPath)) return null;
  const subStreams = (streams || []).filter((s) => s.codec_type === 'subtitle');
  if (subStreams.length === 0) return null;

  const textSubs = subStreams
    .map((s, pos) => ({
      s,
      pos,
      codec: String(s.codec_name || '').toLowerCase(),
      lang: langTag(s),
      title: titleTag(s),
    }))
    .filter(
      ({ s, codec, title }) =>
        TEXT_SUB_CODECS.has(codec) &&
        !s.disposition?.forced &&
        !PARTIAL_SUBTITLE_TITLE_RE.test(title)
    );
  if (textSubs.length === 0) return null;

  const chosen =
    textSubs.find(({ lang, title }) => isEnglishLang(lang) || /\b(english|eng)\b/i.test(title)) ||
    textSubs.find(({ lang }) => !lang || lang === 'und') ||
    null;
  if (!chosen) return null;

  try {
    const { stdout } = await execFileAsync(
      'ffmpeg',
      ['-y', '-v', 'error', '-i', sourceVideoPath, '-map', `0:s:${chosen.pos}`, '-f', 'srt', 'pipe:1'],
      { maxBuffer: 20 * 1024 * 1024, timeout: 25000, signal }
    );
    return stdout && stdout.includes('-->') ? stdout : null;
  } catch {
    return null;
  }
}

export function findLocalEpisodeSpanishSubtitle(dataDir, tmdbId, seasonNumber, episodeNumber) {
  if (!dataDir || !Number.isInteger(tmdbId) || !Number.isInteger(seasonNumber) || !Number.isInteger(episodeNumber)) {
    return null;
  }
  const episodeCode = `S${String(seasonNumber).padStart(2, '0')}E${String(episodeNumber).padStart(2, '0')}`;
  const episodePath = path.join(dataDir, 'subtitles', String(tmdbId), episodeCode);
  for (const ext of SUBTITLE_EXTENSIONS) {
    const local = `${episodePath}.es.${ext}`;
    if (fs.statSync(local, { throwIfNoEntry: false })?.isFile()) return local;
  }
  return null;
}

export async function fetchExternalSpanishSubtitle({
  dataDir,
  subdlApiKey,
  imdbId,
  tmdbId,
  seasonNumber,
  episodeNumber,
  imdbSeasonNumber = null,
  imdbEpisodeNumber = null,
  destVideoPath,
  releaseName = '',
  localSubtitleCandidates = [],
  sourceVideoPath = null,
  streams = [],
  fetchImpl = fetch,
}) {
  const baseNoExt = destVideoPath.slice(0, destVideoPath.length - path.extname(destVideoPath).length);
  const signal = AbortSignal.timeout(60000);
  const remoteSeason = imdbSeasonNumber ?? seasonNumber;
  const remoteEpisode = imdbEpisodeNumber ?? episodeNumber;

  const local = findLocalEpisodeSpanishSubtitle(dataDir, tmdbId, seasonNumber, episodeNumber);
  if (local) {
    const finalSubPath = `${baseNoExt}.es.default${path.extname(local)}`;
    fs.mkdirSync(path.dirname(finalSubPath), { recursive: true });
    fs.copyFileSync(local, finalSubPath);
    return finalSubPath;
  }

  // 1. SubDL API (si el usuario configuró API Key en Ajustes)
  if (subdlApiKey) {
    const url = new URL('https://api.subdl.com/api/v1/subtitles');
    url.searchParams.set('api_key', subdlApiKey);
    if (imdbId) url.searchParams.set('imdb_id', imdbId);
    else if (tmdbId) url.searchParams.set('tmdb_id', String(tmdbId));
    if (remoteSeason !== undefined && remoteSeason !== null) {
      url.searchParams.set('season_number', String(remoteSeason));
      url.searchParams.set('episode_number', String(remoteEpisode));
      url.searchParams.set('type', 'tv');
    } else {
      url.searchParams.set('type', 'movie');
    }
    url.searchParams.set('languages', 'ES');

    try {
      const res = await fetchImpl(url, { signal: AbortSignal.any([signal, AbortSignal.timeout(12000)]) });
      if (res.ok) {
        const data = await res.json();
        const subs = data?.subtitles || [];
        if (subs.length > 0) {
          const sorted = [...subs].sort((a, b) => {
            const aCast = /castellano|espa[ñn]a|es-es/i.test(`${a.release_name || ''} ${a.comment || ''}`) ? 1 : 0;
            const bCast = /castellano|espa[ñn]a|es-es/i.test(`${b.release_name || ''} ${b.comment || ''}`) ? 1 : 0;
            return bCast - aCast;
          });

          const chosen = sorted[0];
          if (chosen?.url) {
            const dlUrl = chosen.url.startsWith('http') ? chosen.url : `https://dl.subdl.com${chosen.url}`;
            const zipRes = await fetchImpl(dlUrl, { signal: AbortSignal.any([signal, AbortSignal.timeout(15000)]) });
            if (zipRes.ok) {
              const buf = Buffer.from(await zipRes.arrayBuffer());
              if (buf[0] === 0x50 && buf[1] === 0x4b) {
                const tmpZip = `${destVideoPath}.subtmp.zip`;
                fs.writeFileSync(tmpZip, buf);
                try {
                  const { stdout } = await execFileAsync('unzip', ['-Z1', tmpZip], { signal });
                  const subEntry = stdout
                    .split('\n')
                    .map((l) => l.trim())
                    .find((l) => /\.(srt|ass|ssa|vtt)$/i.test(l));
                  if (subEntry) {
                    const ext = path.extname(subEntry).toLowerCase();
                    const finalSubPath = `${baseNoExt}.es.default${ext}`;
                    const { stdout: subContent } = await execFileAsync('unzip', ['-p', tmpZip, subEntry], {
                      encoding: 'buffer',
                      maxBuffer: 20 * 1024 * 1024,
                      signal,
                    });
                    fs.writeFileSync(finalSubPath, subContent);
                    return finalSubPath;
                  }
                } finally {
                  fs.rmSync(tmpZip, { force: true });
                }
              }
            }
          }
        }
      }
    } catch {
      // Continuar con OpenSubtitles v3 / subtítulo incluido en torrent
    }
  }

  // 2. OpenSubtitles v3 público (sin API Key, por IMDb ID exacto)
  const osv3 = await fetchOpenSubtitlesV3Spanish({
    imdbId,
    seasonNumber: remoteSeason,
    episodeNumber: remoteEpisode,
    releaseName,
    fetchImpl,
    signal,
  });
  if (osv3?.content) {
    const finalSubPath = `${baseNoExt}.es.default${osv3.ext}`;
    fs.mkdirSync(path.dirname(finalSubPath), { recursive: true });
    fs.writeFileSync(finalSubPath, osv3.content, 'utf8');
    return finalSubPath;
  }

  // 3. Subtítulos incluidos junto al vídeo dentro del torrent (español directo o traducción automática de English.srt)
  const validLocals = (localSubtitleCandidates || []).filter((p) => {
    try {
      const st = fs.statSync(p);
      return st.isFile() && st.size >= 200 && st.size <= 5 * 1024 * 1024;
    } catch {
      return false;
    }
  });

  if (validLocals.length > 0) {
    const directEs = validLocals
      .filter((p) => SPANISH_SUB_FILE_RE.test(path.basename(p)))
      .sort((a, b) => (isCastellanoLabel(b, '') ? 1 : 0) - (isCastellanoLabel(a, '') ? 1 : 0))[0];
    if (directEs) {
      const ext = path.extname(directEs).toLowerCase() || '.srt';
      const finalSubPath = `${baseNoExt}.es.default${ext}`;
      fs.mkdirSync(path.dirname(finalSubPath), { recursive: true });
      fs.copyFileSync(directEs, finalSubPath);
      return finalSubPath;
    }

    const scoreEngCandidate = (p) => {
      const base = path.basename(p).toLowerCase();
      let sc = 0;
      if (/\b(eng|english)\b/i.test(base)) sc += 30;
      if (/\b(sdh|hi|forced|signs|songs)\b|\.(hi|sdh)\./i.test(base)) sc -= 40;
      if (base.endsWith('.srt')) sc += 15;
      else if (base.endsWith('.vtt')) sc += 10;
      return sc;
    };

    const engLocal = validLocals
      .filter((p) => !FOREIGN_NON_EN_SUB_FILE_RE.test(path.basename(p)))
      .sort((a, b) => scoreEngCandidate(b) - scoreEngCandidate(a))[0];
    if (engLocal) {
      let rawText = null;
      if (/\.(ass|ssa)$/i.test(engLocal)) {
        try {
          const { stdout } = await execFileAsync('ffmpeg', ['-y', '-v', 'error', '-i', engLocal, '-f', 'srt', 'pipe:1'], {
            maxBuffer: 20 * 1024 * 1024,
            timeout: 20000,
            signal,
          });
          rawText = stdout;
        } catch {
          rawText = null;
        }
      } else {
        rawText = readSubtitleFileUtf8(engLocal);
      }
      if (rawText) {
        const translated = await translateSrtToSpanish(rawText, { fetchImpl, signal });
        if (translated) {
          const finalSubPath = `${baseNoExt}.es.default.srt`;
          fs.mkdirSync(path.dirname(finalSubPath), { recursive: true });
          fs.writeFileSync(finalSubPath, translated, 'utf8');
          return finalSubPath;
        }
      }
    }
  }

  // 4. Último recurso: extraer pista de subtítulos inglesa embebida (ej. MKV SubsPlease sin Spanish en OpenSubtitles) y traducirla
  if (sourceVideoPath && streams.length > 0) {
    const embeddedSrt = await extractEmbeddedEnglishSrt(sourceVideoPath, streams, signal);
    if (embeddedSrt) {
      const translated = await translateSrtToSpanish(embeddedSrt, { fetchImpl, signal });
      if (translated) {
        const finalSubPath = `${baseNoExt}.es.default.srt`;
        fs.mkdirSync(path.dirname(finalSubPath), { recursive: true });
        fs.writeFileSync(finalSubPath, translated, 'utf8');
        return finalSubPath;
      }
    }
  }

  return null;
}

export function writeTvShowSkeleton(seriesDir, details) {
  fs.mkdirSync(seriesDir, { recursive: true });
  const nfoPath = path.join(seriesDir, 'tvshow.nfo');
  const lines = [
    '<?xml version="1.0" encoding="utf-8" standalone="yes"?>',
    '<tvshow>',
    `  <title>${escapeXml(details.title)}</title>`,
    details.originalTitle ? `  <originaltitle>${escapeXml(details.originalTitle)}</originaltitle>` : '',
    details.year ? `  <year>${details.year}</year>` : '',
    details.overview ? `  <plot>${escapeXml(details.overview)}</plot>` : '',
    `  <tmdbid>${details.tmdbId}</tmdbid>`,
    details.imdbId ? `  <imdb_id>${escapeXml(details.imdbId)}</imdb_id>` : '',
    details.tvdbId ? `  <tvdbid>${details.tvdbId}</tvdbid>` : '',
    details.posterUrl ? `  <thumb aspect="poster">${escapeXml(details.posterUrl)}</thumb>` : '',
    details.backdropUrl ? `  <fanart><thumb>${escapeXml(details.backdropUrl)}</thumb></fanart>` : '',
    '</tvshow>',
  ].filter(Boolean);

  fs.writeFileSync(nfoPath, lines.join('\n'), 'utf8');

  for (const s of details.seasons || []) {
    const seasonFolder =
      s.seasonNumber === 0 ? 'Season 00' : `Season ${String(s.seasonNumber).padStart(2, '0')}`;
    fs.mkdirSync(path.join(seriesDir, seasonFolder), { recursive: true });
  }
}

export function writeMovieNfo(movieDir, details) {
  fs.mkdirSync(movieDir, { recursive: true });
  const nfoPath = path.join(movieDir, 'movie.nfo');
  const lines = [
    '<?xml version="1.0" encoding="utf-8" standalone="yes"?>',
    '<movie>',
    `  <title>${escapeXml(details.title)}</title>`,
    details.originalTitle ? `  <originaltitle>${escapeXml(details.originalTitle)}</originaltitle>` : '',
    details.year ? `  <year>${details.year}</year>` : '',
    details.overview ? `  <plot>${escapeXml(details.overview)}</plot>` : '',
    `  <tmdbid>${details.tmdbId}</tmdbid>`,
    details.imdbId ? `  <imdbid>${escapeXml(details.imdbId)}</imdbid>` : '',
    details.posterUrl ? `  <thumb aspect="poster">${escapeXml(details.posterUrl)}</thumb>` : '',
    '</movie>',
  ].filter(Boolean);
  fs.writeFileSync(nfoPath, lines.join('\n'), 'utf8');
}

export function hardlinkOrCopy(srcPath, destPath) {
  fs.mkdirSync(path.dirname(destPath), { recursive: true });
  if (fs.existsSync(destPath)) {
    try {
      const stSrc = fs.statSync(srcPath);
      const stDest = fs.statSync(destPath);
      if (stSrc.dev === stDest.dev && stSrc.ino === stDest.ino && stSrc.size === stDest.size) {
        return;
      }
    } catch {
      // Reemplazar si falla stat
    }
    fs.rmSync(destPath, { force: true });
  }
  try {
    fs.linkSync(srcPath, destPath);
  } catch {
    fs.copyFileSync(srcPath, destPath);
  }
}
