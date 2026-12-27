# Development

## Build and test

Requires the .NET 11 SDK, Node.js 22 or later and, for the Python guest tests, Python 3.11 or later.

```sh
npm ci
dotnet tool restore
npm run setup:python
npm run format
npm run format:check
npm run build
npm test
```

Use the SDK in `global.json` and the local funtomatoes manifest. Do not add a line-length policy.

`npm test` runs `src/FunMCP/bin/Release/net11.0/publish/FunMCP.dll`; `FUNMCP_TEST_GATEWAY` points it at another build, such as a packaged binary.

## Release build and acceptance

```sh
node scripts/build-release.mjs --rid linux-x64
node scripts/acceptance/npx.mjs
node scripts/acceptance/omp.mjs
node scripts/acceptance/pi.mjs
node scripts/acceptance/opencode.mjs
```

`build-release.mjs` publishes a self-contained, partly trimmed gateway into `artifacts/gateway/<platform>` for each `--rid` (this machine without one), then packs the launcher with every gateway present into `artifacts/release`: `funmcp.tgz`, `THIRD-PARTY-NOTICES.txt` and `SHA256SUMS`. The notices come from the restored assets and `package-lock.json`; a dependency whose licence the build cannot reproduce fails it.

The acceptance scripts serve that tarball the way GitHub does and install it into a temporary home: `npx.mjs` needs Node only; `omp.mjs` needs `omp`; `pi.mjs` and `opencode.mjs` need a global `@earendil-works/pi-coding-agent` and `@opencode/cli`, or their directory as argument. These three drive a real session with a scripted model.

## Where things are

| Concern | Source |
| --- | --- |
| Policy, levels, transports | `src/FunMCP/Catalog.fs` |
| Accepted tools and what counts as a change | `src/FunMCP/Review.fs` |
| Upstream connections | `src/FunMCP/Pool.fs` |
| Execution, confirmations, call outcomes | `src/FunMCP/Runner.fs` |
| `search`, `execute`, server instructions | `src/FunMCP/Program.fs` |
| Masking, activity log, `inspect` | `Mask.fs`, `Activity.fs`, `Inspect.fs` |
| Guest JavaScript | `sandbox/run.mjs` |
| Setup, accept, undo (shared by both front ends) | `lib/setup.mjs`, `lib/clients.mjs` |
| Terminal front end | `lib/cli.mjs` |
| `/funmcp` and its dialogs (Pi and oh-my-pi) | `lib/command.mjs`, `lib/dialogs.mjs` |
| oh-my-pi and Pi extensions | `omp/funmcp.ts`, `pi/funmcp.ts` |
| MCP client for Pi, with confirmations | `lib/gateway.mjs` |
| Skill shipped with both | `skills/funmcp/SKILL.md` |

Change both peers of the worker exchange together and exercise a real MCP call. Tracked files contain no Cyrillic text; a test enforces it.

## Release

Set the version in `package.json`, `package-lock.json`, `.claude-plugin/plugin.json`, and `src/FunMCP/Program.fs`, write `docs/releases/v<version>.md`, then push the tag `v<version>`. `.github/workflows/release.yml` tests each platform natively, packs one tarball, smoke-tests it on all of them without .NET, and only then creates the GitHub release. With the repository variable `NPM_PUBLISH` set to `true` it then unpacks that tarball and publishes its files to npm as a trusted publisher, without a stored token. To publish by hand, download `funmcp.tgz` from the GitHub release, unpack it and run `npm publish ./package --access public`: published as a tarball, the package gets no README on its npm page. The checkout itself is private because it has no gateways. A run started by hand rehearses everything without releasing.

## Next version: design note

Not implemented. Three additions, each a restriction on top of allow, ask and deny, never a way to widen them.

**Argument rules.** A server may list rules `{tool, argument, pattern, level}`, for example writes only under `example-org/*` allowed and everything else `ask`. Patterns are anchored wildcards on one string argument; no expressions, no code. A call that matches no rule keeps the tool's level. A rule on an argument the tool does not declare is a policy error, so a renamed parameter cannot silently disable it.

**Profiles.** A named set of level changes chosen when the client starts the gateway (`FUNMCP_PROFILE`), for example `review`: every writing tool `ask`. A profile can only lower levels. The agent cannot switch profiles.

**Caution after untrusted content.** A server may be marked `untrusted` (issue trackers, mail, web). Once a script or session has received a result from it, calls to writing tools become `ask` for the rest of that execution. It is a fixed rule, not a classifier, and it does not try to detect injected text.

Out of scope: users, roles, a web console, automatic risk scoring.
