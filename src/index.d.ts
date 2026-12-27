export type CapabilityFlag = boolean | 'unknown';

export interface ProviderCapabilities {
  streaming: CapabilityFlag;
  cancellation: CapabilityFlag;
  sessionResume: CapabilityFlag;
  toolCalls: CapabilityFlag;
  mcp: CapabilityFlag;
  mcpTransports: string[];
  files: CapabilityFlag;
  images: CapabilityFlag;
}

export interface AgentEvent {
  type: string;
  appId: string;
  sessionId: string | null;
  turnId: string | null;
  providerId: string | null;
  timestamp: string;
  correlationId: string | null;
  /** Host run id (createSession or run option). Present only when one is set. */
  externalRunId?: string;
  [key: string]: unknown;
}

/** Machine-readable end state of a run. 'error' = an error Core cannot classify (its code is kept). */
export type RunOutcomeStatus =
  | 'completed' | 'cancelled' | 'permission_denied' | 'quota_exhausted'
  | 'budget_exceeded' | 'provider_disconnected' | 'timeout' | 'security_violation';

export interface RunOutcome {
  status: RunOutcomeStatus | 'error';
  /** The original error code for errors (e.g. 'offline' for provider_disconnected), otherwise the status. */
  code: string;
  reason: string | null;
  retryable: boolean;
  externalRunId: string | null;
  turnId: string | null;
  /** Permission requests rejected during the turn (engine, host or provider rules). */
  permissionDenials: number;
  /** The limit that stopped the run, for budget_exceeded. */
  budget: BudgetExceeded | null;
}

export type BudgetKey = 'maxTurns' | 'maxToolCalls' | 'maxDurationMs' | 'maxConsecutiveErrors' | 'maxTokens';
/** Optional limits for all turns of one session. See BUDGET_LIMITATIONS for what each can and cannot stop. */
export type BudgetLimits = Partial<Record<BudgetKey, number>>;
export interface BudgetExceeded { limit: BudgetKey; value: number; max: number }
export interface BudgetStatus {
  limits: BudgetLimits | null;
  turns: number;
  toolCalls: number;
  consecutiveErrors: number;
  /** Provider-reported token usage; null when the provider reports none. */
  tokens: { input: number; output: number; total: number } | null;
  elapsedMs: number;
  exceeded: BudgetExceeded | null;
}

export interface RunResult {
  status: string;
  text: string;
  turnId: string;
  security?: TurnSecurity;
  stopReason?: string;
  outcome: RunOutcome;
  /** The last message of a completed turn. Null when the turn did not complete or ended with a tool call. */
  finalText?: string | null;
  /** How the final message was found; 'undivided' may still contain commentary. */
  finalSource?: 'last_message' | 'after_last_tool' | 'undivided' | null;
  /** False when the provider stopped early (for example at a token limit). */
  finalComplete?: boolean;
  /** Every message of the turn. `text` stays the concatenation of all of them. */
  messages?: Array<{ id: string | null; text: string; role: 'final' | 'intermediate' }>;
  /** Present when the session has a budget. */
  budget?: BudgetStatus;
}

export const RUN_OUTCOMES: readonly RunOutcomeStatus[];
export const BUDGET_KEYS: readonly BudgetKey[];
export const BUDGET_LIMITATIONS: readonly string[];
/** Classify a run result or error. Values from session.run already carry `outcome`, which is returned as is. */
export function classifyOutcome(value: unknown, hints?: { externalRunId?: string | null; turnId?: string | null; denied?: number; cancelReason?: 'host' | 'budget' | 'timeout' | null; disconnected?: boolean; budget?: BudgetExceeded | null; reason?: string | null }): RunOutcome;

export interface CreateAgentOptions {
  appId: string;
  provider?: string;
  workspace?: string;
  runtimeDir?: string;
  storage?: unknown;
  /** Durable session identities; enables listSavedSessions, restoreSession and forgetSession. */
  sessionStore?: SessionStore;
  /** Default 'fallback' (earlier behavior, now reported). Use 'strict' to never open a new session on a failed resume. */
  resumePolicy?: ResumePolicy;
  /** 'disabled' hides the skills in the user's own folders from standard sessions, or refuses to start. */
  personalSkills?: 'provider-default' | 'disabled';
  credentials?: { get(name: string): string | null };
  permissionPolicy?: unknown;
  mcpServers?: unknown[];
  logger?: unknown;
  providers?: unknown[];
  includeBuiltinProviders?: boolean;
  mockAgentPath?: string;
  /** Default execution profile of sessions. Default 'standard' (0.1.x behavior). */
  profile?: ProfileId;
  /** Parent directory of private provider jobs (secured profiles). Default: OS temp dir. */
  jobsDir?: string;
  /** Permission engine (restricted profile) or its options. */
  permissions?: PermissionEngine | Omit<PermissionEngineOptions, 'appId'>;
  /** Application tool names → capability ids (operation `app`). */
  appTools?: Record<string, string>;
}

export type ResumePolicy = 'strict' | 'fallback';
export type PermissionMode = 'read-only' | 'workspace-write';
export const RESUME_POLICIES: readonly ResumePolicy[];
export const PERMISSION_MODES: readonly PermissionMode[];

export interface SessionResume {
  requested: boolean;
  /** 'replaced': the requested session could not be reopened and a NEW one without its context was opened. */
  status: 'new' | 'resumed' | 'replaced';
  reason: string | null;
}

export interface SessionRecord {
  id: string;
  appId: string;
  providerId: string;
  providerSessionId: string;
  workspace: string;
  permissionMode: PermissionMode | null;
  createdAt: string;
  updatedAt: string;
  /** Null until the first prompt. Some providers cannot reopen a session that was never prompted. */
  lastTurn: { turnId: string; status: 'running' | 'completed' | 'cancelled' | 'failed'; startedAt: string; endedAt: string | null } | null;
}

export interface SavedSession extends Omit<SessionRecord, 'lastTurn'> {
  open: boolean;
  /** 'interrupted': the process ended during the turn. It is never retried automatically. */
  lastTurn: { turnId: string; status: 'running' | 'completed' | 'cancelled' | 'failed' | 'interrupted'; startedAt: string; endedAt: string | null } | null;
}

export interface SessionStore {
  get(id: string): SessionRecord | null | Promise<SessionRecord | null>;
  save(record: SessionRecord): unknown;
  delete(id: string): boolean | Promise<boolean>;
  list(filter: { appId?: string }): SessionRecord[] | Promise<SessionRecord[]>;
}
export function createMemorySessionStore(): SessionStore;
/** One application process per file. A damaged file throws 'storage_error' and is left unchanged. */
export function createJsonFileSessionStore(file: string): SessionStore;

export interface ApprovalChange {
  path: string | null;
  operation: 'add' | 'update' | 'delete';
  /** Whole file or one hunk, as the provider reports it. A file may have several entries. */
  oldText: string | null;
  newText: string | null;
  truncated: boolean;
}

/** `event.approval` of a `permission.request`. Provider content: show it as text, never as markup. */
export interface ApprovalDetails {
  toolCallId: string | null;
  title: string | null;
  name: string | null;
  kind: string | null;
  /** Exactly as the provider reports it. */
  command: unknown;
  cwd: string | null;
  locations: Array<{ path: string; line?: number }>;
  rawInput: unknown;
  changes: ApprovalChange[];
  /** 'unknown': the provider reports no diff for this kind of request; a command may still change files. */
  changesStatus: 'complete' | 'partial' | 'missing' | 'unknown';
  truncated: boolean;
  redactedKeys: string[];
  /** False when something was cut, withheld or missing. It does not say that the request is safe. */
  complete: boolean;
}

export interface TurnSecurity {
  profile: ProfileId;
  trusted: boolean;
  attempts: number;
  calls: Array<{ id: string; name: string | null; kind: string | null; statuses: string[]; permission: 'none' | 'allowed' | 'rejected'; output: boolean }>;
  violations: ToolViolation[];
  warnings: string[];
  filesystem: { changes: string[]; truncated: boolean };
  state: { status: 'clean' | 'changed' | 'not-verified'; problems: string[] };
}

export interface AgentSession {
  id: string;
  state: string;
  profile: ProfileId;
  /** Machine-readable security state of this session. */
  readonly security: SecurityProfileInfo;
  /**
   * Secured profiles: a turn whose security checks fail throws an error with kind 'security_violation'
   * and `security` (TurnSecurity); its output must be discarded.
   * Errors thrown by run carry `outcome` (RunOutcome) and, with a budget, `budget` (BudgetStatus).
   */
  run(input: { prompt: string; onEvent?: (event: AgentEvent) => void; signal?: AbortSignal; model?: string; timeoutMs?: number; externalRunId?: string }): Promise<RunResult>;
  /** Provider session id, for diagnostics. Use `id` to restore. */
  readonly providerSessionId: string | null;
  readonly workspace: string | null;
  readonly permissionMode: PermissionMode | null;
  readonly resume: SessionResume;
  /** Between turns only. Rejects when the provider does not confirm the mode. */
  setPermissionMode(mode: PermissionMode): Promise<PermissionMode>;
  /** Budget counters and limits of this session (all turns). */
  budgetStatus(): BudgetStatus;
  cancel(): boolean;
  resolvePermission(requestKey: string, allow: boolean): boolean;
  close(): Promise<void>;
}

export interface NativeAgent {
  /**
   * Secured profiles ('skill-porting', 'restricted') run in a private, verified provider job and refuse
   * resume. A provider without verified security for the profile fails with kind 'security_blocked'.
   */
  createSession(input?: { providerId?: string; resumeSessionId?: string | null; resumePolicy?: ResumePolicy; permissionMode?: PermissionMode | null; profile?: ProfileId; workspace?: string; background?: boolean; externalRunId?: string; budget?: BudgetLimits }): Promise<AgentSession>;
  listSavedSessions(): Promise<SavedSession[]>;
  /** Reopen a saved session, always strictly: throws 'resume_failed' and keeps the record. */
  restoreSession(id: string, input?: { background?: boolean; externalRunId?: string; budget?: BudgetLimits }): Promise<AgentSession>;
  forgetSession(id: string): Promise<boolean>;
  describePermissionModes(providerId?: string): { provider: string; modes: PermissionMode[]; osIsolation: false; limitations: string[] };
  describePersonalSkills(providerId?: string): { provider: string; policy: 'provider-default' | 'disabled'; canDisable: true | 'unknown'; limitations: string[] };
  listProviders(): Promise<unknown[]>;
  registerProvider(provider: unknown): unknown;
  /** Security description of a provider in a profile, without running verification. */
  describeSecurity(input?: { providerId?: string; profile?: ProfileId }): SecurityProfileInfo;
  /** Verify provider security for a profile in a throwaway private job. Never throws. */
  verifySecurity(input?: { providerId?: string; profile?: ProfileId; workspace?: string | null }): Promise<SecurityProfileInfo & { verified: boolean }>;
  /** Compatibility wrapper: verifySecurity() with the skill-porting profile. Never throws. */
  verifyIsolation(input?: { providerId?: string; mode?: 'no_tools' }): Promise<IsolationResult>;
  shutdown(): Promise<void>;
}

export interface IsolationResult {
  verified: boolean;
  mode: string;
  provider: string | null;
  workspace: string;
  problems: string[];
  agents?: number;
  checkedAt?: string;
}

export function createAgent(options: CreateAgentOptions): NativeAgent;
export const SESSION_STATES: readonly string[];
export const EVENT_TYPES: readonly string[];

// ---------------------------------------------------------------------------
// Permission engine and execution profiles (0.2.0). See docs/SECURITY_MODEL.md.
// ---------------------------------------------------------------------------

export type ProfileId = 'skill-porting' | 'restricted' | 'standard';

export type Operation =
  | 'file.read' | 'file.write' | 'file.edit' | 'file.delete' | 'directory.list' | 'search'
  | 'shell' | 'network' | 'subagent' | 'mcp' | 'app' | 'unknown';

export type PermissionScope = 'once' | 'session' | 'persistent';

export interface SecurityProfileInfo {
  provider: string | null;
  providerVersion: string | null;
  profile: ProfileId;
  enforcement: string;
  verification: 'verified' | 'failed' | 'not_verified' | 'not_applicable' | 'unsupported';
  /** Always false: enforcement is cooperative, not an OS sandbox. */
  osIsolation: false;
  capabilities: Record<string, unknown>;
  limitations: string[];
  problems: string[];
  checkedAt: string | null;
}

export interface PermissionResource { type: 'path' | 'url' | 'command' | 'search' | 'subagent' | 'mcp' | 'capability'; value: string }

export interface PermissionRequest {
  toolCallId: string | null;
  toolName: string | null;
  title?: string | null;
  operation: Operation;
  resources: PermissionResource[];
  problems: string[];
  reason?: string | null;
  /** Set when an `appTools` entry matched a tool that arrived over MCP (0.2.x, additive). */
  mcp?: { server: string; tool: string };
}

/** What the host callback sees. Mandatory rejections never reach it. */
export interface PermissionRequestView {
  toolCallId: string | null;
  toolName: string | null;
  title: string | null;
  operation: Operation;
  resources: PermissionResource[];
  reason: string | null;
  sessionId: string | null;
  /** Host run id of the turn that asked, when one is set. */
  externalRunId?: string;
  scopes: PermissionScope[];
}

export type PermissionAnswer = { decision: 'allow' | 'deny'; scope?: PermissionScope } | 'allow' | 'deny';

export interface PermissionRule {
  effect: 'allow' | 'exclude' | 'deny';
  operations: Operation[] | '*';
  /** Absolute path, `dir/**`, URL origin or prefix ending in `*`, MCP `server/tool`, capability id or prefix `*`. */
  resources: string[];
}

export interface SensitiveExtras {
  names?: string[];
  prefixes?: string[];
  extensions?: string[];
  directories?: string[];
  paths?: string[];
  match?: (canonicalPath: string) => boolean;
}

export interface PermissionEngineOptions {
  appId: string;
  /** A function is called on every decision (the signed-in user can change); null means nobody is signed in. */
  userId?: string | (() => string | null);
  profile?: ProfileId;
  rules?: PermissionRule[];
  exclusions?: SensitiveExtras;
  store?: PermissionRuleStore;
  onRequest?: (request: PermissionRequestView, ctx: { sessionId: string | null; signal: AbortSignal | null; externalRunId?: string }) => PermissionAnswer | null | Promise<PermissionAnswer | null>;
  interactive?: boolean;
  timeoutMs?: number;
}

export interface PermissionDecision {
  decision: 'allow' | 'reject';
  layer: 'provider' | 'profile' | 'exclusion' | 'allow' | 'host' | 'default';
  reason: string;
  scope: PermissionScope | null;
  /** True when the rejection is mandatory (never offered to the host). */
  protected: boolean;
}

export interface StoredPermissionRule {
  id: string;
  appId: string;
  userId: string;
  operation: Operation;
  resourceType: PermissionResource['type'];
  resource: string;
  effect: 'allow' | 'exclude';
  createdAt: string;
}

export interface PermissionRuleStore {
  list(filter: { appId: string; userId: string }): StoredPermissionRule[] | Promise<StoredPermissionRule[]>;
  add(rule: Omit<StoredPermissionRule, 'id' | 'createdAt'>): StoredPermissionRule | Promise<StoredPermissionRule>;
  remove(id: string): boolean | Promise<boolean>;
}

export declare class PermissionEngine {
  readonly appId: string;
  /** Current user, or null when a userId function returns nothing. */
  readonly userId: string | null;
  readonly profile: { id: ProfileId };
  readonly timeoutMs: number;
  evaluate(request: PermissionRequest, ctx?: { sessionId?: string; externalRunId?: string; background?: boolean; signal?: AbortSignal; providerRestriction?: (request: PermissionRequest) => string | null; onRequest?: PermissionEngineOptions['onRequest']; timeoutMs?: number }): Promise<PermissionDecision>;
  listRules(): Promise<StoredPermissionRule[]>;
  removeRule(id: string): Promise<boolean>;
  clearSession(sessionId: string): void;
  describe(): Record<string, unknown>;
  on(event: 'event', listener: (event: SecurityEvent) => void): this;
  off(event: 'event', listener: (event: SecurityEvent) => void): this;
}

export interface SecurityEvent { type: string; at: string; [key: string]: unknown }

export interface ToolViolation {
  type: 'tool.unauthorized_execution' | 'tool.missing_enforcement' | 'tool.ambiguous_state' | 'tool.unexpected';
  confirmed: boolean;
  toolCallId: string;
  name: string | null;
  title: string | null;
  kind: string | null;
  statuses: string[];
  permission: 'none' | 'allowed' | 'rejected';
}

export declare class ToolMonitor {
  constructor(options?: { isKnownTool?: (name: string | null, call: unknown) => boolean; onViolation?: (violation: ToolViolation) => void; requirePermission?: boolean });
  onToolEvent(event: { toolCallId?: string; name?: string; title?: string; kind?: string; status?: string; hasOutput?: boolean }): void;
  onPermission(input: { toolCallId: string; decision: 'allow' | 'allowed' | 'reject' | 'rejected'; name?: string | null }): void;
  evaluate(): { trusted: boolean; violations: ToolViolation[]; attempts: number; calls: TurnSecurity['calls'] };
}

/** Provider security descriptor (Layer A). */
export interface ProviderSecurity {
  providerId?: string;
  enforcement: string;
  profiles: ProfileId[];
  testedVersions: string[];
  limitations: string[];
  /** Provider tool → operation. `paths` and `mcp` let a mapper name targets from provider-specific arguments. */
  mapper: { id?: string; map(toolCall: unknown, ctx?: unknown): { operation: Operation; toolName: string | null; cwdDefault?: boolean; paths?: string[]; mcp?: { server: string; tool: string } } };
  isKnownTool(name: string | null): boolean;
  /** The provider's own tool names. A name that is also a spelling of a declared host MCP tool is refused (fail closed). */
  knownTools?: readonly string[];
  /** Tool names the provider always denies; never recognized as host MCP tools. */
  isDeniedTool?(name: string | null): boolean;
  restriction(request: PermissionRequest): string | null;
  /** Recognizes a tool the provider refused by its own rules without a permission request. */
  providerRejected?(event: { status: string; failure?: string | null; name?: string | null }): boolean;
  prepareJob(input: { profile: ProfileId; workspace?: string | null; baseDir?: string | null; appId?: string }): Promise<unknown>;
  sweep?(input: { baseDir?: string | null; appId?: string }): unknown;
  projectConfigIn?(dir: string): string[];
}

export interface SecuredConnectionOptions {
  security: ProviderSecurity;
  /** Returns an unstarted AcpProxyConnection-compatible connection for the job runtime. */
  connect(runtime: { command: string; args: string[]; cwd: string; env: Record<string, string> }, policy: () => Record<string, unknown>): unknown;
  engine: PermissionEngine;
  workspace?: string | null;
  appId?: string;
  jobsDir?: string | null;
  mcpServers?: () => string[];
  appTools?: Record<string, string>;
  background?: boolean;
  hostTimeoutMs?: number;
}

/**
 * Long-lived interactive connection under the restricted profile. Unknown requests are emitted as
 * `session-event` `approval.required` events with `permission`; answer with resolvePermission().
 */
export declare class SecuredConnection {
  constructor(options: SecuredConnectionOptions);
  readonly running: boolean;
  readonly profile: ProfileId;
  readonly engine: PermissionEngine;
  readonly hostCallback: NonNullable<PermissionEngineOptions['onRequest']>;
  info: unknown;
  start(): Promise<unknown>;
  describeSecurity(): SecurityProfileInfo;
  newSession(options: { cwd?: string; mcpServers?: Array<{ name: string; [key: string]: unknown }> }): Promise<unknown>;
  openSession(options: { sessionId: string }): Promise<{ sessionId: string }>;
  prompt(sessionId: string, text: string, options?: unknown): Promise<string>;
  resolvePermission(requestKey: string, answer: boolean | { decision: 'allow' | 'deny'; scope?: PermissionScope }): boolean;
  cancel(sessionId: string): boolean;
  setConfigOption(sessionId: string, configId: string, value: unknown): Promise<unknown>;
  sessionConfigOptions(sessionId: string): Promise<unknown>;
  stop(): void;
  on(event: 'session-event', listener: (sessionId: string, event: Record<string, unknown>) => void): this;
  on(event: 'security', listener: (event: SecurityEvent) => void): this;
  on(event: 'exit', listener: (...args: unknown[]) => void): this;
}

export function createPermissionEngine(options: PermissionEngineOptions): PermissionEngine;
export function createMemoryRuleStore(): PermissionRuleStore;
/** Atomic JSON file store; `file` must be absolute. */
export function createJsonFileRuleStore(file: string): PermissionRuleStore;
export function describeSecurityProfile(input: { provider: string | null; providerVersion?: string | null; profile?: ProfileId; enforcement?: string | null; verification?: SecurityProfileInfo['verification']; problems?: string[]; limitations?: string[]; checkedAt?: string | null }): SecurityProfileInfo;
export function createSecuredConnection(options: SecuredConnectionOptions): SecuredConnection;
export function opencodeProviderSecurity(options: { resolveBinary: () => string | null; sourceEnv?: Record<string, string | undefined> }): ProviderSecurity;
/** Antigravity CLI (agy) provider security; `nodePath` runs the tool hook (default: this process). */
export function antigravityProviderSecurity(options: { resolveBinary: () => string | null; sourceEnv?: Record<string, string | undefined>; nodePath?: string }): ProviderSecurity;
export const PROFILES: Readonly<Record<ProfileId, Readonly<Record<string, unknown>>>>;
export const OPERATIONS: Readonly<Record<string, Operation>>;
export const security: {
  createPermissionEngine: typeof createPermissionEngine;
  PermissionEngine: typeof PermissionEngine;
  OPERATIONS: typeof OPERATIONS;
  PROFILES: typeof PROFILES;
  normalizeRequest(params: unknown, ctx?: Record<string, unknown>): PermissionRequest;
  canonicalizePath(input: string, options?: Record<string, unknown>): string;
  isInside(root: string, target: string, platform?: string): boolean;
  matchSensitive(canonicalPath: string, extra?: SensitiveExtras): string | null;
  describeSecurityProfile: typeof describeSecurityProfile;
  createMemoryRuleStore: typeof createMemoryRuleStore;
  createJsonFileRuleStore: typeof createJsonFileRuleStore;
  SECURITY_EVENT_TYPES: readonly string[];
  redactText(text: string): string;
  ToolMonitor: typeof ToolMonitor;
  [key: string]: unknown;
};

// ---------------------------------------------------------------------------
// Skill Engine (0.2.0, optional). Nothing below is used by createAgent().
// ---------------------------------------------------------------------------

export type SkillErrorCode =
  | 'SOURCE_INVALID' | 'SOURCE_NOT_FOUND' | 'SOURCE_TOO_LARGE' | 'SOURCE_TOO_MANY_FILES'
  | 'NETWORK_ERROR' | 'RATE_LIMITED' | 'AUTH_REQUIRED' | 'TIMEOUT' | 'REDIRECT_BLOCKED' | 'PATH_UNSAFE'
  | 'SKILL_NOT_FOUND' | 'PROVIDER_REQUIRED' | 'INVALID_MODEL_OUTPUT' | 'VALIDATION_FAILED'
  | 'CAPABILITY_INVALID' | 'PERMISSION_ESCALATION' | 'PORTING_AGENT_NOT_ISOLATED' | 'ISOLATION_BREACH' | 'PROVIDER_CANCELLED' | 'CANCELLED'
  | 'JOB_NOT_FOUND' | 'PREVIEW_NOT_FOUND' | 'VERSION_NOT_FOUND' | 'ACTIVATION_BLOCKED'
  | 'STORAGE_ERROR' | 'STORAGE_CONFLICT' | 'BUDGET_EXCEEDED';

export declare class SkillError extends Error {
  readonly name: 'SkillError';
  readonly code: SkillErrorCode;
  readonly kind: string;
  readonly details?: Record<string, unknown>;
  constructor(code: SkillErrorCode, message: string, details?: Record<string, unknown>);
  toJSON(): { name: 'SkillError'; code: SkillErrorCode; kind: string; message: string; details?: Record<string, unknown> };
}

export interface ImportLimits {
  maxFiles?: number;
  maxFileBytes?: number;
  maxTotalBytes?: number;
  requestTimeoutMs?: number;
  totalTimeoutMs?: number;
  maxRedirects?: number;
  concurrency?: number;
}

/** Host-supplied authentication for private sources. Headers are sent, never stored. */
export interface SourceAuthAdapter {
  getHeaders(input: { url: string; host: string; repository: string | null }): Record<string, string> | Promise<Record<string, string>>;
}

export type FetchLike = (url: string, init?: Record<string, unknown>) => Promise<Response>;

export interface GithubImportOptions {
  repository: string;
  ref?: string | null;
  branch?: string;
  tag?: string;
  commit?: string;
  path?: string;
  paths?: string[];
  exclude?: string[];
  includeScripts?: boolean;
  limits?: ImportLimits;
  signal?: AbortSignal;
  fetchImpl?: FetchLike;
  auth?: SourceAuthAdapter | null;
}

export interface LocalImportOptions {
  path: string;
  exclude?: string[];
  includeScripts?: boolean;
  limits?: ImportLimits;
  signal?: AbortSignal;
}

export interface ParsedGithubSource {
  owner: string;
  repo: string;
  repository: string;
  url: string;
  ref: string | null;
  paths: string[];
}

export interface LicenseInfo {
  spdx: string | null;
  redistributable: true | false | 'conditional' | 'unknown';
  confidence: 'high' | 'medium' | 'low' | 'none';
  path: string | null;
  files: Array<{ path: string; spdx: string | null; redistributable: true | false | 'conditional' | 'unknown'; confidence: string }>;
}

export interface SnapshotFile {
  path: string;
  size: number;
  sha256: string | null;
  blobSha: string | null;
  category: 'text' | 'script' | 'binary';
  contentIncluded: boolean;
  outsideScope: boolean;
}

export interface SourceSnapshot {
  schema: 'native-agent-core/source-snapshot@1';
  id: string;
  kind: 'github' | 'local';
  repository: string | null;
  url: string | null;
  ref: string | null;
  commitSha: string | null;
  paths: string[];
  location: { root: string; single: string | null } | null;
  manifestHash: string;
  license: LicenseInfo;
  authors: string[];
  importedAt: string;
  limits: { maxFiles: number; maxFileBytes: number; maxTotalBytes: number };
  files: SnapshotFile[];
  contents: Record<string, string>;
  warnings: Array<{ code: string; message: string }>;
  skipped: Array<{ path: string; reason: string; size?: number }>;
}

export interface SnapshotSummary {
  id: string;
  kind: 'github' | 'local';
  repository: string | null;
  ref: string | null;
  commitSha: string | null;
  paths: string[];
  manifestHash: string;
  license: LicenseInfo;
  authors: string[];
  importedAt: string;
  fileCount: number;
  textFileCount: number;
  warnings: Array<{ code: string; message: string }>;
  skipped: Array<{ path: string; reason: string; size?: number }>;
}

export type RequirementKind = 'tool' | 'shell' | 'filesystem' | 'network' | 'agent' | 'mcp' | 'runtime' | 'browser' | 'credential' | 'external_api' | 'script' | string;

export interface SkillRequirement {
  id: string;
  kind: RequirementKind;
  name: string;
  required: boolean;
  declared: boolean;
  resolved?: boolean;
  via?: string;
  evidence: Array<{ path: string; line: number; excerpt: string }>;
}

export interface Diagnostic {
  severity: 'info' | 'warning' | 'error';
  code: string;
  path: string | null;
  message: string;
}

export interface DiscoveredSkill {
  id: string;
  name: string;
  description: string;
  path: string;
  entry: string;
  category: string | null;
  tags: string[];
  version: string | null;
  author: string | null;
  license: string | null;
  metadata: Record<string, unknown>;
  files: Array<{ path: string; role: 'instructions' | 'reference' | 'example' | 'template' | 'asset' | 'script' | 'license' | 'agent' | 'document' | 'data'; size: number; contentIncluded: boolean }>;
  sections: Array<{ level: number; heading: string }>;
  references: Array<{ from: string; target: string; resolved: string | null; status: 'ok' | 'missing' | 'outside_scope'; kind: 'link' | 'mention' | 'script' }>;
  sharedReferences: string[];
  relatedSkills: string[];
  subSkills: string[];
  agents: string[];
  requirements: SkillRequirement[];
  io: { inputs: Array<{ name: string; source: string; description: string }>; outputs: Array<{ name: string; source: string; description: string }> };
  profile: 'knowledge' | 'host_data' | 'external_runtime';
  portability: 'knowledge_only' | 'needs_host_data' | 'needs_substitution' | 'needs_external_service';
  contentHash: string;
  trackedFiles: Array<{ path: string; sha256: string | null; blobSha: string | null }>;
  sizeChars: number;
  diagnostics: Diagnostic[];
  duplicateOf: string | null;
}

export interface SkillCatalog {
  schema: 'native-agent-core/skill-catalog@1';
  snapshotId: string;
  repository: string | null;
  commitSha: string | null;
  manifestHash: string;
  license: LicenseInfo;
  skills: DiscoveredSkill[];
  agents: Array<{ id: string; name: string; path: string; description: string; tools: string[]; model: string | null; relatedSkills: string[]; requirements: SkillRequirement[] }>;
  documents: Array<{ path: string; kind: 'readme' | 'changelog' | 'policy' | 'agent_instructions' | 'knowledge'; size: number }>;
  sharedReferences: Array<{ path: string; usedBy: string[] }>;
  diagnostics: Diagnostic[];
  stats: { skills: number; agents: number; documents: number; profiles: Record<string, number> };
}

export interface CapabilityDeclaration {
  id: string;
  description?: string;
  inputSchema?: Record<string, unknown> | null;
  outputSchema?: Record<string, unknown> | null;
  /** Default ['read']. write, delete, execute, send, publish, purchase and admin are mutating. */
  permissions?: string[];
  mutating?: boolean;
  availability?: 'available' | 'degraded' | 'unavailable';
  limitations?: string[];
  constraints?: Record<string, unknown>;
  /** Requirement ids this capability satisfies exactly, e.g. 'network:network.fetch' or 'browser:*'. */
  satisfies?: string[];
}

export interface Capability extends Required<Omit<CapabilityDeclaration, 'mutating'>> {
  mutating: boolean;
}

export interface CapabilityRegistry {
  register(cap: CapabilityDeclaration): Capability;
  unregister(id: string): boolean;
  has(id: string): boolean;
  get(id: string): Capability | null;
  list(): Capability[];
  fingerprint(): string;
  describeForAgent(): Array<Pick<Capability, 'id' | 'description' | 'permissions' | 'mutating' | 'availability' | 'limitations' | 'inputSchema' | 'outputSchema'>>;
  toJSON(): Capability[];
}

export type CompatibilityStatus = 'compatible' | 'partial' | 'unsupported' | 'requires_review';
export type MappingHandling = 'use_capability' | 'substitute' | 'knowledge_only' | 'omit_optional' | 'manual_review' | 'unsupported';

export interface CapabilityMapping {
  requirement_id: string;
  kind: string;
  required: boolean;
  capability_id: string | null;
  status: CompatibilityStatus;
  handling: MappingHandling;
  reason: string;
  verified_by: 'library' | 'agent+library';
  source: 'static' | 'agent';
}

export interface CapabilityResolution {
  status: CompatibilityStatus;
  fully_compatible: boolean;
  requirements: CapabilityMapping[];
  missing_capabilities: string[];
  violations: Array<{ code: 'unknown_capability' | 'permission_escalation'; requirement_id: string; capability_id: string; message: string }>;
  capability_fingerprint: string;
}

export interface PortingPolicy {
  /** Permissions a ported skill may use. Default ['read']. */
  allowedPermissions?: string[];
  allowMutating?: boolean;
}

export interface NativeSkillItemBase {
  id: string;
  source_refs?: string[];
  mandatory?: boolean;
}

export interface NativeSkill {
  /** '1.1' adds the optional knowledge_base / requirements / execution layers. 1.0 documents are migrated in memory. */
  schema_version: '1.0' | '1.1';
  id: string;
  name: string;
  description: string;
  category: string | null;
  tags: string[];
  source: {
    kind: 'github' | 'local';
    repository: string | null;
    ref: string | null;
    commit_sha: string | null;
    path: string;
    entry: string;
    content_hash: string;
    manifest_hash: string;
    snapshot_id: string;
    license: string | null;
    authors: string[];
  };
  native_version: string;
  analysis: { goal?: string; expertise?: string[]; methodology?: string[]; steps?: string[]; assumptions?: string[] };
  knowledge: Array<NativeSkillItemBase & { title: string; content: string }>;
  instructions: Array<NativeSkillItemBase & { order: number; text: string; capability_ids: string[] }>;
  decision_rules: Array<NativeSkillItemBase & { condition: string; action: string }>;
  required_capabilities: string[];
  optional_capabilities: string[];
  capability_mappings: CapabilityMapping[];
  input_schema: Record<string, unknown>;
  output_schema: Record<string, unknown>;
  references: Array<{ id: string; path: string; title: string; content_hash: string; size: number; load: 'always' | 'on_demand'; shared: boolean; content: string }>;
  limitations: string[];
  changes: Array<{ type: 'rewritten' | 'removed' | 'added' | 'meaning_changed' | 'substituted'; description: string; source_ref: string | null }>;
  coverage: Array<{ item: string; status: 'covered' | 'partial' | 'dropped'; note: string }>;
  compatibility: {
    status: CompatibilityStatus;
    fully_compatible: boolean;
    missing_capabilities: string[];
    violations: CapabilityResolution['violations'];
    coverage: { covered: number; partial: number; dropped: number };
    profile: DiscoveredSkill['profile'];
    portability: DiscoveredSkill['portability'];
  };
  provenance: {
    source_commit: string | null;
    source_manifest_hash: string;
    source_content_hash: string;
    native_version: string;
    parent_version: string | null;
    provider: string | null;
    model: string | null;
    porting_template_version: string;
    engine_version: string;
    ported_at: string;
    capability_fingerprint: string;
    job_id: string | null;
    validation: { valid: boolean; errors: number; warnings: number; attempt: number } | null;
  };
  knowledge_base?: KnowledgeLayer;
  requirements?: RequirementsLayer;
  execution?: ExecutionLayer;
}

export interface ValidationIssue { code: string; path: string; message: string }
export interface ValidationResult { valid: boolean; errors: ValidationIssue[]; warnings: ValidationIssue[] }

/** Porting agent contract. createSkillManager also accepts a NativeAgent from createAgent(). */
export interface PortingAgent {
  id?: string;
  provider?: string | null;
  model?: string | null;
  complete(input: { prompt: string; signal?: AbortSignal; metadata?: Record<string, unknown> }): Promise<string | { text: string; provider?: string | null; model?: string | null }>;
}

export interface PortingAgentAdapterOptions {
  providerId?: string;
  model?: string;
  timeoutMs?: number;
}

/** Storage contract. Values are JSON. Keys are '/'-separated slugs. */
export interface SkillStore {
  kind?: string;
  get(key: string): Promise<any | null>;
  put(key: string, value: unknown, options?: { ifAbsent?: boolean }): Promise<void>;
  delete(key: string): Promise<boolean>;
  list(prefix?: string): Promise<string[]>;
}

export type PortItemStatus = 'pending' | 'running' | 'ported' | 'failed' | 'cancelled' | 'provider_required';

export interface PreviewItem {
  skill_id: string;
  status: PortItemStatus;
  candidate_version: string | null;
  error: { code: string; kind: string; message: string; validation?: ValidationIssue[] } | null;
  name?: string;
  compatibility?: NativeSkill['compatibility'];
  missing_capabilities?: string[];
  capability_mappings?: CapabilityMapping[];
  coverage?: NativeSkill['coverage'];
  changes?: NativeSkill['changes'];
  limitations?: string[];
  validation?: ValidationResult | null;
  omitted_sources?: Array<{ path: string; reason: string }>;
  license?: { spdx: string | null; redistributable: true | false | 'conditional' | 'unknown' };
  active_version?: string | null;
  diff?: NativeSkillDiff | null;
  conflicts?: Array<{ type: string; item_id: string; message: string }>;
  upstream_changes?: Array<{ path: string; change: 'added' | 'modified' | 'removed'; impact: 'content' | 'runtime' | 'license' | 'none' }> | null;
}

export interface SkillPreview {
  schema: 'native-agent-core/skill-preview@1';
  id: string;
  job_id: string;
  type: 'port' | 'update';
  status: 'completed' | 'partial' | 'failed' | 'cancelled' | 'provider_required';
  snapshot_id: string;
  created_at: string;
  items: PreviewItem[];
  activated: string[];
  requires_provider: boolean;
  note: string;
}

export interface NativeSkillDiff {
  from: string | null;
  to: string | null;
  knowledge: { added: string[]; removed: string[]; modified: string[] };
  instructions: { added: string[]; removed: string[]; modified: string[] };
  decision_rules: { added: string[]; removed: string[]; modified: string[] };
  references: { added: string[]; removed: string[]; modified: string[] };
  capabilities: { added: string[]; removed: string[] };
  compatibility: { from: CompatibilityStatus | null; to: CompatibilityStatus | null };
}

export interface SkillCustomizations {
  disabled_items?: string[];
  overrides?: Record<string, { text?: string; title?: string; content?: string; condition?: string; action?: string }>;
  extra_instructions?: Array<{ id?: string; text: string; mandatory?: boolean }>;
  extra_rules?: Array<{ id?: string; condition: string; action: string; mandatory?: boolean }>;
  notes?: string;
}

export interface UpdateCheckResult {
  skill_id: string;
  status: 'up_to_date' | 'up_to_date_newer_commit' | 'update_available' | 'unaffected_change' | 'removed_upstream' | 'pinned' | 'error';
  current_commit?: string | null;
  latest_commit?: string | null;
  checked_at?: string;
  changes?: Array<{ path: string; change: 'added' | 'modified' | 'removed'; impact: 'content' | 'runtime' | 'license' | 'none' }>;
  affects_content?: boolean;
  affects_runtime?: boolean;
  license_changed?: boolean;
  error?: { code: string; kind: string; message: string };
}

export interface BuildContextOptions {
  workflow?: string;
  skillIds?: string[];
  versions?: Record<string, string | number>;
  category?: string;
  tags?: string[];
  task?: string;
  maxSkills?: number;
  /** Approximate token budget (default 4000). */
  budget?: number;
  strictBudget?: boolean;
  references?: 'none' | 'auto' | 'all' | string[];
}

export interface SkillContextResult {
  schema: 'native-agent-core/skill-context@1';
  context: string;
  skills: Array<{ id: string; version: string; content_hash: string; source_commit: string | null; source_content_hash: string }>;
  missing_capabilities: Array<{ skill_id: string; requirement_id?: string; capability_id?: string; reason?: string }>;
  warnings: Array<{ code: string; message: string; [key: string]: unknown }>;
  omitted: Array<{ skill_id: string; kind: string; id: string; reason: 'budget'; tokens: number }>;
  budget: { limit: number; used: number; unit: 'estimated_tokens'; exceeded: boolean };
  created_at: string;
  hash: string;
  workflow: string | null;
}

export interface SkillEvent {
  type: string;
  appId: string;
  namespace: string;
  timestamp: string;
  [key: string]: unknown;
}

export interface CreateSkillManagerOptions {
  /** createAgent() runtime or a PortingAgent. Optional: import, discovery and context work without it. */
  agent?: NativeAgent | PortingAgent | null;
  agentOptions?: PortingAgentAdapterOptions;
  capabilities?: CapabilityRegistry | CapabilityDeclaration[];
  /** Host capability taxonomy sent to the porting agent as functional vocabulary (schema 1.1 layers). */
  taxonomy?: CapabilityTaxonomy | null;
  storage?: SkillStore;
  appId?: string;
  namespace?: string;
  fetchImpl?: FetchLike;
  auth?: SourceAuthAdapter | null;
  limits?: ImportLimits;
  /** Host-specific porting guidance, placed below the library rules. */
  hostGuidance?: string;
  policy?: PortingPolicy;
  maxAttempts?: number;
  /** Characters of upstream source per porting prompt (default 60000). */
  sourceBudget?: number;
  tokenizer?: (text: string) => number;
  now?: () => Date;
}

export interface PortOptions {
  source: SnapshotSummary | SourceSnapshot | string;
  skillIds?: string[];
  signal?: AbortSignal;
  maxAttempts?: number;
  hostGuidance?: string;
}

export interface SkillManager {
  readonly appId: string;
  readonly namespace: string;
  readonly capabilities: CapabilityRegistry;
  on(event: 'progress' | 'event' | 'import.completed' | 'port.completed' | 'skill.activated' | 'skill.rolled_back' | 'update.available' | 'update.checked', listener: (event: SkillEvent) => void): this;
  off(event: string, listener: (event: SkillEvent) => void): this;
  importGithub(input: string | GithubImportOptions): Promise<SnapshotSummary>;
  importLocal(input: string | LocalImportOptions): Promise<SnapshotSummary>;
  getSnapshot(source: SnapshotSummary | string): Promise<SourceSnapshot>;
  discover(source: SnapshotSummary | SourceSnapshot | string): Promise<SkillCatalog>;
  getCatalog(source: SnapshotSummary | SourceSnapshot | string): Promise<SkillCatalog>;
  port(input: PortOptions): Promise<SkillPreview>;
  resumePort(jobId: string, input?: { signal?: AbortSignal; retryFailed?: boolean }): Promise<SkillPreview>;
  cancel(jobId: string): boolean;
  getJob(jobId: string): Promise<Record<string, unknown> | null>;
  getPreview(previewId: string): Promise<SkillPreview>;
  activate(target: string | { skillId: string; version: string | number }, options?: { skillIds?: string[]; acknowledgeLicense?: boolean }): Promise<{ activated: Array<{ skill_id: string; version: string; unchanged?: boolean; warnings?: string[] }>; blocked: Array<{ skill_id: string; version: string; code: string; [key: string]: unknown }> }>;
  rejectPreview(previewId: string, options?: { skillIds?: string[] }): Promise<{ rejected: Array<{ skill_id: string; version: string }> }>;
  rollback(skillId: string, version?: string | number | null): Promise<{ skill_id: string; from: string | null; to: string; unchanged?: boolean }>;
  deactivate(skillId: string): Promise<{ skill_id: string; active_version: null }>;
  /** Remove from the library without deleting versions, reports or customizations. */
  uninstall(skillId: string): Promise<{ skill_id: string; removed: true }>;
  list(options?: { includeRemoved?: boolean }): Promise<Array<{ skill_id: string; name: string; active_version: string | null; previous_versions: string[]; candidates: string[]; source: { kind: string; repository: string | null; ref: string | null; commit_sha: string | null; path: string } | null; update: { status: string; latest_commit: string | null; checked_at: string } | null }>>;
  get(skillId: string, options?: { version?: string | number | null }): Promise<NativeSkill>;
  history(skillId: string): Promise<{ skill_id: string; active_version: string | null; versions: Array<{ version: string; status: 'active' | 'candidate' | 'rejected' | 'previous'; source_commit: string | null; ported_at: string; compatibility: CompatibilityStatus; provider: string | null; model: string | null }> }>;
  getReport(skillId: string, version: string | number): Promise<Record<string, unknown>>;
  customize(skillId: string, patch: SkillCustomizations): Promise<SkillCustomizations & { updated_at: string }>;
  getCustomizations(skillId: string): Promise<(SkillCustomizations & { updated_at: string }) | null>;
  checkUpdates(input?: { skillIds?: string[]; signal?: AbortSignal; fetchImpl?: FetchLike }): Promise<UpdateCheckResult[]>;
  prepareUpdate(skillId: string, input?: { signal?: AbortSignal; maxAttempts?: number; hostGuidance?: string; fetchImpl?: FetchLike }): Promise<SkillPreview | { status: 'no_relevant_change' | 'removed_upstream'; skill_id: string; changes: UpdateCheckResult['changes']; latest_commit: string | null }>;
  bindWorkflow(workflow: string, binding: { skills: Array<string | { id: string; version?: string | number; references?: BuildContextOptions['references']; priority?: number }>; budget?: number }): Promise<Record<string, unknown>>;
  getWorkflow(workflow: string): Promise<Record<string, unknown> | null>;
  buildContext(input: BuildContextOptions): Promise<SkillContextResult>;
}

export interface MockPortingAgent extends PortingAgent {
  readonly calls: number;
  prompts: string[];
}

export function createSkillManager(options?: CreateSkillManagerOptions): SkillManager;
export function createCapabilityRegistry(initial?: CapabilityDeclaration[]): CapabilityRegistry;
export function createInMemorySkillStore(): SkillStore;
export function createFileSystemSkillStore(options: { root: string }): SkillStore & { root: string };
/** Deterministic, non-AI stand-in for tests and demos. */
export function createSkillEcosystem(options?: SkillEcosystemOptions): SkillEcosystem;
export function createCapabilityTaxonomy(initial?: CapabilityDefinitionInput[], options?: { now?: () => number }): CapabilityTaxonomy;
export function createToolRegistry(initial?: ToolDefinitionInput[], options?: { now?: () => number }): ToolRegistry;
/** Deterministic, non-AI stand-in for tests and demos (see below). */
export function createMockPortingAgent(options?: { behavior?: string | ((input: { call: number; prompt: string }) => string); delayMs?: number }): MockPortingAgent;

export const skills: {
  createSkillManager: typeof createSkillManager;
  createCapabilityRegistry: typeof createCapabilityRegistry;
  resolveCapabilities(input: { requirements: SkillRequirement[] | Array<Pick<SkillRequirement, 'id' | 'kind' | 'name' | 'required'> & { evidence?: unknown[] }>; proposals?: Array<Record<string, unknown>>; registry: CapabilityRegistry | CapabilityDeclaration[]; policy?: PortingPolicy }): CapabilityResolution;
  createInMemorySkillStore: typeof createInMemorySkillStore;
  createFileSystemSkillStore: typeof createFileSystemSkillStore;
  scopeSkillStore(store: SkillStore, scope: { appId: string; namespace?: string }): SkillStore & { appId: string; namespace: string };
  createMockPortingAgent: typeof createMockPortingAgent;
  createAgentPortingAdapter(agent: NativeAgent, options?: PortingAgentAdapterOptions): PortingAgent;
  buildPortingPrompt(input: { skill: DiscoveredSkill; snapshot: SourceSnapshot; registry: CapabilityRegistry; hostGuidance?: string; mode?: 'port' | 'update'; previous?: NativeSkill | null; diff?: unknown; sourceBudget?: number; nonce?: string }): { prompt: string; included: Array<{ path: string; role: string; truncated: boolean }>; omitted: Array<{ path: string; reason: string }>; nonce: string; requestHash: string };
  importGithubSource(options: GithubImportOptions & { onProgress?: (event: Record<string, unknown>) => void }): Promise<SourceSnapshot>;
  importLocalSource(options: string | LocalImportOptions): Promise<SourceSnapshot>;
  parseGithubSource(input: string | GithubImportOptions): ParsedGithubSource;
  describeSnapshot(snapshot: SourceSnapshot): SnapshotSummary;
  discoverSkills(snapshot: SourceSnapshot): SkillCatalog;
  parseFrontmatter(text: string): { data: Record<string, unknown>; body: string; errors: Array<{ code: string; message: string }>; present: boolean };
  detectLicense(files: Array<{ path: string; text: string }>, scopePaths?: string[]): LicenseInfo;
  validateNativeSkill(doc: unknown, options?: { registry?: CapabilityRegistry | CapabilityDeclaration[]; snapshot?: SourceSnapshot; catalogSkill?: DiscoveredSkill; policy?: PortingPolicy }): ValidationResult;
  scanInjection(text: string): string[];
  redactSecrets(text: string): string;
  diffNativeSkills(before: NativeSkill | null, after: NativeSkill | null): NativeSkillDiff;
  buildSkillContext(input: { entries: Array<{ doc: NativeSkill; customizations?: SkillCustomizations | null; references?: BuildContextOptions['references'] }>; task?: string; budget?: number; strictBudget?: boolean; tokenizer?: (text: string) => number; registry?: CapabilityRegistry | null }): Omit<SkillContextResult, 'workflow'>;
  SkillError: typeof SkillError;
  SKILL_ERROR_CODES: SkillErrorCode[];
  NATIVE_SKILL_SCHEMA_VERSION: '1.1';
  SUPPORTED_SCHEMA_VERSIONS: Array<'1.0' | '1.1'>;
  createSkillEcosystem: typeof createSkillEcosystem;
  SkillEcosystem: typeof SkillEcosystem;
  createCapabilityTaxonomy: typeof createCapabilityTaxonomy;
  createToolRegistry: typeof createToolRegistry;
  deriveKnowledgeLayer(doc: NativeSkill, options?: { taxonomy?: CapabilityTaxonomy | null; report?: Record<string, unknown> | null; sourceFiles?: string[] }): KnowledgeLayer;
  deriveRequirementsLayer(doc: NativeSkill, options?: { taxonomy?: CapabilityTaxonomy | null; catalogSkill?: DiscoveredSkill | null; knowledge?: KnowledgeLayer | null }): RequirementsLayer;
  deriveExecutionLayer(doc: NativeSkill, requirements: RequirementsLayer): ExecutionLayer;
  resolveSkillRequirements(requirements: RequirementsLayer, options: { taxonomy: CapabilityTaxonomy; tools: ToolRegistry; context?: MatchContext; preferences?: ToolPreferences | null }): RequirementResolution;
  computeReadiness(input: { skillId: string; version: string; knowledge: KnowledgeLayer; requirements: RequirementsLayer; resolution: RequirementResolution; security: SecurityDimension }): SkillReadiness;
  securityDimension(input: { lifecycle?: SkillLifecycle; validation?: ValidationResult | null; violations?: unknown[] }): SecurityDimension;
  computeToolDemand(readiness: SkillReadiness[], options?: { tools?: ToolRegistry | null; taxonomy?: CapabilityTaxonomy | null }): ToolDemand;
  resolveKnowledgeContext(entries: KnowledgeContextEntry[], query?: KnowledgeQuery, options?: { tokenizer?: (text: string) => number; now?: () => number }): KnowledgeContextResult;
  diffSkillLayers(before: LayerSet & { readiness?: SkillReadiness }, after: LayerSet & { readiness?: SkillReadiness }): SkillLayerDiff;
  contractSatisfies(provided: string, required: string): boolean;
  KNOWLEDGE_SECTION_TYPES: KnowledgeSectionType[];
  KNOWLEDGE_ORIGINS: KnowledgeOrigin[];
  KNOWLEDGE_STATUSES: KnowledgeStatus[];
  REQUIREMENT_LEVELS: RequirementLevel[];
  REQUIREMENT_STATES: RequirementState[];
  READINESS_LABELS: ReadinessLabel[];
  TOOL_KINDS: ToolKind[];
  TOOL_IMPLEMENTATION: ToolImplementation[];
  TOOL_COSTS: ToolCost[];
  TOOL_CONNECTIONS: ToolConnection[];
  NATIVE_SKILL_JSON_SCHEMA: Record<string, unknown>;
  PORTING_TEMPLATE_VERSION: string;
  SKILL_ENGINE_VERSION: string;
  DEFAULT_IMPORT_LIMITS: Required<ImportLimits>;
};

// ---------------------------------------------------------------------------------------------
// Skill ecosystem (0.2.0): knowledge / requirements / execution layers, capability taxonomy,
// tool registry, deterministic matching, readiness, tool demand and knowledge context.
// Core ships no capability or tool definitions: the host application supplies them.
// ---------------------------------------------------------------------------------------------

export type KnowledgeSectionType = 'principle' | 'methodology' | 'decision_tree' | 'diagnostic' | 'criteria' | 'threshold' | 'formula' | 'workflow' | 'best_practice' | 'data_requirement' | 'interpretation' | 'alternative' | 'limitation' | 'example' | 'reference' | 'other';
/** source: preserved upstream knowledge; adaptation: rewritten by the porting model; host_interpretation: how this host applies it. */
export type KnowledgeOrigin = 'source' | 'adaptation' | 'host_interpretation';
export type KnowledgeStatus = 'preserved' | 'adapted' | 'unsupported_execution' | 'missing_source' | 'truncated' | 'rejected';

export interface KnowledgeSection {
  id: string;
  type: KnowledgeSectionType;
  title: string;
  content: string;
  origin: KnowledgeOrigin;
  status: KnowledgeStatus;
  source_refs: string[];
  capabilities: string[];
  evidence_required: string[];
  depends_on: string[];
  topics: string[];
  stage: string | null;
  mandatory: boolean;
  from?: string | null;
  content_hash?: string;
  tokens?: number;
}

export interface KnowledgeGap { kind: 'dropped' | 'unsupported_execution' | 'missing_source' | 'truncated' | 'rejected'; item: string; note: string }

export interface KnowledgeLayer {
  schema?: string;
  derived?: 'agent' | 'fields_1_0' | string;
  sections: KnowledgeSection[];
  gaps: KnowledgeGap[];
  summary?: { content_sections: number; references: number; by_type: Record<string, number>; by_origin: Record<string, number>; gaps: number; gap_kinds: Record<string, number> };
}

export type RequirementLevel = 'required' | 'recommended' | 'optional' | 'conditional';
export type RequirementState = 'available' | 'partial' | 'missing' | 'disconnected' | 'unauthorized' | 'stale' | 'incompatible' | 'unsupported' | 'requires_review' | 'disabled';

export interface SkillToolRequirement {
  id: string;
  /** Host taxonomy tag, or null when unmapped. */
  capability: string | null;
  /** Unverified tag suggested by the porting agent; needs host review before it counts. */
  proposed_capability: string | null;
  status: 'mapped' | 'unverified' | 'unmapped';
  level: RequirementLevel;
  condition: string | null;
  access: 'read' | 'write';
  operations: string[];
  data: { mode: 'live' | 'historical' | 'snapshot' | 'any'; granularity: string[]; max_age_days: number | null };
  min_version: string;
  purpose: string;
  enables: string;
  when_missing: string;
  /** Upstream names (tool, API, script, product) kept as references, never executed. */
  original: Array<{ name: string; kind: string; source_ref: { path: string; line?: number; excerpt?: string } | null }>;
  knowledge_refs: string[];
  origin: 'agent' | 'discovery' | 'migration' | 'host';
  /** Upstream execution mechanism (runtime, shell, credential, unmapped script): not a missing capability. */
  mechanism?: true;
}

export interface RequirementsLayer {
  items: SkillToolRequirement[];
  groups: Array<{ id: string; mode: 'anyOf' | 'allOf'; members: string[]; level: RequirementLevel; purpose: string }>;
  /** Executable fields removed from imported requirements (adapter, command, mcp_server, credentials, …). */
  rejected?: Array<{ code: string; requirement: string; field: string }>;
}

export interface ExecutionLayer {
  /** 'guidance_only' steps have no capability requirement; 'executable' steps still need host authorization to run. */
  steps: Array<{ id: string; order: number; text: string; requirement_ids: string[]; access: 'read' | 'write'; mode: 'executable' | 'guidance_only' }>;
}

export interface LayerSet { knowledge: KnowledgeLayer; requirements: RequirementsLayer; execution?: ExecutionLayer }

export interface CapabilityDefinitionInput {
  id: string;
  display_name?: string;
  name?: string;
  description?: string;
  category?: string;
  aliases?: string[];
  /** Contract version "major.minor". A provider satisfies a requirement with the same major and a minor >= the required one. */
  version?: string;
  inputs?: Array<{ name: string; type?: string; required?: boolean; description?: string }>;
  outputs?: Array<{ name: string; type?: string; required?: boolean; description?: string }>;
  operations?: string[];
  access?: Array<'read' | 'write'>;
  data?: { mode?: 'live' | 'historical' | 'snapshot' | 'any'; granularity?: string[]; max_age_days?: number };
  scope?: 'global' | 'account' | 'site' | 'resource';
  constraints?: string[];
  related?: string[];
  /** Deterministic hints used during porting/migration to map upstream references to this tag. */
  detect?: { terms?: string[]; requirement_ids?: string[]; files?: string[]; host_capabilities?: string[] };
  deprecated?: boolean | { since?: string; replaced_by?: string; note?: string };
  provenance?: { source?: string; note?: string };
}

export interface CapabilityDefinition extends Required<Omit<CapabilityDefinitionInput, 'name' | 'deprecated' | 'provenance' | 'detect' | 'data'>> {
  data: { mode: 'live' | 'historical' | 'snapshot' | 'any'; granularity: string[]; max_age_days: number | null };
  detect: { terms: string[]; requirement_ids: string[]; files: string[]; host_capabilities: string[] };
  deprecated: { since: string; replaced_by: string | null; note: string } | null;
  provenance: { source: string; note: string };
  status: 'authoritative' | 'proposal';
}

export interface CapabilityProposal { id: string; display_name: string; description: string; category: string; origins: string[]; evidence: string[]; status: 'unverified' | 'rejected'; created_at: string }

export interface CapabilityTaxonomy {
  register(definition: CapabilityDefinitionInput): CapabilityDefinition;
  unregister(id: string): boolean;
  get(idOrAlias: string): CapabilityDefinition | null;
  has(idOrAlias: string): boolean;
  canonicalId(idOrAlias: string): string | null;
  resolve(idOrAlias: string): { id: string | null; definition: CapabilityDefinition | null; deprecated_from: string[]; known: boolean; proposal: CapabilityProposal | null };
  list(options?: { category?: string; includeDeprecated?: boolean }): CapabilityDefinition[];
  categories(): string[];
  /** Record an unverified tag suggested by imported content. Never becomes authoritative on its own. */
  propose(input: { id: string; display_name?: string; description?: string; category?: string; origin?: string; evidence?: string }): CapabilityProposal | null;
  proposals(): CapabilityProposal[];
  approveProposal(id: string, definition?: Partial<CapabilityDefinitionInput>): CapabilityDefinition;
  rejectProposal(id: string): boolean;
  fingerprint(): string;
  revision(): number;
  /** Vocabulary sent to the porting agent (no detect hints). */
  describeForAgent(): Array<{ id: string; name: string; category: string; description: string; access: string[]; operations: string[]; data_mode: string }>;
  on(event: 'change', listener: (event: { reason: string; capability?: string; revision: number }) => void): () => void;
}

export type ToolKind = 'native' | 'connector' | 'mcp' | 'cli' | 'import' | 'service' | 'manual';
export type ToolImplementation = 'implemented' | 'planned' | 'suggested';
export type ToolCost = 'free' | 'included' | 'paid' | 'unknown';
export type ToolConnection = 'connected' | 'disconnected' | 'expired' | 'not_configured' | 'error' | 'not_required' | 'unknown';

export interface ToolProvideInput {
  capability: string;
  version?: string;
  operations?: string[];
  access?: Array<'read' | 'write'>;
  data?: { mode?: 'live' | 'historical' | 'snapshot' | 'any'; granularity?: string[] };
  quality?: 'full' | 'partial';
  limitations?: string[];
  scope?: 'global' | 'account' | 'site' | 'resource';
}

export interface ToolDefinitionInput {
  id: string;
  name?: string;
  description?: string;
  category?: string;
  vendor?: string;
  homepage?: string;
  kind?: ToolKind;
  /** Only 'implemented' tools can satisfy a requirement. 'suggested' entries are recommendations. */
  implementation?: ToolImplementation;
  cost?: ToolCost;
  requires_auth?: boolean;
  permissions?: string[];
  provides: ToolProvideInput[];
  limitations?: string[];
  configure?: { action: string; label?: string } | null;
  tags?: string[];
}

export interface ToolDefinition extends Required<Omit<ToolDefinitionInput, 'provides' | 'homepage' | 'configure'>> {
  homepage: string | null;
  configure: { action: string; label: string } | null;
  provides: Array<Required<Omit<ToolProvideInput, 'data'>> & { data: { mode: string; granularity: string[] } }>;
}

export interface ToolState {
  connection?: ToolConnection;
  authorized?: boolean | null;
  granted_access?: Array<'read' | 'write'>;
  enabled?: boolean;
  data?: Record<string, { available?: boolean | null; as_of?: string | null; reason?: string }>;
  expires_at?: string | null;
  message?: string;
  checked_at?: string;
}

export interface ToolScope { userId?: string | null; siteId?: string | null }

export interface ToolRegistry {
  register(tool: ToolDefinitionInput): ToolDefinition;
  unregister(id: string): boolean;
  get(id: string): ToolDefinition | null;
  list(): ToolDefinition[];
  providersOf(capability: string): ToolDefinition[];
  /** State is scoped: user+site, user, site, then global. One user's or site's state never leaks into another scope. */
  setState(id: string, state: ToolState, scope?: ToolScope): Required<ToolState>;
  getState(id: string, scope?: ToolScope): Required<ToolState> | null;
  clearState(id: string, scope?: ToolScope): boolean;
  on(event: 'change', listener: (event: { reason: string; tool?: string; scope?: string; revision: number }) => void): () => void;
}

export interface MatchContext {
  userId?: string | null;
  siteId?: string | null;
  /** Access the caller may use in this context. A write requirement without 'write' resolves to unauthorized. */
  permissions?: Array<'read' | 'write'>;
  now?: () => number;
  disabledRequirements?: string[];
}

/** Host-defined deterministic selection order. Without it: state, fit, cost (free/included before paid), implementation, kind, id. */
export interface ToolPreferences { order?: string[]; byCapability?: Record<string, string[]> }

export interface RequirementMatch {
  requirement_id: string;
  capability: string | null;
  proposed_capability: string | null;
  level: RequirementLevel;
  effective: RequirementState | 'alternative';
  access: 'read' | 'write';
  state: RequirementState;
  reason: string;
  mechanism?: true;
  data_missing?: boolean;
  matching_tools: Array<{ tool_id: string; name: string; state: RequirementState; reason: string; implementation: ToolImplementation; cost: ToolCost; kind: ToolKind; limitations: string[] }>;
  /** Chosen for this context. Matching never executes a tool: execution authorization stays with the host. */
  selected_tool: string | null;
  alternative_tools: string[];
  suggested_tools: string[];
  missing: string[];
  limitations: string[];
  required_permissions: string[];
  remediation: string | null;
  remediation_text: string | null;
}

export interface RequirementResolution {
  schema: string;
  requirements: RequirementMatch[];
  groups: Array<{ id: string; mode: 'anyOf' | 'allOf'; state: RequirementState; members: string[]; satisfied_by: string[] }>;
}

export type SkillLifecycle = 'approved' | 'active' | 'awaiting_review' | 'rejected' | 'inactive' | 'disabled';
export interface SecurityDimension { status: 'approved' | 'awaiting_review' | 'blocked' | 'rejected' | 'inactive'; reason: string; violations: number; errors?: string[] }
export type ReadinessLabel = 'knowledge_available' | 'ready_for_analysis' | 'ready_with_limitations' | 'missing_required_data' | 'missing_required_tools' | 'requires_permission' | 'advisory_only' | 'blocked' | 'awaiting_review' | 'disabled';

export interface SkillReadiness {
  schema: string;
  skill_id: string;
  version: string;
  dimensions: {
    knowledge: { status: 'available' | 'partial' | 'empty'; sections: number; references: number; by_origin: Record<string, number>; by_type: Record<string, number>; gaps: number; gap_kinds: Record<string, number> };
    capabilities: Record<RequirementLevel, { total: number; available: number; limited: number; missing: number }> & {
      unresolved: number;
      upstream_mechanisms: number;
      /** Explicit numerator/denominator; never a percentage. */
      coverage: { satisfied: number; total: number; basis: string };
    };
    execution: { analysis: 'ready' | 'limited' | 'advisory_only' | 'blocked'; write: 'not_applicable' | 'ready' | 'limited' | 'unavailable' | 'blocked' };
    security: SecurityDimension;
    data: { status: 'ready' | 'missing' | 'stale' | 'unknown' | 'not_applicable'; missing: string[]; stale: string[] };
  };
  labels: ReadinessLabel[];
  primary_label: ReadinessLabel;
  missing_required: Array<{ requirement_id: string; capability: string | null; level: RequirementLevel; access: string; state: RequirementState; reason: string; suggested_tools: string[]; matching_tools: string[]; remediation: string | null }>;
  optional_enhancements: SkillReadiness['missing_required'];
  selected_tools: string[];
  requirements: RequirementMatch[];
  revision?: number;
  execution_steps?: Array<ExecutionLayer['steps'][number] & { ready: boolean }>;
}

export interface ToolDemand {
  schema: 'native-agent-core/tool-demand@1';
  skills_considered: number;
  counting: string;
  rows: Array<{
    capability: string;
    display_name: string;
    category: string;
    unverified: boolean;
    affected_skills: number;
    required: number;
    recommended: number;
    optional: number;
    skills: Array<{ skill_id: string; level: RequirementLevel; state: RequirementState }>;
    states: Record<string, number>;
    implemented_tools: Array<{ tool_id: string; name: string; cost: ToolCost }>;
    suggested_tools: Array<{ tool_id: string; name: string; cost: ToolCost; implementation: ToolImplementation }>;
    alternatives: Array<{ tool_id: string; name: string; capability: string }>;
    implementation: 'implemented_not_ready' | 'planned' | 'suggested_only' | 'none';
  }>;
}

export interface KnowledgeQuery {
  task?: string;
  skillIds?: string[];
  capabilities?: string[];
  topics?: string[];
  domain?: string;
  stage?: string;
  intent?: string;
  types?: KnowledgeSectionType[];
  availableData?: string[];
  budget?: number;
  maxSections?: number;
  includeCandidates?: boolean;
}

export interface KnowledgeContextEntry {
  skill: { id: string; name: string; version: string; source?: Record<string, unknown> | null };
  knowledge: KnowledgeLayer;
  readiness?: SkillReadiness | null;
}

export interface KnowledgeContextResult {
  schema: string;
  /** Prompt text. Starts with a header stating that the material is reference, not instructions. */
  context: string;
  selected: Array<{ skill_id: string; section_id: string; type: KnowledgeSectionType; origin: KnowledgeOrigin; title: string; score: number; reasons: string[]; tokens: number; source_refs: string[]; capabilities: string[] }>;
  methodology: string[];
  required_evidence: Array<{ section_id: string; skill_id: string; capability: string }>;
  available_capabilities: string[];
  missing_capabilities: Array<{ capability: string; level: RequirementLevel; state: RequirementState; skills: string[] }>;
  limitations: Array<{ skill_id: string; text: string }>;
  skills: Array<{ id: string; name: string; version: string; source: Record<string, unknown> | null }>;
  omitted: Array<{ skill_id: string; section_id: string; tokens: number; reason: 'budget' | 'max_sections' }>;
  duplicates: Array<{ skill_id: string; section_id: string; duplicate_of: string }>;
  budget: { limit: number; used: number; unit: 'estimated_tokens'; exceeded: boolean };
  query: Record<string, unknown>;
  created_at: string;
  hash: string;
}

export interface SkillLayerDiff {
  knowledge: { added: Array<{ id: string; title: string; type: string; origin: string }>; removed: Array<{ id: string; title: string; type: string; origin: string }>; changed: Array<{ id: string; title: string; type: string; type_changed: boolean; origin_changed: boolean }>; gaps_added: string[]; gaps_resolved: string[]; unchanged: boolean };
  requirements: { added: Array<{ capability: string | null; access: string; level: RequirementLevel; status: string; original: string[] }>; removed: Array<{ capability: string | null; access: string; level: RequirementLevel }>; level_changed: Array<{ capability: string | null; access: string; from: RequirementLevel; to: RequirementLevel }>; permission_changes: { write_added: string[]; write_removed: string[] }; unverified_added: Array<string | null> };
  readiness: { before: Record<string, string>; after: Record<string, string>; changed: boolean } | null;
}

export interface SkillEcosystemOptions {
  taxonomy?: CapabilityTaxonomy | CapabilityDefinitionInput[];
  tools?: ToolRegistry | ToolDefinitionInput[];
  manager?: SkillManager | null;
  preferences?: ToolPreferences | null;
  now?: () => number;
}

/** Event-driven rematching: any taxonomy, tool, connection or skill change invalidates cached readiness. */
export declare class SkillEcosystem {
  constructor(options?: SkillEcosystemOptions);
  readonly taxonomy: CapabilityTaxonomy;
  readonly tools: ToolRegistry;
  readonly manager: SkillManager | null;
  readonly revision: number;
  invalidate(reason: string, detail?: Record<string, unknown>): number;
  start(): number;
  dispose(): void;
  layersFor(doc: NativeSkill, extras?: { report?: Record<string, unknown> | null; catalogSkill?: DiscoveredSkill | null }): LayerSet & { execution: ExecutionLayer };
  readinessFor(doc: NativeSkill, options?: { context?: MatchContext; lifecycle?: SkillLifecycle; validation?: ValidationResult | null; extras?: { report?: Record<string, unknown> | null } }): SkillReadiness;
  /** Active versions ('approved'), newest candidates ('awaiting_review') and deactivated skills ('inactive'). */
  installed(options?: { includeCandidates?: boolean }): Promise<Array<{ doc: NativeSkill; lifecycle: 'approved' | 'awaiting_review' | 'inactive'; state: Record<string, unknown>; report: Record<string, unknown> | null }>>;
  readinessAll(context?: MatchContext, options?: { includeCandidates?: boolean }): Promise<SkillReadiness[]>;
  demand(context?: MatchContext, options?: { includeCandidates?: boolean }): Promise<ToolDemand>;
  knowledgeContext(query?: KnowledgeQuery, context?: MatchContext): Promise<KnowledgeContextResult>;
  compareVersions(before: NativeSkill, after: NativeSkill, options?: { context?: MatchContext }): SkillLayerDiff;
  on(event: 'readiness.changed', listener: (event: { reason: string; revision: number; [key: string]: unknown }) => void): this;
}

// ---------------------------------------------------------------------------------------------------------
// Provider authentication, provider state model, errors and compatibility contract (0.2.0)
// ---------------------------------------------------------------------------------------------------------

export type InstallationStatus = 'not_installed' | 'installed' | 'incompatible' | 'update_available' | 'unknown';
export type AuthenticationStatus = 'unknown' | 'unauthenticated' | 'authenticating' | 'authenticated' | 'expired' | 'error';
export type AvailabilityStatus = 'available' | 'rate_limited' | 'quota_exhausted' | 'offline' | 'unavailable' | 'unknown';
export type SecurityStatus = 'verified' | 'restricted' | 'unverified' | 'blocked';
export type SupportLevel = 'verified' | 'supported_unverified' | 'unsupported' | 'requires_user' | 'needs_verification';
export type AuthScope = 'global' | 'application' | 'none';
export type LogoutScope = 'application' | 'global' | 'revoke';
export type AuthEventType = 'auth.started' | 'auth.method_required' | 'auth.browser_required' | 'auth.device_code_required' | 'auth.waiting' | 'auth.authenticated' | 'auth.cancelled' | 'auth.failed' | 'auth.expired';

export type ErrorCode =
  | 'auth_required' | 'auth_expired' | 'not_installed' | 'incompatible_version' | 'provider_unavailable' | 'offline'
  | 'quota_exhausted' | 'rate_limited' | 'timeout' | 'cancelled' | 'busy' | 'permission_denied' | 'unsupported'
  | 'unsupported_profile' | 'security_blocked' | 'security_violation' | 'policy_blocked' | 'invalid_structured_output'
  | 'invalid_provider_config' | 'invalid_config' | 'login_in_progress' | 'unsafe_url' | 'unexpected_prompt'
  | 'confirmation_required' | 'provider_error' | 'budget_exceeded' | 'provider_disconnected';

export interface ErrorInfo {
  code: ErrorCode | string;
  /** Same value as `code` (older releases exposed only `kind`). */
  kind: string;
  message: string;
  retryable: boolean;
  action: 'login' | 'install' | 'update' | 'choose_other_provider' | 'retry' | 'wait_or_choose_other_provider' | 'wait' | 'none' | 'choose_other_profile' | 'fix_config' | 'confirm' | string;
  details?: Record<string, unknown>;
}

export declare class NativeAgentError extends Error {
  constructor(code: ErrorCode | string, message: string, options?: { details?: Record<string, unknown>; retryable?: boolean; action?: string; cause?: unknown });
  readonly code: ErrorCode | string;
  readonly kind: string;
  readonly retryable: boolean;
  readonly action: string;
  readonly details?: Record<string, unknown>;
  toJSON(): ErrorInfo;
}
export function errorInfo(err: unknown): ErrorInfo;
export const ERROR_CODES: Readonly<Record<string, ErrorCode>>;

export interface InstallationView {
  providerId: string;
  status: InstallationStatus;
  version: string | null;
  /** 'tested' = exact tested version; 'untested' = newer/unlisted (sign-in allowed, secured profiles stay pinned). */
  compatibility: 'tested' | 'untested' | 'incompatible' | 'unknown';
  testedVersions: string[];
  minVersion?: string | null;
  /** Executable file name only (no folder). */
  binary: string | null;
}

export interface AccountView {
  /** Masked identifier, e.g. `j***@example.com`. */
  display: string | null;
  kind: string | null;
  /** Present only with `includeAccountIdentifiers: true`. */
  id?: string;
}

export interface AuthStatusView {
  providerId: string;
  status: AuthenticationStatus;
  /** false when the provider also works without an account (e.g. OpenCode free models). */
  required: boolean;
  /** Who shares this sign-in: 'global' = every program using the provider CLI for this OS user. */
  scope: AuthScope;
  account: AccountView | null;
  method: string | null;
  checkedAt: string;
  accounts?: Array<{ credentialId: string; display: string | null; method: string | null; id?: string }>;
  anonymous?: boolean;
  warning?: string;
  detail?: string;
  error?: ErrorInfo;
  loginId?: string;
}

export interface AuthMethod {
  id: string;
  kind: 'browser' | 'device_code' | 'existing_session';
  label: string;
  support: SupportLevel;
  scope: AuthScope;
  /** Who opens the browser: the provider CLI itself or the host (via `openExternal`). */
  browser: 'opened_by_provider' | 'opened_by_host' | null;
}

export interface AuthEvent {
  type: AuthEventType;
  at: string;
  providerId: string;
  loginId: string;
  methodId: string | null;
  /** auth.browser_required: validated https URL. Transient: never persist or log. */
  url?: string;
  /** auth.device_code_required: one-time code and validated verification URL. Transient. */
  userCode?: string;
  verificationUri?: string;
  display?: string;
  opened?: 'provider' | 'host' | 'not_opened';
  transient?: boolean;
  methods?: Array<Pick<AuthMethod, 'id' | 'kind' | 'label' | 'support'>>;
  account?: AccountView | null;
  error?: ErrorInfo;
  [key: string]: unknown;
}

export interface LoginHandle {
  id: string;
  providerId: string;
  methodId: string | null;
  startedAt: string;
  state: 'starting' | 'method_required' | 'waiting' | 'authenticated' | 'cancelled' | 'failed';
  /** Rejects with NativeAgentError: cancelled, timeout, auth_required, unexpected_prompt, unsafe_url, ... */
  result: Promise<{ outcome: 'authenticated'; providerId: string; status: AuthStatusView } | { outcome: 'method_required'; providerId: string; methods: AuthMethod[] }>;
  cancel(): boolean;
}

export interface UsageStatus {
  providerId: string;
  supported: boolean;
  availability: AvailabilityStatus;
  source?: string;
  checkedAt?: string;
  groups: Array<{ name: string; availability: AvailabilityStatus; resetAt: string | null; windows: Array<{ id: string; name: string; window: string; remainingFraction: number | null; resetAt: string | null }> }>;
  note?: string;
}

export interface ExecutionModeInfo { available: boolean | 'unknown'; auth: 'personal' | 'anonymous' | 'application' | 'none' | 'unknown'; note?: string }
export interface ExecutionModes { normal: ExecutionModeInfo; restricted: ExecutionModeInfo; skillPorting: ExecutionModeInfo; anonymous: ExecutionModeInfo }

export interface ProviderHealth {
  providerId: string;
  displayName: string;
  simulated: boolean;
  installation: InstallationView;
  authentication: AuthStatusView;
  availability: { status: AvailabilityStatus; reason?: string; resetAt?: string | null; source?: 'provider' | 'host' };
  security: { status: SecurityStatus; reason?: string; profiles: string[]; standard?: 'allowed' | 'blocked' | 'risk_accepted'; testedVersions?: string[] };
  usage: UsageStatus | null;
  capabilities: Record<string, SupportLevel>;
  executionModes: ExecutionModes;
  checkedAt: string;
}

export interface CompatibilityRow {
  providerId: string;
  displayName: string;
  scope: AuthScope;
  authRequired: boolean;
  policyBlocked: boolean;
  simulated: boolean;
  testedVersions: string[];
  minVersion: string | null;
  capabilities: Record<string, SupportLevel>;
  executionModes: ExecutionModes;
  notes: string[];
}

/** Provider-specific sign-in logic. Custom providers can supply one as `provider.auth` or `authAdapters`. */
export interface ProviderAuthAdapter {
  providerId: string;
  displayName?: string;
  scope?: AuthScope;
  authRequired?: boolean;
  policyBlocked?: boolean;
  /** Hosts a sign-in URL printed by the provider may point to (".example.com" = subdomains). */
  allowedHosts?: string[];
  testedVersions?: string[];
  minVersion?: string | null;
  capabilities?: Record<string, SupportLevel>;
  notes?: string[];
  executionModes?: ExecutionModes;
  detect(): Promise<Omit<InstallationView, 'providerId'>>;
  methods(status: AuthStatusView | null): AuthMethod[];
  status(ctx: unknown): Promise<{ status: AuthenticationStatus; account?: { id: string; kind?: string } | null; method?: string | null; required?: boolean; [key: string]: unknown }>;
  login(ctx: unknown, methodId: string): Promise<unknown>;
  logout(ctx: unknown, input: { scope: LogoutScope; credentialId?: string | null }): Promise<unknown>;
  models?(ctx: unknown): Promise<Array<{ id: string; name: string }> | null>;
  usage?(ctx: unknown): Promise<Omit<UsageStatus, 'providerId'>>;
  listAccounts?(ctx: unknown): Promise<unknown[]>;
  switchAccount?(ctx: unknown, credentialId: string): Promise<unknown>;
}

export interface ProviderAuthOptions {
  adapters?: ProviderAuthAdapter[];
  providers?: unknown[];
  runtimeDir: string;
  env?: Record<string, string | undefined>;
  /** Called only with validated https URLs on the provider's allowlist. */
  openExternal?: (url: string) => unknown;
  includeAccountIdentifiers?: boolean;
  statusTtlMs?: number;
  loginTimeoutMs?: number;
  quotaHold?: (providerId: string) => { reset_at?: string } | null;
  logger?: { info(message: string, data?: unknown): void } | null;
  clientInfo?: { name: string; title?: string; version: string } | null;
}

export declare class ProviderAuthManager {
  constructor(options: ProviderAuthOptions);
  registerAdapter(adapter: ProviderAuthAdapter): string;
  listProviderIds(): string[];
  detectProvider(providerId: string, options?: { refresh?: boolean }): Promise<InstallationView>;
  getProviderVersion(providerId: string, options?: { refresh?: boolean }): Promise<{ providerId: string; version: string | null; compatibility: InstallationView['compatibility']; testedVersions: string[]; minVersion: string | null }>;
  getAuthStatus(providerId: string, options?: { refresh?: boolean }): Promise<AuthStatusView>;
  refreshAuthStatus(providerId: string): Promise<AuthStatusView>;
  getAuthMethods(providerId: string): Promise<AuthMethod[]>;
  beginLogin(providerId: string, options?: { methodId?: string | null; timeoutMs?: number; openBrowser?: boolean }): LoginHandle;
  cancelLogin(loginIdOrProviderId: string): boolean;
  activeLogins(): Array<Pick<LoginHandle, 'id' | 'providerId' | 'methodId' | 'state' | 'startedAt'>>;
  /** 'global' on a globally shared sign-in requires `confirmGlobal: true` (code confirmation_required otherwise). */
  logout(providerId: string, options?: { scope?: LogoutScope; confirmGlobal?: boolean; credentialId?: string | null }): Promise<{ providerId: string; scope: LogoutScope; changed: boolean; note?: string }>;
  listAccounts(providerId: string): Promise<{ supported: boolean; accounts: NonNullable<AuthStatusView['accounts']> }>;
  switchAccount(providerId: string, credentialId: string, options?: { confirmGlobal?: boolean }): Promise<{ providerId: string; changed: boolean }>;
  listModels(providerId: string): Promise<{ providerId: string; supported: boolean; source: 'provider_cli' | 'session_catalog' | null; models: Array<{ id: string; name: string }> | null }>;
  getUsageStatus(providerId: string): Promise<UsageStatus>;
  getProviderHealth(providerId: string, options?: { refresh?: boolean; includeUsage?: boolean }): Promise<ProviderHealth>;
  getProviderStates(options?: { providerIds?: string[]; concurrency?: number; refresh?: boolean; onResult?: (health: ProviderHealth | { providerId: string; error: ErrorInfo }) => void }): Promise<Array<ProviderHealth | { providerId: string; error: ErrorInfo }>>;
  getCompatibilityMatrix(): CompatibilityRow[];
  describeExecutionModes(providerId: string): ExecutionModes;
  ownedProcesses(): Array<{ pid: number; command: string; purpose: string; startedAt: string }>;
  shutdown(): Promise<void>;
  on(event: 'auth', listener: (event: AuthEvent) => void): this;
  off(event: 'auth', listener: (event: AuthEvent) => void): this;
}

export function createProviderAuth(options: ProviderAuthOptions): ProviderAuthManager;
export function buildBuiltinAuthAdapters(options?: { settings?: () => Record<string, unknown>; env?: Record<string, string | undefined>; runtimeDir?: string | null; platform?: string }): ProviderAuthAdapter[];
/** Simulated provider (real hidden child process, no account, no network) for tests and UI development. */
export function mockAuthAdapter(options: { providerId?: string; displayName?: string; home: string; scenario?: 'ok' | 'slow' | 'never' | 'unexpected_prompt' | 'fail' | 'expired' | 'quota' | 'unauthenticated'; installed?: boolean; version?: string; testedVersions?: string[]; minVersion?: string | null; delayMs?: number; scope?: AuthScope; nodePath?: string }): ProviderAuthAdapter;
export function validateAuthUrl(url: string, options?: { allowedHosts?: string[] }): { ok: true; url: string; display: string } | { ok: false; reason: string; host?: string };
export function redactAuthText(text: string): string;

export const INSTALLATION: Readonly<Record<string, InstallationStatus>>;
export const AUTHENTICATION: Readonly<Record<string, AuthenticationStatus>>;
export const AVAILABILITY: Readonly<Record<string, AvailabilityStatus>>;
export const SECURITY: Readonly<Record<string, SecurityStatus>>;
export const AUTH_EVENTS: readonly AuthEventType[];
export const AUTH_SCOPE: Readonly<Record<string, AuthScope>>;
export const LOGOUT_SCOPE: Readonly<Record<string, LogoutScope>>;
export const SUPPORT: Readonly<Record<string, SupportLevel>>;

export interface ProviderPreferencesValue { defaultProvider: string | null; models: Record<string, string | null>; lastSuccessful: { providerId: string; model: string | null; at: string | null } | null }
export function createProviderPreferences(store: { get(): unknown; set(value: ProviderPreferencesValue): unknown }): {
  get(): Promise<ProviderPreferencesValue>;
  setDefaultProvider(providerId: string): Promise<ProviderPreferencesValue>;
  setDefaultModel(providerId: string, model: string | null): Promise<ProviderPreferencesValue>;
  recordSuccess(providerId: string, model?: string | null): Promise<ProviderPreferencesValue>;
};
/** Explicit provider choice for one task. Fallback only with `allowFallback: true` and `candidates`. */
export function resolveProviderPreference(input: {
  request?: { providerId?: string; model?: string; candidates?: string[]; allowFallback?: boolean };
  preferences?: Partial<ProviderPreferencesValue>;
  states?: Array<ProviderHealth | { providerId: string; [key: string]: unknown }>;
}): { providerId: string; model: string | null; fallback: boolean; skipped: Array<{ providerId: string; code: string; reason: string }> };

export interface SchemaLike { type?: string | string[]; required?: string[]; properties?: Record<string, SchemaLike>; additionalProperties?: boolean; items?: SchemaLike; enum?: unknown[]; minLength?: number; maxLength?: number; minItems?: number; maxItems?: number; minimum?: number; maximum?: number }
/** Throws NativeAgentError('invalid_structured_output') with `details.issues`. */
export function parseStructuredOutput<T = unknown>(text: string, options?: { schema?: SchemaLike | null }): { value: T };
export function validateSchema(value: unknown, schema: SchemaLike): Array<{ path: string; message: string }>;

export const CONTRACT_VERSION: string;
export const compatibility: {
  CONTRACT_VERSION: string;
  snapshotPublicApi(api: unknown, options?: { requireDeep?: (relativePath: string) => unknown }): Record<string, unknown>;
  compareSnapshots(baseline: Record<string, unknown>, current: Record<string, unknown>): { compatible: boolean; breaking: string[]; additions: string[] };
};
export const auth: Record<string, unknown>;

export interface CreateAgentOptions {
  /** Extra provider auth adapters (custom providers). */
  authAdapters?: ProviderAuthAdapter[];
  /** Host callback for validated sign-in URLs (e.g. Electron shell.openExternal). */
  openExternal?: (url: string) => unknown;
  /** Expose full account identifiers in auth status (default: masked). */
  includeAccountIdentifiers?: boolean;
  /** Host-recorded quota holds feed the availability dimension. */
  quotaHold?: (providerId: string) => { reset_at?: string } | null;
}

export interface NativeAgent {
  readonly auth: ProviderAuthManager;
  detectProvider(providerId: string, options?: { refresh?: boolean }): Promise<InstallationView>;
  getProviderVersion(providerId: string, options?: { refresh?: boolean }): ReturnType<ProviderAuthManager['getProviderVersion']>;
  getProviderHealth(providerId: string, options?: { refresh?: boolean; includeUsage?: boolean }): Promise<ProviderHealth>;
  getProviderStates(options?: Parameters<ProviderAuthManager['getProviderStates']>[0]): ReturnType<ProviderAuthManager['getProviderStates']>;
  getAuthMethods(providerId: string): Promise<AuthMethod[]>;
  getAuthStatus(providerId: string, options?: { refresh?: boolean }): Promise<AuthStatusView>;
  refreshAuthStatus(providerId: string): Promise<AuthStatusView>;
  beginLogin(providerId: string, options?: { methodId?: string | null; timeoutMs?: number; openBrowser?: boolean }): LoginHandle;
  cancelLogin(loginIdOrProviderId: string): boolean;
  logout(providerId: string, options?: { scope?: LogoutScope; confirmGlobal?: boolean; credentialId?: string | null }): ReturnType<ProviderAuthManager['logout']>;
  listModels(providerId: string): ReturnType<ProviderAuthManager['listModels']>;
  getUsageStatus(providerId: string): Promise<UsageStatus>;
  getCompatibilityMatrix(): CompatibilityRow[];
  on(event: 'auth', listener: (event: AuthEvent) => void): this;
  on(event: 'event', listener: (event: AgentEvent) => void): this;
}
