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

The Skill Engine added in 0.2.0 has no new runtime dependency.

The sample skills in `examples/shared/sample-skills` were written for this project and are MIT-licensed (see the `LICENSE` file in that folder). Test fixtures under `tests/skills/fixtures` are synthetic.

Skills that a host imports at runtime are not part of this package. They keep their own licenses and authors, which the Skill Engine records with each import and shows in previews. Hosts are responsible for complying with those licenses.

This notice does not grant rights to third-party provider CLIs, model services, or consumer applications.
