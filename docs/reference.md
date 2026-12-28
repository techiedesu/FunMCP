# Reference

## Commands

| In Pi and oh-my-pi | In a terminal | What it does |
| --- | --- | --- |
| `/funmcp setup` | `setup` | Find your MCP servers, choose which go behind FunMCP, move them. |
| `/funmcp status [file]` | `status [file]` | Which servers are reachable, how many tools ask first or are blocked, whether the settings changed. |
| `/funmcp accept [file]` | `accept [file]` | Show new or changed tools and edited settings, and allow them. |
| `/funmcp undo` | `undo` | Reverse the last setup or upgrade. |
| `/funmcp log` | `log` | Recent calls. |
| | `upgrade` | Move an existing `funmcp` registration to this version. |
| | `install` | Copy this version to a permanent place and print its server command. |

In a terminal, put `npx -y funmcp@latest` before the word, for example:

```sh
npx -y funmcp@latest status
```

`setup` and `install` leave a copy in `funmcp/versions` under `%LOCALAPPDATA%` (Windows) or `~/.local/share`; `node "<that copy>/bin/funmcp.mjs" status` runs it without downloading again. The messages FunMCP prints name the command that fits your installation.

Options for the terminal: `--client omp|claude|cursor`, `--config <file>` (that client's configuration), `--policy <file>` (the settings `status` and `accept` act on; naming the file after the command or in `FUNMCP_CONFIG` does the same), `--expose <name>` (include a server you switched off in the client), `--count <n>` (log), `--yes` (unattended).

`setup`, `upgrade`, `accept` and `undo` change settings and need a person at a terminal or at the dialogs of Pi or oh-my-pi. Pi is set up only from a session, because it needs the extension. There the whole list is shown, in pages, before the question.

For unattended installs that you script yourself, `--yes` takes the default answers: all supported servers, ask before irreversible actions, and do not accept anything that changed on a server already behind FunMCP. Only `accept --yes` accepts changes.

`accept` names the servers it could not reach; run it again once they answer. After accepting tools it starts the servers once more and names those whose definition changed again. That is usually a fault in the server, such as a list in random order: update it, because accepting again does not last. `mcp-atlassian` before 0.24.0 does this with four Jira tools.

## Upgrading

- **The Pi package:** run `pi update --extensions`, then `/funmcp accept` in a new session if it asks.
- **The oh-my-pi plugin:** close other sessions, run `omp plugin install funmcp@latest`, then `/funmcp accept` if it asks.
- **From 0.2.0** (a zip linked with `omp plugin link`): run `omp plugin uninstall funmcp`, then install as above. A settings file named in `FUNMCP_CONFIG` keeps working after `/funmcp accept`.
- **A `funmcp` entry you or an earlier installer wrote:** run `npx -y funmcp@latest upgrade`. It installs beside the old version, copies the settings (the old file stays), offers to ask before irreversible tools, shows everything it will serve, and changes only that entry, keeping a backup. `undo` goes back.

## Checksums

npm checks what it downloads. The GitHub release has the same files as `funmcp.tgz` and lists the SHA-256 of its files in `SHA256SUMS`; published files are never replaced. You can also install from that address instead of npm. To check them, download `funmcp.tgz` and `SHA256SUMS` from the release page into one directory, then run `sha256sum --check --ignore-missing SHA256SUMS` (Linux), `shasum -a 256 --check --ignore-missing SHA256SUMS` (macOS), or in PowerShell compare `(Get-FileHash funmcp.tgz).Hash` with the line for `funmcp.tgz`.

## What setup does

It reads the servers of Pi (`~/.pi/agent/mcp.json`), oh-my-pi (`~/.omp/agent/mcp.json` and `.mcp.json`), Claude Code (`~/.claude.json`, user scope) or Cursor (`~/.cursor/mcp.json`). A server goes behind FunMCP only if its tools could be listed through the new gateway. Listing does not prove that its sign-in works, so make one read afterwards.

Running setup again adds servers and keeps what you wrote into `ask` and `deny`. For servers already behind FunMCP it lists new or changed tools and edited settings, and accepts them only if you say yes. A setup that fails puts everything back; if the process dies half way, run `undo`. If your existing `funmcp` registration names a settings file in `FUNMCP_CONFIG`, setup takes its servers over into `~/.funmcp/policy.json` and leaves the file as it is.

These stay as they are: servers you switched off, SSE servers, servers that sign in through the client, servers some of whose tools Pi hides from the model, plain HTTP to another machine, and names with characters outside `A-Z a-z 0-9 _ -`. Keep a server direct yourself when it holds state for one session (a browser, a debugger, an opened file) or depends on the project directory: FunMCP starts stdio servers in your home directory.

oh-my-pi keeps the direct entries and lists them in `disabledServers`. In Pi, Claude Code and Cursor the entries are removed and kept for `undo`. Values from the entries (tokens, variables, headers) are copied into the environment of the `funmcp` registration in the same file; the FunMCP policy only names the variables. Every change writes a timestamped copy with owner-only permissions.

## Settings

The files are in `~/.funmcp` (or `FUNMCP_HOME`): `policy.json`, `policy.reviewed.json` (the settings and tools you accepted), `setup.json` (for undo) and `activity.log`. `FUNMCP_CONFIG` names another policy file.

```json
{
  "servers": [
    {
      "name": "books",
      "command": "books-mcp",
      "args": ["serve"],
      "description": "local book collection",
      "allow": ["*"],
      "ask": ["delete_book"],
      "deny": ["export"],
      "secret": ["BOOKS_SIGNING_SEED"]
    }
  ]
}
```

| Server key | Meaning |
| --- | --- |
| `command`, `args`, `cwd`, `envFromEnv` | A stdio server. `envFromEnv` maps the server's variable to a variable of the FunMCP process. |
| `url`, `headersFromEnv` | A Streamable HTTP server (HTTPS or loopback). |
| `allow` | Exact tool names, or `"*"`. |
| `ask` | Exact tool names, or `"*"`: a person confirms each call. |
| `deny` | Exact tool names that are never callable. |
| `description` | One line, up to 160 characters. Every agent reads it, so put no addresses or secrets in it. |
| `secret` | Variables or headers whose values are masked although their names do not say they are secrets. |

`deny` wins over `ask`, `ask` over `allow`. These name tools, not effects: a tool that passes free-form arguments to a command line reaches that command's subcommands and flags, so block such a parent together with what is under it, and any general API tool.

Nothing runs until you accepted the settings (`setup` or `accept`), recorded in `<policy>.reviewed.json`. After an edit, the calls of the servers it affects are refused until you accept again; a change outside `servers` affects all of them. A tool granted by `"*"` also needs accepting itself; a tool named exactly needs only the settings, until its definition changes.

`log: false` turns the activity log off. Limits, under `limits`:

| Key | Default | Range | Why |
| --- | --- | --- | --- |
| `calls` | 32 | 1–128 | Checking, merging and re-reading five merge requests is 15 calls. |
| `deadlineSeconds` | 60 | 1–300 | Script time; waiting for a person does not count. |
| `askSeconds` | 120 | 1–600 | How long a confirmation stays open. |
| `upstreamResultKiB` | 512 | 16–2048 | One upstream result passed to a script. |
| `connectionIdleSeconds` | 300 | 1–3600 | How long an unused connection stays open. |

Fixed: 16 KiB of code, of arguments per call and of final result; eight scripts run at once and others wait.

## search and execute

`search` returns compact signatures; `format: "schema"` gives full schemas, `summary` the descriptions, and `typescript`, `python`, `fsharp` or `openapi` typed bindings for your own code (see `clients/`). Each tool has a `revision`, `writes` (not declared read-only) and `ask`.

`execute` takes `code` (a JavaScript function body), `tools` (id to revision) and `maxBytes` (default 4096, up to 16384). `call(id, args)` returns structured content, or the text blocks; `callJson` parses a single JSON text block. Images and binary content are not passed on. `language: "python"` works only in a source checkout after `npm run setup:python`.

Upstream connections are reused for at most 30 minutes. `search` waits five seconds per server and lists the others with a warning.

## Confirmations

Agreeing takes choosing `Send`: a client that accepts the form without an answer has not asked anybody, and the call is refused. The dialog lists every argument by its full path, one per line, with control, bidirectional and backtick characters escaped. Nothing is cut: a call whose list exceeds 4000 characters is refused. String values under secret-like names are shown as `(hidden)`, identifiers such as `token_id` or `token_scope` are not. A name counts as secret if it contains `token`, `secret`, `passw`, `passphrase`, `authorization`, `cookie`, `credential`, `api_key` or `private_key`, or has `pass`, `pwd`, `pat`, `session` or `auth` as a whole word (so not `path` or `author`). Tools whose names use characters outside `A-Z a-z 0-9 _ . -` are not offered.

## Failures

FunMCP never repeats a call. A refused call says it `was not called`. When a call was sent and its result did not reach the script, the error names the tool and says the action may have happened. An error from a writing tool may still have taken effect. A failed run lists what it called, with counts, and says not to rerun writes. MCP allows no reply to a cancelled request: treat a cancelled or client-timed-out `execute` as unknown.

## Clients

Any MCP client can start FunMCP. `setup` configures Pi, oh-my-pi, Claude Code and Cursor. For another one, write `~/.funmcp/policy.json` ([settings](#settings)), run `accept`, and add the server that `install` prints. In OpenCode 2:

```sh
opencode mcp add funmcp --global -- node "<path printed by install>"
```

Then set `"codemode": false` on that entry, so that OpenCode offers `search` and `execute` directly instead of from inside its own Code Mode. OpenCode 1 has no confirmations: there every `ask` tool is refused.

Confirmations use MCP elicitation. oh-my-pi shows its own form (FunMCP speaks MCP 2026-07-28 to it); Pi has no elicitation, so there the extension starts the gateway itself and asks with Pi's dialogs; Claude Code supports elicitation from 2.1.76. A client that does not declare it gets a refusal for every `ask` tool, and so does Pi in print and JSON mode, where nobody can be asked.

In Pi the tools are called `funmcp_search` and `funmcp_execute`. The `funmcp` entry that setup writes to `mcp.json` only carries the values your servers need. It is switched off so that Pi does not start a second gateway from it, one that could not ask you: leave it off. Setup does not touch project servers in `.pi/mcp.json`.
