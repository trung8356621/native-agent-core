# Third-party notices

Native Agent Core is licensed under the MIT License. See `LICENSE`.

Runtime dependencies are installed separately and keep their own licenses:

| Package | License | Project |
|---|---|---|
| `@agentclientprotocol/sdk` | Apache-2.0 | https://github.com/agentclientprotocol/typescript-sdk |
| `@agentclientprotocol/codex-acp` | Apache-2.0 | https://www.npmjs.com/package/@agentclientprotocol/codex-acp |

`@agentclientprotocol/codex-acp` depends on `@openai/codex` (Apache-2.0) and other packages declared by that dependency. Those packages are not vendored in this repository.

Apache-2.0 license text for the installed copies is available in:

- `node_modules/@agentclientprotocol/sdk/LICENSE`
- `node_modules/@agentclientprotocol/codex-acp/LICENSE`

This notice does not grant rights to third-party provider CLIs, model services, or consumer applications.
