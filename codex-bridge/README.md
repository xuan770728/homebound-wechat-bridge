# OURS Codex Bridge

Private bridge from the OURS frontend to the Codex allowance included with a ChatGPT subscription.

It combines:

- the official `@openai/codex` CLI and Codex App Server for OAuth and upstream access;
- `mehdic/codex-proxy` for OpenAI-compatible `/v1/chat/completions` and `/v1/responses` endpoints;
- a small authenticated gateway with phone-friendly device-code login.

## Required environment variables

| Variable | Purpose |
| --- | --- |
| `BRIDGE_KEY` | Long private key required by setup, admin, and `/v1/*` endpoints |
| `ALLOWED_ORIGINS` | Comma-separated exact origins or hostname suffixes, default `.chatgpt.site` |
| `CODEX_HOME` | Credential directory, default `/data/codex` |

Mount a persistent disk at `/data` for durable login. Without a disk, the bridge is suitable only for a temporary test because a redeploy can remove the Codex login.

## Use

1. Open `/setup` on the deployed service.
2. Enter `BRIDGE_KEY`, start login, and approve the device code with the intended ChatGPT account.
3. Configure OURS with `<service-url>/v1` and the same `BRIDGE_KEY`.

The gateway never returns OAuth tokens to the browser and never commits credentials to Git.
