# Providers

## opencode

ACP qua `opencode acp`. Auth tùy chọn. Mặc định free-only. Không tự chuyển sang model trả phí.

## openai-codex

ACP qua `@agentclientprotocol/codex-acp`. Chỉ ChatGPT. API key bị xóa khỏi environment.

## google-antigravity

ACP qua `agy acp`. Environment riêng, không dùng thư mục cá nhân `~/.gemini`. Security gate giữ nguyên.

## anthropic-claude-code

`policy_blocked`. Chỉ discovery trên PATH. Không start.

## mock-acp

Chỉ khi consumer truyền `mockAgentPath`.

Không có provider gọi trực tiếp LLM API: tích hợp đó thuộc hạ tầng provider của ứng dụng host. Xem [MIGRATION_RESPONSES_PROVIDER.md](MIGRATION_RESPONSES_PROVIDER.md).

Model list không hard-code. Lấy từ provider `configOptions` khi session được tạo.
