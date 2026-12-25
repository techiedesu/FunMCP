import { existsSync } from "node:fs";
import { join } from "node:path";
import type { ExtensionAPI, ExtensionCommandContext } from "@oh-my-pi/pi-coding-agent";
// @ts-expect-error plain JavaScript shared with the command line
import { accept, home, log, setup, status, undo } from "../lib/setup.mjs";

const NOT_SET_UP = "FunMCP is not set up yet: run /funmcp setup.";
const ACTIONS = ["setup", "status", "accept", "undo", "log"];

// oh-my-pi pages a dialog's body by the terminal's height, and nothing makes a person look at page two. So the
// report is paged here, to pages that fit, and the question comes only after the last of them.
const columns = () => Math.max(20, Math.min(100, (process.stdout.columns ?? 80) - 8));
// The dialog gets min(15, rows - 12) rows, at least 4, and the answers take two of them.
const rows = () => Math.max(1, Math.min(12, Math.max(4, Math.min(15, (process.stdout.rows ?? 24) - 12)) - 3));

/** Rows no wider than the dialog, broken after a space where there is one; joined they are the text again. */
function wrap(text: string, width: number): string[] {
  const wrapped: string[] = [];
  let row = "";
  let used = 0;
  for (const word of text.match(/[^ ]* +|[^ ]+/g) ?? [""]) {
    for (const char of word) {
      const size = char.codePointAt(0)! > 0x2e7f ? 2 : 1;
      const rest = char === word[0] ? [...word].length : 1;
      if (used + size > width || (used > 0 && rest > 1 && rest <= width && used + rest > width)) {
        wrapped.push(row);
        row = "";
        used = 0;
      }
      row += char;
      used += size;
    }
  }
  wrapped.push(row);
  return wrapped;
}

const pagesOf = (lines: string[], size: number) =>
  Array.from({ length: Math.ceil(lines.length / size) }, (_, index) => lines.slice(index * size, (index + 1) * size));

/** The same questions as in a terminal, asked with oh-my-pi's dialogs. Only a person can answer them. */
function dialogs(ctx: ExtensionCommandContext, lines: string[]) {
  let shown = 0;

  /** Shows everything printed since the last question, then asks; undefined when the person leaves. */
  async function ask(question: string, answers: string[]): Promise<string | undefined> {
    const size = rows();
    const report = lines.slice(shown).flatMap(line => line.split("\n")).flatMap(line => wrap(line, columns()));
    const asked = wrap(question, columns());
    const gap = report.length > 0 ? [""] : [];
    const together = report.length + gap.length + asked.length <= size;
    const pages = together ? [[...report, ...gap, ...asked]] : [...pagesOf(report, size), ...pagesOf(asked, size)];
    for (const [index, page] of pages.entries()) {
      const last = index === pages.length - 1;
      const title = `FunMCP ${index + 1}/${pages.length}\n${page.join("\n")}`;
      const answer = await ctx.ui.select(title, last ? answers : ["Next page", "Cancel"]);
      if (last) {
        if (answer !== undefined) shown = lines.length;
        return answer;
      }
      if (answer !== "Next page") return undefined;
    }
  }

  return {
    print: (text: string) => void lines.push(text),
    async confirm(question: string, fallback: boolean) {
      const answer = await ask(question, fallback ? ["Yes", "No"] : ["No", "Yes"]);
      return answer === undefined ? undefined : answer === "Yes";
    },
    async choose(question: string, names: string[]) {
      if (lines.length > shown && (await ask("Continue to the choice?", ["Continue", "Cancel"])) !== "Continue") return undefined;
      const chosen = new Set(names);
      let cursor = 0;
      for (;;) {
        const done = `Continue with ${chosen.size} selected`;
        const answer = await ctx.ui.select(question, [...names, done], {
          selectionMarker: "checkbox",
          checkedIndices: names.flatMap((name, index) => (chosen.has(name) ? [index] : [])),
          markableCount: names.length,
          initialIndex: cursor,
        });
        if (answer === undefined) return undefined;
        if (answer === done) return names.filter(name => chosen.has(name));
        cursor = names.indexOf(answer);
        if (!chosen.delete(answer)) chosen.add(answer);
      }
    },
    async pick(question: string, options: { value: string; label: string }[]) {
      const answer = await ctx.ui.select(question, options.map(option => option.label));
      return options.find(option => option.label === answer)?.value;
    },
  };
}

export default function funmcp(pi: ExtensionAPI) {
  pi.setLabel("FunMCP");

  pi.on("session_start", async (_event, ctx) => {
    if (ctx.hasUI && !existsSync(join(home(), "policy.json"))) ctx.ui.notify(NOT_SET_UP, "info");
  });

  pi.registerCommand("funmcp", {
    description: "Set up and check FunMCP: setup, status, accept, undo, log",
    getArgumentCompletions: (prefix: string) =>
      ACTIONS.filter(action => action.startsWith(prefix)).map(action => ({ value: action, label: action })),
    handler: async (args, ctx) => {
      // `accept` and `status` take the settings file a refusal names.
      const [, action = "status", path = ""] = /^\s*(\S+)?\s*(.*?)\s*$/.exec(args) ?? [];
      const target = path ? { policy: path.replace(/^"(.*)"$/, "$1") } : {};
      const lines: string[] = [];
      const ui = dialogs(ctx, lines);
      const run = {
        setup: () => setup(ui, { client: "omp" }),
        status: () => status(ui, target),
        accept: () => accept(ui, target),
        undo: () => undo(ui),
        log: () => log(ui),
      }[action];
      if (!run) return ctx.ui.notify(`Use /funmcp with ${ACTIONS.join(", ")}.`, "warning");
      // Without a person at the screen nothing may change the settings.
      if (!ctx.hasUI && action !== "status" && action !== "log") {
        return ctx.ui.notify("This needs a person at an interactive session.", "warning");
      }
      try {
        await run();
        ctx.ui.notify(lines.join("\n"), "info");
      } catch (error) {
        ctx.ui.notify([...lines, `FunMCP: ${error instanceof Error ? error.message : String(error)}`].join("\n"), "error");
      }
    },
  });
}
