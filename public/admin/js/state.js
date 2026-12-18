export const state = {
  apiKeys: [],
  oauthClients: [],
  summary: null,
  databases: {
    version: 2,
    connections: [],
  },
  dbFilterProvider: 'all',
  editingApiKeyId: null,
  editingOAuthClientId: null,
  editingDatabaseId: null,
};

export const logsState = {
  items: [],
  redisEnabled: true,
  mode: 'normal',
  gapSec: 20,
  expandedNormalIds: new Set(),
  expandedGroupKeys: new Set(),
  expandedGroupStepKeys: new Set(),
  isLoading: false,
  refreshTimer: null,
  countdownTimer: null,
  nextRefreshAt: 0,
};
