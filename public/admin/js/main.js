import {
  bindAccountEvents,
  loadAccounts,
  renderApiKeys,
  renderOAuthClients,
} from './accounts.js';
import { apiFetch, el, setUnauthorizedHandler, showToast } from './api.js';
import { bindDatabaseEvents, loadDatabases, setOnDatabasesUpdated } from './databases.js';
import {
  bindLogEvents,
  loadLogs,
  stopLogsAutoRefresh,
  syncDatabaseFilterOptions,
  syncLogsAutoRefresh,
} from './logs.js';
import { bindStatsEvents, loadStats } from './stats.js';

const TAB_ROUTES = [
  { hash: '#api-keys', btnId: 'tabApiKeys', panelId: 'panelApiKeys' },
  { hash: '#oauth-clients', btnId: 'tabOAuthClients', panelId: 'panelOAuthClients' },
  { hash: '#databases', btnId: 'tabDatabases', panelId: 'panelDatabases' },
  { hash: '#logs', btnId: 'tabLogs', panelId: 'panelLogs' },
  { hash: '#stats', btnId: 'tabStats', panelId: 'panelStats' },
];

function showLogin(message) {
  stopLogsAutoRefresh();
  el('dashboardView').classList.add('hidden');
  el('loginView').classList.remove('hidden');
  const loginError = el('loginError');
  if (message) {
    loginError.textContent = message;
    loginError.classList.remove('hidden');
  } else {
    loginError.classList.add('hidden');
  }
}

function showDashboard() {
  el('loginView').classList.add('hidden');
  el('dashboardView').classList.remove('hidden');
}

function switchTab(activeBtnId, updateHash = true) {
  const target = TAB_ROUTES.find((r) => r.btnId === activeBtnId) || TAB_ROUTES[0];
  for (const route of TAB_ROUTES) {
    const isActive = route.btnId === target.btnId;
    el(route.btnId).classList.toggle('active', isActive);
    el(route.panelId).classList.toggle('hidden', !isActive);
  }
  if (updateHash && window.location.hash !== target.hash) {
    history.replaceState(null, '', target.hash);
  }
  if (target.btnId === 'tabLogs') {
    loadLogs().catch((err) => showToast(err.message, 'err'));
    syncLogsAutoRefresh();
  } else {
    stopLogsAutoRefresh();
    if (target.btnId === 'tabStats') {
      loadStats().catch((err) => showToast(err.message, 'err'));
    }
  }
}

function applyRouteFromHash() {
  const match = TAB_ROUTES.find((r) => r.hash === window.location.hash);
  if (match) {
    switchTab(match.btnId, false);
  } else {
    switchTab('tabApiKeys', false);
  }
}

async function loadAllData() {
  await Promise.all([loadDatabases(), loadAccounts()]);
}

setUnauthorizedHandler(showLogin);
setOnDatabasesUpdated(() => {
  renderApiKeys();
  renderOAuthClients();
  syncDatabaseFilterOptions();
});

bindAccountEvents();
bindDatabaseEvents();
bindLogEvents();
bindStatsEvents();

el('loginForm').addEventListener('submit', async (e) => {
  e.preventDefault();
  const loginError = el('loginError');
  loginError.classList.add('hidden');
  const password = el('adminPasswordInput').value;
  try {
    await apiFetch('/admin/login', {
      method: 'POST',
      body: JSON.stringify({ password }),
    });
    el('adminPasswordInput').value = '';
    showDashboard();
    await loadAllData();
    applyRouteFromHash();
  } catch (err) {
    loginError.textContent = err.message;
    loginError.classList.remove('hidden');
  }
});

const WIDTH_STORAGE_KEY = 'hn_mcp_admin_wide';

function applyWidthPreference(isWide) {
  el('dashboardView').classList.toggle('wide', isWide);
  const btn = el('toggleWidthBtn');
  btn.textContent = isWide ? 'Compact' : 'Wide';
  btn.setAttribute('aria-pressed', String(isWide));
}

try {
  applyWidthPreference(localStorage.getItem(WIDTH_STORAGE_KEY) === '1');
} catch {
  applyWidthPreference(false);
}

el('toggleWidthBtn').addEventListener('click', () => {
  const nextWide = !el('dashboardView').classList.contains('wide');
  applyWidthPreference(nextWide);
  try {
    localStorage.setItem(WIDTH_STORAGE_KEY, nextWide ? '1' : '0');
  } catch {
    // Ignore storage errors
  }
});

el('logoutBtn').addEventListener('click', async () => {
  stopLogsAutoRefresh();
  await fetch('/admin/logout', { method: 'POST', credentials: 'same-origin' }).catch(() => undefined);
  window.location.href = '/';
});

el('refreshBtn').addEventListener('click', async () => {
  const btn = el('refreshBtn');
  btn.disabled = true;
  btn.textContent = 'Refreshing...';
  try {
    await apiFetch('/admin/api/reload', { method: 'POST' });
    await loadAllData();
    if (!el('panelLogs').classList.contains('hidden')) {
      await loadLogs();
    }
    if (!el('panelStats').classList.contains('hidden')) {
      await loadStats();
    }
    showToast('Reloaded accounts & databases from JSON files', 'ok');
    setTimeout(() => loadDatabases().catch(() => undefined), 1200);
  } catch (err) {
    showToast(err.message, 'err');
  } finally {
    btn.disabled = false;
    btn.textContent = 'Refresh';
  }
});

el('closeSecretBannerBtn').addEventListener('click', () => {
  el('secretBanner').classList.add('hidden');
});

for (const route of TAB_ROUTES) {
  el(route.btnId).addEventListener('click', () => switchTab(route.btnId, true));
}

window.addEventListener('hashchange', () => {
  if (!el('dashboardView').classList.contains('hidden')) {
    applyRouteFromHash();
  }
});

(async function boot() {
  try {
    const res = await fetch('/admin/api/accounts', { credentials: 'same-origin' });
    if (res.ok) {
      await loadAllData();
      showDashboard();
      applyRouteFromHash();
    } else {
      showLogin('');
    }
  } catch {
    showLogin('');
  }
})();
