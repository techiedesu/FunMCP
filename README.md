# FunMCP

One MCP server in front of all your others: the agent sees two tools and gets back only what it asked for.

**You ask:** "Which open merge requests are waiting on CI?"

- **Before:** the agent carries every tool of every server and reads each full reply.
- **After:** it finds the tools it needs, runs one script and receives only the titles.

## Install yourself

**oh-my-pi:**

```sh
omp plugin install https://github.com/techiedesu/TDesu.FunMCP/releases/download/v0.4.0/funmcp.tgz
```

Then run `/funmcp setup` in a session and restart oh-my-pi.

**Claude Code or Cursor:**

```sh
npx -y https://github.com/techiedesu/TDesu.FunMCP/releases/download/v0.4.0/funmcp.tgz setup
```

Then restart the client.

**Other clients:** run that command with `install` instead of `setup` and add the server it prints ([settings](docs/reference.md#settings)).

oh-my-pi needs nothing else; other clients need Node.js 22 or later. To check a download first, see [checksums](docs/reference.md#checksums).

## Install with an agent

Paste this:

> Set up FunMCP. In oh-my-pi run `omp plugin install https://github.com/techiedesu/TDesu.FunMCP/releases/download/v0.4.0/funmcp.tgz`; in Claude Code or Cursor run `npx -y https://github.com/techiedesu/TDesu.FunMCP/releases/download/v0.4.0/funmcp.tgz --version` to fetch it. Then ask me to run setup myself and choose: `/funmcp setup` in oh-my-pi, otherwise that `npx` command with `setup` in my own terminal. Do not run it for me.

## How it works

FunMCP connects to your servers for the agent. The agent searches for tools and sends a short script that calls them. Only the script's answer enters the conversation.

FunMCP asks before irreversible calls and blocks new or changed tools until you accept them. It cannot stop programs running as you, so use least-privilege tokens ([safety](docs/safety.md)).

## Undo and uninstall

In oh-my-pi run `/funmcp undo`, then `omp plugin uninstall funmcp`. Elsewhere run `npx -y https://github.com/techiedesu/TDesu.FunMCP/releases/download/v0.4.0/funmcp.tgz undo`.

**More details:** [reference](docs/reference.md) · [safety](docs/safety.md) · [development](docs/development.md) · MIT licensed
