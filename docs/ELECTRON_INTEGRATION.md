# Electron integration

Core chạy trong main process hoặc một Node host. Renderer không import core nếu cần giữ sandbox.

```js
const { createSafeStorageCredentialStore } = require('@trung8356621/native-agent-core');
```

Host chịu trách nhiệm `BrowserWindow`, IPC và `userData`. Core chỉ nhận path và credential store đã tạo.
