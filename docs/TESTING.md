# Testing

```bash
npm test
npm run lint
```

Fake ACP: `tests/fixtures/fake-acp-agent.js`.

Không E2E provider thật. Không production API.

Desktop regression chạy riêng trong `desktop-agent` bằng `npm test`. Không `npm start`.

## Skill Engine

`npm test` chạy cả `tests/skills/*.test.js`. GitHub được giả lập bằng fake `fetch` (`tests/skills/helpers.js`), fixture repo tổng hợp trong `tests/skills/fixtures/repo`. Porting dùng mock agent cố định và fake ACP agent (`PORT_REQUEST_JSON`). Test không gọi mạng thật và không gọi provider thật.

Chạy riêng: `node --test tests/skills/*.test.js`. Examples: `node examples/skill-import/index.js` (thêm `owner/repo` để đọc GitHub thật, chỉ đọc).
