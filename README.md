<!-- markdownlint-disable-file MD001 MD041 -->
<div align="center">

<a href="https://github.com/techiedesu/FunMCP"><img src="assets/logo.svg" alt="FunMCP" width="96"></a>

# FunMCP

**Many MCP servers, two tools.**<br>
FunMCP sits in front of your MCP servers, and your coding agent gets back only what it asked for.

[![Latest release](https://img.shields.io/github/v/release/techiedesu/FunMCP)](https://github.com/techiedesu/FunMCP/releases/latest)
[![npm](https://img.shields.io/npm/v/funmcp)](https://www.npmjs.com/package/funmcp)
[![Pi package](https://img.shields.io/badge/pi.dev-funmcp-6f42c1)](https://pi.dev/packages/funmcp)
[![Downloads](https://img.shields.io/github/downloads/techiedesu/FunMCP/total)](https://github.com/techiedesu/FunMCP/releases)
[![Build](https://img.shields.io/github/actions/workflow/status/techiedesu/FunMCP/build.yml?branch=fuhrer)](https://github.com/techiedesu/FunMCP/actions/workflows/build.yml)
[![MIT license](https://img.shields.io/github/license/techiedesu/FunMCP)](LICENSE)

### [Install for Pi, oh-my-pi, Claude Code or Cursor](#install)

[How it works](#how-it-works) · [Stay in control](#you-stay-in-control) · [Uninstall](#undo-and-uninstall) · [npm](https://www.npmjs.com/package/funmcp) · [Reference](docs/reference.md) · [Safety](docs/safety.md) · [Development](docs/development.md)

<a href="#how-it-works"><picture>
  <source media="(prefers-color-scheme: dark)" srcset="assets/tools-dark.svg">
  <img src="assets/tools-light.svg" width="100%" alt="Each square is one tool: 347 tools across six MCP servers without FunMCP, two with it, search and execute.">
</picture></a>

<sub>One square is one tool, counted on a real setup with six MCP servers.</sub>

</div>

## Install

### Pi

```sh
pi install npm:funmcp
```

Then run `/funmcp setup` in a session, and `/reload`.

### oh-my-pi

```sh
omp plugin install funmcp
```

Then run `/funmcp setup` in a session and restart oh-my-pi.

### Claude Code or Cursor

Needs Node.js 22 or later.

```sh
npx -y funmcp@latest setup
```

Then restart the client. Releases run on Windows and Linux (x64) and on Macs with Apple silicon. For any other MCP client use `install` instead of `setup` and add the server it prints ([settings](docs/reference.md#settings), [checksums](docs/reference.md#checksums)).

<details>
<summary><b>Let your agent install it</b></summary>

Paste this:

> Set up FunMCP. In Pi run `pi install npm:funmcp`; in oh-my-pi run `omp plugin install funmcp`; in Claude Code or Cursor run `npx -y funmcp@latest --version` to fetch it. Then ask me to run setup myself and choose: `/funmcp setup` in Pi or oh-my-pi, otherwise that `npx` command with `setup` in my own terminal. Do not run it for me.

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

Run `/funmcp undo` in Pi or oh-my-pi, then `pi remove npm:funmcp` or `omp plugin uninstall funmcp`. Elsewhere:

```sh
npx -y funmcp@latest undo
```

---

[Report a problem](https://github.com/techiedesu/FunMCP/issues) · [MIT license](LICENSE)
