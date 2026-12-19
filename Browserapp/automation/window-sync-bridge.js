'use strict';

/**
 * Control surface that exposes OpenBrowser live-sync (window sync).
 * Does not reimplement CDP fan-out; delegates to existing LiveSyncController.
 */
class WindowSyncBridge {
  constructor({
    getLiveSync,
    beginSync,
    endSync,
    restartSync,
    getSyncState,
    tile,
    getSettings,
    updateSettings,
  }) {
    this.getLiveSync = getLiveSync;
    this.beginSync = beginSync;
    this.endSync = endSync;
    this.restartSync = restartSync;
    this.getSyncState = getSyncState;
    this.tile = tile;
    this.getSettings = getSettings;
    this.updateSettings = updateSettings;
  }

  status() {
    // Same tolerance as the rest of this surface: an unwired getter must not
    // take down the health endpoint with it.
    const state = (this.getSyncState ? this.getSyncState() : null) || {};
    const settings = this.getSettings ? this.getSettings() : {};
    const operate = Array.isArray(settings.operate)
      ? settings.operate
      : Object.entries(settings)
        .filter(([key, value]) => ['keyboard', 'click', 'scroll', 'track', 'move'].includes(key) && value !== false)
        .map(([key]) => (key === 'track' ? 'move' : key));
    return {
      active: Boolean(state.active),
      master: state.master || null,
      selected: state.selected || [],
      settings,
      platform: process.platform,
      capabilities: settings.capabilities || null,
      // Compatibility aliases for Local API clients
      startSync: Boolean(state.active),
      syncOperateList: operate.includes('move') || operate.includes('track')
        ? [...new Set(operate.map((k) => (k === 'track' ? 'move' : k)))]
        : operate,
    };
  }

  async start(profileIds, options = {}) {
    // Only an omitted argument may reuse the current UI selection. An explicit
    // empty list must not unexpectedly start a previously selected group.
    const ids = profileIds === undefined ? undefined : Array.isArray(profileIds) ? profileIds.map(String) : [];
    if (ids && new Set(ids).size < 2) throw new Error('请至少选择两个运行中的浏览器环境');
    if (options.settings) this.updateSettings?.(options.settings);
    // The host validates liveness before moving any windows and owns the layout.
    return this.beginSync(ids, {
      tile: options.tile !== false,
      cascade: options.cascade === true,
    });
  }

  stop() {
    return this.endSync();
  }

  async restart() {
    return this.restartSync();
  }

  async arrange(profileIds = [], mode = 'tile') {
    const ids = Array.isArray(profileIds) ? profileIds.map(String) : [];
    if (!ids.length) throw new Error('handles required');
    if (mode === 'cascade') return this.tile(ids, true);
    return this.tile(ids, false);
  }

  updateOperateList(list = []) {
    const set = new Set(Array.isArray(list) ? list.map(String) : String(list).split(',').map((s) => s.trim()).filter(Boolean));
    const settings = {
      keyboard: set.has('keyboard') || set.has('key'),
      click: set.has('click'),
      scroll: set.has('scroll'),
      track: set.has('track') || set.has('move'),
    };
    return this.updateSettings?.(settings);
  }
}

module.exports = { WindowSyncBridge };
