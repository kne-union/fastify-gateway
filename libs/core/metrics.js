'use strict';

/**
 * 轻量指标收集（第 16 节）：计数器 / 直方图 / 仪表盘。
 * 宿主可通过 metrics.snapshot() 挂到任意 exporter。
 */
function createMetrics() {
  const counters = new Map();
  const histograms = new Map();
  const gauges = new Map();

  function key(name, labels) {
    if (!labels || !Object.keys(labels).length) return name;
    const sorted = Object.keys(labels)
      .sort()
      .map(k => `${k}=${labels[k]}`)
      .join(',');
    return `${name}{${sorted}}`;
  }

  function inc(name, labels = {}, value = 1) {
    const k = key(name, labels);
    counters.set(k, (counters.get(k) || 0) + value);
  }

  function observe(name, labels, value) {
    const k = key(name, labels);
    let h = histograms.get(k);
    if (!h) {
      h = { count: 0, sum: 0, min: Infinity, max: -Infinity, buckets: {} };
      histograms.set(k, h);
    }
    h.count += 1;
    h.sum += value;
    h.min = Math.min(h.min, value);
    h.max = Math.max(h.max, value);
    for (const b of [10, 50, 100, 500, 1000, 5000]) {
      if (value <= b) h.buckets[b] = (h.buckets[b] || 0) + 1;
    }
  }

  function gauge(name, labels, value) {
    gauges.set(key(name, labels), value);
  }

  /** 清除某个 gauge 名下的全部 label 组合（重算聚合前调用，避免旧组合残留成陈旧读数） */
  function gaugeReset(name) {
    const prefix = name + '{';
    for (const k of gauges.keys()) {
      if (k === name || k.startsWith(prefix)) gauges.delete(k);
    }
  }

  function snapshot() {
    return {
      counters: Object.fromEntries(counters),
      histograms: Object.fromEntries(histograms),
      gauges: Object.fromEntries(gauges)
    };
  }

  function reset() {
    counters.clear();
    histograms.clear();
    gauges.clear();
  }

  return { inc, observe, gauge, gaugeReset, snapshot, reset };
}

module.exports = { createMetrics };
