# Providers

## opencode

ACP qua `opencode acp`. Auth tùy chọn. Mặc định free-only. Không tự chuyển sang model trả phí.

## openai-codex

ACP qua `@agentclientprotocol/codex-acp`. Chỉ ChatGPT. API key bị xóa khỏi environment.

## google-antigravity

ACP qua `agy acp`. Environment riêng, không dùng thư mục cá nhân `~/.gemini`. Security gate giữ nguyên.

## fosta

Responses API. Không MCP, không tool, không shell. Cần key.

## anthropic-claude-code

`policy_blocked`. Chỉ discovery trên PATH. Không start.

## mock-acp

Chỉ khi consumer truyền `mockAgentPath`.

Model list không hard-code. Lấy từ provider `configOptions` khi session được tạo.
