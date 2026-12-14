# copilot-proxy

Expose your GitHub Copilot subscription as **OpenAI-**, **Anthropic-**, and **Gemini-compatible** HTTP endpoints, so any tool that speaks those APIs — Claude Code, Codex CLI, Gemini CLI, Antigravity CLI, custom scripts — can route through Copilot.

Runs on Node.js ≥ 20 (or [Bun](https://bun.sh/) in development).

## Features

- **OpenAI-compatible**: `POST /v1/chat/completions`, `/chat/completions`, `/v1/responses` (streaming + non-streaming), plus `GET /v1/models`
- **Anthropic-compatible**: `POST /v1/messages`, `/v1/messages/count_tokens` (streaming + non-streaming)
- **Gemini-compatible**: `POST /v1beta/models/{model}:generateContent` / `:streamGenerateContent` / `:countTokens`, plus `GET /v1beta/models` for CLI preflight
- **Format translation**: Anthropic ↔ OpenAI, Gemini ↔ OpenAI, and Responses ↔ Chat Completions for models that don't support `/v1/responses` natively (e.g. Claude via Copilot)
- **Run Claude Code on a GPT model** — `config claude` lists Claude *and* GPT models; pick `gpt-6-astra` and Claude Code drives it end to end, tool calls included. The proxy translates the full Anthropic tool-use protocol to and from whichever upstream API the model actually serves (`/responses` for current GPT models, `/chat/completions` otherwise)
- **Web search fallback** via Tavily or WebIQ — Anthropic's `web_search` is a server-side tool no Copilot model implements, so the proxy runs the query itself and injects synthetic `server_tool_use` / `web_search_tool_result` blocks. Works on Claude *and* GPT models (Anthropic `/v1/messages` only — i.e. Claude Code)
- **Reasoning effort control** — set one target effort (`low`…`max`) for all thinking requests; the proxy clamps it to the nearest level each model supports. Tunable live via CLI or the web portal, no restart
- **Web config portal** — a browser UI at `http://127.0.0.1:8989/` for usage/cost, request logs, reasoning effort, web search, model mappings, client setup, and a whole-file `config.yaml` editor; edits hot-reload without a restart
- **Vision passthrough** — image inputs are forwarded to vision-capable Copilot models
- **GitHub Device Flow OAuth** — one-time login, tokens persisted locally
- **Auto-refreshing Copilot token** — the short-lived upstream token is refreshed in the background; only the long-lived GitHub login ever needs your attention
- **Model aliasing** — configurable `exact` / `prefix` tables map incoming names to Copilot IDs (e.g. `claude-opus-4-6` → `claude-opus-4.6`), shipping with sensible defaults that resolve to each family's strongest model
- **5-category token tracking** — every request logged with input / cache-creation / cache-read / output / reasoning tokens, duration, status
- **One-shot client configuration** for Claude Code, Codex, Gemini CLI, and Antigravity CLI
- **systemd user service** — install/uninstall as a background service on Linux/WSL

## Getting started

> **Use this from inside WSL.** Install the package in your WSL distro, log in once, then install it as a background service. The proxy listens on `127.0.0.1:8989` and serves **both WSL and Windows** clients on that port — there is no Windows-side install needed.

### 1. Open a WSL shell

```bash
wsl                 # or launch your distro from the Start menu
```

Make sure Node.js ≥ 20 is available inside WSL (`node -v`).

### 2. Install the package

```bash
npm install -g @ascdong/copilot-proxy
```

### 3. Sign in to GitHub

```bash
copilot-proxy login
```

A device-flow code is printed; open the URL in your browser and confirm. Tokens are persisted under `~/.copilot-proxy/`.

For Microsoft's GHE.com tenant, use:

```bash
copilot-proxy login --msft-ghe-endpoint
```

### 4. Install as a background service

```bash
copilot-proxy service install
```

This registers a **user-level systemd unit** that starts the proxy on login and restarts it on failure. The unit launches the proxy via `npx -y @ascdong/copilot-proxy@latest`, so every start pulls the newest published release — no reinstall needed to pick up an update, and no prior global install required. The tradeoff: start-up does a registry round trip, and if the npm registry is unreachable the service will not start. Verify it's up:

```bash
systemctl --user status copilot-proxy
curl http://127.0.0.1:8989/v1/models   # should return JSON
```

From here, any OpenAI / Anthropic / Gemini client — running in WSL **or** in Windows — can point at `http://127.0.0.1:8989`. Any API key will do; the proxy uses your Copilot session, not the client-provided key.

### 5. (Optional) wire up a client CLI

```bash
copilot-proxy config claude    # writes ~/.claude/settings.json (+ Windows path under WSL)
copilot-proxy config codex     # writes ~/.codex/config.toml
copilot-proxy config gemini    # writes ~/.gemini/.env + ~/.gemini/settings.json
```

Each picks that client's strongest model by default (Claude → Opus 5, Codex → GPT-6 Astra, Gemini → Gemini 3.1 Pro); you can choose another interactively or on the portal's **Client Setup** page. Existing settings are **merged**, not overwritten.

Codex must be installed for the target client. Windows discovery supports the PowerShell installer (`codex.exe`) and npm (`codex.cmd`); from WSL it also checks the registered Windows PATH and standalone installation directory when the inherited PATH is stale.

`config codex` configures all available GPT models with their full context windows advertised by Copilot and model-specific, prompt-safe auto-compaction limits, including GPT models not yet bundled with Codex. Models supporting 1M or 1.05M tokens use that full window; models with smaller limits keep their actual maximum rather than being forced to 1M. Each target uses its own Codex installation's bundled metadata so WSL and Windows clients can run different versions. The generated `copilot-proxy-models.json` is referenced through `model_catalog_json`, so switching models uses each model's own limits. If a target's catalog cannot be generated, the existing configuration is preserved. Restart Codex after saving active tasks to load the updated catalog; clients using a shared daemon may also need that daemon restarted. The configuration command does not restart Codex automatically.

`config claude` offers **GPT models alongside Claude ones** — select e.g. `gpt-6-astra[1m]` and Claude Code runs on it, with tool calls, multi-turn sessions, and web search all working. The one thing you lose is the thinking display: Copilot does not emit reasoning content for GPT models, so the model still reasons (and reasoning tokens are still billed and logged) but Claude Code has nothing to render.

### Antigravity CLI

Configure `agy` from WSL, Linux, macOS, or Windows.

```bash
copilot-proxy config antigravity
```

Setup lists the running proxy's Gemini models that `agy` supports and saves the chosen model with the highest shared effort. Press Enter to select **Gemini 4 Neon (XHigh)** when available. This adds the `gemini-4-neon-1m` custom model with a 1,048,576-token window. The printed commands set auto-compaction to 800,000 tokens and define an `agy` shortcut that selects the custom model at XHigh and uses `--dangerously-skip-permissions` to approve tool permissions automatically. The auto-compaction override applies to the whole `agy` session, including after switching models with `/model`.

Setup merges `~/.gemini/antigravity-cli/settings.json` for the selected client. On Windows this path is under `%USERPROFILE%`. When WSL detects a Windows home, you can configure WSL, Windows, or both. With `--output <path>`, setup writes the settings to the specified file and prints the shell setup instructions.

Run the printed commands in Bash, Zsh, or Windows PowerShell, then run `agy` in the same terminal. The proxy URL comes from the address and port in `config.yaml`.

The one-session launcher also defaults to Neon (XHigh).

```bash
copilot-proxy antigravity
copilot-proxy antigravity -- -p "Reply with exactly OK"
```

Use `--model <id>` to select another Gemini model available through Copilot. Use `--base-url http://127.0.0.1:8080` if you started the proxy on a different port.

### Service management

```bash
copilot-proxy service reinstall   # apply package updates
copilot-proxy service uninstall
journalctl --user -u copilot-proxy -f
```

---

## Configuration options

Optional YAML at `~/.copilot-proxy/config.yaml` (auto-generated on first run). Defaults are fine for most users; override `port`, reasoning `effort`, model mappings, or web search as needed. Environment variable `GITHUB_TOKEN` can be used in place of the interactive login.

The file is fully documented inline and can be edited by hand, but most settings are also exposed in the **web config portal** (`http://127.0.0.1:8989/`) — including a whole-file editor (the **Config File** button) that validates and hot-reloads on save. The upstream Copilot host is detected automatically from your account (individual / business / enterprise), so there's nothing to configure for that.

### Model mappings

Incoming model names are translated to Copilot model IDs via two tables in `config.yaml` — `exact` (full-name match) and `prefix` (startsWith match, longest prefix wins). Exact matches take precedence over prefixes. Sensible defaults ship in the generated file (e.g. `opus` → `claude-opus-4.8`, `claude-opus-4-8` → `claude-opus-4.8`, the `[1m]` Claude Code marker is stripped before matching), and you can edit or extend them in the file or on the portal's **Model Mapping** page (saves hot-reload, no restart).

### Web search fallback (Claude Code only)

Anthropic's `web_search` is a *server-side* tool — no Copilot model implements it. The proxy fills the gap: it runs the query through a search provider itself and synthesizes `server_tool_use` / `web_search_tool_result` blocks, so the client still gets a normal Anthropic-shaped response.

On non-Claude models (GPT, Gemini) the search runs up front, because those models can never satisfy the tool; the tool is also stripped before translation so it never reaches the model as a parameterless function. On Claude models the proxy forwards `web_search` as-is and only steps in if the upstream rejects it.

> **This only applies to the Anthropic `/v1/messages` endpoint** — in practice, **Claude Code**. The OpenAI and Gemini endpoints do not have an equivalent `web_search` tool, so this fallback never triggers for Codex or Gemini CLI.

Configure it with the `web-search` command — no need to hand-edit the config file:

```bash
copilot-proxy web-search use tavily tvly-...     # set Tavily key, switch provider, enable
copilot-proxy web-search use webiq <key>         # set WebIQ key, switch provider, enable
copilot-proxy web-search use tavily              # switch to a provider with a saved key (no re-entry)
copilot-proxy web-search on                      # enable (current provider)
copilot-proxy web-search off                     # disable
copilot-proxy web-search status                  # show current settings (key masked)
```

Setting a provider key automatically enables web search and switches to that provider. Keys are saved in `~/.copilot-proxy/config.yaml`, so switching providers later doesn't require re-entering them. **Restart the proxy after any change** for it to take effect.

Supported providers:

| Provider | Key from |
| --- | --- |
| [Tavily](https://tavily.com) | `tvly-...` API key |
| WebIQ (`api.microsoft.ai`) | Microsoft AI API key |

With web search disabled (the default) or no key set, `web_search` requests are passed through unchanged.

### Reasoning effort

Reasoning-capable models accept an **effort** that controls how hard the model thinks. The proxy holds a single global target and applies it, **clamped to the nearest effort the selected model actually supports** (e.g. `xhigh` becomes `max` on a model whose ladder is `low/medium/high/max`).

```bash
copilot-proxy effort high        # set target effort (low | medium | high | xhigh | max)
copilot-proxy effort max
copilot-proxy effort status      # show the config-file value AND the running value
```

Default is `xhigh`. Setting it via the CLI **applies instantly to the running proxy** (the command calls the proxy's API, which hot-reloads its in-memory value and persists to `config.yaml`) — no restart needed. The same control is available on the web portal's **Reasoning** page. If the proxy isn't running, the CLI just writes `config.yaml` and the value is picked up on next start.

> **Scope**: effort is injected for models that advertise a `reasoning_effort` capability on:
> - the Anthropic `/v1/messages` path for thinking requests (Claude Code), and
> - the OpenAI `/v1/responses` path when the request already carries a `reasoning` object **and the selected Copilot model supports the Responses API** (for example Codex / GPT-6 Astra).
>
> Models without that capability (e.g. Claude 4.5 / Haiku), requests with no thinking/reasoning section, and `/v1/responses` requests that must fall back to `/chat/completions` are left unchanged. On the direct `/v1/responses` path, a caller-provided `reasoning.effort` is preserved (and clamped if needed); otherwise the proxy's configured effort is used as the default. The effort actually sent is recorded in the request logs (`copilot-proxy logs`).

Gemini generation requests can set `generationConfig.thinkingConfig.thinkingLevel`. The proxy forwards the requested effort, clamped to the model's supported levels, and records the effort in the request log.

---

## CLI reference

```
copilot-proxy <command> [options]

Commands:
  start [-p <port>] [-H <host>]        start the proxy server (foreground)
  login [--msft-ghe-endpoint]          sign in via GitHub or msft.ghe.com
  config <claude|codex|gemini|antigravity>
                                       configure a client tool
         [-o <path>]                   override the settings output path
  antigravity [--base-url <url>] [--model <id>] [-- <agy args>]
                                       launch agy with Gemini 4 Neon by default
  usage [-m <YYYY-MM>]                 show token usage statistics
  logs  [-l <n>] [-e] [--model <m>]    show recent request logs
        [-d <YYYY-MM-DD>]
  web-search use <tavily|webiq> [key]  configure web search fallback (Claude Code only)
            | on | off | status
  effort <low|medium|high|xhigh|max>   set reasoning effort for supported requests
         | status                       (applies live, no restart)
  service <install|uninstall|reinstall>
                                       manage the systemd user service (Linux/WSL)
```

Run `copilot-proxy --help` for the full listing with examples.

### `logs` — inspect requests

```
[13:34:22] 200  claude-opus-4.7          /v1/messages         xhigh       1 in     12 cc     84 cr    938 out     0 r  21.2s
 │         │    │                        │                    │           │         │         │         │         └─ reasoning tokens
 │         │    │                        │                    │           │         │         │         └─ output tokens
 │         │    │                        │                    │           │         │         └─ cache read tokens
 │         │    │                        │                    │           │         └─ cache creation tokens
 │         │    │                        │                    │           └─ fresh input tokens
 │         │    │                        │                    └─ reasoning effort sent upstream (blank when the model supports none)
 │         │    │                        └─ endpoint
 │         │    └─ model (translated name when aliased)
 │         └─ HTTP status
 └─ request time
```

Request logs live at `~/.copilot-proxy/logs/requests/YYYY-MM-DD.jsonl` (180-day retention by default; cleanup runs on server startup).

## License

MIT
