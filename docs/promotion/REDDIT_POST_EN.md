# Reddit post draft

**Title:** Native Agent Core: a Node.js runtime extracted from a desktop agent app

I separated the native-agent runtime from a desktop SEO automation app and published the library.

The part worth reusing was not the SEO workflow. It was the repeated infrastructure:

- start an ACP provider process
- stream and cancel a session
- register MCP servers from the host
- deny tools that are not on an allowlist
- keep workspace and credentials scoped to one app id

Native Agent Core is a CommonJS library for Node.js 20+. The mock examples run without an API key.

https://github.com/trung8356621/native-agent-core

Limits: early `0.1.x`, not a hosted service, and not an official provider SDK. Claude Code stays policy-blocked in this library.
