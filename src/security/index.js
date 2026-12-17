'use strict';

/**
 * Permission and security building blocks (0.2.0). See docs/SECURITY_MODEL.md and docs/PERMISSIONS.md.
 */

const engine = require('./engine');
const operations = require('./operations');
const paths = require('./paths');
const sensitive = require('./sensitive');
const profiles = require('./profiles');
const ruleStore = require('./rule-store');
const events = require('./events');
const { ToolMonitor, VIOLATION_TYPES } = require('./tool-monitor');
const snapshot = require('./snapshot');

module.exports = {
  createPermissionEngine: engine.createPermissionEngine,
  PermissionEngine: engine.PermissionEngine,
  PermissionConfigError: engine.PermissionConfigError,
  DECISIONS: engine.DECISIONS,
  SCOPES: engine.SCOPES,
  LAYERS: engine.LAYERS,
  OPERATIONS: operations.OPERATIONS,
  normalizeRequest: operations.normalizeRequest,
  genericMapper: operations.genericMapper,
  canonicalizePath: paths.canonicalizePath,
  tryCanonicalize: paths.tryCanonicalize,
  isInside: paths.isInside,
  PathError: paths.PathError,
  matchSensitive: sensitive.matchSensitive,
  PROFILES: profiles.PROFILES,
  PROFILE_IDS: profiles.PROFILE_IDS,
  getProfile: profiles.getProfile,
  describeSecurityProfile: profiles.describeSecurityProfile,
  createMemoryRuleStore: ruleStore.createMemoryRuleStore,
  createJsonFileRuleStore: ruleStore.createJsonFileRuleStore,
  SECURITY_EVENT_TYPES: events.SECURITY_EVENT_TYPES,
  redactText: events.redactText,
  ToolMonitor,
  VIOLATION_TYPES,
  snapshotTree: snapshot.snapshotTree,
  diffSnapshots: snapshot.diffSnapshots,
};
