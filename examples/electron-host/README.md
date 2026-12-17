# Electron host

Electron is not a dependency of Native Agent Core.

In the Electron main process:

```js
const { app, safeStorage } = require('electron');
const { createAgent, createSafeStorageCredentialStore } = require('@trung8356621/native-agent-core');

const credentials = createSafeStorageCredentialStore({
  appId: 'my-electron-app',
  directory: app.getPath('userData'),
  safeStorage,
});
```

The renderer never receives provider credentials. IPC stays in the host application.
