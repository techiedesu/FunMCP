import { existsSync } from "node:fs";
import { join } from "node:path";
import type { ExtensionAPI } from "@oh-my-pi/pi-coding-agent";
// @ts-expect-error plain JavaScript shared with the command line
import { command } from "../lib/command.mjs";
// @ts-expect-error plain JavaScript shared with the command line
import { home } from "../lib/platform.mjs";

export default function funmcp(pi: ExtensionAPI) {
  pi.setLabel("FunMCP");

  pi.on("session_start", async (_event, ctx) => {
    if (ctx.hasUI && !existsSync(join(home(), "policy.json"))) ctx.ui.notify("FunMCP is not set up yet: run /funmcp setup.", "info");
  });

  pi.registerCommand("funmcp", command("omp"));
}
