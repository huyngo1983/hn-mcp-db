import {
  apiFetch,
  createBadge,
  el,
  parseListInput,
  showToast,
  updateSummaryBar,
} from './api.js';
import { state } from './state.js';

let onDatabasesUpdatedHook = null;

export function setOnDatabasesUpdated(fn) {
  onDatabasesUpdatedHook = fn;
}

function notifyDatabasesUpdated() {
  if (onDatabasesUpdatedHook) {
    onDatabasesUpdatedHook();
  }
}

function getStatusBadge(conn) {
  if (!conn.enabled) {
    return createBadge('Disabled', 'badge-off');
  }
  if (conn.status && conn.status.connected) {
    return createBadge('Connected', 'badge-ok');
  }
  return createBadge('Disconnected', 'badge-warn');
}

function formatConnectionTarget(conn) {
  if (conn.status && conn.status.target) {
    return conn.status.target;
  }
  if (conn.provider === 'mssql') {
    return conn.mode === 'connectionString'
      ? conn.connectionStringMasked || '(connectionString)'
      : (conn.host || '127.0.0.1') + ':' + (conn.port || 1433) + '/' + (conn.database || '');
  }
  if (conn.provider === 'mongo') {
    return conn.mode === 'uri'
      ? conn.uriMasked || '(uri)'
      : (conn.host || '127.0.0.1') + ':' + (conn.port || 27017) + '/' + (conn.database || '');
  }
  return conn.mode === 'connectionString'
    ? conn.connectionStringMasked || '(connectionString)'
    : (conn.host || '127.0.0.1') + ':' + (conn.port || 5432) + '/' + (conn.database || '');
}

function findAccountsReferencingDatabase(databaseId) {
  const affected = [];
  for (const key of state.apiKeys || []) {
    if (Array.isArray(key.allowedDatabases) && key.allowedDatabases.includes(databaseId)) {
      affected.push('API Key "' + key.id + '"');
    }
  }
  for (const client of state.oauthClients || []) {
    if (Array.isArray(client.allowedDatabases) && client.allowedDatabases.includes(databaseId)) {
      affected.push('OAuth Client "' + client.clientId + '"');
    }
  }
  return affected;
}

function syncDbFilterButtons() {
  const mapping = [
    ['dbFilterAllBtn', 'all'],
    ['dbFilterMssqlBtn', 'mssql'],
    ['dbFilterMongoBtn', 'mongo'],
    ['dbFilterPgBtn', 'pg'],
  ];
  for (const [btnId, val] of mapping) {
    el(btnId).classList.toggle('active', state.dbFilterProvider === val);
  }
}

export function renderDatabases() {
  syncDbFilterButtons();

  const connections = state.databases && Array.isArray(state.databases.connections)
    ? state.databases.connections
    : [];

  const filtered =
    state.dbFilterProvider === 'all'
      ? connections
      : connections.filter((c) => c.provider === state.dbFilterProvider);

  el('dbCountSummary').textContent =
    'Showing ' + filtered.length + ' of ' + connections.length + ' connection(s)';

  const grid = el('databasesGrid');
  grid.innerHTML = '';

  if (filtered.length === 0) {
    const empty = document.createElement('div');
    empty.className = 'db-empty';
    empty.textContent =
      connections.length === 0
        ? 'No databases configured yet. Click "+ Add Database" to create one.'
        : 'No databases match the selected provider filter.';
    grid.appendChild(empty);
    return;
  }

  for (const conn of filtered) {
    const card = document.createElement('div');
    card.className = 'db-card';

    const head = document.createElement('div');
    head.className = 'db-card-head';

    const titleWrap = document.createElement('div');
    const title = document.createElement('h3');
    title.className = 'db-card-title';
    title.textContent = conn.name;

    const idLine = document.createElement('div');
    idLine.className = 'db-card-id mono';
    idLine.textContent = conn.id;
    titleWrap.append(title, idLine);

    const badges = document.createElement('div');
    badges.className = 'badge-row';
    badges.append(createBadge(conn.provider, 'badge-info'), getStatusBadge(conn));
    if (!conn.envAllowed) {
      const envBadge = createBadge('Remote / Env-Filtered', 'badge-muted');
      envBadge.title = 'Not opened in this container (managed by another worker container)';
      badges.appendChild(envBadge);
    }

    head.append(titleWrap, badges);
    card.appendChild(head);

    if (conn.description) {
      const desc = document.createElement('p');
      desc.className = 'db-card-desc';
      desc.textContent = conn.description;
      card.appendChild(desc);
    }

    const meta = document.createElement('div');
    meta.className = 'db-card-meta mono';

    const targetRow = document.createElement('div');
    targetRow.textContent = 'Target: ' + formatConnectionTarget(conn);
    meta.appendChild(targetRow);

    const allowlist = conn.provider === 'mongo' ? conn.allowedCollections : conn.allowedTables;
    const allowLabel = conn.provider === 'mongo' ? 'Collections' : 'Tables';
    const allowRow = document.createElement('div');
    allowRow.textContent =
      allowlist && allowlist.length > 0
        ? allowLabel + ': ' + allowlist.join(', ')
        : allowLabel + ': All';
    meta.appendChild(allowRow);

    card.appendChild(meta);

    const actions = document.createElement('div');
    actions.className = 'db-card-actions';

    const editBtn = document.createElement('button');
    editBtn.type = 'button';
    editBtn.className = 'btn-secondary btn-sm';
    editBtn.textContent = 'Edit';
    editBtn.addEventListener('click', () => openDatabaseModal(conn));

    const testBtn = document.createElement('button');
    testBtn.type = 'button';
    testBtn.className = 'btn-secondary btn-sm';
    testBtn.textContent = 'Test';
    testBtn.addEventListener('click', () => quickTestDatabase(conn, testBtn));

    const toggleBtn = document.createElement('button');
    toggleBtn.type = 'button';
    toggleBtn.className = 'btn-secondary btn-sm';
    toggleBtn.textContent = conn.enabled ? 'Disable' : 'Enable';
    toggleBtn.addEventListener('click', () => toggleDatabaseEnabled(conn));

    const deleteBtn = document.createElement('button');
    deleteBtn.type = 'button';
    deleteBtn.className = 'btn-danger btn-sm';
    deleteBtn.textContent = 'Delete';
    deleteBtn.addEventListener('click', () => deleteDatabase(conn));

    actions.append(editBtn, testBtn, toggleBtn, deleteBtn);
    card.appendChild(actions);

    grid.appendChild(card);
  }
}

export async function loadDatabases() {
  const data = await apiFetch('/admin/api/databases', { method: 'GET' });
  state.databases = {
    version: data.version || 2,
    connections: Array.isArray(data.connections) ? data.connections : [],
  };
  updateSummaryBar();
  renderDatabases();
  notifyDatabasesUpdated();
}

async function quickTestDatabase(conn, btn) {
  btn.disabled = true;
  const prevText = btn.textContent;
  btn.textContent = 'Testing...';
  try {
    const res = await apiFetch('/admin/api/databases/' + encodeURIComponent(conn.id) + '/test', {
      method: 'POST',
      body: JSON.stringify({ provider: conn.provider }),
    });
    if (res.ok) {
      showToast('Connected "' + conn.id + '" -> ' + (res.target || 'OK'), 'ok');
    } else {
      showToast('Test failed for "' + conn.id + '": ' + (res.error || 'Unknown error'), 'err');
    }
  } catch (err) {
    showToast(err.message, 'err');
  } finally {
    btn.disabled = false;
    btn.textContent = prevText;
  }
}

async function toggleDatabaseEnabled(conn) {
  try {
    await apiFetch('/admin/api/databases/' + encodeURIComponent(conn.id), {
      method: 'PUT',
      body: JSON.stringify({
        provider: conn.provider,
        enabled: !conn.enabled,
      }),
    });
    await loadDatabases();
    showToast((conn.enabled ? 'Disabled' : 'Enabled') + ' database "' + conn.id + '"', 'ok');
    setTimeout(() => loadDatabases().catch(() => undefined), 1500);
  } catch (err) {
    showToast(err.message, 'err');
  }
}

async function deleteDatabase(conn) {
  const affected = findAccountsReferencingDatabase(conn.id);
  let promptMsg = 'Delete database connection "' + conn.id + '" (' + conn.name + ')? This cannot be undone.';
  if (affected.length > 0) {
    promptMsg =
      'Warning: "' +
      conn.id +
      '" is currently referenced in allowedDatabases by ' +
      affected.join(', ') +
      '.\n\nDeleting it will leave a missing-database warning on those accounts until updated.\n\nProceed with deletion?';
  }
  if (!confirm(promptMsg)) {
    return;
  }

  try {
    await apiFetch('/admin/api/databases/' + encodeURIComponent(conn.id), {
      method: 'DELETE',
    });
    await loadDatabases();
    showToast('Deleted database "' + conn.id + '"', 'ok');
  } catch (err) {
    showToast(err.message, 'err');
  }
}

function syncDbProviderSection() {
  const provider = el('dbProvider').value;
  el('dbSectionMssql').classList.toggle('hidden', provider !== 'mssql');
  el('dbSectionMongo').classList.toggle('hidden', provider !== 'mongo');
  el('dbSectionPg').classList.toggle('hidden', provider !== 'pg');
}

function syncMssqlModeUI() {
  const mode = el('dbMssqlMode').value;
  el('dbMssqlConnStrFields').classList.toggle('hidden', mode !== 'connectionString');
  el('dbMssqlParamsFields').classList.toggle('hidden', mode !== 'params');
}

function syncMongoModeUI() {
  const mode = el('dbMongoMode').value;
  el('dbMongoUriFields').classList.toggle('hidden', mode !== 'uri');
  el('dbMongoParamsFields').classList.toggle('hidden', mode !== 'params');
}

function syncPgModeUI() {
  const mode = el('dbPgMode').value;
  el('dbPgConnStrFields').classList.toggle('hidden', mode !== 'connectionString');
  el('dbPgParamsFields').classList.toggle('hidden', mode !== 'params');
}

function resetProviderDefaults() {
  el('dbMssqlMode').value = 'connectionString';
  el('dbMssqlConnStr').value = '';
  el('dbMssqlConnStrHint').textContent = '';
  el('dbMssqlHost').value = '127.0.0.1';
  el('dbMssqlPort').value = 1433;
  el('dbMssqlUser').value = '';
  el('dbMssqlPassword').value = '';
  el('dbMssqlPasswordHint').textContent = '';
  el('dbMssqlDatabase').value = '';
  el('dbMssqlEncrypt').checked = false;
  el('dbMssqlTrustCert').checked = true;
  el('dbMssqlAllowedTables').value = '';

  el('dbMongoMode').value = 'uri';
  el('dbMongoUri').value = '';
  el('dbMongoUriHint').textContent = '';
  el('dbMongoHost').value = '127.0.0.1';
  el('dbMongoPort').value = 27017;
  el('dbMongoUser').value = '';
  el('dbMongoPassword').value = '';
  el('dbMongoPasswordHint').textContent = '';
  el('dbMongoDatabase').value = '';
  el('dbMongoAuthSource').value = 'admin';
  el('dbMongoAllowedCollections').value = '';

  el('dbPgMode').value = 'connectionString';
  el('dbPgConnStr').value = '';
  el('dbPgConnStrHint').textContent = '';
  el('dbPgHost').value = '127.0.0.1';
  el('dbPgPort').value = 5432;
  el('dbPgUser').value = '';
  el('dbPgPassword').value = '';
  el('dbPgPasswordHint').textContent = '';
  el('dbPgDatabase').value = '';
  el('dbPgSsl').checked = false;
  el('dbPgRejectUnauthorized').checked = false;
  el('dbPgAllowedTables').value = '';
}

function openDatabaseModal(conn) {
  state.editingDatabaseId = conn ? conn.id : null;
  el('dbModalTitle').textContent = conn ? 'Edit Database: ' + conn.id : 'Add Database Connection';
  el('dbModalError').classList.add('hidden');
  el('dbModalTestResult').classList.add('hidden');
  resetProviderDefaults();

  el('dbId').value = conn ? conn.id : '';
  el('dbId').disabled = Boolean(conn);
  el('dbProvider').value = conn ? conn.provider : 'mssql';
  el('dbProvider').disabled = Boolean(conn);
  el('dbName').value = conn ? conn.name : '';
  el('dbDescription').value = conn && conn.description ? conn.description : '';
  el('dbEnabled').checked = conn ? conn.enabled : true;

  if (conn && conn.provider === 'mssql') {
    el('dbMssqlMode').value = conn.mode || 'connectionString';
    el('dbMssqlConnStrHint').textContent = conn.connectionStringMasked
      ? 'Current: ' + conn.connectionStringMasked + ' (leave blank to keep)'
      : 'Example: Server=127.0.0.1,1433;Database=master;User Id=sa;Password=...;';
    el('dbMssqlHost').value = conn.host || '127.0.0.1';
    el('dbMssqlPort').value = conn.port || 1433;
    el('dbMssqlUser').value = conn.user || '';
    el('dbMssqlPasswordHint').textContent = conn.hasPassword
      ? 'Password is saved (leave blank to keep existing).'
      : 'Enter password.';
    el('dbMssqlDatabase').value = conn.database || '';
    el('dbMssqlEncrypt').checked = Boolean(conn.encrypt);
    el('dbMssqlTrustCert').checked = Boolean(conn.trustServerCertificate);
    el('dbMssqlAllowedTables').value = (conn.allowedTables || []).join('\n');
  } else if (conn && conn.provider === 'mongo') {
    el('dbMongoMode').value = conn.mode || 'uri';
    el('dbMongoUriHint').textContent = conn.uriMasked
      ? 'Current: ' + conn.uriMasked + ' (leave blank to keep)'
      : 'Example: mongodb://user:pass@127.0.0.1:27017/mydb?authSource=admin';
    el('dbMongoHost').value = conn.host || '127.0.0.1';
    el('dbMongoPort').value = conn.port || 27017;
    el('dbMongoUser').value = conn.user || '';
    el('dbMongoPasswordHint').textContent = conn.hasPassword
      ? 'Password is saved (leave blank to keep existing).'
      : 'Enter password if authentication is enabled.';
    el('dbMongoDatabase').value = conn.database || '';
    el('dbMongoAuthSource').value = conn.authSource || 'admin';
    el('dbMongoAllowedCollections').value = (conn.allowedCollections || []).join('\n');
  } else if (conn && conn.provider === 'pg') {
    el('dbPgMode').value = conn.mode || 'connectionString';
    el('dbPgConnStrHint').textContent = conn.connectionStringMasked
      ? 'Current: ' + conn.connectionStringMasked + ' (leave blank to keep)'
      : 'Example: postgresql://user:pass@127.0.0.1:5432/mydb';
    el('dbPgHost').value = conn.host || '127.0.0.1';
    el('dbPgPort').value = conn.port || 5432;
    el('dbPgUser').value = conn.user || '';
    el('dbPgPasswordHint').textContent = conn.hasPassword
      ? 'Password is saved (leave blank to keep existing).'
      : 'Enter password.';
    el('dbPgDatabase').value = conn.database || '';
    el('dbPgSsl').checked = Boolean(conn.ssl);
    el('dbPgRejectUnauthorized').checked = Boolean(conn.rejectUnauthorized);
    el('dbPgAllowedTables').value = (conn.allowedTables || []).join('\n');
  }

  syncDbProviderSection();
  syncMssqlModeUI();
  syncMongoModeUI();
  syncPgModeUI();
  el('dbModalBackdrop').classList.remove('hidden');
}

function closeDatabaseModal() {
  el('dbModalBackdrop').classList.add('hidden');
}

function buildDatabaseFormPayload(isCreate) {
  const provider = el('dbProvider').value;
  const payload = {
    ...(isCreate ? { id: el('dbId').value.trim() } : {}),
    provider,
    name: el('dbName').value.trim(),
    description: el('dbDescription').value.trim(),
    enabled: el('dbEnabled').checked,
  };

  if (provider === 'mssql') {
    payload.mode = el('dbMssqlMode').value;
    const connStr = el('dbMssqlConnStr').value.trim();
    if (connStr) payload.connectionString = connStr;
    payload.host = el('dbMssqlHost').value.trim();
    payload.port = Number.parseInt(el('dbMssqlPort').value, 10) || 1433;
    payload.user = el('dbMssqlUser').value.trim();
    const pwd = el('dbMssqlPassword').value;
    if (pwd) payload.password = pwd;
    payload.database = el('dbMssqlDatabase').value.trim();
    payload.encrypt = el('dbMssqlEncrypt').checked;
    payload.trustServerCertificate = el('dbMssqlTrustCert').checked;
    payload.allowedTables = parseListInput(el('dbMssqlAllowedTables').value);
    return payload;
  }

  if (provider === 'mongo') {
    payload.mode = el('dbMongoMode').value;
    const uri = el('dbMongoUri').value.trim();
    if (uri) payload.uri = uri;
    payload.host = el('dbMongoHost').value.trim();
    payload.port = Number.parseInt(el('dbMongoPort').value, 10) || 27017;
    payload.user = el('dbMongoUser').value.trim();
    const pwd = el('dbMongoPassword').value;
    if (pwd) payload.password = pwd;
    payload.database = el('dbMongoDatabase').value.trim();
    payload.authSource = el('dbMongoAuthSource').value.trim() || 'admin';
    payload.allowedCollections = parseListInput(el('dbMongoAllowedCollections').value);
    return payload;
  }

  payload.mode = el('dbPgMode').value;
  const connStr = el('dbPgConnStr').value.trim();
  if (connStr) payload.connectionString = connStr;
  payload.host = el('dbPgHost').value.trim();
  payload.port = Number.parseInt(el('dbPgPort').value, 10) || 5432;
  payload.user = el('dbPgUser').value.trim();
  const pwd = el('dbPgPassword').value;
  if (pwd) payload.password = pwd;
  payload.database = el('dbPgDatabase').value.trim();
  payload.ssl = el('dbPgSsl').checked;
  payload.rejectUnauthorized = el('dbPgRejectUnauthorized').checked;
  payload.allowedTables = parseListInput(el('dbPgAllowedTables').value);
  return payload;
}

function showModalTestResult(result) {
  const box = el('dbModalTestResult');
  box.className = 'test-result ' + (result.ok ? 'ok' : 'err');
  box.textContent = result.ok
    ? 'Connection succeeded! Target: ' + (result.target || 'connected')
    : 'Connection failed: ' + (result.error || 'Unknown error');
}

export function bindDatabaseEvents() {
  el('newDatabaseBtn').addEventListener('click', () => openDatabaseModal(null));
  el('closeDbModalBtn').addEventListener('click', closeDatabaseModal);
  el('cancelDbBtn').addEventListener('click', closeDatabaseModal);

  el('dbFilterAllBtn').addEventListener('click', () => {
    state.dbFilterProvider = 'all';
    renderDatabases();
  });
  el('dbFilterMssqlBtn').addEventListener('click', () => {
    state.dbFilterProvider = 'mssql';
    renderDatabases();
  });
  el('dbFilterMongoBtn').addEventListener('click', () => {
    state.dbFilterProvider = 'mongo';
    renderDatabases();
  });
  el('dbFilterPgBtn').addEventListener('click', () => {
    state.dbFilterProvider = 'pg';
    renderDatabases();
  });

  el('dbProvider').addEventListener('change', syncDbProviderSection);
  el('dbMssqlMode').addEventListener('change', syncMssqlModeUI);
  el('dbMongoMode').addEventListener('change', syncMongoModeUI);
  el('dbPgMode').addEventListener('change', syncPgModeUI);

  el('dbTestConnBtn').addEventListener('click', async () => {
    const btn = el('dbTestConnBtn');
    btn.disabled = true;
    btn.textContent = 'Testing...';
    el('dbModalError').classList.add('hidden');
    try {
      const payload = buildDatabaseFormPayload(!state.editingDatabaseId);
      const endpoint = state.editingDatabaseId
        ? '/admin/api/databases/' + encodeURIComponent(state.editingDatabaseId) + '/test'
        : '/admin/api/databases/test';
      const res = await apiFetch(endpoint, {
        method: 'POST',
        body: JSON.stringify(payload),
      });
      showModalTestResult(res);
    } catch (err) {
      showModalTestResult({ ok: false, error: err.message });
    } finally {
      btn.disabled = false;
      btn.textContent = 'Test Connection';
    }
  });

  el('dbForm').addEventListener('submit', async (e) => {
    e.preventDefault();
    const errBox = el('dbModalError');
    errBox.classList.add('hidden');

    const isEditing = Boolean(state.editingDatabaseId);
    const payload = buildDatabaseFormPayload(!isEditing);

    try {
      if (isEditing) {
        await apiFetch('/admin/api/databases/' + encodeURIComponent(state.editingDatabaseId), {
          method: 'PUT',
          body: JSON.stringify(payload),
        });
        closeDatabaseModal();
        await loadDatabases();
        showToast('Updated database "' + state.editingDatabaseId + '"', 'ok');
      } else {
        await apiFetch('/admin/api/databases', {
          method: 'POST',
          body: JSON.stringify(payload),
        });
        closeDatabaseModal();
        await loadDatabases();
        showToast('Created database "' + payload.id + '"', 'ok');
      }
      setTimeout(() => loadDatabases().catch(() => undefined), 1500);
    } catch (err) {
      errBox.textContent = err.message;
      errBox.classList.remove('hidden');
    }
  });
}
