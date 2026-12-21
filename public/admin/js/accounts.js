import {
  apiFetch,
  createBadge,
  el,
  parseLinesInput,
  showSecretBanner,
  showToast,
  updateSummaryBar,
} from './api.js';
import { state } from './state.js';

function getKnownDatabaseMap() {
  const map = new Map();
  const conns = state.databases && Array.isArray(state.databases.connections)
    ? state.databases.connections
    : [];
  for (const c of conns) {
    map.set(c.id, c);
  }
  return map;
}

function renderAllowedDatabasesCell(allowedDatabases) {
  const td = document.createElement('td');
  const list = Array.isArray(allowedDatabases) ? allowedDatabases : [];
  if (list.length === 0) {
    td.appendChild(createBadge('All', 'badge-info'));
    return td;
  }

  const known = getKnownDatabaseMap();
  const wrap = document.createElement('div');
  wrap.className = 'badge-row';

  for (const dbId of list) {
    if (known.has(dbId)) {
      const badge = createBadge(dbId, 'badge-muted mono');
      badge.title = known.get(dbId).name;
      wrap.appendChild(badge);
    } else {
      const badge = createBadge(dbId + ' (missing)', 'badge-warn mono');
      badge.title = 'Database ID "' + dbId + '" is not configured in data/databases.json';
      wrap.appendChild(badge);
    }
  }

  td.appendChild(wrap);
  return td;
}

function renderAllowedIpsCell(allowedIps) {
  const td = document.createElement('td');
  const list = Array.isArray(allowedIps) ? allowedIps : [];
  if (list.length === 0) {
    td.appendChild(createBadge('Any', 'badge-info'));
    return td;
  }

  const wrap = document.createElement('div');
  wrap.className = 'badge-row';
  const preview = list.slice(0, 2);
  for (const ip of preview) {
    wrap.appendChild(createBadge(ip, 'badge-muted mono'));
  }
  if (list.length > 2) {
    const more = createBadge('+' + (list.length - 2) + ' more', 'badge-muted');
    more.title = list.join(', ');
    wrap.appendChild(more);
  }

  td.appendChild(wrap);
  return td;
}

function renderAllowedDatabasesCheckboxes(containerId, selectedIds) {
  const container = el(containerId);
  container.innerHTML = '';

  const selected = new Set(Array.isArray(selectedIds) ? selectedIds : []);
  const conns = state.databases && Array.isArray(state.databases.connections)
    ? state.databases.connections
    : [];
  const knownIds = new Set(conns.map((c) => c.id));

  if (conns.length === 0 && selected.size === 0) {
    const empty = document.createElement('div');
    empty.className = 'field-hint';
    empty.textContent = 'No database connections configured yet.';
    container.appendChild(empty);
    return;
  }

  for (const conn of conns) {
    const row = document.createElement('label');
    row.className = 'checkbox-list-item';

    const checkbox = document.createElement('input');
    checkbox.type = 'checkbox';
    checkbox.value = conn.id;
    checkbox.checked = selected.has(conn.id);

    const idSpan = document.createElement('span');
    idSpan.className = 'mono';
    idSpan.textContent = conn.id;

    const provBadge = createBadge(conn.provider, 'badge-info');

    const nameSpan = document.createElement('span');
    nameSpan.className = 'muted-text';
    nameSpan.textContent = conn.name + (conn.enabled ? '' : ' (disabled)');

    row.append(checkbox, idSpan, provBadge, nameSpan);
    container.appendChild(row);
  }

  // Preserve any stale/missing DB IDs currently assigned to the account
  for (const staleId of selected) {
    if (knownIds.has(staleId)) {
      continue;
    }
    const row = document.createElement('label');
    row.className = 'checkbox-list-item';

    const checkbox = document.createElement('input');
    checkbox.type = 'checkbox';
    checkbox.value = staleId;
    checkbox.checked = true;

    const idSpan = document.createElement('span');
    idSpan.className = 'mono';
    idSpan.textContent = staleId;

    const warnBadge = createBadge('missing', 'badge-warn');
    row.append(checkbox, idSpan, warnBadge);
    container.appendChild(row);
  }
}

function getSelectedAllowedDatabases(containerId) {
  const container = el(containerId);
  const inputs = container.querySelectorAll('input[type="checkbox"]:checked');
  return Array.from(inputs).map((input) => input.value);
}

export function renderApiKeys() {
  const tbody = el('apiKeysBody');
  tbody.innerHTML = '';

  if (state.apiKeys.length === 0) {
    const tr = document.createElement('tr');
    const td = document.createElement('td');
    td.colSpan = 8;
    td.className = 'empty-cell';
    td.textContent = 'No API keys configured yet.';
    tr.appendChild(td);
    tbody.appendChild(tr);
    return;
  }

  for (const item of state.apiKeys) {
    const tr = document.createElement('tr');

    const tdId = document.createElement('td');
    tdId.className = 'mono';
    tdId.textContent = item.id;

    const tdName = document.createElement('td');
    tdName.textContent = item.name;

    const tdKey = document.createElement('td');
    tdKey.className = 'mono';
    tdKey.textContent = item.keyMasked;

    const tdDbs = renderAllowedDatabasesCell(item.allowedDatabases);
    const tdIps = renderAllowedIpsCell(item.allowedIps);

    const tdStatus = document.createElement('td');
    tdStatus.appendChild(
      createBadge(item.enabled ? 'Enabled' : 'Disabled', item.enabled ? 'badge-ok' : 'badge-off'),
    );

    const tdExp = document.createElement('td');
    tdExp.className = 'mono';
    tdExp.textContent = item.expiresAt || 'Never';

    const tdActions = document.createElement('td');
    const actions = document.createElement('div');
    actions.className = 'actions-cell';

    const toggleBtn = document.createElement('button');
    toggleBtn.type = 'button';
    toggleBtn.className = 'btn-secondary btn-sm';
    toggleBtn.textContent = item.enabled ? 'Disable' : 'Enable';
    toggleBtn.addEventListener('click', () => toggleApiKey(item));

    const editBtn = document.createElement('button');
    editBtn.type = 'button';
    editBtn.className = 'btn-secondary btn-sm';
    editBtn.textContent = 'Edit';
    editBtn.addEventListener('click', () => openApiKeyModal(item));

    const rotateBtn = document.createElement('button');
    rotateBtn.type = 'button';
    rotateBtn.className = 'btn-secondary btn-sm';
    rotateBtn.textContent = 'Rotate Key';
    rotateBtn.addEventListener('click', () => rotateApiKey(item));

    const delBtn = document.createElement('button');
    delBtn.type = 'button';
    delBtn.className = 'btn-danger btn-sm';
    delBtn.textContent = 'Delete';
    delBtn.addEventListener('click', () => deleteApiKey(item));

    actions.append(toggleBtn, editBtn, rotateBtn, delBtn);
    tdActions.appendChild(actions);

    tr.append(tdId, tdName, tdKey, tdDbs, tdIps, tdStatus, tdExp, tdActions);
    tbody.appendChild(tr);
  }
}

function formatTtlShort(seconds) {
  const s = Number(seconds);
  if (!Number.isFinite(s) || s < 0) return '-';
  if (s === 0) return 'Never';
  if (s >= 86400 && s % 86400 === 0) return s / 86400 + 'd';
  if (s >= 3600 && s % 3600 === 0) return s / 3600 + 'h';
  if (s >= 60 && s % 60 === 0) return s / 60 + 'm';
  return s + 's';
}

function formatAuthLogTimestamp(iso) {
  if (!iso) return '-';
  const d = new Date(iso);
  return Number.isNaN(d.getTime()) ? String(iso) : d.toLocaleString();
}

function buildOAuthLogsDetailRow(client) {
  const logs = Array.isArray(client.logs) ? client.logs : [];
  const isExpanded = state.expandedOAuthClientIds.has(client.clientId);

  const detailTr = document.createElement('tr');
  detailTr.className = 'log-detail-row' + (isExpanded ? '' : ' hidden');

  const detailTd = document.createElement('td');
  detailTd.colSpan = 10;

  const header = document.createElement('div');
  header.className = 'log-detail-header';

  const meta = document.createElement('div');
  meta.className = 'log-detail-meta mono';
  const metaLabel = document.createElement('span');
  const tokenVer = typeof client.tokenVersion === 'number' ? client.tokenVersion : 1;
  metaLabel.textContent =
    'Auth Logs for ' +
    client.clientId +
    ' (' +
    logs.length +
    ' recorded, max 50)  ·  Token v' +
    tokenVer +
    (client.tokensRevokedAt ? '  ·  Last revoked: ' + formatAuthLogTimestamp(client.tokensRevokedAt) : '');
  meta.appendChild(metaLabel);
  header.appendChild(meta);

  if (logs.length > 0) {
    const clearBtn = document.createElement('button');
    clearBtn.type = 'button';
    clearBtn.className = 'btn-danger btn-sm';
    clearBtn.textContent = 'Clear Logs';
    clearBtn.addEventListener('click', () => clearOAuthClientLogs(client));
    header.appendChild(clearBtn);
  }

  detailTd.appendChild(header);

  if (logs.length === 0) {
    const emptyDiv = document.createElement('div');
    emptyDiv.className = 'muted-text';
    emptyDiv.textContent = 'No authentication logs recorded yet for this client.';
    detailTd.appendChild(emptyDiv);
  } else {
    const wrap = document.createElement('div');
    wrap.className = 'table-wrap';

    const tbl = document.createElement('table');
    tbl.className = 'oauth-logs-table';

    const thead = document.createElement('thead');
    const headRow = document.createElement('tr');
    for (const col of ['Time', 'Event', 'Status', 'IP', 'Domain', 'User-Agent', 'Details']) {
      const th = document.createElement('th');
      th.textContent = col;
      headRow.appendChild(th);
    }
    thead.appendChild(headRow);

    const tbody = document.createElement('tbody');
    for (const log of logs) {
      const lTr = document.createElement('tr');

      const tdTime = document.createElement('td');
      tdTime.className = 'mono';
      tdTime.textContent = formatAuthLogTimestamp(log.timestamp);
      tdTime.title = log.timestamp || '';

      const tdEvent = document.createElement('td');
      tdEvent.appendChild(createBadge(log.event || '-', 'badge-info'));

      const tdStatus = document.createElement('td');
      const statusClass =
        log.status === 'ok'
          ? 'badge-ok'
          : log.status === 'denied'
            ? 'badge-warn'
            : 'badge-off';
      tdStatus.appendChild(createBadge(log.status || '-', statusClass));

      const tdIp = document.createElement('td');
      tdIp.className = 'mono';
      tdIp.textContent = log.ip || '-';

      const tdDomain = document.createElement('td');
      const domainDiv = document.createElement('div');
      domainDiv.className = 'mono';
      domainDiv.textContent = log.domain || '-';
      tdDomain.appendChild(domainDiv);
      if (log.redirectUri) {
        const redirDiv = document.createElement('div');
        redirDiv.className = 'log-ua-sub mono';
        redirDiv.textContent = log.redirectUri;
        redirDiv.title = log.redirectUri;
        tdDomain.appendChild(redirDiv);
      }

      const tdUa = document.createElement('td');
      const uaDiv = document.createElement('div');
      uaDiv.className = 'mono oauth-log-ua';
      uaDiv.textContent = log.userAgent || '-';
      uaDiv.title = log.userAgent || '';
      tdUa.appendChild(uaDiv);

      const detailParts = [];
      if (log.scope) detailParts.push('scope: ' + log.scope);
      if (log.reason) detailParts.push(log.reason);
      const tdDetails = document.createElement('td');
      tdDetails.className = 'mono';
      tdDetails.textContent = detailParts.join(' · ') || '-';

      lTr.append(tdTime, tdEvent, tdStatus, tdIp, tdDomain, tdUa, tdDetails);
      tbody.appendChild(lTr);
    }

    tbl.append(thead, tbody);
    wrap.appendChild(tbl);
    detailTd.appendChild(wrap);
  }

  detailTr.appendChild(detailTd);
  return detailTr;
}

export function renderOAuthClients() {
  const tbody = el('oauthClientsBody');
  tbody.innerHTML = '';

  if (state.oauthClients.length === 0) {
    const tr = document.createElement('tr');
    const td = document.createElement('td');
    td.colSpan = 10;
    td.className = 'empty-cell';
    td.textContent = 'No OAuth clients configured yet.';
    tr.appendChild(td);
    tbody.appendChild(tr);
    return;
  }

  for (const client of state.oauthClients) {
    const logs = Array.isArray(client.logs) ? client.logs : [];
    const isInitiallyExpanded = state.expandedOAuthClientIds.has(client.clientId);

    const tr = document.createElement('tr');
    if (isInitiallyExpanded) {
      tr.classList.add('log-row-expanded');
    }

    const tdId = document.createElement('td');
    tdId.className = 'mono';
    tdId.textContent = client.clientId;

    const tdName = document.createElement('td');
    tdName.textContent = client.name;

    const tdType = document.createElement('td');
    tdType.appendChild(
      createBadge(
        client.hasClientSecret ? 'Confidential (' + client.clientSecretMasked + ')' : 'Public PKCE',
        client.hasClientSecret ? 'badge-info' : 'badge-warn',
      ),
    );
    const accessTtl =
      typeof client.accessTokenTtlSeconds === 'number' ? client.accessTokenTtlSeconds : 3600;
    const refreshTtl =
      typeof client.refreshTokenTtlSeconds === 'number' ? client.refreshTokenTtlSeconds : 2592000;
    const ttlDiv = document.createElement('div');
    ttlDiv.className = 'log-ua-sub mono';
    ttlDiv.textContent = 'TTL: ' + formatTtlShort(accessTtl) + ' / ' + formatTtlShort(refreshTtl);
    ttlDiv.title =
      'Access: ' +
      (accessTtl === 0 ? 'Never expires' : accessTtl + 's') +
      ', Refresh: ' +
      (refreshTtl === 0 ? 'Never expires' : refreshTtl + 's');
    tdType.appendChild(ttlDiv);

    const tdDbs = renderAllowedDatabasesCell(client.allowedDatabases);
    const tdIps = renderAllowedIpsCell(client.allowedIps);

    const tdRedirects = document.createElement('td');
    tdRedirects.className = 'mono';
    tdRedirects.textContent =
      client.redirectUris.length > 0 ? client.redirectUris.join(', ') : 'Any HTTPS / localhost';

    const tdScopes = document.createElement('td');
    tdScopes.className = 'mono';
    tdScopes.textContent = client.scopes.join(', ');

    const tdStatus = document.createElement('td');
    tdStatus.appendChild(
      createBadge(
        client.enabled ? 'Enabled' : 'Disabled',
        client.enabled ? 'badge-ok' : 'badge-off',
      ),
    );

    const tdLogs = document.createElement('td');
    const toggleLogsBtn = document.createElement('button');
    toggleLogsBtn.type = 'button';
    toggleLogsBtn.className = 'btn-secondary btn-sm log-toggle-btn';
    toggleLogsBtn.setAttribute('aria-expanded', String(isInitiallyExpanded));
    toggleLogsBtn.textContent = (isInitiallyExpanded ? '▾ Logs (' : '▸ Logs (') + logs.length + ')';
    tdLogs.appendChild(toggleLogsBtn);

    const tdActions = document.createElement('td');
    const actions = document.createElement('div');
    actions.className = 'actions-cell';

    const toggleBtn = document.createElement('button');
    toggleBtn.type = 'button';
    toggleBtn.className = 'btn-secondary btn-sm';
    toggleBtn.textContent = client.enabled ? 'Disable' : 'Enable';
    toggleBtn.addEventListener('click', () => toggleOAuthClient(client));

    const editBtn = document.createElement('button');
    editBtn.type = 'button';
    editBtn.className = 'btn-secondary btn-sm';
    editBtn.textContent = 'Edit';
    editBtn.addEventListener('click', () => openOAuthModal(client));

    const revokeBtn = document.createElement('button');
    revokeBtn.type = 'button';
    revokeBtn.className = 'btn-secondary btn-sm';
    revokeBtn.textContent = 'Revoke Tokens';
    revokeBtn.addEventListener('click', () => revokeOAuthClientTokens(client));

    const delBtn = document.createElement('button');
    delBtn.type = 'button';
    delBtn.className = 'btn-danger btn-sm';
    delBtn.textContent = 'Delete';
    delBtn.addEventListener('click', () => deleteOAuthClient(client));

    actions.append(toggleBtn, editBtn, revokeBtn, delBtn);
    tdActions.appendChild(actions);

    tr.append(tdId, tdName, tdType, tdDbs, tdIps, tdRedirects, tdScopes, tdStatus, tdLogs, tdActions);

    const detailTr = buildOAuthLogsDetailRow(client);
    toggleLogsBtn.addEventListener('click', () => {
      const isExpanded = !detailTr.classList.toggle('hidden');
      tr.classList.toggle('log-row-expanded', isExpanded);
      toggleLogsBtn.setAttribute('aria-expanded', String(isExpanded));
      toggleLogsBtn.textContent = (isExpanded ? '▾ Logs (' : '▸ Logs (') + logs.length + ')';
      if (isExpanded) {
        state.expandedOAuthClientIds.add(client.clientId);
      } else {
        state.expandedOAuthClientIds.delete(client.clientId);
      }
    });

    tbody.append(tr, detailTr);
  }
}

export async function loadAccounts() {
  const data = await apiFetch('/admin/api/accounts', { method: 'GET' });
  state.apiKeys = data.apiKeys || [];
  state.oauthClients = data.oauthClients || [];
  state.summary = data.summary || null;
  updateSummaryBar();
  renderApiKeys();
  renderOAuthClients();
}

async function toggleApiKey(item) {
  try {
    await apiFetch('/admin/api/api-keys/' + encodeURIComponent(item.id), {
      method: 'PATCH',
      body: JSON.stringify({ enabled: !item.enabled }),
    });
    await loadAccounts();
    showToast('Updated API key "' + item.id + '"', 'ok');
  } catch (err) {
    showToast(err.message, 'err');
  }
}

async function rotateApiKey(item) {
  if (!confirm('Rotate secret key for "' + item.id + '"? The previous key will stop working immediately.')) {
    return;
  }
  try {
    const res = await apiFetch('/admin/api/api-keys/' + encodeURIComponent(item.id), {
      method: 'PATCH',
      body: JSON.stringify({ rotateKey: true }),
    });
    await loadAccounts();
    if (res && res.rotatedKey) {
      showSecretBanner('Rotated API Key for "' + item.id + '" (copy now — shown once)', [
        { label: 'New Key', value: res.rotatedKey },
      ]);
    }
    showToast('Rotated key for "' + item.id + '"', 'ok');
  } catch (err) {
    showToast(err.message, 'err');
  }
}

async function deleteApiKey(item) {
  if (!confirm('Delete API key "' + item.id + '"? This cannot be undone.')) {
    return;
  }
  try {
    await apiFetch('/admin/api/api-keys/' + encodeURIComponent(item.id), { method: 'DELETE' });
    await loadAccounts();
    showToast('Deleted API key "' + item.id + '"', 'ok');
  } catch (err) {
    showToast(err.message, 'err');
  }
}

async function toggleOAuthClient(client) {
  try {
    await apiFetch('/admin/api/oauth-clients/' + encodeURIComponent(client.clientId), {
      method: 'PATCH',
      body: JSON.stringify({ enabled: !client.enabled }),
    });
    await loadAccounts();
    showToast('Updated OAuth client "' + client.clientId + '"', 'ok');
  } catch (err) {
    showToast(err.message, 'err');
  }
}

async function revokeOAuthClientTokens(client) {
  if (
    !confirm(
      'Revoke all active access & refresh tokens for OAuth client "' +
        client.clientId +
        '"? The user will need to sign in again.',
    )
  ) {
    return;
  }
  try {
    await apiFetch(
      '/admin/api/oauth-clients/' + encodeURIComponent(client.clientId) + '/revoke-tokens',
      { method: 'POST' },
    );
    await loadAccounts();
    showToast('Revoked all tokens for "' + client.clientId + '"', 'ok');
  } catch (err) {
    showToast(err.message, 'err');
  }
}

async function clearOAuthClientLogs(client) {
  if (!confirm('Clear all authentication logs for OAuth client "' + client.clientId + '"?')) {
    return;
  }
  try {
    await apiFetch(
      '/admin/api/oauth-clients/' + encodeURIComponent(client.clientId) + '/logs',
      { method: 'DELETE' },
    );
    await loadAccounts();
    showToast('Cleared auth logs for "' + client.clientId + '"', 'ok');
  } catch (err) {
    showToast(err.message, 'err');
  }
}

async function deleteOAuthClient(client) {
  if (!confirm('Delete OAuth client "' + client.clientId + '"? Existing tokens for this client will be rejected immediately.')) {
    return;
  }
  try {
    await apiFetch('/admin/api/oauth-clients/' + encodeURIComponent(client.clientId), { method: 'DELETE' });
    await loadAccounts();
    showToast('Deleted OAuth client "' + client.clientId + '"', 'ok');
  } catch (err) {
    showToast(err.message, 'err');
  }
}

function openApiKeyModal(item) {
  state.editingApiKeyId = item ? item.id : null;
  el('apiKeyModalTitle').textContent = item ? 'Edit API Key: ' + item.id : 'New API Key';
  el('apiKeyModalError').classList.add('hidden');
  el('akId').value = item ? item.id : '';
  el('akId').disabled = Boolean(item);
  el('akName').value = item ? item.name : '';
  el('akKey').value = '';
  el('akKeyHint').textContent = item
    ? 'Leave blank to keep the existing key, or enter a new key (min 16 chars).'
    : 'Leave blank to auto-generate a secure 64-char hex key, or enter manually (min 16 chars).';
  el('akExpiresAt').value = item && item.expiresAt ? item.expiresAt : '';
  el('akEnabled').checked = item ? item.enabled : true;

  renderAllowedDatabasesCheckboxes('akAllowedDatabasesList', item ? item.allowedDatabases : []);
  el('akAllowedIps').value = item && Array.isArray(item.allowedIps) ? item.allowedIps.join('\n') : '';

  el('apiKeyModalBackdrop').classList.remove('hidden');
}

function closeApiKeyModal() {
  el('apiKeyModalBackdrop').classList.add('hidden');
}

function syncSecretModeUI() {
  const mode = el('ocSecretMode').value;
  el('ocCustomSecretField').classList.toggle('hidden', mode !== 'custom');
}

function openOAuthModal(client) {
  state.editingOAuthClientId = client ? client.clientId : null;
  el('oauthModalTitle').textContent = client ? 'Edit OAuth Client: ' + client.clientId : 'New OAuth Client';
  el('oauthModalError').classList.add('hidden');
  el('ocClientId').value = client ? client.clientId : '';
  el('ocClientId').disabled = Boolean(client);
  el('ocName').value = client ? client.name : '';
  el('ocApprovalPassword').value = '';
  el('ocApprovalPassword').required = !client;
  el('ocApprovalPasswordHint').textContent = client
    ? 'Leave blank to keep the current approval password, or enter a new password (min 6 chars).'
    : 'Required (min 6 chars). The user enters this password on /oauth/authorize.';

  const keepOpt = el('ocSecretMode').querySelector('option[value="keep"]');
  keepOpt.hidden = !client;
  el('ocSecretMode').value = client ? 'keep' : 'none';
  el('ocCustomSecret').value = '';
  syncSecretModeUI();

  el('ocRedirectUris').value = client ? client.redirectUris.join('\n') : '';
  el('ocScopes').value = client ? client.scopes.join(', ') : 'mcp:read';
  el('ocAccessTokenTtl').value = String(
    client && typeof client.accessTokenTtlSeconds === 'number'
      ? client.accessTokenTtlSeconds
      : 3600,
  );
  el('ocRefreshTokenTtl').value = String(
    client && typeof client.refreshTokenTtlSeconds === 'number'
      ? client.refreshTokenTtlSeconds
      : 2592000,
  );
  el('ocEnabled').checked = client ? client.enabled : true;

  renderAllowedDatabasesCheckboxes('ocAllowedDatabasesList', client ? client.allowedDatabases : []);
  el('ocAllowedIps').value =
    client && Array.isArray(client.allowedIps) ? client.allowedIps.join('\n') : '';

  el('oauthModalBackdrop').classList.remove('hidden');
}

function closeOAuthModal() {
  el('oauthModalBackdrop').classList.add('hidden');
}

export function bindAccountEvents() {
  el('newApiKeyBtn').addEventListener('click', () => openApiKeyModal(null));
  el('closeApiKeyModalBtn').addEventListener('click', closeApiKeyModal);
  el('cancelApiKeyBtn').addEventListener('click', closeApiKeyModal);

  el('apiKeyForm').addEventListener('submit', async (e) => {
    e.preventDefault();
    const errBox = el('apiKeyModalError');
    errBox.classList.add('hidden');

    const id = el('akId').value.trim();
    const name = el('akName').value.trim();
    const keyRaw = el('akKey').value.trim();
    const expiresRaw = el('akExpiresAt').value.trim();
    const enabled = el('akEnabled').checked;
    const allowedDatabases = getSelectedAllowedDatabases('akAllowedDatabasesList');
    const allowedIps = parseLinesInput(el('akAllowedIps').value);

    try {
      if (state.editingApiKeyId) {
        const payload = {
          name,
          enabled,
          expiresAt: expiresRaw ? expiresRaw : null,
          allowedDatabases,
          allowedIps,
        };
        if (keyRaw) {
          payload.key = keyRaw;
        }
        const res = await apiFetch(
          '/admin/api/api-keys/' + encodeURIComponent(state.editingApiKeyId),
          {
            method: 'PATCH',
            body: JSON.stringify(payload),
          },
        );
        closeApiKeyModal();
        await loadAccounts();
        if (res && res.rotatedKey) {
          showSecretBanner('Updated API Key "' + state.editingApiKeyId + '"', [
            { label: 'Bearer Key', value: res.rotatedKey },
          ]);
        }
        showToast('Saved API key "' + state.editingApiKeyId + '"', 'ok');
      } else {
        const payload = {
          id,
          name,
          enabled,
          expiresAt: expiresRaw ? expiresRaw : null,
          allowedDatabases,
          allowedIps,
        };
        if (keyRaw) {
          payload.key = keyRaw;
        }
        const res = await apiFetch('/admin/api/api-keys', {
          method: 'POST',
          body: JSON.stringify(payload),
        });
        closeApiKeyModal();
        await loadAccounts();
        if (res && res.account && res.account.key) {
          showSecretBanner('Created API Key "' + res.account.id + '" (copy now — shown once)', [
            { label: 'Bearer Key', value: res.account.key },
          ]);
        }
        showToast('Created API key "' + id + '"', 'ok');
      }
    } catch (err) {
      errBox.textContent = err.message;
      errBox.classList.remove('hidden');
    }
  });

  el('newOAuthClientBtn').addEventListener('click', () => openOAuthModal(null));
  el('closeOAuthModalBtn').addEventListener('click', closeOAuthModal);
  el('cancelOAuthBtn').addEventListener('click', closeOAuthModal);
  el('ocSecretMode').addEventListener('change', syncSecretModeUI);

  el('oauthForm').addEventListener('submit', async (e) => {
    e.preventDefault();
    const errBox = el('oauthModalError');
    errBox.classList.add('hidden');

    const clientId = el('ocClientId').value.trim();
    const name = el('ocName').value.trim();
    const approvalPassword = el('ocApprovalPassword').value;
    const secretMode = el('ocSecretMode').value;
    const customSecret = el('ocCustomSecret').value.trim();
    const redirectUris = parseLinesInput(el('ocRedirectUris').value);
    const scopes = el('ocScopes')
      .value.split(',')
      .map((s) => s.trim())
      .filter(Boolean);
    const accessTokenTtlSeconds = Number(el('ocAccessTokenTtl').value);
    const refreshTokenTtlSeconds = Number(el('ocRefreshTokenTtl').value);
    const enabled = el('ocEnabled').checked;
    const allowedDatabases = getSelectedAllowedDatabases('ocAllowedDatabasesList');
    const allowedIps = parseLinesInput(el('ocAllowedIps').value);

    try {
      if (state.editingOAuthClientId) {
        const payload = {
          name,
          enabled,
          redirectUris,
          scopes: scopes.length > 0 ? scopes : ['mcp:read'],
          accessTokenTtlSeconds,
          refreshTokenTtlSeconds,
          allowedDatabases,
          allowedIps,
        };
        if (approvalPassword) {
          payload.approvalPassword = approvalPassword;
        }
        if (secretMode === 'none') {
          payload.clientSecret = null;
        } else if (secretMode === 'generate') {
          payload.generateSecret = true;
        } else if (secretMode === 'custom') {
          payload.clientSecret = customSecret;
        }

        const res = await apiFetch(
          '/admin/api/oauth-clients/' + encodeURIComponent(state.editingOAuthClientId),
          {
            method: 'PATCH',
            body: JSON.stringify(payload),
          },
        );
        closeOAuthModal();
        await loadAccounts();
        if (res && res.generatedSecret) {
          showSecretBanner(
            'Updated OAuth Client "' + state.editingOAuthClientId + '" (copy now — shown once)',
            [
              { label: 'Client ID', value: state.editingOAuthClientId },
              { label: 'Client Secret', value: res.generatedSecret },
            ],
          );
        }
        showToast('Saved OAuth client "' + state.editingOAuthClientId + '"', 'ok');
      } else {
        const payload = {
          clientId,
          name,
          approvalPassword,
          enabled,
          redirectUris,
          scopes: scopes.length > 0 ? scopes : ['mcp:read'],
          accessTokenTtlSeconds,
          refreshTokenTtlSeconds,
          allowedDatabases,
          allowedIps,
        };
        if (secretMode === 'generate') {
          payload.generateSecret = true;
        } else if (secretMode === 'custom') {
          payload.clientSecret = customSecret;
        } else {
          payload.clientSecret = null;
        }

        const res = await apiFetch('/admin/api/oauth-clients', {
          method: 'POST',
          body: JSON.stringify(payload),
        });
        closeOAuthModal();
        await loadAccounts();
        const created = res && res.client ? res.client : null;
        if (created) {
          const entries = [{ label: 'Client ID', value: created.clientId }];
          if (created.clientSecret) {
            entries.push({ label: 'Client Secret', value: created.clientSecret });
          }
          showSecretBanner(
            'Created OAuth Client "' + created.clientId + '" (copy now — shown once)',
            entries,
          );
        }
        showToast('Created OAuth client "' + clientId + '"', 'ok');
      }
    } catch (err) {
      errBox.textContent = err.message;
      errBox.classList.remove('hidden');
    }
  });
}
