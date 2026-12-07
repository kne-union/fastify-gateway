'use strict';

/** 入口适配器接口（基类约定）：所有入口实现 reload / describe */
class BaseAdapter {
  async reload() {
    throw new Error('未实现 reload');
  }
  describe() {
    return { type: 'base' };
  }
}

module.exports = BaseAdapter;
