(() => {
  const form = document.querySelector('form');
  const button = form.querySelector('button');
  const status = document.getElementById('status');
  if (button.disabled) return;

  form.addEventListener('submit', async (event) => {
    event.preventDefault();
    if (button.disabled) return;
    button.disabled = true;
    status.textContent = 'Iniciando sesión…';
    const key = 'jellyfin_credentials';
    let credentials;
    try {
      const current = localStorage.getItem(key);
      try {
        credentials = JSON.parse(current) || {};
      } catch {
        credentials = {};
      }
      if (!Array.isArray(credentials.Servers)) credentials = { Servers: [] };
      // Comprobar que se podrá guardar la sesión antes de consumir la invitación.
      localStorage.setItem(key, JSON.stringify(credentials));
    } catch {
      status.textContent = 'Este navegador bloquea el almacenamiento necesario para recordar la sesión.';
      button.disabled = false;
      return;
    }

    try {
      const response = await fetch(window.location.pathname, { method: 'POST', credentials: 'same-origin' });
      const data = await response.json().catch(() => ({}));
      if (!response.ok) throw new Error(data.error || 'No se pudo aceptar la invitación.');

      const origin = window.location.origin;
      const server = {
        Id: data.serverId,
        Name: data.serverName,
        ManualAddress: origin,
        LocalAddress: origin,
        LastConnectionMode: 2,
        manualAddressOnly: true,
        AccessToken: data.accessToken,
        UserId: data.userId,
        DateLastAccessed: Date.now(),
      };
      credentials.Servers = [
        server,
        ...credentials.Servers.filter((entry) => entry?.Id !== server.Id && entry?.ManualAddress !== origin),
      ];
      localStorage.setItem(key, JSON.stringify(credentials));
      window.location.replace('/web/index.html#/home');
    } catch (error) {
      status.textContent = error.message;
      button.disabled = false;
    }
  });
})();
