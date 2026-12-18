import { state } from './state.js';

export const el = (id) => document.getElementById(id);

let toastTimer = null;
let unauthorizedHandler = null;

export function setUnauthorizedHandler(fn) {
  unauthorizedHandler = fn;
}

export function showToast(message, type) {
  const toastEl = el('toast');
  toastEl.textContent = message;
  toastEl.className = 'toast ' + (type === 'err' ? 'err' : 'ok');
  clearTimeout(toastTimer);
  toastTimer = setTimeout(() => {
    toastEl.className = 'toast hidden';
  }, 3200);
}

export function parseListInput(raw) {
  return raw
    .split(/[\r\n,]+/)
    .map((s) => s.trim())
    .filter(Boolean);
}

export function parseLinesInput(raw) {
  return raw
    .split(/\r?\n/)
    .map((s) => s.trim())
    .filter(Boolean);
}

export function createBadge(text, variantClass) {
  const span = document.createElement('span');
  span.className = 'badge ' + variantClass;
  span.textContent = text;
  return span;
}

export function updateSummaryBar() {
  const s = state.summary || {
    apiKeys: { enabled: 0, total: 0 },
    oauthClients: { enabled: 0, total: 0 },
  };
  const connections = state.databases && Array.isArray(state.databases.connections)
    ? state.databases.connections
    : [];
  const enabledConns = connections.filter((c) => c.enabled);
  const providers = [...new Set(enabledConns.map((c) => c.provider))];

  el('summaryText').textContent =
    'API Keys: ' +
    s.apiKeys.enabled +
    '/' +
    s.apiKeys.total +
    ' enabled  |  OAuth Clients: ' +
    s.oauthClients.enabled +
    '/' +
    s.oauthClients.total +
    ' enabled  |  Databases: ' +
    enabledConns.length +
    '/' +
    connections.length +
    ' enabled' +
    (providers.length > 0 ? ' (' + providers.join(', ') + ')' : '');
}

export async function apiFetch(url, options) {
  const res = await fetch(url, {
    credentials: 'same-origin',
    headers: {
      'Content-Type': 'application/json',
      ...(options && options.headers ? options.headers : {}),
    },
    ...options,
  });

  if (res.status === 401 && !url.endsWith('/login')) {
    if (unauthorizedHandler) {
      unauthorizedHandler('Session expired. Please sign in again.');
    }
    throw new Error('Unauthorized');
  }

  if (res.status === 204) {
    return null;
  }

  const data = await res.json().catch(() => ({}));
  if (!res.ok) {
    throw new Error(data.error || data.message || 'Request failed (' + res.status + ')');
  }
  return data;
}

export function showSecretBanner(title, entries) {
  const secretBanner = el('secretBanner');
  const secretBannerBody = el('secretBannerBody');
  const secretBannerTitle = el('secretBannerTitle');

  secretBannerTitle.textContent = title;
  secretBannerBody.innerHTML = '';

  for (const entry of entries) {
    const row = document.createElement('div');
    row.className = 'secret-row';

    const lbl = document.createElement('span');
    lbl.className = 'label-col';
    lbl.textContent = entry.label + ':';

    const code = document.createElement('code');
    code.className = 'secret-value mono';
    code.textContent = entry.value;

    const copyBtn = document.createElement('button');
    copyBtn.type = 'button';
    copyBtn.className = 'btn-secondary btn-sm';
    copyBtn.textContent = 'Copy';
    copyBtn.addEventListener('click', async () => {
      try {
        await navigator.clipboard.writeText(entry.value);
        showToast('Copied ' + entry.label, 'ok');
      } catch {
        showToast('Clipboard blocked; copy manually.', 'err');
      }
    });

    row.append(lbl, code, copyBtn);
    secretBannerBody.appendChild(row);
  }

  secretBanner.classList.remove('hidden');
}
