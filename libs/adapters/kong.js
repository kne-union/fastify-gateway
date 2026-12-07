'use strict';

const BaseAdapter = require('./base');

/** Kong 入口适配器：只做控制面同步（实际转发由 Kong 完成，域名由 Kong 侧监听） */
class KongAdapter extends BaseAdapter {
  constructor({ kongSync, translator }) {
    super();
    this.kongSync = kongSync;
    this.translator = translator;
    this.enabled = kongSync.enabled;
  }

  async reload(routes, instancesByService) {
    if (!this.enabled) return;
    await this.kongSync.reconcile(routes, instancesByService);
  }

  describe() {
    return { type: 'kong', enabled: this.enabled };
  }
}

module.exports = KongAdapter;
