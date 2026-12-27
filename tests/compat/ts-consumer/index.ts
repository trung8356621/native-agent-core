// Compiled with `tsc --strict --noEmit` against the installed package's declarations (CI and release checks).
// It is never run: it proves that the public types describe the documented usage.
import {
  createAgent, createProviderAuth, mockAuthAdapter, errorInfo, NativeAgentError, parseStructuredOutput,
  resolveProviderPreference, AUTH_EVENTS, ERROR_CODES, CONTRACT_VERSION, RUN_OUTCOMES, BUDGET_LIMITATIONS, classifyOutcome,
  type RunOutcome, type BudgetStatus,
  type AuthEvent, type ProviderHealth, type AuthMethod, type ErrorInfo, type LoginHandle,
} from '@trung8356621/native-agent-core';

async function demo(): Promise<void> {
  const agent = createAgent({ appId: 'ts-consumer', provider: 'mock-acp', openExternal: (url: string) => url.length, authAdapters: [mockAuthAdapter({ home: '/tmp/x' })] });
  agent.on('auth', (e: AuthEvent) => {
    if (e.type === 'auth.device_code_required') console.log(e.userCode?.length, e.verificationUri);
  });
  const methods: AuthMethod[] = await agent.getAuthMethods('mock-provider');
  const handle: LoginHandle = agent.beginLogin('mock-provider', { methodId: methods[0]?.id ?? null, timeoutMs: 60000 });
  const r = await handle.result;
  if (r.outcome === 'authenticated') console.log(r.status.account?.display);
  const health: ProviderHealth = await agent.getProviderHealth('mock-provider', { includeUsage: true });
  const dims: string[] = [health.installation.status, health.authentication.status, health.availability.status, health.security.status];
  console.log(dims, AUTH_EVENTS.length, ERROR_CODES.QUOTA_EXHAUSTED, CONTRACT_VERSION);
  await agent.logout('mock-provider', { scope: 'global', confirmGlobal: true });

  const auth = createProviderAuth({ runtimeDir: '/tmp/rt', adapters: [mockAuthAdapter({ home: '/tmp/y', scenario: 'quota' })] });
  const states = await auth.getProviderStates({ concurrency: 2 });
  try {
    resolveProviderPreference({ request: { providerId: 'mock-provider' }, states });
  } catch (err) {
    const info: ErrorInfo = errorInfo(err);
    if (err instanceof NativeAgentError && info.code === 'quota_exhausted') console.log(info.action);
  }
  const parsed = parseStructuredOutput<{ items: string[] }>('{"items":[]}', { schema: { type: 'object', required: ['items'] } });
  console.log(parsed.value.items.length);
  const session = await agent.createSession({ profile: 'standard' });
  const turn = await session.run({ prompt: 'hello' });
  console.log(turn.status, turn.text);
  const run = await agent.createSession({ profile: 'standard', externalRunId: 'batch-1', budget: { maxTurns: 3, maxToolCalls: 10, maxDurationMs: 60000, maxConsecutiveErrors: 2, maxTokens: 100000 } });
  try {
    const r = await run.run({ prompt: 'hello', externalRunId: 'batch-1-retry' });
    const o: RunOutcome = r.outcome;
    if (o.status === 'budget_exceeded') console.log(o.budget?.limit);
  } catch (err) {
    const o: RunOutcome = classifyOutcome(err);
    console.log(o.status, o.code, RUN_OUTCOMES.includes('timeout'), BUDGET_LIMITATIONS.length);
  }
  const saved = await agent.listSavedSessions();
  const durable = await agent.createSession({ workspace: '/tmp/p', permissionMode: 'read-only', resumePolicy: 'strict', resumeSessionId: 'x' });
  await durable.setPermissionMode('workspace-write');
  const answer = await durable.run({ prompt: 'hello' });
  console.log(saved[0]?.lastTurn?.status, durable.resume.status, answer.finalText ?? answer.text);
  const b: BudgetStatus = run.budgetStatus();
  console.log(b.tokens?.total ?? null, b.exceeded?.limit);
  await agent.shutdown();
}

void demo;
