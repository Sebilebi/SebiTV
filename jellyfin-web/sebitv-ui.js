(() => {
  if (window.__SEBITV_LOADED__) return;
  window.__SEBITV_LOADED__ = true;

  const cfg = window.SEBITV_CONFIG || {};
  const isDefaultWebPort = !window.location.port || window.location.port === '80' || window.location.port === '443';
  const API_BASE = cfg.publicUrl
    ? cfg.publicUrl.replace(/\/+$/, '')
    : isDefaultWebPort
      ? window.location.origin
      : `${window.location.protocol}//${window.location.hostname}:${cfg.port || '8099'}`;

  const captionBaseSize = 21;

  function captionShadow(width, color, scale = 1) {
    if (!width) return 'none';
    const radius = width * scale;
    // Sample a circle around the glyph with enough overlap to keep the edge smooth at video sizes.
    const outline = Array.from({ length: 32 }, (_, index) => {
      const angle = index * Math.PI / 16;
      return `${0.83 * radius * Math.cos(angle)}px ${0.83 * radius * Math.sin(angle)}px ${radius * 0.18}px ${color}`;
    });
    outline.push(`0 ${scale * 0.75}px ${scale * 0.6}px ${color}`);
    return outline.join(', ');
  }

  // Use the browser's installed fonts for anime dialogue on both entry points.
  {
    const root = document.documentElement;
    let style;
    let trackRequest = 0;
    const normalSize = 23;
    const hasWebkitCueDisplay = CSS.supports('selector(video::-webkit-media-text-track-display)');
    const resizeVideo = new ResizeObserver(() => applyCaptionStyle());

    function applyCaptionStyle() {
      const video = document.querySelector('video.htmlvideoplayer');
      if (!style || !video?.clientHeight) return;
      const ratio = video.videoWidth && video.videoHeight ? video.videoWidth / video.videoHeight : 16 / 9;
      const bounds = video.getBoundingClientRect();
      const width = Math.min(bounds.width, bounds.height * ratio);
      const height = width / ratio;
      const scale = height / 360;
      const verticalInset = height * 0.05;
      const left = bounds.left + (bounds.width - width) / 2;
      const top = bounds.top + (bounds.height - height) / 2;
      root.style.setProperty('--sebitv-caption-size', `${style.size * captionBaseSize / normalSize * scale}px`);
      root.style.setProperty('--sebitv-caption-color', style.color);
      root.style.setProperty('--sebitv-caption-weight', style.bold ? '700' : '400');
      root.style.setProperty('--sebitv-caption-font', style.font === 'Arial' ? '"Trebuchet MS", "Liberation Sans", sans-serif'
        : style.font === 'Liberation Serif' ? '"Liberation Serif", "Times New Roman", serif' : '"Liberation Mono", "Courier New", monospace');
      root.style.setProperty('--sebitv-caption-shadow', captionShadow(style.outlineWidth, style.outlineColor, scale));
      root.style.setProperty('--sebitv-caption-left', `${left + width / 64}px`);
      root.style.setProperty('--sebitv-caption-right', `${window.innerWidth - left - width + width / 64}px`);
      root.style.setProperty('--sebitv-caption-inset-y', `${(bounds.height - height) / 2 + verticalInset}px`);
      root.style.setProperty('--sebitv-caption-top', `${top + verticalInset}px`);
      root.style.setProperty('--sebitv-caption-middle', `${top + height / 2}px`);
      root.style.setProperty('--sebitv-caption-bottom', `${window.innerHeight - top - height + verticalInset}px`);
      root.dataset.sebitvCaptionPosition = style.position;
    }

    document.addEventListener('loadedmetadata', (event) => {
      if (!(event.target instanceof HTMLVideoElement)) return;
      resizeVideo.disconnect();
      resizeVideo.observe(event.target);
      applyCaptionStyle();
    }, true);

    if (window.VTTCue) {
      const Cue = window.VTTCue;
      window.VTTCue = class extends Cue {
        constructor(...args) {
          super(...args);
          if (!style) return;
          this.align = 'center';
          this.positionAlign = 'center';
          this.position = 50;
          this.size = 96.875;
          this.snapToLines = hasWebkitCueDisplay && style.position === 'top';
          // Chromium can lift a snapped bottom cue an extra line depending on the viewport height.
          this.line = style.position === 'middle' ? 50
            : style.position === 'top' ? (this.snapToLines ? 0 : 5) : (hasWebkitCueDisplay ? 100 : 95);
          this.lineAlign = style.position === 'top' ? 'start' : style.position === 'middle' ? 'center' : 'end';
        }
      };
    }

    function styledPlaybackUrl(method, input) {
      if (String(method).toUpperCase() !== 'POST') return input;
      const url = new URL(input, window.location.href);
      const match = /^\/Items\/([a-f0-9-]{32,36})\/PlaybackInfo$/i.exec(url.pathname);
      if (url.origin !== window.location.origin || !match) return input;
      url.searchParams.set('sebitvCaptions', '1');
      return `${API_BASE}/api/web-playback/${match[1]}${url.search}`;
    }

    const open = XMLHttpRequest.prototype.open;
    XMLHttpRequest.prototype.open = function (method, url, ...args) {
      const itemId = rememberReportPlaybackRequest(method, url);
      const result = open.call(this, method, styledPlaybackUrl(method, url), ...args);
      if (itemId) this.addEventListener('loadend', () => {
        if (this.status >= 400) {
          rememberReportError(`jf:${itemId}`, `Jellyfin PlaybackInfo · HTTP ${this.status}`);
        } else if (this.status >= 200 && this.status < 300) {
          try {
            const parsed = typeof this.response === 'string'
              ? JSON.parse(this.response)
              : this.response && typeof this.response === 'object'
                ? this.response
                : this.responseText
                  ? JSON.parse(this.responseText)
                  : null;
            if (parsed?.SebiTVMediaCategory) rememberPlaybackCategory(itemId, parsed.SebiTVMediaCategory);
          } catch {}
        }
      }, { once: true });
      return result;
    };
    const fetch = window.fetch;
    window.fetch = async function (input, options) {
      const url = input instanceof Request ? input.url : input;
      const method = options?.method ?? input?.method;
      const playbackItem = rememberReportPlaybackRequest(method, url);
      const target = styledPlaybackUrl(method, url);
      const request = target === url ? input : input instanceof Request ? new Request(target, input) : target;
      const pathname = new URL(target, window.location.href).pathname;
      const styled = pathname.startsWith('/api/styled-subtitles/') && pathname.endsWith('/Stream.js');
      const subtitleRequest = styled || /\/Subtitles\/\d+(?:\/\d+)?\/Stream\.js$/i.test(pathname);
      const order = subtitleRequest ? ++trackRequest : trackRequest;
      const response = await fetch.call(this, request, options);
      if (playbackItem && !response.ok) {
        rememberReportError(`jf:${playbackItem}`, `Jellyfin PlaybackInfo · HTTP ${response.status}`);
      } else if (playbackItem && response.ok) {
        response.clone().json().then((data) => {
          if (data?.SebiTVMediaCategory) rememberPlaybackCategory(playbackItem, data.SebiTVMediaCategory);
        }).catch(() => {});
      }
      if (subtitleRequest) {
        const appearance = styled && response.ok ? (await response.clone().json().catch(() => null))?.SebiTVSubtitleAppearance : null;
        if (order === trackRequest) {
          style = appearance;
          root.classList.toggle('sebitv-uniform-captions', Boolean(style));
          applyCaptionStyle();
        }
      }
      return response;
    };

    window.addEventListener('hashchange', () => {
      if (/^#!?\/video\b/.test(window.location.hash)) return;
      trackRequest++;
      style = null;
      resizeVideo.disconnect();
      root.classList.remove('sebitv-uniform-captions');
    });
  }

  const state = {
    uiTheme: 'crunchyroll', // 'crunchyroll' (default) | 'netflix' | 'jellyfin'
    uiThemeSyncedUser: '',
    overlayOpen: false,
    titleModalOpen: false,
    currentView: 'storage', // Admin console views: 'storage' | 'reports' | 'logs' | 'settings' | 'invitations'
    detailKey: null, // { mediaType, tmdbId, selectedSeason }
    activeDownloadsCount: 0,
    pendingReports: 0,
    isJellyfinAdmin: false,
    pollTimer: null,
    lastHash: '',
    dlNotice: null,
    netflixHome: {
      data: null,
      heroIndex: 0,
      heroTimer: null,
      heroPaused: false,
      activeTab: 'home', // 'home' | 'series' | 'movies' | 'anime' | 'new' | 'popular' | 'mylist' | 'downloads' | 'search'
      prevTab: 'home',
      activeGenre: '',
      searchQuery: '',
      searchItems: null,
      loading: false,
    },
    storageUi: {
      selectedKey: null, // userId | '__orphans__' | '__active__'
      libFilter: 'all', // 'all' | 'movies' | 'series' | 'anime'
      sortBy: 'size_desc', // 'size_desc' | 'unwatched_oldest' | 'downloaded_desc' | 'downloaded_asc' | 'title_asc'
      query: '',
      expandedShows: new Set(),
      report: null,
    },
  };

  const DEFAULT_UI_THEME = 'crunchyroll';
  const UI_THEME_REGISTRY = {
    crunchyroll: {
      id: 'crunchyroll',
      label: 'Crunchyroll',
      badge: 'Predeterminado',
      accent: '#f47521',
      accent2: '#2abdbb',
      bg: '#000000',
      surface: '#23252b',
      description: 'Negro puro, cabecera #23252B, acento naranja #F47521 y pósteres verticales 2:3 con sinopsis en hover.',
      css: '/ui/crunchyroll-theme.css',
      fallback: 'crunchyroll-theme.css',
    },
    netflix: {
      id: 'netflix',
      label: 'Netflix',
      badge: '1:1',
      accent: '#e50914',
      accent2: '#46d369',
      bg: '#141414',
      surface: '#181818',
      description: 'Hero inmersivo, Top 10 numerado, tarjetas 16:9 y mini-modal flotante en hover.',
      css: '/ui/netflix-theme.css',
      fallback: 'netflix-theme.css',
    },
    jellyfin: {
      id: 'jellyfin',
      label: 'Jellyfin',
      badge: 'Original',
      accent: '#00a4dc',
      accent2: '#aa5cc3',
      bg: '#101010',
      surface: '#202020',
      description: 'Interfaz y estructura originales de Jellyfin 12 con el catálogo SebiTV integrado debajo.',
      css: null,
      fallback: null,
    },
  };

  function normalizeClientUiTheme(raw) {
    const k = String(raw || '').trim().toLowerCase();
    return Object.hasOwn(UI_THEME_REGISTRY, k) ? k : DEFAULT_UI_THEME;
  }

  function readCachedUiTheme(userId = '') {
    try {
      const uid = String(userId || '').replace(/-/g, '').trim().toLowerCase();
      if (uid) {
        const personal = localStorage.getItem(`sebitv_ui_theme_${uid}`);
        if (personal && Object.hasOwn(UI_THEME_REGISTRY, personal)) return personal;
      }
      const last = localStorage.getItem('sebitv_ui_theme_last');
      if (last && Object.hasOwn(UI_THEME_REGISTRY, last)) return last;
    } catch {}
    return DEFAULT_UI_THEME;
  }

  function writeCachedUiTheme(themeId, userId = '') {
    try {
      localStorage.setItem('sebitv_ui_theme_last', themeId);
      const uid = String(userId || '').replace(/-/g, '').trim().toLowerCase();
      if (uid) localStorage.setItem(`sebitv_ui_theme_${uid}`, themeId);
    } catch {}
  }

  const nfCardRegistry = new Map();
  let nfHoverIntentTimer = null;
  let nfHoverCloseTimer = null;

  const SEBITV_ARCH_WORDMARK_SVG = `<svg viewBox="0 0 248 66" aria-hidden="true"><defs><clipPath id="sebiArchClip"><path d="M0 0H248V65Q124 53 0 65Z"/></clipPath></defs><g fill="#E50914" clip-path="url(#sebiArchClip)"><path d="M39 17C39 9 33 4 22 4 11 4 5 10 5 19 5 28 10 32 20 36L25 38C29 40 31 42 31 47 31 52 28 55 22 55 17 55 14 52 14 46H4C4 58 11 65 22 65 34 65 41 58 41 47 41 37 36 32 26 28L21 26C17 24 15 22 15 18 15 14 18 12 22 12 26 12 29 14 29 17Z"/><path d="M49 5H81V15H60V29H78V39H60V54H81V64H49Z"/><path fill-rule="evenodd" d="M90 5H114C121 5 124 10 124 18 124 24 121 29 116 31 122 33 125 39 125 47 125 58 120 64 112 64H90ZM101 14V27H110C113 27 114 24 114 20.5 114 16.5 113 14 110 14ZM101 37V55H111C114 55 115 51 115 46 115 40 114 37 111 37Z"/><path d="M134 5H146V64H134Z"/><path d="M154 5H192V15H179V64H167V15H154Z"/><path d="M198 5H210L220 48L230 5H242L227 64H213Z"/></g></svg>`;
  const SEBITV_CR_EMBLEM_SVG = `<svg class="sebitv-cr-logo-mark" viewBox="0 0 36 36" aria-hidden="true"><circle cx="18" cy="18" r="16" fill="currentColor"/><circle cx="19.5" cy="18" r="11.5" fill="#23252b"/><circle cx="21.5" cy="18" r="8.2" fill="currentColor"/><circle cx="24" cy="15.2" r="3" fill="#23252b"/></svg>`;

  /* Monta, cambia en vivo o desmonta la hoja de estilo base del tema visual activo (crunchyroll / netflix / jellyfin) */
  function syncActiveThemeStylesheet(themeId = state.uiTheme) {
    if (typeof document === 'undefined' || !document.head) return;
    const theme = normalizeClientUiTheme(themeId);
    const meta = UI_THEME_REGISTRY[theme];
    if (document.documentElement?.getAttribute('data-sebitv-theme') !== theme) {
      document.documentElement?.setAttribute('data-sebitv-theme', theme);
    }

    // Limpiar hojas legacy de versiones previas (v1.9.11–v1.9.14)
    document.querySelectorAll('link[data-sebitv-netflix-theme]').forEach((l) => l.remove());

    const existing = document.getElementById('sebitv-active-theme-css');
    if (!meta.css) {
      existing?.remove();
      return;
    }
    if (existing && existing.getAttribute('data-sebitv-active-theme') === theme) return;

    const link = document.createElement('link');
    link.id = 'sebitv-active-theme-css';
    link.rel = 'stylesheet';
    link.setAttribute('data-sebitv-active-theme', theme);
    link.href = `${API_BASE}${meta.css}?v=${Date.now()}`;
    link.onerror = () => {
      if (meta.fallback) link.href = meta.fallback;
    };

    if (existing && existing.parentNode) {
      existing.parentNode.replaceChild(link, existing);
    } else {
      const uiCss = document.getElementById('sebitv-ui-css') || document.querySelector('link[data-sebitv-ui-theme="1"]');
      const reactRoot = document.getElementById('reactRoot');
      if (uiCss && uiCss.parentNode) {
        uiCss.parentNode.insertBefore(link, uiCss);
      } else if (reactRoot && reactRoot.parentNode && typeof reactRoot.insertAdjacentElement === 'function') {
        reactRoot.insertAdjacentElement('afterend', link);
      } else {
        document.head.appendChild(link);
      }
    }
  }

  function applyUiTheme(nextTheme, { persist = false } = {}) {
    const theme = normalizeClientUiTheme(nextTheme);
    const prev = state.uiTheme;
    state.uiTheme = theme;
    const creds = getCurrentJellyfinCredentials();
    writeCachedUiTheme(theme, creds.userId);
    syncActiveThemeStylesheet(theme);
    dismissNetflixHoverPortal(true);
    stopNetflixHeroRotation();
    syncActiveNavbar();
    syncNetflixScrollState();

    const hash = window.location.hash || '';
    const isHome = hash === '' || hash === '#' || hash === '#/' || hash.includes('/home') || hash.includes('home.html');
    if (isHome) {
      if (prev !== theme) {
        state.netflixHome.activeTab = 'home';
        state.netflixHome.activeGenre = '';
        state.netflixHome.heroIndex = 0;
      }
      injectHomeDiscoverRows(true);
    } else {
      document.documentElement?.classList?.remove('sebitv-nf-home-active', 'sebitv-cr-home-active', 'sebitv-has-nf-hero');
    }

    if (persist) {
      api('/api/preferences', {
        method: 'POST',
        body: JSON.stringify({ uiTheme: theme }),
      }).catch(() => {});
    }
    return theme;
  }

  async function syncUiThemeFromServer(force = false) {
    const creds = getCurrentJellyfinCredentials();
    if (!creds.token || !creds.userId) return;
    if (!force && state.uiThemeSyncedUser === creds.userId) return;
    state.uiThemeSyncedUser = creds.userId;
    try {
      const resp = await api('/api/preferences');
      const serverTheme = normalizeClientUiTheme(resp?.preferences?.uiTheme);
      writeCachedUiTheme(serverTheme, creds.userId);
      if (serverTheme !== state.uiTheme) {
        applyUiTheme(serverTheme, { persist: false });
      }
    } catch {
      state.uiThemeSyncedUser = '';
    }
  }

  // Compatibilidad con llamadas antiguas
  function ensureNetflixThemeAttached() {
    state.uiTheme = readCachedUiTheme(getCurrentJellyfinCredentials().userId);
    syncActiveThemeStylesheet(state.uiTheme);
  }

  function syncNetflixScrollState() {
    if (typeof document === 'undefined' || !document.documentElement) return;
    const activePage = document.querySelector('#indexPage:not(.hide), .page:not(.hide), .mainAnimatedPages');
    const scrollTop = Math.max(
      window.scrollY || 0,
      document.documentElement.scrollTop || 0,
      document.body?.scrollTop || 0,
      activePage?.scrollTop || 0
    );
    const scrolled = scrollTop > 18;
    document.documentElement.classList.toggle('sebitv-scrolled', scrolled);
    document.getElementById('sebitv-nf-navbar')?.classList.toggle('is-scrolled', scrolled);
  }

  function scrollNetflixToTop() {
    window.scrollTo?.({ top: 0, behavior: 'instant' });
    if (document.documentElement) document.documentElement.scrollTop = 0;
    if (document.body) document.body.scrollTop = 0;
    document.querySelectorAll('#indexPage, .page:not(.hide), .mainAnimatedPages').forEach((el) => {
      if (el.scrollTop) el.scrollTop = 0;
    });
    syncNetflixScrollState();
  }

  /* Diccionario de iconos vectoriales Material Design (estilo nativo Jellyfin, sin emojis) */
  const SVG_PATHS = {
    explore: 'M12 2a10 10 0 1 0 10 10A10.01 10.01 0 0 0 12 2zm3.8 6.2-2.6 6-6 2.6 2.6-6 6-2.6zM12 13.1a1.1 1.1 0 1 0-1.1-1.1 1.1 1.1 0 0 0 1.1 1.1z',
    sebitv: 'M4 6H2v14c0 1.1.9 2 2 2h14v-2H4V6zm16-4H8c-1.1 0-2 .9-2 2v12c0 1.1.9 2 2 2h12c1.1 0 2-.9 2-2V4c0-1.1-.9-2-2-2zm-8 12.5v-9l6 4.5-6 4.5z',
    search: 'M15.5 14h-.79l-.28-.27A6.47 6.47 0 0 0 16 9.5 6.5 6.5 0 1 0 9.5 16c1.61 0 3.09-.59 4.23-1.57l.27.28v.79l5 4.99L20.49 19l-4.99-5zm-6 0C7.01 14 5 11.99 5 9.5S7.01 5 9.5 5 14 7.01 14 9.5 11.99 14 9.5 14z',
    download: 'M19 9h-4V3H9v6H5l7 7 7-7zM5 18v2h14v-2H5z',
    play: 'M8 5v14l11-7z',
    pause: 'M6 19h4V5H6v14zm8-14v14h4V5h-4z',
    clock: 'M11.99 2C6.47 2 2 6.48 2 12s4.47 10 9.99 10C17.52 22 22 17.52 22 12S17.52 2 11.99 2zM12 20c-4.42 0-8-3.58-8-8s3.58-8 8-8 8 3.58 8 8-3.58 8-8 8zm.5-13H11v6l5.25 3.15.75-1.23-4.5-2.67z',
    pin: 'M16 12V4h1V2H7v2h1v8l-2 2v2h5.2v6h1.6v-6H18v-2l-2-2z',
    trash: 'M6 19c0 1.1.9 2 2 2h8c1.1 0 2-.9 2-2V7H6v12zM19 4h-3.5l-1-1h-5l-1 1H5v2h14V4z',
    close: 'M19 6.41 17.59 5 12 10.59 6.41 5 5 6.41 10.59 12 5 17.59 6.41 19 12 13.41 17.59 19 19 17.59 13.41 12z',
    tune: 'M3 17v2h6v-2H3zM3 5v2h10V5H3zm10 16v-2h8v-2h-8v-2h-2v6h2zM7 9v2H3v2h4v2h2V9H7zm14 4v-2H11v2h10zm-6-4h2V7h4V5h-4V3h-2v6z',
    settings: 'M19.14 12.94c.04-.3.06-.61.06-.94s-.02-.64-.07-.94l2.03-1.58a.49.49 0 0 0 .12-.61l-1.92-3.32a.49.49 0 0 0-.59-.22l-2.39.96a7.03 7.03 0 0 0-1.62-.94l-.36-2.54a.48.48 0 0 0-.48-.41h-3.84a.48.48 0 0 0-.47.41l-.36 2.54c-.59.24-1.13.57-1.62.94l-2.39-.96a.49.49 0 0 0-.59.22L2.74 8.87a.48.48 0 0 0 .12.61l2.03 1.58c-.05.3-.07.62-.07.94s.02.64.07.94l-2.03 1.58a.49.49 0 0 0-.12.61l1.92 3.32c.12.22.37.29.59.22l2.39-.96c.5.38 1.03.7 1.62.94l.36 2.54c.05.24.24.41.48.41h3.84c.24 0 .44-.17.47-.41l.36-2.54c.59-.24 1.13-.56 1.62-.94l2.39.96c.22.08.47 0 .59-.22l1.92-3.32a.49.49 0 0 0-.12-.61l-2.01-1.58zM12 15.6A3.6 3.6 0 1 1 15.6 12 3.6 3.6 0 0 1 12 15.6z',
    logs: 'M14 2H6c-1.1 0-2 .9-2 2v16c0 1.1.89 2 1.99 2H18c1.1 0 2-.9 2-2V8l-6-6zm2 14H8v-2h8v2zm0-4H8v-2h8v2zm-3-5V3.5L18.5 9H13z',
    check: 'M9 16.17 4.83 12l-1.42 1.41L9 19 21 7l-1.41-1.41z',
    warning: 'M1 21h22L12 2 1 21zm12-3h-2v-2h2v2zm0-4h-2v-4h2v4z',
    refresh: 'M17.65 6.35A7.96 7.96 0 0 0 12 4a8 8 0 1 0 7.73 10h-2.08A5.99 5.99 0 1 1 12 6c1.66 0 3.14.69 4.22 1.78L13 11h7V4l-2.35 2.35z',
    spinner: 'M12 4V2A10 10 0 0 0 2 12h2a8 8 0 0 1 8-8z',
    star: 'M12 17.27 18.18 21l-1.64-7.03L22 9.24l-7.19-.61L12 2 9.19 8.63 2 9.24l5.46 4.73L5.82 21z',
    movie: 'M18 4l2 4h-3l-2-4h-2l2 4h-3l-2-4H8l2 4H7L5 4H4c-1.1 0-2 .9-2 2v12c0 1.1.9 2 2 2h16c1.1 0 2-.9 2-2V4h-4z',
    tv: 'M21 3H3c-1.1 0-2 .9-2 2v12c0 1.1.9 2 2 2h5v2h8v-2h5c1.1 0 1.99-.9 1.99-2L23 5c0-1.1-.9-2-2-2zm0 14H3V5h18v12z',
    audio: 'M3 9v6h4l5 5V4L7 9H3zm13.5 3A4.5 4.5 0 0 0 14 7.97v8.05c1.48-.73 2.5-2.25 2.5-4.02zM14 3.23v2.06c2.89.86 5 3.54 5 6.71s-2.11 5.85-5 6.71v2.06c4.01-.91 7-4.49 7-8.77s-2.99-7.86-7-8.77z',
    subtitles: 'M20 4H4c-1.1 0-2 .9-2 2v12c0 1.1.9 2 2 2h16c1.1 0 2-.9 2-2V6c0-1.1-.9-2-2-2zM4 12h4v2H4v-2zm10 6H4v-2h10v2zm6 0h-4v-2h4v2zm0-4H10v-2h10v2z',
    hd: 'M19 3H5a2 2 0 0 0-2 2v14a2 2 0 0 0 2 2h14a2 2 0 0 0 2-2V5a2 2 0 0 0-2-2zm-8 12H9.5v-2h-2v2H6V9h1.5v2.5h2V9H11v6zm2-6h4c.55 0 1 .45 1 1v4c0 .55-.45 1-1 1h-4V9zm1.5 4.5h2v-3h-2v3z',
    storage: 'M2 20h20v-4H2v4zm2-3h2v2H4v-2zM2 4v4h20V4H2zm4 3H4V5h2v2zm-4 7h20v-4H2v4zm2-3h2v2H4v-2z',
    layers: 'M11.99 18.54l-7.37-5.73L3 14.07l9 7 9-7-1.63-1.27-7.38 5.74zM12 16l7.36-5.73L21 9l-9-7-9 7 1.63 1.27L12 16z',
    file: 'M6 2c-1.1 0-1.99.9-1.99 2L4 20c0 1.1.89 2 1.99 2H18c1.1 0 2-.9 2-2V8l-6-6H6zm7 7V3.5L18.5 9H13z',
    add: 'M19 13h-6v6h-2v-6H5v-2h6V5h2v6h6v2z',
    open: 'M19 19H5V5h7V3H5a2 2 0 0 0-2 2v14a2 2 0 0 0 2 2h14c1.1 0 2-.9 2-2v-7h-2v7zM14 3v2h3.59l-9.83 9.83 1.41 1.41L19 6.41V10h2V3h-7z',
    devices: 'M4 6h18V4H4c-1.1 0-2 .9-2 2v11H0v3h14v-3H4V6zm19 2h-6c-.55 0-1 .45-1 1v10c0 .55.45 1 1 1h6c.55 0 1-.45 1-1V9c0-.55-.45-1-1-1zm-1 9h-4v-7h4v7z',
    copy: 'M16 1H4c-1.1 0-2 .9-2 2v14h2V3h12V1zm3 4H8c-1.1 0-2 .9-2 2v14c0 1.1.9 2 2 2h11c1.1 0 2-.9 2-2V7c0-1.1-.9-2-2-2zm0 16H8V7h11v14z',
    user: 'M12 12c2.21 0 4-1.79 4-4s-1.79-4-4-4-4 1.79-4 4 1.79 4 4 4zm0 2c-2.67 0-8 1.34-8 4v2h16v-2c0-2.66-5.33-4-8-4z',
    folder: 'M10 4H4c-1.1 0-1.99.9-1.99 2L2 18c0 1.1.9 2 2 2h16c1.1 0 2-.9 2-2V8c0-1.1-.9-2-2-2h-8l-2-2z',
    chevronDown: 'M7.41 8.59 12 13.17l4.59-4.58L18 10l-6 6-6-6 1.41-1.41z',
    chevronLeft: 'M15.41 7.41 14 6l-6 6 6 6 1.41-1.41L10.83 12z',
    chevronRight: 'M10 6 8.59 7.41 13.17 12l-4.58 4.59L10 18l6-6z',
    info: 'M12 2C6.48 2 2 6.48 2 12s4.48 10 10 10 10-4.48 10-10S17.52 2 12 2zm1 15h-2v-6h2v6zm0-8h-2V7h2v2z',
    bell: 'M12 22c1.1 0 2-.9 2-2h-4a2 2 0 0 0 2 2zm6-6v-5c0-3.07-1.64-5.64-4.5-6.32V4c0-.83-.67-1.5-1.5-1.5s-1.5.67-1.5 1.5v.68C7.63 5.36 6 7.92 6 11v5l-2 2v1h16v-1l-2-2z',
    eye: 'M12 4.5C7 4.5 2.73 7.61 1 12c1.73 4.39 6 7.5 11 7.5s9.27-3.11 11-7.5c-1.73-4.39-6-7.5-11-7.5zM12 17c-2.76 0-5-2.24-5-5s2.24-5 5-5 5 2.24 5 5-2.24 5-5 5zm0-8c-1.66 0-3 1.34-3 3s1.34 3 3 3 3-1.34 3-3-1.34-3-3-3z',
    sparkle: 'M19 9l1.25-2.75L23 5l-2.75-1.25L19 1l-1.25 2.75L15 5l2.75 1.25L19 9zm-7.5.5L9 4 6.5 9.5 1 12l5.5 2.5L9 20l2.5-5.5L17 12l-5.5-2.5zM19 15l-1.25 2.75L15 19l2.75 1.25L19 23l1.25-2.75L23 19l-2.75-1.25L19 15z',
    bookmark: 'M17 3H7c-1.1 0-2 .9-2 2v16l7-3 7 3V5c0-1.1-.9-2-2-2z',
    bookmarkOutline: 'M17 3H7c-1.1 0-2 .9-2 2v16l7-3 7 3V5c0-1.1-.9-2-2-2zm0 15-5-2.18L7 18V5h10v13z',
    menu: 'M3 18h18v-2H3v2zm0-5h18v-2H3v2zm0-7v2h18V6H3z',
    palette: 'M12 3a9 9 0 0 0 0 18c.83 0 1.5-.67 1.5-1.5 0-.39-.15-.74-.39-1.01-.23-.26-.38-.61-.38-.99 0-.83.67-1.5 1.5-1.5H16c2.76 0 5-2.24 5-5 0-4.42-4.03-8-9-8zm-5.5 9c-.83 0-1.5-.67-1.5-1.5S5.67 9 6.5 9 8 9.67 8 10.5 7.33 12 6.5 12zm3-4C8.67 8 8 7.33 8 6.5S8.67 5 9.5 5s1.5.67 1.5 1.5S10.33 8 9.5 8zm5 0c-.83 0-1.5-.67-1.5-1.5S13.67 5 14.5 5s1.5.67 1.5 1.5S15.33 8 14.5 8zm3 4c-.83 0-1.5-.67-1.5-1.5S16.67 9 17.5 9s1.5.67 1.5 1.5-.67 1.5-1.5 1.5z',
  };

  function ico(name, extraCls = '') {
    const d = SVG_PATHS[name] || SVG_PATHS.explore;
    return `<svg class="sebitv-ico ${extraCls}" viewBox="0 0 24 24" aria-hidden="true"><path d="${d}"/></svg>`;
  }

  const reportReasons = [
    ['playback', 'No se reproduce o se corta'],
    ['audio', 'El audio no está en el idioma seleccionado'],
    ['subtitles', 'Faltan subtítulos o son incorrectos'],
    ['download', 'La descarga falla o se queda atascada'],
    ['content', 'Se ha descargado contenido equivocado'],
    ['other', 'Otros'],
  ];
  const reportErrors = new Map();
  const playbackCategories = new Map();
  let reportPlaybackId = '';
  let reportCaptureLoader;
  let sebiMejoraLoader = null;

  function rememberPlaybackCategory(itemId, category) {
    if (!itemId || !['movies', 'series', 'anime'].includes(category)) return;
    const key = String(itemId).replace(/-/g, '').toLowerCase();
    playbackCategories.delete(key);
    playbackCategories.set(key, category);
    if (playbackCategories.size > 40) playbackCategories.delete(playbackCategories.keys().next().value);
  }

  function isQuickPcBrowser() {
    if (window.NativeShell || window.jmpInfo || window.jellyfinDesktop) return false;
    const ua = String(navigator.userAgent || '');
    if (
      /Android|iPhone|iPad|iPod|Mobile|Tablet|SmartTV|SMART-TV|Tizen|Web0S|webOS|BRAVIA|AppleTV|CrKey|PlayStation|Xbox|Nintendo|FireTV|AFT[A-Z0-9]+|Roku|Viera|NetCast|HbbTV|Oculus|Quest|QtWebEngine|JellyfinMediaPlayer|Electron/i.test(
        ua
      )
    ) {
      return false;
    }
    const fine = typeof window.matchMedia === 'function' && window.matchMedia('(hover: hover) and (pointer: fine)').matches;
    if ((navigator.platform === 'MacIntel' || /Macintosh/i.test(ua)) && Number(navigator.maxTouchPoints || 0) > 1 && !fine) {
      return false;
    }
    return /Windows NT|Macintosh|Mac OS X|X11|Linux|CrOS/i.test(ua) || fine;
  }

  function loadSebiMejora() {
    if (!isQuickPcBrowser()) return Promise.resolve(null);
    if (window.SebiMejora) return Promise.resolve(window.SebiMejora);
    if (!sebiMejoraLoader) {
      sebiMejoraLoader = new Promise((resolve, reject) => {
        const script = document.createElement('script');
        script.src = `${API_BASE}/ui/sebimejora.js?t=${Date.now()}`;
        script.onload = () => (window.SebiMejora ? resolve(window.SebiMejora) : reject(new Error('SebiMejora no disponible')));
        script.onerror = reject;
        document.head.appendChild(script);
      }).catch(() => {
        sebiMejoraLoader = null;
        return null;
      });
    }
    return sebiMejoraLoader;
  }

  function rememberReportError(key, message) {
    reportErrors.delete(key);
    reportErrors.set(key, { message, time: Date.now() });
    if (reportErrors.size > 30) reportErrors.delete(reportErrors.keys().next().value);
  }

  function rememberReportPlaybackRequest(method, input) {
    if (String(method).toUpperCase() !== 'POST') return '';
    const url = new URL(input, window.location.href);
    if (url.origin !== window.location.origin) return '';
    const match = url.pathname.match(/\/Items\/([a-f0-9-]{32,36})\/PlaybackInfo$/i);
    if (!match) return '';
    reportPlaybackId = match[1];
    return reportPlaybackId;
  }

  function loadReportCapture() {
    if (!reportCaptureLoader) {
      reportCaptureLoader = new Promise((resolve, reject) => {
        const script = document.createElement('script');
        script.src = `${API_BASE}/ui/html2canvas-pro.min.js`;
        script.onload = () => window.html2canvas ? resolve(window.html2canvas) : reject(new Error('Captura no disponible'));
        script.onerror = reject;
        document.head.appendChild(script);
      }).catch(() => {
        reportCaptureLoader = null;
        return null;
      });
    }
    return reportCaptureLoader;
  }

  async function captureReportPage() {
    const controller = new AbortController();
    let timer;
    try {
      return await Promise.race([
        (async () => {
          const render = await loadReportCapture();
          if (!render || controller.signal.aborted) return null;
          const width = document.documentElement.clientWidth;
          const height = document.documentElement.clientHeight;
          const canvas = await render(document.documentElement, {
            width, height, x: window.scrollX, y: window.scrollY, logging: false,
            scale: Math.min(1, 1440 / Math.max(width, height)), useCORS: true, imageTimeout: 2000,
            ignoreElements: (el) => el.matches('iframe, input[type="password"]'),
            signal: controller.signal,
          });
          for (const quality of [0.82, 0.62, 0.42]) {
            const image = canvas.toDataURL('image/jpeg', quality);
            if (image.startsWith('data:image/jpeg;base64,') && image.length <= 1024 * 1024) return image;
          }
          return null;
        })(),
        new Promise((resolve) => {
          timer = setTimeout(() => {
            controller.abort();
            resolve(null);
          }, 6000);
        }),
      ]);
    } catch {
      return null;
    } finally {
      clearTimeout(timer);
    }
  }

  function reportButton(label, attrs = '', compact = false) {
    return `<button type="button" class="sebitv-pill-btn secondary ${compact ? 'icon-only' : ''}" ${attrs}
      title="${esc(label)}" aria-label="${esc(label)}">${ico('warning', 'sm')}${compact ? '' : `<span>${esc(label)}</span>`}</button>`;
  }

  function openReportDialog({ target, title, label, view, errorKeys = [] }) {
    if (document.getElementById('sebitv-report-dialog')) return;
    const token = getCurrentJellyfinCredentials().token;
    if (!token) return;
    loadReportCapture();
    // getRandomValues is also available on the Jellyfin LAN origin over HTTP.
    const submissionId = Array.from(crypto.getRandomValues(new Uint8Array(16)), (n) => n.toString(16).padStart(2, '0')).join('');
    const dialog = document.createElement('dialog');
    dialog.id = 'sebitv-report-dialog';
    dialog.className = 'sebitv-report-dialog';
    dialog.setAttribute('aria-labelledby', 'sebitv-report-heading');
    dialog.setAttribute('data-html2canvas-ignore', '');
    dialog.innerHTML = `
      <form class="sebitv-report-form">
        <div class="sebitv-report-header">
          <div><h2 id="sebitv-report-heading">${esc(label)}</h2><p>${esc(title)}</p></div>
          <button type="button" class="sebitv-close-icon-btn" data-report-close aria-label="Cerrar">${ico('close')}</button>
        </div>
        <label>Motivo
          <select name="reason" required>
            <option value="">Selecciona un motivo</option>
            ${reportReasons.map(([key, text]) => `<option value="${key}">${esc(text)}</option>`).join('')}
          </select>
        </label>
        <label data-report-other hidden>Otro motivo (opcional)
          <input name="otherReason" type="text" maxlength="160" disabled>
        </label>
        <label>Detalles (opcional)
          <textarea name="details" maxlength="1500" rows="3"></textarea>
        </label>
        <p>Al enviar se adjuntará una captura de la vista actual de Jellyfin, si está disponible.</p>
        <p data-report-message role="status" hidden></p>
        <div class="sebitv-report-actions">
          <button type="button" class="sebitv-pill-btn secondary" data-report-close>Cancelar</button>
          <button type="submit" class="sebitv-pill-btn" disabled>Enviar reporte</button>
        </div>
      </form>`;
    const host = document.fullscreenElement || document.body;
    host.appendChild(dialog);
    dialog.addEventListener('close', () => dialog.remove(), { once: true });
    const form = dialog.querySelector('form');
    const reason = form.elements.reason;
    const other = form.elements.otherReason;
    const submit = form.querySelector('button[type="submit"]');
    const message = form.querySelector('[data-report-message]');
    let sending = false;
    dialog.addEventListener('cancel', (event) => {
      if (sending) event.preventDefault();
    });
    dialog.querySelectorAll('[data-report-close]').forEach((button) => {
      button.onclick = () => { if (!sending) dialog.close(); };
    });
    reason.onchange = () => {
      const isOther = reason.value === 'other';
      other.closest('label').hidden = !isOther;
      other.disabled = !isOther;
      submit.disabled = !reason.value || sending;
    };
    form.onsubmit = async (event) => {
      event.preventDefault();
      if (sending || !reason.value) return;
      sending = true;
      submit.disabled = true;
      const fields = Object.fromEntries(new FormData(form));
      reason.disabled = other.disabled = form.elements.details.disabled = true;
      message.hidden = false;
      message.textContent = 'Enviando reporte…';
      try {
        const screenshot = await captureReportPage();
        if (token !== getCurrentJellyfinCredentials().token) {
          throw new Error('La sesión de Jellyfin ha cambiado. Abre de nuevo el formulario.');
        }
        const recentErrors = errorKeys.map((key) => reportErrors.get(key))
          .filter((entry) => entry && Date.now() - entry.time < 30 * 60 * 1000)
          .sort((a, b) => b.time - a.time);
        const { id } = await api('/api/reports', {
          method: 'POST',
          body: JSON.stringify({ ...target, ...fields, view, screenshot, submissionId, clientError: recentErrors[0]?.message }),
        });
        form.innerHTML = `<h2 id="sebitv-report-heading">Reporte #${Number(id)} enviado</h2>
          <p>Gracias. Atenderemos tu reporte lo antes posible.${screenshot ? '' : ' La captura no estaba disponible.'}</p>
          <div class="sebitv-report-actions"><button type="button" class="sebitv-pill-btn">Cerrar</button></div>`;
        form.querySelector('button').onclick = () => dialog.close();
        form.querySelector('button').focus();
        refreshPendingReports(true);
      } catch (error) {
        message.textContent = error.message || 'No se ha podido enviar el reporte.';
        reason.disabled = form.elements.details.disabled = false;
      } finally {
        sending = false;
        if (submit.isConnected) reason.onchange();
      }
    };
    dialog.showModal();
  }

  function reportBadgeHtml() {
    const count = state.pendingReports;
    if (state.isJellyfinAdmin !== true || !count) return '';
    return `<span class="sebitv-badge-count sebitv-report-badge" data-report-badge data-sebitv-admin-only="1" aria-label="Reportes pendientes">${
      count > 99 ? '99+' : count
    }</span>`;
  }

  function setPendingReports(count) {
    state.pendingReports = state.isJellyfinAdmin === true ? Math.max(0, Number(count || 0)) : 0;
    if (state.isJellyfinAdmin !== true || !state.pendingReports) {
      document.querySelectorAll('[data-report-badge]').forEach((badge) => badge.remove());
      return;
    }
    const label = state.pendingReports > 99 ? '99+' : String(state.pendingReports);
    const hosts = [
      document.getElementById('sebitv-nav-reports'),
      document.getElementById('sebitv-dashboard-reports'),
      document.getElementById('sebitv-profile-admin-settings'),
    ].filter(Boolean);
    for (const host of hosts) {
      let badge = host.querySelector('[data-report-badge]');
      if (!badge) {
        host.insertAdjacentHTML('beforeend', reportBadgeHtml());
        badge = host.querySelector('[data-report-badge]');
      }
      if (badge && badge.textContent !== label) badge.textContent = label;
    }
  }

  /* Elimina físicamente del DOM todo nodo exclusivo de administración (jamás display:none) */
  function purgeAdminOnlyDomNodes() {
    [
      'sebitv-dashboard-invitations',
      'sebitv-dashboard-reports',
      'sebitv-nav-storage',
      'sebitv-nav-reports',
      'sebitv-nav-logs',
      'sebitv-nav-cfg',
      'sebitv-goto-cfg',
      'sebitv-banner-cfg',
    ].forEach((id) => document.getElementById(id)?.remove());
    document.querySelectorAll('[data-sebitv-admin-only="1"], [data-report-badge]').forEach((el) => el.remove());
  }

  let lastReportCountCheck = 0;
  async function refreshPendingReports(force = false) {
    const { token } = getCurrentJellyfinCredentials();
    if (!state.isJellyfinAdmin || !token || (!force && Date.now() - lastReportCountCheck < 20000)) return;
    lastReportCountCheck = Date.now();
    try {
      const { pending } = await api('/api/reports/count', { signal: AbortSignal.timeout(8000) });
      if (token === getCurrentJellyfinCredentials().token && state.isJellyfinAdmin) setPendingReports(pending);
    } catch (error) {
      if (error.status === 403 && token === getCurrentJellyfinCredentials().token) {
        state.isJellyfinAdmin = false;
        syncAdminTabsInModal();
      }
    }
  }

  function setDownloadNotice(text) {
    state.dlNotice = { text, until: Date.now() + 3800 };
  }

  function renderDownloadNoticeHtml() {
    if (!state.dlNotice || Date.now() > state.dlNotice.until) {
      state.dlNotice = null;
      return '';
    }
    return `<div><div class="sebitv-dl-toast">${ico('check', 'sm')}<span>${esc(state.dlNotice.text)}</span></div></div>`;
  }

  function cleanEmojiText(str = '') {
    return String(str)
      .replace(/[\u{1F1E6}-\u{1F1FF}]{2}/gu, '')
      .replace(/[\u{1F300}-\u{1FAFF}\u{2600}-\u{27BF}\u{FE0F}]/gu, '')
      .replace(/\s+/g, ' ')
      .trim();
  }

  function formatBadgeLabel(rawBadge = '') {
    const s = String(rawBadge);
    if (s.includes('Castellano')) return 'ES · Castellano';
    if (s.includes('Latino')) return 'LAT · Latino';
    if (s.includes('Japonés')) return 'JP · Japonés';
    if (s.includes('Inglés')) return 'EN · Inglés';
    if (s.includes('Francés')) return 'FR · Francés';
    if (s.includes('Italiano')) return 'IT · Italiano';
    if (s.includes('Alemán')) return 'DE · Alemán';
    if (s.includes('Portugués')) return 'PT · Portugués';
    if (s.includes('Ruso')) return 'RU · Ruso';
    if (s.includes('MultiSub (incl. ES)')) return 'SUB · MultiSub (ES)';
    if (s.includes('MultiSub')) return 'SUB · MultiSub';
    if (s.includes('Sub Español')) return 'SUB · Español';
    if (s.includes('Sub Inglés')) return 'SUB · Inglés';
    if (s.includes('Multi-Audio')) return 'Multi-Audio';
    return cleanEmojiText(s) || 'Sin especificar';
  }

  function renderRulePillsHtml(ruleStr = '') {
    if (!ruleStr) return '';
    return String(ruleStr)
      .split('•')
      .map((part, idx) => {
        const clean = cleanEmojiText(part);
        if (!clean) return '';
        const iconName = idx === 0 ? 'audio' : idx === 1 ? 'subtitles' : 'hd';
        return `<span class="sebitv-rule-pill">${ico(iconName, 'sm')}<span>${esc(clean)}</span></span>`;
      })
      .join('');
  }

  /* =========================================================================
     Detección en tiempo real de reproducción de vídeo en Jellyfin (Web/Desktop/Móvil)
     ========================================================================= */
  function isVideoPlaybackActive() {
    const hash = window.location.hash || '';
    if (/#!?\/video/i.test(hash)) return true;
    if (document.fullscreenElement || document.webkitFullscreenElement) return true;
    const osd = document.querySelector(
      '#videoOsdPage:not(.hide), .videoOsdPage:not(.hide), .videoPlayerContainer, .upNextDialog:not(.hide)'
    );
    if (osd) return true;
    const videos = document.querySelectorAll('video');
    for (const v of videos) {
      if (v.closest('.hide')) continue;
      const cs = window.getComputedStyle(v);
      if (cs.display === 'none' || cs.visibility === 'hidden') continue;
      if (v.classList.contains('htmlvideoplayer') || Boolean(v.currentSrc || v.src) || !v.paused) {
        return true;
      }
    }
    return false;
  }

  function syncHudVisibility() {
    if (isVideoPlaybackActive()) {
      dismissNetflixHoverPortal(true);
      if (state.overlayOpen) closeOverlay();
      if (state.titleModalOpen) closeTitleModal();
    }
    syncNetflixNavbar();
  }

  async function api(path, options = {}) {
    const creds = typeof getCurrentJellyfinCredentials === 'function' ? getCurrentJellyfinCredentials() : { token: null, userId: '' };
    const authHeaders = {};
    if (creds.token) authHeaders['X-Jellyfin-Token'] = creds.token;
    if (creds.userId) authHeaders['X-Jellyfin-User'] = creds.userId;

    const res = await fetch(`${API_BASE}${path}`, {
      ...options,
      headers: { 'Content-Type': 'application/json', ...authHeaders, ...(options.headers || {}) },
    });
    const data = await res.json().catch(() => ({}));
    if (!res.ok) {
      const errMsg = data.error || `HTTP ${res.status}`;
      if (path === '/api/play-target' || path.startsWith('/api/download/')) {
        const request = JSON.parse(options.body || '{}');
        const key = request.episodeId ? `episode:${request.episodeId}`
          : request.itemId ? `item:${request.itemId}`
          : request.tmdbId ? `tmdb:${request.tmdbId}` : '';
        if (key) rememberReportError(key, errMsg);
      }
      if (!path.startsWith('/api/logs') && !path.startsWith('/api/reports')) {
        uiLog('api.error', `Fallo llamando a ${path}: ${errMsg}`, { path, status: res.status }, 'ERROR');
      }
      throw Object.assign(new Error(errMsg), { status: res.status });
    }
    return data;
  }

  function uiLog(action, message, context = null, level = 'INFO') {
    fetch(`${API_BASE}/api/logs/ui`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ level, action, message, context }),
    }).catch(() => {});
  }

  window.addEventListener('error', (ev) => {
    if (String(ev.filename || '').startsWith('blob:')) return;
    uiLog('window.error', ev.message || 'Error JS en cliente', {
      filename: ev.filename,
      lineno: ev.lineno,
    }, 'ERROR');
  });

  window.addEventListener('unhandledrejection', (ev) => {
    if (ev.reason === undefined || ev.reason === null) return;
    const msg = String(ev.reason?.message || ev.reason || '').trim();
    if (!msg) return;
    if (
      msg === '[object Response]' ||
      msg.includes('AbortError') ||
      msg.includes('ActionSheet closed without resolving') ||
      msg.includes('Dialog closed') ||
      msg.includes('Loading CSS chunk') ||
      msg.includes('Loading chunk')
    ) {
      return;
    }
    uiLog('window.unhandledrejection', msg, null, 'ERROR');
  });

  function esc(str = '') {
    return String(str)
      .replace(/&/g, '&amp;')
      .replace(/</g, '&lt;')
      .replace(/>/g, '&gt;')
      .replace(/"/g, '&quot;');
  }

  function formatSpeed(bytesPerSec = 0) {
    if (!bytesPerSec || bytesPerSec <= 0) return '';
    if (bytesPerSec >= 1024 ** 2) return `${(bytesPerSec / 1024 ** 2).toFixed(1)} MB/s`;
    return `${Math.round(bytesPerSec / 1024)} KB/s`;
  }

  function posterPlaceholder(title = '') {
    const initials = esc((title || '?').slice(0, 2).toUpperCase());
    return `data:image/svg+xml;utf8,${encodeURIComponent(
      `<svg xmlns="http://www.w3.org/2000/svg" width="300" height="450"><rect width="100%" height="100%" fill="#18181b"/><text x="50%" y="50%" dominant-baseline="middle" text-anchor="middle" fill="#52525b" font-family="sans-serif" font-size="48">${initials}</text></svg>`
    )}`;
  }

  function backdropPlaceholder(title = '') {
    const label = esc((title || 'SebiTV').slice(0, 22));
    return `data:image/svg+xml;utf8,${encodeURIComponent(
      `<svg xmlns="http://www.w3.org/2000/svg" width="640" height="360"><defs><linearGradient id="g" x1="0" y1="0" x2="1" y2="1"><stop offset="0" stop-color="#232323"/><stop offset="1" stop-color="#141414"/></linearGradient></defs><rect width="100%" height="100%" fill="url(#g)"/><text x="50%" y="50%" dominant-baseline="middle" text-anchor="middle" fill="#666" font-family="sans-serif" font-weight="700" font-size="26">${label}</text></svg>`
    )}`;
  }

  function renderNetflixRankSvg(rank) {
    const n = Number(rank) || 1;
    const isTen = n >= 10;
    return `
      <svg class="sebitv-nf-rank-svg" viewBox="${isTen ? '0 0 155 150' : '0 0 110 150'}" aria-hidden="true">
        <text
          x="${isTen ? '6' : '16'}"
          y="136"
          fill="#000000"
          stroke="#595959"
          stroke-width="4.5"
          stroke-linejoin="round"
          font-family="'Bebas Neue', Impact, 'Arial Black', sans-serif"
          font-size="152"
          font-weight="900"
          letter-spacing="-8"
        >${n}</text>
      </svg>
    `;
  }

  function registerNetflixCard(card) {
    const key = card.tmdbId
      ? `${card.mediaType || 'movie'}:${card.tmdbId}:${card.jellyfinId || ''}`
      : `jf:${card.jellyfinId || card.title || Math.random()}`;
    nfCardRegistry.set(key, card);
    if (nfCardRegistry.size > 400) {
      nfCardRegistry.delete(nfCardRegistry.keys().next().value);
    }
    return key;
  }

  function renderNetflixCardHtml(card, { continueWatching = false, idx = 0 } = {}) {
    const img = card.backdropUrl || card.posterUrl || backdropPlaceholder(card.title);
    const isReady = card.localStatus === 'available' || card.localStatus === 'cached' || Boolean(card.directPlay);
    const isDownloading = ['downloading', 'searching', 'processing', 'queued', 'paused'].includes(card.localStatus);
    const prog = Number(card.progressPct || 0);
    const directPlayId = card.directPlay && card.jellyfinId ? card.jellyfinId : '';
    const regKey = registerNetflixCard(card);
    const delayStyle = idx < 18 ? `style="animation-delay:${Math.min(idx * 24, 340)}ms"` : '';

    return `
      <div class="sebitv-nf-card ${continueWatching ? 'is-continue' : ''}" data-sebi-card="1"
        data-nf-key="${esc(regKey)}"
        data-type="${esc(card.mediaType || 'movie')}"
        data-tmdb="${esc(card.tmdbId || '')}"
        data-jfid="${esc(directPlayId)}"
        data-local-id="${esc(card.localItemId || '')}"
        data-local-status="${esc(card.localStatus || '')}"
        title="${esc(card.title)}"
        ${delayStyle}>
        <div class="sebitv-nf-card-media">
          <img class="sebitv-nf-card-img" loading="lazy" src="${esc(img)}" alt="${esc(card.title)}">
          <div class="sebitv-nf-card-scrim"></div>
          <span class="sebitv-nf-card-s">S</span>
          ${
            isDownloading
              ? `<span class="sebitv-nf-card-status">${ico('download', 'sm')}<span>${prog}%</span></span>`
              : isReady && !continueWatching
                ? `<span class="sebitv-nf-card-status is-ready" title="Listo para reproducir">${ico('play', 'sm')}<span>Listo</span></span>`
                : ''
          }
          ${continueWatching && card.subtitle ? `<div class="sebitv-nf-card-ep-label">${esc(card.subtitle)}</div>` : ''}
          <div class="sebitv-nf-card-overlay-title">${esc(card.title)}</div>
          ${!continueWatching && isDownloading && prog > 0 ? `<div class="sebitv-nf-card-progress"><div style="width:${Math.min(100, Math.max(3, prog))}%"></div></div>` : ''}
        </div>
        ${
          continueWatching
            ? `<div class="sebitv-nf-cw-bar"><div style="width:${Math.min(100, Math.max(4, prog || 10))}%"></div></div>`
            : ''
        }
      </div>
    `;
  }

  function renderNetflixTop10CardHtml(card) {
    const img = card.posterUrl || card.backdropUrl || posterPlaceholder(card.title);
    const isReady = card.localStatus === 'available' || card.localStatus === 'cached';
    const regKey = registerNetflixCard(card);
    return `
      <div class="sebitv-nf-top10-card" data-sebi-card="1"
        data-nf-key="${esc(regKey)}"
        data-type="${esc(card.mediaType || 'movie')}"
        data-tmdb="${esc(card.tmdbId || '')}"
        data-local-id="${esc(card.localItemId || '')}"
        data-local-status="${esc(card.localStatus || '')}"
        title="${esc(card.title)}">
        ${renderNetflixRankSvg(card.rank)}
        <div class="sebitv-nf-top10-poster-wrap">
          <img class="sebitv-nf-top10-poster" loading="lazy" src="${esc(img)}" alt="${esc(card.title)}">
          <span class="sebitv-nf-card-s">S</span>
          ${isReady ? `<span class="sebitv-nf-card-status is-ready">${ico('play', 'sm')}</span>` : ''}
        </div>
      </div>
    `;
  }

  function renderNetflixRowHtml({ title, subtitle = '', items = [], variant = 'landscape', exploreTab = '' }) {
    if (!Array.isArray(items) || items.length === 0) return '';
    const isCW = variant === 'continue';
    const cardsHtml =
      variant === 'top10'
        ? items.slice(0, 10).map((c, idx) => renderNetflixTop10CardHtml({ ...c, rank: c.rank || idx + 1 })).join('')
        : items.map((c, idx) => renderNetflixCardHtml(c, { continueWatching: isCW, idx })).join('');
    const pageCount = Math.min(5, Math.max(1, Math.ceil(items.length / 5)));
    const dashesHtml =
      pageCount > 1
        ? `<div class="sebitv-nf-page-dashes" aria-hidden="true">${Array.from(
            { length: pageCount },
            (_, i) => `<span class="sebitv-nf-page-dash ${i === 0 ? 'active' : ''}"></span>`
          ).join('')}</div>`
        : '';

    return `
      <section class="sebitv-nf-row">
        <div class="sebitv-nf-row-head">
          <h2 class="sebitv-nf-row-title ${exploreTab ? 'is-clickable' : ''}" ${exploreTab ? `data-nf-explore-tab="${esc(exploreTab)}"` : ''}>
            <span>${esc(cleanEmojiText(title) || title)}</span>
            ${exploreTab ? `<span class="sebitv-nf-row-explore">Explorar todo ${ico('chevronRight', 'sm')}</span>` : ''}
          </h2>
          <div style="display:flex;align-items:center;gap:12px;">
            ${subtitle ? `<span class="sebitv-nf-row-sub">${esc(subtitle)}</span>` : ''}
            ${dashesHtml}
          </div>
        </div>
        <div class="sebitv-nf-row-stage">
          <button type="button" class="sebitv-nf-chevron left" data-nf-scroll="-1" aria-label="Anterior">${ico('chevronLeft', 'lg')}</button>
          <div class="sebitv-nf-row-track">${cardsHtml}</div>
          <button type="button" class="sebitv-nf-chevron right" data-nf-scroll="1" aria-label="Siguiente">${ico('chevronRight', 'lg')}</button>
        </div>
      </section>
    `;
  }

  function dismissNetflixHoverPortal(immediate = false) {
    clearTimeout(nfHoverIntentTimer);
    clearTimeout(nfHoverCloseTimer);
    const existing = document.getElementById('sebitv-nf-hover-portal');
    if (!existing) return;
    if (immediate) {
      existing.remove();
      return;
    }
    existing.classList.remove('is-open');
    existing.classList.add('is-closing');
    nfHoverCloseTimer = setTimeout(() => existing.remove(), 190);
  }

  function openNetflixHoverPortal(cardEl, card) {
    if (!cardEl || !card || !cardEl.isConnected) return;
    if (state.titleModalOpen || state.overlayOpen || isVideoPlaybackActive()) return;
    dismissNetflixHoverPortal(true);

    const rect = cardEl.getBoundingClientRect();
    if (rect.width < 80 || rect.top < 36 || rect.bottom > window.innerHeight + 60) return;

    const vw = window.innerWidth || 1440;
    const baseWidth = Math.max(220, Math.min(276, rect.width));
    const scale = 1.32;
    const extraW = baseWidth * (scale - 1);
    let originX = 'center';
    let left = rect.left + (rect.width - baseWidth) / 2;
    if (left - extraW / 2 < 24) {
      originX = 'left';
      left = Math.max(18, rect.left);
    } else if (left + baseWidth + extraW / 2 > vw - 24) {
      originX = 'right';
      left = Math.min(vw - baseWidth - 18, rect.right - baseWidth);
    }
    const top = Math.max(72, Math.min(window.innerHeight - 270, rect.top - 16));

    const img = card.backdropUrl || card.posterUrl || backdropPlaceholder(card.title);
    const isReady = card.localStatus === 'available' || card.localStatus === 'cached' || Boolean(card.directPlay);
    const matchPct = card.matchScore || (card.rating ? Math.min(99, Math.max(82, Math.round(74 + card.rating * 2.4))) : 94);
    const genres = Array.isArray(card.genres) && card.genres.length > 0
      ? card.genres.slice(0, 3)
      : [card.isAnime ? 'Anime' : card.mediaType === 'movie' ? 'Cine' : 'Serie'];
    const prog = Number(card.progressPct || 0);

    const portal = document.createElement('div');
    portal.id = 'sebitv-nf-hover-portal';
    portal.className = 'sebitv-nf-hover-portal';
    portal.style.left = `${Math.round(left)}px`;
    portal.style.top = `${Math.round(top)}px`;
    portal.style.width = `${Math.round(baseWidth)}px`;
    portal.style.transformOrigin = `${originX} center`;
    portal.innerHTML = `
      <div class="sebitv-nf-hover-media">
        <img src="${esc(img)}" alt="${esc(card.title)}">
        <div class="sebitv-nf-card-scrim"></div>
        <span class="sebitv-nf-card-s">S</span>
        <div class="sebitv-nf-card-overlay-title">${esc(card.title)}</div>
        ${prog > 0 ? `<div class="sebitv-nf-card-progress"><div style="width:${Math.min(100, Math.max(4, prog))}%"></div></div>` : ''}
      </div>
      <div class="sebitv-nf-hover-body">
        <div class="sebitv-nf-hover-actions">
          ${
            isReady
              ? `<button type="button" class="sebitv-nf-hover-btn is-play" data-portal-act="play" title="Reproducir" aria-label="Reproducir">${ico('play', 'sm')}</button>`
              : `<button type="button" class="sebitv-nf-hover-btn is-dl" data-portal-act="download" title="${card.mediaType === 'movie' ? 'Descargar' : 'Ver episodios'}" aria-label="Descargar">${ico('download', 'sm')}</button>`
          }
          ${
            card.localItemId
              ? `<button type="button" class="sebitv-nf-hover-btn ${card.pinned ? 'is-pinned' : ''}" data-portal-act="pin" title="${card.pinned ? 'Quitar de Mi lista' : 'Añadir a Mi lista'}" aria-label="Mi lista">${ico(card.pinned ? 'check' : 'add', 'sm')}</button>`
              : ''
          }
          ${
            card.tmdbId
              ? `<button type="button" class="sebitv-nf-hover-btn" data-portal-act="lupa" title="Explorar versiones" aria-label="Explorar versiones">${ico('search', 'sm')}</button>`
              : ''
          }
          <button type="button" class="sebitv-nf-hover-btn is-more" data-portal-act="info" title="Más información" aria-label="Más información">${ico('chevronDown', 'sm')}</button>
        </div>
        <div class="sebitv-nf-hover-meta">
          <span class="sebitv-nf-match">${matchPct}% para ti</span>
          ${card.year ? `<span>${esc(card.year)}</span>` : ''}
          <span class="sebitv-nf-hd-pill">${card.isAnime ? 'ANIME' : 'HD'}</span>
          ${card.rating ? `<span style="color:#f5c518;display:inline-flex;align-items:center;gap:2px;">${ico('star', 'sm')}${card.rating}</span>` : ''}
        </div>
        ${card.subtitle ? `<div class="sebitv-nf-card-subline">${esc(card.subtitle)}</div>` : ''}
        <div class="sebitv-nf-hover-genres">
          ${genres.map((g, idx) => `${idx > 0 ? '<span class="sebitv-nf-genre-dot"></span>' : ''}<span>${esc(g)}</span>`).join('')}
        </div>
      </div>
    `;

    document.body.appendChild(portal);
    requestAnimationFrame(() => {
      if (portal.isConnected) portal.classList.add('is-open');
    });

    portal.addEventListener('pointerleave', () => dismissNetflixHoverPortal(false));
    portal.addEventListener('click', (ev) => {
      const btn = ev.target.closest('[data-portal-act]');
      const act = btn?.getAttribute('data-portal-act') || 'info';
      ev.stopPropagation();

      if (act === 'pin' && card.localItemId) {
        const nextPin = !card.pinned;
        api('/api/pin', {
          method: 'POST',
          body: JSON.stringify({ targetType: 'item', id: card.localItemId, pinned: nextPin }),
        }).then(() => {
          card.pinned = nextPin;
          state.netflixHome.stale = true;
          btn.classList.toggle('is-pinned', nextPin);
          btn.innerHTML = ico(nextPin ? 'check' : 'add', 'sm');
        }).catch(() => {});
        return;
      }

      dismissNetflixHoverPortal(true);
      if (act === 'play') {
        if (card.directPlay && card.jellyfinId) {
          navigateToJellyfinItem(card.jellyfinId, { autoPlay: true });
          return;
        }
        if (card.mediaType === 'movie' && card.localItemId && (card.localStatus === 'available' || card.localStatus === 'cached')) {
          syncBrowserJellyfinToken().then(() =>
            api('/api/play-target', {
              method: 'POST',
              body: JSON.stringify({ mediaType: 'movie', itemId: card.localItemId }),
            })
          ).then((res) => {
            if (res?.jellyfinId) navigateToJellyfinItem(res.jellyfinId, { autoPlay: true });
            else if (card.tmdbId) openTitleModal(card.mediaType, card.tmdbId, null);
          }).catch(() => {
            if (card.tmdbId) openTitleModal(card.mediaType, card.tmdbId, null);
          });
          return;
        }
      }

      if (card.tmdbId) {
        openTitleModal(card.mediaType || 'movie', Number(card.tmdbId), null, { autoOpenLupa: act === 'lupa' && card.mediaType === 'movie' });
      } else if (card.jellyfinId) {
        navigateToJellyfinItem(card.jellyfinId, { autoPlay: act === 'play' });
      }
    });
  }

  function renderCardHtml(card) {
    return renderNetflixCardHtml(card);
  }

  /* =========================================================================
     1. Barra Superior 1:1 Netflix (#sebitv-nf-navbar) y Menú de Perfil (Solo Admin: Ajustes SebiTV)
     ========================================================================= */
  function isNetflixNavbarRoute() {
    const hash = window.location.hash || '';
    if (!getCurrentJellyfinCredentials().token) return false;
    if (isVideoPlaybackActive()) return false;
    if (/^#!?\/(dashboard|login|selectserver|addserver|wizard|video)\b/i.test(hash)) return false;
    return true;
  }

  function navigateNetflixTab(tabId, genreId = '') {
    dismissNetflixHoverPortal(true);
    closeTitleModal();
    closeOverlay();
    document.getElementById('sebitv-cr-browse-item')?.classList.remove('is-open');
    document.getElementById('sebitv-cr-mobile-drawer')?.classList.remove('is-open');
    state.netflixHome.activeTab = tabId;
    state.netflixHome.activeGenre = genreId || '';
    if (tabId !== 'search') {
      state.netflixHome.prevTab = tabId;
      state.netflixHome.searchQuery = '';
      const sBox = document.getElementById('sebitv-nf-search-box');
      const sIn = document.getElementById('sebitv-nf-search-input');
      if (sIn) sIn.value = '';
      if (sBox) sBox.classList.remove('is-open', 'has-value');
      const crDrawer = document.getElementById('sebitv-cr-search-drawer');
      const crIn = document.getElementById('sebitv-cr-search-input');
      if (crIn) crIn.value = '';
      crDrawer?.classList.remove('is-open');
    }
    const hash = window.location.hash || '';
    const isHome = hash === '' || hash === '#' || hash === '#/' || hash.includes('/home') || hash.includes('home.html');
    if (!isHome) {
      window.location.hash = '#/home';
      setTimeout(scrollNetflixToTop, 40);
    } else {
      renderActiveHomeView();
      scrollNetflixToTop();
      if (state.netflixHome.stale || tabId === 'mylist' || tabId === 'downloads') {
        state.netflixHome.stale = false;
        injectHomeDiscoverRows(true);
      }
    }
    syncActiveNavbarActiveState();
  }

  function syncActiveNavbarActiveState() {
    syncNetflixNavbarActiveState();
    syncCrunchyrollNavbarActiveState();
  }

  function syncCrunchyrollNavbarActiveState() {
    const nav = document.getElementById('sebitv-cr-navbar');
    if (!nav) return;
    const hash = window.location.hash || '';
    const isHome = hash === '' || hash === '#' || hash === '#/' || hash.includes('/home') || hash.includes('home.html');
    const curTab = isHome ? state.netflixHome.activeTab : '';
    nav.querySelectorAll('[data-cr-nav]').forEach((btn) => {
      btn.classList.toggle('active', btn.getAttribute('data-cr-nav') === curTab);
    });
    const myListBtn = nav.querySelector('#sebitv-cr-nav-mylist');
    if (myListBtn) myListBtn.classList.toggle('active', curTab === 'mylist');
    const searchBtn = nav.querySelector('#sebitv-cr-search-trigger');
    if (searchBtn) {
      const drawerOpen = Boolean(document.getElementById('sebitv-cr-search-drawer')?.classList.contains('is-open'));
      searchBtn.classList.toggle('active', curTab === 'search' || drawerOpen);
    }
    const dlCount = state.activeDownloadsCount || 0;
    const dlPill = nav.querySelector('#sebitv-cr-nav-dl-pill');
    if (dlPill) {
      dlPill.style.display = dlCount > 0 ? 'inline-flex' : 'none';
      if (dlPill.textContent !== String(dlCount)) dlPill.textContent = String(dlCount);
    }
  }

  function syncCrunchyrollNavbar() {
    if (typeof document === 'undefined' || !document.body) return;
    const shouldShow = state.uiTheme === 'crunchyroll' && isNetflixNavbarRoute();
    document.documentElement?.classList?.toggle('sebitv-cr-navbar-active', shouldShow);
    let nav = document.getElementById('sebitv-cr-navbar');
    if (!shouldShow) {
      nav?.remove();
      document.getElementById('sebitv-cr-search-drawer')?.remove();
      document.getElementById('sebitv-cr-mobile-drawer')?.remove();
      return;
    }

    if (!nav) {
      const genres = [
        { id: 28, name: 'Acción' },
        { id: 12, name: 'Aventura' },
        { id: 16, name: 'Animación' },
        { id: 35, name: 'Comedia' },
        { id: 80, name: 'Crimen' },
        { id: 99, name: 'Documental' },
        { id: 18, name: 'Drama' },
        { id: 14, name: 'Fantasía' },
        { id: 878, name: 'Ciencia ficción' },
        { id: 27, name: 'Terror y Misterio' },
        { id: 10749, name: 'Romance' },
        { id: 53, name: 'Suspense' },
      ];
      nav = document.createElement('header');
      nav.id = 'sebitv-cr-navbar';
      nav.className = 'sebitv-cr-navbar';
      nav.innerHTML = `
        <div class="sebitv-cr-nav-left">
          <button type="button" class="sebitv-cr-mobile-btn" id="sebitv-cr-mobile-btn" aria-label="Abrir menú">${ico('menu')}</button>
          <button type="button" class="sebitv-cr-logo-btn" id="sebitv-cr-logo-home" aria-label="SebiTV Inicio">
            ${SEBITV_CR_EMBLEM_SVG}
            <span class="sebitv-cr-logo-text">SebiTV</span>
          </button>
          <ul class="sebitv-cr-nav-links">
            <li class="sebitv-cr-nav-item" id="sebitv-cr-browse-item">
              <button type="button" class="sebitv-cr-nav-link" id="sebitv-cr-browse-trigger" aria-haspopup="true" aria-expanded="false">
                <span>Explorar</span><span class="sebitv-cr-caret"></span>
              </button>
              <div class="sebitv-cr-mega-menu" id="sebitv-cr-mega-menu">
                <div class="sebitv-cr-mega-inner">
                  <div>
                    <div class="sebitv-cr-mega-label">Navegar</div>
                    <div class="sebitv-cr-mega-col">
                      <button type="button" class="sebitv-cr-mega-btn" data-cr-nav="popular">Popular</button>
                      <button type="button" class="sebitv-cr-mega-btn" data-cr-nav="new">Novedades</button>
                      <button type="button" class="sebitv-cr-mega-btn" data-cr-nav="anime">Anime</button>
                      <button type="button" class="sebitv-cr-mega-btn" data-cr-nav="series">Series</button>
                      <button type="button" class="sebitv-cr-mega-btn" data-cr-nav="movies">Películas</button>
                      <button type="button" class="sebitv-cr-mega-btn" data-cr-nav="downloads">Descargas</button>
                    </div>
                  </div>
                  <div class="sebitv-cr-mega-divider"></div>
                  <div>
                    <div class="sebitv-cr-mega-label">Géneros</div>
                    <div class="sebitv-cr-mega-genres">
                      ${genres
                        .map((g) => `<button type="button" class="sebitv-cr-mega-btn" data-cr-genre="${g.id}">${esc(g.name)}</button>`)
                        .join('')}
                    </div>
                  </div>
                </div>
              </div>
            </li>
            <li class="sebitv-cr-nav-item"><button type="button" class="sebitv-cr-nav-link" data-cr-nav="new">Novedades</button></li>
            <li class="sebitv-cr-nav-item"><button type="button" class="sebitv-cr-nav-link" data-cr-nav="anime">Anime</button></li>
            <li class="sebitv-cr-nav-item"><button type="button" class="sebitv-cr-nav-link" data-cr-nav="series">Series</button></li>
            <li class="sebitv-cr-nav-item"><button type="button" class="sebitv-cr-nav-link" data-cr-nav="movies">Películas</button></li>
            <li class="sebitv-cr-nav-item">
              <button type="button" class="sebitv-cr-nav-link" data-cr-nav="downloads">
                <span>Descargas</span>
                <span id="sebitv-cr-nav-dl-pill" class="sebitv-cr-dl-pill" style="display:none">0</span>
              </button>
            </li>
          </ul>
        </div>
        <div class="sebitv-cr-nav-right">
          <button type="button" class="sebitv-cr-icon-btn" id="sebitv-cr-search-trigger" title="Buscar" aria-label="Buscar">${ico('search')}</button>
          <button type="button" class="sebitv-cr-icon-btn" id="sebitv-cr-nav-mylist" title="Mi lista" aria-label="Mi lista">${ico('bookmarkOutline')}</button>
          <button type="button" class="sebitv-cr-avatar-btn" id="sebitv-cr-nav-avatar" aria-label="Menú de Cuenta">
            <span class="sebitv-cr-avatar-circle"></span>
            <span class="sebitv-cr-caret"></span>
          </button>
        </div>
      `;
      document.body.appendChild(nav);

      const searchDrawer = document.createElement('div');
      searchDrawer.id = 'sebitv-cr-search-drawer';
      searchDrawer.className = 'sebitv-cr-search-drawer';
      searchDrawer.innerHTML = `
        <div class="sebitv-cr-search-inner">
          <span style="color:#f47521;display:inline-flex;">${ico('search')}</span>
          <input type="text" inputmode="search" class="sebitv-cr-search-input" id="sebitv-cr-search-input" placeholder="Buscar anime, series, películas..." autocomplete="off">
          <button type="button" class="sebitv-cr-search-clear" id="sebitv-cr-search-clear" aria-label="Cerrar búsqueda">${ico('close')}</button>
        </div>
      `;
      document.body.appendChild(searchDrawer);

      const mobDrawer = document.createElement('div');
      mobDrawer.id = 'sebitv-cr-mobile-drawer';
      mobDrawer.className = 'sebitv-cr-mobile-drawer';
      mobDrawer.innerHTML = `
        <div class="sebitv-cr-mega-label" style="padding:4px 12px;">Navegar</div>
        <button type="button" class="sebitv-cr-mega-btn" data-cr-nav="home">Inicio</button>
        <button type="button" class="sebitv-cr-mega-btn" data-cr-nav="popular">Popular</button>
        <button type="button" class="sebitv-cr-mega-btn" data-cr-nav="new">Novedades</button>
        <button type="button" class="sebitv-cr-mega-btn" data-cr-nav="anime">Anime</button>
        <button type="button" class="sebitv-cr-mega-btn" data-cr-nav="series">Series</button>
        <button type="button" class="sebitv-cr-mega-btn" data-cr-nav="movies">Películas</button>
        <button type="button" class="sebitv-cr-mega-btn" data-cr-nav="mylist">Mi lista</button>
        <button type="button" class="sebitv-cr-mega-btn" data-cr-nav="downloads">Descargas</button>
      `;
      document.body.appendChild(mobDrawer);

      nav.querySelector('#sebitv-cr-logo-home').onclick = () => navigateNetflixTab('home');
      nav.querySelector('#sebitv-cr-nav-mylist').onclick = () => navigateNetflixTab('mylist');
      const browseItem = nav.querySelector('#sebitv-cr-browse-item');
      const browseBtn = nav.querySelector('#sebitv-cr-browse-trigger');
      browseBtn.onclick = (ev) => {
        ev.stopPropagation();
        searchDrawer.classList.remove('is-open');
        const nextOpen = !browseItem.classList.contains('is-open');
        browseItem.classList.toggle('is-open', nextOpen);
        browseBtn.setAttribute('aria-expanded', String(nextOpen));
      };
      nav.querySelector('#sebitv-cr-mobile-btn').onclick = (ev) => {
        ev.stopPropagation();
        mobDrawer.classList.toggle('is-open');
      };

      const wireNavTriggers = (rootEl) => {
        rootEl.querySelectorAll('[data-cr-nav]').forEach((b) => {
          b.onclick = () => navigateNetflixTab(b.getAttribute('data-cr-nav'));
        });
        rootEl.querySelectorAll('[data-cr-genre]').forEach((b) => {
          b.onclick = () => navigateNetflixTab('popular', b.getAttribute('data-cr-genre'));
        });
      };
      wireNavTriggers(nav);
      wireNavTriggers(mobDrawer);

      const crInput = searchDrawer.querySelector('#sebitv-cr-search-input');
      const crClear = searchDrawer.querySelector('#sebitv-cr-search-clear');
      let crDebounce = null;
      const runCrSearch = async () => {
        const q = crInput.value.trim();
        if (q.length < 2) {
          if (state.netflixHome.activeTab === 'search') {
            navigateNetflixTab(state.netflixHome.prevTab || 'home');
          }
          return;
        }
        state.netflixHome.searchQuery = q;
        state.netflixHome.activeTab = 'search';
        uiLog('ui.search', `Búsqueda en catálogo: "${q}"`, { query: q });
        const hash = window.location.hash || '';
        const isHome = hash === '' || hash === '#' || hash === '#/' || hash.includes('/home') || hash.includes('home.html');
        if (!isHome) window.location.hash = '#/home';
        syncCrunchyrollNavbarActiveState();
        state.netflixHome.searchItems = null;
        renderActiveHomeView();
        try {
          const resp = await api(`/api/search?q=${encodeURIComponent(q)}`);
          if (state.netflixHome.searchQuery === q) {
            state.netflixHome.searchItems = resp.items || [];
            renderActiveHomeView();
          }
        } catch {
          if (state.netflixHome.searchQuery === q) {
            state.netflixHome.searchItems = [];
            renderActiveHomeView();
          }
        }
      };

      nav.querySelector('#sebitv-cr-search-trigger').onclick = (ev) => {
        ev.stopPropagation();
        browseItem.classList.remove('is-open');
        const nextOpen = !searchDrawer.classList.contains('is-open');
        searchDrawer.classList.toggle('is-open', nextOpen);
        if (nextOpen) crInput.focus();
        syncCrunchyrollNavbarActiveState();
      };
      crInput.addEventListener('input', () => {
        clearTimeout(crDebounce);
        crDebounce = setTimeout(runCrSearch, 300);
      });
      crInput.addEventListener('keydown', (ev) => {
        if (ev.key === 'Enter') {
          clearTimeout(crDebounce);
          runCrSearch();
        } else if (ev.key === 'Escape') {
          crInput.value = '';
          searchDrawer.classList.remove('is-open');
          if (state.netflixHome.activeTab === 'search') navigateNetflixTab(state.netflixHome.prevTab || 'home');
          syncCrunchyrollNavbarActiveState();
        }
      });
      crClear.onclick = () => {
        if (crInput.value.trim()) {
          crInput.value = '';
          crInput.focus();
          if (state.netflixHome.activeTab === 'search') navigateNetflixTab(state.netflixHome.prevTab || 'home');
        } else {
          searchDrawer.classList.remove('is-open');
          syncCrunchyrollNavbarActiveState();
        }
      };

      nav.querySelector('#sebitv-cr-nav-avatar').onclick = (ev) => {
        ev.stopPropagation();
        browseItem.classList.remove('is-open');
        searchDrawer.classList.remove('is-open');
        const jfAvatarBtn =
          document.querySelector('.MuiAppBar-root button[aria-controls="app-user-menu"]') ||
          document.querySelector('.MuiAppBar-root button[aria-label*="Usuario"]') ||
          document.querySelector('.MuiAppBar-root button[aria-label*="User"]') ||
          document.querySelector('.MuiAppBar-root .MuiIconButton-root:has(.MuiAvatar-root)');
        if (jfAvatarBtn) jfAvatarBtn.click();
      };

      document.addEventListener('click', (ev) => {
        if (browseItem.classList.contains('is-open') && !browseItem.contains(ev.target)) {
          browseItem.classList.remove('is-open');
          browseBtn.setAttribute('aria-expanded', 'false');
        }
        if (mobDrawer.classList.contains('is-open') && !mobDrawer.contains(ev.target) && !ev.target.closest('#sebitv-cr-mobile-btn')) {
          mobDrawer.classList.remove('is-open');
        }
      });
    }

    const avatarEl = nav.querySelector('.sebitv-cr-avatar-circle');
    if (avatarEl) {
      const jfImg = document.querySelector('.MuiAppBar-root .MuiAvatar-root img');
      const nextSrc = jfImg?.getAttribute('src') || '';
      if (avatarEl.dataset.syncedSrc !== nextSrc) {
        avatarEl.dataset.syncedSrc = nextSrc;
        avatarEl.style.backgroundImage = nextSrc ? `url("${nextSrc.replace(/"/g, '%22')}")` : '';
      }
    }

    syncCrunchyrollNavbarActiveState();
  }

  function syncActiveNavbar() {
    if (state.uiTheme === 'crunchyroll') {
      document.documentElement?.classList?.remove('sebitv-nf-navbar-active');
      document.getElementById('sebitv-nf-navbar')?.remove();
      syncCrunchyrollNavbar();
      return;
    }
    if (state.uiTheme === 'netflix') {
      document.documentElement?.classList?.remove('sebitv-cr-navbar-active');
      document.getElementById('sebitv-cr-navbar')?.remove();
      document.getElementById('sebitv-cr-search-drawer')?.remove();
      document.getElementById('sebitv-cr-mobile-drawer')?.remove();
      syncNetflixNavbar();
      return;
    }
    // Modo Jellyfin Original: desmontar barras personalizadas para mostrar la barra nativa de Jellyfin
    document.documentElement?.classList?.remove('sebitv-nf-navbar-active', 'sebitv-cr-navbar-active');
    document.getElementById('sebitv-nf-navbar')?.remove();
    document.getElementById('sebitv-cr-navbar')?.remove();
    document.getElementById('sebitv-cr-search-drawer')?.remove();
    document.getElementById('sebitv-cr-mobile-drawer')?.remove();
  }

  function syncNetflixNavbarActiveState() {
    const nav = document.getElementById('sebitv-nf-navbar');
    if (!nav) return;
    const hash = window.location.hash || '';
    const isHome = hash === '' || hash === '#' || hash === '#/' || hash.includes('/home') || hash.includes('home.html');
    const curTab = isHome ? state.netflixHome.activeTab : '';
    nav.classList.toggle('is-solid', !isHome || ['mylist', 'downloads', 'search', 'new'].includes(curTab));
    nav.querySelectorAll('[data-nf-nav]').forEach((btn) => {
      btn.classList.toggle('active', btn.getAttribute('data-nf-nav') === curTab);
    });
    const dlCount = state.activeDownloadsCount || 0;
    const dlPill = nav.querySelector('#sebitv-nf-nav-dl-pill');
    if (dlPill) {
      dlPill.style.display = dlCount > 0 ? 'inline-flex' : 'none';
      if (dlPill.textContent !== String(dlCount)) dlPill.textContent = String(dlCount);
    }
    const bellDot = nav.querySelector('#sebitv-nf-bell-dot');
    if (bellDot) bellDot.style.display = dlCount > 0 ? 'block' : 'none';
  }

  function syncNetflixNavbar() {
    if (typeof document === 'undefined' || !document.body) return;
    const shouldShow = state.uiTheme === 'netflix' && isNetflixNavbarRoute();
    document.documentElement?.classList?.toggle('sebitv-nf-navbar-active', shouldShow);
    let nav = document.getElementById('sebitv-nf-navbar');
    if (!shouldShow) {
      nav?.remove();
      return;
    }

    if (!nav) {
      nav = document.createElement('header');
      nav.id = 'sebitv-nf-navbar';
      nav.className = 'sebitv-nf-navbar';
      const navItems = [
        { id: 'home', label: 'Inicio' },
        { id: 'series', label: 'Series' },
        { id: 'movies', label: 'Películas' },
        { id: 'anime', label: 'Anime' },
        { id: 'new', label: 'Novedades populares' },
        { id: 'mylist', label: 'Mi lista' },
        { id: 'downloads', label: 'Descargas', hasDlBadge: true },
      ];
      nav.innerHTML = `
        <div class="sebitv-nf-nav-left">
          <button type="button" class="sebitv-nf-logo-btn" id="sebitv-nf-logo-home" aria-label="SebiTV Inicio">
            ${SEBITV_ARCH_WORDMARK_SVG}
          </button>
          <ul class="sebitv-nf-nav-links">
            ${navItems
              .map(
                (it) => `<li><button type="button" class="sebitv-nf-nav-link" data-nf-nav="${it.id}">
                  <span>${esc(it.label)}</span>
                  ${it.hasDlBadge ? '<span id="sebitv-nf-nav-dl-pill" class="sebitv-nf-nav-dl-pill" style="display:none">0</span>' : ''}
                </button></li>`
              )
              .join('')}
          </ul>
          <div class="sebitv-nf-mobile-browse">
            <button type="button" class="sebitv-nf-mobile-browse-btn" id="sebitv-nf-mobile-browse-btn">
              <span>Explorar</span>${ico('chevronDown', 'sm')}
            </button>
            <div class="sebitv-nf-mobile-menu" id="sebitv-nf-mobile-menu">
              ${navItems
                .map((it) => `<button type="button" data-nf-nav="${it.id}">${esc(it.label)}</button>`)
                .join('')}
            </div>
          </div>
        </div>
        <div class="sebitv-nf-nav-right">
          <div class="sebitv-nf-search-box" id="sebitv-nf-search-box">
            <button type="button" class="sebitv-nf-search-trigger" id="sebitv-nf-search-trigger" title="Buscar" aria-label="Buscar">${ico('search')}</button>
            <input type="text" inputmode="search" class="sebitv-nf-search-input" id="sebitv-nf-search-input" placeholder="Títulos, series, anime..." autocomplete="off">
            <button type="button" class="sebitv-nf-search-clear" id="sebitv-nf-search-clear" aria-label="Limpiar búsqueda">${ico('close', 'sm')}</button>
          </div>
          <button type="button" class="sebitv-nf-nav-icon-btn" id="sebitv-nf-nav-bell" title="Descargas y actividad" aria-label="Descargas">
            ${ico('bell')}
            <span id="sebitv-nf-bell-dot" class="sebitv-nf-dl-dot" style="display:none"></span>
          </button>
          <button type="button" class="sebitv-nf-avatar-btn" id="sebitv-nf-nav-avatar" aria-label="Menú de Cuenta">
            <span class="sebitv-nf-avatar-box"></span>
            <span class="sebitv-nf-avatar-caret"></span>
          </button>
        </div>
      `;
      document.body.appendChild(nav);

      nav.querySelector('#sebitv-nf-logo-home').onclick = () => navigateNetflixTab('home');
      nav.querySelectorAll('[data-nf-nav]').forEach((btn) => {
        btn.onclick = () => {
          nav.querySelector('#sebitv-nf-mobile-menu')?.classList.remove('is-open');
          navigateNetflixTab(btn.getAttribute('data-nf-nav'));
        };
      });

      const mobBtn = nav.querySelector('#sebitv-nf-mobile-browse-btn');
      const mobMenu = nav.querySelector('#sebitv-nf-mobile-menu');
      mobBtn?.addEventListener('click', (ev) => {
        ev.stopPropagation();
        mobMenu?.classList.toggle('is-open');
      });
      document.addEventListener('click', (ev) => {
        if (mobMenu?.classList.contains('is-open') && !mobMenu.contains(ev.target) && ev.target !== mobBtn) {
          mobMenu.classList.remove('is-open');
        }
      });

      const sBox = nav.querySelector('#sebitv-nf-search-box');
      const sTrigger = nav.querySelector('#sebitv-nf-search-trigger');
      const sInput = nav.querySelector('#sebitv-nf-search-input');
      const sClear = nav.querySelector('#sebitv-nf-search-clear');
      let searchDebounce = null;

      const runNavbarSearch = async () => {
        const q = sInput.value.trim();
        sBox.classList.toggle('has-value', q.length > 0);
        if (q.length < 2) {
          if (state.netflixHome.activeTab === 'search') {
            navigateNetflixTab(state.netflixHome.prevTab || 'home');
          }
          return;
        }
        state.netflixHome.searchQuery = q;
        state.netflixHome.activeTab = 'search';
        uiLog('ui.search', `Búsqueda en catálogo: "${q}"`, { query: q });
        const hash = window.location.hash || '';
        const isHome = hash === '' || hash === '#' || hash === '#/' || hash.includes('/home') || hash.includes('home.html');
        if (!isHome) window.location.hash = '#/home';
        syncNetflixNavbarActiveState();
        state.netflixHome.searchItems = null;
        renderNetflixAppView();
        try {
          const resp = await api(`/api/search?q=${encodeURIComponent(q)}`);
          if (state.netflixHome.searchQuery === q) {
            state.netflixHome.searchItems = resp.items || [];
            renderNetflixAppView();
          }
        } catch {
          if (state.netflixHome.searchQuery === q) {
            state.netflixHome.searchItems = [];
            renderNetflixAppView();
          }
        }
      };

      sTrigger.onclick = () => {
        const willOpen = !sBox.classList.contains('is-open');
        sBox.classList.toggle('is-open', willOpen);
        if (willOpen) sInput.focus();
      };
      sInput.addEventListener('input', () => {
        sBox.classList.toggle('has-value', sInput.value.trim().length > 0);
        clearTimeout(searchDebounce);
        searchDebounce = setTimeout(runNavbarSearch, 320);
      });
      sInput.addEventListener('keydown', (ev) => {
        if (ev.key === 'Enter') {
          clearTimeout(searchDebounce);
          runNavbarSearch();
        } else if (ev.key === 'Escape') {
          sInput.value = '';
          sBox.classList.remove('is-open', 'has-value');
          if (state.netflixHome.activeTab === 'search') navigateNetflixTab(state.netflixHome.prevTab || 'home');
        }
      });
      sInput.addEventListener('blur', () => {
        if (!sInput.value.trim()) sBox.classList.remove('is-open');
      });
      sClear.onclick = () => {
        sInput.value = '';
        sBox.classList.remove('has-value');
        sInput.focus();
        if (state.netflixHome.activeTab === 'search') navigateNetflixTab(state.netflixHome.prevTab || 'home');
      };

      nav.querySelector('#sebitv-nf-nav-bell').onclick = () => navigateNetflixTab('downloads');
      nav.querySelector('#sebitv-nf-nav-avatar').onclick = (ev) => {
        ev.stopPropagation();
        const jfAvatarBtn =
          document.querySelector('.MuiAppBar-root button[aria-controls="app-user-menu"]') ||
          document.querySelector('.MuiAppBar-root button[aria-label*="Usuario"]') ||
          document.querySelector('.MuiAppBar-root button[aria-label*="User"]') ||
          document.querySelector('.MuiAppBar-root .MuiIconButton-root:has(.MuiAvatar-root)');
        if (jfAvatarBtn) jfAvatarBtn.click();
      };
    }

    const avatarBox = nav.querySelector('.sebitv-nf-avatar-box');
    if (avatarBox) {
      const jfImg = document.querySelector('.MuiAppBar-root .MuiAvatar-root img');
      const nextSrc = jfImg?.getAttribute('src') || '';
      if (avatarBox.dataset.syncedSrc !== nextSrc) {
        avatarBox.dataset.syncedSrc = nextSrc;
        avatarBox.style.backgroundImage = nextSrc ? `url("${nextSrc.replace(/"/g, '%22')}")` : '';
      }
    }

    syncNetflixNavbarActiveState();
  }

  function injectProfileMenuOption() {
    // Asegurar que no quede ningún HUD flotante ni opciones antiguas duplicadas de SebiTV
    document.getElementById('sebitv-fab')?.remove();
    document.getElementById('sebitv-header-trigger')?.remove();
    document.getElementById('sebitv-profile-menu-item')?.remove();
    document.getElementById('sebitv-profile-prefs-item')?.remove();
    document.getElementById('sebitv-profile-pair-item')?.remove();
    document.getElementById('sebitv-profile-admin-storage')?.remove();
    document.getElementById('sebitv-profile-admin-reports')?.remove();
    document.getElementById('sebitv-profile-admin-logs')?.remove();

    const isAdmin = state.isJellyfinAdmin === true;
    if (!isAdmin) {
      document.querySelectorAll('#app-user-menu [data-sebitv-admin-only="1"], ul[role="menu"] [data-sebitv-admin-only="1"]').forEach((el) => el.remove());
    }

    const closeMuiMenu = (el) => {
      const pop = el.closest('.MuiPopover-root, .MuiModal-root');
      const backdrop = pop?.querySelector('.MuiBackdrop-root');
      if (backdrop) backdrop.click();
      else document.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true }));
    };

    // En el menú de Perfil:
    // - Usuarios normales: ZERO nodos de SebiTV (Cuenta lleva Vincular App, Ajustes lleva Preferencias, y Descargas/Catálogo están en la barra Netflix).
    // - Administradores (isJellyfinAdmin === true): ÚNICA entrada exclusiva "Ajustes SebiTV" que abre la consola de administración.
    const menus = document.querySelectorAll('ul.MuiMenu-list[role="menu"], ul[role="menu"]');
    for (const menuList of menus) {
      const settingsItem = menuList.querySelector('a[href*="mypreferencesmenu"]');
      const profileItem = menuList.querySelector('a[href*="userprofile"]');
      if (!settingsItem && !profileItem) continue;

      const existingAdminBtn = menuList.querySelector('#sebitv-profile-admin-settings');
      if (isAdmin && !existingAdminBtn) {
        const anchorRef = settingsItem || profileItem;
        const item = anchorRef.cloneNode(true);
        item.id = 'sebitv-profile-admin-settings';
        item.removeAttribute('href');
        item.setAttribute('tabindex', '-1');
        item.style.cursor = 'pointer';
        item.setAttribute('data-sebitv-admin-only', '1');

        const svgPath = item.querySelector('svg path');
        if (svgPath) svgPath.setAttribute('d', SVG_PATHS.settings);
        const svgEl = item.querySelector('svg');
        if (svgEl) svgEl.setAttribute('data-testid', 'SebiTvAdminSettingsIcon');

        const labelEl =
          item.querySelector('.MuiListItemText-primary') ||
          item.querySelector('.MuiListItemText-root span') ||
          item.querySelector('span');
        if (labelEl) labelEl.textContent = 'Ajustes SebiTV';

        const rBadge = reportBadgeHtml();
        if (rBadge) {
          const badgeWrap = document.createElement('span');
          badgeWrap.className = 'sebitv-profile-dl-badge';
          badgeWrap.innerHTML = rBadge;
          item.appendChild(badgeWrap);
        }

        item.addEventListener('click', (ev) => {
          ev.preventDefault();
          ev.stopPropagation();
          closeMuiMenu(item);
          openOverlay('storage');
        });
        anchorRef.insertAdjacentElement('afterend', item);
      } else if (!isAdmin && existingAdminBtn) {
        menuList.querySelectorAll('[data-sebitv-admin-only="1"]').forEach((n) => n.remove());
      }
    }
  }

  /* =========================================================================
     2. Modal Puro de Ficha Netflix (#sebitv-title-overlay) y Consola Admin (#sebitv-overlay)
     ========================================================================= */
  function ensureTitleOverlayElement() {
    let el = document.getElementById('sebitv-title-overlay');
    if (!el) {
      el = document.createElement('div');
      el.id = 'sebitv-title-overlay';
      el.className = 'sebitv-title-overlay';
      el.style.display = 'none';
      el.addEventListener('click', (ev) => {
        if (ev.target === el) closeTitleModal();
      });
      document.body.appendChild(el);
    }
    return el;
  }

  function closeTitleModal() {
    state.titleModalOpen = false;
    const el = document.getElementById('sebitv-title-overlay');
    if (el) {
      el.style.display = 'none';
      el.innerHTML = '';
    }
    if ((window.location.hash || '').includes('/details')) {
      document.querySelectorAll('.sebitv-native-banner').forEach((b) => b.remove());
      injectNativeDetailPageControls();
    }
  }

  async function openTitleModal(mediaType, tmdbId, preferredSeason = null, { autoOpenLupa = false } = {}) {
    dismissNetflixHoverPortal(true);
    state.titleModalOpen = true;
    state.detailKey = { mediaType, tmdbId: Number(tmdbId), selectedSeason: preferredSeason };
    await syncBrowserJellyfinToken();

    const overlay = ensureTitleOverlayElement();
    overlay.style.display = 'flex';
    overlay.innerHTML = `
      <div class="sebitv-title-modal" role="dialog" aria-modal="true">
        <button type="button" class="sebitv-title-close-float" id="sebitv-title-close" title="Cerrar" aria-label="Cerrar">${ico('close', 'lg')}</button>
        <div class="sebitv-title-body" id="sebitv-title-body">
          <div class="sebitv-nf-skel-hero" style="height:340px;margin:0 -32px 24px;"></div>
        </div>
      </div>
    `;
    overlay.scrollTop = 0;
    overlay.querySelector('#sebitv-title-close').onclick = closeTitleModal;
    await renderItemDetailInModal(mediaType, Number(tmdbId), preferredSeason, false);
    if (autoOpenLupa && mediaType === 'movie') {
      showCandidatePicker('movie', Number(tmdbId), null);
    }
  }

  function ensureOverlayElement() {
    let el = document.getElementById('sebitv-overlay');
    if (!el) {
      el = document.createElement('div');
      el.id = 'sebitv-overlay';
      el.className = 'sebitv-overlay';
      el.style.display = 'none';
      el.addEventListener('click', (ev) => {
        if (ev.target === el) closeOverlay();
      });
      document.body.appendChild(el);
    }
    return el;
  }

  function syncNavScrollHints() {
    const shell = document.getElementById('sebitv-nav-shell');
    const nav = document.getElementById('sebitv-nav-tabs');
    if (!shell || !nav) return;
    const maxScroll = Math.max(0, (nav.scrollWidth || 0) - (nav.clientWidth || 0));
    shell.classList.toggle('can-scroll-left', (nav.scrollLeft || 0) > 4);
    shell.classList.toggle('can-scroll-right', maxScroll - (nav.scrollLeft || 0) > 4);
  }

  function updateActiveNavTab(viewName) {
    let activeBtn = null;
    document.querySelectorAll('.sebitv-nav-tab[data-nav]').forEach((btn) => {
      const target = btn.getAttribute('data-nav');
      const isAct = target === viewName || (viewName === 'invitations' && target === 'settings');
      btn.classList.toggle('active', isAct);
      if (isAct) activeBtn = btn;
    });
    if (activeBtn && typeof activeBtn.scrollIntoView === 'function') {
      try {
        activeBtn.scrollIntoView({ behavior: 'smooth', inline: 'nearest', block: 'nearest' });
      } catch {
        activeBtn.scrollIntoView(false);
      }
    }
    if (typeof window.requestAnimationFrame === 'function') {
      window.requestAnimationFrame(syncNavScrollHints);
    } else {
      syncNavScrollHints();
    }
  }

  function closeOverlay() {
    state.overlayOpen = false;
    const el = document.getElementById('sebitv-overlay');
    if (el) {
      el.style.display = 'none';
      el.innerHTML = '';
    }
  }

  function syncDashboardAdminButtons() {
    const toolbar = document.querySelector('.dashboard-appBar');
    let inviteButton = document.getElementById('sebitv-dashboard-invitations');
    let reportsButton = document.getElementById('sebitv-dashboard-reports');
    if (state.isJellyfinAdmin !== true || !toolbar) {
      inviteButton?.remove();
      reportsButton?.remove();
      return;
    }
    if (!inviteButton) {
      inviteButton = document.createElement('button');
      inviteButton.type = 'button';
      inviteButton.id = 'sebitv-dashboard-invitations';
      inviteButton.className = 'sebitv-pill-btn secondary';
      inviteButton.setAttribute('data-sebitv-admin-only', '1');
      inviteButton.textContent = 'Invitaciones de SebiTV';
      inviteButton.onclick = () => openOverlay('invitations');
      toolbar.appendChild(inviteButton);
    }
    if (!reportsButton) {
      reportsButton = document.createElement('button');
      reportsButton.type = 'button';
      reportsButton.id = 'sebitv-dashboard-reports';
      reportsButton.className = 'sebitv-pill-btn secondary';
      reportsButton.setAttribute('data-sebitv-admin-only', '1');
      reportsButton.innerHTML = `${ico('warning', 'sm')}<span>Reportes</span>${reportBadgeHtml()}`;
      reportsButton.onclick = () => openOverlay('reports');
      toolbar.appendChild(reportsButton);
    }
  }

  function syncAdminTabsInModal() {
    syncDashboardAdminButtons();
    if (state.isJellyfinAdmin !== true) {
      setPendingReports(0);
      purgeAdminOnlyDomNodes();
      state.storageUi.report = null;
      if (state.overlayOpen) closeOverlay();
      return;
    }
    injectProfileMenuOption();
    if (!state.overlayOpen) return;
    updateActiveNavTab(state.currentView === 'invitations' ? 'settings' : state.currentView);
  }

  /* Consola exclusiva de Administradores ("Ajustes SebiTV") — redirige vistas de usuario a su ubicación nativa Netflix */
  async function openOverlay(view = 'storage', detailParams = null) {
    if (view === 'detail' && detailParams) {
      await openTitleModal(detailParams.mediaType, detailParams.tmdbId, detailParams.selectedSeason);
      return;
    }
    if (view === 'discover') {
      navigateNetflixTab('home');
      return;
    }
    if (view === 'downloads') {
      navigateNetflixTab('downloads');
      return;
    }
    if (view === 'preferences') {
      closeTitleModal();
      closeOverlay();
      window.location.hash = '#/mypreferencesmenu';
      return;
    }
    if (view === 'pair') {
      closeTitleModal();
      closeOverlay();
      window.location.hash = '#/userprofile';
      return;
    }

    await syncBrowserJellyfinToken();
    if (state.isJellyfinAdmin !== true) {
      purgeAdminOnlyDomNodes();
      return;
    }

    dismissNetflixHoverPortal(true);
    closeTitleModal();
    state.overlayOpen = true;
    const adminView = ['storage', 'reports', 'logs', 'settings', 'invitations'].includes(view) ? view : 'storage';
    state.currentView = adminView;

    const overlay = ensureOverlayElement();
    overlay.style.display = 'flex';
    overlay.innerHTML = `
      <div class="sebitv-modal" data-sebitv-admin-only="1">
        <div class="sebitv-modal-header">
          <span class="sebitv-brand-pill">${ico('settings', 'sm')}<span>Ajustes SebiTV</span></span>
          <div class="sebitv-nav-shell" id="sebitv-nav-shell">
            <div class="sebitv-nav-tabs" id="sebitv-nav-tabs">
              <button class="sebitv-nav-tab" id="sebitv-nav-storage" data-nav="storage" data-sebitv-admin-only="1" title="Almacenamiento por usuario">
                ${ico('storage', 'sm')}<span>Almacenamiento</span>
              </button>
              <button class="sebitv-nav-tab" id="sebitv-nav-reports" data-nav="reports" data-sebitv-admin-only="1">
                ${ico('warning', 'sm')}<span>Reportes</span>${reportBadgeHtml()}
              </button>
              <button class="sebitv-nav-tab" id="sebitv-nav-logs" data-nav="logs" data-sebitv-admin-only="1">
                ${ico('logs', 'sm')}<span>Logs</span>
              </button>
              <button class="sebitv-nav-tab" id="sebitv-nav-cfg" data-nav="settings" data-sebitv-admin-only="1" title="Ajustes del servidor">
                ${ico('settings', 'sm')}<span>Ajustes</span>
              </button>
            </div>
          </div>
          <div class="sebitv-header-tools" style="flex:0 0 auto;min-width:0;">
            <button class="sebitv-close-icon-btn" id="sebitv-close-modal" title="Cerrar" aria-label="Cerrar">${ico('close', 'lg')}</button>
          </div>
        </div>
        <div class="sebitv-modal-content" id="sebitv-modal-body">
          <p style="color:var(--sebi-muted)">Cargando panel de administración...</p>
        </div>
      </div>
    `;

    const navTabsEl = document.getElementById('sebitv-nav-tabs');
    if (navTabsEl) {
      navTabsEl.addEventListener('scroll', syncNavScrollHints, { passive: true });
      if (typeof window.requestAnimationFrame === 'function') {
        window.requestAnimationFrame(syncNavScrollHints);
      } else {
        syncNavScrollHints();
      }
    }

    document.getElementById('sebitv-close-modal').onclick = closeOverlay;
    document.getElementById('sebitv-nav-storage').onclick = () => renderStorageInModal();
    document.getElementById('sebitv-nav-reports').onclick = () => renderReportsInModal();
    document.getElementById('sebitv-nav-logs').onclick = () => renderLogsInModal();
    document.getElementById('sebitv-nav-cfg').onclick = () => renderSettingsInModal();

    if (adminView === 'storage') await renderStorageInModal();
    else if (adminView === 'reports') await renderReportsInModal(detailParams?.reportId);
    else if (adminView === 'logs') await renderLogsInModal();
    else if (adminView === 'settings') await renderSettingsInModal();
    else if (adminView === 'invitations') await renderWebInvitesInModal();
  }

  function bindRowChevrons(container) {
    container.querySelectorAll('.sebitv-nf-row').forEach((row) => {
      const track = row.querySelector('.sebitv-nf-row-track');
      const dashes = [...row.querySelectorAll('.sebitv-nf-page-dash')];
      if (track && dashes.length > 1) {
        const updateDashes = () => {
          const maxScroll = Math.max(1, track.scrollWidth - track.clientWidth);
          const ratio = Math.max(0, Math.min(1, track.scrollLeft / maxScroll));
          const activeIdx = Math.min(dashes.length - 1, Math.round(ratio * (dashes.length - 1)));
          dashes.forEach((d, idx) => d.classList.toggle('active', idx === activeIdx));
        };
        track.addEventListener('scroll', updateDashes, { passive: true });
      }
      row.querySelectorAll('[data-nf-scroll]').forEach((btn) => {
        btn.onclick = (ev) => {
          ev.stopPropagation();
          dismissNetflixHoverPortal(true);
          const dir = Number(btn.getAttribute('data-nf-scroll')) || 1;
          if (!track) return;
          const step = Math.max(260, Math.round(track.clientWidth * 0.85));
          track.scrollBy({ left: dir * step, behavior: 'smooth' });
        };
      });
      const exploreTitle = row.querySelector('[data-nf-explore-tab]');
      if (exploreTitle) {
        exploreTitle.onclick = () => navigateNetflixTab(exploreTitle.getAttribute('data-nf-explore-tab'));
      }
    });
  }

  function bindCardClicks(container) {
    bindRowChevrons(container);
    const supportsHover =
      typeof window.matchMedia === 'function' && window.matchMedia('(hover: hover) and (pointer: fine)').matches;

    container.querySelectorAll('[data-sebi-card="1"]').forEach((el) => {
      const mediaType = el.getAttribute('data-type') || 'movie';
      const rawTmdb = el.getAttribute('data-tmdb');
      const tmdbId = rawTmdb ? Number(rawTmdb) : 0;
      const directJfId = el.getAttribute('data-jfid') || '';
      const nfKey = el.getAttribute('data-nf-key') || '';
      const cardData = nfKey ? nfCardRegistry.get(nfKey) : null;
      const cardTitle =
        cardData?.title ||
        el.querySelector('.sebitv-nf-card-overlay-title')?.textContent ||
        el.getAttribute('title') ||
        '';

      if (supportsHover && cardData) {
        el.addEventListener('pointerenter', () => {
          clearTimeout(nfHoverIntentTimer);
          nfHoverIntentTimer = setTimeout(() => {
            openNetflixHoverPortal(el, cardData);
          }, 290);
        });
        el.addEventListener('pointerleave', () => {
          clearTimeout(nfHoverIntentTimer);
        });
      }

      el.addEventListener('click', () => {
        dismissNetflixHoverPortal(true);
        if (directJfId && el.classList.contains('is-continue')) {
          navigateToJellyfinItem(directJfId, { autoPlay: true });
          return;
        }
        if (!tmdbId && directJfId) {
          navigateToJellyfinItem(directJfId, { autoPlay: true });
          return;
        }
        if (!tmdbId) return;
        uiLog('ui.open_item', `Entró en ficha: "${cardTitle}" (${mediaType} #${tmdbId})`, {
          mediaType,
          tmdbId,
          title: cardTitle,
        });
        openTitleModal(mediaType, tmdbId, null);
      });
    });
  }

  async function renderDiscoverInModal() {
    navigateNetflixTab('home');
  }

  async function renderSearchInModal(query) {
    state.netflixHome.searchQuery = query;
    state.netflixHome.activeTab = 'search';
    navigateNetflixTab('search');
  }

  let pendingNativePlay;

  function navigateToJellyfinItem(jellyfinId, { autoPlay = false } = {}) {
    clearInterval(pendingNativePlay);
    const currentHash = window.location.hash;
    const prefix = currentHash.startsWith('#!/') ? '#!/' : '#/';
    const [pageName, query] = currentHash.slice(prefix.length).split('?');
    const currentParams = new URLSearchParams(query);
    const alreadyOnTarget = pageName === 'details' && currentParams.get('id') === jellyfinId;
    const oldActivePage = alreadyOnTarget
      ? null
      : document.querySelector('.page.itemDetailPage:not(.hide), #itemDetailPage:not(.hide)');

    const serverId = (alreadyOnTarget && currentParams.get('serverId')) || getCurrentJellyfinCredentials().serverId;
    const targetParams = alreadyOnTarget ? currentParams : new URLSearchParams({ id: jellyfinId });
    if (serverId) targetParams.set('serverId', serverId);
    const targetHash = `${prefix}details?${targetParams}`;
    closeOverlay();
    closeTitleModal();
    if (targetHash !== currentHash) window.location.hash = targetHash;

    if (autoPlay) {
      const start = Date.now();
      pendingNativePlay = setInterval(() => {
        const elapsed = Date.now() - start;
        if (window.location.hash !== targetHash || elapsed >= 20000) {
          clearInterval(pendingNativePlay);
          return;
        }
        const pages = document.querySelectorAll('.page.itemDetailPage:not(.hide), #itemDetailPage:not(.hide)');
        for (const page of pages) {
          if (page === oldActivePage || page.offsetParent === null) continue;
          const button = [...page.querySelectorAll('button.btnPlay:not(:disabled)')].find((btn) => btn.offsetParent !== null);
          if (!button) continue;
          const subtitles = page.querySelector('select.selectSubtitles');
          if (subtitles && !subtitles.options.length && elapsed < 1250) continue;
          const selectedSubtitle = subtitles?.selectedOptions[0];
          if (selectedSubtitle && Number(selectedSubtitle.value) >= 0 && !/\b(forced|forzad[oa]s?)\b/i.test(selectedSubtitle.text)) {
            const uniform = [...subtitles.options].find((option) => /^Estilo uniforme\b/i.test(option.text.trim()));
            if (uniform) subtitles.value = uniform.value;
          }
          clearInterval(pendingNativePlay);
          button.click();
          setTimeout(syncHudVisibility, 120);
          return;
        }
      }, 250);
    }
  }

  function getCurrentJellyfinCredentials() {
    let token = window.ApiClient?.accessToken?.() || window.ApiClient?._serverInfo?.AccessToken || null;
    let userId = window.ApiClient?.getCurrentUserId?.() || window.ApiClient?._serverInfo?.UserId || '';
    let serverId = window.ApiClient?.serverId?.() || window.ApiClient?._serverInfo?.Id || '';
    if (!token || !serverId) {
      try {
        const raw = localStorage.getItem('jellyfin_credentials');
        if (raw) {
          const parsed = JSON.parse(raw);
          const srv = (parsed.Servers || []).find((s) => s.AccessToken && (!token || s.AccessToken === token));
          if (srv) {
            token ||= srv.AccessToken;
            userId ||= srv.UserId || '';
            serverId ||= srv.Id || '';
          }
        }
      } catch {
        // ignore
      }
    }
    return { token, userId, serverId };
  }

  let tokenSyncInFlight = null;
  async function syncBrowserJellyfinToken() {
    const { token, userId } = getCurrentJellyfinCredentials();
    if (!token) {
      const hadAdmin = state.isJellyfinAdmin;
      state.isJellyfinAdmin = false;
      state.tokenSynced = false;
      state.syncedTokenValue = '';
      state.currentUserId = '';
      if (hadAdmin) syncAdminTabsInModal();
      return;
    }
    if (state.syncedTokenValue === token) return;
    if (tokenSyncInFlight) return tokenSyncInFlight;

    tokenSyncInFlight = (async () => {
      try {
        const prevUser = state.currentUserId || '';
        const prevAdmin = state.isJellyfinAdmin;
        state.isJellyfinAdmin = false;
        if (prevAdmin) syncAdminTabsInModal();

        const res = await api('/api/jellyfin-auth', {
          method: 'POST',
          body: JSON.stringify({ accessToken: token, userId }),
        });
        if (res.ok) {
          state.tokenSynced = true;
          state.syncedTokenValue = token;
          state.currentUserId = res.userId || userId || '';
          state.isJellyfinAdmin = res.isAdmin === true;
          syncAdminTabsInModal();
          refreshPendingReports(true);
          if (prevUser && state.currentUserId && prevUser !== state.currentUserId) {
            injectHomeDiscoverRows(true);
          }
        }
      } catch {
        // Silenciar hasta que el usuario inicie sesión en Jellyfin
      } finally {
        tokenSyncInFlight = null;
      }
    })();

    return tokenSyncInFlight;
  }

  /* =========================================================================
     3. Ficha Detallada: Sin botón Play hasta que esté 100% descargado
     ========================================================================= */
  async function renderItemDetailInModal(mediaType, tmdbId, preferredSeason = null, silentRefresh = false) {
    const body = document.getElementById('sebitv-title-body') || document.getElementById('sebitv-modal-body');
    if (!body) return;
    if (!silentRefresh) {
      body.innerHTML = '<div class="sebitv-nf-skel-hero" style="height:340px;margin:0 -32px 24px;"></div>';
    }

    try {
      const { registered, item } = await api(`/api/catalog/${mediaType}/${tmdbId}`);
      const seasons = item.seasons || [];
      const defaultSeason =
        preferredSeason !== null && preferredSeason !== undefined
          ? preferredSeason
          : state.detailKey?.selectedSeason ?? (seasons.find((s) => s.seasonNumber > 0 || s.season_number > 0)?.season_number ?? seasons[0]?.seasonNumber ?? 1);

      state.detailKey = { mediaType, tmdbId, selectedSeason: Number(defaultSeason) };

      const poster = item.poster_url || item.posterUrl || posterPlaceholder(item.title);
      const backdrop = item.backdrop_url || item.backdropUrl || '';
      const hasSpecials = seasons.some((s) => (s.season_number ?? s.seasonNumber) === 0);

      let heroButtonsHtml = '';
      if (mediaType === 'movie') {
        if (item.status === 'available' || item.status === 'cached') {
          const isLinkedToMe = item.status === 'available';
          heroButtonsHtml = `
            <button class="sebitv-pill-btn play-ready" id="sebitv-play-movie">${ico('play')}<span>Play</span></button>
            ${
              isLinkedToMe
                ? `<button class="sebitv-pill-btn ${item.pinned ? 'pinned' : 'secondary'}" id="sebitv-pin-movie">
                    ${ico('pin', 'sm')}<span>${item.pinned ? 'Fijada (No borrar)' : 'Fijar película'}</span>
                  </button>`
                : ''
            }
            ${
              isLinkedToMe || state.isJellyfinAdmin === true
                ? `<button class="sebitv-pill-btn danger" id="sebitv-del-movie" title="${
                    state.isJellyfinAdmin === true ? 'Eliminar archivo del servidor' : 'Quitar de mi perfil'
                  }">${ico('trash', 'sm')}<span>${
                    state.isJellyfinAdmin === true ? 'Desinstalar vídeo' : 'Quitar de mi perfil'
                  }</span></button>`
                : ''
            }
          `;
        } else if (
          item.status === 'downloading' ||
          item.status === 'searching' ||
          item.status === 'processing' ||
          item.status === 'queued' ||
          item.status === 'paused'
        ) {
          const movPaused = item.status === 'paused';
          const movQueued = item.status === 'queued';
          heroButtonsHtml = `
            <div class="sebitv-progress-box ${movPaused ? 'is-paused' : movQueued ? 'is-queued' : ''}">
              <div style="font-size:12px;font-weight:600;display:flex;align-items:center;gap:6px;">
                ${
                  movPaused
                    ? ico('pause', 'sm')
                    : movQueued
                      ? ico('clock', 'sm')
                      : ico('spinner', 'sm sebitv-spin')
                }
                <span>${esc(item.status_message || item.status)} (${Math.floor(item.progress || 0)}%) ${
                  movPaused || movQueued ? '' : formatSpeed(item.download_speed)
                }</span>
              </div>
              <div class="sebitv-progress-bar-bg">
                <div class="sebitv-progress-bar-fill ${movPaused ? 'is-paused' : ''}" style="width:${Math.min(
                  100,
                  movQueued ? 0 : item.progress || (movPaused ? 0 : 5)
                )}%"></div>
              </div>
            </div>
            ${
              movPaused
                ? `<button class="sebitv-pill-btn secondary" id="sebitv-resume-movie" title="Reanudar descarga">${ico('play', 'sm')}<span>Reanudar</span></button>`
                : item.status !== 'processing'
                  ? `<button class="sebitv-pill-btn secondary" id="sebitv-pause-movie" title="Pausar descarga">${ico('pause', 'sm')}<span>Pausar</span></button>`
                  : ''
            }
            <button class="sebitv-pill-btn danger" id="sebitv-cancel-movie" title="Cancelar descarga">${ico('close', 'sm')}<span>Cancelar</span></button>
          `;
        } else {
          heroButtonsHtml = `
            <button class="sebitv-pill-btn" id="sebitv-dl-movie">${ico('download', 'sm')}<span>Descargar Película</span></button>
            <button class="sebitv-pill-btn secondary" id="sebitv-pick-movie-torrent">${ico('search', 'sm')}<span>Elegir versión</span></button>
            ${
              item.status === 'error'
                ? `<div style="width:100%;color:var(--sebi-red);font-size:12px;margin-top:6px;display:flex;align-items:center;gap:6px;">${ico(
                    'warning',
                    'sm'
                  )}<span>${esc(item.status_message || '')}</span></div>`
                : ''
            }
          `;
        }
      } else {
        heroButtonsHtml = `
          ${
            !registered
              ? `<button class="sebitv-pill-btn secondary" id="sebitv-reg-series">${ico('add', 'sm')}<span>Añadir a Biblioteca</span></button>`
              : item.jellyfin_id
              ? `<button class="sebitv-pill-btn secondary" id="sebitv-open-jf-series">${ico('open', 'sm')}<span>Ver en Jellyfin</span></button>`
              : ''
          }
          <button class="sebitv-pill-btn" id="sebitv-dl-all-series">${ico('download', 'sm')}<span>Descargar Serie Completa</span></button>
          ${
            hasSpecials
              ? `<button class="sebitv-pill-btn secondary" id="sebitv-dl-ovas">${ico('download', 'sm')}<span>Descargar OVAs / Especiales</span></button>`
              : ''
          }
          ${
            registered
              ? `<button class="sebitv-pill-btn ${item.pinned ? 'pinned' : 'secondary'}" id="sebitv-pin-series">
                  ${ico('pin', 'sm')}<span>${item.pinned ? 'Serie Fijada' : 'Fijar Serie'}</span>
                </button>`
              : ''
          }
        `;
      }

      let seasonsSectionHtml = '';
      if (mediaType === 'tv') {
        const curSeasonNum = Number(state.detailKey.selectedSeason);
        const curSeasonObj = seasons.find((s) => Number(s.season_number ?? s.seasonNumber) === curSeasonNum);
        const seasonPinned = Boolean(curSeasonObj?.pinned);
        const epsInSeason = (item.episodes || []).filter(
          (e) => Number(e.season_number ?? e.seasonNumber) === curSeasonNum
        );
        const activeSeriesEps = (item.episodes || []).filter((e) =>
          ['downloading', 'searching', 'processing', 'queued', 'paused'].includes(e.status)
        );
        const canPauseSeries = activeSeriesEps.some((e) =>
          ['downloading', 'searching', 'queued'].includes(e.status)
        );
        const canResumeSeries = activeSeriesEps.some((e) => e.status === 'paused');
        const seriesBatchBarHtml =
          activeSeriesEps.length > 0
            ? `
              <div class="sebitv-dl-batch-bar">
                <div style="display:flex;align-items:center;gap:8px;font-size:13px;">
                  ${ico(canPauseSeries ? 'download' : 'pause', 'sm')}
                  <span><strong>${activeSeriesEps.length}</strong> ${
                    activeSeriesEps.length === 1 ? 'descarga en proceso' : 'descargas en proceso'
                  }</span>
                </div>
                <div style="display:flex;gap:8px;flex-wrap:wrap;">
                  ${
                    canPauseSeries
                      ? `<button class="sebitv-pill-btn secondary" id="sebitv-series-pause-all">${ico('pause', 'sm')}<span>Pausar todas</span></button>`
                      : ''
                  }
                  ${
                    canResumeSeries
                      ? `<button class="sebitv-pill-btn" id="sebitv-series-resume-all">${ico('play', 'sm')}<span>Reanudar todas</span></button>`
                      : ''
                  }
                  <button class="sebitv-pill-btn danger" id="sebitv-series-cancel-all">${ico('close', 'sm')}<span>Cancelar todas</span></button>
                </div>
              </div>
            `
            : '';

        seasonsSectionHtml = `
          <div class="sebitv-nf-ep-header">
            <h3 class="sebitv-nf-ep-heading">Episodios</h3>
            <div style="display:flex;align-items:center;gap:10px;flex-wrap:wrap;">
              ${
                seasons.length > 1
                  ? `<select class="sebitv-nf-season-select" id="sebitv-nf-season-select" aria-label="Seleccionar temporada">
                      ${seasons
                        .map((s) => {
                          const sNum = Number(s.season_number ?? s.seasonNumber);
                          return `<option value="${sNum}" ${sNum === curSeasonNum ? 'selected' : ''}>${esc(s.title)} (${
                            s.episode_count ?? s.episodeCount ?? 0
                          })</option>`;
                        })
                        .join('')}
                    </select>`
                  : ''
              }
              ${
                epsInSeason.length > 0 && epsInSeason.every((e) => e.status === 'cached' || e.status === 'available')
                  ? ''
                  : `<button class="sebitv-pill-btn" id="sebitv-dl-cur-season">
                      ${ico('download', 'sm')}<span>Descargar ${
                        curSeasonNum === 0 ? 'OVAs / Especiales' : `Temporada ${curSeasonNum}`
                      }</span>
                    </button>`
              }
              ${
                registered
                  ? `<button class="sebitv-pill-btn ${seasonPinned ? 'pinned' : 'secondary'}" id="sebitv-pin-cur-season">
                      ${ico('pin', 'sm')}<span>${seasonPinned ? 'Temporada Fijada' : 'Fijar Temporada'}</span>
                    </button>`
                  : ''
              }
            </div>
          </div>

          <div class="sebitv-season-tabs" style="margin-top:0;">
            ${seasons
              .map((s) => {
                const sNum = Number(s.season_number ?? s.seasonNumber);
                return `<button class="sebitv-season-tab ${sNum === curSeasonNum ? 'active' : ''}" data-season-tab="${sNum}">
                  ${esc(s.title)} (${s.episode_count ?? s.episodeCount ?? 0})
                </button>`;
              })
              .join('')}
          </div>

          <div style="font-size:12px;color:var(--sebi-muted);margin-bottom:12px;">
            Ventana automática activa: al reproducir un capítulo pre-descarga el siguiente (<strong>+1</strong>), conserva el anterior (<strong>-1</strong>) y limpia los antiguos no fijados.
          </div>

          ${renderDownloadNoticeHtml()}
          ${seriesBatchBarHtml}
          <div id="sebitv-candidate-picker-slot"></div>

          <div>
            ${epsInSeason
              .map((ep, idx) => {
                const epNum = ep.episode_number ?? ep.episodeNumber;
                const sNum = ep.season_number ?? ep.seasonNumber;
                const code = `S${String(sNum).padStart(2, '0')}E${String(epNum).padStart(2, '0')}`;
                const thumb = ep.still_url || ep.stillUrl || backdrop || poster;
                let actionHtml = '';

                if (ep.status === 'available' || ep.status === 'cached') {
                  const epLinkedToMe = ep.status === 'available';
                  actionHtml = `
                    <button class="sebitv-pill-btn play-ready" data-ep-play="1" data-epid="${ep.id}" data-jfid="${esc(
                      ep.jellyfin_episode_id || item.jellyfin_id || ''
                    )}">${ico('play')}<span>Play</span></button>
                    ${
                      epLinkedToMe
                        ? `<button class="sebitv-pill-btn icon-only ${ep.pinned ? 'pinned' : 'secondary'}" data-ep-pin="${ep.id}" data-pinned="${
                            ep.ownPinned ? '1' : '0'
                          }" title="Fijar para no borrar automáticamente">${ico('pin', 'sm')}</button>`
                        : ''
                    }
                    ${
                      epLinkedToMe || state.isJellyfinAdmin === true
                        ? `<button class="sebitv-pill-btn icon-only danger" data-ep-del="${ep.id}" title="${
                            state.isJellyfinAdmin === true ? 'Eliminar archivo del servidor' : 'Quitar de mi perfil'
                          }">${ico('trash', 'sm')}</button>`
                        : ''
                    }
                  `;
                } else if (
                  ep.status === 'downloading' ||
                  ep.status === 'searching' ||
                  ep.status === 'processing' ||
                  ep.status === 'queued' ||
                  ep.status === 'paused'
                ) {
                  const epPaused = ep.status === 'paused';
                  const epQueued = ep.status === 'queued';
                  actionHtml = `
                    <div class="sebitv-progress-box ${epPaused ? 'is-paused' : epQueued ? 'is-queued' : ''}">
                      <div style="font-size:11.5px;font-weight:600;display:flex;align-items:center;gap:5px;">
                        ${
                          epPaused
                            ? ico('pause', 'sm')
                            : epQueued
                              ? ico('clock', 'sm')
                              : ico('spinner', 'sm sebitv-spin')
                        }
                        <span>${Math.floor(ep.progress || 0)}% ${
                          epPaused || epQueued ? '' : formatSpeed(ep.download_speed)
                        }</span>
                      </div>
                      <div style="font-size:10.5px;color:var(--sebi-muted);margin-top:2px;">${esc(ep.status_message || ep.status)}</div>
                      <div class="sebitv-progress-bar-bg">
                        <div class="sebitv-progress-bar-fill ${epPaused ? 'is-paused' : ''}" style="width:${Math.min(
                          100,
                          epQueued ? 0 : ep.progress || (epPaused ? 0 : 6)
                        )}%"></div>
                      </div>
                    </div>
                    ${
                      epPaused
                        ? `<button class="sebitv-pill-btn icon-only secondary" data-ep-resume="${ep.id}" title="Reanudar descarga">${ico('play', 'sm')}</button>`
                        : ep.status !== 'processing'
                          ? `<button class="sebitv-pill-btn icon-only secondary" data-ep-pause="${ep.id}" title="Pausar descarga">${ico('pause', 'sm')}</button>`
                          : ''
                    }
                    <button class="sebitv-pill-btn icon-only danger" data-ep-cancel="${ep.id}" title="Cancelar descarga">${ico('close', 'sm')}</button>
                  `;
                } else {
                  const epAirRaw = String(ep.air_date || ep.airDate || '').trim();
                  const isFutureEp =
                    ep.status === 'missing' &&
                    /^\d{4}-\d{2}-\d{2}$/.test(epAirRaw) &&
                    Date.parse(`${epAirRaw}T00:00:00Z`) > Date.now() + 12 * 3600 * 1000;
                  if (isFutureEp) {
                    actionHtml = `
                      <span class="sebitv-rule-pill" style="opacity:0.75;" title="Este capítulo aún no se ha estrenado">
                        ${ico('clock', 'sm')}<span>Próximamente (${esc(epAirRaw)})</span>
                      </span>
                    `;
                  } else {
                    actionHtml = `
                      <button class="sebitv-pill-btn" data-ep-dl="1" data-epid="${ep.id || ''}" data-s="${sNum}" data-e="${epNum}">
                        ${ico('download', 'sm')}<span>Descargar</span>
                      </button>
                      <button class="sebitv-pill-btn icon-only secondary" data-ep-pick="${ep.id || ''}" data-s="${sNum}" data-e="${epNum}" title="Explorar versiones e idiomas">${ico('search', 'sm')}</button>
                    `;
                  }
                }

                return `
                  <div class="sebitv-episode-row">
                    <div class="sebitv-nf-ep-num">${epNum || idx + 1}</div>
                    <img class="sebitv-ep-thumb" loading="lazy" src="${esc(thumb)}" alt="${esc(ep.title)}">
                    <div class="sebitv-ep-info">
                      <div class="sebitv-ep-title">
                        <span class="sebitv-ep-code">${code}</span>
                        <span>${esc(ep.title)}</span>
                        ${ep.watched ? `<span class="sebitv-watched-tag">${ico('check', 'sm')}<span>Visto</span></span>` : ''}
                      </div>
                      <div class="sebitv-ep-desc">${esc(ep.overview || 'Sin descripción disponible.')}</div>
                      ${
                        ep.status === 'error' && ep.status_message
                          ? `<div style="color:var(--sebi-red);font-size:11.5px;margin-top:4px;display:flex;align-items:center;gap:5px;">${ico(
                              'warning',
                              'sm'
                            )}<span>${esc(ep.status_message)}</span></div>`
                          : ''
                      }
                    </div>
                    <div class="sebitv-ep-actions">
                      ${actionHtml}
                      ${ep.id ? reportButton('Reportar capítulo', `data-report-episode="${ep.id}"`, true) : ''}
                    </div>
                  </div>
                `;
              })
              .join('')}
          </div>
        `;
      } else {
        seasonsSectionHtml = `${renderDownloadNoticeHtml()}<div id="sebitv-candidate-picker-slot" style="margin-top:16px;"></div>`;
      }

      const relatedMovies = Array.isArray(item.relatedMovies) ? item.relatedMovies : [];
      const relatedMoviesHtml =
        mediaType === 'tv' && relatedMovies.length > 0
          ? renderNetflixRowHtml({ title: 'Películas de esta Saga', items: relatedMovies })
          : '';

      const detailBrandLabel = item.is_anime || item.isAnime ? 'ANIME' : mediaType === 'movie' ? 'PELÍCULA' : 'SERIE';
      const detailMatch = item.matchScore || (item.rating ? Math.min(99, Math.max(82, Math.round(74 + item.rating * 2.4))) : 95);
      const heroBg = backdrop || poster;
      const detailGenres = Array.isArray(item.genres) ? item.genres : [];

      body.innerHTML = `
        <div class="sebitv-nf-detail-hero" style="${heroBg ? `background-image:url('${esc(heroBg)}')` : ''}">
          <div class="sebitv-nf-detail-hero-inner">
            <div class="sebitv-nf-brand-tag"><span class="sebitv-nf-monogram">S</span><span>${detailBrandLabel}</span></div>
            ${
              item.logoUrl
                ? `<img class="sebitv-nf-hero-logo" src="${esc(item.logoUrl)}" alt="${esc(item.title)}" style="max-height:110px;margin-bottom:14px;">`
                : `<h2 class="sebitv-nf-detail-title">${esc(item.title)}</h2>`
            }
            <div class="sebitv-hero-actions">
              ${heroButtonsHtml}
              ${reportButton(mediaType === 'movie' ? 'Reportar película' : item.is_anime ? 'Reportar anime' : 'Reportar serie', 'data-report-item')}
            </div>
          </div>
        </div>
        <div class="sebitv-nf-detail-grid">
          <div>
            <div class="sebitv-nf-hero-meta" style="text-shadow:none;">
              <span class="sebitv-nf-match">${detailMatch}% para ti</span>
              ${item.year ? `<span>${esc(item.year)}</span>` : ''}
              ${item.runtime_minutes || item.runtimeMinutes ? `<span>${item.runtime_minutes || item.runtimeMinutes} min</span>` : ''}
              <span class="sebitv-nf-hd-pill">HD</span>
              ${item.rating ? `<span style="color:#f5c518;display:inline-flex;align-items:center;gap:3px;">${ico('star', 'sm')}${item.rating}</span>` : ''}
            </div>
            <p class="sebitv-nf-detail-synopsis">
              ${esc(item.overview || 'Sin sinopsis en español.')}
            </p>
          </div>
          <div class="sebitv-nf-detail-side">
            ${detailGenres.length > 0 ? `<div><span class="sebitv-nf-detail-side-label">Géneros:</span>${esc(detailGenres.join(', '))}</div>` : ''}
            <div><span class="sebitv-nf-detail-side-label">Perfil de descarga:</span></div>
            <div class="sebitv-rule-pills" style="margin:0;">
              ${renderRulePillsHtml(item.languageRule || '')}
            </div>
            ${seasons.length > 0 ? `<div><span class="sebitv-nf-detail-side-label">Temporadas:</span>${seasons.length}</div>` : ''}
          </div>
        </div>
        ${relatedMoviesHtml}
        ${seasonsSectionHtml}
      `;
      const seasonSel = body.querySelector('#sebitv-nf-season-select');
      if (seasonSel) {
        seasonSel.onchange = () => {
          const sNum = Number(seasonSel.value);
          uiLog('ui.select_season', `Seleccionó Temporada ${sNum} en "${item.title}"`, {
            tmdbId,
            title: item.title,
            seasonNumber: sNum,
          });
          renderItemDetailInModal('tv', tmdbId, sNum, true);
        };
      }
      bindCardClicks(body);
      const reportItem = body.querySelector('[data-report-item]');
      reportItem.onclick = () => openReportDialog({
        target: { itemId: item.id }, title: item.title, label: reportItem.getAttribute('aria-label'),
        view: 'catalog', errorKeys: [`item:${item.id}`, `tmdb:${tmdbId}`],
      });
      body.querySelectorAll('[data-report-episode]').forEach((button) => {
        const epId = Number(button.dataset.reportEpisode);
        const ep = item.episodes.find((episode) => episode.id === epId);
        if (!ep) return;
        button.onclick = () => openReportDialog({
          target: { itemId: item.id, episodeId: ep.id },
          title: `${item.title} · T${ep.season_number} E${ep.episode_number} · ${ep.title}`, label: 'Reportar capítulo',
          view: 'catalog', errorKeys: [`episode:${ep.id}`],
        });
      });

      const dlMovBtn = document.getElementById('sebitv-dl-movie');
      if (dlMovBtn) {
        dlMovBtn.onclick = async () => {
          uiLog('ui.click_download_movie', `Pulsó Descargar Película: "${item.title}"`, { tmdbId, title: item.title });
          dlMovBtn.disabled = true;
          dlMovBtn.innerHTML = `${ico('spinner', 'sm sebitv-spin')}<span>Buscando...</span>`;
          await api('/api/download/movie', { method: 'POST', body: JSON.stringify({ tmdbId }) });
          await renderItemDetailInModal(mediaType, tmdbId, null, true);
        };
      }
      const pickMovBtn = document.getElementById('sebitv-pick-movie-torrent');
      if (pickMovBtn) {
        pickMovBtn.onclick = () => {
          uiLog('ui.open_picker_movie', `Abrió selector manual de torrent: "${item.title}"`, { tmdbId });
          showCandidatePicker('movie', tmdbId, null);
        };
      }
      const playMovBtn = document.getElementById('sebitv-play-movie');
      if (playMovBtn) {
        playMovBtn.onclick = async () => {
          uiLog('ui.click_play_movie', `Pulsó Play en Película: "${item.title}"`, { tmdbId, itemId: item.id });
          playMovBtn.disabled = true;
          playMovBtn.innerHTML = `${ico('spinner', 'sm sebitv-spin')}<span>Abriendo...</span>`;
          await syncBrowserJellyfinToken();
          const res = await api('/api/play-target', {
            method: 'POST',
            body: JSON.stringify({ mediaType: 'movie', itemId: item.id }),
          });
          if (res.jellyfinId) {
            uiLog('ui.play_movie_ok', `Abriendo reproductor Jellyfin para película "${item.title}"`, {
              jellyfinId: res.jellyfinId,
            });
            navigateToJellyfinItem(res.jellyfinId, { autoPlay: true });
          } else {
            uiLog('ui.play_movie_pending', `Película "${item.title}" aún indexándose en Jellyfin`, { itemId: item.id }, 'WARN');
            playMovBtn.disabled = false;
            playMovBtn.innerHTML = `${ico('spinner', 'sm sebitv-spin')}<span>Indexando en Jellyfin (pulsa en 3s)</span>`;
          }
        };
      }
      const pinMovBtn = document.getElementById('sebitv-pin-movie');
      if (pinMovBtn) {
        pinMovBtn.onclick = async () => {
          await api('/api/pin', {
            method: 'POST',
            body: JSON.stringify({ targetType: 'item', id: item.id, pinned: !item.pinned }),
          });
          await renderItemDetailInModal(mediaType, tmdbId, null, true);
        };
      }
      const delMovBtn = document.getElementById('sebitv-del-movie');
      if (delMovBtn) {
        delMovBtn.onclick = async () => {
          delMovBtn.disabled = true;
          await api(`/api/media/movie/${item.id}`, { method: 'DELETE' });
          await renderItemDetailInModal(mediaType, tmdbId, null, true);
        };
      }
      const pauseMovBtn = document.getElementById('sebitv-pause-movie');
      if (pauseMovBtn && item.id) {
        pauseMovBtn.onclick = async () => {
          pauseMovBtn.disabled = true;
          await api('/api/downloads/pause', { method: 'POST', body: JSON.stringify({ kind: 'movie', id: item.id }) });
          setDownloadNotice('Descarga en pausa');
          await renderItemDetailInModal(mediaType, tmdbId, null, true);
        };
      }
      const resumeMovBtn = document.getElementById('sebitv-resume-movie');
      if (resumeMovBtn && item.id) {
        resumeMovBtn.onclick = async () => {
          resumeMovBtn.disabled = true;
          await api('/api/downloads/resume', { method: 'POST', body: JSON.stringify({ kind: 'movie', id: item.id }) });
          setDownloadNotice('Descarga reanudada');
          await renderItemDetailInModal(mediaType, tmdbId, null, true);
        };
      }
      const cancelMovBtn = document.getElementById('sebitv-cancel-movie');
      if (cancelMovBtn && item.id) {
        cancelMovBtn.onclick = async () => {
          cancelMovBtn.disabled = true;
          await api('/api/downloads/cancel', { method: 'POST', body: JSON.stringify({ kind: 'movie', id: item.id }) });
          setDownloadNotice('Descarga cancelada');
          await renderItemDetailInModal(mediaType, tmdbId, null, true);
        };
      }

      const regBtn = document.getElementById('sebitv-reg-series');
      if (regBtn) {
        regBtn.onclick = async () => {
          regBtn.disabled = true;
          regBtn.innerHTML = `${ico('spinner', 'sm sebitv-spin')}<span>Creando ficha...</span>`;
          await api('/api/library/register', { method: 'POST', body: JSON.stringify({ mediaType: 'tv', tmdbId }) });
          await renderItemDetailInModal('tv', tmdbId, state.detailKey.selectedSeason, true);
        };
      }
      const openJfBtn = document.getElementById('sebitv-open-jf-series');
      if (openJfBtn && item.jellyfin_id) {
        openJfBtn.onclick = () => navigateToJellyfinItem(item.jellyfin_id);
      }
      const dlAllBtn = document.getElementById('sebitv-dl-all-series');
      if (dlAllBtn) {
        dlAllBtn.onclick = async () => {
          dlAllBtn.disabled = true;
          dlAllBtn.innerHTML = `${ico('spinner', 'sm sebitv-spin')}<span>Encolando serie...</span>`;
          await api('/api/download/series', {
            method: 'POST',
            body: JSON.stringify({ tmdbId, itemId: item.id || null, includeSpecials: true }),
          });
          await renderItemDetailInModal('tv', tmdbId, state.detailKey.selectedSeason, true);
        };
      }
      const dlOvasBtn = document.getElementById('sebitv-dl-ovas');
      if (dlOvasBtn) {
        dlOvasBtn.onclick = async () => {
          await api('/api/download/season', {
            method: 'POST',
            body: JSON.stringify({ tmdbId, itemId: item.id || null, seasonNumber: 0 }),
          });
          await renderItemDetailInModal('tv', tmdbId, 0, true);
        };
      }
      const pinSeriesBtn = document.getElementById('sebitv-pin-series');
      if (pinSeriesBtn && item.id) {
        pinSeriesBtn.onclick = async () => {
          await api('/api/pin', {
            method: 'POST',
            body: JSON.stringify({ targetType: 'item', id: item.id, pinned: !item.pinned }),
          });
          await renderItemDetailInModal('tv', tmdbId, state.detailKey.selectedSeason, true);
        };
      }

      body.querySelectorAll('[data-season-tab]').forEach((tab) => {
        tab.onclick = () => {
          const sNum = Number(tab.getAttribute('data-season-tab'));
          uiLog('ui.select_season', `Seleccionó Temporada ${sNum} en "${item.title}"`, {
            tmdbId,
            title: item.title,
            seasonNumber: sNum,
          });
          renderItemDetailInModal('tv', tmdbId, sNum, true);
        };
      });

      const dlCurSeasonBtn = document.getElementById('sebitv-dl-cur-season');
      if (dlCurSeasonBtn) {
        dlCurSeasonBtn.onclick = async () => {
          uiLog('ui.click_download_season', `Pulsó Descargar Temporada ${state.detailKey.selectedSeason} de "${item.title}"`, {
            tmdbId,
            title: item.title,
            seasonNumber: state.detailKey.selectedSeason,
          });
          dlCurSeasonBtn.disabled = true;
          dlCurSeasonBtn.innerHTML = `${ico('spinner', 'sm sebitv-spin')}<span>Encolando temporada...</span>`;
          await api('/api/download/season', {
            method: 'POST',
            body: JSON.stringify({
              tmdbId,
              itemId: item.id || null,
              seasonNumber: state.detailKey.selectedSeason,
            }),
          });
          await renderItemDetailInModal('tv', tmdbId, state.detailKey.selectedSeason, true);
        };
      }

      const pinCurSeasonBtn = document.getElementById('sebitv-pin-cur-season');
      if (pinCurSeasonBtn && item.id) {
        const curS = seasons.find(
          (s) => Number(s.season_number ?? s.seasonNumber) === Number(state.detailKey.selectedSeason)
        );
        pinCurSeasonBtn.onclick = async () => {
          await api('/api/pin', {
            method: 'POST',
            body: JSON.stringify({
              targetType: 'season',
              id: item.id,
              seasonNumber: state.detailKey.selectedSeason,
              pinned: !curS?.pinned,
            }),
          });
          await renderItemDetailInModal('tv', tmdbId, state.detailKey.selectedSeason, true);
        };
      }

      body.querySelectorAll('[data-ep-dl="1"]').forEach((btn) => {
        btn.onclick = async () => {
          btn.disabled = true;
          btn.innerHTML = `${ico('spinner', 'sm sebitv-spin')}<span>Buscando...</span>`;
          const episodeId = btn.getAttribute('data-epid') ? Number(btn.getAttribute('data-epid')) : null;
          const seasonNumber = Number(btn.getAttribute('data-s'));
          const episodeNumber = Number(btn.getAttribute('data-e'));
          uiLog(
            'ui.click_download_episode',
            `Pulsó Descargar en "${item.title}" Temporada ${seasonNumber} Capítulo ${episodeNumber}`,
            {
              tmdbId,
              title: item.title,
              seasonNumber,
              episodeNumber,
              episodeId,
            }
          );
          try {
            await api('/api/download/episode', {
              method: 'POST',
              body: JSON.stringify({ episodeId, tmdbId, seasonNumber, episodeNumber }),
            });
          } catch {
            // El estado del episodio o log ya refleja cualquier error
          }
          await renderItemDetailInModal('tv', tmdbId, state.detailKey.selectedSeason, true);
        };
      });

      body.querySelectorAll('[data-ep-pick]').forEach((btn) => {
        btn.onclick = () => {
          const rawEpId = btn.getAttribute('data-ep-pick');
          const epId = rawEpId ? Number(rawEpId) : null;
          const sNum = Number(btn.getAttribute('data-s'));
          const eNum = Number(btn.getAttribute('data-e'));
          uiLog('ui.open_picker_episode', `Abrió selector manual de torrent en "${item.title}"`, {
            tmdbId,
            episodeId: epId,
            seasonNumber: sNum,
            episodeNumber: eNum,
          });
          showCandidatePicker('episode', tmdbId, epId, sNum, eNum);
        };
      });

      body.querySelectorAll('[data-ep-play="1"]').forEach((btn) => {
        btn.onclick = async () => {
          btn.disabled = true;
          btn.innerHTML = `${ico('spinner', 'sm sebitv-spin')}<span>Abriendo...</span>`;
          await syncBrowserJellyfinToken();
          const epId = Number(btn.getAttribute('data-epid'));
          uiLog('ui.click_play_episode', `Pulsó Play en capítulo #${epId} de "${item.title}"`, {
            tmdbId,
            title: item.title,
            itemId: item.id,
            episodeId: epId,
          });
          const res = await api('/api/play-target', {
            method: 'POST',
            body: JSON.stringify({ mediaType: 'tv', itemId: item.id, episodeId: epId }),
          });
          if (res.jellyfinId) {
            uiLog('ui.play_episode_ok', `Abriendo reproductor Jellyfin para capítulo #${epId} ("${item.title}")`, {
              episodeId: epId,
              jellyfinId: res.jellyfinId,
            });
            navigateToJellyfinItem(res.jellyfinId, { autoPlay: true });
          } else if (res.seriesJellyfinId) {
            uiLog('ui.play_episode_fallback_series', `Capítulo #${epId} aún sin ID directo; abriendo ficha de serie`, {
              episodeId: epId,
              seriesJellyfinId: res.seriesJellyfinId,
            }, 'WARN');
            navigateToJellyfinItem(res.seriesJellyfinId, { autoPlay: false });
          } else {
            uiLog('ui.play_episode_pending', `Jellyfin aún está indexando el archivo del capítulo #${epId}`, {
              episodeId: epId,
              itemId: item.id,
            }, 'WARN');
            btn.disabled = false;
            btn.innerHTML = `${ico('spinner', 'sm sebitv-spin')}<span>Indexando (pulsa en 3s)</span>`;
          }
        };
      });

      body.querySelectorAll('[data-ep-pin]').forEach((btn) => {
        btn.onclick = async () => {
          const epId = Number(btn.getAttribute('data-ep-pin'));
          const isPinned = btn.getAttribute('data-pinned') === '1';
          await api('/api/pin', {
            method: 'POST',
            body: JSON.stringify({ targetType: 'episode', id: epId, pinned: !isPinned }),
          });
          await renderItemDetailInModal('tv', tmdbId, state.detailKey.selectedSeason, true);
        };
      });

      body.querySelectorAll('[data-ep-del]').forEach((btn) => {
        btn.onclick = async () => {
          btn.disabled = true;
          const epId = Number(btn.getAttribute('data-ep-del'));
          await api(`/api/media/episode/${epId}`, { method: 'DELETE' });
          await renderItemDetailInModal('tv', tmdbId, state.detailKey.selectedSeason, true);
        };
      });

      const seriesPauseAllBtn = document.getElementById('sebitv-series-pause-all');
      if (seriesPauseAllBtn && item.id) {
        seriesPauseAllBtn.onclick = async () => {
          seriesPauseAllBtn.disabled = true;
          await api('/api/downloads/pause', {
            method: 'POST',
            body: JSON.stringify({ all: true, itemId: item.id }),
          });
          setDownloadNotice('Descargas en pausa');
          await renderItemDetailInModal('tv', tmdbId, state.detailKey.selectedSeason, true);
        };
      }
      const seriesResumeAllBtn = document.getElementById('sebitv-series-resume-all');
      if (seriesResumeAllBtn && item.id) {
        seriesResumeAllBtn.onclick = async () => {
          seriesResumeAllBtn.disabled = true;
          await api('/api/downloads/resume', {
            method: 'POST',
            body: JSON.stringify({ all: true, itemId: item.id }),
          });
          setDownloadNotice('Descargas reanudadas');
          await renderItemDetailInModal('tv', tmdbId, state.detailKey.selectedSeason, true);
        };
      }
      const seriesCancelAllBtn = document.getElementById('sebitv-series-cancel-all');
      if (seriesCancelAllBtn && item.id) {
        seriesCancelAllBtn.onclick = async () => {
          seriesCancelAllBtn.disabled = true;
          await api('/api/downloads/cancel', {
            method: 'POST',
            body: JSON.stringify({ all: true, itemId: item.id }),
          });
          setDownloadNotice('Descargas canceladas');
          await renderItemDetailInModal('tv', tmdbId, state.detailKey.selectedSeason, true);
        };
      }

      body.querySelectorAll('[data-ep-pause]').forEach((btn) => {
        btn.onclick = async () => {
          btn.disabled = true;
          const epId = Number(btn.getAttribute('data-ep-pause'));
          await api('/api/downloads/pause', {
            method: 'POST',
            body: JSON.stringify({ kind: 'episode', id: epId }),
          });
          await renderItemDetailInModal('tv', tmdbId, state.detailKey.selectedSeason, true);
        };
      });

      body.querySelectorAll('[data-ep-resume]').forEach((btn) => {
        btn.onclick = async () => {
          btn.disabled = true;
          const epId = Number(btn.getAttribute('data-ep-resume'));
          await api('/api/downloads/resume', {
            method: 'POST',
            body: JSON.stringify({ kind: 'episode', id: epId }),
          });
          await renderItemDetailInModal('tv', tmdbId, state.detailKey.selectedSeason, true);
        };
      });

      body.querySelectorAll('[data-ep-cancel]').forEach((btn) => {
        btn.onclick = async () => {
          btn.disabled = true;
          const epId = Number(btn.getAttribute('data-ep-cancel'));
          await api('/api/downloads/cancel', {
            method: 'POST',
            body: JSON.stringify({ kind: 'episode', id: epId }),
          });
          setDownloadNotice('Descarga cancelada');
          await renderItemDetailInModal('tv', tmdbId, state.detailKey.selectedSeason, true);
        };
      });
    } catch (err) {
      body.innerHTML = `<p style="color:var(--sebi-red)">Error cargando detalles: ${esc(err.message)}</p>`;
    }
  }

  function formatBytesHuman(bytes = 0, fallbackStr = '') {
    if (fallbackStr && String(fallbackStr).trim()) return String(fallbackStr).trim();
    if (!bytes || bytes <= 0) return '';
    if (bytes >= 1024 ** 3) return `${(bytes / 1024 ** 3).toFixed(2)} GB`;
    if (bytes >= 1024 ** 2) return `${Math.round(bytes / 1024 ** 2)} MB`;
    return `${Math.round(bytes / 1024)} KB`;
  }

  function cleanCandidateLabels(c) {
    if (c.displayTitle) {
      return { displayTitle: c.displayTitle, subFileTitle: c.subFileTitle || '' };
    }
    const stripped = String(c.title || '').replace(/^Torrentio[^—]*—\s*/i, '').trim();
    const parts = stripped
      .split(/\s*\|\s*/)
      .map((s) => s.trim())
      .filter((s) => s && !/^(?:👤|💾|⚙️)/.test(s));
    return {
      displayTitle: parts[0] || stripped,
      subFileTitle: parts.length > 1 && parts[1] !== parts[0] ? parts[1] : '',
    };
  }

  function cleanTrackerLabel(source = '') {
    return String(source || 'DHT').replace(/^imdb:/i, '').replace(/^knaben:/i, 'Knaben · ');
  }

  async function showCandidatePicker(kind, tmdbId, episodeId, seasonNumber = null, episodeNumber = null) {
    const slot = document.getElementById('sebitv-candidate-picker-slot');
    if (!slot) return;
    slot.innerHTML = `
      <div class="sebitv-lupa-panel" style="padding:18px;display:flex;align-items:center;gap:12px;">
        <span style="color:var(--sebi-accent);display:flex;">${ico('spinner', 'lg sebitv-spin')}</span>
        <div>
          <div style="font-weight:600;font-size:14px;">Explorando versiones en todos los idiomas y calidades...</div>
          <div style="color:var(--sebi-muted);font-size:12px;">Consultando indexadores simultáneamente (4K, 1080p, 720p, Castellano, Japonés, VOSE, Multi-Audio)</div>
        </div>
      </div>
    `;
    slot.scrollIntoView({ behavior: 'smooth', block: 'nearest' });

    try {
      const endpoint =
        kind === 'movie'
          ? `/api/candidates/movie/${tmdbId}?allLanguages=1`
          : episodeId
          ? `/api/candidates/episode/${episodeId}?allLanguages=1`
          : `/api/candidates/episode/by-coords?tmdbId=${tmdbId}&season=${seasonNumber}&episode=${episodeNumber}&allLanguages=1`;
      const resp = await api(endpoint);
      const candidates = resp.candidates;
      const resolvedEpId = episodeId || resp.episodeId || null;
      if (!candidates || candidates.length === 0) {
        slot.innerHTML = `<div class="sebitv-native-banner" style="border-left-color:var(--sebi-red)">No se encontraron torrents con semillas activas en ningún idioma para este título.</div>`;
        return;
      }

      const langFilters = [
        { id: 'all', label: 'Todos' },
        { id: 'Castellano', label: 'Castellano' },
        { id: 'Latino', label: 'Latino' },
        { id: 'Japonés', label: 'Japonés' },
        { id: 'Inglés', label: 'Inglés' },
        { id: 'Sub Español', label: 'Sub Español' },
        { id: 'MultiSub', label: 'MultiSub' },
        { id: 'Multi-Audio', label: 'Multi-Audio' },
      ];

      const qualityFilters = [
        { id: 'all', label: 'Todas' },
        { id: '4K', label: '4K UHD' },
        { id: '1080p', label: '1080p' },
        { id: '720p', label: '720p' },
        { id: 'SD', label: 'SD' },
      ];

      const resRank = { '4K': 4, '1080p': 3, '720p': 2, SD: 1 };
      const lupaState = {
        lang: 'all',
        quality: 'all',
        sortBy: 'score',
        query: '',
      };

      const matchesLang = (c, langId) =>
        langId === 'all' ||
        (c.languageBadges || []).some((b) => b.toLowerCase().includes(langId.toLowerCase()));

      const matchesQuality = (c, qId) =>
        qId === 'all' || String(c.resolution || 'SD').toUpperCase() === qId.toUpperCase();

      const matchesQuery = (c, qText) => {
        if (!qText) return true;
        const hay = `${c.title || ''} ${(c.codecTags || []).join(' ')} ${(c.languageBadges || []).join(' ')} ${
          c.source || ''
        }`.toLowerCase();
        return qText
          .toLowerCase()
          .split(/\s+/)
          .filter(Boolean)
          .every((tok) => hay.includes(tok));
      };

      slot.innerHTML = `
        <div class="sebitv-lupa-panel">
          <div class="sebitv-lupa-header">
            <div>
              <div class="sebitv-lupa-title">
                ${ico('search')}
                <span>Explorador de Versiones</span>
                <span class="sebitv-lupa-counter" id="sebitv-lupa-counter"></span>
              </div>
              <div class="sebitv-lupa-subtitle">
                Filtra por resolución o idioma y ordena por disponibilidad (semillas) o tamaño antes de descargar.
              </div>
            </div>
            <div style="display:flex;align-items:center;gap:8px;">
              <button class="sebitv-pill-btn secondary" id="sebitv-reset-lupa" style="display:none;height:32px;padding:0 10px;font-size:12px;">
                ${ico('refresh', 'sm')}<span>Limpiar filtros</span>
              </button>
              <button class="sebitv-pill-btn secondary" id="sebitv-close-lupa" style="height:32px;padding:0 10px;font-size:12px;">
                ${ico('close', 'sm')}<span>Cerrar</span>
              </button>
            </div>
          </div>

          <div class="sebitv-lupa-toolbar">
            <div class="sebitv-lupa-search-row">
              <div class="sebitv-lupa-sort-wrap">
                <label for="sebitv-lupa-sort">Ordenar por</label>
                <select id="sebitv-lupa-sort" class="sebitv-select sebitv-lupa-sort-select">
                  <option value="score">Recomendado (Equilibrio ideal)</option>
                  <option value="seeders_desc">Más semillas (Descarga más rápida)</option>
                  <option value="res_desc">Mayor resolución (4K a SD)</option>
                  <option value="size_asc">Menor tamaño (Más ligero)</option>
                  <option value="size_desc">Mayor tamaño (Máximo bitrate)</option>
                </select>
              </div>
              <div class="sebitv-lupa-query-wrap">
                <label for="sebitv-lupa-query">Filtro rápido</label>
                <input type="search" id="sebitv-lupa-query" class="sebitv-lupa-query-input" placeholder="Buscar códec (HEVC, x265, AV1, HDR), grupo o indexador...">
              </div>
            </div>

            <div class="sebitv-lupa-filter-group">
              <span class="sebitv-lupa-filter-label">Calidad</span>
              <div class="sebitv-lupa-pills" id="sebitv-lupa-quality-pills"></div>
            </div>

            <div class="sebitv-lupa-filter-group">
              <span class="sebitv-lupa-filter-label">Idioma</span>
              <div class="sebitv-lupa-pills" id="sebitv-lupa-lang-pills"></div>
            </div>
          </div>

          <div class="sebitv-lupa-list" id="sebitv-lupa-list"></div>
        </div>
      `;

      const counterEl = slot.querySelector('#sebitv-lupa-counter');
      const resetBtn = slot.querySelector('#sebitv-reset-lupa');
      const closeBtn = slot.querySelector('#sebitv-close-lupa');
      const sortEl = slot.querySelector('#sebitv-lupa-sort');
      const queryEl = slot.querySelector('#sebitv-lupa-query');
      const qualityPillsEl = slot.querySelector('#sebitv-lupa-quality-pills');
      const langPillsEl = slot.querySelector('#sebitv-lupa-lang-pills');
      const listEl = slot.querySelector('#sebitv-lupa-list');

      const updateResults = () => {
        const qualityPool = candidates.filter(
          (c) => matchesLang(c, lupaState.lang) && matchesQuery(c, lupaState.query)
        );
        const langPool = candidates.filter(
          (c) => matchesQuality(c, lupaState.quality) && matchesQuery(c, lupaState.query)
        );

        qualityPillsEl.innerHTML = qualityFilters
          .map((qf) => {
            const count = qf.id === 'all' ? qualityPool.length : qualityPool.filter((c) => matchesQuality(c, qf.id)).length;
            const active = lupaState.quality === qf.id;
            const emptyCls = count === 0 && !active ? 'is-empty' : '';
            return `<button type="button" class="sebitv-filter-chip ${active ? 'active' : ''} ${emptyCls}" data-q-filter="${esc(
              qf.id
            )}"><span>${esc(qf.label)}</span><span class="sebitv-chip-num">${count}</span></button>`;
          })
          .join('');

        langPillsEl.innerHTML = langFilters
          .map((lf) => {
            const count = lf.id === 'all' ? langPool.length : langPool.filter((c) => matchesLang(c, lf.id)).length;
            if (lf.id === 'Multi-Audio' && count === 0 && lupaState.lang !== lf.id) return '';
            const active = lupaState.lang === lf.id;
            const emptyCls = count === 0 && !active ? 'is-empty' : '';
            return `<button type="button" class="sebitv-filter-chip ${active ? 'active' : ''} ${emptyCls}" data-l-filter="${esc(
              lf.id
            )}"><span>${esc(lf.label)}</span><span class="sebitv-chip-num">${count}</span></button>`;
          })
          .join('');

        const filtered = candidates.filter(
          (c) =>
            matchesLang(c, lupaState.lang) &&
            matchesQuality(c, lupaState.quality) &&
            matchesQuery(c, lupaState.query)
        );

        const sorted = [...filtered].sort((a, b) => {
          if (lupaState.sortBy === 'seeders_desc') return (b.seeders || 0) - (a.seeders || 0) || b.score - a.score;
          if (lupaState.sortBy === 'res_desc') {
            const rDiff = (resRank[b.resolution] || 1) - (resRank[a.resolution] || 1);
            return rDiff !== 0 ? rDiff : (b.seeders || 0) - (a.seeders || 0);
          }
          if (lupaState.sortBy === 'size_asc') {
            const sa = a.sizeBytes > 0 ? a.sizeBytes : Number.MAX_SAFE_INTEGER;
            const sb = b.sizeBytes > 0 ? b.sizeBytes : Number.MAX_SAFE_INTEGER;
            return sa - sb || (b.seeders || 0) - (a.seeders || 0);
          }
          if (lupaState.sortBy === 'size_desc') {
            return (b.sizeBytes || 0) - (a.sizeBytes || 0) || (b.seeders || 0) - (a.seeders || 0);
          }
          return b.score - a.score;
        });

        const hasActiveFilter =
          lupaState.lang !== 'all' || lupaState.quality !== 'all' || Boolean(lupaState.query.trim());
        resetBtn.style.display = hasActiveFilter ? 'inline-flex' : 'none';
        counterEl.textContent = `${sorted.length} de ${candidates.length} opciones`;

        if (sorted.length === 0) {
          listEl.innerHTML = `
            <div class="sebitv-lupa-empty">
              <div style="margin-bottom:6px;color:var(--sebi-muted);">${ico('search', 'lg')}</div>
              <div style="font-weight:600;color:var(--sebi-text);margin-bottom:4px;">Ninguna versión coincide con estos filtros</div>
              <div>Prueba cambiando la calidad, eligiendo "Todos" en idioma o limpiando la búsqueda.</div>
            </div>
          `;
        } else {
          listEl.innerHTML = sorted
            .slice(0, 80)
            .map((c, idx) => {
              const origIdx = candidates.indexOf(c);
              const { displayTitle, subFileTitle } = cleanCandidateLabels(c);
              const res = String(c.resolution || 'SD');
              const resCls =
                res === '4K' ? 'res-4k' : res === '1080p' ? 'res-1080p' : res === '720p' ? 'res-720p' : 'res-sd';
              const seeds = Number(c.seeders || 0);
              const seedCls = seeds >= 20 ? 'seeds-high' : seeds >= 5 ? 'seeds-mid' : 'seeds-low';
              const seedDotCls = seeds >= 20 ? 'ok' : seeds >= 5 ? 'warn' : 'err';
              const sizeLabel = formatBytesHuman(c.sizeBytes, c.sizeStr);
              const trackerLabel = cleanTrackerLabel(c.source);
              const isTopPick = lupaState.sortBy === 'score' && idx === 0 && !hasActiveFilter;

              return `
                <div class="sebitv-lupa-card ${isTopPick ? 'is-top' : ''}">
                  <div class="sebitv-res-badge ${resCls}">
                    <span class="sebitv-res-main">${esc(res)}</span>
                    <span class="sebitv-res-sub">${
                      res === '4K' ? 'UHD' : res === '1080p' ? 'Full HD' : res === '720p' ? 'HD' : 'Estándar'
                    }</span>
                  </div>

                  <div class="sebitv-lupa-card-body">
                    <div class="sebitv-lupa-card-title" title="${esc(c.title)}">
                      ${isTopPick ? `<span class="sebitv-top-tag">${ico('star', 'sm')}<span>Recomendada</span></span>` : ''}
                      <span>${esc(displayTitle)}</span>
                    </div>
                    ${
                      subFileTitle
                        ? `<div class="sebitv-lupa-subfile" title="${esc(subFileTitle)}">${ico('file', 'sm')}<span>${esc(subFileTitle)}</span></div>`
                        : ''
                    }
                    <div class="sebitv-lupa-badges-row">
                      ${(c.languageBadges || [])
                        .map((b) => {
                          const isCast = b.includes('Castellano');
                          return `<span class="sebitv-lang-chip ${isCast ? 'is-castellano' : ''}">${esc(formatBadgeLabel(b))}</span>`;
                        })
                        .join('')}
                      ${(c.codecTags || [])
                        .map(
                          (tag) =>
                            `<span class="sebitv-tech-chip ${tag === 'BDRemux' ? 'is-heavy' : ''}">${esc(tag)}</span>`
                        )
                        .join('')}
                    </div>
                    <div class="sebitv-lupa-meta-row">
                      <span class="sebitv-meta-pill ${seedCls}">
                        <span class="sebitv-dot ${seedDotCls}"></span>
                        <span>${seeds} ${seeds === 1 ? 'semilla' : 'semillas'}</span>
                      </span>
                      ${sizeLabel ? `<span class="sebitv-meta-pill">${ico('storage', 'sm')}<span>${esc(sizeLabel)}</span></span>` : ''}
                      <span class="sebitv-meta-pill">${ico('layers', 'sm')}<span>${esc(trackerLabel)}</span></span>
                      ${
                        c.isPack
                          ? `<span class="sebitv-meta-pill is-pack">Pack selectivo</span>`
                          : ''
                      }
                    </div>
                  </div>

                  <div class="sebitv-lupa-card-action">
                    <button class="sebitv-pill-btn" data-pick-idx="${origIdx}">${ico('download', 'sm')}<span>Descargar</span></button>
                  </div>
                </div>
              `;
            })
            .join('');
        }

        qualityPillsEl.querySelectorAll('[data-q-filter]').forEach((btn) => {
          btn.onclick = () => {
            const clicked = btn.getAttribute('data-q-filter');
            lupaState.quality = lupaState.quality === clicked && clicked !== 'all' ? 'all' : clicked;
            updateResults();
          };
        });

        langPillsEl.querySelectorAll('[data-l-filter]').forEach((btn) => {
          btn.onclick = () => {
            const clicked = btn.getAttribute('data-l-filter');
            lupaState.lang = lupaState.lang === clicked && clicked !== 'all' ? 'all' : clicked;
            updateResults();
          };
        });

        listEl.querySelectorAll('[data-pick-idx]').forEach((b) => {
          b.onclick = async () => {
            const chosen = candidates[Number(b.getAttribute('data-pick-idx'))];
            uiLog('ui.lupa_select_candidate', `Eligió manualmente desde Lupa: "${chosen.displayTitle || chosen.title}"`, {
              kind,
              tmdbId,
              episodeId,
              resolution: chosen.resolution,
              languages: chosen.languageBadges,
              source: chosen.source,
            });
            b.disabled = true;
            b.innerHTML = `${ico('spinner', 'sm sebitv-spin')}<span>Añadiendo...</span>`;
            if (kind === 'movie') {
              await api('/api/download/movie', {
                method: 'POST',
                body: JSON.stringify({ tmdbId, candidate: chosen }),
              });
              await renderItemDetailInModal('movie', tmdbId, null, true);
            } else {
              await api('/api/download/episode', {
                method: 'POST',
                body: JSON.stringify({
                  episodeId: resolvedEpId,
                  tmdbId,
                  seasonNumber,
                  episodeNumber,
                  candidate: chosen,
                }),
              });
              await renderItemDetailInModal('tv', tmdbId, state.detailKey?.selectedSeason, true);
            }
          };
        });
      };

      closeBtn.onclick = () => {
        slot.innerHTML = '';
      };
      resetBtn.onclick = () => {
        lupaState.lang = 'all';
        lupaState.quality = 'all';
        lupaState.sortBy = 'score';
        lupaState.query = '';
        sortEl.value = 'score';
        queryEl.value = '';
        updateResults();
      };
      sortEl.onchange = () => {
        lupaState.sortBy = sortEl.value;
        updateResults();
      };
      queryEl.oninput = () => {
        lupaState.query = queryEl.value;
        updateResults();
      };

      updateResults();
    } catch (err) {
      slot.innerHTML = `<div class="sebitv-native-banner" style="color:var(--sebi-red)">${esc(err.message)}</div>`;
    }
  }

  /* =========================================================================
     4. Vistas de Descargas Activas, Preferencias (en Ajustes) y Vincular App (en Cuenta)
     ========================================================================= */
  async function renderDownloadsInModal(targetEl = null) {
    const body = targetEl || document.getElementById('sebitv-nf-downloads-active') || document.getElementById('sebitv-modal-body');
    if (!body) return;
    try {
      const { active } = await api('/api/downloads/active');
      if (!active || active.length === 0) {
        body.innerHTML = `
          ${renderDownloadNoticeHtml()}
          <div style="text-align:center;padding:42px 20px;color:var(--sebi-muted);">
            <div style="margin-bottom:8px;opacity:0.5;">${ico('download', 'lg')}</div>
            <div>No hay ninguna descarga en curso en este momento.</div>
          </div>
        `;
        return;
      }

      const canPauseCount = active.filter((d) =>
        ['downloading', 'searching', 'queued'].includes(d.status)
      ).length;
      const pausedCount = active.filter((d) => d.status === 'paused').length;

      body.innerHTML = `
        <div style="display:flex;align-items:center;justify-content:space-between;flex-wrap:wrap;gap:10px;margin:14px 0 12px;">
          <div class="sebitv-section-title" style="margin:0;">${ico('download')}<span>Descargas en Curso (${active.length})</span></div>
          <div style="display:flex;gap:8px;flex-wrap:wrap;">
            ${
              canPauseCount > 0
                ? `<button class="sebitv-pill-btn secondary" id="sebitv-dl-pause-all">${ico('pause', 'sm')}<span>Pausar todas</span></button>`
                : ''
            }
            ${
              pausedCount > 0
                ? `<button class="sebitv-pill-btn" id="sebitv-dl-resume-all">${ico('play', 'sm')}<span>Reanudar todas</span></button>`
                : ''
            }
            <button class="sebitv-pill-btn danger" id="sebitv-dl-cancel-all">${ico('close', 'sm')}<span>Cancelar todas</span></button>
          </div>
        </div>
        ${renderDownloadNoticeHtml()}
        ${active
          .map((d) => {
            const isPaused = d.status === 'paused';
            const isQueued = d.status === 'queued';
            return `
          <div class="sebitv-episode-row" style="cursor:pointer" data-dl-open="${esc(
            d.kind === 'movie' ? 'movie' : 'tv'
          )}" data-tmdb="${esc(d.tmdbId || '')}">
            <div class="sebitv-ep-info">
              <div class="sebitv-ep-title">${esc(d.title)}</div>
              <div class="sebitv-ep-desc">${esc(d.subtitle || '')} — ${esc(d.statusMessage || d.status)}</div>
            </div>
            <div class="sebitv-ep-actions">
              <div class="sebitv-progress-box ${isPaused ? 'is-paused' : isQueued ? 'is-queued' : ''}">
                <div style="font-size:12px;font-weight:600;display:flex;align-items:center;gap:6px;">
                  ${
                    isPaused
                      ? ico('pause', 'sm')
                      : isQueued
                        ? ico('clock', 'sm')
                        : ico('spinner', 'sm sebitv-spin')
                  }
                  <span>${Math.round(d.progress || 0)}% ${
                    isPaused || isQueued ? '' : formatSpeed(d.downloadSpeed)
                  }</span>
                </div>
                <div class="sebitv-progress-bar-bg">
                  <div class="sebitv-progress-bar-fill ${isPaused ? 'is-paused' : ''}" style="width:${Math.min(
                    100,
                    isQueued ? 0 : d.progress || (isPaused ? 0 : 5)
                  )}%"></div>
                </div>
              </div>
              ${
                isPaused
                  ? `<button class="sebitv-pill-btn icon-only secondary" data-dl-row-resume="1" data-kind="${esc(d.kind)}" data-id="${d.id}" title="Reanudar descarga">${ico('play', 'sm')}</button>`
                  : d.status !== 'processing'
                    ? `<button class="sebitv-pill-btn icon-only secondary" data-dl-row-pause="1" data-kind="${esc(d.kind)}" data-id="${d.id}" title="Pausar descarga">${ico('pause', 'sm')}</button>`
                    : ''
              }
              <button class="sebitv-pill-btn icon-only danger" data-dl-row-cancel="1" data-kind="${esc(d.kind)}" data-id="${d.id}" title="Cancelar descarga">${ico('close', 'sm')}</button>
              ${reportButton(d.kind === 'episode' ? 'Reportar capítulo' : 'Reportar película',
                `data-report-download="${d.kind}:${d.id}"`, true)}
            </div>
          </div>
        `;
          })
          .join('')}
      `;

      const pauseAllBtn = document.getElementById('sebitv-dl-pause-all');
      body.querySelectorAll('[data-report-download]').forEach((button) => {
        const download = active.find((entry) => `${entry.kind}:${entry.id}` === button.dataset.reportDownload);
        if (!download) return;
        const isEpisode = download.kind === 'episode';
        button.onclick = (event) => {
          event.stopPropagation();
          openReportDialog({
            target: { itemId: download.itemId, episodeId: isEpisode ? download.id : null },
            title: download.title, label: button.getAttribute('aria-label'), view: 'downloads',
            errorKeys: isEpisode ? [`episode:${download.id}`] : [`item:${download.id}`, `tmdb:${download.tmdbId}`],
          });
        };
      });
      if (pauseAllBtn) {
        pauseAllBtn.onclick = async () => {
          pauseAllBtn.disabled = true;
          await api('/api/downloads/pause', { method: 'POST', body: JSON.stringify({ all: true }) });
          setDownloadNotice('Descargas en pausa');
          await backgroundPoll();
        };
      }
      const resumeAllBtn = document.getElementById('sebitv-dl-resume-all');
      if (resumeAllBtn) {
        resumeAllBtn.onclick = async () => {
          resumeAllBtn.disabled = true;
          await api('/api/downloads/resume', { method: 'POST', body: JSON.stringify({ all: true }) });
          setDownloadNotice('Descargas reanudadas');
          await backgroundPoll();
        };
      }
      const cancelAllBtn = document.getElementById('sebitv-dl-cancel-all');
      if (cancelAllBtn) {
        cancelAllBtn.onclick = async () => {
          cancelAllBtn.disabled = true;
          await api('/api/downloads/cancel', { method: 'POST', body: JSON.stringify({ all: true }) });
          setDownloadNotice('Descargas canceladas');
          await backgroundPoll();
        };
      }

      body.querySelectorAll('[data-dl-row-pause="1"]').forEach((btn) => {
        btn.onclick = async (ev) => {
          ev.stopPropagation();
          btn.disabled = true;
          await api('/api/downloads/pause', {
            method: 'POST',
            body: JSON.stringify({ kind: btn.getAttribute('data-kind'), id: Number(btn.getAttribute('data-id')) }),
          });
          await backgroundPoll();
        };
      });
      body.querySelectorAll('[data-dl-row-resume="1"]').forEach((btn) => {
        btn.onclick = async (ev) => {
          ev.stopPropagation();
          btn.disabled = true;
          await api('/api/downloads/resume', {
            method: 'POST',
            body: JSON.stringify({ kind: btn.getAttribute('data-kind'), id: Number(btn.getAttribute('data-id')) }),
          });
          await backgroundPoll();
        };
      });
      body.querySelectorAll('[data-dl-row-cancel="1"]').forEach((btn) => {
        btn.onclick = async (ev) => {
          ev.stopPropagation();
          btn.disabled = true;
          await api('/api/downloads/cancel', {
            method: 'POST',
            body: JSON.stringify({ kind: btn.getAttribute('data-kind'), id: Number(btn.getAttribute('data-id')) }),
          });
          setDownloadNotice('Descarga cancelada');
          await backgroundPoll();
        };
      });

      body.querySelectorAll('[data-dl-open]').forEach((row) => {
        row.onclick = () => {
          const tmdbId = Number(row.getAttribute('data-tmdb'));
          const kind = row.getAttribute('data-dl-open');
          if (tmdbId) openTitleModal(kind, tmdbId, null);
        };
      });
    } catch (err) {
      body.innerHTML = `<p style="color:var(--sebi-red)">${esc(err.message)}</p>`;
    }
  }

  async function renderPreferencesInModal(targetEl = null) {
    const body = targetEl || document.getElementById('sebitv-embedded-preferences') || document.getElementById('sebitv-modal-body');
    if (!body) return;

    const audioOpts = [
      { v: 'ja', l: 'Japonés (Audio Original Anime)' },
      { v: 'es-ES', l: 'Español de España (Castellano)' },
      { v: 'es-419', l: 'Español Latino' },
      { v: 'en', l: 'Inglés (Versión Original)' },
      { v: 'any', l: 'Cualquier idioma disponible' },
      { v: 'none', l: 'Ninguno (No aceptar otro)' },
    ];

    const subOpts = [
      { v: 'off', l: 'Desactivados (Sin subtítulos)' },
      { v: 'es-ES', l: 'Español de España (Castellano)' },
      { v: 'es-419', l: 'Español Latino' },
      { v: 'en', l: 'Inglés' },
      { v: 'any', l: 'Cualquiera / Opcional' },
      { v: 'none', l: 'Ninguno (No aceptar otro)' },
    ];

    const qualityOpts = [
      { v: 'best', l: 'Mejor resolución posible (4K UHD > 1080p > 720p)' },
      { v: '4k', l: '4K UHD (2160p)' },
      { v: '1080p', l: '1080p Full HD (Recomendado: calidad / espacio)' },
      { v: '720p', l: '720p HD (Ligero y rápido, ahorra espacio)' },
      { v: 'sd', l: 'SD / 480p (Mínimo espacio en disco)' },
    ];

    const buildSelect = (id, list, currentVal, disallowNone = false, disabled = false) => `
      <select class="sebitv-select" id="${id}" ${disabled ? 'disabled' : ''}>
        ${list
          .filter((o) => !(disallowNone && o.v === 'none'))
          .map((o) => `<option value="${esc(o.v)}" ${o.v === currentVal ? 'selected' : ''}>${esc(o.l)}</option>`)
          .join('')}
      </select>
    `;

    try {
      const [{ preferences, uiThemeOptions, subtitleAppearanceOptions, sebiMejoraOptions }, smApi] = await Promise.all([
        api('/api/preferences'),
        loadSebiMejora(),
      ]);
      const themeList = uiThemeOptions?.themes || Object.values(UI_THEME_REGISTRY);
      const currentTheme = normalizeClientUiTheme(preferences?.uiTheme || state.uiTheme);
      if (currentTheme !== state.uiTheme) {
        applyUiTheme(currentTheme, { persist: false });
      }
      const themeSwitcherHtml = `
        <section class="sebitv-theme-card-section" id="sebitv-theme-switcher" aria-labelledby="sebitv-theme-heading">
          <div class="sebitv-theme-head">
            <h3 class="sebitv-pref-card-header" id="sebitv-theme-heading" style="margin:0;color:var(--sebi-accent);">
              ${ico('palette')}<span>Estilo visual de la interfaz</span>
            </h3>
            <span id="sebitv-theme-status" style="font-size:12.5px;color:var(--sebi-green);font-weight:700;"></span>
          </div>
          <p class="sebitv-sm-desc" style="margin-bottom:4px;">
            Cambia al instante todo el diseño, la navegación y las animaciones de la plataforma entre <strong>Crunchyroll</strong> (predeterminado), <strong>Netflix</strong> y <strong>Jellyfin</strong> original. Se guarda en tu cuenta.
          </p>
          <div class="sebitv-theme-grid" role="radiogroup" aria-label="Estilo visual">
            ${themeList
              .map((t) => {
                const active = t.id === state.uiTheme;
                return `
                  <button
                    type="button"
                    class="sebitv-theme-option ${active ? 'is-active' : ''}"
                    data-theme-pick="${esc(t.id)}"
                    role="radio"
                    aria-checked="${active ? 'true' : 'false'}"
                    style="--theme-opt-accent:${esc(t.accent)};--theme-opt-bg:${esc(t.bg)};--theme-opt-surface:${esc(t.surface)};"
                  >
                    <div class="sebitv-theme-preview" data-preview-theme="${esc(t.id)}">
                      <div class="sebitv-theme-preview-bar">
                        <span class="sebitv-theme-preview-logo"></span>
                        <span class="sebitv-theme-preview-dots"><span></span><span></span><span></span></span>
                      </div>
                      <div class="sebitv-theme-preview-body">
                        <div class="sebitv-theme-preview-hero"></div>
                        <div class="sebitv-theme-preview-cards"><span></span><span></span><span></span><span></span></div>
                      </div>
                    </div>
                    <div class="sebitv-theme-meta">
                      <span class="sebitv-theme-name">${esc(t.label)}</span>
                      <span class="sebitv-theme-badge">${active ? 'Activo' : esc(t.badge || '')}</span>
                    </div>
                    <p class="sebitv-theme-desc">${esc(t.description || '')}</p>
                  </button>
                `;
              })
              .join('')}
          </div>
        </section>
      `;
      const smCap = smApi ? await smApi.probeCapability() : { isPcBrowser: false, supported: false, message: '' };
      const smOpts = sebiMejoraOptions || {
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
      };
      const smSaved = preferences.sebiMejora || {
        movies: { fps: 'original', quality: 'original' },
        series: { fps: 'original', quality: 'original' },
        anime: { fps: 'original', quality: 'original' },
      };
      const an = preferences.anime || {};
      const rg = preferences.regular || {};
      const { defaults, fonts, positions, size, outlineWidth } = subtitleAppearanceOptions;
      let savedAppearance = preferences.subtitleAppearance;
      let savedMode = preferences.subtitleMode;
      const subtitleModes = [{ v: 'custom', l: 'Estilo personalizado' }, { v: 'original', l: 'Original del vídeo' }];
      const formatScale = new Intl.NumberFormat('es-ES', { maximumFractionDigits: 2 });
      const sizePresets = size.scales.map((scale) => ({ scale, value: Math.round(defaults.size * scale) }));

      const sebiMejoraCardHtml = smCap.isPcBrowser
        ? `
        <section class="sebitv-pref-card sebitv-sm-card ${smCap.supported ? '' : 'is-unsupported'}" aria-labelledby="sebitv-sm-heading">
          <div class="sebitv-sm-header">
            <h3 class="sebitv-pref-card-header" id="sebitv-sm-heading" style="margin:0;color:var(--sebi-accent);">
              ${ico('sparkle')}<span>SebiMejora</span>
              <span class="sebitv-sm-pill">Beta · Solo navegador PC</span>
            </h3>
            ${
              smCap.supported
                ? `<span class="sebitv-sm-status ok">${ico('check', 'sm')}<span>En tu PC · WebGPU${smCap.adapterName ? ` (${esc(smCap.adapterName)})` : ''}</span></span>`
                : ''
            }
          </div>
          <p class="sebitv-sm-desc">
            Aumenta la fluidez (FPS) con interpolación generativa y mejora la nitidez/reescalado directamente en la gráfica de tu ordenador (0 % carga en el servidor). Viene desactivada por defecto y puedes cambiarla al vuelo dentro del reproductor.
          </p>
          ${
            !smCap.supported
              ? `<div class="sebitv-sm-notice" role="status">${ico('warning', 'sm')}<span>${esc(
                  smCap.message || 'Tu ordenador o navegador no es compatible con SebiMejora.'
                )}</span></div>`
              : ''
          }
          <div class="sebitv-sm-cat-grid">
            ${smOpts.categories
              .map((cat) => {
                const cur = smSaved[cat.key] || { fps: 'original', quality: 'original' };
                const catIcon = cat.key === 'movies' ? 'movie' : cat.key === 'anime' ? 'sparkle' : 'tv';
                return `
                  <div class="sebitv-sm-cat-box">
                    <div class="sebitv-sm-cat-title">${ico(catIcon, 'sm')}<span>${esc(cat.label)}</span></div>
                    <div class="sebitv-form-group" style="margin-bottom:10px;">
                      <label for="pref-sm-${cat.key}-fps">Fluidez (FPS / Hercios)</label>
                      ${buildSelect(`pref-sm-${cat.key}-fps`, smOpts.fps, cur.fps || 'original', false, !smCap.supported)}
                    </div>
                    <div class="sebitv-form-group" style="margin-bottom:0;">
                      <label for="pref-sm-${cat.key}-quality">Calidad / Reescalado</label>
                      ${buildSelect(`pref-sm-${cat.key}-quality`, smOpts.quality, cur.quality || 'original', false, !smCap.supported)}
                    </div>
                  </div>
                `;
              })
              .join('')}
          </div>
        </section>
      `
        : '';

      body.innerHTML = `
        ${themeSwitcherHtml}

        <div class="sebitv-section-title" style="margin-top:4px;">${ico('tune')}<span>Preferencias de Calidad, Idioma y Subtítulos</span></div>
        <p style="color:var(--sebi-muted);font-size:13px;margin-top:-4px;margin-bottom:16px;">
          El botón <strong>Descargar</strong> aplica automáticamente el idioma, subtítulo y resolución configurados aquí para cada categoría. Para escoger una copia puntual manualmente, utiliza el botón de <strong>Explorador de Versiones</strong>.
        </p>

        ${sebiMejoraCardHtml}

        <section class="sebitv-pref-card sebitv-subtitle-card" aria-labelledby="sebitv-subtitle-heading">
          <h3 class="sebitv-pref-card-header" id="sebitv-subtitle-heading">Apariencia de subtítulos de anime</h3>
          <div class="sebitv-form-group">
            <label for="pref-subtitle-mode">Estilo de reproducción web</label>
            ${buildSelect('pref-subtitle-mode', subtitleModes, savedMode)}
            <p id="sebitv-subtitle-original-help" class="sebitv-subtitle-original-help" hidden>Usa la pista original del vídeo con su fuente, posiciones y efectos. Se aplica al volver a abrir el vídeo.</p>
          </div>
          <div class="sebitv-subtitle-settings">
            <div class="sebitv-subtitle-preview" role="img" aria-label="Vista previa del estilo de subtítulos">
              <span>¿Listo para el siguiente episodio?</span>
            </div>
            <div class="sebitv-subtitle-controls sebitv-form-group">
              <div><label for="pref-subtitle-font">Fuente</label>${buildSelect('pref-subtitle-font', fonts, savedAppearance.font)}</div>
              <div><label for="pref-subtitle-position">Posición</label>${buildSelect('pref-subtitle-position', positions, savedAppearance.position)}</div>
              <div class="sebitv-subtitle-size">
                <div class="sebitv-subtitle-size-label"><label for="pref-subtitle-size">Tamaño</label><output for="pref-subtitle-size"></output></div>
                <div class="sebitv-subtitle-size-presets" role="group" aria-label="Escalas de tamaño">
                  ${sizePresets.map(({ scale, value }) => `<button type="button" class="sebitv-pill-btn secondary" data-size="${value}" aria-pressed="false">×${formatScale.format(scale)}</button>`).join('')}
                </div>
                <input id="pref-subtitle-size" type="range" min="${size.min}" max="${size.max}">
              </div>
              <div><label for="pref-subtitle-outlineWidth">Grosor del borde</label><input id="pref-subtitle-outlineWidth" type="range" min="${outlineWidth.min}" max="${outlineWidth.max}"><output for="pref-subtitle-outlineWidth"></output></div>
              <div><label for="pref-subtitle-color">Color del texto</label><input id="pref-subtitle-color" type="color"></div>
              <div><label for="pref-subtitle-outlineColor">Color del borde</label><input id="pref-subtitle-outlineColor" type="color"></div>
              <label class="sebitv-checkbox-label sebitv-subtitle-bold"><input id="pref-subtitle-bold" type="checkbox"><span>Negrita</span></label>
              <button type="button" class="sebitv-pill-btn secondary sebitv-subtitle-reset">Restaurar estilo Crunchyroll</button>
            </div>
          </div>
        </section>

        <div class="sebitv-pref-grid">
          <div class="sebitv-pref-card">
            <h3 class="sebitv-pref-card-header" style="color:var(--sebi-accent);">${ico('tv')}<span>Anime (Series, OVAs y Películas de Anime)</span></h3>
            <div class="sebitv-pref-quality-box">
              <div class="sebitv-form-group" style="margin-bottom:8px;">
                <label>Calidad de Vídeo Preferida</label>
                ${buildSelect('pref-an-quality', qualityOpts, an.videoQuality || '1080p', true)}
              </div>
              <label class="sebitv-checkbox-label">
                <input type="checkbox" id="pref-an-q-fallback" ${an.allowQualityFallback !== false ? 'checked' : ''}>
                <span>Permitir otra resolución de respaldo si no existe la elegida en mi idioma</span>
              </label>
            </div>
            <div class="sebitv-form-group">
              <label>Audio Primario (1ª opción)</label>
              ${buildSelect('pref-an-aud1', audioOpts, an.audioPrimary, true)}
            </div>
            <div class="sebitv-form-group">
              <label>Audio Secundario (2ª opción si no existe el primario)</label>
              ${buildSelect('pref-an-aud2', audioOpts, an.audioSecondary)}
            </div>
            <div class="sebitv-form-group">
              <label>Otros Audios aceptados (3ª opción)</label>
              ${buildSelect('pref-an-aud3', audioOpts, an.audioOther)}
            </div>
            <hr style="border:none;border-top:1px solid var(--sebi-border);margin:14px 0;">
            <div class="sebitv-form-group">
              <label>Subtítulo Primario (1ª opción)</label>
              ${buildSelect('pref-an-sub1', subOpts, an.subPrimary, true)}
            </div>
            <div class="sebitv-form-group">
              <label>Subtítulo Secundario (2ª opción)</label>
              ${buildSelect('pref-an-sub2', subOpts, an.subSecondary)}
            </div>
            <div class="sebitv-form-group">
              <label>Otros Subtítulos aceptados (3ª opción)</label>
              ${buildSelect('pref-an-sub3', subOpts, an.subOther)}
            </div>
            <label class="sebitv-checkbox-label" style="margin-top:8px;">
              <input type="checkbox" id="pref-an-dub-nosub" ${an.allowSpanishAudioWithoutSubs ? 'checked' : ''}>
              <span>Si el episodio ya viene doblado con Audio Español Castellano, aceptarlo sin exigir subtítulos</span>
            </label>
          </div>

          <div class="sebitv-pref-card">
            <h3 class="sebitv-pref-card-header" style="color:var(--sebi-green);">${ico('movie')}<span>Series y Películas Comerciales (No-Anime)</span></h3>
            <div class="sebitv-pref-quality-box">
              <div class="sebitv-form-group" style="margin-bottom:8px;">
                <label>Calidad de Vídeo Preferida</label>
                ${buildSelect('pref-rg-quality', qualityOpts, rg.videoQuality || '1080p', true)}
              </div>
              <label class="sebitv-checkbox-label">
                <input type="checkbox" id="pref-rg-q-fallback" ${rg.allowQualityFallback !== false ? 'checked' : ''}>
                <span>Permitir otra resolución de respaldo si no existe la elegida en mi idioma</span>
              </label>
            </div>
            <div class="sebitv-form-group">
              <label>Audio Primario (1ª opción)</label>
              ${buildSelect('pref-rg-aud1', audioOpts, rg.audioPrimary, true)}
            </div>
            <div class="sebitv-form-group">
              <label>Audio Secundario (2ª opción)</label>
              ${buildSelect('pref-rg-aud2', audioOpts, rg.audioSecondary)}
            </div>
            <div class="sebitv-form-group">
              <label>Otros Audios aceptados (3ª opción)</label>
              ${buildSelect('pref-rg-aud3', audioOpts, rg.audioOther)}
            </div>
            <hr style="border:none;border-top:1px solid var(--sebi-border);margin:14px 0;">
            <div class="sebitv-form-group">
              <label>Subtítulo Primario (1ª opción)</label>
              ${buildSelect('pref-rg-sub1', subOpts, rg.subPrimary, true)}
            </div>
            <div class="sebitv-form-group">
              <label>Subtítulo Secundario (2ª opción)</label>
              ${buildSelect('pref-rg-sub2', subOpts, rg.subSecondary)}
            </div>
            <div class="sebitv-form-group">
              <label>Otros Subtítulos aceptados (3ª opción)</label>
              ${buildSelect('pref-rg-sub3', subOpts, rg.subOther)}
            </div>
          </div>
        </div>

        <div class="sebitv-pref-save">
          <button type="button" class="sebitv-pill-btn" id="sebitv-save-prefs">${ico('check', 'sm')}<span>Guardar preferencias</span></button>
          <span id="sebitv-prefs-msg" role="status" style="font-size:13px;"></span>
        </div>
      `;

      const themeBtns = body.querySelectorAll('[data-theme-pick]');
      const themeStatusEl = body.querySelector('#sebitv-theme-status');
      themeBtns.forEach((btn) => {
        btn.onclick = () => {
          const picked = btn.getAttribute('data-theme-pick');
          const applied = applyUiTheme(picked, { persist: true });
          const pickedMeta = themeList.find((x) => x.id === applied) || UI_THEME_REGISTRY[applied];
          themeBtns.forEach((other) => {
            const id = other.getAttribute('data-theme-pick');
            const isAct = id === applied;
            const meta = themeList.find((x) => x.id === id) || UI_THEME_REGISTRY[id];
            other.classList.toggle('is-active', isAct);
            other.setAttribute('aria-checked', isAct ? 'true' : 'false');
            const badgeEl = other.querySelector('.sebitv-theme-badge');
            if (badgeEl) badgeEl.textContent = isAct ? 'Activo' : meta?.badge || '';
          });
          if (themeStatusEl) {
            themeStatusEl.textContent = `Estilo activo: ${pickedMeta?.label || applied}`;
          }
          uiLog('ui.theme_change', `Estilo visual cambiado a ${pickedMeta?.label || applied}`, { uiTheme: applied });
        };
      });

      const subtitleCard = body.querySelector('.sebitv-subtitle-card');
      const mode = subtitleCard.querySelector('#pref-subtitle-mode');
      const originalHelp = subtitleCard.querySelector('#sebitv-subtitle-original-help');
      const subtitleSettings = subtitleCard.querySelector('.sebitv-subtitle-settings');
      const preview = subtitleCard.querySelector('.sebitv-subtitle-preview');
      const controls = Object.fromEntries(Object.keys(defaults).map((field) => [field, subtitleCard.querySelector(`#pref-subtitle-${field}`)]));
      const sizeButtons = subtitleCard.querySelectorAll('.sebitv-subtitle-size-presets button');
      const readAppearance = () => Object.fromEntries(Object.entries(controls).map(([field, control]) => [
        field, control.type === 'checkbox' ? control.checked : control.type === 'range' ? control.valueAsNumber : control.value,
      ]));
      const renderPreview = () => {
        const original = mode.value === 'original';
        subtitleSettings.hidden = original;
        originalHelp.hidden = !original;
        if (original) return;
        const appearance = readAppearance();
        preview.dataset.position = appearance.position;
        const caption = preview.firstElementChild;
        caption.style.fontFamily = fonts.find(({ v }) => v === appearance.font)?.previewFamily || 'Arial, sans-serif';
        caption.style.fontSize = `${appearance.size * captionBaseSize / defaults.size}px`;
        caption.style.color = appearance.color;
        caption.style.fontWeight = appearance.bold ? '700' : '400';
        caption.style.textShadow = captionShadow(appearance.outlineWidth, appearance.outlineColor);
        const preset = sizePresets.find(({ value }) => value === appearance.size);
        const scaleLabel = formatScale.format(preset?.scale ?? appearance.size / defaults.size);
        subtitleCard.querySelector('output[for="pref-subtitle-size"]').value = `×${scaleLabel}`;
        controls.size.setAttribute('aria-valuetext', `${scaleLabel} veces el tamaño normal`);
        for (const button of sizeButtons) button.setAttribute('aria-pressed', Number(button.dataset.size) === appearance.size);
        subtitleCard.querySelector('output[for="pref-subtitle-outlineWidth"]').value = appearance.outlineWidth;
      };
      const setAppearance = (appearance) => {
        for (const [field, value] of Object.entries(appearance)) {
          if (controls[field].type === 'checkbox') controls[field].checked = value;
          else controls[field].value = value;
        }
        renderPreview();
      };
      setAppearance(savedAppearance);
      subtitleCard.addEventListener('input', renderPreview);
      for (const button of sizeButtons) {
        button.onclick = () => {
          controls.size.value = button.dataset.size;
          renderPreview();
        };
      }
      subtitleCard.querySelector('.sebitv-subtitle-reset').onclick = () => setAppearance(defaults);

      const save = body.querySelector('#sebitv-save-prefs');
      const message = body.querySelector('#sebitv-prefs-msg');
      save.onclick = async () => {
        const appearance = readAppearance();
        const readSebiMejora = () =>
          smCap.isPcBrowser && smCap.supported
            ? {
                movies: {
                  fps: document.getElementById('pref-sm-movies-fps')?.value || 'original',
                  quality: document.getElementById('pref-sm-movies-quality')?.value || 'original',
                },
                series: {
                  fps: document.getElementById('pref-sm-series-fps')?.value || 'original',
                  quality: document.getElementById('pref-sm-series-quality')?.value || 'original',
                },
                anime: {
                  fps: document.getElementById('pref-sm-anime-fps')?.value || 'original',
                  quality: document.getElementById('pref-sm-anime-quality')?.value || 'original',
                },
              }
            : null;
        const nextSebiMejora = readSebiMejora();
        const payload = {
          uiTheme: state.uiTheme,
          ...(mode.value !== savedMode && { subtitleMode: mode.value }),
          ...(Object.keys(defaults).some((field) => appearance[field] !== savedAppearance[field]) && { subtitleAppearance: appearance }),
          ...(nextSebiMejora && { sebiMejora: nextSebiMejora }),
          anime: {
            videoQuality: document.getElementById('pref-an-quality').value,
            allowQualityFallback: document.getElementById('pref-an-q-fallback').checked,
            audioPrimary: document.getElementById('pref-an-aud1').value,
            audioSecondary: document.getElementById('pref-an-aud2').value,
            audioOther: document.getElementById('pref-an-aud3').value,
            subPrimary: document.getElementById('pref-an-sub1').value,
            subSecondary: document.getElementById('pref-an-sub2').value,
            subOther: document.getElementById('pref-an-sub3').value,
            allowSpanishAudioWithoutSubs: document.getElementById('pref-an-dub-nosub').checked,
          },
          regular: {
            videoQuality: document.getElementById('pref-rg-quality').value,
            allowQualityFallback: document.getElementById('pref-rg-q-fallback').checked,
            audioPrimary: document.getElementById('pref-rg-aud1').value,
            audioSecondary: document.getElementById('pref-rg-aud2').value,
            audioOther: document.getElementById('pref-rg-aud3').value,
            subPrimary: document.getElementById('pref-rg-sub1').value,
            subSecondary: document.getElementById('pref-rg-sub2').value,
            subOther: document.getElementById('pref-rg-sub3').value,
            allowSpanishAudioWithoutSubs: true,
          },
        };
        save.disabled = true;
        message.textContent = '';
        try {
          const result = await api('/api/preferences', { method: 'POST', body: JSON.stringify(payload) });
          savedAppearance = result.preferences.subtitleAppearance;
          savedMode = result.preferences.subtitleMode;
          if (result.preferences.sebiMejora) {
            sebiMejoraRuntime.savedPrefs = result.preferences.sebiMejora;
          }
          message.style.color = 'var(--sebi-green)';
          message.textContent = 'Preferencias guardadas';
        } catch (err) {
          message.style.color = 'var(--sebi-red)';
          message.textContent = err.message;
        } finally {
          save.disabled = false;
        }
      };
    } catch (err) {
      body.innerHTML = `<p style="color:var(--sebi-red)">${esc(err.message)}</p>`;
    }
  }

  let pairStatusInterval = null;
  function clearPairInterval() {
    if (pairStatusInterval) {
      clearInterval(pairStatusInterval);
      pairStatusInterval = null;
    }
  }

  async function renderPairAppInModal(targetEl = null) {
    clearPairInterval();
    const body = targetEl || document.getElementById('sebitv-embedded-pair') || document.getElementById('sebitv-modal-body');
    if (!body) return;

    const creds = getCurrentJellyfinCredentials();
    try {
      const data = await api(
        `/api/app-pair/devices?userId=${encodeURIComponent(creds.userId || '')}`,
        {
          headers: creds.token ? { 'X-Jellyfin-Token': creds.token } : {},
        }
      );

      const hostUrl = data.recommendedHost || window.location.origin;
      const devices = data.devices || [];

      body.innerHTML = `
        <div class="sebitv-section-title" style="margin-top:4px;">${ico('devices')}<span>Vincular App Oficial de Jellyfin (Móvil o PC)</span></div>
        <p style="color:var(--sebi-muted);font-size:13px;margin-top:-4px;margin-bottom:16px;">
          Autoriza la aplicación oficial de Jellyfin (Android, iOS o Escritorio) e inicia sesión automáticamente con tu cuenta actual <strong>${esc(
            data.userName || 'activa'
          )}</strong> manteniendo el servidor oculto para el resto de Internet.
        </p>

        <div class="sebitv-pref-card" style="margin-bottom:18px;">
          <div style="display:flex;align-items:center;justify-content:space-between;flex-wrap:wrap;gap:12px;margin-bottom:14px;">
            <div>
              <div style="font-size:12px;color:var(--sebi-muted);margin-bottom:4px;">1. Dirección para el campo <strong>Host</strong> de la App de Jellyfin</div>
              <div style="display:flex;align-items:center;gap:8px;flex-wrap:wrap;">
                <code id="sebitv-pair-host-code" style="font-size:14px;padding:6px 12px;background:#0d0d10;border:1px solid var(--sebi-border);border-radius:6px;color:var(--sebi-accent);user-select:all;">${esc(
                  hostUrl
                )}</code>
                <button class="sebitv-pill-btn secondary" id="sebitv-copy-host" style="height:32px;padding:0 12px;font-size:12px;">
                  ${ico('copy', 'sm')}<span>Copiar Host</span>
                </button>
              </div>
            </div>
            <div>
              <span class="sebitv-status-chip"><span class="sebitv-dot ok"></span><span>Cuenta a vincular: <strong>${esc(
                data.userName || 'Usuario'
              )}</strong></span></span>
            </div>
          </div>

          <div style="font-size:12px;color:var(--sebi-muted);margin-bottom:12px;">
            2. Pulsa el botón inferior y, antes de que pasen 3 minutos, abre la App de Jellyfin, pega la dirección en <strong>Host</strong> y pulsa <strong>Conectar</strong>. Si estás en el mismo dispositivo o red entrará sola sin pedir contraseña; si estás en otra red te pedirá el PIN de 4 dígitos.
          </div>

          <div id="sebitv-pair-action-slot">
            <button class="sebitv-pill-btn" id="sebitv-start-pair-btn">
              ${ico('devices', 'sm')}<span>Vincular App de Jellyfin (3 min)</span>
            </button>
          </div>
        </div>

        <div class="sebitv-section-title">${ico('check')}<span>Aplicaciones Vinculadas (${devices.length})</span></div>
        ${
          devices.length === 0
            ? `<div style="color:var(--sebi-muted);font-size:13px;padding:18px;background:var(--sebi-surface);border:1px solid var(--sebi-border);border-radius:var(--sebi-radius);">Todavía no has vinculado ninguna aplicación de Jellyfin.</div>`
            : devices
                .map(
                  (d) => `
                <div class="sebitv-episode-row" style="justify-content:space-between;">
                  <div class="sebitv-ep-info">
                    <div class="sebitv-ep-title">
                      ${ico('devices', 'sm')}
                      <span>${esc(d.appName)} — ${esc(d.deviceName)}</span>
                      <span class="sebitv-rule-pill">Cuenta: ${esc(d.jfUserName)}</span>
                    </div>
                    <div class="sebitv-ep-desc" style="margin-top:4px;color:var(--sebi-muted);font-size:12px;">
                      Vinculada: ${esc((d.createdAt || '').slice(0, 16))} • Último acceso: ${esc(
                        (d.lastSeenAt || '').slice(0, 16)
                      )}
                    </div>
                  </div>
                  <div>
                    <button class="sebitv-pill-btn danger" data-unlink-app="${esc(d.id)}" style="height:32px;padding:0 12px;font-size:12px;">
                      ${ico('trash', 'sm')}<span>Desvincular</span>
                    </button>
                  </div>
                </div>
              `
                )
                .join('')
        }
      `;

      const copyBtn = document.getElementById('sebitv-copy-host');
      if (copyBtn) {
        copyBtn.onclick = async () => {
          try {
            await navigator.clipboard.writeText(hostUrl);
            copyBtn.innerHTML = `${ico('check', 'sm')}<span>Copiado</span>`;
            setTimeout(() => {
              if (copyBtn.isConnected) copyBtn.innerHTML = `${ico('copy', 'sm')}<span>Copiar Host</span>`;
            }, 2000);
          } catch {
            // ignore
          }
        };
      }

      body.querySelectorAll('[data-unlink-app]').forEach((btn) => {
        btn.onclick = async () => {
          const id = btn.getAttribute('data-unlink-app');
          btn.disabled = true;
          await api(`/api/app-pair/devices/${encodeURIComponent(id)}?userId=${encodeURIComponent(creds.userId || '')}`, {
            method: 'DELETE',
            headers: creds.token ? { 'X-Jellyfin-Token': creds.token } : {},
          });
          await renderPairAppInModal();
        };
      });

      const startBtn = document.getElementById('sebitv-start-pair-btn');
      if (startBtn) {
        startBtn.onclick = async () => {
          startBtn.disabled = true;
          startBtn.innerHTML = `${ico('spinner', 'sm sebitv-spin')}<span>Activando ventana de vinculación...</span>`;
          try {
            const started = await api('/api/app-pair/start', {
              method: 'POST',
              body: JSON.stringify({ accessToken: creds.token, userId: creds.userId }),
            });
            const slot = document.getElementById('sebitv-pair-action-slot');
            let rem = started.expiresInSec || 180;
            const fmtTime = (s) => `${String(Math.floor(s / 60)).padStart(2, '0')}:${String(s % 60).padStart(2, '0')}`;

            slot.innerHTML = `
              <div class="sebitv-pair-active-box">
                <div style="display:flex;align-items:center;gap:10px;flex-wrap:wrap;">
                  ${ico('spinner', 'sm sebitv-spin')}
                  <span><strong>Esperando conexión en la App de Jellyfin...</strong> (<span id="sebitv-pair-timer">${fmtTime(rem)}</span>)</span>
                </div>
                <div style="margin-top:10px;display:flex;align-items:center;justify-content:space-between;flex-wrap:wrap;gap:12px;">
                  <div style="font-size:12.5px;color:var(--sebi-muted);">
                    PIN de seguridad (solo si la App está en otra red distinta):
                    <strong style="font-size:17px;letter-spacing:3px;color:#fff;background:#0d0d10;padding:3px 10px;border-radius:5px;margin-left:6px;border:1px solid var(--sebi-border);">${esc(
                      started.pin
                    )}</strong>
                  </div>
                  <button class="sebitv-pill-btn secondary" id="sebitv-cancel-pair-btn" style="height:30px;padding:0 12px;font-size:12px;">
                    ${ico('close', 'sm')}<span>Cancelar</span>
                  </button>
                </div>
              </div>
            `;

            document.getElementById('sebitv-cancel-pair-btn').onclick = async () => {
              clearPairInterval();
              await api('/api/app-pair/cancel', {
                method: 'POST',
                body: JSON.stringify({ pairingId: started.pairingId }),
              }).catch(() => {});
              await renderPairAppInModal();
            };

            pairStatusInterval = setInterval(async () => {
              if (!body.isConnected) {
                clearPairInterval();
                return;
              }
              try {
                const st = await api(`/api/app-pair/status?id=${encodeURIComponent(started.pairingId)}`);
                if (st.claimed) {
                  clearPairInterval();
                  const sl = document.getElementById('sebitv-pair-action-slot');
                  if (sl) {
                    sl.innerHTML = `
                      <div class="sebitv-pair-active-box" style="border-color:rgba(70,211,105,0.45);background:rgba(70,211,105,0.1);">
                        <div style="color:var(--sebi-green);font-weight:600;display:flex;align-items:center;gap:8px;">
                          ${ico('check', 'sm')}
                          <span>Aplicación vinculada e iniciada correctamente (${esc(st.claimedDeviceName || 'Jellyfin App')}).</span>
                        </div>
                      </div>
                    `;
                  }
                  setTimeout(() => {
                    if (body.isConnected) renderPairAppInModal(body);
                  }, 1800);
                  return;
                }
                if (!st.active || st.remainingSec <= 0) {
                  clearPairInterval();
                  if (body.isConnected) await renderPairAppInModal(body);
                  return;
                }
                const tEl = document.getElementById('sebitv-pair-timer');
                if (tEl) tEl.textContent = fmtTime(st.remainingSec);
              } catch {
                // ignore transient network blip
              }
            }, 1500);
          } catch (err) {
            startBtn.disabled = false;
            startBtn.innerHTML = `${ico('devices', 'sm')}<span>Vincular App de Jellyfin (3 min)</span>`;
            alert(err.message || 'No se pudo iniciar la vinculación.');
          }
        };
      }
    } catch (err) {
      body.innerHTML = `<p style="color:var(--sebi-red)">${esc(err.message)}</p>`;
    }
  }

  /* Auto-reclamación e inicio de sesión automático al abrir la App Oficial de Jellyfin durante la ventana de vinculación */
  async function tryAutoClaimPairedApp() {
    if (state.pairClaimChecked) return;
    const creds = getCurrentJellyfinCredentials();
    if (creds.token) return;
    state.pairClaimChecked = true;

    let probe;
    try {
      const res = await fetch(`${API_BASE}/api/app-pair/probe`, { cache: 'no-store', credentials: 'include' });
      if (!res.ok) return;
      probe = await res.json();
    } catch {
      return;
    }
    if (!probe?.pending) return;

    const waitForApiClient = async (maxMs = 9000) => {
      const start = Date.now();
      while (Date.now() - start < maxMs) {
        if (window.ApiClient) return window.ApiClient;
        await new Promise((r) => setTimeout(r, 220));
      }
      return window.ApiClient || null;
    };

    const getAppDeviceMetadata = () => {
      const nh = window.NativeShell?.AppHost;
      const ac = window.ApiClient;
      let fallbackDevId = localStorage.getItem('_deviceId2') || localStorage.getItem('sebitv_device_id');
      if (!fallbackDevId) {
        fallbackDevId = `sebitv-${Math.random().toString(36).slice(2)}${Date.now().toString(36)}`;
        localStorage.setItem('sebitv_device_id', fallbackDevId);
      }
      const safeDecode = (val) => {
        const s = String(val || '').trim();
        if (!s) return '';
        try {
          return decodeURIComponent(s);
        } catch {
          return s;
        }
      };
      return {
        deviceId: nh?.deviceId?.() || ac?.deviceId?.() || fallbackDevId,
        deviceName: safeDecode(nh?.deviceName?.() || ac?.deviceName?.()) || navigator.platform || 'Móvil',
        appName: safeDecode(nh?.appName?.() || ac?.appName?.()) || 'Jellyfin App',
        appVersion: safeDecode(nh?.appVersion?.() || ac?.appVersion?.()) || '1.0.0',
      };
    };

    const executeClaim = async (pinValue = '') => {
      const apiClient = await waitForApiClient(9000);
      const canClientQuickConnect = typeof apiClient?.quickConnect === 'function';
      const meta = getAppDeviceMetadata();

      const claimRes = await fetch(`${API_BASE}/api/app-pair/claim`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        credentials: 'include',
        body: JSON.stringify({
          pairingId: probe.pairingId,
          pin: pinValue,
          completeOnServer: !canClientQuickConnect,
          ...meta,
        }),
      });
      const claimData = await claimRes.json().catch(() => ({}));
      if (!claimRes.ok || !claimData.ok) {
        throw new Error(claimData.error || 'No se pudo completar la vinculación.');
      }

      let finalAccessToken = claimData.fallbackAuth?.accessToken || '';
      let finalUserId = claimData.fallbackAuth?.userId || claimData.userId || '';
      const finalServerId = claimData.fallbackAuth?.serverId || claimData.serverId || '';

      if (canClientQuickConnect && claimData.quickConnectSecret) {
        try {
          const authResult = await apiClient.quickConnect(claimData.quickConnectSecret);
          finalAccessToken = authResult?.AccessToken || apiClient.accessToken?.() || finalAccessToken;
          finalUserId = authResult?.User?.Id || apiClient.getCurrentUserId?.() || finalUserId;
        } catch {
          // Si fallase quickConnect en cliente, usar intercambio directo contra Jellyfin con cabecera MediaBrowser y cookies
          const cleanHdr = (s) => String(s || '').replace(/["\r\n]/g, '').trim() || 'Jellyfin';
          const mbHdr = `MediaBrowser Client="${cleanHdr(meta.appName)}", Device="${cleanHdr(
            meta.deviceName
          )}", DeviceId="${cleanHdr(meta.deviceId)}", Version="${cleanHdr(meta.appVersion)}"`;
          const exRes = await fetch(`${window.location.origin}/Users/AuthenticateWithQuickConnect`, {
            method: 'POST',
            headers: {
              'Content-Type': 'application/json',
              Authorization: mbHdr,
              'X-Emby-Authorization': mbHdr,
            },
            credentials: 'include',
            body: JSON.stringify({ Secret: claimData.quickConnectSecret }),
          });
          const exData = await exRes.json().catch(() => ({}));
          finalAccessToken = exData?.AccessToken || finalAccessToken;
          finalUserId = exData?.User?.Id || finalUserId;
        }
      }

      if (finalAccessToken && finalUserId) {
        try {
          const rawCreds = localStorage.getItem('jellyfin_credentials');
          const parsed = rawCreds ? JSON.parse(rawCreds) : { Servers: [] };
          if (!Array.isArray(parsed.Servers)) parsed.Servers = [];
          let srv = parsed.Servers.find((s) => (finalServerId && s.Id === finalServerId) || s.ManualAddress === window.location.origin);
          if (!srv) {
            srv = { Id: finalServerId, ManualAddress: window.location.origin };
            parsed.Servers.push(srv);
          }
          srv.ManualAddress = window.location.origin;
          srv.LocalAddress = srv.LocalAddress || window.location.origin;
          if (finalServerId) srv.Id = finalServerId;
          srv.UserId = finalUserId;
          srv.AccessToken = finalAccessToken;
          srv.DateLastAccessed = Date.now();
          localStorage.setItem('jellyfin_credentials', JSON.stringify(parsed));
          apiClient?.setAuthenticationInfo?.(finalAccessToken, finalUserId);
        } catch {
          // ignore storage error
        }

        await fetch(`${API_BASE}/api/app-pair/confirm-token`, {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          credentials: 'include',
          body: JSON.stringify({
            pairId: claimData.pairId,
            finalizeToken: claimData.finalizeToken,
            jfAccessToken: finalAccessToken,
            deviceId: meta.deviceId,
          }),
        }).catch(() => {});
      }

      window.location.replace(`${API_BASE}/_sebitv_app/finalize?t=${encodeURIComponent(claimData.finalizeToken)}`);
    };

    const card = document.createElement('div');
    card.id = 'sebitv-app-pair-prompt';
    card.className = 'sebitv-app-pair-overlay';
    document.body.appendChild(card);

    if (!probe.requirePin) {
      card.innerHTML = `
        <div class="sebitv-app-pair-dialog">
          <div style="display:flex;align-items:center;gap:10px;font-size:15px;font-weight:600;">
            ${ico('spinner', 'sebitv-spin')}
            <span>Vinculando App con la cuenta ${esc(probe.userName || '')}...</span>
          </div>
        </div>
      `;
      try {
        await executeClaim('');
      } catch (err) {
        card.remove();
      }
      return;
    }

    card.innerHTML = `
      <div class="sebitv-app-pair-dialog">
        <div style="display:flex;align-items:center;gap:8px;font-size:16px;font-weight:600;margin-bottom:6px;">
          ${ico('devices')}
          <span>Vincular App con SebiTV</span>
        </div>
        <p style="font-size:13px;color:var(--sebi-muted);margin:0 0 14px;">
          Introduce el PIN de 4 dígitos que aparece en la pestaña <strong>Vincular App</strong> para iniciar sesión automáticamente en tu cuenta:
        </p>
        <input type="text" inputmode="numeric" maxlength="4" id="sebitv-pair-pin-input" placeholder="0000" style="width:100%;text-align:center;font-size:22px;letter-spacing:8px;font-weight:700;padding:10px;border-radius:6px;border:1px solid var(--sebi-border);background:#0d0d10;color:#fff;margin-bottom:10px;">
        <div id="sebitv-pair-pin-err" style="color:var(--sebi-red);font-size:12px;min-height:18px;margin-bottom:8px;"></div>
        <div style="display:flex;gap:8px;justify-content:flex-end;">
          <button class="sebitv-pill-btn secondary" id="sebitv-pair-pin-cancel">Cancelar</button>
          <button class="sebitv-pill-btn" id="sebitv-pair-pin-submit">${ico('check', 'sm')}<span>Vincular e Iniciar Sesión</span></button>
        </div>
      </div>
    `;

    const pinInput = document.getElementById('sebitv-pair-pin-input');
    const pinBtn = document.getElementById('sebitv-pair-pin-submit');
    const errEl = document.getElementById('sebitv-pair-pin-err');
    document.getElementById('sebitv-pair-pin-cancel').onclick = () => card.remove();
    const submitPin = async () => {
      const val = pinInput.value.trim();
      if (val.length < 4) return;
      pinBtn.disabled = true;
      errEl.textContent = '';
      try {
        await executeClaim(val);
      } catch (err) {
        pinBtn.disabled = false;
        errEl.textContent = err.message || 'PIN incorrecto';
      }
    };
    pinBtn.onclick = submitPin;
    pinInput.addEventListener('keydown', (ev) => {
      if (ev.key === 'Enter') submitPin();
    });
    setTimeout(() => pinInput.focus(), 100);
  }

  function reportMediaLabel(report) {
    const target = report.target;
    if (target.seasonNumber == null) return target.title;
    const season = `T${String(target.seasonNumber).padStart(2, '0')}`;
    const episode = target.episodeNumber == null ? '' : `E${String(target.episodeNumber).padStart(2, '0')}`;
    return [target.title, season + episode, target.episodeTitle].filter(Boolean).join(' · ');
  }

  async function renderReportsInModal(id, { onlyPending = false, before = null } = {}) {
    if (!state.isJellyfinAdmin) return;
    state.currentView = 'reports';
    updateActiveNavTab('reports');
    const body = document.getElementById('sebitv-modal-body');
    if (!body) return;
    const version = state.reportRenderVersion = (state.reportRenderVersion || 0) + 1;
    const { token } = getCurrentJellyfinCredentials();
    const isCurrent = () => state.overlayOpen && state.currentView === 'reports' && state.isJellyfinAdmin &&
      version === state.reportRenderVersion && token === getCurrentJellyfinCredentials().token;
    const listOptions = { onlyPending, before };
    body.innerHTML = `
      <div class="sebitv-report-header sebitv-report-toolbar">
        <h2 class="sebitv-section-title">${ico('warning')}<span>Reportes</span></h2>
        <form data-report-lookup class="sebitv-report-actions">
          <input name="number" aria-label="Número de reporte" placeholder="N.º de reporte" inputmode="numeric"
            pattern="#?[0-9]+" maxlength="16" required value="${id ? Number(id) : ''}">
          <button type="submit" class="sebitv-pill-btn secondary">Abrir</button>
        </form>
      </div>
      <div data-report-panel><p>Cargando reportes…</p></div>`;
    body.querySelector('[data-report-lookup]').onsubmit = (event) => {
      event.preventDefault();
      const number = Number(event.currentTarget.elements.number.value.replace(/^#/, ''));
      if (Number.isSafeInteger(number) && number > 0) renderReportsInModal(number, listOptions);
    };
    const panel = body.querySelector('[data-report-panel]');
    try {
      if (!id) {
        const query = new URLSearchParams();
        if (onlyPending) query.set('pending', '1');
        if (before) query.set('before', before);
        const { reports, reasons, pending, nextBefore } = await api(`/api/reports?${query}`);
        if (!isCurrent()) return;
        setPendingReports(pending);
        panel.innerHTML = `
          <div class="sebitv-report-header sebitv-report-filters">
            <p>${pending} ${pending === 1 ? 'pendiente' : 'pendientes'}</p>
            <label><input type="checkbox" data-report-filter ${onlyPending ? 'checked' : ''}> Solo pendientes</label>
          </div>
          <div class="sebitv-report-list">
            ${reports.length ? reports.map((report) => `
              <button type="button" class="sebitv-report-row" data-report-id="${report.id}">
                <span><strong>#${report.id} · ${esc(report.title)}</strong><small>${esc(reasons[report.reason] || report.reason)}</small></span>
                <span><small>${esc(report.userName)} · ${esc(formatExactDateTime(report.createdAt))}</small>
                  <small class="${report.resolvedAt ? '' : 'sebitv-report-pending'}">${report.resolvedAt ? 'Resuelto' : 'Pendiente'}</small></span>
              </button>`).join('') : '<p>No hay reportes en esta vista.</p>'}
          </div>
          <div class="sebitv-report-actions">
            ${before ? '<button type="button" class="sebitv-pill-btn secondary" data-report-latest>Más recientes</button>' : ''}
            ${nextBefore ? '<button type="button" class="sebitv-pill-btn secondary" data-report-more>Más antiguos</button>' : ''}
          </div>`;
        panel.querySelector('[data-report-filter]').onchange = (event) => renderReportsInModal(null, { onlyPending: event.target.checked });
        panel.querySelectorAll('[data-report-id]').forEach((row) => {
          row.onclick = () => renderReportsInModal(Number(row.dataset.reportId), listOptions);
        });
        panel.querySelector('[data-report-latest]')?.addEventListener('click', () => renderReportsInModal(null, { onlyPending }));
        panel.querySelector('[data-report-more]')?.addEventListener('click', () => renderReportsInModal(null, { onlyPending, before: nextBefore }));
        return;
      }

      const report = await api(`/api/reports/${id}`);
      if (!isCurrent()) return;
      const viewLabels = { catalog: 'Catálogo', downloads: 'Descargas', details: 'Ficha de Jellyfin', player: 'Reproductor de Jellyfin' };
      panel.innerHTML = `
        <div class="sebitv-report-header">
          <h3>#${id} · ${esc(reportMediaLabel(report))}</h3>
          <div class="sebitv-report-actions">
            <button type="button" class="sebitv-pill-btn secondary" data-report-back>Volver a reportes</button>
            ${report.resolvedAt ? '' : '<button type="button" class="sebitv-pill-btn" data-report-resolve>Marcar como resuelto</button>'}
          </div>
        </div>
        <dl class="sebitv-report-meta">
          <div><dt>Motivo</dt><dd>${esc(report.reasonLabel)}</dd></div>
          <div><dt>Enviado por</dt><dd>${esc(report.userName)} · ${esc(formatExactDateTime(report.createdAt))}</dd></div>
          <div><dt>Estado</dt><dd>${report.resolvedAt ? `Resuelto por ${esc(report.resolvedBy)} · ${esc(formatExactDateTime(report.resolvedAt))}` : 'Pendiente'}</dd></div>
          ${report.view ? `<div><dt>Vista</dt><dd>${esc(viewLabels[report.view] || report.view)}</dd></div>` : ''}
          ${report.otherReason ? `<div><dt>Otro motivo</dt><dd>${esc(report.otherReason)}</dd></div>` : ''}
          ${report.details ? `<div><dt>Detalles</dt><dd>${esc(report.details)}</dd></div>` : ''}
          ${report.target.statusMessage ? `<div><dt>Estado del contenido al enviar</dt><dd>${esc(report.target.statusMessage)}</dd></div>` : ''}
          ${report.preferences ? `<div><dt>Preferencias al enviar</dt><dd>Audio ${esc(report.preferences.audioPrimary)} ·
            Subtítulos ${report.preferences.subPrimary === 'off' ? 'desactivados' : esc(report.preferences.subPrimary)} ·
            ${esc(report.preferences.videoQuality)}</dd></div>` : ''}
          ${report.clientError ? `<div><dt>Error del cliente</dt><dd>${esc(report.clientError)}</dd></div>` : ''}
        </dl>
        <p data-report-action-message role="status" hidden></p>
        <h3>Captura de Jellyfin</h3>
        <div data-report-image><p>${report.hasScreenshot ? 'Cargando captura…' : 'No se adjuntó una captura.'}</p></div>
        <div class="sebitv-report-header">
          <h3>Eventos del contenido al enviar</h3>
          <div class="sebitv-report-actions">
            <button type="button" class="sebitv-pill-btn secondary" data-report-logs>Logs de SebiTV</button>
            <a class="sebitv-pill-btn secondary" href="./index.html#/dashboard/logs" target="_blank" rel="noopener">Logs de Jellyfin</a>
          </div>
        </div>
        ${report.logs.length ? `<pre class="sebitv-report-events">${esc(report.logs.map((log) =>
          `${log.ts} [${log.level}] [${log.source}:${log.action}] ${log.message}${log.context ? `\n  ${log.context}` : ''}`
        ).join('\n\n'))}</pre>` : '<p>No hay eventos recientes asociados a este contenido.</p>'}`;
      panel.querySelector('[data-report-back]').onclick = () => renderReportsInModal(null, listOptions);
      panel.querySelector('[data-report-logs]').onclick = () => renderLogsInModal();
      panel.querySelector('[data-report-resolve]')?.addEventListener('click', async (event) => {
        const button = event.currentTarget;
        button.disabled = true;
        try {
          const result = await api(`/api/reports/${id}/resolve`, { method: 'POST' });
          if (!isCurrent()) return;
          setPendingReports(result.pending);
          await renderReportsInModal(id, listOptions);
        } catch (error) {
          if (!isCurrent()) return;
          const message = panel.querySelector('[data-report-action-message]');
          message.hidden = false;
          message.textContent = error.message;
          button.disabled = false;
        }
      });
      if (!report.hasScreenshot) return;
      const imagePanel = panel.querySelector('[data-report-image]');
      try {
        const response = await fetch(`${API_BASE}/api/reports/${id}/screenshot`, { headers: { 'X-Jellyfin-Token': token } });
        if (!response.ok) throw new Error();
        const blob = await response.blob();
        if (!isCurrent()) return;
        const src = URL.createObjectURL(blob);
        const image = new Image();
        image.className = 'sebitv-report-image';
        image.alt = `Captura del reporte #${id}`;
        image.onload = () => URL.revokeObjectURL(src);
        image.onerror = () => {
          URL.revokeObjectURL(src);
          imagePanel.textContent = 'No se pudo mostrar la captura.';
        };
        image.src = src;
        imagePanel.replaceChildren(image);
      } catch {
        if (isCurrent()) imagePanel.textContent = 'No se pudo cargar la captura.';
      }
    } catch (error) {
      if (!isCurrent()) return;
      const message = document.createElement('p');
      message.textContent = error.message;
      const back = document.createElement('button');
      back.className = 'sebitv-pill-btn secondary';
      back.textContent = 'Volver a reportes';
      back.onclick = () => renderReportsInModal();
      panel.replaceChildren(message, back);
    }
  }

  async function renderLogsInModal(filterLevel = '') {
    if (state.isJellyfinAdmin !== true) {
      return renderDiscoverInModal();
    }
    state.currentView = 'logs';
    updateActiveNavTab('logs');
    const body = document.getElementById('sebitv-modal-body');
    if (!body) return;
    try {
      const qs = filterLevel ? `?limit=250&level=${encodeURIComponent(filterLevel)}` : '?limit=250';
      const data = await api(`/api/logs${qs}`);
      const logs = data.logs || [];

      const badgeStyle = (lvl) => {
        if (lvl === 'ERROR') return 'background:#e50914;color:#fff;';
        if (lvl === 'WARNING') return 'background:#e87c03;color:#111;';
        if (lvl === 'SUCCESS') return 'background:#46d369;color:#052111;';
        if (lvl === 'USER') return 'background:#e5e5e5;color:#141414;';
        return 'background:#52525b;color:#fff;';
      };

      body.innerHTML = `
        <div style="display:flex;justify-content:space-between;align-items:center;flex-wrap:wrap;gap:10px;margin-bottom:14px;">
          <div>
            <div class="sebitv-section-title" style="margin:0;">${ico('logs')}<span>Registro de Eventos y Diagnóstico</span></div>
            <div style="font-size:11px;color:var(--sebi-muted);margin-top:3px;">
              Archivo: <code>${esc(data.logFilePath || '/config/logs/sebitv.log')}</code> • Raw: <code>${esc(
                API_BASE
              )}/api/logs/raw</code>
            </div>
          </div>
          <div style="display:flex;gap:6px;flex-wrap:wrap;">
            <button class="sebitv-pill-btn ${!filterLevel ? '' : 'secondary'}" style="height:32px;padding:0 10px;font-size:12px;" data-lvl="">Todos</button>
            <button class="sebitv-pill-btn ${filterLevel === 'USER' ? '' : 'secondary'}" style="height:32px;padding:0 10px;font-size:12px;" data-lvl="USER">USER</button>
            <button class="sebitv-pill-btn ${filterLevel === 'INFO' ? '' : 'secondary'}" style="height:32px;padding:0 10px;font-size:12px;" data-lvl="INFO">INFO</button>
            <button class="sebitv-pill-btn ${filterLevel === 'SUCCESS' ? '' : 'secondary'}" style="height:32px;padding:0 10px;font-size:12px;" data-lvl="SUCCESS">SUCCESS</button>
            <button class="sebitv-pill-btn ${filterLevel === 'WARNING' ? '' : 'secondary'}" style="height:32px;padding:0 10px;font-size:12px;" data-lvl="WARNING">WARNING</button>
            <button class="sebitv-pill-btn ${filterLevel === 'ERROR' ? '' : 'secondary'}" style="height:32px;padding:0 10px;font-size:12px;" data-lvl="ERROR">ERROR</button>
            <button class="sebitv-pill-btn icon-only secondary" style="width:32px;height:32px;" id="sebitv-log-refresh" title="Actualizar">${ico('refresh', 'sm')}</button>
          </div>
        </div>
        <div style="background:#0c0c0e;border:1px solid var(--sebi-border);border-radius:8px;padding:12px;max-height:64vh;overflow-y:auto;font-family:ui-monospace,SFMono-Regular,Consolas,monospace;font-size:12px;">
          ${
            logs.length === 0
              ? '<div style="color:var(--sebi-muted);padding:16px;text-align:center;">Sin eventos registrados para este filtro.</div>'
              : logs
                  .map((l) => {
                    const timeStr = (l.ts || '').replace('T', ' ').slice(0, 19);
                    return `
                      <div class="sebitv-log-entry lvl-${esc(l.level)}">
                        <div>
                          <span style="color:#8c98a8;">${esc(timeStr)}</span>
                          <span class="sebitv-log-badge" style="${badgeStyle(l.level)}">${esc(l.level)}</span>
                          <span style="color:#e50914;font-weight:700;">[${esc(l.source)}:${esc(l.action)}]</span>
                          <span style="color:#f5f6fa;margin-left:4px;">${esc(l.message)}</span>
                        </div>
                        ${
                          l.context
                            ? `<div style="color:#9aa4b2;margin-top:5px;padding-left:10px;font-size:11px;opacity:0.9;">↳ ${esc(
                                JSON.stringify(l.context)
                              )}</div>`
                            : ''
                        }
                      </div>
                    `;
                  })
                  .join('')
          }
        </div>
      `;

      body.querySelectorAll('[data-lvl]').forEach((b) => {
        b.onclick = () => renderLogsInModal(b.getAttribute('data-lvl'));
      });
      document.getElementById('sebitv-log-refresh').onclick = () => renderLogsInModal(filterLevel);
    } catch (err) {
      body.innerHTML = `<p style="color:var(--sebi-red)">${esc(err.message)}</p>`;
    }
  }

  async function renderWebInvitesInModal() {
    if (state.isJellyfinAdmin !== true) return renderDiscoverInModal();
    state.currentView = 'invitations';
    updateActiveNavTab('settings');
    const body = document.getElementById('sebitv-modal-body');
    if (!body) return;
    body.innerHTML = `
      <button type="button" class="sebitv-pill-btn secondary" id="sebitv-invite-back">Volver a Ajustes</button>
      <div class="sebitv-section-title">Invitaciones de SebiTV</div>
      <div id="sebitv-invite-content"><p>Cargando…</p></div>`;
    body.querySelector('#sebitv-invite-back').onclick = renderSettingsInModal;
    const content = body.querySelector('#sebitv-invite-content');
    try {
      const { enabled, users, identities, pending } = await api('/api/web-invites');
      if (!content.isConnected || state.currentView !== 'invitations') return;
      content.innerHTML = `
        ${enabled && users.length ? `
          <p>La persona debe tener acceso a SebiTV en authentik y un navegador aprobado. El enlace caduca en 15 minutos.</p>
          <form id="sebitv-invite-form">
            <div class="sebitv-form-group">
              <label for="sebitv-invite-user">Cuenta de Jellyfin</label>
              <select class="sebitv-select" id="sebitv-invite-user" required>
                <option value="">Selecciona la cuenta</option>
                ${users.map((user) => `<option value="${esc(user.id)}">${esc(user.name)}</option>`).join('')}
              </select>
            </div>
            <div class="sebitv-form-group">
              <label for="sebitv-invite-identity">Identidad de authentik</label>
              <select class="sebitv-select" id="sebitv-invite-identity" required>
                <option value="">Selecciona la identidad</option>
                ${identities.map(({ subject, username }) => `<option value="${esc(subject)}">${esc(username)}</option>`).join('')}
                <option value="__manual__">Introducir identificador OIDC</option>
              </select>
            </div>
            <div class="sebitv-form-group" id="sebitv-invite-manual" hidden>
              <label for="sebitv-invite-subject">Identificador OIDC (sub)</label>
              <input id="sebitv-invite-subject" type="text" maxlength="255" autocomplete="off" spellcheck="false">
              <small>Si la persona aún no ha abierto SebiTV, copia el campo sub en la vista previa del proveedor de SebiTV en authentik para esa cuenta.</small>
            </div>
            <button type="submit" class="sebitv-pill-btn">Crear enlace de invitación</button>
          </form>` : `<p>${enabled ? 'No hay cuentas de Jellyfin aptas para invitar.' : 'Configura authentik y la URL pública HTTPS de SebiTV para crear invitaciones.'}</p>`}
        <p id="sebitv-invite-status" role="status" aria-live="polite"></p>
        <div class="sebitv-form-group" id="sebitv-invite-result" hidden>
          <label for="sebitv-invite-link">Enlace de invitación</label>
          <div class="sebitv-invite-actions">
            <input id="sebitv-invite-link" type="text" readonly>
            <button type="button" class="sebitv-pill-btn secondary" id="sebitv-invite-copy">Copiar enlace</button>
          </div>
        </div>
        <div class="sebitv-section-title">Enlaces pendientes</div>
        <div id="sebitv-invite-pending"></div>`;
      const status = content.querySelector('#sebitv-invite-status');
      const list = content.querySelector('#sebitv-invite-pending');
      const result = content.querySelector('#sebitv-invite-result');
      const link = content.querySelector('#sebitv-invite-link');
      let generatedId = '';
      const rows = new Map(pending.map((row) => [row.id, row]));
      const renderPending = () => {
        list.innerHTML = rows.size ? [...rows.values()].map((row) => `
          <div class="sebitv-invite-actions sebitv-invite-row">
            <span><strong>${esc(row.jellyfin_username)}</strong> · ${esc(row.authentik_username)}<br>
              <small>Caduca a las ${esc(new Date(row.expires_at).toLocaleTimeString([], { hour: '2-digit', minute: '2-digit' }))}</small></span>
            <button type="button" class="sebitv-pill-btn secondary" data-revoke="${esc(row.id)}">Revocar</button>
          </div>`).join('') : '<p>No hay enlaces pendientes.</p>';
      };
      renderPending();
      list.onclick = async (event) => {
        const button = event.target.closest('button[data-revoke]');
        if (!button) return;
        const id = button.dataset.revoke;
        button.disabled = true;
        try {
          await api(`/api/web-invites/${encodeURIComponent(id)}`, { method: 'DELETE' });
          rows.delete(id);
          if (generatedId === id) {
            result.hidden = true;
            link.value = '';
          }
          status.textContent = 'Invitación revocada.';
          renderPending();
        } catch (error) {
          status.textContent = error.message;
          button.disabled = false;
        }
      };
      content.querySelector('#sebitv-invite-copy').onclick = async () => {
        link.select();
        try {
          if (navigator.clipboard?.writeText) await navigator.clipboard.writeText(link.value);
          else if (!document.execCommand('copy')) throw new Error();
          status.textContent = 'Enlace copiado.';
        } catch {
          status.textContent = 'Enlace seleccionado. Usa Ctrl+C para copiarlo.';
        }
      };
      const form = content.querySelector('#sebitv-invite-form');
      if (!form) return;
      const user = form.querySelector('#sebitv-invite-user');
      const identity = form.querySelector('#sebitv-invite-identity');
      const manualGroup = form.querySelector('#sebitv-invite-manual');
      const manual = form.querySelector('#sebitv-invite-subject');
      identity.onchange = () => {
        manualGroup.hidden = identity.value !== '__manual__';
        manual.required = !manualGroup.hidden;
        if (manual.required) manual.focus();
      };
      form.onsubmit = async (event) => {
        event.preventDefault();
        const button = form.querySelector('button[type="submit"]');
        button.disabled = true;
        status.textContent = 'Creando enlace…';
        try {
          const subject = manual.required ? manual.value.trim() : identity.value;
          const created = await api('/api/web-invites', { method: 'POST', body: JSON.stringify({ userId: user.value, subject }) });
          generatedId = created.id;
          rows.set(created.id, {
            id: created.id,
            jellyfin_username: user.selectedOptions[0].textContent,
            authentik_username: manual.required ? subject : identity.selectedOptions[0].textContent,
            expires_at: created.expiresAt,
          });
          renderPending();
          link.value = created.url;
          result.hidden = false;
          status.textContent = 'Invitación creada.';
          link.focus();
        } catch (error) {
          status.textContent = error.message;
        } finally {
          button.disabled = false;
        }
      };
    } catch (error) {
      content.textContent = error.message;
    }
  }

  async function renderSettingsInModal() {
    if (state.isJellyfinAdmin !== true) {
      return renderDiscoverInModal();
    }
    state.currentView = 'settings';
    updateActiveNavTab('settings');
    const body = document.getElementById('sebitv-modal-body');
    if (!body) return;
    try {
      const [health, settings] = await Promise.all([api('/api/health'), api('/api/settings')]);
      const dot = (kind) => `<span class="sebitv-dot ${kind}"></span>`;
      body.innerHTML = `
        <button type="button" class="sebitv-pill-btn secondary" id="sebitv-goto-invitations">Invitaciones de SebiTV</button>
        <div class="sebitv-section-title" style="margin-top:4px;">${ico('settings')}<span>Estado de Servicios</span></div>
        <div style="margin-bottom:20px;">
          <span class="sebitv-status-chip">${dot(health.tmdbConfigured ? 'ok' : 'err')}<span>Catálogo TMDB</span></span>
          <span class="sebitv-status-chip">${dot(health.jellyfin?.ok ? 'ok' : 'err')}<span>Jellyfin ${esc(
            health.jellyfin?.version || ''
          )} ${health.jellyfin?.authenticated ? '(Autenticado)' : '(Sin autenticar)'}</span></span>
          <span class="sebitv-status-chip">${dot(health.qbittorrent?.ok ? 'ok' : 'err')}<span>qBittorrent ${esc(
            health.qbittorrent?.version || ''
          )}</span></span>
          <span class="sebitv-status-chip">${dot(health.tracearr?.ok ? 'ok' : 'warn')}<span>Tracearr (:${esc(
            String(health.tracearr?.port || settings.tracearrPort || 3005)
          )})</span></span>
          <span class="sebitv-status-chip">${dot(health.nyaaEnabled ? 'ok' : '')}<span>Nyaa Anime MultiSub</span></span>
          <span class="sebitv-status-chip">${dot(
            health.extStatus?.ok === true ? 'ok' : health.extStatus?.blockedByChallenge ? 'warn' : ''
          )}<span>ext.to (${esc(health.extStatus?.message || 'Listo')})</span></span>
          ${
            health.disk
              ? `<span class="sebitv-status-chip">${ico('storage', 'sm')}<span>Disco libre: <strong>${health.disk.freeGb} GB</strong> / ${health.disk.totalGb} GB (${health.disk.usedPct}% usado)</span></span>`
              : ''
          }
        </div>

        <div class="sebitv-section-title">Ajustes del Servidor</div>
        <div class="sebitv-form-group">
          <label>TMDB API Key (Gratuita — catálogo mundial en español)</label>
          <input type="text" id="sebitv-cfg-tmdb" placeholder="${
            settings.tmdbConfigured ? `Configurada (${settings.tmdbApiKeyMasked}) — escribe para reemplazar` : 'Pega aquí tu API Key o Read Token de themoviedb.org'
          }">
        </div>
        <div class="sebitv-form-group">
          <label>Cookie de sesión de ext.to (Opcional, si Cloudflare solicita verificación)</label>
          <input type="text" id="sebitv-cfg-cookie" placeholder="${
            settings.extCookieConfigured ? 'Cookie guardada — escribe para actualizar' : 'cf_clearance=...; PHPSESSID=...'
          }">
        </div>
        <div style="display:flex;gap:12px;flex-wrap:wrap;">
          <div class="sebitv-form-group" style="flex:1;min-width:min(100%, 160px);">
            <label>Capítulos a conservar hacia atrás (N - X)</label>
            <input type="number" min="0" max="10" id="sebitv-cfg-behind" value="${settings.windowBehind}">
          </div>
          <div class="sebitv-form-group" style="flex:1;min-width:min(100%, 160px);">
            <label>Capítulos a pre-descargar por delante (N + X)</label>
            <input type="number" min="0" max="10" id="sebitv-cfg-ahead" value="${settings.windowAhead}">
          </div>
        </div>

        <hr style="border:none;border-top:1px solid var(--sebi-border);margin:18px 0 14px;">
        <div class="sebitv-section-title" style="margin-bottom:6px;">Acceso Remoto Zero-Trust (Opcional — Authentik OIDC)</div>
        <p style="color:var(--sebi-muted);font-size:12px;margin-top:0;margin-bottom:12px;">
          Por defecto cualquier dominio externo recibe <code>HTTP 404</code> vacío. Al rellenar tu proveedor OIDC de Authentik, solo los navegadores invitados con permiso entrarán al servidor.
        </p>
        <div style="display:flex;gap:12px;flex-wrap:wrap;">
          <div class="sebitv-form-group" style="flex:1;min-width:min(100%, 220px);">
            <label>Authentik Client ID</label>
            <input type="text" id="sebitv-cfg-ak-id" value="${esc(settings.authentikClientId || '')}" placeholder="Client ID del proveedor OIDC en Authentik">
          </div>
          <div class="sebitv-form-group" style="flex:1;min-width:min(100%, 220px);">
            <label>Authentik Client Secret (Opcional en proveedor Público)</label>
            <input type="password" id="sebitv-cfg-ak-secret" placeholder="${
              settings.authentikSecretConfigured ? 'Guardado — escribe para reemplazar' : 'Client Secret (si el proveedor es Confidential)'
            }">
          </div>
        </div>
        <div style="display:flex;gap:12px;flex-wrap:wrap;">
          <div class="sebitv-form-group" style="flex:1;min-width:min(100%, 240px);">
            <label>URL Pública Authorize (Navegador)</label>
            <input type="text" id="sebitv-cfg-ak-auth" value="${esc(settings.authentikAuthorizeUrl || '')}" placeholder="https://auth.tudominio.com/application/o/authorize/">
          </div>
          <div class="sebitv-form-group" style="flex:1;min-width:min(100%, 200px);">
            <label>URL Interna Authentik (LAN)</label>
            <input type="text" id="sebitv-cfg-ak-int" value="${esc(settings.authentikInternalUrl || '')}" placeholder="http://192.168.1.218:9000">
          </div>
          <div class="sebitv-form-group" style="flex:1;min-width:min(100%, 160px);">
            <label>Grupo/Rol Requerido (Opcional)</label>
            <input type="text" id="sebitv-cfg-ak-grp" value="${esc(settings.authentikRequiredGroup || '')}" placeholder="Ej: sebitv">
          </div>
        </div>

        <div style="display:flex;align-items:center;gap:12px;flex-wrap:wrap;">
          <button class="sebitv-pill-btn" id="sebitv-cfg-save">${ico('check', 'sm')}<span>Guardar Ajustes</span></button>
          <span id="sebitv-cfg-msg" style="font-size:13px;color:var(--sebi-green);"></span>
        </div>

        <hr style="border:none;border-top:1px solid var(--sebi-border);margin:18px 0 14px;">
        <div class="sebitv-section-title" style="margin-bottom:6px;">Estadísticas y Tracker por Usuario (Tracearr)</div>
        <p style="color:var(--sebi-muted);font-size:12px;margin-top:0;margin-bottom:12px;">
          Panel de métricas por cuenta (tiempo visto, sesiones activas, dispositivos y descargas en tiempo real vía Tracearr SSE). En LAN abre el puerto <code>:${esc(
            String(settings.tracearrPort || 3005)
          )}</code> y conecta Jellyfin usando estos datos:
        </p>
        <div style="display:flex;gap:12px;flex-wrap:wrap;align-items:flex-end;">
          <div class="sebitv-form-group" style="flex:1;min-width:min(100%, 200px);margin-bottom:0;">
            <label>Server URL (Red interna Docker)</label>
            <input type="text" readonly value="${esc(settings.tracearrJellyfinUrl || 'http://jellyfin:8096')}" onclick="this.select()">
          </div>
          <div class="sebitv-form-group" style="flex:1.4;min-width:min(100%, 240px);margin-bottom:0;">
            <label>API Key de Jellyfin para Tracearr (Autogenerada)</label>
            <input type="text" readonly value="${esc(settings.tracearrApiKey || 'Inicia sesión como Admin para generarla')}" onclick="this.select()">
          </div>
          <a class="sebitv-pill-btn" href="${esc(
            `${window.location.protocol}//${window.location.hostname}:${settings.tracearrPort || 3005}`
          )}" target="_blank" rel="noopener noreferrer" style="text-decoration:none;height:38px;">
            ${ico('open', 'sm')}<span>Abrir Tracearr</span>
          </a>
        </div>
      `;

      body.querySelector('#sebitv-goto-invitations').onclick = renderWebInvitesInModal;
      document.getElementById('sebitv-cfg-save').onclick = async () => {
        const payload = {
          windowBehind: Number(document.getElementById('sebitv-cfg-behind').value),
          windowAhead: Number(document.getElementById('sebitv-cfg-ahead').value),
          authentikClientId: document.getElementById('sebitv-cfg-ak-id').value.trim(),
          authentikAuthorizeUrl: document.getElementById('sebitv-cfg-ak-auth').value.trim(),
          authentikInternalUrl: document.getElementById('sebitv-cfg-ak-int').value.trim(),
          authentikRequiredGroup: document.getElementById('sebitv-cfg-ak-grp').value.trim(),
        };
        const akSecretVal = document.getElementById('sebitv-cfg-ak-secret').value.trim();
        if (akSecretVal) payload.authentikClientSecret = akSecretVal;
        const tmdbVal = document.getElementById('sebitv-cfg-tmdb').value.trim();
        const cookieVal = document.getElementById('sebitv-cfg-cookie').value.trim();
        if (tmdbVal) payload.tmdbApiKey = tmdbVal;
        if (cookieVal) {
          payload.extCookie = cookieVal;
          payload.extUserAgent = navigator.userAgent;
        }

        await api('/api/settings', { method: 'POST', body: JSON.stringify(payload) });
        document.getElementById('sebitv-cfg-msg').innerHTML = `${ico('check', 'sm')} Ajustes guardados`;
        injectHomeDiscoverRows(true);
      };
    } catch (err) {
      body.innerHTML = `<p style="color:var(--sebi-red)">${esc(err.message)}</p>`;
    }
  }

  function formatStorageBytes(bytes) {
    const n = Number(bytes || 0);
    if (!Number.isFinite(n) || n <= 0) return '0 MB';
    const gb = n / 1024 ** 3;
    if (gb >= 100) return `${gb.toFixed(1)} GB`;
    if (gb >= 1) return `${gb.toFixed(2)} GB`;
    const mb = n / 1024 ** 2;
    return mb >= 1 ? `${mb.toFixed(0)} MB` : `${Math.max(1, Math.round(n / 1024))} KB`;
  }

  function formatExactDateTime(iso) {
    if (!iso) return '—';
    const d = new Date(iso);
    if (Number.isNaN(d.getTime())) return '—';
    const pad = (v) => String(v).padStart(2, '0');
    return `${pad(d.getDate())}/${pad(d.getMonth() + 1)}/${d.getFullYear()} ${pad(d.getHours())}:${pad(
      d.getMinutes()
    )}:${pad(d.getSeconds())}`;
  }

  function formatRelativeAgo(iso) {
    if (!iso) return '';
    const ms = Date.now() - Date.parse(iso);
    if (!Number.isFinite(ms) || ms < 0) return '';
    const mins = Math.floor(ms / 60000);
    if (mins < 2) return 'hace un momento';
    if (mins < 60) return `hace ${mins} min`;
    const hrs = Math.floor(mins / 60);
    if (hrs < 24) return `hace ${hrs} h`;
    const days = Math.floor(hrs / 24);
    return days === 1 ? 'hace 1 día' : `hace ${days} días`;
  }

  function renderStorageWatchedCell(entry) {
    if (entry.playingNow) {
      return `
        <div class="sebitv-st-date-main" style="color:var(--sebi-green);font-weight:600;">Viendo ahora</div>
        <div class="sebitv-st-date-sub">${esc(formatExactDateTime(entry.lastPlayedAt))}</div>
      `;
    }
    if (entry.lastPlayedAt) {
      const statusBadge = entry.played
        ? `<span class="sebitv-st-watch-tag is-watched">Visto</span>`
        : entry.playedPct > 0
          ? `<span class="sebitv-st-watch-tag is-progress">En curso ${entry.playedPct}%</span>`
          : '';
      const ago = formatRelativeAgo(entry.lastPlayedAt);
      return `
        <div class="sebitv-st-date-main">${esc(formatExactDateTime(entry.lastPlayedAt))}</div>
        <div class="sebitv-st-date-sub">${statusBadge}${ago ? `<span>${esc(ago)}</span>` : ''}</div>
      `;
    }
    if (entry.played) {
      return `
        <div class="sebitv-st-date-main">—</div>
        <div class="sebitv-st-date-sub"><span class="sebitv-st-watch-tag is-watched">Visto</span></div>
      `;
    }
    return `
      <div class="sebitv-st-date-main is-unwatched">—</div>
      <div class="sebitv-st-date-sub">Sin ver</div>
    `;
  }

  async function renderStorageInModal({ reload = true } = {}) {
    if (state.isJellyfinAdmin !== true) {
      await renderDiscoverInModal();
      return;
    }
    state.currentView = 'storage';
    updateActiveNavTab('storage');
    const body = document.getElementById('sebitv-modal-body');
    if (!body) return;

    if (reload || !state.storageUi.report) {
      body.innerHTML = `<p style="color:var(--sebi-muted);display:flex;align-items:center;gap:8px;">${ico(
        'spinner',
        'sm sebitv-spin'
      )}<span>Analizando disco, bibliotecas por usuario e historial de visualización...</span></p>`;
      try {
        state.storageUi.report = await api('/api/admin/storage');
      } catch (err) {
        body.innerHTML = `<p style="color:var(--sebi-red)">${esc(err.message)}</p>`;
        return;
      }
    }

    const report = state.storageUi.report;
    const disk = report.disk;
    const bd = report.breakdown || {};
    const users = report.users || [];
    const orphans = report.orphans || [];
    const activeDownloads = report.activeDownloads || [];

    // Mantener selección previa si sigue existiendo; si no, elegir el mayor consumidor
    const validKeys = new Set(users.map((u) => u.userId));
    if (orphans.length > 0) validKeys.add('__orphans__');
    if (activeDownloads.length > 0) validKeys.add('__active__');
    if (!state.storageUi.selectedKey || !validKeys.has(state.storageUi.selectedKey)) {
      state.storageUi.selectedKey = users[0]?.userId || (orphans.length > 0 ? '__orphans__' : null);
    }

    const totalDiskBytes = disk?.totalBytes || 1;
    const pctOf = (b) => Math.max(0, Math.min(100, (Number(b || 0) / totalDiskBytes) * 100));
    const usedPct = disk?.usedPct ?? 0;
    const usageTone = usedPct >= 85 ? 'is-danger' : usedPct >= 70 ? 'is-warn' : 'is-ok';

    const maxUserBytes = Math.max(1, ...users.map((u) => u.totalBytes || 0));

    const renderUserDetailHtml = () => {
      if (state.storageUi.selectedKey === '__orphans__') {
        if (orphans.length === 0) {
          return `<div class="sebitv-st-empty">No hay archivos huérfanos ni residuos en disco.</div>`;
        }
        return `
          <div class="sebitv-st-panel">
            <div class="sebitv-st-panel-head">
              <div>
                <div class="sebitv-st-panel-title">${ico('warning', 'sm')}<span>Archivos sin usuario asignado y residuos</span></div>
                <div class="sebitv-st-panel-sub">Ocupan <strong>${esc(formatStorageBytes(bd.orphansBytes))}</strong> en disco y ningún perfil activo los tiene enlazados.</div>
              </div>
            </div>
            <div class="sebitv-st-list">
              ${orphans
                .map((o, idx) => {
                  const canOpenCatalog = Boolean(o.tmdbId && o.mediaType);
                  const catLabel =
                    o.category === 'movies'
                      ? 'Películas'
                      : o.category === 'anime'
                        ? 'Anime'
                        : o.category === 'series'
                          ? 'Series'
                          : 'Descargas';
                  return `
                    <div class="sebitv-st-row">
                      <div class="sebitv-st-row-main">
                        ${
                          o.posterUrl
                            ? `<img class="sebitv-st-thumb" src="${esc(o.posterUrl)}" alt="">`
                            : `<div class="sebitv-st-thumb sebitv-st-thumb-ph">${ico('folder', 'sm')}</div>`
                        }
                        <div class="sebitv-st-item-info">
                          <div class="sebitv-st-item-title">
                            ${
                              canOpenCatalog
                                ? `<button type="button" class="sebitv-st-title-link" data-st-open-type="${esc(
                                    o.mediaType
                                  )}" data-st-open-tmdb="${o.tmdbId}">${esc(o.title)}</button>`
                                : `<span>${esc(o.title)}</span>`
                            }
                            ${o.year ? `<span class="sebitv-st-year">(${o.year})</span>` : ''}
                          </div>
                          <div class="sebitv-st-item-meta">
                            <span class="sebitv-st-chip">${esc(catLabel)}</span>
                            <span class="sebitv-st-chip is-warn">${esc(o.reason || 'Sin asignar')}</span>
                          </div>
                        </div>
                      </div>
                      <div class="sebitv-st-col-size">${esc(formatStorageBytes(o.sizeBytes))}</div>
                      <div class="sebitv-st-col-date">
                        <div class="sebitv-st-date-label">Descargado</div>
                        <div class="sebitv-st-date-main">${esc(formatExactDateTime(o.downloadedAt))}</div>
                      </div>
                      <div class="sebitv-st-col-date">
                        <div class="sebitv-st-date-label">Última vez visto</div>
                        <div class="sebitv-st-date-main is-unwatched">—</div>
                      </div>
                      <div class="sebitv-st-col-actions">
                        ${
                          canOpenCatalog
                            ? `<button class="sebitv-pill-btn secondary" data-st-open-type="${esc(
                                o.mediaType
                              )}" data-st-open-tmdb="${o.tmdbId}" title="Abrir ficha en catálogo">${ico(
                                'open',
                                'sm'
                              )}<span>Ficha</span></button>`
                            : ''
                        }
                        <button class="sebitv-pill-btn danger" data-st-del-orphan="${idx}" title="Eliminar definitivamente del servidor">${ico(
                          'trash',
                          'sm'
                        )}<span>Eliminar</span></button>
                      </div>
                    </div>
                  `;
                })
                .join('')}
            </div>
          </div>
        `;
      }

      if (state.storageUi.selectedKey === '__active__') {
        return `
          <div class="sebitv-st-panel">
            <div class="sebitv-st-panel-head">
              <div>
                <div class="sebitv-st-panel-title">${ico('download', 'sm')}<span>Descargas activas en curso</span></div>
                <div class="sebitv-st-panel-sub">Espacio reservado actualmente en <code>/data/downloads</code>: <strong>${esc(
                  formatStorageBytes(bd.downloadsBytes)
                )}</strong></div>
              </div>
              <button class="sebitv-pill-btn secondary" id="sebitv-st-goto-dl">${ico('download', 'sm')}<span>Ir a Descargas</span></button>
            </div>
            <div class="sebitv-st-list">
              ${
                activeDownloads.length === 0
                  ? `<div class="sebitv-st-empty">No hay descargas activas en este momento.</div>`
                  : activeDownloads
                      .map(
                        (d) => `
                  <div class="sebitv-st-row">
                    <div class="sebitv-st-row-main">
                      <div class="sebitv-st-thumb sebitv-st-thumb-ph">${ico('download', 'sm')}</div>
                      <div class="sebitv-st-item-info">
                        <div class="sebitv-st-item-title">${esc(d.title)}</div>
                        <div class="sebitv-st-item-meta">
                          <span class="sebitv-st-chip">${esc(d.statusMessage || d.status)}</span>
                          ${
                            (d.users || []).length > 0
                              ? `<span class="sebitv-st-chip">Solicitado por: ${esc(d.users.join(', '))}</span>`
                              : ''
                          }
                        </div>
                      </div>
                    </div>
                    <div class="sebitv-st-col-size">${Math.round(d.progress || 0)}%</div>
                    <div class="sebitv-st-col-actions">
                      ${
                        d.tmdbId
                          ? `<button class="sebitv-pill-btn secondary" data-st-open-type="${
                              d.kind === 'movie' ? 'movie' : 'tv'
                            }" data-st-open-tmdb="${d.tmdbId}">${ico('open', 'sm')}<span>Ficha</span></button>`
                          : ''
                      }
                    </div>
                  </div>
                `
                      )
                      .join('')
              }
            </div>
          </div>
        `;
      }

      const selectedUser = users.find((u) => u.userId === state.storageUi.selectedKey);
      if (!selectedUser) {
        return `<div class="sebitv-st-empty">Selecciona un usuario para inspeccionar su biblioteca.</div>`;
      }

      const libFilter = state.storageUi.libFilter || 'all';
      const sortBy = state.storageUi.sortBy || 'size_desc';
      const q = (state.storageUi.query || '').trim().toLowerCase();

      const sortEntries = (arr) => {
        const list = [...arr];
        if (sortBy === 'unwatched_oldest') {
          return list.sort((a, b) => {
            const aSeen = a.lastPlayedAt ? Date.parse(a.lastPlayedAt) : 0;
            const bSeen = b.lastPlayedAt ? Date.parse(b.lastPlayedAt) : 0;
            if (aSeen !== bSeen) return aSeen - bSeen; // 0 (sin ver) primero, luego los vistos hace más tiempo
            return (b.sizeBytes || 0) - (a.sizeBytes || 0);
          });
        }
        if (sortBy === 'downloaded_desc') {
          return list.sort((a, b) => (Date.parse(b.downloadedAt || 0) || 0) - (Date.parse(a.downloadedAt || 0) || 0));
        }
        if (sortBy === 'downloaded_asc') {
          return list.sort((a, b) => (Date.parse(a.downloadedAt || 0) || 0) - (Date.parse(b.downloadedAt || 0) || 0));
        }
        if (sortBy === 'title_asc') {
          return list.sort((a, b) => String(a.title || '').localeCompare(String(b.title || '')));
        }
        return list.sort((a, b) => (b.sizeBytes || 0) - (a.sizeBytes || 0));
      };

      const filterByQuery = (arr) => {
        if (!q) return arr;
        return arr.filter((it) => {
          const hay = `${it.title || ''} ${it.year || ''} ${(it.episodes || []).map((e) => e.title).join(' ')}`.toLowerCase();
          return hay.includes(q);
        });
      };

      const sections = [
        {
          key: 'movies',
          label: 'Películas',
          icon: 'movie',
          lib: selectedUser.libraries.movies,
          subCount: `${selectedUser.libraries.movies.count} ${selectedUser.libraries.movies.count === 1 ? 'película' : 'películas'}`,
        },
        {
          key: 'series',
          label: 'Series',
          icon: 'tv',
          lib: selectedUser.libraries.series,
          subCount: `${selectedUser.libraries.series.count} ${selectedUser.libraries.series.count === 1 ? 'serie' : 'series'} · ${selectedUser.libraries.series.episodeCount} caps.`,
        },
        {
          key: 'anime',
          label: 'Anime',
          icon: 'layers',
          lib: selectedUser.libraries.anime,
          subCount: `${selectedUser.libraries.anime.count} ${selectedUser.libraries.anime.count === 1 ? 'anime' : 'animes'} · ${selectedUser.libraries.anime.episodeCount} caps.`,
        },
      ].filter((s) => libFilter === 'all' || libFilter === s.key);

      const renderMovieOrShowRow = (it) => {
        const isShow = it.kind === 'series';
        const showKey = `${selectedUser.userId}:${it.itemId}`;
        const isExpanded = isShow && state.storageUi.expandedShows.has(showKey);
        const sharedNames = (it.sharedWith || []).map((s) => s.name);
        const isShared = sharedNames.length > 0;

        return `
          <div class="sebitv-st-item-block ${isExpanded ? 'is-expanded' : ''}">
            <div class="sebitv-st-row">
              <div class="sebitv-st-row-main">
                ${
                  it.posterUrl
                    ? `<img class="sebitv-st-thumb" src="${esc(it.posterUrl)}" alt="" data-st-open-type="${esc(
                        it.mediaType
                      )}" data-st-open-tmdb="${it.tmdbId}" style="cursor:pointer;">`
                    : `<div class="sebitv-st-thumb sebitv-st-thumb-ph">${ico(isShow ? 'tv' : 'movie', 'sm')}</div>`
                }
                <div class="sebitv-st-item-info">
                  <div class="sebitv-st-item-title">
                    <button type="button" class="sebitv-st-title-link" data-st-open-type="${esc(
                      it.mediaType
                    )}" data-st-open-tmdb="${it.tmdbId}">${esc(it.title)}</button>
                    ${it.year ? `<span class="sebitv-st-year">(${it.year})</span>` : ''}
                  </div>
                  <div class="sebitv-st-item-meta">
                    ${
                      isShow
                        ? `<button type="button" class="sebitv-st-expand-btn" data-st-toggle-show="${esc(showKey)}">${ico(
                            isExpanded ? 'chevronDown' : 'chevronRight',
                            'sm'
                          )}<span>${it.episodeCount} ${it.episodeCount === 1 ? 'capítulo' : 'capítulos'}</span></button>`
                        : ''
                    }
                    ${it.pinned ? `<span class="sebitv-st-chip is-accent">${ico('pin', 'sm')}<span>Fijado</span></span>` : ''}
                    ${
                      isShared
                        ? `<span class="sebitv-st-chip is-shared" title="Compartido por hardlink sin duplicar espacio físico">Compartido con ${esc(
                            sharedNames.join(', ')
                          )}</span>`
                        : `<span class="sebitv-st-chip">Exclusivo de ${esc(selectedUser.name)}</span>`
                    }
                  </div>
                </div>
              </div>

              <div class="sebitv-st-col-size">
                <div>${esc(formatStorageBytes(it.sizeBytes))}</div>
                ${
                  isShared && it.exclusiveBytes > 0
                    ? `<div class="sebitv-st-date-sub">${esc(formatStorageBytes(it.exclusiveBytes))} propios</div>`
                    : ''
                }
              </div>

              <div class="sebitv-st-col-date">
                <div class="sebitv-st-date-label">Descargado</div>
                <div class="sebitv-st-date-main">${esc(formatExactDateTime(it.downloadedAt))}</div>
                <div class="sebitv-st-date-sub">${esc(formatRelativeAgo(it.downloadedAt))}</div>
              </div>

              <div class="sebitv-st-col-date">
                <div class="sebitv-st-date-label">Última vez visto</div>
                ${renderStorageWatchedCell(it)}
              </div>

              <div class="sebitv-st-col-actions">
                <button class="sebitv-pill-btn secondary" data-st-open-type="${esc(
                  it.mediaType
                )}" data-st-open-tmdb="${it.tmdbId}" title="Abrir ficha en el catálogo para gestionar o editar">${ico(
                  'open',
                  'sm'
                )}<span>Ficha</span></button>
                ${
                  isShared
                    ? `
                  <button class="sebitv-pill-btn secondary" data-st-del-kind="${esc(it.kind)}" data-st-del-id="${
                        it.itemId
                      }" data-st-del-scope="user" data-st-del-user="${esc(selectedUser.userId)}" data-st-del-label="${esc(
                        it.title
                      )}" title="Quitar solo de la biblioteca de ${esc(selectedUser.name)} (mantiene el archivo para los demás)">
                    ${ico('close', 'sm')}<span>Quitar</span>
                  </button>
                  <button class="sebitv-pill-btn danger" data-st-del-kind="${esc(it.kind)}" data-st-del-id="${
                        it.itemId
                      }" data-st-del-scope="server" data-st-del-user="${esc(selectedUser.userId)}" data-st-del-label="${esc(
                        it.title
                      )}" data-st-del-size="${esc(formatStorageBytes(it.sizeBytes))}" title="Eliminar del servidor para todos los usuarios y liberar ${esc(
                        formatStorageBytes(it.sizeBytes)
                      )}">
                    ${ico('trash', 'sm')}<span>Servidor</span>
                  </button>
                `
                    : `
                  <button class="sebitv-pill-btn danger" data-st-del-kind="${esc(it.kind)}" data-st-del-id="${
                        it.itemId
                      }" data-st-del-scope="server" data-st-del-user="${esc(selectedUser.userId)}" data-st-del-label="${esc(
                        it.title
                      )}" data-st-del-size="${esc(formatStorageBytes(it.sizeBytes))}" title="Eliminar definitivamente del servidor y liberar ${esc(
                        formatStorageBytes(it.sizeBytes)
                      )}">
                    ${ico('trash', 'sm')}<span>Eliminar</span>
                  </button>
                `
                }
              </div>
            </div>
            ${
              isExpanded
                ? `
              <div class="sebitv-st-ep-list">
                ${(it.episodes || [])
                  .map((ep) => {
                    const epCode = `S${String(ep.seasonNumber).padStart(2, '0')}E${String(ep.episodeNumber).padStart(2, '0')}`;
                    const epShared = (ep.sharedWith || []).length > 0;
                    return `
                      <div class="sebitv-st-ep-row">
                        <div class="sebitv-st-ep-title">
                          <span class="sebitv-st-ep-code">${esc(epCode)}</span>
                          <span>${esc(ep.title || epCode)}</span>
                          ${ep.pinned ? `<span class="sebitv-st-chip is-accent">${ico('pin', 'sm')}</span>` : ''}
                          ${
                            epShared
                              ? `<span class="sebitv-st-chip is-shared">Compartido (${esc(
                                  ep.sharedWith.map((s) => s.name).join(', ')
                                )})</span>`
                              : ''
                          }
                        </div>
                        <div class="sebitv-st-ep-size">${esc(formatStorageBytes(ep.sizeBytes))}</div>
                        <div class="sebitv-st-ep-date">
                          <span class="sebitv-st-date-label">Descargado:</span>
                          <span>${esc(formatExactDateTime(ep.downloadedAt))}</span>
                        </div>
                        <div class="sebitv-st-ep-date">
                          <span class="sebitv-st-date-label">Visto:</span>
                          <span>${
                            ep.playingNow
                              ? '<strong style="color:var(--sebi-green);">Viendo ahora</strong>'
                              : ep.lastPlayedAt
                                ? esc(formatExactDateTime(ep.lastPlayedAt))
                                : '—'
                          }</span>
                        </div>
                        <div class="sebitv-st-ep-actions">
                          ${
                            epShared
                              ? `<button class="sebitv-pill-btn secondary" style="height:28px;padding:0 10px;font-size:12px;" data-st-del-kind="episode" data-st-del-id="${
                                  ep.episodeId
                                }" data-st-del-scope="user" data-st-del-user="${esc(
                                  selectedUser.userId
                                )}" data-st-del-label="${esc(`${it.title} ${epCode}`)}">Quitar</button>`
                              : ''
                          }
                          <button class="sebitv-pill-btn danger" style="height:28px;padding:0 10px;font-size:12px;" data-st-del-kind="episode" data-st-del-id="${
                            ep.episodeId
                          }" data-st-del-scope="server" data-st-del-user="${esc(
                            selectedUser.userId
                          )}" data-st-del-label="${esc(`${it.title} ${epCode}`)}" data-st-del-size="${esc(
                            formatStorageBytes(ep.sizeBytes)
                          )}" title="Eliminar capítulo del servidor">${ico('trash', 'sm')}</button>
                        </div>
                      </div>
                    `;
                  })
                  .join('')}
              </div>
            `
                : ''
            }
          </div>
        `;
      };

      const sectionsHtml = sections
        .map((sec) => {
          const filtered = sortEntries(filterByQuery(sec.lib.items || []));
          if (libFilter === 'all' && q && filtered.length === 0) return '';
          return `
            <div class="sebitv-st-lib-section">
              <div class="sebitv-st-lib-head">
                <div class="sebitv-st-lib-title">
                  ${ico(sec.icon, 'sm')}
                  <span>${esc(sec.label)} de ${esc(selectedUser.name)}</span>
                  <span class="sebitv-st-lib-count">${esc(sec.subCount)}</span>
                </div>
                <div class="sebitv-st-lib-size">${esc(formatStorageBytes(sec.lib.totalBytes))}</div>
              </div>
              ${
                filtered.length === 0
                  ? `<div class="sebitv-st-empty-mini">Sin contenido descargado en ${esc(sec.label)}${q ? ' con este filtro' : ''}.</div>`
                  : `<div class="sebitv-st-list">${filtered.map(renderMovieOrShowRow).join('')}</div>`
              }
            </div>
          `;
        })
        .join('');

      return `
        <div class="sebitv-st-panel">
          <div class="sebitv-st-panel-head">
            <div>
              <div class="sebitv-st-panel-title">
                ${ico('user', 'sm')}
                <span>Biblioteca de ${esc(selectedUser.name)}</span>
                ${selectedUser.isAdmin ? `<span class="sebitv-st-chip is-accent">Admin</span>` : ''}
              </div>
              <div class="sebitv-st-panel-sub">
                Total biblioteca: <strong>${esc(formatStorageBytes(selectedUser.totalBytes))}</strong>
                · Exclusivo propio: <strong>${esc(formatStorageBytes(selectedUser.exclusiveBytes))}</strong>
                ${
                  selectedUser.sharedBytes > 0
                    ? `· Compartido por hardlink: <strong>${esc(formatStorageBytes(selectedUser.sharedBytes))}</strong>`
                    : ''
                }
              </div>
            </div>
            <div class="sebitv-st-toolbar">
              <select class="sebitv-st-select" id="sebitv-st-sort">
                <option value="size_desc" ${sortBy === 'size_desc' ? 'selected' : ''}>Mayor tamaño</option>
                <option value="unwatched_oldest" ${sortBy === 'unwatched_oldest' ? 'selected' : ''}>Sin ver / Más antiguo sin ver</option>
                <option value="downloaded_desc" ${sortBy === 'downloaded_desc' ? 'selected' : ''}>Descargado más reciente</option>
                <option value="downloaded_asc" ${sortBy === 'downloaded_asc' ? 'selected' : ''}>Descargado más antiguo</option>
                <option value="title_asc" ${sortBy === 'title_asc' ? 'selected' : ''}>Nombre (A-Z)</option>
              </select>
              <input type="search" class="sebitv-st-search" id="sebitv-st-query" value="${esc(
                state.storageUi.query || ''
              )}" placeholder="Filtrar biblioteca...">
            </div>
          </div>

          <div class="sebitv-st-lib-tabs">
            <button type="button" class="sebitv-filter-chip ${libFilter === 'all' ? 'active' : ''}" data-st-lib="all">
              <span>Todas</span>
              <span class="sebitv-chip-num">${esc(formatStorageBytes(selectedUser.totalBytes))}</span>
            </button>
            <button type="button" class="sebitv-filter-chip ${libFilter === 'movies' ? 'active' : ''}" data-st-lib="movies">
              ${ico('movie', 'sm')}<span>Películas</span>
              <span class="sebitv-chip-num">${esc(formatStorageBytes(selectedUser.libraries.movies.totalBytes))} · ${
                selectedUser.libraries.movies.count
              }</span>
            </button>
            <button type="button" class="sebitv-filter-chip ${libFilter === 'series' ? 'active' : ''}" data-st-lib="series">
              ${ico('tv', 'sm')}<span>Series</span>
              <span class="sebitv-chip-num">${esc(formatStorageBytes(selectedUser.libraries.series.totalBytes))} · ${
                selectedUser.libraries.series.count
              }</span>
            </button>
            <button type="button" class="sebitv-filter-chip ${libFilter === 'anime' ? 'active' : ''}" data-st-lib="anime">
              ${ico('layers', 'sm')}<span>Anime</span>
              <span class="sebitv-chip-num">${esc(formatStorageBytes(selectedUser.libraries.anime.totalBytes))} · ${
                selectedUser.libraries.anime.count
              }</span>
            </button>
          </div>

          ${sectionsHtml || `<div class="sebitv-st-empty">Ningún título coincide con "${esc(state.storageUi.query)}".</div>`}
        </div>
      `;
    };

    body.innerHTML = `
      <div class="sebitv-st-top-bar">
        <div>
          <div class="sebitv-section-title" style="margin:0;">${ico('storage')}<span>Almacenamiento del Servidor</span></div>
          <div style="font-size:12px;color:var(--sebi-muted);margin-top:3px;">
            Vista exclusiva de administrador · Actualizado ${esc(formatExactDateTime(report.generatedAt))}
          </div>
        </div>
        <button class="sebitv-pill-btn secondary" id="sebitv-st-refresh">${ico('refresh', 'sm')}<span>Actualizar</span></button>
      </div>

      ${
        disk
          ? `
        <div class="sebitv-st-disk-card">
          <div class="sebitv-st-disk-nums">
            <div>
              <div class="sebitv-st-disk-big ${usageTone}">${disk.freeGb} GB libres</div>
              <div class="sebitv-st-disk-sub">Usados <strong>${disk.usedGb} GB</strong> de <strong>${disk.totalGb} GB</strong> totales (${usedPct}%)</div>
            </div>
            <div class="sebitv-st-disk-pills">
              <span class="sebitv-st-legend"><span class="sebitv-st-swatch sw-movies"></span>Películas: <strong>${esc(
                formatStorageBytes(bd.moviesBytes)
              )}</strong></span>
              <span class="sebitv-st-legend"><span class="sebitv-st-swatch sw-series"></span>Series: <strong>${esc(
                formatStorageBytes(bd.seriesBytes)
              )}</strong></span>
              <span class="sebitv-st-legend"><span class="sebitv-st-swatch sw-anime"></span>Anime: <strong>${esc(
                formatStorageBytes(bd.animeBytes)
              )}</strong></span>
              <span class="sebitv-st-legend"><span class="sebitv-st-swatch sw-dl"></span>Descargas: <strong>${esc(
                formatStorageBytes(bd.downloadsBytes)
              )}</strong></span>
              <span class="sebitv-st-legend"><span class="sebitv-st-swatch sw-sys"></span>Sistema y Docker: <strong>${esc(
                formatStorageBytes(bd.systemBytes)
              )}</strong></span>
            </div>
          </div>
          <div class="sebitv-st-bar">
            <div class="sebitv-st-bar-seg sw-movies" style="width:${pctOf(bd.moviesBytes).toFixed(2)}%" title="Películas: ${esc(
              formatStorageBytes(bd.moviesBytes)
            )}"></div>
            <div class="sebitv-st-bar-seg sw-series" style="width:${pctOf(bd.seriesBytes).toFixed(2)}%" title="Series: ${esc(
              formatStorageBytes(bd.seriesBytes)
            )}"></div>
            <div class="sebitv-st-bar-seg sw-anime" style="width:${pctOf(bd.animeBytes).toFixed(2)}%" title="Anime: ${esc(
              formatStorageBytes(bd.animeBytes)
            )}"></div>
            <div class="sebitv-st-bar-seg sw-dl" style="width:${pctOf(bd.downloadsBytes).toFixed(2)}%" title="Descargas en curso: ${esc(
              formatStorageBytes(bd.downloadsBytes)
            )}"></div>
            <div class="sebitv-st-bar-seg sw-sys" style="width:${pctOf(bd.systemBytes).toFixed(2)}%" title="SO, Docker, Jellyfin y Tracearr: ${esc(
              formatStorageBytes(bd.systemBytes)
            )}"></div>
          </div>
        </div>
      `
          : ''
      }

      <div class="sebitv-section-title" style="margin:18px 0 10px;font-size:15px;">${ico(
        'user',
        'sm'
      )}<span>Uso por Usuario</span></div>
      <div class="sebitv-st-users-grid">
        ${users
          .map((u) => {
            const active = state.storageUi.selectedKey === u.userId;
            const barPct = Math.round(((u.totalBytes || 0) / maxUserBytes) * 100);
            return `
              <button type="button" class="sebitv-st-user-card ${active ? 'active' : ''}" data-st-user="${esc(u.userId)}">
                <div class="sebitv-st-user-head">
                  <span class="sebitv-st-user-name">${esc(u.name)}${
                    u.isAdmin ? ` <span class="sebitv-st-chip is-accent">Admin</span>` : ''
                  }</span>
                  <span class="sebitv-st-user-size">${esc(formatStorageBytes(u.totalBytes))}</span>
                </div>
                <div class="sebitv-st-user-bar"><div style="width:${barPct}%"></div></div>
                <div class="sebitv-st-user-libs">
                  <span>Pelis: <strong>${esc(formatStorageBytes(u.libraries.movies.totalBytes))}</strong> (${u.counts.movies})</span>
                  <span>Series: <strong>${esc(formatStorageBytes(u.libraries.series.totalBytes))}</strong> (${u.counts.series})</span>
                  <span>Anime: <strong>${esc(formatStorageBytes(u.libraries.anime.totalBytes))}</strong> (${u.counts.anime})</span>
                </div>
                ${
                  u.sharedBytes > 0
                    ? `<div class="sebitv-st-user-share">Propios: ${esc(formatStorageBytes(u.exclusiveBytes))} · Compartidos: ${esc(
                        formatStorageBytes(u.sharedBytes)
                      )}</div>`
                    : ''
                }
              </button>
            `;
          })
          .join('')}
        ${
          orphans.length > 0
            ? `
          <button type="button" class="sebitv-st-user-card is-orphan ${
            state.storageUi.selectedKey === '__orphans__' ? 'active' : ''
          }" data-st-user="__orphans__">
            <div class="sebitv-st-user-head">
              <span class="sebitv-st-user-name">${ico('warning', 'sm')}<span>Huérfanos</span></span>
              <span class="sebitv-st-user-size">${esc(formatStorageBytes(bd.orphansBytes))}</span>
            </div>
            <div class="sebitv-st-user-libs">
              <span>${orphans.length} ${orphans.length === 1 ? 'archivo recuperable' : 'archivos recuperables'}</span>
            </div>
          </button>
        `
            : ''
        }
        ${
          activeDownloads.length > 0
            ? `
          <button type="button" class="sebitv-st-user-card is-active-dl ${
            state.storageUi.selectedKey === '__active__' ? 'active' : ''
          }" data-st-user="__active__">
            <div class="sebitv-st-user-head">
              <span class="sebitv-st-user-name">${ico('download', 'sm')}<span>Descargas en curso</span></span>
              <span class="sebitv-st-user-size">${esc(formatStorageBytes(bd.downloadsBytes))}</span>
            </div>
            <div class="sebitv-st-user-libs">
              <span>${activeDownloads.length} ${activeDownloads.length === 1 ? 'descarga activa' : 'descargas activas'}</span>
            </div>
          </button>
        `
            : ''
        }
      </div>

      ${renderUserDetailHtml()}
    `;

    const refreshBtn = document.getElementById('sebitv-st-refresh');
    if (refreshBtn) refreshBtn.onclick = () => renderStorageInModal({ reload: true });

    body.querySelectorAll('[data-st-user]').forEach((btn) => {
      btn.onclick = () => {
        state.storageUi.selectedKey = btn.getAttribute('data-st-user');
        state.storageUi.libFilter = 'all';
        state.storageUi.query = '';
        renderStorageInModal({ reload: false });
      };
    });

    body.querySelectorAll('[data-st-lib]').forEach((btn) => {
      btn.onclick = () => {
        state.storageUi.libFilter = btn.getAttribute('data-st-lib');
        renderStorageInModal({ reload: false });
      };
    });

    const sortSel = document.getElementById('sebitv-st-sort');
    if (sortSel) {
      sortSel.onchange = () => {
        state.storageUi.sortBy = sortSel.value;
        renderStorageInModal({ reload: false });
      };
    }

    const qInput = document.getElementById('sebitv-st-query');
    if (qInput) {
      qInput.oninput = () => {
        const pos = qInput.selectionStart;
        state.storageUi.query = qInput.value;
        renderStorageInModal({ reload: false }).then(() => {
          const next = document.getElementById('sebitv-st-query');
          if (next) {
            next.focus();
            if (typeof pos === 'number') next.setSelectionRange(pos, pos);
          }
        });
      };
    }

    const gotoDl = document.getElementById('sebitv-st-goto-dl');
    if (gotoDl) {
      gotoDl.onclick = () => {
        closeOverlay();
        navigateNetflixTab('downloads');
      };
    }

    body.querySelectorAll('[data-st-toggle-show]').forEach((btn) => {
      btn.onclick = () => {
        const k = btn.getAttribute('data-st-toggle-show');
        if (state.storageUi.expandedShows.has(k)) state.storageUi.expandedShows.delete(k);
        else state.storageUi.expandedShows.add(k);
        renderStorageInModal({ reload: false });
      };
    });

    body.querySelectorAll('[data-st-open-tmdb]').forEach((el) => {
      el.onclick = () => {
        const mediaType = el.getAttribute('data-st-open-type');
        const tmdbId = Number(el.getAttribute('data-st-open-tmdb'));
        if (!mediaType || !tmdbId) return;
        openTitleModal(mediaType, tmdbId, null);
      };
    });

    body.querySelectorAll('[data-st-del-kind]').forEach((btn) => {
      btn.onclick = async () => {
        const kind = btn.getAttribute('data-st-del-kind');
        const id = Number(btn.getAttribute('data-st-del-id'));
        const scope = btn.getAttribute('data-st-del-scope') || 'server';
        const targetUserId = btn.getAttribute('data-st-del-user') || '';
        const label = btn.getAttribute('data-st-del-label') || 'este contenido';
        const sizeHint = btn.getAttribute('data-st-del-size') || '';
        const msg =
          scope === 'user'
            ? `¿Quitar "${label}" únicamente de la biblioteca de este usuario? (Si nadie más lo tiene, se borrará también del disco).`
            : `¿Eliminar "${label}" definitivamente del servidor${sizeHint ? ` (${sizeHint})` : ''}? Se quitará de todos los perfiles que lo tengan.`;
        if (!window.confirm(msg)) return;

        btn.disabled = true;
        btn.innerHTML = `${ico('spinner', 'sm sebitv-spin')}`;
        try {
          const payload = { kind, scope, targetUserId };
          if (kind === 'episode') payload.episodeId = id;
          else payload.itemId = id;
          await api('/api/admin/storage/delete', {
            method: 'POST',
            body: JSON.stringify(payload),
          });
          await renderStorageInModal({ reload: true });
        } catch (err) {
          window.alert(err.message || 'No se pudo eliminar el contenido.');
          await renderStorageInModal({ reload: true });
        }
      };
    });

    body.querySelectorAll('[data-st-del-orphan]').forEach((btn) => {
      btn.onclick = async () => {
        const idx = Number(btn.getAttribute('data-st-del-orphan'));
        const o = orphans[idx];
        if (!o) return;
        const msg = `¿Eliminar "${o.title}" (${formatStorageBytes(o.sizeBytes)}) definitivamente del disco?`;
        if (!window.confirm(msg)) return;
        btn.disabled = true;
        btn.innerHTML = `${ico('spinner', 'sm sebitv-spin')}`;
        try {
          let payload;
          if (o.kind === 'movie') payload = { kind: 'movie', itemId: o.itemId, scope: 'server' };
          else if (o.kind === 'episode') payload = { kind: 'episode', episodeId: o.episodeId, scope: 'server' };
          else if (o.kind === 'orphan_download') payload = { kind: 'orphan_download', entryName: o.entryName };
          else payload = { kind: 'orphan_pool', category: o.category, folderName: o.folderName };
          await api('/api/admin/storage/delete', {
            method: 'POST',
            body: JSON.stringify(payload),
          });
          await renderStorageInModal({ reload: true });
        } catch (err) {
          window.alert(err.message || 'No se pudo eliminar el archivo.');
          await renderStorageInModal({ reload: true });
        }
      };
    });
  }

  /* =========================================================================
     5. Aplicación 100% Pura 1:1 Netflix en Home + Integración en Ajustes y Cuenta
     ========================================================================= */
  function stopNetflixHeroRotation() {
    if (state.netflixHome.heroTimer) {
      clearInterval(state.netflixHome.heroTimer);
      state.netflixHome.heroTimer = null;
    }
  }

  function renderNetflixHeroInDom(heroBox, heroList) {
    if (!heroBox || !Array.isArray(heroList) || heroList.length === 0) return;
    const nf = state.netflixHome;
    nf.heroIndex = ((nf.heroIndex % heroList.length) + heroList.length) % heroList.length;
    const slide = heroList[nf.heroIndex];
    const isMovieReady = slide.mediaType === 'movie' && (slide.localStatus === 'available' || slide.localStatus === 'cached');
    const isTvReady = slide.mediaType === 'tv' && (slide.localStatus === 'available' || slide.localStatus === 'cached');
    const isReady = isMovieReady || isTvReady;
    const brandType = slide.isAnime ? 'ANIME' : slide.mediaType === 'movie' ? 'PELÍCULA' : 'SERIE';
    const matchPct = slide.matchScore || 96;

    heroBox.innerHTML = `
      <div class="sebitv-nf-hero-bg is-active" style="background-image:url('${esc(slide.backdropUrl || slide.posterUrl || '')}')"></div>
      <div class="sebitv-nf-hero-vignette"></div>
      <div class="sebitv-nf-hero-content">
        <div class="sebitv-nf-brand-tag">
          <span class="sebitv-nf-monogram">S</span>
          <span>${brandType}</span>
        </div>
        ${
          slide.logoUrl
            ? `<img class="sebitv-nf-hero-logo" src="${esc(slide.logoUrl)}" alt="${esc(slide.title)}">`
            : `<h1 class="sebitv-nf-hero-title">${esc(slide.title)}</h1>`
        }
        ${
          slide.rank
            ? `<div class="sebitv-nf-top10-line">
                <span class="sebitv-nf-top10-box"><span>TOP</span><span>10</span></span>
                <span>N.º ${slide.rank} en SebiTV hoy</span>
              </div>`
            : ''
        }
        <div class="sebitv-nf-hero-meta">
          <span class="sebitv-nf-match">${matchPct}% para ti</span>
          ${slide.year ? `<span>${esc(slide.year)}</span>` : ''}
          <span class="sebitv-nf-hd-pill">${slide.isAnime ? 'ANIME · HD' : 'HD'}</span>
          ${(slide.genres || []).length ? `<span>${esc(slide.genres.slice(0, 2).join(' · '))}</span>` : ''}
        </div>
        <p class="sebitv-nf-hero-overview">${esc(slide.overview || 'Explora y descarga bajo demanda al instante en SebiTV.')}</p>
        <div class="sebitv-nf-hero-actions">
          ${
            isReady
              ? `<button type="button" class="sebitv-nf-btn sebitv-nf-btn-play" id="sebitv-nf-hero-primary">
                  ${ico('play', 'lg')}<span>Reproducir</span>
                </button>`
              : `<button type="button" class="sebitv-nf-btn sebitv-nf-btn-download" id="sebitv-nf-hero-primary">
                  ${ico('download')}<span>${slide.mediaType === 'movie' ? 'Descargar' : 'Ver episodios'}</span>
                </button>`
          }
          <button type="button" class="sebitv-nf-btn sebitv-nf-btn-info" id="sebitv-nf-hero-info">
            ${ico('info')}<span>Más información</span>
          </button>
          ${
            slide.localItemId
              ? `<button type="button" class="sebitv-nf-btn-circle ${slide.pinned ? 'is-active' : ''}" id="sebitv-nf-hero-pin" title="${
                  slide.pinned ? 'En Mi lista (Fijado)' : 'Añadir a Mi lista'
                }" aria-label="Mi lista">${ico(slide.pinned ? 'check' : 'add')}</button>`
              : ''
          }
        </div>
      </div>
      <div class="sebitv-nf-hero-right">
        ${
          heroList.length > 1
            ? `<div class="sebitv-nf-hero-arrows">
                <button type="button" class="sebitv-nf-btn-circle" id="sebitv-nf-hero-prev" aria-label="Anterior">${ico('chevronLeft')}</button>
                <button type="button" class="sebitv-nf-btn-circle" id="sebitv-nf-hero-next" aria-label="Siguiente">${ico('chevronRight')}</button>
              </div>`
            : ''
        }
        <div class="sebitv-nf-maturity-strip">${slide.isAnime ? 'JP · SUB ES' : 'ES · HD'}</div>
      </div>
      ${
        heroList.length > 1
          ? `<div class="sebitv-nf-hero-bars">
              ${heroList
                .map(
                  (_, idx) =>
                    `<button type="button" class="sebitv-nf-hero-bar ${idx === nf.heroIndex ? 'active' : ''}" data-hero-idx="${idx}" aria-label="Destacado ${
                      idx + 1
                    }"></button>`
                )
                .join('')}
            </div>`
          : ''
      }
    `;

    const primaryBtn = heroBox.querySelector('#sebitv-nf-hero-primary');
    if (primaryBtn) {
      primaryBtn.onclick = async () => {
        if (isMovieReady && slide.localItemId) {
          primaryBtn.disabled = true;
          primaryBtn.innerHTML = `${ico('spinner', 'sm sebitv-spin')}<span>Abriendo...</span>`;
          try {
            await syncBrowserJellyfinToken();
            const res = await api('/api/play-target', {
              method: 'POST',
              body: JSON.stringify({ mediaType: 'movie', itemId: slide.localItemId }),
            });
            if (res.jellyfinId) {
              navigateToJellyfinItem(res.jellyfinId, { autoPlay: true });
              return;
            }
          } catch {}
          primaryBtn.disabled = false;
        }
        openTitleModal(slide.mediaType, slide.tmdbId, null);
      };
    }

    const infoBtn = heroBox.querySelector('#sebitv-nf-hero-info');
    if (infoBtn) {
      infoBtn.onclick = () => openTitleModal(slide.mediaType, slide.tmdbId, null);
    }

    const pinBtn = heroBox.querySelector('#sebitv-nf-hero-pin');
    if (pinBtn && slide.localItemId) {
      pinBtn.onclick = async () => {
        const nextPinned = !slide.pinned;
        await api('/api/pin', {
          method: 'POST',
          body: JSON.stringify({ targetType: 'item', id: slide.localItemId, pinned: nextPinned }),
        });
        slide.pinned = nextPinned;
        state.netflixHome.stale = true;
        renderNetflixHeroInDom(heroBox, heroList);
      };
    }

    heroBox.querySelector('#sebitv-nf-hero-prev')?.addEventListener('click', () => {
      nf.heroIndex = (nf.heroIndex - 1 + heroList.length) % heroList.length;
      renderNetflixHeroInDom(heroBox, heroList);
    });
    heroBox.querySelector('#sebitv-nf-hero-next')?.addEventListener('click', () => {
      nf.heroIndex = (nf.heroIndex + 1) % heroList.length;
      renderNetflixHeroInDom(heroBox, heroList);
    });
    heroBox.querySelectorAll('[data-hero-idx]').forEach((bar) => {
      bar.onclick = () => {
        nf.heroIndex = Number(bar.getAttribute('data-hero-idx')) || 0;
        renderNetflixHeroInDom(heroBox, heroList);
      };
    });
  }

  function startHeroRotation(heroList) {
    stopNetflixHeroRotation();
    if (!Array.isArray(heroList) || heroList.length <= 1) return;
    state.netflixHome.heroTimer = setInterval(() => {
      if (state.netflixHome.heroPaused || state.overlayOpen || state.titleModalOpen || isVideoPlaybackActive()) return;
      const heroBox = document.getElementById('sebitv-nf-hero');
      if (!heroBox || !heroBox.isConnected) {
        stopNetflixHeroRotation();
        return;
      }
      state.netflixHome.heroIndex = (state.netflixHome.heroIndex + 1) % heroList.length;
      renderNetflixHeroInDom(heroBox, heroList);
    }, 9500);
  }

  async function renderNetflixAppView() {
    const app = document.getElementById('sebitv-nf-app');
    const data = state.netflixHome.data;
    if (!app || !data) return;

    dismissNetflixHoverPortal(true);
    stopNetflixHeroRotation();
    syncNetflixNavbarActiveState();

    const nf = state.netflixHome;
    const tab = nf.activeTab || 'home';

    if (!data.configured) {
      document.documentElement?.classList?.remove('sebitv-has-nf-hero');
      app.innerHTML = `
        <div class="sebitv-nf-page-view">
          <div class="sebitv-native-banner">
            <div>
              <strong>SebiTV listo:</strong> Añade tu <code>TMDB_API_KEY</code> gratuita para activar el catálogo mundial 1:1 Netflix.
            </div>
            ${
              state.isJellyfinAdmin === true
                ? `<button class="sebitv-pill-btn" id="sebitv-banner-cfg" data-sebitv-admin-only="1">${ico('settings', 'sm')}<span>Configurar TMDB</span></button>`
                : ''
            }
          </div>
        </div>
      `;
      const b = document.getElementById('sebitv-banner-cfg');
      if (b) b.onclick = () => openOverlay('settings');
      return;
    }

    // ── Vista Búsqueda en vivo (desde barra superior Netflix) ──
    if (tab === 'search') {
      document.documentElement?.classList?.remove('sebitv-has-nf-hero');
      const items = nf.searchItems;
      app.innerHTML = `
        <div class="sebitv-nf-page-view">
          <h1 class="sebitv-nf-page-title">Resultados para «${esc(nf.searchQuery)}»</h1>
          ${
            items === null
              ? `<div class="sebitv-nf-skel-row" style="padding:0;">${'<div class="sebitv-nf-skel-card"></div>'.repeat(5)}</div>`
              : items.length > 0
                ? `<div class="sebitv-nf-grid">${items.map((c, idx) => renderNetflixCardHtml(c, { idx })).join('')}</div>`
                : `<div class="sebitv-nf-empty-box">No se encontraron títulos que coincidan con «${esc(nf.searchQuery)}».</div>`
          }
        </div>
      `;
      bindCardClicks(app);
      return;
    }

    // ── Vista Descargas (1:1 Netflix Downloads dedicada) ──
    if (tab === 'downloads') {
      document.documentElement?.classList?.remove('sebitv-has-nf-hero');
      const readyItems = (data.downloads || []).filter((d) => d.localStatus === 'available' || d.localStatus === 'cached');
      app.innerHTML = `
        <div class="sebitv-nf-page-view">
          <h1 class="sebitv-nf-page-title">${ico('download', 'lg')}<span>Descargas</span></h1>
          <div id="sebitv-nf-downloads-active" style="margin-bottom:32px;">
            <p style="color:var(--sebi-muted)">Comprobando descargas activas...</p>
          </div>
          ${
            readyItems.length > 0
              ? `
                <div class="sebitv-nf-row-head" style="margin-bottom:14px;">
                  <h2 class="sebitv-nf-row-title">Disponibles en tu perfil (${readyItems.length})</h2>
                </div>
                <div class="sebitv-nf-grid">${readyItems.map((c, idx) => renderNetflixCardHtml(c, { idx })).join('')}</div>
              `
              : `<div class="sebitv-nf-empty-box">Cuando descargues películas, series o anime aparecerán aquí listos para reproducir al instante.</div>`
          }
        </div>
      `;
      bindCardClicks(app);
      await renderDownloadsInModal(document.getElementById('sebitv-nf-downloads-active'));
      return;
    }

    // ── Vista Mi lista (Fijados y Favoritos) ──
    if (tab === 'mylist') {
      document.documentElement?.classList?.remove('sebitv-has-nf-hero');
      const list = data.myList || [];
      app.innerHTML = `
        <div class="sebitv-nf-page-view">
          <h1 class="sebitv-nf-page-title">Mi lista</h1>
          ${
            list.length > 0
              ? `<div class="sebitv-nf-grid">${list.map((c, idx) => renderNetflixCardHtml(c, { idx })).join('')}</div>`
              : `<div class="sebitv-nf-empty-box">Aún no has añadido títulos a tu lista. Pulsa <strong>+</strong> o <strong>Fijar</strong> en cualquier serie o película para guardarla aquí.</div>`
          }
        </div>
      `;
      bindCardClicks(app);
      return;
    }

    // ── Vista Novedades populares ──
    if (tab === 'new') {
      document.documentElement?.classList?.remove('sebitv-has-nf-hero');
      const trendingSec = (data.sections || []).find((s) => s.id === 'trending');
      const newSec = (data.sections || []).find((s) => s.id === 'new');
      app.innerHTML = `
        <div class="sebitv-nf-page-view">
          <h1 class="sebitv-nf-page-title">Novedades populares</h1>
          ${renderNetflixRowHtml({ title: 'Top 10 hoy en SebiTV', items: data.top10 || [], variant: 'top10' })}
          ${trendingSec ? renderNetflixRowHtml({ title: 'En tendencia ahora', items: trendingSec.items }) : ''}
          ${newSec ? renderNetflixRowHtml({ title: 'Estrenos recientes', items: newSec.items }) : ''}
          ${data.recommended?.length ? renderNetflixRowHtml({ title: 'Recomendados para ti', subtitle: 'Basado en tu actividad', items: data.recommended }) : ''}
        </div>
      `;
      bindCardClicks(app);
      return;
    }

    // ── Vistas Categoría Netflix: Series / Películas / Anime (con subcabecera + desplegable 3 columnas Géneros) ──
    if (['series', 'movies', 'anime'].includes(tab)) {
      const catTitles = { series: 'Series', movies: 'Películas', anime: 'Anime' };
      const genres = data.genres || [];
      const activeGenreName = nf.activeGenre
        ? genres.find((g) => String(g.id) === String(nf.activeGenre))?.name || 'Género'
        : '';
      const genreDropdownHtml = `
        <div class="sebitv-nf-genre-wrap" id="sebitv-nf-genre-wrap">
          <button type="button" class="sebitv-nf-genre-btn" id="sebitv-nf-cat-genre-btn" aria-haspopup="listbox" aria-expanded="false">
            <span>${esc(activeGenreName || 'Géneros')}</span>
            <span class="sebitv-nf-genre-caret"></span>
          </button>
          <div class="sebitv-nf-genre-menu" id="sebitv-nf-cat-genre-menu" role="listbox">
            <button type="button" class="sebitv-nf-genre-opt ${!nf.activeGenre ? 'is-active' : ''}" data-genre-id="">Todos los géneros</button>
            ${genres
              .map(
                (g) =>
                  `<button type="button" class="sebitv-nf-genre-opt ${String(nf.activeGenre) === String(g.id) ? 'is-active' : ''}" data-genre-id="${esc(g.id)}">${esc(g.name)}</button>`
              )
              .join('')}
          </div>
        </div>
      `;
      const wireGenreDropdown = () => {
        const wrap = document.getElementById('sebitv-nf-genre-wrap');
        const btn = document.getElementById('sebitv-nf-cat-genre-btn');
        const menu = document.getElementById('sebitv-nf-cat-genre-menu');
        if (!wrap || !btn || !menu) return;
        btn.onclick = (ev) => {
          ev.stopPropagation();
          const open = !wrap.classList.contains('is-open');
          wrap.classList.toggle('is-open', open);
          btn.setAttribute('aria-expanded', String(open));
        };
        menu.querySelectorAll('[data-genre-id]').forEach((opt) => {
          opt.onclick = (ev) => {
            ev.stopPropagation();
            nf.activeGenre = opt.getAttribute('data-genre-id') || '';
            wrap.classList.remove('is-open');
            renderNetflixAppView();
            scrollNetflixToTop();
          };
        });
        const onDocClick = (ev) => {
          if (!wrap.isConnected) {
            document.removeEventListener('click', onDocClick);
            return;
          }
          if (!wrap.contains(ev.target)) {
            wrap.classList.remove('is-open');
            btn.setAttribute('aria-expanded', 'false');
          }
        };
        document.addEventListener('click', onDocClick);
      };

      if (nf.activeGenre) {
        document.documentElement?.classList?.remove('sebitv-has-nf-hero');
        app.innerHTML = `
          <div class="sebitv-nf-cat-bar">
            <h1 class="sebitv-nf-cat-heading">${esc(catTitles[tab])} · ${esc(activeGenreName)}</h1>
            ${genreDropdownHtml}
          </div>
          <div style="padding:10px 3.3% 72px;" id="sebitv-nf-cat-grid-slot">
            <div class="sebitv-nf-skel-row" style="padding:0;">${'<div class="sebitv-nf-skel-card"></div>'.repeat(5)}</div>
          </div>
        `;
        wireGenreDropdown();
        try {
          const resp = await api(`/api/discover?category=${encodeURIComponent(tab)}&genre=${encodeURIComponent(nf.activeGenre)}`);
          const slot = document.getElementById('sebitv-nf-cat-grid-slot');
          if (slot) {
            const items = resp.items || [];
            slot.innerHTML =
              items.length > 0
                ? `<div class="sebitv-nf-grid">${items.map((c, idx) => renderNetflixCardHtml(c, { idx })).join('')}</div>`
                : `<div class="sebitv-nf-empty-box">Sin títulos disponibles para este género.</div>`;
            bindCardClicks(slot);
          }
        } catch {}
        return;
      }

      const catHero = data.categoryHeroes?.[tab] || null;
      const mainSec = (data.sections || []).find((s) => s.id === tab);
      const matchCat = (c) =>
        tab === 'anime' ? Boolean(c.isAnime) : tab === 'movies' ? c.mediaType === 'movie' && !c.isAnime : c.mediaType === 'tv' && !c.isAnime;
      const cwCat = (data.continueWatching || []).filter(matchCat);
      const recCat = (data.recommended || []).filter(matchCat);
      const dlCat = (data.downloads || []).filter(matchCat);
      const trendCat = ((data.sections || []).find((s) => s.id === 'trending')?.items || []).filter(matchCat);
      const newCat = ((data.sections || []).find((s) => s.id === 'new')?.items || []).filter(matchCat);

      document.documentElement?.classList?.toggle('sebitv-has-nf-hero', Boolean(catHero));
      app.innerHTML = `
        <div style="position:relative;">
          <div class="sebitv-nf-cat-bar ${catHero ? 'over-hero' : ''}">
            <h1 class="sebitv-nf-cat-heading">${esc(catTitles[tab])}</h1>
            ${genreDropdownHtml}
          </div>
          ${catHero ? '<section class="sebitv-nf-hero" id="sebitv-nf-hero" aria-label="Destacado"></section>' : ''}
        </div>
        <div class="${catHero ? 'sebitv-nf-rows-stack' : 'sebitv-nf-page-view'}">
          ${cwCat.length ? renderNetflixRowHtml({ title: 'Seguir viendo', items: cwCat, variant: 'continue' }) : ''}
          ${mainSec ? renderNetflixRowHtml({ title: `${catTitles[tab]} populares`, items: mainSec.items }) : ''}
          ${trendCat.length >= 2 ? renderNetflixRowHtml({ title: 'En tendencia ahora', items: trendCat }) : ''}
          ${newCat.length >= 2 ? renderNetflixRowHtml({ title: 'Novedades recientes', items: newCat }) : ''}
          ${recCat.length ? renderNetflixRowHtml({ title: 'Recomendados para ti', items: recCat }) : ''}
          ${dlCat.length ? renderNetflixRowHtml({ title: 'Descargados en tu perfil', items: dlCat }) : ''}
        </div>
      `;
      if (catHero) {
        renderNetflixHeroInDom(document.getElementById('sebitv-nf-hero'), [catHero]);
      }
      wireGenreDropdown();
      bindCardClicks(app);
      return;
    }

    // ── Vista Inicio (100% 1:1 Netflix Home — cero "Mis contenidos", cero estructura Jellyfin) ──
    const heroList = Array.isArray(data.hero) ? data.hero : [];
    const secById = (id) => (data.sections || []).find((s) => s.id === id);
    const trendingSec = secById('trending');
    const newSec = secById('new');
    const animeSec = secById('anime');
    const seriesSec = secById('series');
    const moviesSec = secById('movies');

    document.documentElement?.classList?.toggle('sebitv-has-nf-hero', heroList.length > 0);
    app.innerHTML = `
      ${heroList.length > 0 ? '<section class="sebitv-nf-hero" id="sebitv-nf-hero" aria-label="Destacado"></section>' : ''}
      <div class="${heroList.length > 0 ? 'sebitv-nf-rows-stack' : 'sebitv-nf-page-view'}">
        ${
          data.continueWatching?.length
            ? renderNetflixRowHtml({
                title: data.userName ? `Seguir viendo para ${data.userName}` : 'Seguir viendo',
                items: data.continueWatching,
                variant: 'continue',
              })
            : ''
        }
        ${trendingSec ? renderNetflixRowHtml({ title: 'En tendencia ahora', items: trendingSec.items, exploreTab: 'new' }) : ''}
        ${data.top10?.length ? renderNetflixRowHtml({ title: 'Top 10 hoy en SebiTV', items: data.top10, variant: 'top10', exploreTab: 'new' }) : ''}
        ${
          data.recommended?.length
            ? renderNetflixRowHtml({
                title: 'Recomendados para ti',
                subtitle: 'Basado en tu actividad',
                items: data.recommended,
              })
            : ''
        }
        ${data.myList?.length ? renderNetflixRowHtml({ title: 'Mi lista', items: data.myList, exploreTab: 'mylist' }) : ''}
        ${data.downloads?.length ? renderNetflixRowHtml({ title: 'Tus descargas', items: data.downloads, exploreTab: 'downloads' }) : ''}
        ${newSec ? renderNetflixRowHtml({ title: 'Novedades populares', items: newSec.items, exploreTab: 'new' }) : ''}
        ${data.recentlyWatched?.length ? renderNetflixRowHtml({ title: 'Volver a ver', items: data.recentlyWatched }) : ''}
        ${animeSec ? renderNetflixRowHtml({ title: 'Anime popular', items: animeSec.items, exploreTab: 'anime' }) : ''}
        ${seriesSec ? renderNetflixRowHtml({ title: 'Series populares', items: seriesSec.items, exploreTab: 'series' }) : ''}
        ${moviesSec ? renderNetflixRowHtml({ title: 'Películas populares', items: moviesSec.items, exploreTab: 'movies' }) : ''}
      </div>
    `;

    if (heroList.length > 0) {
      const heroEl = document.getElementById('sebitv-nf-hero');
      renderNetflixHeroInDom(heroEl, heroList);
      heroEl?.addEventListener('mouseenter', () => {
        state.netflixHome.heroPaused = true;
      });
      heroEl?.addEventListener('mouseleave', () => {
        state.netflixHome.heroPaused = false;
      });
      startHeroRotation(heroList);
    }
    bindCardClicks(app);
  }

  /* =========================================================================
     5b. Aplicación 100% Pura 1:1 Crunchyroll (#sebitv-cr-app) + Modo Jellyfin Original
     ========================================================================= */
  function formatCrLangLabel(card) {
    if (card.isAnime) return 'Sub | Dob · Anime';
    return card.mediaType === 'movie'
      ? `Película${card.year ? ` · ${card.year}` : ''}`
      : `Serie${card.year ? ` · ${card.year}` : ''}`;
  }

  function renderCrunchyrollCardHtml(card, { variant = 'poster', rank = null, idx = 0 } = {}) {
    const cardKey = `${card.mediaType || 'movie'}:${card.tmdbId || card.jellyfinId || idx}:${variant}:${rank || ''}`;
    nfCardRegistry.set(cardKey, card);
    const isReady = Boolean(card.directPlay || card.localStatus === 'available' || card.localStatus === 'cached');
    const isMovieReady = isReady && (card.directPlay || card.mediaType === 'movie');
    const delayStyle = `style="animation-delay:${Math.min(idx * 24, 240)}ms"`;

    if (variant === 'continue') {
      const imgUrl = card.backdropUrl || card.posterUrl || '';
      const pct = Math.max(4, Math.min(100, Number(card.progressPct) || 8));
      const seriesLabel = card.title || 'Continuar viendo';
      const epLabel = card.subtitle || (card.mediaType === 'movie' ? 'Continuar película' : 'Continuar episodio');
      return `
        <article class="sebitv-cr-cw-card" data-cr-card-key="${esc(cardKey)}" ${delayStyle}>
          <div class="sebitv-cr-cw-thumb">
            ${
              imgUrl
                ? `<img src="${esc(imgUrl)}" alt="${esc(seriesLabel)}" loading="lazy">`
                : `<div class="sebitv-cr-poster-fallback">${esc(seriesLabel)}</div>`
            }
            <div class="sebitv-cr-cw-play-badge">
              <span class="sebitv-cr-cw-play-circle">${ico('play')}</span>
            </div>
            <div class="sebitv-cr-cw-progress"><span style="width:${pct}%"></span></div>
          </div>
          <div class="sebitv-cr-cw-series">${esc(seriesLabel)}</div>
          <div class="sebitv-cr-cw-title">${esc(epLabel)}</div>
          <div class="sebitv-cr-cw-meta">${esc(formatCrLangLabel(card))}</div>
        </article>
      `;
    }

    const posterImg = card.posterUrl || card.backdropUrl || '';
    const synopsis = card.overview || 'Explora los episodios y descarga bajo demanda al instante en SebiTV.';
    return `
      <article class="sebitv-cr-poster-card" data-cr-card-key="${esc(cardKey)}" ${delayStyle}>
        <div class="sebitv-cr-poster-media">
          ${
            posterImg
              ? `<img src="${esc(posterImg)}" alt="${esc(card.title)}" loading="lazy">`
              : `<div class="sebitv-cr-poster-fallback">${esc(card.title)}</div>`
          }
          ${rank ? `<span class="sebitv-cr-corner-tag is-rank">TOP ${rank}</span>` : isReady ? '<span class="sebitv-cr-corner-tag">LISTO</span>' : ''}
        </div>
        <div class="sebitv-cr-poster-footer">
          <div class="sebitv-cr-poster-title">${esc(card.title)}</div>
          <div class="sebitv-cr-poster-sub">${esc(formatCrLangLabel(card))}</div>
        </div>
        <div class="sebitv-cr-hover-overlay">
          <div class="sebitv-cr-hover-top">
            <h4 class="sebitv-cr-hover-title">${esc(card.title)}</h4>
            <div class="sebitv-cr-hover-stats">
              ${card.rating ? `<span class="sebitv-cr-rating-gold">${ico('star', 'sm')}${esc(card.rating)}</span>` : ''}
              ${card.year ? `<span>${esc(card.year)}</span>` : ''}
              <span class="sebitv-cr-tag-teal">${card.isAnime ? 'Sub | Dob' : 'HD'}</span>
            </div>
            <p class="sebitv-cr-hover-synopsis">${esc(synopsis)}</p>
          </div>
          <div class="sebitv-cr-hover-actions">
            <button
              type="button"
              class="sebitv-cr-hover-act is-primary"
              data-cr-act="${isMovieReady ? 'play' : 'info'}"
              title="${isMovieReady ? 'Reproducir' : card.mediaType === 'movie' ? 'Descargar' : 'Ver episodios'}"
              aria-label="${isMovieReady ? 'Reproducir' : 'Descargar'}"
            >${ico(isMovieReady ? 'play' : 'download', 'sm')}</button>
            ${
              card.localItemId
                ? `<button type="button" class="sebitv-cr-hover-act ${card.pinned ? 'is-saved' : ''}" data-cr-act="pin" title="${
                    card.pinned ? 'En Mi lista' : 'Añadir a Mi lista'
                  }" aria-label="Mi lista">${ico(card.pinned ? 'bookmark' : 'bookmarkOutline', 'sm')}</button>`
                : ''
            }
            ${
              card.mediaType === 'movie'
                ? `<button type="button" class="sebitv-cr-hover-act" data-cr-act="lupa" title="Elegir versión" aria-label="Elegir versión">${ico('search', 'sm')}</button>`
                : ''
            }
            <button type="button" class="sebitv-cr-hover-act" data-cr-act="info" title="Más detalles" aria-label="Más detalles" style="margin-left:auto;">${ico('info', 'sm')}</button>
          </div>
        </div>
      </article>
    `;
  }

  function renderCrunchyrollRowHtml({ title, subtitle = '', items = [], variant = 'poster', accentBar = false, exploreTab = '', ranked = false }) {
    if (!Array.isArray(items) || items.length === 0) return '';
    return `
      <section class="sebitv-cr-section">
        <div class="sebitv-cr-section-head">
          <div class="sebitv-cr-section-title-group">
            <h2 class="sebitv-cr-section-title">${esc(title)}</h2>
            ${subtitle ? `<p class="sebitv-cr-section-sub">${esc(subtitle)}</p>` : ''}
          </div>
          ${
            exploreTab
              ? `<button type="button" class="sebitv-cr-view-all" data-cr-explore="${esc(exploreTab)}"><span>Ver todo</span>${ico('chevronRight', 'sm')}</button>`
              : ''
          }
        </div>
        ${accentBar ? '<div class="sebitv-cr-accent-bar"></div>' : ''}
        <div class="sebitv-cr-track-shell">
          <button type="button" class="sebitv-cr-row-arrow prev" data-cr-scroll="-1" aria-label="Anterior">${ico('chevronLeft', 'lg')}</button>
          <div class="sebitv-cr-row-track">
            ${items
              .map((c, idx) => renderCrunchyrollCardHtml(c, { variant, rank: ranked ? idx + 1 : null, idx }))
              .join('')}
          </div>
          <button type="button" class="sebitv-cr-row-arrow next" data-cr-scroll="1" aria-label="Siguiente">${ico('chevronRight', 'lg')}</button>
        </div>
      </section>
    `;
  }

  function renderCrunchyrollSpotlightHtml(slide) {
    if (!slide) return '';
    const cardKey = `spotlight:${slide.mediaType || 'movie'}:${slide.tmdbId}`;
    nfCardRegistry.set(cardKey, slide);
    const isMovieReady = slide.mediaType === 'movie' && (slide.localStatus === 'available' || slide.localStatus === 'cached');
    const isReady = slide.localStatus === 'available' || slide.localStatus === 'cached';
    const art = slide.backdropUrl || slide.posterUrl || '';
    return `
      <section class="sebitv-cr-spotlight" data-cr-card-key="${esc(cardKey)}" id="sebitv-cr-spotlight">
        <div class="sebitv-cr-spotlight-media" style="background-image:url('${esc(art)}')"></div>
        <div class="sebitv-cr-spotlight-body">
          <div class="sebitv-cr-spotlight-eyebrow">Destacado en SebiTV · ${slide.isAnime ? 'Anime' : slide.mediaType === 'movie' ? 'Película' : 'Serie'}</div>
          <h3 class="sebitv-cr-spotlight-title">${esc(slide.title)}</h3>
          <div class="sebitv-cr-hero-meta">
            <span class="sebitv-cr-tag-teal">${esc(formatCrLangLabel(slide))}</span>
            ${slide.rating ? `<span class="sebitv-cr-rating-gold">${ico('star', 'sm')}${esc(slide.rating)}</span>` : ''}
            ${(slide.genres || []).length ? `<span>${esc(slide.genres.slice(0, 2).join(' · '))}</span>` : ''}
          </div>
          <p class="sebitv-cr-spotlight-overview">${esc(slide.overview || 'Descubre todos los episodios disponibles bajo demanda con calidad y subtítulos configurables.')}</p>
          <div class="sebitv-cr-hero-actions" style="margin-top:8px;">
            <button type="button" class="sebitv-cr-btn-primary" data-cr-act="${isMovieReady ? 'play' : 'info'}">
              ${ico(isReady ? 'play' : 'download', 'sm')}
              <span>${isReady ? 'Reproducir' : slide.mediaType === 'movie' ? 'Descargar' : 'Ver episodios'}</span>
            </button>
            ${
              slide.localItemId
                ? `<button type="button" class="sebitv-cr-btn-bookmark ${slide.pinned ? 'is-saved' : ''}" data-cr-act="pin" title="${
                    slide.pinned ? 'En Mi lista' : 'Añadir a Mi lista'
                  }" aria-label="Mi lista">${ico(slide.pinned ? 'bookmark' : 'bookmarkOutline')}</button>`
                : ''
            }
          </div>
        </div>
      </section>
    `;
  }

  function renderCrunchyrollHeroInDom(heroBox, heroList) {
    if (!heroBox || !Array.isArray(heroList) || heroList.length === 0) return;
    const nf = state.netflixHome;
    nf.heroIndex = ((nf.heroIndex % heroList.length) + heroList.length) % heroList.length;
    const slide = heroList[nf.heroIndex];
    const isMovieReady = slide.mediaType === 'movie' && (slide.localStatus === 'available' || slide.localStatus === 'cached');
    const isReady = slide.localStatus === 'available' || slide.localStatus === 'cached';

    heroBox.innerHTML = `
      <div class="sebitv-cr-hero-bg" style="background-image:url('${esc(slide.backdropUrl || slide.posterUrl || '')}')"></div>
      <div class="sebitv-cr-hero-scrim"></div>
      <div class="sebitv-cr-hero-content">
        ${
          slide.logoUrl
            ? `<img class="sebitv-cr-hero-logo" src="${esc(slide.logoUrl)}" alt="${esc(slide.title)}">`
            : `<h1 class="sebitv-cr-hero-title">${esc(slide.title)}</h1>`
        }
        <div class="sebitv-cr-hero-meta">
          <span class="sebitv-cr-tag-pill">${slide.isAnime ? 'ANIME' : slide.mediaType === 'movie' ? 'PELÍCULA' : 'SERIE'}</span>
          <span class="sebitv-cr-tag-teal">${slide.isAnime ? 'Sub | Dob' : 'ES · HD'}</span>
          ${slide.year ? `<span>• ${esc(slide.year)}</span>` : ''}
          ${slide.rating ? `<span class="sebitv-cr-rating-gold">• ${ico('star', 'sm')}${esc(slide.rating)}</span>` : ''}
          ${(slide.genres || []).length ? `<span>• ${esc(slide.genres.slice(0, 2).join(', '))}</span>` : ''}
        </div>
        <p class="sebitv-cr-hero-overview">${esc(slide.overview || 'Explora y descarga bajo demanda al instante en SebiTV.')}</p>
        <div class="sebitv-cr-hero-actions">
          <button type="button" class="sebitv-cr-btn-primary" id="sebitv-cr-hero-primary">
            ${ico(isReady ? 'play' : 'download')}
            <span>${isReady ? 'Reproducir' : slide.mediaType === 'movie' ? 'Descargar' : 'Ver episodios'}</span>
          </button>
          ${
            slide.localItemId
              ? `<button type="button" class="sebitv-cr-btn-bookmark ${slide.pinned ? 'is-saved' : ''}" id="sebitv-cr-hero-pin" title="${
                  slide.pinned ? 'En Mi lista' : 'Añadir a Mi lista'
                }" aria-label="Mi lista">${ico(slide.pinned ? 'bookmark' : 'bookmarkOutline')}</button>`
              : ''
          }
          <button type="button" class="sebitv-cr-btn-outline" id="sebitv-cr-hero-info">
            ${ico('info', 'sm')}<span>Más detalles</span>
          </button>
        </div>
      </div>
      ${
        heroList.length > 1
          ? `
            <button type="button" class="sebitv-cr-hero-arrow prev" id="sebitv-cr-hero-prev" aria-label="Anterior">${ico('chevronLeft', 'lg')}</button>
            <button type="button" class="sebitv-cr-hero-arrow next" id="sebitv-cr-hero-next" aria-label="Siguiente">${ico('chevronRight', 'lg')}</button>
            <div class="sebitv-cr-hero-pills">
              ${heroList
                .map(
                  (_, idx) =>
                    `<button type="button" class="sebitv-cr-hero-pill ${idx === nf.heroIndex ? 'active' : ''}" data-cr-hero-idx="${idx}" aria-label="Diapositiva ${
                      idx + 1
                    }"></button>`
                )
                .join('')}
            </div>
          `
          : ''
      }
    `;

    const primaryBtn = heroBox.querySelector('#sebitv-cr-hero-primary');
    if (primaryBtn) {
      primaryBtn.onclick = async () => {
        if (isMovieReady && slide.localItemId) {
          primaryBtn.disabled = true;
          primaryBtn.innerHTML = `${ico('spinner', 'sm sebitv-spin')}<span>Abriendo...</span>`;
          try {
            await syncBrowserJellyfinToken();
            const res = await api('/api/play-target', {
              method: 'POST',
              body: JSON.stringify({ mediaType: 'movie', itemId: slide.localItemId }),
            });
            if (res.jellyfinId) {
              navigateToJellyfinItem(res.jellyfinId, { autoPlay: true });
              return;
            }
          } catch {}
          primaryBtn.disabled = false;
        }
        openTitleModal(slide.mediaType, slide.tmdbId, null);
      };
    }

    heroBox.querySelector('#sebitv-cr-hero-info')?.addEventListener('click', () => {
      openTitleModal(slide.mediaType, slide.tmdbId, null);
    });

    const pinBtn = heroBox.querySelector('#sebitv-cr-hero-pin');
    if (pinBtn && slide.localItemId) {
      pinBtn.onclick = async () => {
        const nextPinned = !slide.pinned;
        await api('/api/pin', {
          method: 'POST',
          body: JSON.stringify({ targetType: 'item', id: slide.localItemId, pinned: nextPinned }),
        });
        slide.pinned = nextPinned;
        state.netflixHome.stale = true;
        renderCrunchyrollHeroInDom(heroBox, heroList);
      };
    }

    heroBox.querySelector('#sebitv-cr-hero-prev')?.addEventListener('click', () => {
      nf.heroIndex = (nf.heroIndex - 1 + heroList.length) % heroList.length;
      renderCrunchyrollHeroInDom(heroBox, heroList);
    });
    heroBox.querySelector('#sebitv-cr-hero-next')?.addEventListener('click', () => {
      nf.heroIndex = (nf.heroIndex + 1) % heroList.length;
      renderCrunchyrollHeroInDom(heroBox, heroList);
    });
    heroBox.querySelectorAll('[data-cr-hero-idx]').forEach((p) => {
      p.onclick = () => {
        nf.heroIndex = Number(p.getAttribute('data-cr-hero-idx')) || 0;
        renderCrunchyrollHeroInDom(heroBox, heroList);
      };
    });
  }

  function startCrunchyrollHeroRotation(heroList) {
    stopNetflixHeroRotation();
    if (!Array.isArray(heroList) || heroList.length <= 1) return;
    state.netflixHome.heroTimer = setInterval(() => {
      if (state.netflixHome.heroPaused || state.overlayOpen || state.titleModalOpen || isVideoPlaybackActive()) return;
      const heroBox = document.getElementById('sebitv-cr-hero');
      if (!heroBox || !heroBox.isConnected) {
        stopNetflixHeroRotation();
        return;
      }
      state.netflixHome.heroIndex = (state.netflixHome.heroIndex + 1) % heroList.length;
      renderCrunchyrollHeroInDom(heroBox, heroList);
    }, 8500);
  }

  function bindCrunchyrollInteractions(container) {
    if (!container) return;
    container.querySelectorAll('[data-cr-scroll]').forEach((btn) => {
      btn.onclick = () => {
        const dir = Number(btn.getAttribute('data-cr-scroll')) || 1;
        const track = btn.closest('.sebitv-cr-track-shell')?.querySelector('.sebitv-cr-row-track');
        if (track) track.scrollBy({ left: dir * Math.max(track.clientWidth * 0.82, 420), behavior: 'smooth' });
      };
    });
    container.querySelectorAll('[data-cr-explore]').forEach((btn) => {
      btn.onclick = () => navigateNetflixTab(btn.getAttribute('data-cr-explore'));
    });

    container.querySelectorAll('[data-cr-card-key]').forEach((el) => {
      const card = nfCardRegistry.get(el.getAttribute('data-cr-card-key'));
      if (!card) return;
      el.onclick = async (ev) => {
        const actBtn = ev.target.closest('[data-cr-act]');
        const act = actBtn?.getAttribute('data-cr-act') || (el.classList.contains('sebitv-cr-cw-card') ? 'play' : 'info');
        ev.stopPropagation();

        if (act === 'pin' && card.localItemId) {
          const nextPin = !card.pinned;
          try {
            await api('/api/pin', {
              method: 'POST',
              body: JSON.stringify({ targetType: 'item', id: card.localItemId, pinned: nextPin }),
            });
            card.pinned = nextPin;
            state.netflixHome.stale = true;
            actBtn.classList.toggle('is-saved', nextPin);
            actBtn.innerHTML = ico(nextPin ? 'bookmark' : 'bookmarkOutline', actBtn.classList.contains('sebitv-cr-hover-act') ? 'sm' : '');
          } catch {}
          return;
        }

        if (act === 'play') {
          if (card.directPlay && card.jellyfinId) {
            navigateToJellyfinItem(card.jellyfinId, { autoPlay: true });
            return;
          }
          if (card.mediaType === 'movie' && card.localItemId && (card.localStatus === 'available' || card.localStatus === 'cached')) {
            try {
              await syncBrowserJellyfinToken();
              const res = await api('/api/play-target', {
                method: 'POST',
                body: JSON.stringify({ mediaType: 'movie', itemId: card.localItemId }),
              });
              if (res?.jellyfinId) {
                navigateToJellyfinItem(res.jellyfinId, { autoPlay: true });
                return;
              }
            } catch {}
          }
        }

        if (card.tmdbId) {
          openTitleModal(card.mediaType || 'movie', Number(card.tmdbId), null, {
            autoOpenLupa: act === 'lupa' && card.mediaType === 'movie',
          });
        } else if (card.jellyfinId) {
          navigateToJellyfinItem(card.jellyfinId, { autoPlay: act === 'play' });
        }
      };
    });
  }

  async function renderCrunchyrollAppView() {
    const app = document.getElementById('sebitv-cr-app');
    const data = state.netflixHome.data;
    if (!app || !data) return;

    stopNetflixHeroRotation();
    syncCrunchyrollNavbarActiveState();

    const nf = state.netflixHome;
    const tab = nf.activeTab || 'home';

    if (!data.configured) {
      app.innerHTML = `
        <div class="sebitv-cr-page">
          <div class="sebitv-native-banner">
            <div><strong>SebiTV listo:</strong> Añade tu <code>TMDB_API_KEY</code> gratuita para activar el catálogo completo estilo Crunchyroll.</div>
            ${
              state.isJellyfinAdmin === true
                ? `<button class="sebitv-pill-btn" id="sebitv-banner-cfg" data-sebitv-admin-only="1">${ico('settings', 'sm')}<span>Configurar TMDB</span></button>`
                : ''
            }
          </div>
        </div>
      `;
      const b = document.getElementById('sebitv-banner-cfg');
      if (b) b.onclick = () => openOverlay('settings');
      return;
    }

    // ── Vista Búsqueda ──
    if (tab === 'search') {
      const items = nf.searchItems;
      app.innerHTML = `
        <div class="sebitv-cr-page">
          <div class="sebitv-cr-page-head">
            <h1 class="sebitv-cr-page-title">Resultados para «${esc(nf.searchQuery)}»</h1>
          </div>
          ${
            items === null
              ? `<div class="sebitv-nf-skel-row" style="padding:0;">${'<div class="sebitv-nf-skel-card"></div>'.repeat(5)}</div>`
              : items.length > 0
                ? `<div class="sebitv-cr-grid">${items.map((c, idx) => renderCrunchyrollCardHtml(c, { idx })).join('')}</div>`
                : `<div class="sebitv-nf-empty-box">No se encontraron títulos que coincidan con «${esc(nf.searchQuery)}».</div>`
          }
        </div>
      `;
      bindCrunchyrollInteractions(app);
      return;
    }

    // ── Vista Descargas ──
    if (tab === 'downloads') {
      const readyItems = (data.downloads || []).filter((d) => d.localStatus === 'available' || d.localStatus === 'cached');
      app.innerHTML = `
        <div class="sebitv-cr-page">
          <div class="sebitv-cr-page-head">
            <h1 class="sebitv-cr-page-title">${ico('download')}<span>Descargas</span></h1>
          </div>
          <div id="sebitv-nf-downloads-active" style="margin-bottom:34px;">
            <p style="color:var(--sebi-muted)">Comprobando descargas activas...</p>
          </div>
          ${
            readyItems.length > 0
              ? `
                <h2 class="sebitv-cr-section-title" style="margin-bottom:18px;">Disponibles en tu perfil (${readyItems.length})</h2>
                <div class="sebitv-cr-grid">${readyItems.map((c, idx) => renderCrunchyrollCardHtml(c, { idx })).join('')}</div>
              `
              : `<div class="sebitv-nf-empty-box">Cuando descargues anime, series o películas aparecerán aquí listos para reproducir al instante.</div>`
          }
        </div>
      `;
      bindCrunchyrollInteractions(app);
      await renderDownloadsInModal(document.getElementById('sebitv-nf-downloads-active'));
      return;
    }

    // ── Vista Mi Lista / Crunchylist ──
    if (tab === 'mylist') {
      const list = data.myList || [];
      app.innerHTML = `
        <div class="sebitv-cr-page">
          <div class="sebitv-cr-page-head">
            <h1 class="sebitv-cr-page-title">${ico('bookmark')}<span>Mi lista</span></h1>
          </div>
          ${
            list.length > 0
              ? `<div class="sebitv-cr-grid">${list.map((c, idx) => renderCrunchyrollCardHtml(c, { idx })).join('')}</div>`
              : `<div class="sebitv-nf-empty-box">Tu lista está vacía. Pulsa el icono de marcador en cualquier título para guardarlo aquí.</div>`
          }
        </div>
      `;
      bindCrunchyrollInteractions(app);
      return;
    }

    // ── Vistas de Exploración / Categoría / Género (Popular, Novedades, Anime, Series, Películas) ──
    if (['popular', 'new', 'anime', 'series', 'movies'].includes(tab)) {
      const titles = {
        popular: 'Lo más popular',
        new: 'Novedades de temporada',
        anime: 'Anime',
        series: 'Series',
        movies: 'Películas',
      };
      const genres = data.genres || [];
      const activeGenreObj = genres.find((g) => String(g.id) === String(nf.activeGenre));
      const catApi = tab === 'popular' ? 'trending' : tab;

      app.innerHTML = `
        <div class="sebitv-cr-page">
          <div class="sebitv-cr-page-head">
            <h1 class="sebitv-cr-page-title">${esc(titles[tab])}${activeGenreObj ? ` · ${esc(activeGenreObj.name)}` : ''}</h1>
          </div>
          <div class="sebitv-cr-genre-chips">
            <button type="button" class="sebitv-cr-chip ${!nf.activeGenre ? 'active' : ''}" data-cr-chip-genre="">Todos</button>
            ${genres
              .map(
                (g) =>
                  `<button type="button" class="sebitv-cr-chip ${String(nf.activeGenre) === String(g.id) ? 'active' : ''}" data-cr-chip-genre="${esc(
                    g.id
                  )}">${esc(g.name)}</button>`
              )
              .join('')}
          </div>
          <div id="sebitv-cr-browse-slot">
            <div class="sebitv-nf-skel-row" style="padding:0;">${'<div class="sebitv-nf-skel-card"></div>'.repeat(5)}</div>
          </div>
        </div>
      `;
      app.querySelectorAll('[data-cr-chip-genre]').forEach((chip) => {
        chip.onclick = () => {
          nf.activeGenre = chip.getAttribute('data-cr-chip-genre') || '';
          renderCrunchyrollAppView();
        };
      });

      const slot = document.getElementById('sebitv-cr-browse-slot');
      try {
        let items;
        if (!nf.activeGenre) {
          const secId = tab === 'popular' ? 'trending' : tab;
          const fromHome = (data.sections || []).find((s) => s.id === secId)?.items;
          items = fromHome && fromHome.length ? fromHome : (await api(`/api/discover?category=${encodeURIComponent(catApi)}`)).items || [];
        } else {
          const resp = await api(
            `/api/discover?category=${encodeURIComponent(tab === 'popular' ? 'all' : catApi)}&genre=${encodeURIComponent(nf.activeGenre)}`
          );
          items = resp.items || [];
        }
        if (slot) {
          slot.innerHTML =
            items.length > 0
              ? `<div class="sebitv-cr-grid">${items.map((c, idx) => renderCrunchyrollCardHtml(c, { idx })).join('')}</div>`
              : `<div class="sebitv-nf-empty-box">No hay títulos disponibles para este filtro.</div>`;
          bindCrunchyrollInteractions(slot);
        }
      } catch {
        if (slot) slot.innerHTML = '<div class="sebitv-nf-empty-box">No se pudo cargar esta categoría.</div>';
      }
      return;
    }

    // ── Vista Inicio 1:1 Crunchyroll (Hero Carousel -> Seguir viendo 16:9 -> Pósteres 2:3 -> Spotlight Editorial -> Más filas) ──
    const secById = (id) => (data.sections || []).find((s) => s.id === id);
    const trendingSec = secById('trending');
    const newSec = secById('new');
    const animeSec = secById('anime');
    const seriesSec = secById('series');
    const moviesSec = secById('movies');

    // Priorizar el catálogo con Anime destacado al principio del Hero en Crunchyroll sin perder la mezcla del servidor
    const rawHero = Array.isArray(data.hero) ? data.hero : [];
    const animeHero = data.categoryHeroes?.anime;
    const heroList = animeHero && !rawHero.some((h) => h.tmdbId === animeHero.tmdbId) ? [animeHero, ...rawHero] : rawHero;
    const spotlightSlide =
      animeSec?.items?.find((c) => c.backdropUrl && !heroList.slice(0, 1).some((h) => h.tmdbId === c.tmdbId)) ||
      data.categoryHeroes?.series ||
      trendingSec?.items?.[2] ||
      null;

    app.innerHTML = `
      ${heroList.length > 0 ? '<section class="sebitv-cr-hero" id="sebitv-cr-hero" aria-label="Destacados"></section>' : ''}
      <div class="sebitv-cr-rows-stack">
        ${
          data.continueWatching?.length
            ? renderCrunchyrollRowHtml({
                title: 'Seguir viendo',
                items: data.continueWatching,
                variant: 'continue',
              })
            : ''
        }
        ${
          data.recommended?.length
            ? renderCrunchyrollRowHtml({
                title: 'Recomendaciones principales para ti',
                subtitle: 'Seleccionadas según tu actividad reciente',
                items: data.recommended,
                accentBar: true,
              })
            : ''
        }
        ${
          animeSec?.items?.length
            ? renderCrunchyrollRowHtml({
                title: 'Anime destacado',
                subtitle: 'Temporadas, OVAs y estrenos con subtítulos estilo Crunchyroll',
                items: animeSec.items,
                accentBar: !data.recommended?.length,
                exploreTab: 'anime',
              })
            : ''
        }
        ${renderCrunchyrollSpotlightHtml(spotlightSlide)}
        ${
          data.top10?.length
            ? renderCrunchyrollRowHtml({
                title: 'Lo más popular en SebiTV',
                subtitle: 'Top 10 más buscados hoy',
                items: data.top10,
                ranked: true,
                exploreTab: 'popular',
              })
            : trendingSec?.items?.length
              ? renderCrunchyrollRowHtml({ title: 'Lo más popular', items: trendingSec.items, exploreTab: 'popular' })
              : ''
        }
        ${
          data.myList?.length
            ? renderCrunchyrollRowHtml({
                title: 'Mi lista',
                items: data.myList,
                exploreTab: 'mylist',
              })
            : ''
        }
        ${
          data.downloads?.length
            ? renderCrunchyrollRowHtml({
                title: 'Tus descargas',
                subtitle: 'Listos para reproducción instantánea en tu perfil',
                items: data.downloads,
                exploreTab: 'downloads',
              })
            : ''
        }
        ${
          newSec?.items?.length
            ? renderCrunchyrollRowHtml({
                title: 'Novedades de temporada',
                items: newSec.items,
                exploreTab: 'new',
              })
            : ''
        }
        ${
          seriesSec?.items?.length
            ? renderCrunchyrollRowHtml({
                title: 'Series populares',
                items: seriesSec.items,
                exploreTab: 'series',
              })
            : ''
        }
        ${
          moviesSec?.items?.length
            ? renderCrunchyrollRowHtml({
                title: 'Películas populares',
                items: moviesSec.items,
                exploreTab: 'movies',
              })
            : ''
        }
        ${
          data.recentlyWatched?.length
            ? renderCrunchyrollRowHtml({
                title: 'Volver a ver',
                items: data.recentlyWatched,
              })
            : ''
        }
      </div>
    `;

    if (heroList.length > 0) {
      const heroEl = document.getElementById('sebitv-cr-hero');
      renderCrunchyrollHeroInDom(heroEl, heroList);
      heroEl?.addEventListener('mouseenter', () => {
        state.netflixHome.heroPaused = true;
      });
      heroEl?.addEventListener('mouseleave', () => {
        state.netflixHome.heroPaused = false;
      });
      startCrunchyrollHeroRotation(heroList);
    }
    bindCrunchyrollInteractions(app);
  }

  /* Modo Jellyfin Original: mantiene intacto el Home nativo de Jellyfin y añade descubrimiento SebiTV limpio debajo */
  async function renderJellyfinDiscoverView() {
    const shell = document.getElementById('sebitv-jf-discover');
    const data = state.netflixHome.data;
    if (!shell || !data) return;
    const nf = state.netflixHome;
    const tab = nf.activeTab || 'home';
    const secById = (id) => (data.sections || []).find((s) => s.id === id);

    const pills = [
      { id: 'home', label: 'Tendencias' },
      { id: 'anime', label: 'Anime' },
      { id: 'series', label: 'Series' },
      { id: 'movies', label: 'Películas' },
      { id: 'mylist', label: 'Mi lista' },
      { id: 'downloads', label: 'Descargas' },
    ];

    let bodyHtml = '';
    if (tab === 'search') {
      const items = nf.searchItems;
      bodyHtml =
        items === null
          ? '<p style="color:var(--sebi-muted)">Buscando en el catálogo...</p>'
          : items.length
            ? `<div class="sebitv-cr-grid">${items.map((c, idx) => renderCrunchyrollCardHtml(c, { idx })).join('')}</div>`
            : `<div class="sebitv-nf-empty-box">Sin resultados para «${esc(nf.searchQuery)}».</div>`;
    } else if (tab === 'downloads') {
      const readyItems = (data.downloads || []).filter((d) => d.localStatus === 'available' || d.localStatus === 'cached');
      bodyHtml = `
        <div id="sebitv-nf-downloads-active" style="margin-bottom:24px;"><p style="color:var(--sebi-muted)">Comprobando descargas activas...</p></div>
        ${
          readyItems.length
            ? `<div class="sebitv-cr-grid">${readyItems.map((c, idx) => renderCrunchyrollCardHtml(c, { idx })).join('')}</div>`
            : '<div class="sebitv-nf-empty-box">No tienes títulos descargados aún.</div>'
        }
      `;
    } else if (tab === 'mylist') {
      const list = data.myList || [];
      bodyHtml = list.length
        ? `<div class="sebitv-cr-grid">${list.map((c, idx) => renderCrunchyrollCardHtml(c, { idx })).join('')}</div>`
        : '<div class="sebitv-nf-empty-box">Tu lista está vacía.</div>';
    } else {
      const sec = secById(tab === 'home' ? 'trending' : tab) || secById('trending');
      const items = sec?.items || [];
      bodyHtml = `<div class="sebitv-cr-grid">${items.map((c, idx) => renderCrunchyrollCardHtml(c, { idx })).join('')}</div>`;
    }

    shell.innerHTML = `
      <div class="sebitv-jf-discover-header">
        <h2 class="sectionTitle sectionTitle-cards" style="margin:0;">Explorar catálogo SebiTV</h2>
        <div class="sebitv-jf-discover-tools">
          <input type="text" inputmode="search" class="sebitv-jf-search-input" id="sebitv-jf-search-input" placeholder="Buscar en SebiTV..." value="${esc(
            nf.searchQuery || ''
          )}">
          ${pills
            .map(
              (p) =>
                `<button type="button" class="sebitv-pill-btn ${tab === p.id ? '' : 'secondary'}" data-jf-tab="${p.id}" style="height:34px;padding:0 14px;font-size:12.5px;">${esc(
                  p.label
                )}</button>`
            )
            .join('')}
        </div>
      </div>
      ${bodyHtml}
    `;

    shell.querySelectorAll('[data-jf-tab]').forEach((btn) => {
      btn.onclick = () => {
        nf.activeTab = btn.getAttribute('data-jf-tab');
        nf.searchQuery = '';
        renderJellyfinDiscoverView();
      };
    });
    const jSearch = shell.querySelector('#sebitv-jf-search-input');
    if (jSearch) {
      let jTimer = null;
      jSearch.oninput = () => {
        clearTimeout(jTimer);
        jTimer = setTimeout(async () => {
          const q = jSearch.value.trim();
          nf.searchQuery = q;
          if (q.length < 2) {
            if (nf.activeTab === 'search') {
              nf.activeTab = 'home';
              renderJellyfinDiscoverView();
            }
            return;
          }
          nf.activeTab = 'search';
          nf.searchItems = null;
          renderJellyfinDiscoverView();
          try {
            const resp = await api(`/api/search?q=${encodeURIComponent(q)}`);
            if (nf.searchQuery === q) {
              nf.searchItems = resp.items || [];
              renderJellyfinDiscoverView();
            }
          } catch {}
        }, 320);
      };
    }
    bindCrunchyrollInteractions(shell);
    if (tab === 'downloads') {
      await renderDownloadsInModal(document.getElementById('sebitv-nf-downloads-active'));
    }
  }

  async function renderActiveHomeView() {
    if (state.uiTheme === 'crunchyroll') {
      await renderCrunchyrollAppView();
    } else if (state.uiTheme === 'netflix') {
      await renderNetflixAppView();
    } else {
      await renderJellyfinDiscoverView();
    }
  }

  async function injectHomeDiscoverRows(force = false) {
    const hash = window.location.hash || '';
    const isHome = hash === '' || hash === '#' || hash === '#/' || hash.includes('/home') || hash.includes('home.html');
    const theme = state.uiTheme;
    document.documentElement?.classList?.toggle('sebitv-nf-home-active', isHome && theme === 'netflix');
    document.documentElement?.classList?.toggle('sebitv-cr-home-active', isHome && theme === 'crunchyroll');

    if (!isHome) {
      document.documentElement?.classList?.remove('sebitv-has-nf-hero');
      stopNetflixHeroRotation();
      dismissNetflixHoverPortal(true);
      return;
    }

    // Limpiar restos antiguos si existieran
    document.getElementById('sebitv-nf-hero-shell')?.remove();
    document.getElementById('sebitv-home-discover')?.remove();

    const homeTab =
      document.querySelector('.homeSectionsContainer') ||
      document.querySelector('#indexPage .sections') ||
      document.querySelector('.page:not(.hide) .sections');
    if (!homeTab || !homeTab.parentNode) return;

    const targetId = theme === 'crunchyroll' ? 'sebitv-cr-app' : theme === 'netflix' ? 'sebitv-nf-app' : 'sebitv-jf-discover';
    for (const otherId of ['sebitv-cr-app', 'sebitv-nf-app', 'sebitv-jf-discover']) {
      if (otherId !== targetId) document.getElementById(otherId)?.remove();
    }
    if (theme !== 'netflix') {
      document.documentElement?.classList?.remove('sebitv-has-nf-hero');
    }

    let app = document.getElementById(targetId);
    if (app && app.dataset.loaded === '1' && !force) {
      if (theme === 'netflix' && state.netflixHome.data) {
        document.documentElement?.classList?.toggle(
          'sebitv-has-nf-hero',
          Boolean(app.querySelector('#sebitv-nf-hero'))
        );
      }
      return;
    }
    if (state.netflixHome.loading && !force) return;

    if (!app) {
      app = document.createElement('div');
      app.id = targetId;
      app.className = theme === 'crunchyroll' ? 'sebitv-cr-app' : theme === 'jellyfin' ? 'sebitv-jf-discover-shell' : '';
      app.innerHTML =
        theme === 'jellyfin'
          ? '<p style="color:var(--sebi-muted)">Cargando catálogo SebiTV...</p>'
          : `
              <div class="sebitv-nf-skel-hero"></div>
              <div class="sebitv-nf-skel-row">${'<div class="sebitv-nf-skel-card"></div>'.repeat(5)}</div>
              <div class="sebitv-nf-skel-row">${'<div class="sebitv-nf-skel-card"></div>'.repeat(5)}</div>
            `;
      if (theme === 'jellyfin') {
        homeTab.insertAdjacentElement('afterend', app);
      } else {
        homeTab.parentNode.insertBefore(app, homeTab);
      }
    }

    if (state.netflixHome.data && force && app.dataset.loaded !== '1') {
      app.dataset.loaded = '1';
      await renderActiveHomeView();
      return;
    }

    state.netflixHome.loading = true;
    try {
      const data = await api('/api/netflix-home').catch(() => api('/api/discover'));
      state.netflixHome.data = data;
      app.dataset.loaded = '1';
      await renderActiveHomeView();
    } catch {
      delete app.dataset.loaded;
    } finally {
      state.netflixHome.loading = false;
    }
  }

  /* Inyectar Preferencias nativamente dentro de Ajustes (#/mypreferencesmenu) */
  async function injectEmbeddedPreferencesPanel() {
    const hash = window.location.hash || '';
    if (!/^#!?\/mypreferencesmenu\b/i.test(hash)) return;
    const host =
      document.querySelector('#myPreferencesMenuPage:not(.hide) .readOnlyContent') ||
      document.querySelector('#myPreferencesMenuPage:not(.hide) .padded-left');
    if (!host || host.querySelector('#sebitv-embedded-preferences')) return;
    const panel = document.createElement('section');
    panel.id = 'sebitv-embedded-preferences';
    panel.className = 'sebitv-embedded-panel';
    panel.innerHTML = '<p style="color:var(--sebi-muted)">Cargando preferencias...</p>';
    host.appendChild(panel);
    await renderPreferencesInModal(panel);
  }

  /* Inyectar Vincular App nativamente dentro de Cuenta / Perfil (#/userprofile) */
  async function injectEmbeddedPairAppPanel() {
    const hash = window.location.hash || '';
    if (!/^#!?\/userprofile\b/i.test(hash)) return;
    const host =
      document.querySelector('#userProfilePage:not(.hide) .padded-left.padded-right') ||
      document.querySelector('#userProfilePage:not(.hide) .readOnlyContent');
    if (!host || host.querySelector('#sebitv-embedded-pair')) return;
    const panel = document.createElement('section');
    panel.id = 'sebitv-embedded-pair';
    panel.className = 'sebitv-embedded-panel';
    panel.innerHTML = '<p style="color:var(--sebi-muted)">Cargando vinculación de aplicaciones...</p>';
    host.appendChild(panel);
    await renderPairAppInModal(panel);
  }

  function hookNativeJellyfinSearch() {
    const searchInput = document.querySelector('#searchTextInput, input[type="search"].emby-input');
    if (!searchInput || searchInput.dataset.sebitvHooked === '1') return;
    searchInput.dataset.sebitvHooked = '1';

    let timer = null;
    searchInput.addEventListener('input', () => {
      clearTimeout(timer);
      timer = setTimeout(async () => {
        const q = searchInput.value.trim();
        let box = document.getElementById('sebitv-native-search-results');
        const page = document.querySelector('#searchPage, .searchResults, .page:not(.hide)');
        if (!page) return;
        if (!box) {
          box = document.createElement('div');
          box.id = 'sebitv-native-search-results';
          box.className = 'sebitv-home-wrapper';
          page.appendChild(box);
        }
        if (q.length < 2) {
          box.innerHTML = '';
          return;
        }
        try {
          const { items } = await api(`/api/search?q=${encodeURIComponent(q)}`);
          if (!items?.length) {
            box.innerHTML = '';
            return;
          }
          box.innerHTML = `
            <div class="sebitv-nf-row-head"><h2 class="sebitv-nf-row-title">${ico('explore')}<span>Catálogo Global ("${esc(q)}")</span></h2></div>
            <div class="sebitv-nf-grid">${items.map((c, idx) => renderNetflixCardHtml(c, { idx })).join('')}</div>
          `;
          bindCardClicks(box);
        } catch {
          // Ignorar
        }
      }, 400);
    });
  }

  async function injectNativeDetailPageControls() {
    const hash = window.location.hash || '';
    if (!/^#!?\/details\b/.test(hash)) return;
    const idMatch = hash.match(/[?&]id=([a-f0-9-]{32,36})(?:&|$)/i);
    if (!idMatch) return;
    const jellyfinId = idMatch[1];

    const detailContainer = [
      ...document.querySelectorAll(
        '#itemDetailPage:not(.hide) .detailPageContent, .itemDetailPage:not(.hide) .detailPagePrimaryContent'
      ),
    ].find((el) => el.offsetParent !== null);
    if (!detailContainer) return;

    const existingBanner = detailContainer.querySelector('.sebitv-native-banner');
    if (existingBanner && existingBanner.dataset.jfid === jellyfinId) return;
    if (state.injectingDetailId === jellyfinId) return;
    state.injectingDetailId = jellyfinId;
    detailContainer.querySelectorAll('.sebitv-native-banner').forEach((b) => b.remove());

    try {
      const bridge = await api(`/api/jellyfin-bridge?jellyfinId=${encodeURIComponent(jellyfinId)}`);
      if (!detailContainer.isConnected || window.location.hash !== hash) return;
      const reportLabels = { Episode: 'Reportar capítulo', Series: 'Reportar serie', Season: 'Reportar temporada', Movie: 'Reportar película' };
      const reportLabel = reportLabels[bridge.jellyfinType];
      if (!reportLabel) return;
      const bindNativeReport = (banner, title, errorKeys = []) => {
        banner.insertAdjacentHTML('beforeend', reportButton(reportLabel, 'data-report-native'));
        banner.querySelector('[data-report-native]').onclick = () => openReportDialog({
          target: { jellyfinId }, title, label: reportLabel, view: 'details', errorKeys: [`jf:${jellyfinId}`, ...errorKeys],
        });
      };

      detailContainer.querySelectorAll('.sebitv-native-banner').forEach((b) => b.remove());
      const banner = document.createElement('div');
      banner.className = 'sebitv-native-banner';
      banner.dataset.jfid = jellyfinId;

      const item = bridge.item;
      if (!item) {
        bindNativeReport(banner, document.querySelector('.itemDetailPage:not(.hide) .itemName')?.textContent?.trim() || '');
        detailContainer.prepend(banner);
        return;
      }
      const cleanRule = cleanEmojiText(item.languageRule || '');

      if (bridge.jellyfinType === 'Episode') {
        const ep = (item.episodes || []).find(
          (e) => e.season_number === bridge.seasonNumber && e.episode_number === bridge.episodeNumber
        );
        if (!ep) {
          bindNativeReport(banner, item.title);
          detailContainer.prepend(banner);
          return;
        }

        if (ep.status === 'available' && !bridge.isVirtualInJellyfin) {
          banner.innerHTML = `
            <div><strong>SebiTV:</strong> Capítulo disponible en tu perfil (${esc(cleanRule)}).</div>
            <div style="display:flex;gap:8px;flex-wrap:wrap;">
              <button class="sebitv-pill-btn secondary" id="sebitv-nat-manage">${ico('tv', 'sm')}<span>Gestionar capítulos</span></button>
              <button class="sebitv-pill-btn danger" id="sebitv-nat-del-ep">${ico('trash', 'sm')}<span>${
                state.isJellyfinAdmin === true ? 'Desinstalar capítulo' : 'Quitar de mi perfil'
              }</span></button>
            </div>
          `;
        } else if (ep.status === 'cached') {
          banner.innerHTML = `
            <div><strong>SebiTV:</strong> Capítulo listo para reproducir (${esc(cleanRule)}).</div>
            <div style="display:flex;gap:8px;flex-wrap:wrap;">
              <button class="sebitv-pill-btn play-ready" id="sebitv-nat-play-ep">${ico('play')}<span>Play</span></button>
              <button class="sebitv-pill-btn secondary" id="sebitv-nat-manage">Ver toda la serie</button>
              ${
                state.isJellyfinAdmin === true
                  ? `<button class="sebitv-pill-btn danger" id="sebitv-nat-del-ep">${ico('trash', 'sm')}<span>Desinstalar capítulo</span></button>`
                  : ''
              }
            </div>
          `;
        } else if (
          ep.status === 'downloading' ||
          ep.status === 'searching' ||
          ep.status === 'processing' ||
          ep.status === 'queued' ||
          ep.status === 'paused'
        ) {
          banner.innerHTML = `
            <div style="display:flex;align-items:center;gap:8px;">
              ${ep.status === 'paused' ? ico('pause', 'sm') : ep.status === 'queued' ? ico('clock', 'sm') : ico('spinner', 'sm sebitv-spin')}
              <span><strong>${ep.status === 'paused' ? 'Descarga en pausa' : ep.status === 'queued' ? 'En cola' : ep.status === 'processing' ? 'Preparando capítulo' : 'Descargando capítulo'}:</strong> ${Math.round(ep.progress || 0)}% — ${esc(
                ep.status_message || ep.status
              )}.</span>
            </div>
            <div style="display:flex;gap:8px;flex-wrap:wrap;">
              <button class="sebitv-pill-btn secondary" id="sebitv-nat-manage">Ver progreso</button>
              <button class="sebitv-pill-btn danger" id="sebitv-nat-cancel-ep">${ico('close', 'sm')}<span>Cancelar</span></button>
            </div>
          `;
        } else {
          banner.innerHTML = `
            <div><strong>Capítulo bajo demanda:</strong> Descárgalo para activar la reproducción.</div>
            <div style="display:flex;gap:8px;flex-wrap:wrap;">
              <button class="sebitv-pill-btn" id="sebitv-nat-dl-ep">${ico('download', 'sm')}<span>Descargar Capítulo</span></button>
              <button class="sebitv-pill-btn secondary" id="sebitv-nat-manage">Ver toda la serie</button>
            </div>
          `;
        }

        bindNativeReport(banner, `${item.title} · T${ep.season_number} E${ep.episode_number} · ${ep.title}`, [`episode:${ep.id}`]);
        detailContainer.prepend(banner);

        const playNatBtn = banner.querySelector('#sebitv-nat-play-ep');
        if (playNatBtn) {
          playNatBtn.onclick = async () => {
            playNatBtn.disabled = true;
            playNatBtn.innerHTML = `${ico('spinner', 'sm sebitv-spin')}<span>Abriendo...</span>`;
            await syncBrowserJellyfinToken();
            const res = await api('/api/play-target', {
              method: 'POST',
              body: JSON.stringify({ mediaType: 'tv', itemId: item.id, episodeId: ep.id }),
            });
            if (res.jellyfinId) {
              navigateToJellyfinItem(res.jellyfinId, { autoPlay: true });
            } else {
              playNatBtn.disabled = false;
              playNatBtn.innerHTML = `${ico('spinner', 'sm sebitv-spin')}<span>Indexando (pulsa en 3s)</span>`;
            }
          };
        }
        const dlBtn = banner.querySelector('#sebitv-nat-dl-ep');
        if (dlBtn) {
          dlBtn.onclick = async () => {
            dlBtn.disabled = true;
            dlBtn.innerHTML = `${ico('spinner', 'sm sebitv-spin')}<span>Iniciando descarga...</span>`;
            await api('/api/download/episode', { method: 'POST', body: JSON.stringify({ episodeId: ep.id }) });
            existingBanner?.remove();
            openOverlay('detail', {
              mediaType: 'tv',
              tmdbId: item.tmdb_id,
              selectedSeason: ep.season_number,
            });
          };
        }
        const delBtn = banner.querySelector('#sebitv-nat-del-ep');
        if (delBtn) {
          delBtn.onclick = async () => {
            await api(`/api/media/episode/${ep.id}`, { method: 'DELETE' });
            window.location.reload();
          };
        }
        const cancelNatBtn = banner.querySelector('#sebitv-nat-cancel-ep');
        if (cancelNatBtn) {
          cancelNatBtn.onclick = async () => {
            cancelNatBtn.disabled = true;
            await api('/api/downloads/cancel', {
              method: 'POST',
              body: JSON.stringify({ kind: 'episode', id: ep.id }),
            });
            window.location.reload();
          };
        }
        const mgrBtn = banner.querySelector('#sebitv-nat-manage');
        if (mgrBtn) {
          mgrBtn.onclick = () =>
            openOverlay('detail', {
              mediaType: 'tv',
              tmdbId: item.tmdb_id,
              selectedSeason: ep.season_number,
            });
        }
      } else if (bridge.jellyfinType === 'Series' || bridge.jellyfinType === 'Season') {
        banner.innerHTML = `
          <div>
            <strong>SebiTV (${esc(cleanRule)}):</strong> Descarga capítulos sueltos, temporadas completas u OVAs.
          </div>
          <div style="display:flex;gap:8px;flex-wrap:wrap;">
            <button class="sebitv-pill-btn" id="sebitv-nat-open-episodes">${ico('download', 'sm')}<span>Gestionar y Descargar Capítulos</span></button>
          </div>
        `;
        bindNativeReport(banner, item.title);
        detailContainer.prepend(banner);
        banner.querySelector('#sebitv-nat-open-episodes').onclick = () =>
          openOverlay('detail', {
            mediaType: 'tv',
            tmdbId: item.tmdb_id,
            selectedSeason: bridge.seasonNumber ?? null,
          });
      } else if (bridge.jellyfinType === 'Movie') {
        banner.innerHTML = `
          <div>
            <strong>SebiTV (${esc(cleanRule)}):</strong> Película disponible en tu servidor.
          </div>
          <div style="display:flex;gap:8px;flex-wrap:wrap;">
            <button class="sebitv-pill-btn ${item.pinned ? 'pinned' : 'secondary'}" id="sebitv-nat-pin-mov">
              ${ico('pin', 'sm')}<span>${item.pinned ? 'Película Fijada' : 'Fijar Película'}</span>
            </button>
            <button class="sebitv-pill-btn danger" id="sebitv-nat-del-mov">${ico('trash', 'sm')}<span>${
              state.isJellyfinAdmin === true ? 'Desinstalar Película' : 'Quitar de mi perfil'
            }</span></button>
          </div>
        `;
        bindNativeReport(banner, item.title, [`item:${item.id}`, `tmdb:${item.tmdb_id}`]);
        detailContainer.prepend(banner);
        banner.querySelector('#sebitv-nat-pin-mov').onclick = async () => {
          await api('/api/pin', {
            method: 'POST',
            body: JSON.stringify({ targetType: 'item', id: item.id, pinned: !item.pinned }),
          });
          window.location.reload();
        };
        const natDelMovBtn = banner.querySelector('#sebitv-nat-del-mov');
        if (natDelMovBtn) {
          natDelMovBtn.onclick = async () => {
            await api(`/api/media/movie/${item.id}`, { method: 'DELETE' });
            window.location.hash = '#/home';
          };
        }
      }
    } catch {
      // Ignorar errores transitorios
    } finally {
      if (state.injectingDetailId === jellyfinId) {
        state.injectingDetailId = null;
      }
    }
  }

  function syncPlayerReport() {
    const alert = [...document.querySelectorAll('dialog[open].formDialog')].find((dialog) =>
      /^(error de reproducci[oó]n|playback error)$/i.test(dialog.querySelector('.formDialogHeaderTitle')?.textContent?.trim() || ''));
    const detailsId = /^#!?\/details\b/.test(window.location.hash)
      ? new URLSearchParams(window.location.hash.split('?')[1]).get('id') : null;
    const alertId = reportPlaybackId || detailsId;
    const actions = alert?.querySelector('.formDialogFooter');
    if (actions && alertId && getCurrentJellyfinCredentials().token && !actions.querySelector('[data-report-playback-error]')) {
      actions.insertAdjacentHTML('beforeend', reportButton('Reportar reproducción', 'data-report-playback-error'));
      actions.querySelector('[data-report-playback-error]').onclick = () => {
        const errorText = alert.querySelector('.dialogContentInner')?.textContent?.trim();
        if (errorText) rememberReportError(`jf:${alertId}`, errorText.slice(0, 400));
        openReportDialog({
          target: { jellyfinId: alertId }, title: '', label: 'Reportar reproducción', view: 'player', errorKeys: [`jf:${alertId}`],
        });
      };
    }

    const existing = document.getElementById('sebitv-report-player');
    if (!/^#!?\/video\b/.test(window.location.hash) || !getCurrentJellyfinCredentials().token) {
      existing?.remove();
      return;
    }
    const controls = document.querySelector('#videoOsdPage .osdControls .buttons') || document.querySelector('.osdControls');
    if (!controls || controls.querySelector('#sebitv-report-player')) return;
    const video = document.querySelector('video.htmlvideoplayer');
    const id = video?.currentSrc?.match(/\/Videos\/([a-f0-9-]{32,36})\//i)?.[1] || reportPlaybackId;
    if (!id) return;
    existing?.remove();
    controls.insertAdjacentHTML('beforeend', reportButton('Reportar reproducción', 'id="sebitv-report-player"', true));
    controls.querySelector('#sebitv-report-player').onclick = () => {
      const playerVideo = document.querySelector('video.htmlvideoplayer');
      const jellyfinId = playerVideo?.currentSrc?.match(/\/Videos\/([a-f0-9-]{32,36})\//i)?.[1] || reportPlaybackId;
      if (!jellyfinId) return;
      if (playerVideo?.error) rememberReportError(`jf:${jellyfinId}`, `Error del reproductor HTML · código ${playerVideo.error.code}`);
      openReportDialog({
        target: { jellyfinId }, title: document.querySelector('#videoOsdPage .osdTitle')?.textContent?.trim() || '',
        label: 'Reportar reproducción', view: 'player', errorKeys: [`jf:${jellyfinId}`],
      });
    };
  }

  document.addEventListener('error', (event) => {
    if (!(event.target instanceof HTMLVideoElement) || !event.target.error) return;
    const jellyfinId = event.target.currentSrc?.match(/\/Videos\/([a-f0-9-]{32,36})\//i)?.[1] || reportPlaybackId;
    if (jellyfinId) rememberReportError(`jf:${jellyfinId}`, `Error del reproductor HTML · código ${event.target.error.code}`);
  }, true);

  /* =========================================================================
     5b. SebiMejora — Control en vivo dentro del reproductor web (Solo PC)
     ========================================================================= */
  const SEBIMEJORA_CAT_LABELS = { movies: 'Película', series: 'Serie', anime: 'Anime' };
  const SEBIMEJORA_CAT_PLURAL = { movies: 'Películas', series: 'Series', anime: 'Anime' };
  const SEBIMEJORA_FPS_OPTS = [
    { v: 'original', l: 'Original (Apagado)' },
    { v: '60', l: 'Fluido (60 FPS)' },
    { v: '120', l: 'Muy fluido (120 FPS)' },
    { v: 'display', l: 'Hz de pantalla' },
  ];
  const SEBIMEJORA_QUAL_OPTS = [
    { v: 'original', l: 'Original' },
    { v: '1080p', l: '1080p (Full HD)' },
    { v: '1440p', l: '2K (1440p)' },
    { v: '2160p', l: '4K (2160p)' },
    { v: 'screen', l: 'Resolución de tu pantalla' },
  ];

  const sebiMejoraRuntime = {
    cap: null,
    engine: null,
    savedPrefs: null,
    prefsLoadedForUser: '',
    activeVideo: null,
    activeItemId: '',
    initKey: '',
    popoverOpen: false,
    telemetry: null,
    session: {
      category: 'movies',
      fps: 'original',
      quality: 'original',
      lastActiveFps: '60',
      lastActiveQuality: '1080p',
    },
  };

  async function ensureSebiMejoraReady() {
    if (!isQuickPcBrowser()) return null;
    const apiMod = await loadSebiMejora();
    if (!apiMod) return null;
    if (!sebiMejoraRuntime.cap) {
      sebiMejoraRuntime.cap = await apiMod.probeCapability();
    }
    const creds = getCurrentJellyfinCredentials();
    if (creds.token && sebiMejoraRuntime.prefsLoadedForUser !== (creds.userId || 'anon')) {
      try {
        const res = await api('/api/preferences');
        if (res?.preferences?.sebiMejora) {
          sebiMejoraRuntime.savedPrefs = res.preferences.sebiMejora;
          sebiMejoraRuntime.prefsLoadedForUser = creds.userId || 'anon';
        }
      } catch {}
    }
    return apiMod;
  }

  async function resolvePlayingMediaCategory(itemId) {
    const cleanId = String(itemId || '').replace(/-/g, '').toLowerCase();
    if (cleanId && playbackCategories.has(cleanId)) {
      return playbackCategories.get(cleanId);
    }
    const creds = getCurrentJellyfinCredentials();
    if (!cleanId || !creds.token || !creds.userId) return 'movies';
    try {
      const r = await window.fetch(
        `${window.location.origin}/Users/${encodeURIComponent(creds.userId)}/Items/${encodeURIComponent(itemId)}?Fields=Path,Genres`,
        { headers: { 'X-Emby-Token': creds.token } }
      );
      if (r.ok) {
        const info = await r.json();
        const p = String(info?.Path || '').replace(/\\/g, '/').toLowerCase();
        const genres = Array.isArray(info?.Genres) ? info.Genres.map((g) => String(g).toLowerCase()) : [];
        let cat = 'movies';
        if (p.includes('/anime/') || genres.includes('anime')) cat = 'anime';
        else if (p.includes('/series/') || info?.Type === 'Episode' || info?.Type === 'Series') cat = 'series';
        else if (p.includes('/movies/') || info?.Type === 'Movie') cat = 'movies';
        rememberPlaybackCategory(itemId, cat);
        return cat;
      }
    } catch {}
    return 'movies';
  }

  function updateSebiMejoraButtonVisual() {
    const btn = document.getElementById('sebitv-sebimejora-btn');
    if (!btn) return;
    const cap = sebiMejoraRuntime.cap;
    const isActive =
      Boolean(cap?.supported) &&
      (sebiMejoraRuntime.session.fps !== 'original' || sebiMejoraRuntime.session.quality !== 'original');
    const isStruggling = Boolean(isActive && sebiMejoraRuntime.telemetry?.gpuStruggling);
    const isUnsupported = Boolean(cap && !cap.supported);

    btn.classList.toggle('is-active', isActive);
    btn.classList.toggle('is-warning', isStruggling);
    btn.classList.toggle('is-unsupported', isUnsupported);
    const nextTitle = isUnsupported
      ? cap.message || 'SebiMejora no compatible en este ordenador'
      : isActive
        ? `SebiMejora activa (${SEBIMEJORA_CAT_LABELS[sebiMejoraRuntime.session.category] || 'Vídeo'})`
        : 'SebiMejora (Fluidez y Calidad en tu PC)';
    if (btn.title !== nextTitle) btn.title = nextTitle;
  }

  function updateSebiMejoraTelemetryDom() {
    const pop = document.getElementById('sebitv-sebimejora-popover');
    if (!pop || !sebiMejoraRuntime.popoverOpen) return;
    const telBox = pop.querySelector('#sebitv-sm-telemetry');
    const warnBox = pop.querySelector('#sebitv-sm-gpu-warn');
    if (!telBox) return;
    const t = sebiMejoraRuntime.telemetry;
    const isActive =
      Boolean(sebiMejoraRuntime.cap?.supported) &&
      (sebiMejoraRuntime.session.fps !== 'original' || sebiMejoraRuntime.session.quality !== 'original');
    if (!isActive || !t) {
      if (!telBox.hidden) telBox.hidden = true;
      if (warnBox && !warnBox.hidden) warnBox.hidden = true;
      return;
    }
    if (telBox.hidden) telBox.hidden = false;
    const modelLabel =
      t.fpsMode === 'original'
        ? 'Sin interpolación'
        : t.modelStatus === 'ready'
          ? 'RIFE 4.25 IA'
          : t.modelStatus === 'loading'
            ? 'Cargando RIFE 4.25…'
            : 'Flujo óptico WebGPU';
    const fpsText =
      t.fpsMode === 'original'
        ? `${t.sourceFps || 24} FPS (Original)`
        : `${t.measuredFps || '—'} FPS reales${t.displayHz ? ` · Pantalla ${t.displayHz} Hz` : ''}`;
    const resText =
      t.videoWidth && t.outWidth
        ? `${t.videoWidth}×${t.videoHeight} → ${t.outWidth}×${t.outHeight} · ${t.upscalerName}`
        : t.upscalerName;
    const nextSummary = `${fpsText}\n${resText}\nMotor: ${modelLabel}`;
    if (telBox.dataset.prev !== nextSummary) {
      telBox.dataset.prev = nextSummary;
      telBox.innerHTML = `
        <div class="sebitv-sm-tel-row"><span>Fluidez</span><strong>${esc(fpsText)}</strong></div>
        <div class="sebitv-sm-tel-row"><span>Imagen</span><strong>${esc(resText)}</strong></div>
        <div class="sebitv-sm-tel-row"><span>Motor PC</span><strong>${esc(modelLabel)}</strong></div>
      `;
    }
    if (warnBox) {
      const showWarn = Boolean(t.gpuStruggling);
      if (warnBox.hidden === showWarn) warnBox.hidden = !showWarn;
      if (showWarn) {
        const msg = `Tu GPU va justa con este ajuste (${t.measuredFps} FPS reales frente a ${t.targetFps} FPS). Mantenemos tu selección.`;
        if (warnBox.dataset.prev !== msg) {
          warnBox.dataset.prev = msg;
          warnBox.textContent = msg;
        }
      }
    }
  }

  async function applySebiMejoraLiveSession() {
    updateSebiMejoraButtonVisual();
    const video = document.querySelector('video.htmlvideoplayer');
    if (!video || !sebiMejoraRuntime.cap?.supported) return;
    const apiMod = await loadSebiMejora();
    if (!apiMod) return;
    if (!sebiMejoraRuntime.engine) {
      sebiMejoraRuntime.engine = apiMod.createEngine({
        apiBase: API_BASE,
        onTelemetry: (tel) => {
          sebiMejoraRuntime.telemetry = tel;
          updateSebiMejoraButtonVisual();
          updateSebiMejoraTelemetryDom();
        },
      });
    }
    const { category, fps, quality } = sebiMejoraRuntime.session;
    try {
      await sebiMejoraRuntime.engine.attach(video, { category, fps, quality });
    } catch (err) {
      console.warn('[SebiMejora] Error iniciando motor WebGPU:', err?.message || err);
    }
  }

  function closeSebiMejoraPopover() {
    sebiMejoraRuntime.popoverOpen = false;
    document.getElementById('sebitv-sebimejora-popover')?.remove();
  }

  function renderSebiMejoraPopover() {
    document.getElementById('sebitv-sebimejora-popover')?.remove();
    const cap = sebiMejoraRuntime.cap || { isPcBrowser: true, supported: false, message: 'Tu ordenador no es compatible con SebiMejora.' };
    const { category, fps, quality } = sebiMejoraRuntime.session;
    const supported = Boolean(cap.supported);
    const active = supported && (fps !== 'original' || quality !== 'original');

    const pop = document.createElement('div');
    pop.id = 'sebitv-sebimejora-popover';
    pop.className = `sebitv-sm-popover ${supported ? '' : 'is-unsupported'}`;
    pop.setAttribute('role', 'dialog');
    pop.setAttribute('aria-label', 'SebiMejora');
    pop.innerHTML = `
      <div class="sebitv-sm-pop-head">
        <div class="sebitv-sm-pop-title">
          ${ico('sparkle', 'sm')}
          <strong>SebiMejora</strong>
          <span class="sebitv-sm-pill">En tu PC</span>
          <span class="sebitv-sm-cat-badge">${esc(SEBIMEJORA_CAT_LABELS[category] || 'Vídeo')}</span>
        </div>
        <button type="button" class="sebitv-sm-pop-close" id="sebitv-sm-pop-close" aria-label="Cerrar">${ico('close', 'sm')}</button>
      </div>
      ${
        !supported
          ? `<div class="sebitv-sm-notice" role="status">${ico('warning', 'sm')}<span>${esc(
              cap.message || 'Tu ordenador o navegador no es compatible con SebiMejora.'
            )}</span></div>`
          : ''
      }
      <label class="sebitv-sm-toggle-row ${supported ? '' : 'is-disabled'}">
        <span>Activar SebiMejora en este vídeo</span>
        <input type="checkbox" id="sebitv-sm-live-toggle" ${active ? 'checked' : ''} ${supported ? '' : 'disabled'}>
      </label>
      <div class="sebitv-sm-pop-fields">
        <div class="sebitv-form-group" style="margin-bottom:10px;">
          <label for="sebitv-sm-live-fps">Fluidez (FPS / Hercios)</label>
          <select class="sebitv-select" id="sebitv-sm-live-fps" ${supported ? '' : 'disabled'}>
            ${SEBIMEJORA_FPS_OPTS.map((o) => `<option value="${esc(o.v)}" ${o.v === fps ? 'selected' : ''}>${esc(o.l)}</option>`).join('')}
          </select>
        </div>
        <div class="sebitv-form-group" style="margin-bottom:0;">
          <label for="sebitv-sm-live-quality">Calidad / Reescalado</label>
          <select class="sebitv-select" id="sebitv-sm-live-quality" ${supported ? '' : 'disabled'}>
            ${SEBIMEJORA_QUAL_OPTS.map((o) => `<option value="${esc(o.v)}" ${o.v === quality ? 'selected' : ''}>${esc(o.l)}</option>`).join('')}
          </select>
        </div>
      </div>
      <div class="sebitv-sm-telemetry" id="sebitv-sm-telemetry" hidden></div>
      <div class="sebitv-sm-gpu-warn" id="sebitv-sm-gpu-warn" role="status" hidden></div>
      <div class="sebitv-sm-pop-foot">
        <span class="sebitv-sm-pop-hint" id="sebitv-sm-save-status">Solo para este vídeo</span>
        <button type="button" class="sebitv-pill-btn secondary" id="sebitv-sm-save-pref" ${supported ? '' : 'disabled'}>
          Guardar en preferencias
        </button>
      </div>
    `;

    const stopEvt = (e) => e.stopPropagation();
    ['click', 'mousedown', 'mouseup', 'pointerdown', 'keydown'].forEach((ev) => pop.addEventListener(ev, stopEvt));

    const host = document.querySelector('#videoOsdPage') || document.body;
    host.appendChild(pop);

    pop.querySelector('#sebitv-sm-pop-close').onclick = () => closeSebiMejoraPopover();

    const toggleEl = pop.querySelector('#sebitv-sm-live-toggle');
    const fpsEl = pop.querySelector('#sebitv-sm-live-fps');
    const qualEl = pop.querySelector('#sebitv-sm-live-quality');
    const saveBtn = pop.querySelector('#sebitv-sm-save-pref');
    const statusEl = pop.querySelector('#sebitv-sm-save-status');

    const syncFromControls = async () => {
      const nextFps = fpsEl.value;
      const nextQual = qualEl.value;
      sebiMejoraRuntime.session.fps = nextFps;
      sebiMejoraRuntime.session.quality = nextQual;
      if (nextFps !== 'original') sebiMejoraRuntime.session.lastActiveFps = nextFps;
      if (nextQual !== 'original') sebiMejoraRuntime.session.lastActiveQuality = nextQual;
      toggleEl.checked = nextFps !== 'original' || nextQual !== 'original';
      statusEl.textContent = 'Solo para este vídeo';
      statusEl.style.color = '';
      await applySebiMejoraLiveSession();
      updateSebiMejoraTelemetryDom();
    };

    toggleEl.onchange = async () => {
      if (!supported) return;
      if (toggleEl.checked) {
        let nextFps = sebiMejoraRuntime.session.lastActiveFps || '60';
        let nextQual = sebiMejoraRuntime.session.lastActiveQuality || '1080p';
        if (nextFps === 'original' && nextQual === 'original') {
          nextFps = '60';
          nextQual = '1080p';
        }
        fpsEl.value = nextFps;
        qualEl.value = nextQual;
      } else {
        if (fpsEl.value !== 'original') sebiMejoraRuntime.session.lastActiveFps = fpsEl.value;
        if (qualEl.value !== 'original') sebiMejoraRuntime.session.lastActiveQuality = qualEl.value;
        fpsEl.value = 'original';
        qualEl.value = 'original';
      }
      await syncFromControls();
    };

    fpsEl.onchange = syncFromControls;
    qualEl.onchange = syncFromControls;

    saveBtn.onclick = async () => {
      if (!supported) return;
      const cat = sebiMejoraRuntime.session.category || 'movies';
      const basePrefs = sebiMejoraRuntime.savedPrefs || {
        movies: { fps: 'original', quality: 'original' },
        series: { fps: 'original', quality: 'original' },
        anime: { fps: 'original', quality: 'original' },
      };
      const nextAll = {
        ...basePrefs,
        [cat]: { fps: sebiMejoraRuntime.session.fps, quality: sebiMejoraRuntime.session.quality },
      };
      saveBtn.disabled = true;
      try {
        const res = await api('/api/preferences', {
          method: 'POST',
          body: JSON.stringify({ sebiMejora: nextAll }),
        });
        if (res?.preferences?.sebiMejora) {
          sebiMejoraRuntime.savedPrefs = res.preferences.sebiMejora;
        }
        statusEl.textContent = `Guardado en ${SEBIMEJORA_CAT_PLURAL[cat] || 'Preferencias'}`;
        statusEl.style.color = 'var(--sebi-green)';
      } catch (err) {
        statusEl.textContent = err?.message || 'Error al guardar';
        statusEl.style.color = 'var(--sebi-red)';
      } finally {
        saveBtn.disabled = false;
      }
    };

    updateSebiMejoraTelemetryDom();
  }

  function teardownSebiMejoraPlayer() {
    closeSebiMejoraPopover();
    document.getElementById('sebitv-sebimejora-btn')?.remove();
    if (sebiMejoraRuntime.engine) {
      sebiMejoraRuntime.engine.detach();
    }
    sebiMejoraRuntime.activeVideo = null;
    sebiMejoraRuntime.activeItemId = '';
    sebiMejoraRuntime.initKey = '';
    sebiMejoraRuntime.telemetry = null;
  }

  function syncSebiMejoraPlayer() {
    if (!isQuickPcBrowser()) return;
    const inVideo = /^#!?\/video\b/.test(window.location.hash) && Boolean(getCurrentJellyfinCredentials().token);
    if (!inVideo) {
      if (
        sebiMejoraRuntime.activeVideo ||
        document.getElementById('sebitv-sebimejora-btn') ||
        document.getElementById('sebitv-sebimejora-popover')
      ) {
        teardownSebiMejoraPlayer();
      }
      return;
    }

    const controls = document.querySelector('#videoOsdPage .osdControls .buttons') || document.querySelector('.osdControls');
    const video = document.querySelector('video.htmlvideoplayer');
    if (!controls || !video) return;

    if (!controls.querySelector('#sebitv-sebimejora-btn')) {
      document.getElementById('sebitv-sebimejora-btn')?.remove();
      const btn = document.createElement('button');
      btn.type = 'button';
      btn.id = 'sebitv-sebimejora-btn';
      btn.className = 'paper-icon-button-light sebitv-sm-osd-btn';
      btn.title = 'SebiMejora (Fluidez y Calidad en tu PC)';
      btn.setAttribute('aria-label', 'SebiMejora');
      btn.innerHTML = `${ico('sparkle')}<span class="sebitv-sm-dot" aria-hidden="true"></span>`;
      btn.onclick = async (e) => {
        e.stopPropagation();
        await ensureSebiMejoraReady();
        if (sebiMejoraRuntime.popoverOpen) {
          closeSebiMejoraPopover();
        } else {
          sebiMejoraRuntime.popoverOpen = true;
          renderSebiMejoraPopover();
        }
      };
      const reportBtn = controls.querySelector('#sebitv-report-player');
      if (reportBtn) controls.insertBefore(btn, reportBtn);
      else controls.appendChild(btn);
      updateSebiMejoraButtonVisual();
    }

    const itemId = video.currentSrc?.match(/\/Videos\/([a-f0-9-]{32,36})\//i)?.[1] || reportPlaybackId || '';
    const initKey = `${itemId}:${video.currentSrc || ''}`;
    if (sebiMejoraRuntime.activeVideo === video && sebiMejoraRuntime.initKey === initKey) {
      return;
    }
    sebiMejoraRuntime.activeVideo = video;
    sebiMejoraRuntime.activeItemId = itemId;
    sebiMejoraRuntime.initKey = initKey;

    (async () => {
      const apiMod = await ensureSebiMejoraReady();
      if (!apiMod || sebiMejoraRuntime.initKey !== initKey) return;
      const category = await resolvePlayingMediaCategory(itemId);
      if (sebiMejoraRuntime.initKey !== initKey) return;
      const saved = sebiMejoraRuntime.savedPrefs?.[category] || { fps: 'original', quality: 'original' };
      sebiMejoraRuntime.session = {
        category,
        fps: saved.fps || 'original',
        quality: saved.quality || 'original',
        lastActiveFps: saved.fps && saved.fps !== 'original' ? saved.fps : '60',
        lastActiveQuality: saved.quality && saved.quality !== 'original' ? saved.quality : '1080p',
      };
      await applySebiMejoraLiveSession();
      if (sebiMejoraRuntime.popoverOpen) renderSebiMejoraPopover();
    })();
  }

  document.addEventListener('click', (event) => {
    if (!sebiMejoraRuntime.popoverOpen) return;
    const pop = document.getElementById('sebitv-sebimejora-popover');
    const btn = document.getElementById('sebitv-sebimejora-btn');
    if (pop && !pop.contains(event.target) && (!btn || !btn.contains(event.target))) {
      closeSebiMejoraPopover();
    }
  });

  /* =========================================================================
     6. Bucle de refresco en vivo y eventos de ciclo de vida del reproductor
     ========================================================================= */
  async function backgroundPoll() {
    syncHudVisibility();
    if (state.pairClaimInProgress) return;
    try {
      await syncBrowserJellyfinToken();
      const creds = getCurrentJellyfinCredentials();
      if (!creds.token) return;
      refreshPendingReports();
      const { active } = await api('/api/downloads/active');
      const count = active?.length || 0;
      const prevCount = state.activeDownloadsCount;
      state.activeDownloadsCount = count;

      const nextText = String(count);
      const nextDisp = count > 0 ? 'inline-flex' : 'none';
      document.querySelectorAll('[data-sebi-dl-badge="1"]').forEach((badge) => {
        if (badge.style.display !== nextDisp) badge.style.display = nextDisp;
        if (badge.textContent !== nextText) badge.textContent = nextText;
      });
      syncActiveNavbarActiveState();
      syncUiThemeFromServer(false);

      if (document.getElementById('sebitv-report-dialog')) return;
      if (state.titleModalOpen && state.detailKey && (count > 0 || prevCount > 0) && !document.getElementById('sebitv-close-lupa')) {
        await renderItemDetailInModal(
          state.detailKey.mediaType,
          state.detailKey.tmdbId,
          state.detailKey.selectedSeason,
          true
        );
      } else {
        const dlActiveHost = document.getElementById('sebitv-nf-downloads-active');
        if (dlActiveHost && dlActiveHost.isConnected && state.netflixHome.activeTab === 'downloads') {
          await renderDownloadsInModal(dlActiveHost);
        }
        if (prevCount > 0 && count === 0) {
          state.netflixHome.stale = true;
          const hashNow = window.location.hash || '';
          if (hashNow === '' || hashNow === '#' || hashNow === '#/' || hashNow.includes('/home') || hashNow.includes('home.html')) {
            injectHomeDiscoverRows(true);
          }
        }
        const hash = window.location.hash || '';
        if (hash.includes('/details')) {
          if (prevCount > 0 && count === 0) {
            window.location.reload();
          } else {
            injectNativeDetailPageControls();
          }
        }
      }
    } catch {
      // Silenciar si el backend aún está iniciando
    }
  }

  function onRouteOrDomChange() {
    syncActiveNavbar();
    injectProfileMenuOption();
    syncDashboardAdminButtons();
    syncPlayerReport();
    syncSebiMejoraPlayer();
    syncHudVisibility();
    injectHomeDiscoverRows(false);
    injectEmbeddedPreferencesPanel();
    injectEmbeddedPairAppPanel();
    hookNativeJellyfinSearch();
    injectNativeDetailPageControls();
  }

  window.addEventListener('hashchange', () => {
    dismissNetflixHoverPortal(true);
    syncHudVisibility();
    syncSebiMejoraPlayer();
    setTimeout(onRouteOrDomChange, 220);
  });

  window.addEventListener('popstate', syncHudVisibility);
  window.addEventListener('resize', () => {
    dismissNetflixHoverPortal(true);
    syncNavScrollHints();
  });
  const onAnyScroll = () => {
    syncNetflixScrollState();
    dismissNetflixHoverPortal(true);
  };
  window.addEventListener('scroll', onAnyScroll, { passive: true });
  document.addEventListener('scroll', onAnyScroll, { passive: true, capture: true });
  document.addEventListener('keydown', (ev) => {
    if (ev.key === 'Escape') {
      dismissNetflixHoverPortal(true);
      document.getElementById('sebitv-cr-browse-item')?.classList.remove('is-open');
      document.getElementById('sebitv-cr-search-drawer')?.classList.remove('is-open');
      document.getElementById('sebitv-cr-mobile-drawer')?.classList.remove('is-open');
      if (state.titleModalOpen) closeTitleModal();
      else if (state.overlayOpen) closeOverlay();
    }
  });
  document.addEventListener('fullscreenchange', syncHudVisibility);
  document.addEventListener('webkitfullscreenchange', syncHudVisibility);
  document.addEventListener('play', syncHudVisibility, true);
  document.addEventListener('playing', syncHudVisibility, true);
  document.addEventListener('emptied', () => setTimeout(syncHudVisibility, 80), true);
  document.addEventListener('ended', () => setTimeout(syncHudVisibility, 80), true);

  let domSyncRaf = 0;
  const observer = new MutationObserver(() => {
    if (domSyncRaf) return;
    domSyncRaf = window.requestAnimationFrame(() => {
      domSyncRaf = 0;
      syncActiveNavbar();
      injectProfileMenuOption();
      syncDashboardAdminButtons();
      syncPlayerReport();
      syncSebiMejoraPlayer();
      syncHudVisibility();
      injectEmbeddedPreferencesPanel();
      injectEmbeddedPairAppPanel();
      if (window.location.hash !== state.lastHash) {
        state.lastHash = window.location.hash;
        setTimeout(onRouteOrDomChange, 250);
      }
      hookNativeJellyfinSearch();
    });
  });

  async function boot() {
    ensureNetflixThemeAttached();
    syncNetflixScrollState();
    syncActiveNavbar();
    injectProfileMenuOption();
    state.pairClaimInProgress = true;
    try {
      await tryAutoClaimPairedApp();
    } finally {
      state.pairClaimInProgress = false;
    }
    await syncBrowserJellyfinToken();
    await syncUiThemeFromServer(true);
    setTimeout(onRouteOrDomChange, 650);
    observer.observe(document.body, { childList: true, subtree: true });
    state.pollTimer = setInterval(backgroundPoll, 3500);
    backgroundPoll();
  }

  if (document.readyState === 'loading') {
    document.addEventListener('DOMContentLoaded', boot);
  } else {
    boot();
  }
})();
