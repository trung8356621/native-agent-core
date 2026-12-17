# Electron integration

The library runs in the Electron main process (or any Node host). The renderer should not import it, so the renderer can stay sandboxed.

```js
const { createSafeStorageCredentialStore } = require('@trung8356621/native-agent-core');
```

The host owns `BrowserWindow`, IPC and `userData`. The library only receives paths and a credential store the host created.

## Secured chat in the main process

For a chat that stays open across turns, create one `SecuredConnection` per provider runtime in the main process and forward its events to the renderer:

1. Create a permission engine (`profile: 'restricted'`) with a JSON rule store under `userData`, so "always" decisions survive restarts.
2. `createSecuredConnection({ security: opencodeProviderSecurity({ resolveBinary }), connect, engine, workspace })`, then `start()` (verification takes a few seconds).
3. Send `approval.required` events that carry `permission` to the renderer; show the operation, the resources and one button per offered scope (`once`, `session`, `persistent`) plus deny and "always deny".
4. Pass the user's choice back over IPC to `resolvePermission(requestKey, { decision, scope })`. Validate the IPC payload in the main process.
5. Show `security` session events (`tool.*` violations) as warnings and treat that turn's output as untrusted.

Requests rejected by provider security, the profile or a mandatory exclusion never reach the renderer, so the dialog cannot authorize them. See [examples/secured-connection](../examples/secured-connection/index.js).
