# FunMCP

**Many MCP servers, two tools.** For people whose coding agent has more tools than it can sensibly use: FunMCP sits in front of your MCP servers, and the agent gets back only what it asked for.

<picture>
  <source media="(prefers-color-scheme: dark)" srcset="assets/tools-dark.svg">
  <img src="assets/tools-light.svg" width="100%" alt="Each square is one tool: 347 tools across six MCP servers without FunMCP, two with it, search and execute.">
</picture>

<sub>One square is one tool, counted on a real setup with six MCP servers.</sub>

## Install

**oh-my-pi**

```sh
omp plugin install https://github.com/techiedesu/FunMCP/releases/download/v0.4.0/funmcp.tgz
```

Then run `/funmcp setup` in a session and restart oh-my-pi.

**Claude Code or Cursor** (needs Node.js 22 or later)

```sh
npx -y https://github.com/techiedesu/FunMCP/releases/download/v0.4.0/funmcp.tgz setup
```

Then restart the client. Releases run on Windows and Linux (x64) and on Macs with Apple silicon. For any other MCP client use `install` instead of `setup` and add the server it prints ([settings](docs/reference.md#settings), [checksums](docs/reference.md#checksums)).

<details>
<summary><b>Let your agent install it</b></summary>

Paste this:

> Set up FunMCP. In oh-my-pi run `omp plugin install https://github.com/techiedesu/FunMCP/releases/download/v0.4.0/funmcp.tgz`; in Claude Code or Cursor run `npx -y https://github.com/techiedesu/FunMCP/releases/download/v0.4.0/funmcp.tgz --version` to fetch it. Then ask me to run setup myself and choose: `/funmcp setup` in oh-my-pi, otherwise that `npx` command with `setup` in my own terminal. Do not run it for me.

</details>

## How it works

<picture>
  <source media="(prefers-color-scheme: dark)" srcset="assets/flow-dark.svg">
  <img src="assets/flow-light.svg" width="100%" alt="The agent searches, sends one short script, FunMCP calls your servers, and only the two titles you asked for return to the agent.">
</picture>

You ask as before: “Which open merge requests are waiting on CI?” The script runs in a sandbox without files or network and can call only the tools you allowed.

## You stay in control

Before deleting something or making another irreversible call, FunMCP asks you and shows every argument:

```text
Send this call?

- Server: gitlab
- Tool: delete_branch

Arguments:
- project = "shop/website"
- branch = "release-2"
```

New or changed tools stay blocked until you accept them. If a reply gets lost, FunMCP says so and does not send the call again.

You choose which servers and tools the agent may use. FunMCP cannot stop other programs that run under your account, so give servers tokens with the fewest rights they need ([safety](docs/safety.md)).

## Undo and uninstall

oh-my-pi: `/funmcp undo`, then `omp plugin uninstall funmcp`. Elsewhere:

```sh
npx -y https://github.com/techiedesu/FunMCP/releases/download/v0.4.0/funmcp.tgz undo
```

---

[Reference](docs/reference.md) · [Safety](docs/safety.md) · [Development](docs/development.md) · [Report a problem](https://github.com/techiedesu/FunMCP/issues) · MIT
