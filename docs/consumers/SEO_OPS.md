# SEO-OPS Desktop integration

SEO-OPS Desktop is a consumer of Native Agent Core. Product behavior stays in the Desktop repository.

Desktop keeps:

- SEO-OPS MCP client and tool names
- Permission policy for SEO tools
- Session service, prompts, skills, and planning UI
- SQLite, settings, and Electron IPC
- The existing Antigravity profile directory

Desktop uses Native Agent Core for the ACP client, ACP proxy, process discovery, provider status, model config, quota helpers, and embedded inputs. Direct LLM API providers stay in Desktop's own provider infrastructure.

The corresponding Desktop files are thin adapters. Desktop pins the library by Git tag or commit.
