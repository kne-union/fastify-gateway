'use strict';

/**
 * Kong 实体确定性命名（第 7/8 节）：由 ruleId 派生，不用 tag。
 * Upstream/Service = <namePrefix><ruleId>；Route = <namePrefix><ruleId>-route；Plugin 挂其下。
 */
function entityNames(namePrefix, ruleId) {
  const base = `${namePrefix}${ruleId}`;
  return {
    upstream: base,
    service: base,
    route: `${base}-route`
  };
}

module.exports = { entityNames };
