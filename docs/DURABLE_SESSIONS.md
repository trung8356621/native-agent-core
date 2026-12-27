# Durable sessions, approvals and permission modes (0.3.0)

API contract for hosts that keep native agent sessions open for a user: strict resume, one folder per session,
complete approval requests, named permission modes and a separate final answer. Everything here applies to the
`standard` profile and is additive. Secured profiles are unchanged.

```js
const { createAgent, createJsonFileSessionStore } = require('@trung8356621/native-agent-core');

const agent = createAgent({
  appId: 'my-app', provider: 'openai-codex', workspace, runtimeDir,
  permissionPolicy: { mode: 'delegate' },            // ask the host; the default rejects without asking
  resumePolicy: 'strict',
  sessionStore: createJsonFileSessionStore(path.join(userData, 'sessions.json')),
  personalSkills: 'disabled',
});
const session = await agent.createSession({ workspace: 'D:\\projects\\a', permissionMode: 'read-only' });
const result = await session.run({ prompt, onEvent });
console.log(result.finalText);

// after an application restart
const [saved] = await agent.listSavedSessions();
const again = await agent.restoreSession(saved.id);
```

## Resume

| `resumePolicy` | The provider cannot reopen `resumeSessionId` |
|---|---|
| `strict` | `createSession` rejects with `resume_failed`. No provider session is created and no session stays registered. |
| `fallback` (default, as in 0.2.0) | A new provider session is opened. `session.resume` is `{ requested: true, status: 'replaced', reason }` and `session.resume_failed` is published. |

- `session.resume.status` is `new`, `resumed` or `replaced`. `session.ready` carries the same value.
- `auth_required` and `offline` are thrown under both policies.
- With `strict`, a provider session that is already open is refused with `busy`.
- A runtime may restore the permissions a session had before. When a session is resumed without `permissionMode`,
  Core sets the provider's default mode (`read-only` for Codex).

## Saved sessions

Set `sessionStore` to enable them. A record holds ids, provider, workspace, permission mode, times and the state of
the last turn. It never holds prompts, answers, tool input or credentials.

| Method | Behavior |
|---|---|
| `listSavedSessions()` | Records of this `appId`, newest first, with `open`. |
| `restoreSession(id)` | Same `session.id`, provider, workspace and mode. Always strict. A failure keeps the record. |
| `forgetSession(id)` | Deletes the record of a closed session. The provider's own history is not touched. |

- `close()` and `shutdown()` keep the record.
- The start of a turn is saved before the prompt is sent. After a crash, `lastTurn.status` is `interrupted`; the turn
  may have changed files. Core never repeats it.
- `resume_failed` has `details.neverPrompted`. Some runtimes save a session only at its first prompt.
- `createJsonFileSessionStore(file)` replaces the file atomically and is meant for **one process**. A damaged file
  throws `storage_error` and is never overwritten. If a record cannot be saved at the end of a turn, the result is still
  returned and `session.save_failed` is published.

## Workspace

`createSession({ workspace })` sets the folder of a `standard` session. It must be an existing absolute directory
(`invalid_config`, `workspace_unavailable`); Core never creates it. Without it, the agent's `workspace` is used.
Until 0.2.0 this option was ignored in the `standard` profile. Sessions with different folders can run in parallel in
one runtime.

A workspace is a working directory, not a boundary. What a runtime can reach outside it depends on the runtime.

## Permission modes

| Mode | Codex |
|---|---|
| `read-only` | Asks before edits, commands that need more access, and network access. |
| `workspace-write` | May edit and run commands inside the workspace **without asking**; asks for anything beyond it. |

- Core sets the mode, reads it back, and repeats this before every turn. If the runtime does not offer or confirm the
  mode, the call fails with `permission_mode_unavailable`; it never continues in another mode.
- If the runtime leaves the mode during a turn, `session.permission_mode_changed` is published and the turn is cancelled.
- `session.setPermissionMode(mode)` works between turns only (`busy` otherwise).
- Codex modes that approve their own requests (`agent`) or remove the sandbox (`agent-full-access`) are not available.
- `describePermissionModes(providerId)` lists modes and limitations. `osIsolation` is always `false`.
- On Windows without a Codex sandbox (seen with Codex 0.180.0 and a private profile), Codex asks before edits in
  `workspace-write` too. Do not rely on either behavior.
- A mode does not replace `permissionPolicy`. With the default policy every request is still rejected.

## Approval requests

A `permission.request` event (`event.type === 'approval.required'`) carries `approval`, answered with
`session.resolvePermission(requestKey, allow)`:

| Field | Meaning |
|---|---|
| `kind`, `title`, `name` | As reported by the runtime. |
| `command`, `cwd`, `rawInput` | Exactly as reported. Core does not parse or judge a command. |
| `locations` | Reported paths. |
| `changes[]` | `{ path, operation: 'add' \| 'update' \| 'delete', oldText, newText, truncated }`; whole files or hunks. |
| `changesStatus` | `complete`, `partial`, `missing` (a file change without a diff) or `unknown` (no diff is expected; a command may still change files). |
| `truncated`, `redactedKeys` | Text above the limits was cut (1,000,000 characters per side, 4,000,000 per request); credential-like keys were left out. |
| `complete` | `false` when anything was cut, left out or missing. **`true` does not mean safe.** |

- Runtimes announce a file change with its diff and then ask with paths only. Core joins both by `toolCallId`.
- Show the content as text, never as markup. Offer a "changes not shown" warning when `complete` is `false`.
- A turn waits for as long as the user takes, up to `timeoutMs`; pass a `timeoutMs` that leaves time to decide.
- Rejecting a request can end the turn: Codex reports the turn as `cancelled`. Send a new prompt to continue.

`tool.completed` carries the same `changes[]` (and `changesTruncated`) when the runtime reports a diff, so edits made
without asking in `workspace-write` can be shown too.

## Final answer

`run()` results and `message.completed` keep `text` (all messages joined) and add:

| Field | Meaning |
|---|---|
| `finalText` | The last message of a completed turn; `null` if the turn did not complete or ended with a tool call. |
| `finalSource` | `last_message` (the runtime numbers messages), `after_last_tool`, or `undivided` (one block that may contain commentary). |
| `finalComplete` | `false` when the runtime stopped early, for example at a token limit. |
| `messages[]` (result only) | `{ id, text, role: 'final' \| 'intermediate' }`. |

## Personal skills

`createAgent({ personalSkills: 'disabled' })` hides the skills in the user's own folders. For Codex, Core lists the
skills, disables each one for this runtime only, lists them again, and refuses to start (`isolation_unavailable`) if
one is still enabled. Plugins of the signed-in account, which bring their own skills, are turned off too. The user's files and `~/.codex` are not changed. Other providers have no verified way and refuse.

This is not isolation. Codex still scans the folder, and a skill installed after the runtime started is active until
the next start. Repository and built-in skills stay active. **Connectors of the
signed-in account (Google Drive, GitHub, …) are not skills and stay available to Codex.** See `describePersonalSkills(providerId)`.

## Errors

New codes: `resume_failed`, `session_not_found`, `workspace_unavailable`, `permission_mode_unavailable`,
`storage_error`, `isolation_unavailable`.
