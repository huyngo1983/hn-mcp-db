import { apiFetch, createBadge, el, showToast } from './api.js';

let latestStats = null;

function formatTimestamp(iso) {
  if (!iso) return '-';
  const d = new Date(iso);
  return Number.isNaN(d.getTime()) ? iso : d.toLocaleString();
}

function renderEmptyRow(tbody, colSpan, text) {
  const tr = document.createElement('tr');
  const td = document.createElement('td');
  td.colSpan = colSpan;
  td.className = 'empty-cell';
  td.textContent = text;
  tr.appendChild(td);
  tbody.appendChild(tr);
}

export function renderStats(stats) {
  latestStats = stats;

  const totals = (stats && stats.totals) || { calls: 0, ok: 0, errors: 0, totalDurationMs: 0 };
  const calls = Number(totals.calls) || 0;
  const ok = Number(totals.ok) || 0;
  const errors = Number(totals.errors) || 0;
  const avgDuration = calls > 0 ? Math.round((Number(totals.totalDurationMs) || 0) / calls) : 0;
  const successRate = calls > 0 ? ((ok / calls) * 100).toFixed(1) + '%' : '-';

  el('statTotalCalls').textContent = String(calls);
  el('statSuccessRate').textContent = successRate;
  el('statTotalErrors').textContent = String(errors);
  el('statAvgDuration').textContent = avgDuration + 'ms';
  el('statsMetaHint').textContent =
    'Stored in data/usage-stats.json' +
    (stats && stats.updatedAt ? '  |  Last updated: ' + formatTimestamp(stats.updatedAt) : '');

  // By Tool
  const toolBody = el('statsByToolBody');
  toolBody.innerHTML = '';
  const toolEntries = Object.entries((stats && stats.byTool) || {}).sort(
    (a, b) => (b[1].calls || 0) - (a[1].calls || 0),
  );
  if (toolEntries.length === 0) {
    renderEmptyRow(toolBody, 6, 'No tool usage recorded yet.');
  } else {
    for (const [tool, bucket] of toolEntries) {
      const tr = document.createElement('tr');
      const tdTool = document.createElement('td');
      tdTool.className = 'mono';
      tdTool.textContent = tool;

      const tdCalls = document.createElement('td');
      tdCalls.className = 'mono';
      tdCalls.textContent = String(bucket.calls || 0);

      const tdOk = document.createElement('td');
      tdOk.className = 'mono';
      tdOk.textContent = String(bucket.ok || 0);

      const tdErr = document.createElement('td');
      tdErr.className = 'mono';
      tdErr.textContent = String(bucket.errors || 0);

      const tdAvg = document.createElement('td');
      tdAvg.className = 'mono';
      const avg = bucket.calls > 0 ? Math.round((bucket.totalDurationMs || 0) / bucket.calls) : 0;
      tdAvg.textContent = avg + 'ms';

      const tdLast = document.createElement('td');
      tdLast.className = 'mono muted-text';
      tdLast.textContent = formatTimestamp(bucket.lastUsedAt);

      tr.append(tdTool, tdCalls, tdOk, tdErr, tdAvg, tdLast);
      toolBody.appendChild(tr);
    }
  }

  // By Database
  const dbBody = el('statsByDbBody');
  dbBody.innerHTML = '';
  const dbEntries = Object.entries((stats && stats.byDatabase) || {}).sort(
    (a, b) => (b[1].calls || 0) - (a[1].calls || 0),
  );
  if (dbEntries.length === 0) {
    renderEmptyRow(dbBody, 7, 'No database usage recorded yet.');
  } else {
    for (const [dbId, bucket] of dbEntries) {
      const tr = document.createElement('tr');
      const tdDb = document.createElement('td');
      tdDb.className = 'mono';
      tdDb.textContent = dbId;

      const tdProv = document.createElement('td');
      tdProv.appendChild(createBadge(bucket.provider || '-', 'badge-info'));

      const tdCalls = document.createElement('td');
      tdCalls.className = 'mono';
      tdCalls.textContent = String(bucket.calls || 0);

      const tdOk = document.createElement('td');
      tdOk.className = 'mono';
      tdOk.textContent = String(bucket.ok || 0);

      const tdErr = document.createElement('td');
      tdErr.className = 'mono';
      tdErr.textContent = String(bucket.errors || 0);

      const tdAvg = document.createElement('td');
      tdAvg.className = 'mono';
      const avg = bucket.calls > 0 ? Math.round((bucket.totalDurationMs || 0) / bucket.calls) : 0;
      tdAvg.textContent = avg + 'ms';

      const tdLast = document.createElement('td');
      tdLast.className = 'mono muted-text';
      tdLast.textContent = formatTimestamp(bucket.lastUsedAt);

      tr.append(tdDb, tdProv, tdCalls, tdOk, tdErr, tdAvg, tdLast);
      dbBody.appendChild(tr);
    }
  }

  // By Account
  const accBody = el('statsByAccountBody');
  accBody.innerHTML = '';
  const accEntries = Object.entries((stats && stats.byAccount) || {}).sort(
    (a, b) => (b[1].calls || 0) - (a[1].calls || 0),
  );
  if (accEntries.length === 0) {
    renderEmptyRow(accBody, 6, 'No account usage recorded yet.');
  } else {
    for (const [accId, bucket] of accEntries) {
      const tr = document.createElement('tr');
      const tdId = document.createElement('td');
      tdId.className = 'mono';
      tdId.textContent = accId;

      const tdName = document.createElement('td');
      tdName.textContent = bucket.accountName || accId;

      const tdCalls = document.createElement('td');
      tdCalls.className = 'mono';
      tdCalls.textContent = String(bucket.calls || 0);

      const tdOk = document.createElement('td');
      tdOk.className = 'mono';
      tdOk.textContent = String(bucket.ok || 0);

      const tdErr = document.createElement('td');
      tdErr.className = 'mono';
      tdErr.textContent = String(bucket.errors || 0);

      const tdLast = document.createElement('td');
      tdLast.className = 'mono muted-text';
      tdLast.textContent = formatTimestamp(bucket.lastUsedAt);

      tr.append(tdId, tdName, tdCalls, tdOk, tdErr, tdLast);
      accBody.appendChild(tr);
    }
  }

  // Daily Activity (latest 14 days)
  const dayBody = el('statsByDayBody');
  dayBody.innerHTML = '';
  const dayEntries = Object.entries((stats && stats.byDay) || {})
    .sort((a, b) => b[0].localeCompare(a[0]))
    .slice(0, 14);
  if (dayEntries.length === 0) {
    renderEmptyRow(dayBody, 4, 'No daily activity recorded yet.');
  } else {
    for (const [day, bucket] of dayEntries) {
      const tr = document.createElement('tr');
      const tdDay = document.createElement('td');
      tdDay.className = 'mono';
      tdDay.textContent = day;

      const tdCalls = document.createElement('td');
      tdCalls.className = 'mono';
      tdCalls.textContent = String(bucket.calls || 0);

      const tdOk = document.createElement('td');
      tdOk.className = 'mono';
      tdOk.textContent = String(bucket.ok || 0);

      const tdErr = document.createElement('td');
      tdErr.className = 'mono';
      tdErr.textContent = String(bucket.errors || 0);

      tr.append(tdDay, tdCalls, tdOk, tdErr);
      dayBody.appendChild(tr);
    }
  }
}

export async function loadStats() {
  const data = await apiFetch('/admin/api/stats', { method: 'GET' });
  renderStats(data && data.stats ? data.stats : null);
}

export function bindStatsEvents() {
  el('statsRefreshBtn').addEventListener('click', () => {
    loadStats()
      .then(() => showToast('Refreshed usage stats', 'ok'))
      .catch((err) => showToast(err.message, 'err'));
  });

  el('statsExportBtn').addEventListener('click', () => {
    const payload = JSON.stringify(latestStats || {}, null, 2) + '\n';
    const blob = new Blob([payload], { type: 'application/json;charset=utf-8' });
    const url = URL.createObjectURL(blob);
    const a = document.createElement('a');
    const stamp = new Date().toISOString().replace(/[-:]/g, '').replace(/\.\d+Z$/, 'Z');
    a.href = url;
    a.download = 'hn-mcp-db-usage-stats-' + stamp + '.json';
    document.body.appendChild(a);
    a.click();
    a.remove();
    URL.revokeObjectURL(url);
  });

  el('statsResetBtn').addEventListener('click', async () => {
    if (!confirm('Reset all MCP tool usage statistics in data/usage-stats.json?')) return;
    try {
      await apiFetch('/admin/api/stats', { method: 'DELETE' });
      await loadStats();
      showToast('Reset usage stats', 'ok');
    } catch (err) {
      showToast(err.message, 'err');
    }
  });
}
