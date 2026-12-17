# LinkedIn post draft

I extracted a reusable Node.js runtime from a desktop SEO automation app and published it as Native Agent Core.

The practical problem was duplication. Native agent CLIs each need process startup, session streaming, cancellation, MCP registration, and a permission decision. Keeping that glue inside one product makes the next Node.js or Electron app copy the same code.

Native Agent Core keeps the runtime generic:

- ACP session orchestration
- Provider capability checks
- Consumer-supplied MCP servers
- Default-deny permissions
- Workspace and credential isolation

The host application still owns prompts, product tools, and UI.

Repository: https://github.com/trung8356621/native-agent-core

This is an early `0.1.x` library. It is not a hosted agent service, and it is not an official integration with any model provider.
