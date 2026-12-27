'use strict';

/**
 * Execution modes a host can request by name. A provider lists the ones it supports and how they map to its own
 * session option (`provider.permissionModes`). Modes that let a provider approve its own work or that remove its
 * sandbox are not part of this contract and are refused by name.
 */
const PERMISSION_MODES = Object.freeze(['read-only', 'workspace-write']);

function modeOption(spec, configOptions) {
  const list = Array.isArray(configOptions) ? configOptions : [];
  return list.find((o) => o && o.id === spec.configId && o.type === 'select') || null;
}

function optionValues(option) {
  const out = [];
  for (const item of Array.isArray(option.options) ? option.options : []) {
    if (item && Array.isArray(item.options)) out.push(...item.options.map((o) => o && o.value));
    else if (item) out.push(item.value);
  }
  return out;
}

/** The contract name of the provider's current mode; null when the provider runs in a mode outside the contract. */
function currentMode(spec, configOptions) {
  const option = spec && modeOption(spec, configOptions);
  if (!option) return null;
  const hit = Object.entries(spec.modes).find(([, value]) => value === option.currentValue);
  return hit ? hit[0] : null;
}

module.exports = { PERMISSION_MODES, modeOption, optionValues, currentMode };
