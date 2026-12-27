import { existsSync } from "node:fs";
import type { ExtensionAPI, ExtensionContext } from "@earendil-works/pi-coding-agent";
// @ts-expect-error plain JavaScript shared with the command line
import { command } from "../lib/command.mjs";
// @ts-expect-error plain JavaScript shared with the command line
import { approve } from "../lib/dialogs.mjs";
// @ts-expect-error plain JavaScript shared with the command line
import { connect } from "../lib/gateway.mjs";
// @ts-expect-error plain JavaScript shared with the command line
import { insideSession } from "../lib/platform.mjs";
// @ts-expect-error plain JavaScript shared with the command line
import { registered } from "../lib/setup.mjs";

type Tool = { name: string; title?: string; description: string; inputSchema: object; annotations?: object };
type Result = { content: { type: "text"; text: string }[]; isError?: boolean };
type Gateway = {
  instructions?: string;
  tools: Tool[];
  call(name: string, input: unknown, signal?: AbortSignal): Promise<Result>;
  close(): void;
  closed(): boolean;
};

export default function funmcp(pi: ExtensionAPI) {
  insideSession();
  let current: Promise<Gateway> | undefined;

  // Pi starts MCP servers itself but cannot ask a person on their behalf, so the gateway runs here.
  const open = async (ctx: ExtensionContext): Promise<Gateway> => {
    const { env } = await registered("pi");
    return connect(env, ctx.hasUI ? (message: string, signal: AbortSignal) => approve(ctx, message, signal) : undefined);
  };

  /** The running gateway, or a new one when it has stopped; a call that was under way is never repeated. */
  const running = async (ctx: ExtensionContext): Promise<Gateway> => {
    const gateway = await current?.catch(() => undefined);
    if (gateway && !gateway.closed()) return gateway;
    current = open(ctx);
    return current;
  };

  pi.on("session_start", async (_event, ctx) => {
    const say = (text: string, type: "info" | "warning" | "error") => { if (ctx.hasUI) ctx.ui.notify(text, type); };
    try {
      const { policy, direct } = await registered("pi");
      if (!existsSync(policy)) return say("FunMCP is not set up yet: run /funmcp setup.", "info");
      if (direct) say("Pi also starts the funmcp entry in mcp.json by itself, and cannot ask you to confirm calls made that way. Run /funmcp setup to fix it.", "warning");
      const { tools, instructions } = await running(ctx);
      for (const tool of tools) {
        pi.registerTool({
          name: `funmcp_${tool.name}`,
          label: tool.title ?? tool.name,
          // Pi has no place for a server's instructions; the first tool an agent needs carries them.
          description: tool.name === "search" && instructions ? `${tool.description}\n\n${instructions}` : tool.description,
          parameters: tool.inputSchema as never,
          annotations: tool.annotations,
          async execute(_id, input, signal, _update, context) {
            const { content, isError } = await (await running(context)).call(tool.name, input, signal);
            return { content, isError, details: undefined };
          },
        });
      }
    } catch (error) {
      say(`FunMCP: ${error instanceof Error ? error.message : String(error)}`, "error");
    }
  });

  pi.on("session_shutdown", async () => {
    const gateway = await current?.catch(() => undefined);
    current = undefined;
    gateway?.close();
  });

  pi.registerCommand("funmcp", command("pi", {
    checkboxes: false,
    // Another agent may have been set up last; here this agent's servers count.
    target: async () => ((await registered("pi")).entry ? { client: "pi" } : {}),
  }));
}
