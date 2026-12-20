# Pi backend for Parley

This single-user adapter embeds Pi 1.10.0 with the Node SDK. Use Node 22.19 or newer with the dependencies in this directory installed.

**Treat access to the chat as shell access.** Pi can read, edit and write files and run commands. All chats share the same working directory and OS account. The workspace sets the starting directory. It does not confine tools, prevent access to other files or hide environment secrets from commands. Use a dedicated low-privilege account or container and a trusted workspace and model configuration. Keep the proxy private and access-controlled.

## Run with Parley

From the repository root, set these values in the gitignored root `.env` or export them in the shell. Replace both placeholders with independent secrets.

```dotenv
PARLEY_PLATFORM_URL=http://127.0.0.1:4001
PARLEY_AGENT_CMD=node backends/pi/src/server.mjs
PARLEY_PLATFORM_TOKEN=replace-with-a-long-random-token
PI_PROVIDER=anthropic
PI_MODEL=claude-sonnet-4-6
ANTHROPIC_API_KEY=replace-with-provider-key
```

Run `npm start` at the root. The launcher loads the environment and starts both processes. Open the proxy URL it prints. For a separate agent process, export the same environment, run `node backends/pi/src/server.mjs` and set `PARLEY_AGENT_CMD=` for the proxy. The standalone entry point reads the process environment only.

| Variable | Meaning |
| --- | --- |
| `PARLEY_PLATFORM_TOKEN` | Required shared bearer token, checked on every route including health and events. |
| `AGENT_PORT` | Defaults to 4001 on 127.0.0.1. Match the port in the upstream URL. |
| `PI_PROVIDER`, `PI_MODEL` | Required Pi provider and exact model ID. For OpenRouter use `openrouter`, the full vendor/model ID and `OPENROUTER_API_KEY`. See [Pi providers](node_modules/@earendil-works/pi-coding-agent/docs/providers.md) for key names. |
| `PARLEY_PI_HOME` | Defaults to `~/.parley-pi`. Holds Pi JSONL files in `sessions/` and agent configuration in `agent/`. |
| `PI_WORKSPACE` | Defaults to `workspace/` inside that home. Missing directories are created. Root and the process working directory are rejected even through symlinks. Use absolute paths for predictable results. |
| `PI_MODELS_PATH` | Optional path to Pi [models.json](node_modules/@earendil-works/pi-coding-agent/docs/models-configuration.md), defaulting to `agent/models.json` under the data home. Use environment references for keys. |

## Behavior and limits

- Text responses stream as SSE or return as JSON. Tool calls and text results appear live and in history. Array input combines user and system text as in the stub. Attachments return HTTP 400. Per-turn instructions and `store` overrides are ignored.
- Each conversation resumes its Pi session. A previous response ID continues the corresponding conversation at its current tip. Concurrent changes to a busy chat return 409. Run one adapter per data home.
- The drawer supports list, paginated history, item lookup, rename and delete. Deleting removes the session file, including its response links. Files created by commands in the shared workspace remain.
- Health reports adapter liveness. The events stream sends retry and keepalive frames only. There are no background notifications, separate long-term memory, scheduled jobs, messaging platforms or integration management.
- Run `node --test backends/pi/test/` from the repository root. No provider credentials are needed.
