# FunMCP

**Many MCP servers, two tools.** For people whose coding agent has more tools than it can sensibly use: FunMCP sits in front of your MCP servers, and the agent gets back only what it asked for.

[![Release](https://img.shields.io/github/v/release/techiedesu/FunMCP?color=3ad6e8)](https://github.com/techiedesu/FunMCP/releases/latest) [![License: MIT](https://img.shields.io/badge/license-MIT-5fe0a0)](LICENSE) ![Windows, Linux, macOS](https://img.shields.io/badge/Windows%20%7C%20Linux%20%7C%20macOS-93a1b5)

<img src="assets/before-after.svg" width="100%" alt="Before: the agent carries 347 tools from six MCP servers. With FunMCP it sees two, search and execute, and FunMCP talks to the servers.">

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

Then restart the client. For any other MCP client use `install` instead of `setup` and add the server it prints ([settings](docs/reference.md#settings), [checksums](docs/reference.md#checksums)).

<details>
<summary><b>Let your agent install it</b></summary>

Paste this:

> Set up FunMCP. In oh-my-pi run `omp plugin install https://github.com/techiedesu/FunMCP/releases/download/v0.4.0/funmcp.tgz`; in Claude Code or Cursor run `npx -y https://github.com/techiedesu/FunMCP/releases/download/v0.4.0/funmcp.tgz --version` to fetch it. Then ask me to run setup myself and choose: `/funmcp setup` in oh-my-pi, otherwise that `npx` command with `setup` in my own terminal. Do not run it for me.

</details>

## How it works

<img src="assets/how-it-works.svg" width="100%" alt="You ask which merge requests are waiting on CI. Search finds the right tool, execute runs one short script, and only the two titles enter the chat.">

You talk to your agent as before. It searches for a tool, sends a short script that calls it, and gets the answer without the full replies in between.

## You stay in control

<img src="assets/safety.svg" width="100%" alt="FunMCP asks before irreversible calls and shows the server, the tool and every argument. New or changed tools are blocked until you accept them, calls are never repeated, and setup can be undone.">

You choose which servers and tools the agent may use. FunMCP cannot stop other programs that run under your account, so give servers tokens with the fewest rights they need ([safety](docs/safety.md)).

## Undo and uninstall

oh-my-pi: `/funmcp undo`, then `omp plugin uninstall funmcp`. Elsewhere:

```sh
npx -y https://github.com/techiedesu/FunMCP/releases/download/v0.4.0/funmcp.tgz undo
```

---

[Reference](docs/reference.md) · [Safety](docs/safety.md) · [Development](docs/development.md) · [Report a problem](https://github.com/techiedesu/FunMCP/issues) · MIT
