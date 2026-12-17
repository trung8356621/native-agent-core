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
  [key: string]: unknown;
}

export interface CreateAgentOptions {
  appId: string;
  provider?: string;
  workspace?: string;
  runtimeDir?: string;
  storage?: unknown;
  credentials?: { get(name: string): string | null };
  permissionPolicy?: unknown;
  mcpServers?: unknown[];
  logger?: unknown;
  providers?: unknown[];
  includeBuiltinProviders?: boolean;
  mockAgentPath?: string;
}

export interface AgentSession {
  id: string;
  state: string;
  run(input: { prompt: string; onEvent?: (event: AgentEvent) => void; signal?: AbortSignal; model?: string; timeoutMs?: number }): Promise<{ status: string; text: string; turnId: string }>;
  cancel(): boolean;
  resolvePermission(requestKey: string, allow: boolean): boolean;
  close(): Promise<void>;
}

export interface NativeAgent {
  createSession(input?: { providerId?: string; resumeSessionId?: string | null }): Promise<AgentSession>;
  listProviders(): Promise<unknown[]>;
  registerProvider(provider: unknown): unknown;
  /**
   * Prove that sessions of a provider run without tools of their own (for skill porting). Never throws;
   * callers must fail closed when `verified` is false.
   */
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
// Skill Engine (0.2.0, optional). Nothing below is used by createAgent().
// ---------------------------------------------------------------------------

export type SkillErrorCode =
  | 'SOURCE_INVALID' | 'SOURCE_NOT_FOUND' | 'SOURCE_TOO_LARGE' | 'SOURCE_TOO_MANY_FILES'
  | 'NETWORK_ERROR' | 'RATE_LIMITED' | 'AUTH_REQUIRED' | 'TIMEOUT' | 'REDIRECT_BLOCKED' | 'PATH_UNSAFE'
  | 'SKILL_NOT_FOUND' | 'PROVIDER_REQUIRED' | 'INVALID_MODEL_OUTPUT' | 'VALIDATION_FAILED'
  | 'CAPABILITY_INVALID' | 'PERMISSION_ESCALATION' | 'PORTING_AGENT_NOT_ISOLATED' | 'ISOLATION_BREACH' | 'CANCELLED'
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
  schema_version: '1.0';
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
  list(): Promise<Array<{ skill_id: string; name: string; active_version: string | null; previous_versions: string[]; candidates: string[]; source: { kind: string; repository: string | null; ref: string | null; commit_sha: string | null; path: string } | null; update: { status: string; latest_commit: string | null; checked_at: string } | null }>>;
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
  NATIVE_SKILL_SCHEMA_VERSION: '1.0';
  NATIVE_SKILL_JSON_SCHEMA: Record<string, unknown>;
  PORTING_TEMPLATE_VERSION: string;
  SKILL_ENGINE_VERSION: string;
  DEFAULT_IMPORT_LIMITS: Required<ImportLimits>;
};
