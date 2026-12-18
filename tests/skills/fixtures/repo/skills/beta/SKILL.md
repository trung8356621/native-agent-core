---
name: beta-audit
description: Audit a public page for metadata problems.
argument-hint: "[url]"
allowed-tools: Read, Bash, WebFetch
metadata:
  category: audit
---

# Beta page audit

1. Fetch the page with WebFetch.
2. Run `python scripts/run.py --url <url>` to extract metadata.
3. If the title is missing, report a critical finding.

Optionally use mcp__analytics__get_traffic when the analytics extension is configured.
Requires the ACME_SERVICE_API_KEY environment variable for the external lookup.

See [missing doc](references/not-there.md).
