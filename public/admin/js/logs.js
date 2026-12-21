import { apiFetch, createBadge, el, showToast } from './api.js';
import { logsState, state } from './state.js';

function getLogsRefreshIntervalSec() {
  const selectVal = el('logsRefreshSelect').value;
  if (selectVal === '0') return 0;
  if (selectVal === 'custom') {
    const parsed = Number.parseInt(el('logsRefreshCustomSec').value, 10);
    if (!Number.isFinite(parsed)) return 10;
    return Math.min(3600, Math.max(2, parsed));
  }
  const parsed = Number.parseInt(selectVal, 10);
  return Number.isFinite(parsed) && parsed > 0 ? parsed : 0;
}

function updateLogsRefreshStatus() {
  const statusEl = el('logsRefreshStatus');
  if (!logsState.refreshTimer || !logsState.nextRefreshAt) {
    statusEl.classList.add('hidden');
    statusEl.textContent = '';
    return;
  }
  const remaining = Math.max(0, Math.ceil((logsState.nextRefreshAt - Date.now()) / 1000));
  statusEl.textContent = 'Next: ' + remaining + 's';
  statusEl.classList.remove('hidden');
}

export function stopLogsAutoRefresh() {
  if (logsState.refreshTimer) {
    clearInterval(logsState.refreshTimer);
    logsState.refreshTimer = null;
  }
  if (logsState.countdownTimer) {
    clearInterval(logsState.countdownTimer);
    logsState.countdownTimer = null;
  }
  logsState.nextRefreshAt = 0;
  const statusEl = el('logsRefreshStatus');
  if (statusEl) {
    statusEl.classList.add('hidden');
    statusEl.textContent = '';
  }
}

export function syncLogsAutoRefresh() {
  stopLogsAutoRefresh();
  const isLogsVisible =
    !el('dashboardView').classList.contains('hidden') &&
    !el('panelLogs').classList.contains('hidden');
  const intervalSec = getLogsRefreshIntervalSec();
  if (!isLogsVisible || intervalSec <= 0) {
    return;
  }
  const intervalMs = intervalSec * 1000;
  logsState.nextRefreshAt = Date.now() + intervalMs;
  logsState.refreshTimer = setInterval(() => {
    logsState.nextRefreshAt = Date.now() + intervalMs;
    loadLogs(true).catch(() => undefined);
  }, intervalMs);
  logsState.countdownTimer = setInterval(updateLogsRefreshStatus, 1000);
  updateLogsRefreshStatus();
}

export function syncDatabaseFilterOptions() {
  const select = el('logFilterDatabase');
  if (!select) return;
  const prevValue = select.value;
  select.innerHTML = '';

  const allOpt = document.createElement('option');
  allOpt.value = '';
  allOpt.textContent = 'All Databases';
  select.appendChild(allOpt);

  const conns = state.databases && Array.isArray(state.databases.connections)
    ? state.databases.connections
    : [];
  const seen = new Set();
  for (const conn of conns) {
    if (seen.has(conn.id)) continue;
    seen.add(conn.id);
    const opt = document.createElement('option');
    opt.value = conn.id;
    opt.textContent = conn.id + ' (' + conn.provider + ')';
    select.appendChild(opt);
  }

  if (prevValue && seen.has(prevValue)) {
    select.value = prevValue;
  }
}

export function syncDateFilterOptions(availableDates) {
  const select = el('logFilterDate');
  if (!select) return;
  const prevValue = select.value;
  select.innerHTML = '';

  const allOpt = document.createElement('option');
  allOpt.value = '';
  allOpt.textContent = 'All Dates';
  select.appendChild(allOpt);

  const dates = Array.isArray(availableDates) ? availableDates : [];
  const seen = new Set();
  for (const d of dates) {
    if (seen.has(d)) continue;
    seen.add(d);
    const opt = document.createElement('option');
    opt.value = d;
    opt.textContent = d;
    select.appendChild(opt);
  }

  if (prevValue && seen.has(prevValue)) {
    select.value = prevValue;
  }
}

function formatLogTime(ts, singleDate) {
  const d = new Date(ts);
  if (Number.isNaN(d.getTime())) return String(ts || '-');
  return singleDate ? d.toLocaleTimeString() : d.toLocaleString();
}

function setLogsViewMode(mode) {
  logsState.mode = mode === 'group' ? 'group' : 'normal';
  el('logsModeNormalBtn').classList.toggle('active', logsState.mode === 'normal');
  el('logsModeGroupBtn').classList.toggle('active', logsState.mode === 'group');
  el('logGroupGapSec').classList.toggle('hidden', logsState.mode !== 'group');
  renderLogs(logsState.items, logsState.availableDates, logsState.selectedDate);
}

function formatLogDetails(entry) {
  const parts = [];
  if (entry.collection) parts.push('collection: ' + entry.collection);
  if (entry.query) parts.push(entry.query);
  if (entry.params) parts.push('params: ' + JSON.stringify(entry.params, null, 2));
  if (entry.error) parts.push('error: ' + entry.error);
  return parts.join('\n') || '-';
}

function getEntryKey(entry) {
  return (
    entry.id ||
    [entry.timestamp, entry.provider, entry.databaseId || '', entry.operation, entry.durationMs].join('|')
  );
}

function formatOperationChain(entries) {
  const parts = [];
  for (const entry of entries) {
    const op = entry.operation || 'unknown';
    const last = parts[parts.length - 1];
    if (last && last.op === op) {
      last.count += 1;
    } else {
      parts.push({ op, count: 1 });
    }
  }
  return parts.map((p) => (p.count > 1 ? p.op + ' ×' + p.count : p.op)).join(' → ');
}

function groupLogEntries(logs, gapSeconds) {
  const gapMs = Math.max(1, gapSeconds) * 1000;
  const sortedAsc = [...logs].sort((a, b) => Date.parse(a.timestamp) - Date.parse(b.timestamp));
  const activeByIdentity = new Map();
  const groups = [];

  for (const entry of sortedAsc) {
    const ts = Date.parse(entry.timestamp) || 0;
    const identityKey =
      (entry.accountId || '-') + '|' + (entry.ip || '-') + '|' + (entry.userAgent || '-');
    const current = activeByIdentity.get(identityKey);

    if (current && ts - current.lastTs <= gapMs) {
      current.entries.push(entry);
      current.lastTs = ts;
      if (!current.accountName && entry.accountName) {
        current.accountName = entry.accountName;
      }
    } else {
      const group = {
        key: identityKey + '|' + ts,
        ip: entry.ip || '-',
        userAgent: entry.userAgent || '',
        accountId: entry.accountId || '-',
        accountName: entry.accountName || '',
        startTs: ts,
        lastTs: ts,
        entries: [entry],
      };
      activeByIdentity.set(identityKey, group);
      groups.push(group);
    }
  }

  groups.sort((a, b) => b.lastTs - a.lastTs);
  return groups;
}

function buildCopyButton(text) {
  const copyBtn = document.createElement('button');
  copyBtn.type = 'button';
  copyBtn.className = 'btn-secondary btn-sm';
  copyBtn.textContent = 'Copy';
  copyBtn.addEventListener('click', async () => {
    try {
      await navigator.clipboard.writeText(text);
      showToast('Copied query details.', 'ok');
    } catch {
      showToast('Clipboard blocked; copy manually.', 'err');
    }
  });
  return copyBtn;
}

function buildClientCell(ip, userAgent) {
  const td = document.createElement('td');
  const ipDiv = document.createElement('div');
  ipDiv.className = 'mono';
  ipDiv.textContent = ip || '-';
  td.appendChild(ipDiv);

  if (userAgent) {
    const uaDiv = document.createElement('div');
    uaDiv.className = 'log-ua-sub mono';
    uaDiv.textContent = userAgent;
    uaDiv.title = userAgent;
    td.appendChild(uaDiv);
  }
  return td;
}

function renderNormalLogs(tbody, logs) {
  for (const entry of logs) {
    const entryKey = getEntryKey(entry);
    const isInitiallyExpanded = logsState.expandedNormalIds.has(entryKey);

    const tr = document.createElement('tr');
    if (isInitiallyExpanded) tr.classList.add('log-row-expanded');

    const tdIp = buildClientCell(entry.ip, entry.userAgent);

    const tdTime = document.createElement('td');
    tdTime.className = 'mono';
    tdTime.textContent = formatLogTime(entry.timestamp, Boolean(logsState.selectedDate));
    tdTime.title = entry.timestamp || '';

    const tdProvider = document.createElement('td');
    const provWrap = document.createElement('div');
    provWrap.className = 'badge-row';
    provWrap.appendChild(createBadge(entry.provider, 'badge-info'));
    if (entry.databaseId) {
      provWrap.appendChild(createBadge(entry.databaseId, 'badge-muted mono'));
    }
    tdProvider.appendChild(provWrap);

    const tdOp = document.createElement('td');
    tdOp.className = 'mono';
    tdOp.textContent = entry.operation;

    const tdAcc = document.createElement('td');
    tdAcc.className = 'mono';
    tdAcc.textContent = entry.accountId || '-';

    const tdStatus = document.createElement('td');
    tdStatus.appendChild(
      createBadge(entry.status, entry.status === 'ok' ? 'badge-ok' : 'badge-off'),
    );

    const tdDur = document.createElement('td');
    tdDur.className = 'mono';
    tdDur.textContent = entry.durationMs + 'ms';

    const tdCount = document.createElement('td');
    tdCount.className = 'mono';
    tdCount.textContent = entry.resultCount !== undefined ? String(entry.resultCount) : '-';

    const detailsText = formatLogDetails(entry);

    const tdDetail = document.createElement('td');
    const toggleBtn = document.createElement('button');
    toggleBtn.type = 'button';
    toggleBtn.className = 'btn-secondary btn-sm log-toggle-btn';
    toggleBtn.setAttribute('aria-expanded', String(isInitiallyExpanded));
    toggleBtn.textContent = isInitiallyExpanded ? '▾ Collapse' : '▸ Expand';
    tdDetail.appendChild(toggleBtn);

    tr.append(tdIp, tdTime, tdProvider, tdOp, tdAcc, tdStatus, tdDur, tdCount, tdDetail);

    const detailTr = document.createElement('tr');
    detailTr.className = 'log-detail-row' + (isInitiallyExpanded ? '' : ' hidden');

    const detailTd = document.createElement('td');
    detailTd.colSpan = 9;

    const detailHeader = document.createElement('div');
    detailHeader.className = 'log-detail-header';

    const detailMeta = document.createElement('div');
    detailMeta.className = 'log-detail-meta mono';

    const metaTime = document.createElement('span');
    metaTime.textContent = 'Time: ' + entry.timestamp;
    detailMeta.appendChild(metaTime);

    if (entry.databaseId) {
      const metaDb = document.createElement('span');
      metaDb.textContent = 'DB: ' + entry.databaseId;
      detailMeta.appendChild(metaDb);
    }
    if (entry.target) {
      const metaTarget = document.createElement('span');
      metaTarget.textContent = 'Target: ' + entry.target;
      detailMeta.appendChild(metaTarget);
    }
    if (entry.accountName) {
      const metaAccount = document.createElement('span');
      metaAccount.textContent = 'Account: ' + entry.accountName;
      detailMeta.appendChild(metaAccount);
    }
    if (entry.ip) {
      const metaIp = document.createElement('span');
      metaIp.textContent = 'IP: ' + entry.ip;
      detailMeta.appendChild(metaIp);
    }
    if (entry.userAgent) {
      const metaUa = document.createElement('span');
      metaUa.textContent = 'UA: ' + entry.userAgent;
      detailMeta.appendChild(metaUa);
    }

    detailHeader.appendChild(detailMeta);
    if (detailsText !== '-') {
      detailHeader.appendChild(buildCopyButton(detailsText));
    }

    const pre = document.createElement('pre');
    pre.className = 'log-detail mono';
    pre.textContent = detailsText !== '-' ? detailsText : 'No query or parameter details.';

    detailTd.append(detailHeader, pre);
    detailTr.appendChild(detailTd);

    toggleBtn.addEventListener('click', () => {
      const isExpanded = !detailTr.classList.toggle('hidden');
      tr.classList.toggle('log-row-expanded', isExpanded);
      toggleBtn.setAttribute('aria-expanded', String(isExpanded));
      toggleBtn.textContent = isExpanded ? '▾ Collapse' : '▸ Expand';
      if (isExpanded) {
        logsState.expandedNormalIds.add(entryKey);
      } else {
        logsState.expandedNormalIds.delete(entryKey);
      }
    });

    tbody.append(tr, detailTr);
  }
}

function renderGroupedLogs(tbody, logs) {
  const groups = groupLogEntries(logs, logsState.gapSec);

  for (const group of groups) {
    const isInitiallyExpanded = logsState.expandedGroupKeys.has(group.key);
    const count = group.entries.length;
    const totalDurationMs = group.entries.reduce((sum, e) => sum + (Number(e.durationMs) || 0), 0);
    let hasRows = false;
    const totalRows = group.entries.reduce((sum, e) => {
      if (e.resultCount !== undefined) {
        hasRows = true;
        return sum + Number(e.resultCount);
      }
      return sum;
    }, 0);
    const errCount = group.entries.filter((e) => e.status !== 'ok').length;
    const providers = [...new Set(group.entries.map((e) => e.provider))];
    const dbIds = [...new Set(group.entries.map((e) => e.databaseId).filter(Boolean))];

    const singleDate = Boolean(logsState.selectedDate);
    const startStr = formatLogTime(group.startTs, singleDate);
    const endStr = formatLogTime(group.lastTs, singleDate);
    const timeRangeText = startStr === endStr ? startStr : startStr + ' – ' + endStr;

    const tr = document.createElement('tr');
    if (isInitiallyExpanded) tr.classList.add('log-row-expanded');

    const tdIp = buildClientCell(group.ip, group.userAgent);

    const tdTime = document.createElement('td');
    tdTime.className = 'mono';
    tdTime.textContent = timeRangeText;

    const tdProvider = document.createElement('td');
    const providerWrap = document.createElement('div');
    providerWrap.className = 'badge-row';
    for (const prov of providers) {
      providerWrap.appendChild(createBadge(prov, 'badge-info'));
    }
    for (const dbId of dbIds) {
      providerWrap.appendChild(createBadge(dbId, 'badge-muted mono'));
    }
    tdProvider.appendChild(providerWrap);

    const tdOp = document.createElement('td');
    const opSummary = document.createElement('div');
    opSummary.className = 'log-op-summary';
    const countBadge = createBadge(count + (count === 1 ? ' op' : ' ops'), 'badge-warn');
    const opChain = document.createElement('span');
    opChain.className = 'mono log-op-chain';
    opChain.textContent = formatOperationChain(group.entries);
    opSummary.append(countBadge, opChain);
    tdOp.appendChild(opSummary);

    const tdAcc = document.createElement('td');
    tdAcc.className = 'mono';
    tdAcc.textContent = group.accountId;

    const tdStatus = document.createElement('td');
    tdStatus.appendChild(
      createBadge(errCount === 0 ? 'ok' : errCount + ' err', errCount === 0 ? 'badge-ok' : 'badge-off'),
    );

    const tdDur = document.createElement('td');
    tdDur.className = 'mono';
    tdDur.textContent = totalDurationMs + 'ms';

    const tdCount = document.createElement('td');
    tdCount.className = 'mono';
    tdCount.textContent = hasRows ? String(totalRows) : '-';

    const tdDetail = document.createElement('td');
    const toggleBtn = document.createElement('button');
    toggleBtn.type = 'button';
    toggleBtn.className = 'btn-secondary btn-sm log-toggle-btn';
    toggleBtn.setAttribute('aria-expanded', String(isInitiallyExpanded));
    toggleBtn.textContent = isInitiallyExpanded ? '▾ Collapse' : '▸ Expand (' + count + ')';
    tdDetail.appendChild(toggleBtn);

    tr.append(tdIp, tdTime, tdProvider, tdOp, tdAcc, tdStatus, tdDur, tdCount, tdDetail);

    const detailTr = document.createElement('tr');
    detailTr.className = 'log-detail-row' + (isInitiallyExpanded ? '' : ' hidden');

    const detailTd = document.createElement('td');
    detailTd.colSpan = 9;

    const groupHeader = document.createElement('div');
    groupHeader.className = 'log-detail-header';
    const groupMeta = document.createElement('div');
    groupMeta.className = 'log-detail-meta mono';

    const metaAcc = document.createElement('span');
    metaAcc.textContent =
      'Account: ' + (group.accountName ? group.accountName + ' (' + group.accountId + ')' : group.accountId);
    groupMeta.appendChild(metaAcc);

    const metaIp = document.createElement('span');
    metaIp.textContent = 'IP: ' + group.ip;
    groupMeta.appendChild(metaIp);

    if (group.userAgent) {
      const metaUa = document.createElement('span');
      metaUa.textContent = 'UA: ' + group.userAgent;
      groupMeta.appendChild(metaUa);
    }

    const stepControllers = [];
    const toggleAllBtn = document.createElement('button');
    toggleAllBtn.type = 'button';
    toggleAllBtn.className = 'btn-secondary btn-sm';

    const syncToggleAllLabel = () => {
      const anyCollapsed = stepControllers.some((ctrl) => !ctrl.isExpanded());
      toggleAllBtn.textContent = anyCollapsed ? '▸ Expand All' : '▾ Collapse All';
    };

    toggleAllBtn.addEventListener('click', () => {
      const shouldExpand = stepControllers.some((ctrl) => !ctrl.isExpanded());
      for (const ctrl of stepControllers) {
        ctrl.setExpanded(shouldExpand);
      }
      syncToggleAllLabel();
    });

    groupHeader.append(groupMeta, toggleAllBtn);
    detailTd.appendChild(groupHeader);

    const stepsWrap = document.createElement('div');
    stepsWrap.className = 'log-group-steps';

    group.entries.forEach((entry, idx) => {
      const stepKey = group.key + '|' + getEntryKey(entry);
      const isStepExpanded = logsState.expandedGroupStepKeys.has(stepKey);

      const card = document.createElement('div');
      card.className = 'log-step-card';

      const head = document.createElement('div');
      head.className = 'log-step-head' + (isStepExpanded ? '' : ' collapsed');

      const title = document.createElement('div');
      title.className = 'log-step-title';

      const stepNum = document.createElement('span');
      stepNum.className = 'log-step-index mono';
      stepNum.textContent = '#' + (idx + 1);

      const stepOp = document.createElement('span');
      stepOp.className = 'mono';
      stepOp.textContent = entry.operation;

      const stepProv = createBadge(entry.provider, 'badge-info');
      const stepDb = entry.databaseId ? createBadge(entry.databaseId, 'badge-muted mono') : null;
      const stepStatus = createBadge(entry.status, entry.status === 'ok' ? 'badge-ok' : 'badge-off');

      const stepMeta = document.createElement('span');
      stepMeta.className = 'mono muted-text';
      const metaParts = [
        formatLogTime(entry.timestamp, singleDate),
        entry.durationMs + 'ms',
      ];
      if (entry.resultCount !== undefined) metaParts.push(entry.resultCount + ' rows');
      if (entry.target) metaParts.push(entry.target);
      stepMeta.textContent = metaParts.join(' · ');

      title.append(stepNum, stepOp, stepProv);
      if (stepDb) title.appendChild(stepDb);
      title.append(stepStatus, stepMeta);

      const detailsText = formatLogDetails(entry);
      const stepActions = document.createElement('div');
      stepActions.className = 'log-step-actions';

      if (detailsText !== '-') {
        stepActions.appendChild(buildCopyButton(detailsText));
      }

      const stepToggleBtn = document.createElement('button');
      stepToggleBtn.type = 'button';
      stepToggleBtn.className = 'btn-secondary btn-sm log-toggle-btn';
      stepToggleBtn.setAttribute('aria-expanded', String(isStepExpanded));
      stepToggleBtn.textContent = isStepExpanded ? '▾ Collapse' : '▸ Expand';
      stepActions.appendChild(stepToggleBtn);

      head.append(title, stepActions);

      const pre = document.createElement('pre');
      pre.className = 'log-detail mono' + (isStepExpanded ? '' : ' hidden');
      pre.textContent = detailsText !== '-' ? detailsText : 'No query or parameter details.';

      const setExpanded = (expand) => {
        pre.classList.toggle('hidden', !expand);
        head.classList.toggle('collapsed', !expand);
        stepToggleBtn.setAttribute('aria-expanded', String(expand));
        stepToggleBtn.textContent = expand ? '▾ Collapse' : '▸ Expand';
        if (expand) {
          logsState.expandedGroupStepKeys.add(stepKey);
        } else {
          logsState.expandedGroupStepKeys.delete(stepKey);
        }
      };

      stepToggleBtn.addEventListener('click', () => {
        setExpanded(pre.classList.contains('hidden'));
        syncToggleAllLabel();
      });

      stepControllers.push({
        isExpanded: () => !pre.classList.contains('hidden'),
        setExpanded,
      });

      card.append(head, pre);
      stepsWrap.appendChild(card);
    });

    syncToggleAllLabel();

    detailTd.appendChild(stepsWrap);
    detailTr.appendChild(detailTd);

    toggleBtn.addEventListener('click', () => {
      const isExpanded = !detailTr.classList.toggle('hidden');
      tr.classList.toggle('log-row-expanded', isExpanded);
      toggleBtn.setAttribute('aria-expanded', String(isExpanded));
      toggleBtn.textContent = isExpanded ? '▾ Collapse' : '▸ Expand (' + count + ')';
      if (isExpanded) {
        logsState.expandedGroupKeys.add(group.key);
      } else {
        logsState.expandedGroupKeys.delete(group.key);
      }
    });

    tbody.append(tr, detailTr);
  }
}

export function renderLogs(logs, availableDates, selectedDate) {
  logsState.items = logs || [];
  logsState.availableDates = Array.isArray(availableDates) ? availableDates : [];
  logsState.selectedDate = selectedDate || '';

  const hintEl = el('logsMetaHint');
  if (hintEl) {
    if (logsState.selectedDate) {
      hintEl.textContent =
        'File: data/logs/logs-' +
        logsState.selectedDate +
        '.json  |  Showing ' +
        logsState.items.length +
        ' entries';
    } else {
      hintEl.textContent =
        'Stored daily in data/logs/logs-YYYY-MM-DD.json  |  ' +
        logsState.availableDates.length +
        ' day file(s)  |  Showing ' +
        logsState.items.length +
        ' entries';
    }
  }

  const tbody = el('logsBody');
  tbody.innerHTML = '';

  if (logsState.items.length === 0) {
    const tr = document.createElement('tr');
    const td = document.createElement('td');
    td.colSpan = 9;
    td.className = 'empty-cell';
    td.textContent = 'No query logs found for the selected filters.';
    tr.appendChild(td);
    tbody.appendChild(tr);
    return;
  }

  if (logsState.mode === 'group') {
    renderGroupedLogs(tbody, logsState.items);
  } else {
    renderNormalLogs(tbody, logsState.items);
  }
}

function buildLogsFilterParams(limit) {
  const params = new URLSearchParams();
  const dateEl = el('logFilterDate');
  const date = dateEl ? dateEl.value : '';
  const provider = el('logFilterProvider').value;
  const databaseId = el('logFilterDatabase').value;
  const status = el('logFilterStatus').value;
  const accountId = el('logFilterAccount').value.trim();
  if (date) params.set('date', date);
  if (provider) params.set('provider', provider);
  if (databaseId) params.set('databaseId', databaseId);
  if (status) params.set('status', status);
  if (accountId) params.set('accountId', accountId);
  if (limit) params.set('limit', String(limit));
  return params;
}

export async function loadLogs(silent) {
  if (logsState.isLoading) return;
  logsState.isLoading = true;
  try {
    const params = buildLogsFilterParams(100);
    const data = await apiFetch('/admin/api/logs?' + params.toString(), { method: 'GET' });
    const dates = Array.isArray(data.availableDates) ? data.availableDates : [];
    syncDateFilterOptions(dates);
    renderLogs(data.logs || [], dates, data.selectedDate || '');
  } catch (err) {
    if (!silent) throw err;
  } finally {
    logsState.isLoading = false;
  }
}

function triggerLogsExport(format) {
  const params = buildLogsFilterParams(5000);
  params.set('format', format);
  window.location.href = '/admin/api/logs/export?' + params.toString();
}

export function bindLogEvents() {
  el('logsModeNormalBtn').addEventListener('click', () => setLogsViewMode('normal'));
  el('logsModeGroupBtn').addEventListener('click', () => setLogsViewMode('group'));
  el('logGroupGapSec').addEventListener('change', () => {
    const parsed = Number.parseInt(el('logGroupGapSec').value, 10);
    logsState.gapSec = Number.isFinite(parsed) && parsed > 0 ? parsed : 20;
    renderLogs(logsState.items, logsState.availableDates, logsState.selectedDate);
  });
  el('logsRefreshSelect').addEventListener('change', () => {
    const isCustom = el('logsRefreshSelect').value === 'custom';
    el('logsRefreshCustomSec').classList.toggle('hidden', !isCustom);
    syncLogsAutoRefresh();
  });
  el('logsRefreshCustomSec').addEventListener('change', () => {
    const clamped = getLogsRefreshIntervalSec();
    if (clamped > 0) el('logsRefreshCustomSec').value = String(clamped);
    syncLogsAutoRefresh();
  });
  el('logsRefreshBtn').addEventListener('click', () => {
    loadLogs()
      .then(() => {
        syncLogsAutoRefresh();
        showToast('Refreshed logs', 'ok');
      })
      .catch((err) => showToast(err.message, 'err'));
  });
  el('logsExportJsonBtn').addEventListener('click', () => triggerLogsExport('json'));
  el('logsExportCsvBtn').addEventListener('click', () => triggerLogsExport('csv'));
  el('logFilterDate').addEventListener('change', () =>
    loadLogs().catch((err) => showToast(err.message, 'err')),
  );
  el('logFilterProvider').addEventListener('change', () =>
    loadLogs().catch((err) => showToast(err.message, 'err')),
  );
  el('logFilterDatabase').addEventListener('change', () =>
    loadLogs().catch((err) => showToast(err.message, 'err')),
  );
  el('logFilterStatus').addEventListener('change', () =>
    loadLogs().catch((err) => showToast(err.message, 'err')),
  );
  el('logFilterAccount').addEventListener('input', () => loadLogs().catch(() => undefined));
  el('logsClearBtn').addEventListener('click', async () => {
    const selectedDate = el('logFilterDate').value;
    const msg = selectedDate
      ? 'Clear query logs for ' + selectedDate + ' (data/logs/logs-' + selectedDate + '.json)?'
      : 'Clear all daily query log files (data/logs/logs-*.json)?';
    if (!confirm(msg)) return;
    try {
      const qs = selectedDate ? '?date=' + encodeURIComponent(selectedDate) : '';
      await apiFetch('/admin/api/logs' + qs, { method: 'DELETE' });
      if (selectedDate) {
        el('logFilterDate').value = '';
      }
      await loadLogs();
      showToast(selectedDate ? 'Cleared logs for ' + selectedDate : 'Cleared all query logs', 'ok');
    } catch (err) {
      showToast(err.message, 'err');
    }
  });
}
