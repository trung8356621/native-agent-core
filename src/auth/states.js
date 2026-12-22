'use strict';

/**
 * Provider state model (0.2.0). Four independent dimensions: an installed CLI is not a signed-in account,
 * an exhausted quota is not a logout, and a signed-in account is not permission to run a secured profile.
 */
const INSTALLATION = Object.freeze({
  NOT_INSTALLED: 'not_installed',
  INSTALLED: 'installed',
  INCOMPATIBLE: 'incompatible',
  UPDATE_AVAILABLE: 'update_available',
  UNKNOWN: 'unknown',
});

const AUTHENTICATION = Object.freeze({
  UNKNOWN: 'unknown',
  UNAUTHENTICATED: 'unauthenticated',
  AUTHENTICATING: 'authenticating',
  AUTHENTICATED: 'authenticated',
  EXPIRED: 'expired',
  ERROR: 'error',
});

const AVAILABILITY = Object.freeze({
  AVAILABLE: 'available',
  RATE_LIMITED: 'rate_limited',
  QUOTA_EXHAUSTED: 'quota_exhausted',
  OFFLINE: 'offline',
  UNAVAILABLE: 'unavailable',
  UNKNOWN: 'unknown',
});

const SECURITY = Object.freeze({
  VERIFIED: 'verified',
  RESTRICTED: 'restricted',
  UNVERIFIED: 'unverified',
  BLOCKED: 'blocked',
});

/** Structured authentication events. Payloads marked `transient: true` must never be persisted or logged. */
const AUTH_EVENTS = Object.freeze([
  'auth.started',
  'auth.method_required',
  'auth.browser_required',
  'auth.device_code_required',
  'auth.waiting',
  'auth.authenticated',
  'auth.cancelled',
  'auth.failed',
  'auth.expired',
]);

/** How far a feature of a provider has been established on this release. */
const SUPPORT = Object.freeze({
  VERIFIED: 'verified',                       // implemented and exercised against the real provider
  SUPPORTED_UNVERIFIED: 'supported_unverified', // implemented from official CLI help/docs; tested with mocks only
  UNSUPPORTED: 'unsupported',                 // the provider offers no such interface
  REQUIRES_USER: 'requires_user',             // needs the user in the provider's own browser page
  NEEDS_VERIFICATION: 'needs_verification',   // not implemented until verified
});

/** Where a sign-in lives, i.e. who else is affected by login/logout. */
const AUTH_SCOPE = Object.freeze({
  GLOBAL: 'global',           // the provider CLI's own per-user store: shared with every other app and terminal
  APPLICATION: 'application', // a profile directory owned by this application only
  NONE: 'none',
});

/** Logout depth, from least to most far-reaching. */
const LOGOUT_SCOPE = Object.freeze({
  APPLICATION: 'application', // forget the app's own state / app-owned profile
  GLOBAL: 'global',           // sign the provider CLI out for this OS user (affects other apps)
  REVOKE: 'revoke',           // revoke the authorization at the provider (only on the provider website)
});

module.exports = { INSTALLATION, AUTHENTICATION, AVAILABILITY, SECURITY, AUTH_EVENTS, SUPPORT, AUTH_SCOPE, LOGOUT_SCOPE };
