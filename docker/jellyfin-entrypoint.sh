#!/bin/sh
set -e

SRC_WEB="/jellyfin/jellyfin-web"
DST_WEB="/cache/jellyfin-web-sebitv"
PLUGIN_DIR="/sebitv-plugin"

echo "[SebiTV] Sincronizando interfaz Jellyfin Web en ${DST_WEB}..."
rm -rf "${DST_WEB}"
cp -r "${SRC_WEB}" "${DST_WEB}"

cp "${PLUGIN_DIR}/sebitv-config.js" "${DST_WEB}/sebitv-config.js"
if [ -f "${PLUGIN_DIR}/crunchyroll-theme.css" ]; then
  cp "${PLUGIN_DIR}/crunchyroll-theme.css" "${DST_WEB}/crunchyroll-theme.css"
fi
if [ -f "${PLUGIN_DIR}/netflix-theme.css" ]; then
  cp "${PLUGIN_DIR}/netflix-theme.css" "${DST_WEB}/netflix-theme.css"
fi
cp "${PLUGIN_DIR}/sebitv-ui.css" "${DST_WEB}/sebitv-ui.css"
cp "${PLUGIN_DIR}/sebitv-ui.js" "${DST_WEB}/sebitv-ui.js"

# Cargador dinámico sin caché: inyecta el tema visual activo (crunchyroll por defecto, netflix o ninguno en jellyfin) + sebitv-ui.css tras #reactRoot
cat << 'EOF' > "${DST_WEB}/sebitv-loader.js"
(function () {
  var cfg = window.SEBITV_CONFIG || {};
  var isDefaultPort = !window.location.port || window.location.port === '80' || window.location.port === '443';
  var base = cfg.publicUrl
    ? cfg.publicUrl.replace(/\/+$/, '')
    : isDefaultPort
      ? window.location.origin
      : (window.location.protocol + '//' + window.location.hostname + ':' + (cfg.port || '8099'));
  var ts = Date.now();
  var theme = 'crunchyroll';
  try {
    var saved = localStorage.getItem('sebitv_ui_theme_last');
    if (saved === 'crunchyroll' || saved === 'netflix' || saved === 'jellyfin') theme = saved;
  } catch (e) {}
  document.documentElement.setAttribute('data-sebitv-theme', theme);

  var anchor = document.getElementById('reactRoot');
  var mountCss = function (remotePath, fallbackFile, id, attrName, attrVal) {
    var link = document.createElement('link');
    link.rel = 'stylesheet';
    if (id) link.id = id;
    if (attrName) link.setAttribute(attrName, attrVal || '1');
    link.href = base + remotePath + '?v=' + ts;
    link.onerror = function () { link.href = fallbackFile; };
    if (anchor && anchor.parentNode) {
      anchor.insertAdjacentElement('afterend', link);
      anchor = link;
    } else {
      document.head.appendChild(link);
    }
    return link;
  };
  if (theme === 'crunchyroll') {
    mountCss('/ui/crunchyroll-theme.css', 'crunchyroll-theme.css', 'sebitv-active-theme-css', 'data-sebitv-active-theme', 'crunchyroll');
  } else if (theme === 'netflix') {
    mountCss('/ui/netflix-theme.css', 'netflix-theme.css', 'sebitv-active-theme-css', 'data-sebitv-active-theme', 'netflix');
  }
  mountCss('/ui/sebitv-ui.css', 'sebitv-ui.css', 'sebitv-ui-css', 'data-sebitv-ui-theme', '1');

  var s = document.createElement('script');
  s.src = base + '/ui/sebitv-ui.js?v=' + ts;
  s.defer = true;
  s.onerror = function () {
    var fb = document.createElement('script');
    fb.src = 'sebitv-ui.js';
    document.head.appendChild(fb);
  };
  document.head.appendChild(s);
})();
EOF

INDEX_FILE="${DST_WEB}/index.html"
if [ -f "${INDEX_FILE}" ]; then
  INJECT='<script src="sebitv-config.js"></script><script src="sebitv-loader.js" defer></script></body>'
  sed -i "s|</body>|${INJECT}|g" "${INDEX_FILE}"
  echo "[SebiTV] Cargador dinámico SebiTV inyectado correctamente en Jellyfin Web."
fi

# Instalar/actualizar el plugin oficial Tracearr SSE (ABI Jellyfin 12) para sesiones, tiempo de uso y descargas en tiempo real
if [ -d "${PLUGIN_DIR}/tracearr-sse" ]; then
  JF_PLUGIN_DIR="${JELLYFIN_DATA_DIR:-/config}/plugins/Tracearr SSE"
  mkdir -p "${JF_PLUGIN_DIR}"
  cp -f "${PLUGIN_DIR}/tracearr-sse/"*.dll "${JF_PLUGIN_DIR}/"
  echo "[SebiTV] Plugin Tracearr SSE sincronizado en ${JF_PLUGIN_DIR}."
fi

exec /jellyfin/jellyfin "$@"
