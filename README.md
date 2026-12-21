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
- **Auto Mode:** when Claude requests safeguards on GPT tool calls, a separate tool-free request to the selected model reviews the proposed actions. This consumes additional usage. It isn't Anthropic's classifier or Codex Guardian. Failed reviews do not grant approval.
- **Tools:** Claude Code retains local tool execution and permissions. Image generation asks before sending the prompt and optional size to OpenAI and saves new files under your Codex home's `generated_images/ccb` directory. Image quota applies. Basic hosted web search supports citations; unsupported restrictions aren't dropped.

This is an unofficial integration. Provider changes may affect compatibility. The bridge ends with the foreground process. `--bare` disables the mod, and an explicit `--settings` takes precedence over the extra picker entries.

## Development

Use the Bun version in `package.json`. No runtime packages are required.

```sh
bun run build
bun test
```

The tests use mock providers. GitHub Actions builds and tests all six platforms natively. Push a version tag such as `0.1.1` to publish the archives and checksums together.
