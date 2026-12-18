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

## Provider sign-in screen

Run `createProviderAuth()` (or the agent's auth methods) in the main process and expose a small, validated IPC
surface to the renderer:

```js
// main process
const auth = createProviderAuth({
  runtimeDir: path.join(app.getPath('userData'), 'runtime'),
  adapters: buildBuiltinAuthAdapters({ settings: () => settings, runtimeDir }),
  openExternal: (url) => shell.openExternal(url),       // receives validated provider URLs only
});
auth.on('auth', (event) => win.webContents.send('provider-auth', event));
ipcMain.handle('auth:states', () => auth.getProviderStates());
ipcMain.handle('auth:methods', (_e, id) => auth.getAuthMethods(checkId(id)));
ipcMain.handle('auth:begin', (_e, id, methodId) => { const h = auth.beginLogin(checkId(id), { methodId }); h.result.catch(() => {}); return { loginId: h.id }; });
ipcMain.handle('auth:cancel', (_e, loginId) => auth.cancelLogin(checkLoginId(loginId)));
ipcMain.handle('auth:logout', (_e, id, o) => auth.logout(checkId(id), { scope: o.scope === 'global' ? 'global' : 'application', confirmGlobal: o.confirmGlobal === true }));
app.on('before-quit', () => auth.shutdown());
```

Renderer guidelines:

- One card per provider with the four dimensions as separate badges; actions only for capabilities the
  adapter reports (`capabilities`, `getAuthMethods()`).
- A modal for method choice, then a waiting view: "reopen browser" for browser flows, the code plus "copy" and
  "open verification page" for device codes, a cancel button, and retry after failure.
- Never send URLs from the renderer to `openExternal`; keep the last validated URL per `loginId` in the main
  process.
- A logout dialog that separates "disconnect this application" from "sign out of the CLI on this computer"
  (confirmation checkbox) and points to the provider's site for revocation.
- Startup: call `getProviderStates()` once; never start sign-in, open a browser or read quota automatically.
