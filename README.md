# ccb

Run Claude Code with your choice of Claude or Codex models. `ccb` launches `claude` with a private, session-only bridge and a bundled mod. No global configuration changes or background service.

## Install

1. Install Claude Code and Codex CLI. Sign in normally and launch Codex once to populate its model catalog.
2. Download the [latest release](https://github.com/Rajaniraiyn/ccb/releases/latest) for Linux, macOS or Windows and your CPU (`x64` or `arm64`). Check the archive against `SHA256SUMS`.
3. Extract `ccb` (`ccb.exe` on Windows) into a directory on your `PATH`.

```sh
ccb                         # use Claude Code's saved model
ccb --model gpt-6.3-astra   # use a model from your Codex account
ccb --model sonnet
ccb --resume
```

Use `/model` to switch models. Choose **this session only** to avoid changing your saved default. `/usage` keeps Claude's panel and adds a Codex notice. `/ccb` shows the model list, token counts, cache activity, reviewer calls and reported limits. Run `claude` directly for an unwrapped session.

For Codex models, ccb defaults to medium effort when the local Codex catalog lists it. Otherwise the provider chooses the default. An explicit Claude Code effort takes precedence and can be lowered to a supported level. The model picker shows the medium default, and `/ccb` shows the effort used on the last request.

## What crosses the bridge

- **Claude models:** native requests go to Anthropic with Claude's existing credentials. Don't use `ccb` if your organization requires a custom gateway; the launcher sets its own base URL for the child process.
- **Codex models:** the bridge uses your regular Codex login and sends instructions, history, tools and attachments to OpenAI. Switching providers can share earlier messages. Start a fresh session to keep data separate. WebSocket continuation is used for matching history, with HTTP fallback before submission. No automatic account switching or API-key fallback.
- **Auto Mode:** when Claude requests a review of GPT tool calls, ccb uses a separate tool-free request to `codex-auto-review` if the Codex catalog marks it API-supported. Otherwise it uses the selected model. Reviews consume additional usage. A failed review returns unavailable without retrying on another model. Claude Code decides permissions. This adapter does not run the full Codex Guardian system. Check `/ccb` for the reviewer, flagged and unavailable call counts, and separate model and review times for the last reviewed turn.
- **Tools:** Claude Code retains local tool execution and permissions. Image generation asks before sending the prompt and optional size to OpenAI and saves new files under your Codex home's `generated_images/ccb` directory. Image quota applies. Basic hosted web search uses standard Responses and preserves citations when supplied. Search policies the provider cannot honor and Claude-only hosted tools require a Claude model.

## Auto Mode

When Claude Code requests safeguards for Codex tools, ccb asks the installed CLI to resolve its [Auto Mode configuration](https://code.claude.com/docs/en/auto-mode-config#inspect-the-defaults-and-your-effective-config) with `claude auto-mode config`. The resolved environment and rule lists go to OpenAI as reviewer instructions. These can contain organization-specific information. The bridge keeps the rules in memory until the request's rule settings change or the session ends. Each action receives a fresh assessment. Missing or malformed configuration makes the review unavailable. Native Claude requests pass through unchanged.

The bridge supplies [short instructions for applying those rules and returning per-call decisions](src/auto-mode.ts). Anthropic's private server classifier can use different rules. The [Codex reviewer selection](https://github.com/openai/codex/blob/def35dcf1e9d26e96d542cbe87d9db15d088cb6b/codex-rs/ext/guardian-reviewer/src/model.rs) informs which model reviews calls. Claude Code still owns execution and permissions.

When Claude permits parallel tools in Auto Mode, ccb uses standard Responses so independent calls can share one review request. Each call still requires its own verdict. Review evidence keeps the current proposals, user instructions, classifier context and failed actions. Older successful calls, results and assistant text share a limited history budget. If the remaining evidence still exceeds the input limit, the review returns unavailable.

## Context and compaction

Claude Code owns compaction. The launcher enables [gateway hint headers](https://code.claude.com/docs/en/llm-gateway-protocol#gateway-hint-headers) for its child unless already configured. The bridge uses these hints to separate summary requests and disable tools during compaction. With hints disabled it follows the incoming tool choice without guessing from prompt text.

The model ID, summary prompt and effort come from Claude Code's request. For GPT requests, `max_tokens` maps to `max_output_tokens`, which also covers reasoning. In `/ccb`, the last compaction entry shows the trigger, requested and reported models, output limits, usage and stop reason. The bridge never starts a second Codex compaction loop.

Claude Code has one [startup context window for unknown IDs](https://code.claude.com/docs/en/model-config#correct-the-window-for-a-gateway-or-custom-model-id). ccb uses the catalog window of an explicit `--model` or `ANTHROPIC_MODEL`, falling back to the smallest listed window when the selected model is unknown. An existing `CLAUDE_CODE_MAX_CONTEXT_TOKENS` wins. Switching with `/model` leaves that process setting unchanged. Restart with `ccb --resume --model <id>` to match a different window. Claude Code manages threshold settings through `/autocompact`.

This is an unofficial integration. Provider changes may affect compatibility. The bridge ends with the foreground process. `--bare` disables the mod, and an explicit `--settings` takes precedence over the extra picker entries.

## Development

Use the Bun version in `package.json`. No runtime packages are required.

```sh
bun run build
bun test
```

The tests use mock providers. GitHub Actions builds and tests all six platforms natively. Push a version tag such as `0.1.4` to publish the archives and checksums together.
