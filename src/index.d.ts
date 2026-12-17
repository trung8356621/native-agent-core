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
  shutdown(): Promise<void>;
}

export function createAgent(options: CreateAgentOptions): NativeAgent;
export const SESSION_STATES: readonly string[];
export const EVENT_TYPES: readonly string[];
