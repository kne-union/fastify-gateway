'use strict';

/**
 * 实例数组按 serviceName 分组：{ [serviceName]: instance[] }。
 * 对账、导出 declarative、启动加载三处都要按服务取实例池，统一在这里实现。
 */
function groupByService(instances) {
  const map = {};
  for (const instance of instances || []) {
    (map[instance.serviceName] = map[instance.serviceName] || []).push(instance);
  }
  return map;
}

module.exports = { groupByService };
