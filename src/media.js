import fs from 'node:fs';
import path from 'node:path';
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import { DEFAULT_PREFERENCES, inspectReleaseLanguages } from './preferences.js';

const execFileAsync = promisify(execFile);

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

function titleTag(stream) {
  return (stream?.tags?.title || stream?.tags?.TITLE || '').toLowerCase().trim();
}

const isSpanishLang = (l) => ['spa', 'es', 'es-es', 'es-419', 'es-la', 'es-mx', 'castilian'].includes(l);
const isJapaneseLang = (l) => ['jpn', 'ja', 'jp'].includes(l);
const isEnglishLang = (l) => ['eng', 'en', 'en-us', 'en-gb'].includes(l);
const isLatinoLabel = (t, l) =>
  ['es-419', 'es-la', 'es-mx'].includes(l) || /\b(latin|latino|latam|419|la\b|mex)/i.test(t);
const isCastellanoLabel = (t, l) =>
  l === 'es-es' || /\b(castellano|castilian|espa[ñn]a|spain|european|es-es|esp\b)/i.test(t);

function findAudioStreamForCode(audioStreams, code, { isAnime = false, totalSubTracks = 0, fileName = '' } = {}) {
  if (!code || code === 'none') return -1;
  if (code === 'any') return audioStreams.length > 0 ? 0 : -1;
  const fileLang = fileName ? inspectReleaseLanguages(fileName) : null;
  if (code === 'ja') {
    const explicitJa = audioStreams.findIndex(
      (s) => isJapaneseLang(langTag(s)) || /\b(japanese|japon[eé]s|jpn)\b/i.test(titleTag(s))
    );
    if (explicitJa >= 0) return explicitJa;
    // En releases de anime (ej. Erai-raws MKV o WEBRip/YTS MP4 con .srt externo) con 1 sola pista de audio sin código ISO ('und'/''), el audio es Japonés original salvo anuncio explícito de otro doblaje
    const allowUntaggedAnimeJa =
      isAnime &&
      audioStreams.length === 1 &&
      (totalSubTracks > 0 ||
        (!fileLang?.hasExplicitCastellano && !fileLang?.hasExplicitLatino && !fileLang?.hasEngDubOnly));
    if (allowUntaggedAnimeJa) {
      const l = langTag(audioStreams[0]);
      const t = titleTag(audioStreams[0]);
      if (
        (!l || l === 'und' || l === 'unk') &&
        !isSpanishLang(l) &&
        !isCastellanoLabel(t, l) &&
        !isLatinoLabel(t, l) &&
        !/\b(english|ingl[eé]s|french|german|italian|spanish|espa[ñn]ol|castellano|latino)\b/i.test(t)
      ) {
        return 0;
      }
    }
    return -1;
  }
  if (code === 'es-ES') {
    const idx = audioStreams.findIndex((s) => {
      const l = langTag(s);
      const t = titleTag(s);
      if (isLatinoLabel(t, l)) return false;
      return isSpanishLang(l) || isCastellanoLabel(t, l);
    });
    if (idx >= 0) return idx;
    // Rips españoles (simples o Dual Castellano+Inglés en MejorTorrent/Wolfmax/AVI sin metadatos ISO) donde la pista Castellano viene como 'und'/vacía.
    // En anime con subtítulos embebidos o sin etiqueta Castellano en el archivo, NUNCA asumir que una pista 'und' es Castellano (es Japonés original).
    if (isAnime && (totalSubTracks > 0 || !fileLang?.hasExplicitCastellano)) return -1;
    const isUntaggedLang = (s) => {
      const l = langTag(s);
      return !l || l === 'und' || l === 'unk';
    };
    const untaggedIdx = audioStreams.findIndex((s) => {
      const l = langTag(s);
      const t = titleTag(s);
      if (!isUntaggedLang(s)) return false;
      if (isLatinoLabel(t, l)) return false;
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
        audioStreams.some((s, i) => i !== untaggedIdx && isEnglishLang(langTag(s))))
    ) {
      return untaggedIdx;
    }
    return -1;
  }
  if (code === 'es-419') {
    const idx = audioStreams.findIndex((s) => isLatinoLabel(titleTag(s), langTag(s)));
    if (idx >= 0) return idx;
    return audioStreams.findIndex((s) => isSpanishLang(langTag(s)));
  }
  if (code === 'en') {
    return audioStreams.findIndex(
      (s) => isEnglishLang(langTag(s)) || /\b(english|ingl[eé]s)\b/i.test(titleTag(s))
    );
  }
  return -1;
}

function findSubtitleStreamForCode(subStreams, code) {
  if (!code || code === 'none' || code === 'off') return null;

  const fullSubs = subStreams
    .map((s, pos) => ({ s, pos, lang: langTag(s), title: titleTag(s) }))
    .filter(({ s, title }) => !s.disposition?.forced && !/\b(signs|songs|forced|forzado)\b/i.test(title));

  if (code === 'any') {
    return fullSubs[0] ? { ...fullSubs[0], subKind: fullSubs[0].lang || 'any' } : null;
  }

  const spanishSubs = fullSubs.filter(
    ({ lang, title }) =>
      isSpanishLang(lang) || /\b(spanish|espa[ñn]ol|castellano|castilian|latino)\b/i.test(title)
  );
  const hasExplicitLatino = spanishSubs.some(({ title, lang }) => isLatinoLabel(title, lang));

  if (code === 'es-ES') {
    let chosen = spanishSubs.find(({ title, lang }) => isCastellanoLabel(title, lang));
    if (!chosen && hasExplicitLatino) {
      chosen = spanishSubs.find(({ title, lang }) => !isLatinoLabel(title, lang));
    }
    if (!chosen && spanishSubs.length === 1 && !hasExplicitLatino) {
      chosen = spanishSubs[0];
    }
    return chosen ? { ...chosen, subKind: 'es-ES' } : null;
  }

  if (code === 'es-419') {
    const chosen =
      spanishSubs.find(({ title, lang }) => isLatinoLabel(title, lang)) || spanishSubs[0] || null;
    return chosen ? { ...chosen, subKind: 'es-419' } : null;
  }

  if (code === 'en') {
    const chosen = fullSubs.find(
      ({ lang, title }) => isEnglishLang(lang) || /\b(english|ingl[eé]s)\b/i.test(title)
    );
    return chosen ? { ...chosen, subKind: 'en' } : null;
  }

  return null;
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

  for (const code of audioTiers) {
    const idx = findAudioStreamForCode(audioStreams, code, {
      isAnime,
      totalSubTracks: subStreams.length,
      fileName,
    });
    if (idx >= 0) {
      chosenAudioPos = idx;
      matchedAudioCode = code;
      break;
    }
  }

  if (chosenAudioPos < 0) {
    return {
      valid: false,
      needsExternalSub: false,
      reason: `El vídeo no contiene ninguna pista de audio compatible con tus preferencias (${audioTiers
        .filter((x) => x && x !== 'none')
        .join(' > ')}).`,
    };
  }

  const isoForCode = { ja: 'jpn', 'es-ES': 'spa', 'es-419': 'spa', en: 'eng' };
  const rawAudLang = String(audioStreams[chosenAudioPos]?.tags?.language || '').trim().toLowerCase();
  const repairAudioLang = !rawAudLang || rawAudLang === 'und' ? isoForCode[matchedAudioCode] || null : null;

  // 2. Si los subtítulos están en 'off' -> desactivar todos los subtítulos completos
  if (profile.subPrimary === 'off') {
    return {
      valid: true,
      preferredAudioTrackNumber: chosenAudioPos + 1,
      preferredSubTrackNumber: null,
      repairAudioLang,
      repairSubLang: null,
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
  });
  if (profile.allowSpanishAudioWithoutSubs && (matchedAudioCode === 'es-ES' || castAudioPos >= 0)) {
    return {
      valid: true,
      subKind: 'dubbed-es-ES',
      preferredAudioTrackNumber: (castAudioPos >= 0 ? castAudioPos : chosenAudioPos) + 1,
      preferredSubTrackNumber: null,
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
  return streams;
}

export async function applyMkvTrackDefaults(filePath, evalResult) {
  if (!filePath.toLowerCase().endsWith('.mkv') || evalResult?.manualOverride) return;
  const args = [filePath];

  for (let i = 1; i <= (evalResult.totalAudioTracks || 0); i++) {
    const isDef = i === evalResult.preferredAudioTrackNumber ? '1' : '0';
    args.push('--edit', `track:a${i}`, '--set', `flag-default=${isDef}`);
    if (isDef === '1' && evalResult.repairAudioLang) {
      args.push('--set', `language=${evalResult.repairAudioLang}`);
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
 * ponytail: usa el endpoint gratuito translate.googleapis.com gtx en lotes secuenciales (~15-20s por película);
 * si el volumen creciese mucho, migrar a DeepL o LibreTranslate local.
 */
export async function translateSrtToSpanish(
  rawSrt = '',
  { fetchImpl = fetch, sourceLang = 'en', targetLang = 'es', maxChunkChars = 3200, delayMs = 80 } = {}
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

  for (let ci = 0; ci < chunks.length; ci++) {
    const chunk = chunks[ci];
    const payload = chunk.map((c, j) => `<<<${j}>>>\n${c.text}`).join('\n');
    let translatedMap = null;

    for (let attempt = 0; attempt < 2; attempt++) {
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
            signal: AbortSignal.timeout(15000),
          }
        );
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
}) {
  if (!imdbId || !/^tt\d+$/i.test(String(imdbId).trim())) return null;
  const isTv = seasonNumber !== undefined && seasonNumber !== null;
  const url = isTv
    ? `https://opensubtitles-v3.strem.io/subtitles/series/${encodeURIComponent(imdbId)}:${seasonNumber}:${episodeNumber}.json`
    : `https://opensubtitles-v3.strem.io/subtitles/movie/${encodeURIComponent(imdbId)}.json`;

  try {
    const res = await fetchImpl(url, { signal: AbortSignal.timeout(10000) });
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
        const subRes = await fetchImpl(chosen.url, { signal: AbortSignal.timeout(12000) });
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

async function extractEmbeddedEnglishSrt(sourceVideoPath, streams = []) {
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
        !/\b(signs|songs|forced|forzado)\b/i.test(title)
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
      { maxBuffer: 20 * 1024 * 1024, timeout: 25000 }
    );
    return stdout && stdout.includes('-->') ? stdout : null;
  } catch {
    return null;
  }
}

export async function fetchExternalSpanishSubtitle({
  subdlApiKey,
  imdbId,
  tmdbId,
  seasonNumber,
  episodeNumber,
  destVideoPath,
  releaseName = '',
  localSubtitleCandidates = [],
  sourceVideoPath = null,
  streams = [],
  fetchImpl = fetch,
}) {
  const baseNoExt = destVideoPath.slice(0, destVideoPath.length - path.extname(destVideoPath).length);

  // 1. SubDL API (si el usuario configuró API Key en Ajustes)
  if (subdlApiKey) {
    const url = new URL('https://api.subdl.com/api/v1/subtitles');
    url.searchParams.set('api_key', subdlApiKey);
    if (imdbId) url.searchParams.set('imdb_id', imdbId);
    else if (tmdbId) url.searchParams.set('tmdb_id', String(tmdbId));
    if (seasonNumber !== undefined && seasonNumber !== null) {
      url.searchParams.set('season_number', String(seasonNumber));
      url.searchParams.set('episode_number', String(episodeNumber));
      url.searchParams.set('type', 'tv');
    } else {
      url.searchParams.set('type', 'movie');
    }
    url.searchParams.set('languages', 'ES');

    try {
      const res = await fetchImpl(url, { signal: AbortSignal.timeout(12000) });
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
            const zipRes = await fetchImpl(dlUrl, { signal: AbortSignal.timeout(15000) });
            if (zipRes.ok) {
              const buf = Buffer.from(await zipRes.arrayBuffer());
              if (buf[0] === 0x50 && buf[1] === 0x4b) {
                const tmpZip = `${destVideoPath}.subtmp.zip`;
                fs.writeFileSync(tmpZip, buf);
                try {
                  const { stdout } = await execFileAsync('unzip', ['-Z1', tmpZip]);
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
    seasonNumber,
    episodeNumber,
    releaseName,
    fetchImpl,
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
          });
          rawText = stdout;
        } catch {
          rawText = null;
        }
      } else {
        rawText = readSubtitleFileUtf8(engLocal);
      }
      if (rawText) {
        const translated = await translateSrtToSpanish(rawText, { fetchImpl });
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
    const embeddedSrt = await extractEmbeddedEnglishSrt(sourceVideoPath, streams);
    if (embeddedSrt) {
      const translated = await translateSrtToSpanish(embeddedSrt, { fetchImpl });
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
