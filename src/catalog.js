const TMDB_BASE = 'https://api.themoviedb.org/3';
const TMDB_IMG = 'https://image.tmdb.org/t/p';
const ANILIST_URL = 'https://graphql.anilist.co';

export const NETFLIX_GENRES = [
  { id: 28, tvId: 10759, name: 'Acción' },
  { id: 12, tvId: 10759, name: 'Aventura' },
  { id: 16, tvId: 16, name: 'Animación' },
  { id: 35, tvId: 35, name: 'Comedia' },
  { id: 80, tvId: 80, name: 'Crimen' },
  { id: 99, tvId: 99, name: 'Documental' },
  { id: 18, tvId: 18, name: 'Drama' },
  { id: 14, tvId: 10765, name: 'Fantasía' },
  { id: 878, tvId: 10765, name: 'Ciencia ficción' },
  { id: 27, tvId: 9648, name: 'Terror y Misterio' },
  { id: 10749, tvId: 10749, name: 'Romance' },
  { id: 53, tvId: 9648, name: 'Suspense' },
];

const GENRE_NAME_MAP = new Map([
  [28, 'Acción'],
  [12, 'Aventura'],
  [16, 'Animación'],
  [35, 'Comedia'],
  [80, 'Crimen'],
  [99, 'Documental'],
  [18, 'Drama'],
  [10751, 'Familia'],
  [14, 'Fantasía'],
  [36, 'Historia'],
  [27, 'Terror'],
  [10402, 'Música'],
  [9648, 'Misterio'],
  [10749, 'Romance'],
  [878, 'Ciencia ficción'],
  [53, 'Suspense'],
  [10752, 'Bélica'],
  [37, 'Western'],
  [10759, 'Acción y Aventura'],
  [10762, 'Infantil'],
  [10765, 'Ciencia ficción y Fantasía'],
  [10768, 'Guerra y Política'],
]);

function computeMatchScore(voteAverage = 0, popularity = 0) {
  const v = Number(voteAverage) || 0;
  const p = Number(popularity) || 0;
  if (v <= 0) return 86;
  const base = Math.round(74 + Math.min(10, v) * 2.3 + Math.min(3, Math.log10(p + 1)));
  return Math.max(78, Math.min(99, base));
}

function isAnimeHeuristic({ genreIds = [], genres = [], originalLanguage = '', originCountry = [] }) {
  const hasAnimId = genreIds.includes(16) || genres.some((g) => g.id === 16 || /anim/i.test(g.name || ''));
  const isJp =
    originalLanguage === 'ja' ||
    (Array.isArray(originCountry) && originCountry.includes('JP'));
  return Boolean(hasAnimId && isJp);
}

function tmdbImage(pathPart, size = 'w500') {
  return pathPart ? `${TMDB_IMG}/${size}${pathPart}` : null;
}

export class CatalogService {
  constructor(getConfig) {
    this.getConfig = getConfig;
    this.discoverCache = { expiresAt: 0, payload: null };
    this.logoCache = new Map();
    this.filterCache = new Map();
    this.recCache = new Map();
  }

  hasTmdbKey() {
    const key = this.getConfig().tmdbApiKey;
    return Boolean(key && !key.startsWith('PON_AQUI'));
  }

  async #tmdbFetch(endpoint, params = {}) {
    const key = this.getConfig().tmdbApiKey;
    if (!key || key.startsWith('PON_AQUI')) {
      throw new Error('Falta configurar TMDB_API_KEY en SebiTV (.env o ajustes en Jellyfin).');
    }

    const url = new URL(`${TMDB_BASE}${endpoint}`);
    const headers = { Accept: 'application/json' };

    // Soporta tanto Token de Lectura v4 (JWT "eyJ...") como API Key clásica v3 (32 hex)
    if (key.length > 45 || key.startsWith('eyJ')) {
      headers.Authorization = `Bearer ${key}`;
    } else {
      url.searchParams.set('api_key', key);
    }

    for (const [k, v] of Object.entries(params)) {
      if (v !== undefined && v !== null && v !== '') {
        url.searchParams.set(k, String(v));
      }
    }

    let lastErr = null;
    for (let attempt = 0; attempt < 2; attempt++) {
      try {
        const res = await fetch(url, { headers, signal: AbortSignal.timeout(15000) });
        if (!res.ok) {
          if (attempt === 0 && [429, 500, 502, 503, 504].includes(res.status)) {
            await new Promise((r) => setTimeout(r, 600));
            continue;
          }
          throw new Error(`TMDB HTTP ${res.status}: ${await res.text()}`);
        }
        return res.json();
      } catch (err) {
        lastErr = err;
        if (attempt === 0) {
          await new Promise((r) => setTimeout(r, 600));
        }
      }
    }
    throw lastErr;
  }

  async queryAniListSearch(query, limit = 15) {
    const gql = `
      query ($search: String, $perPage: Int) {
        Page(page: 1, perPage: $perPage) {
          media(search: $search, type: ANIME, sort: POPULARITY_DESC) {
            id
            title { romaji english native }
            synonyms
            seasonYear
            format
            episodes
            duration
            description(asHtml: false)
            coverImage { extraLarge large }
            bannerImage
          }
        }
      }
    `;
    try {
      const res = await fetch(ANILIST_URL, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', Accept: 'application/json' },
        body: JSON.stringify({ query: gql, variables: { search: query, perPage: limit } }),
        signal: AbortSignal.timeout(10000),
      });
      if (!res.ok) return [];
      const json = await res.json();
      return json?.data?.Page?.media || [];
    } catch {
      return [];
    }
  }

  #normalizeCard(raw, forcedMediaType = null) {
    const mediaType = forcedMediaType || raw.media_type;
    if (mediaType !== 'movie' && mediaType !== 'tv') return null;
    const title = raw.title || raw.name || 'Sin título';
    const originalTitle = raw.original_title || raw.original_name || title;
    const dateStr = raw.release_date || raw.first_air_date || '';
    const year = dateStr ? Number.parseInt(dateStr.slice(0, 4), 10) || null : null;
    const todayIso = new Date().toISOString().slice(0, 10);
    const isUnreleased = Boolean(dateStr && dateStr > todayIso);
    const rawGenreIds = Array.isArray(raw.genre_ids)
      ? raw.genre_ids
      : Array.isArray(raw.genres)
        ? raw.genres.map((g) => g.id).filter(Boolean)
        : [];
    const genreNames = (Array.isArray(raw.genres) && raw.genres.length > 0
      ? raw.genres.map((g) => g.name).filter(Boolean)
      : rawGenreIds.map((id) => GENRE_NAME_MAP.get(id)).filter(Boolean)
    ).slice(0, 3);
    const isAnime = isAnimeHeuristic({
      genreIds: rawGenreIds,
      genres: raw.genres || [],
      originalLanguage: raw.original_language,
      originCountry: raw.origin_country || [],
    });

    return {
      tmdbId: raw.id,
      mediaType,
      isAnime,
      isUnreleased,
      releaseDate: dateStr || null,
      title,
      originalTitle,
      year,
      rating: raw.vote_average ? Number(raw.vote_average.toFixed(1)) : null,
      matchScore: computeMatchScore(raw.vote_average, raw.popularity),
      genreIds: rawGenreIds,
      genres: genreNames,
      overview: raw.overview || '',
      posterUrl: tmdbImage(raw.poster_path, 'w500'),
      backdropUrl: tmdbImage(raw.backdrop_path, 'w1280'),
      languageRule: isUnreleased
        ? `🗓 Estreno: ${dateStr}`
        : isAnime
        ? '🇯🇵 JP + Sub ES'
        : '🇪🇸 Castellano',
    };
  }

  async getTitleLogoUrl(mediaType, tmdbId) {
    if (!this.hasTmdbKey() || !tmdbId) return null;
    const type = mediaType === 'movie' ? 'movie' : 'tv';
    const key = `${type}:${tmdbId}`;
    const cached = this.logoCache.get(key);
    if (cached && Date.now() < cached.expiresAt) return cached.url;
    try {
      const imgs = await this.#tmdbFetch(`/${type}/${tmdbId}/images`, {
        include_image_language: 'es,en,null',
      });
      const logos = (imgs?.logos || []).filter(
        (l) => l.file_path && !String(l.file_path).toLowerCase().endsWith('.svg')
      );
      const langRank = (lang) => (lang === 'es' ? 0 : lang === 'en' ? 1 : !lang ? 2 : 3);
      logos.sort(
        (a, b) =>
          langRank(a.iso_639_1) - langRank(b.iso_639_1) ||
          (b.vote_average || 0) - (a.vote_average || 0) ||
          (b.width || 0) - (a.width || 0)
      );
      const url = logos[0]?.file_path ? tmdbImage(logos[0].file_path, 'w500') : null;
      this.logoCache.set(key, { url, expiresAt: Date.now() + 6 * 3600_000 });
      if (this.logoCache.size > 300) {
        this.logoCache.delete(this.logoCache.keys().next().value);
      }
      return url;
    } catch {
      this.logoCache.set(key, { url: null, expiresAt: Date.now() + 20 * 60_000 });
      return null;
    }
  }

  async getDiscoverHome() {
    if (!this.hasTmdbKey()) {
      return {
        configured: false,
        sections: [],
        message: 'Configura tu TMDB_API_KEY gratuita para activar el catálogo completo de Películas, Series y Anime.',
      };
    }

    if (this.discoverCache.payload && Date.now() < this.discoverCache.expiresAt) {
      return structuredClone(this.discoverCache.payload);
    }

    const todayIso = new Date().toISOString().slice(0, 10);
    const digitalMovieCutoffIso = new Date(Date.now() - 45 * 86400_000).toISOString().slice(0, 10);
    const recentCutoffIso = new Date(Date.now() - 365 * 86400_000).toISOString().slice(0, 10);
    const settled = await Promise.allSettled([
      this.#tmdbFetch('/trending/all/week', { language: 'es-ES' }),
      this.#tmdbFetch('/discover/movie', {
        language: 'es-ES',
        region: 'US',
        sort_by: 'popularity.desc',
        with_release_type: '4|5|6', // Solo Digital, BluRay/Físico o TV
        'primary_release_date.lte': digitalMovieCutoffIso,
        'vote_count.gte': '280',
        include_adult: 'false',
        page: 1,
      }),
      this.#tmdbFetch('/discover/tv', {
        language: 'es-ES',
        sort_by: 'popularity.desc',
        'first_air_date.lte': todayIso,
        'vote_count.gte': '90',
        without_genres: '16',
        page: 1,
      }),
      this.#tmdbFetch('/discover/tv', {
        language: 'es-ES',
        sort_by: 'popularity.desc',
        'first_air_date.lte': todayIso,
        'vote_count.gte': '25',
        with_genres: '16',
        with_original_language: 'ja',
        page: 1,
      }),
      this.#tmdbFetch('/discover/movie', {
        language: 'es-ES',
        region: 'US',
        sort_by: 'primary_release_date.desc',
        with_release_type: '4|5|6',
        'primary_release_date.gte': recentCutoffIso,
        'primary_release_date.lte': digitalMovieCutoffIso,
        'vote_count.gte': '120',
        include_adult: 'false',
        page: 1,
      }),
    ]);

    const val = (idx) => (settled[idx].status === 'fulfilled' ? settled[idx].value : { results: [] });
    const isAlreadyReleased = (r, forcedType = null) => {
      const mType = forcedType || r?.media_type;
      const d = r?.release_date || r?.first_air_date || '';
      if (!d) return false;
      if (mType === 'movie' && d > digitalMovieCutoffIso) return false;
      if (mType !== 'movie' && d > todayIso) return false;
      const isAnim = (r.genre_ids || []).includes(16) && r.original_language === 'ja';
      const minVotes = mType === 'movie' ? (isAnim ? 40 : 280) : isAnim ? 20 : 90;
      return (r.vote_count || 0) >= minVotes;
    };
    const trendingAll = val(0);
    const popularMovies = val(1);
    const popularSeries = val(2);
    const popularAnime = val(3);
    const newReleasesRaw = val(4);

    const trendingCards = (trendingAll.results || [])
      .filter((r) => isAlreadyReleased(r))
      .map((r) => this.#normalizeCard(r))
      .filter(Boolean)
      .slice(0, 18);
    const animeCards = (popularAnime.results || [])
      .filter((r) => isAlreadyReleased(r, 'tv'))
      .map((r) => this.#normalizeCard(r, 'tv'))
      .filter(Boolean)
      .slice(0, 18);
    const seriesCards = (popularSeries.results || [])
      .filter((r) => isAlreadyReleased(r, 'tv'))
      .map((r) => this.#normalizeCard(r, 'tv'))
      .filter(Boolean)
      .slice(0, 18);
    const movieCards = (popularMovies.results || [])
      .filter((r) => isAlreadyReleased(r, 'movie'))
      .map((r) => this.#normalizeCard(r, 'movie'))
      .filter(Boolean)
      .slice(0, 18);
    const newReleaseCards = (newReleasesRaw.results || [])
      .filter((r) => isAlreadyReleased(r, 'movie'))
      .map((r) => this.#normalizeCard(r, 'movie'))
      .filter(Boolean)
      .slice(0, 18);

    const top10Pool = [];
    const seenTop = new Set();
    for (const c of [...trendingCards, ...seriesCards, ...movieCards, ...animeCards]) {
      const k = `${c.mediaType}:${c.tmdbId}`;
      if (!c.posterUrl || seenTop.has(k)) continue;
      seenTop.add(k);
      top10Pool.push({ ...c, rank: top10Pool.length + 1 });
      if (top10Pool.length >= 10) break;
    }

    const heroCandidates = [];
    const seenHero = new Set();
    for (const c of [...trendingCards, ...movieCards, ...seriesCards, ...animeCards]) {
      const k = `${c.mediaType}:${c.tmdbId}`;
      if (!c.backdropUrl || !c.overview || seenHero.has(k)) continue;
      seenHero.add(k);
      const topEntry = top10Pool.find((t) => t.mediaType === c.mediaType && t.tmdbId === c.tmdbId);
      heroCandidates.push({ ...c, rank: topEntry?.rank || null });
      if (heroCandidates.length >= 6) break;
    }

    const pickCatHero = (list) => {
      const cand = list.find((c) => c.backdropUrl && c.overview) || list.find((c) => c.backdropUrl) || list[0] || null;
      if (!cand) return null;
      const topEntry = top10Pool.find((t) => t.mediaType === cand.mediaType && t.tmdbId === cand.tmdbId);
      return { ...cand, rank: topEntry?.rank || null };
    };
    const catHeroRaw = {
      movies: pickCatHero(movieCards),
      series: pickCatHero(seriesCards),
      anime: pickCatHero(animeCards),
    };
    const logoTargets = [...heroCandidates];
    for (const ch of Object.values(catHeroRaw)) {
      if (ch && !logoTargets.some((x) => x.mediaType === ch.mediaType && x.tmdbId === ch.tmdbId)) {
        logoTargets.push(ch);
      }
    }

    const logoResults = await Promise.allSettled(
      logoTargets.map((h) => this.getTitleLogoUrl(h.mediaType, h.tmdbId))
    );
    const logoMap = new Map();
    logoTargets.forEach((h, i) => {
      const val = logoResults[i]?.status === 'fulfilled' ? logoResults[i].value : null;
      logoMap.set(`${h.mediaType}:${h.tmdbId}`, val);
    });
    const attachLogo = (h) => (h ? { ...h, logoUrl: logoMap.get(`${h.mediaType}:${h.tmdbId}`) || null } : null);
    const hero = heroCandidates.map(attachLogo);
    const categoryHeroes = {
      movies: attachLogo(catHeroRaw.movies),
      series: attachLogo(catHeroRaw.series),
      anime: attachLogo(catHeroRaw.anime),
    };

    const payload = {
      configured: true,
      hero,
      categoryHeroes,
      top10: top10Pool,
      genres: NETFLIX_GENRES,
      sections: [
        {
          id: 'trending',
          title: 'En tendencia ahora',
          items: trendingCards,
        },
        {
          id: 'new',
          title: 'Novedades populares',
          items: newReleaseCards,
        },
        {
          id: 'anime',
          title: 'Anime popular',
          items: animeCards,
        },
        {
          id: 'series',
          title: 'Series populares',
          items: seriesCards,
        },
        {
          id: 'movies',
          title: 'Películas populares',
          items: movieCards,
        },
      ].filter((s) => s.items.length > 0),
    };

    if (payload.sections.length > 0) {
      this.discoverCache = { expiresAt: Date.now() + 10 * 60 * 1000, payload };
    }
    return structuredClone(payload);
  }

  async getDiscoverFiltered({ category = 'all', genreId = null } = {}) {
    if (!this.hasTmdbKey()) return [];
    const cat = String(category || 'all').toLowerCase();
    const numGenre = genreId ? Number(genreId) : null;
    const genreDef = numGenre ? NETFLIX_GENRES.find((g) => g.id === numGenre || g.tvId === numGenre) : null;
    const cacheKey = `${cat}:${numGenre || 'all'}`;
    const cached = this.filterCache.get(cacheKey);
    if (cached && Date.now() < cached.expiresAt) return structuredClone(cached.items);

    const todayIso = new Date().toISOString().slice(0, 10);
    const digitalMovieCutoffIso = new Date(Date.now() - 45 * 86400_000).toISOString().slice(0, 10);
    const recentCutoffIso = new Date(Date.now() - 365 * 86400_000).toISOString().slice(0, 10);
    const queries = [];

    if (cat === 'trending' && !numGenre) {
      const home = await this.getDiscoverHome();
      const items = home.sections.find((s) => s.id === 'trending')?.items || [];
      return items;
    }

    if (cat === 'movies' || cat === 'new' || cat === 'all' || cat === 'trending') {
      const movParams = {
        language: 'es-ES',
        region: 'US',
        sort_by: cat === 'new' ? 'primary_release_date.desc' : 'popularity.desc',
        with_release_type: '4|5|6',
        'primary_release_date.lte': digitalMovieCutoffIso,
        'vote_count.gte': numGenre ? '80' : '220',
        include_adult: 'false',
        page: 1,
      };
      if (cat === 'new') movParams['primary_release_date.gte'] = recentCutoffIso;
      if (genreDef) movParams.with_genres = String(genreDef.id);
      queries.push(
        this.#tmdbFetch('/discover/movie', movParams).then((d) =>
          (d.results || [])
            .filter((r) => r.release_date && r.release_date <= digitalMovieCutoffIso)
            .map((r) => this.#normalizeCard(r, 'movie'))
            .filter(Boolean)
        )
      );
    }

    if (cat === 'series' || cat === 'all' || cat === 'trending' || cat === 'new') {
      const tvParams = {
        language: 'es-ES',
        sort_by: cat === 'new' ? 'first_air_date.desc' : 'popularity.desc',
        'first_air_date.lte': todayIso,
        'vote_count.gte': numGenre ? '40' : '90',
        page: 1,
      };
      if (cat === 'new') tvParams['first_air_date.gte'] = recentCutoffIso;
      if (genreDef) {
        tvParams.with_genres = String(genreDef.tvId);
      } else {
        tvParams.without_genres = '16';
      }
      queries.push(
        this.#tmdbFetch('/discover/tv', tvParams).then((d) =>
          (d.results || [])
            .filter((r) => r.first_air_date && r.first_air_date <= todayIso)
            .map((r) => this.#normalizeCard(r, 'tv'))
            .filter(Boolean)
        )
      );
    }

    if (cat === 'anime') {
      const animeParams = {
        language: 'es-ES',
        sort_by: 'popularity.desc',
        'first_air_date.lte': todayIso,
        'vote_count.gte': '20',
        with_genres: genreDef && genreDef.tvId !== 16 ? `16,${genreDef.tvId}` : '16',
        with_original_language: 'ja',
        page: 1,
      };
      queries.push(
        this.#tmdbFetch('/discover/tv', animeParams).then((d) =>
          (d.results || [])
            .filter((r) => r.first_air_date && r.first_air_date <= todayIso)
            .map((r) => this.#normalizeCard(r, 'tv'))
            .filter(Boolean)
        )
      );
    }

    const settled = await Promise.allSettled(queries);
    const seen = new Set();
    const out = [];
    const lists = settled.map((s) => (s.status === 'fulfilled' ? s.value : []));
    const maxLen = Math.max(0, ...lists.map((l) => l.length));
    for (let i = 0; i < maxLen; i++) {
      for (const list of lists) {
        const card = list[i];
        if (!card) continue;
        const k = `${card.mediaType}:${card.tmdbId}`;
        if (seen.has(k)) continue;
        seen.add(k);
        out.push(card);
        if (out.length >= 30) break;
      }
      if (out.length >= 30) break;
    }

    if (out.length > 0) {
      this.filterCache.set(cacheKey, { items: out, expiresAt: Date.now() + 10 * 60_000 });
      if (this.filterCache.size > 80) {
        this.filterCache.delete(this.filterCache.keys().next().value);
      }
    }
    return structuredClone(out);
  }

  async getRecommendationsForSeeds(seeds = [], excludeKeys = new Set()) {
    if (!this.hasTmdbKey()) return [];
    const cleanSeeds = (seeds || [])
      .filter((s) => s && (s.mediaType === 'movie' || s.mediaType === 'tv') && Number(s.tmdbId) > 0)
      .slice(0, 4);
    if (cleanSeeds.length === 0) return [];

    const cacheKey = cleanSeeds.map((s) => `${s.mediaType}:${s.tmdbId}`).sort().join('|');
    const cached = this.recCache.get(cacheKey);
    if (cached && Date.now() < cached.expiresAt) {
      return structuredClone(
        cached.items.filter((c) => !excludeKeys.has(`${c.mediaType}:${c.tmdbId}`))
      );
    }

    const todayIso = new Date().toISOString().slice(0, 10);
    const digitalMovieCutoffIso = new Date(Date.now() - 45 * 86400_000).toISOString().slice(0, 10);
    const settled = await Promise.allSettled(
      cleanSeeds.map((s) =>
        this.#tmdbFetch(`/${s.mediaType}/${s.tmdbId}/recommendations`, { language: 'es-ES', page: 1 }).then((d) => ({
          seed: s,
          results: d.results || [],
        }))
      )
    );

    const scoreMap = new Map();
    const seedKeys = new Set(cleanSeeds.map((s) => `${s.mediaType}:${s.tmdbId}`));
    for (const entry of settled) {
      if (entry.status !== 'fulfilled') continue;
      const { seed, results } = entry.value;
      for (let i = 0; i < results.length; i++) {
        const raw = results[i];
        const mType = raw.media_type === 'movie' || raw.media_type === 'tv' ? raw.media_type : seed.mediaType;
        const d = raw.release_date || raw.first_air_date || '';
        if (!d) continue;
        if (mType === 'movie' && d > digitalMovieCutoffIso) continue;
        if (mType !== 'movie' && d > todayIso) continue;
        if (!raw.poster_path && !raw.backdrop_path) continue;
        const card = this.#normalizeCard(raw, mType);
        if (!card) continue;
        const key = `${card.mediaType}:${card.tmdbId}`;
        if (seedKeys.has(key)) continue;
        const cur = scoreMap.get(key) || { card, score: 0 };
        cur.score += Math.max(1, 20 - i) + (card.rating || 6) * 2;
        scoreMap.set(key, cur);
      }
    }

    const sorted = [...scoreMap.values()]
      .sort((a, b) => b.score - a.score)
      .map((e) => e.card)
      .slice(0, 24);

    if (sorted.length > 0) {
      this.recCache.set(cacheKey, { items: sorted, expiresAt: Date.now() + 15 * 60_000 });
      if (this.recCache.size > 60) {
        this.recCache.delete(this.recCache.keys().next().value);
      }
    }

    return structuredClone(sorted.filter((c) => !excludeKeys.has(`${c.mediaType}:${c.tmdbId}`)));
  }

  async searchCatalog(query) {
    const q = (query || '').trim();
    if (!q) return [];
    const [esSettled, enSettled] = await Promise.allSettled([
      this.#tmdbFetch('/search/multi', {
        language: 'es-ES',
        query: q,
        include_adult: 'false',
        page: 1,
      }),
      this.#tmdbFetch('/search/multi', {
        language: 'en-US',
        query: q,
        include_adult: 'false',
        page: 1,
      }),
    ]);

    const esResults = esSettled.status === 'fulfilled' ? esSettled.value.results || [] : [];
    const enResults = enSettled.status === 'fulfilled' ? enSettled.value.results || [] : [];

    const byKey = new Map();
    for (const r of esResults) {
      if (r.media_type === 'movie' || r.media_type === 'tv') {
        byKey.set(`${r.media_type}:${r.id}`, r);
      }
    }
    for (const r of enResults) {
      const key = `${r.media_type}:${r.id}`;
      if ((r.media_type === 'movie' || r.media_type === 'tv') && !byKey.has(key)) {
        byKey.set(key, r);
      }
    }

    const qNorm = q.toLowerCase();
    const mergedRaw = [...byKey.values()].sort((a, b) => {
      const aTitles = [a.title, a.name, a.original_title, a.original_name].filter(Boolean).map((s) => s.toLowerCase());
      const bTitles = [b.title, b.name, b.original_title, b.original_name].filter(Boolean).map((s) => s.toLowerCase());
      const aExact = aTitles.some((t) => t === qNorm || t === `${qNorm}.`) ? 1 : 0;
      const bExact = bTitles.some((t) => t === qNorm || t === `${qNorm}.`) ? 1 : 0;
      if (aExact !== bExact) return bExact - aExact;
      const aScore = (a.popularity || 0) * Math.log10((a.vote_count || 0) + 10);
      const bScore = (b.popularity || 0) * Math.log10((b.vote_count || 0) + 10);
      return bScore - aScore;
    });

    return mergedRaw
      .map((r) => this.#normalizeCard(r))
      .filter(Boolean)
      .slice(0, 30);
  }

  async getFullDetails(mediaType, tmdbId) {
    const type = mediaType === 'movie' ? 'movie' : 'tv';
    const data = await this.#tmdbFetch(`/${type}/${tmdbId}`, {
      language: 'es-ES',
      append_to_response: 'external_ids,alternative_titles',
    });

    // También pedimos el título inglés internacional para mejorar búsquedas de torrents
    let enTitle = null;
    try {
      const enData = await this.#tmdbFetch(`/${type}/${tmdbId}`, { language: 'en-US' });
      enTitle = enData.title || enData.name || null;
    } catch {
      // Ignorar si falla
    }

    const isAnime = isAnimeHeuristic({
      genres: data.genres || [],
      originalLanguage: data.original_language,
      originCountry: data.origin_country || (data.production_countries || []).map((c) => c.iso_3166_1),
    });

    const title = data.title || data.name || 'Sin título';
    const originalTitle = data.original_title || data.original_name || title;
    const dateStr = data.release_date || data.first_air_date || '';
    const year = dateStr ? Number.parseInt(dateStr.slice(0, 4), 10) || null : null;
    const imdbId = data.imdb_id || data.external_ids?.imdb_id || null;
    const tvdbId = data.external_ids?.tvdb_id || null;

    const searchTitleSet = new Set();
    const isTvSeasonSpecificAlias = (s = '') =>
      type === 'tv' &&
      /\b(final\s+season|\d+(?:st|nd|rd|th)\s+season|season\s*\d+|part\s*\d+|\bhen\b|\bvs\.?\b|to\s+the\s+top|stone\s+wars)\b/i.test(
        s
      );

    const pushClean = (val) => {
      if (val && typeof val === 'string' && val.trim().length >= 2) {
        const trimmed = val.trim();
        if (isTvSeasonSpecificAlias(trimmed)) return;
        // Aceptar únicamente alfabeto latino/ occidental (descartando kana/kanji/cirílico/hebreo/tailandés/árabe)
        if (/[a-zA-Z]/.test(trimmed) && /^[\p{Script=Latin}\d\s\p{P}\p{S}]+$/u.test(trimmed)) {
          searchTitleSet.add(trimmed);
        }
      }
    };

    pushClean(title);
    pushClean(enTitle);
    pushClean(originalTitle);

    const altList = data.alternative_titles?.titles || data.alternative_titles?.results || [];
    for (const alt of altList) {
      if (['ES', 'US', 'GB', 'JP'].includes(alt.iso_3166_1) && alt.title) {
        if (type === 'tv') {
          // En series, ignorar subtítulos específicos de arcos/especiales posteriores o aftershows (ej. "Memories", "Afterglow")
          if (!/[:\-–]/.test(alt.title) && !/\b(memories|more|recap|special|afterglow|aftershow)\b/i.test(alt.title)) {
            pushClean(alt.title);
          }
        } else if (alt.title.trim().split(/\s+/).length >= 2) {
          // En películas, evitar alias sueltos de 1 palabra (ej. "Hierro" en Iron Man) que causan falsos positivos
          pushClean(alt.title);
        }
      }
    }

    // Si es anime, enriquecemos con los títulos Romaji e Inglés exactos de AniList respetando formato (TV vs MOVIE) y año
    let anilistId = null;
    let anilistDuration = null;
    if (isAnime) {
      const aniMatches = await this.queryAniListSearch(enTitle || title, 8);
      const validAni = aniMatches
        .filter((m) => {
          if (type === 'movie' && m.format !== 'MOVIE') return false;
          if (type === 'tv' && m.format === 'MOVIE') return false;
          if (year && m.seasonYear && Math.abs(m.seasonYear - year) > (type === 'movie' ? 1 : 2)) return false;
          return true;
        })
        .sort((a, b) => Math.abs((a.seasonYear || year || 0) - (year || 0)) - Math.abs((b.seasonYear || year || 0) - (year || 0)));
      const match = validAni[0] || null;
      if (match) {
        anilistId = match.id;
        if (Number(match.duration) > 0) anilistDuration = Math.round(Number(match.duration));
        // Para Anime, Romaji e Inglés van primero porque así nombran los releases Erai-raws y ToonsHub
        const animePriority = new Set();
        if (match.title?.romaji && !isTvSeasonSpecificAlias(match.title.romaji)) {
          animePriority.add(match.title.romaji.trim());
        }
        if (match.title?.english && !isTvSeasonSpecificAlias(match.title.english)) {
          animePriority.add(match.title.english.trim());
        }
        for (const s of match.synonyms || []) {
          if (/[äöüßőűąćęłńśźżčřšžơưạảấầẩẫậắằẳẵặẹẻẽếềểễệỉịọỏốồổỗộớờởỡợụủứừửữựỳỵỷỹđ]/i.test(s)) continue;
          if (type === 'tv' || s.trim().split(/\s+/).length >= 2) pushClean(s);
        }
        for (const existing of searchTitleSet) animePriority.add(existing);
        searchTitleSet.clear();
        for (const item of animePriority) searchTitleSet.add(item);
      }
    }

    if (searchTitleSet.size === 0) searchTitleSet.add(title);

    const seasons = [];
    const episodes = [];
    let relatedMovies = [];

    if (type === 'tv' && Array.isArray(data.seasons)) {
      const validSeasons = data.seasons.filter((s) => s.season_number >= 0 && (s.episode_count || 0) > 0);
      // Ordenamos temporadas regulares primero (1..N) para calcular numeración absoluta continua (útil en Anime)
      const sortedSeasons = [...validSeasons].sort((a, b) => {
        if (a.season_number === 0) return 1;
        if (b.season_number === 0) return -1;
        return a.season_number - b.season_number;
      });

      const todayIso = new Date().toISOString().slice(0, 10);
      // En series largas (ej. One Piece con 24 temporadas), pedir temporadas en bloques paralelos de 6 reduce la carga de ~4.5s a <0.8s
      const seasonDetailMap = new Map();
      for (let i = 0; i < sortedSeasons.length; i += 6) {
        const chunk = sortedSeasons.slice(i, i + 6);
        await Promise.all(
          chunk.map(async (s) => {
            try {
              const det = await this.#tmdbFetch(`/tv/${tmdbId}/season/${s.season_number}`, { language: 'es-ES' });
              seasonDetailMap.set(s.season_number, det);
            } catch {
              // Ignorar temporada inaccesible
            }
          })
        );
      }

      let absCounter = 1;
      for (const s of sortedSeasons) {
        const seasonDetail = seasonDetailMap.get(s.season_number);
        if (!seasonDetail) continue;

        let rawEps = seasonDetail.episodes || [];

        if (s.season_number === 0) {
          // Rellenar títulos genéricos ("Episodio 5") con el nombre oficial en inglés/japonés
          const hasGeneric = rawEps.some((ep) => !ep.name || /^(?:episodio|episode)\s*\d+$/i.test(ep.name.trim()));
          if (hasGeneric) {
            try {
              const enSeason0 = await this.#tmdbFetch(`/tv/${tmdbId}/season/0`, { language: 'en-US' });
              const enMap = new Map((enSeason0.episodes || []).map((e) => [e.episode_number, e]));
              rawEps = rawEps.map((ep) => {
                const enEp = enMap.get(ep.episode_number);
                const needsName = !ep.name || /^(?:episodio|episode)\s*\d+$/i.test(ep.name.trim());
                return {
                  ...ep,
                  name: needsName && enEp?.name ? enEp.name : ep.name,
                  overview: ep.overview || enEp?.overview || '',
                };
              });
            } catch {
              // Ignorar fallback inglés
            }
          }

          // Filtrar clips promocionales/making-of de YouTube que ensucian Season 00
          rawEps = rawEps.filter((ep) => {
            const epName = String(ep.name || '');
            const epDesc = String(ep.overview || '');
            if (ep.air_date && ep.air_date > todayIso) return false;
            if (
              /\b(making[\s-]*of|making\s+\w+|behind\s+the|inside\s+the\s+episode|scene\s+breakdown|bridging\s+the\s+rift|afterglow|aftershow|modales\s+en\s+el\s+cine|storyboard|animatic|music\s+video|featurette|cast\s+interview|trailer|teaser|promo\b|preview\b|manner\s+movie|campaign)\b/i.test(
                `${epName} ${epDesc}`
              )
            ) {
              return false;
            }
            if (!isAnime && ep.runtime && ep.runtime > 0 && ep.runtime < 14) return false;
            return true;
          });

          if (rawEps.length === 0) continue;
        }

        const seasonTitle =
          s.season_number === 0
            ? isAnime
              ? 'OVAs y Especiales'
              : 'Especiales'
            : seasonDetail.name || s.name || `Temporada ${s.season_number}`;

        seasons.push({
          seasonNumber: s.season_number,
          title: seasonTitle,
          overview: seasonDetail.overview || s.overview || '',
          posterUrl: tmdbImage(seasonDetail.poster_path || s.poster_path, 'w342'),
          episodeCount: rawEps.length,
        });

        for (const ep of rawEps) {
          const isSpecial = s.season_number === 0;
          let absNumber = null;
          if (!isSpecial) {
            if (s.season_number > 1 && ep.episode_number > rawEps.length) {
              absNumber = ep.episode_number;
              absCounter = Math.max(absCounter + 1, ep.episode_number + 1);
            } else {
              absNumber = absCounter++;
            }
          }
          episodes.push({
            seasonNumber: s.season_number,
            episodeNumber: ep.episode_number,
            absNumber,
            isSpecial,
            title: ep.name || `Episodio ${ep.episode_number}`,
            overview: ep.overview || '',
            airDate: ep.air_date || null,
            stillUrl: tmdbImage(ep.still_path, 'w300'),
          });
        }
      }

      // Buscar películas oficiales de la misma franquicia/saga (soportando títulos compuestos como "Kimetsu no Yaiba: Guardianes de la Noche")
      try {
        const normClean = (s = '') =>
          String(s)
            .replace(/\s*\(\d{4}\)\s*$/, '')
            .normalize('NFD')
            .replace(/[\u0300-\u036f]/g, '')
            .toLowerCase()
            .replace(/[^a-z0-9\s]+/g, ' ')
            .replace(/\s+/g, ' ')
            .trim();

        const rootCandidates = new Set();
        for (const cand of [title, enTitle, ...searchTitleSet]) {
          if (!cand) continue;
          const base = cand.replace(/\s*\(\d{4}\)\s*$/, '').trim();
          const minWords = isAnime ? 1 : 2; // En series no-anime exigir >=2 palabras (evita "Chernobyl" -> películas ajenas)
          if (base.length >= 4 && base.split(/\s+/).length >= minWords) rootCandidates.add(base);
          for (const part of base.split(/\s*[:\-–]\s*/)) {
            if (part.trim().split(/\s+/).length >= 2 || (isAnime && part.trim().length >= 6)) {
              rootCandidates.add(part.trim());
            }
          }
        }

        const queries = [...rootCandidates].slice(0, 3);
        const searchBatches = await Promise.allSettled(
          queries.map((q) =>
            this.#tmdbFetch('/search/movie', {
              language: 'es-ES',
              query: q,
              include_adult: 'false',
              page: 1,
            })
          )
        );

        const normPhrases = [...rootCandidates].map(normClean).filter((p) => p.length >= 4);
        const seenMovieIds = new Set();
        const rawMovies = [];
        for (const b of searchBatches) {
          if (b.status === 'fulfilled') {
            for (const m of b.value.results || []) {
              if (!seenMovieIds.has(m.id)) {
                seenMovieIds.add(m.id);
                rawMovies.push(m);
              }
            }
          }
        }

        const showIsDoc = (data.genres || []).some((g) => g.id === 99);
        relatedMovies = rawMovies
          .filter((m) => {
            if (!m.poster_path) return false;
            if (!m.release_date || m.release_date > todayIso) return false;
            const movYear = Number.parseInt(m.release_date.slice(0, 4), 10) || 0;
            if (!isAnime && year && movYear > 0 && movYear < year) return false;
            if ((m.vote_count || 0) < (isAnime ? 10 : 25)) return false;
            if (!showIsDoc && (m.genre_ids || []).includes(99)) return false;
            if (
              /\b(fireplace|chimenea|yule\s+log|making[\s-]*of|behind\s+the\s+scenes|recap|resumen)\b/i.test(
                `${m.title || ''} ${m.original_title || ''}`
              )
            ) {
              return false;
            }
            if (isAnime && !isAnimeHeuristic({ genreIds: m.genre_ids || [], originalLanguage: m.original_language })) {
              return false;
            }
            const mt = ` ${normClean(`${m.title || ''} ${m.original_title || ''}`)} `;
            return normPhrases.some((ph) => mt.includes(` ${ph} `));
          })
          .slice(0, 8)
          .map((m) => this.#normalizeCard(m, 'movie'))
          .filter(Boolean);
      } catch {
        relatedMovies = [];
      }
    }

    const tmdbRuntime = Number(data.runtime) > 0 ? Math.round(Number(data.runtime)) : null;
    const runtimeMinutes = type === 'movie' ? tmdbRuntime || anilistDuration || null : null;
    const logoUrl = await this.getTitleLogoUrl(type, data.id).catch(() => null);
    const detailGenres = (data.genres || []).map((g) => g.name).filter(Boolean).slice(0, 4);

    return {
      tmdbId: data.id,
      mediaType: type,
      isAnime,
      anilistId,
      imdbId,
      tvdbId,
      title,
      originalTitle,
      enTitle,
      searchTitles: [...searchTitleSet].slice(0, 6),
      year,
      runtimeMinutes,
      rating: data.vote_average ? Number(data.vote_average.toFixed(1)) : null,
      matchScore: computeMatchScore(data.vote_average, data.popularity),
      genres: detailGenres,
      logoUrl,
      overview: data.overview || '',
      posterUrl: tmdbImage(data.poster_path, 'w500'),
      backdropUrl: tmdbImage(data.backdrop_path, 'w1280'),
      languageRule: isAnime
        ? '🇯🇵 Audio Japonés + Subtítulos Español (Castellano > Latino)'
        : '🇪🇸 Audio Español Castellano (Sin subtítulos)',
      seasons,
      episodes,
      relatedMovies,
    };
  }
}
