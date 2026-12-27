// `/funmcp <action>` inside an agent, the same for every agent that has dialogs.
import { dialogs } from './dialogs.mjs';
import { accept, log, setup, status, undo } from './setup.mjs';

const ACTIONS = ['setup', 'status', 'accept', 'undo', 'log'];

/** `client` is the agent this runs in; `target` adds what status and accept should look at when no file is named. */
export const command = (client, { checkboxes = true, target = async () => ({}) } = {}) => ({
  description: 'Set up and check FunMCP: setup, status, accept, undo, log',
  getArgumentCompletions: prefix => ACTIONS.filter(action => action.startsWith(prefix)).map(action => ({ value: action, label: action })),
  handler: async (args, ctx) => {
    // `accept` and `status` take the settings file a refusal names.
    const [, action = 'status', path = ''] = /^\s*(\S+)?\s*(.*?)\s*$/.exec(args) ?? [];
    const lines = [];
    const ui = dialogs(ctx, lines, { checkboxes });
    const where = async () => path ? { policy: path.replace(/^"(.*)"$/, '$1') } : target();
    const run = {
      setup: () => setup(ui, { client }),
      status: async () => status(ui, await where()),
      accept: async () => accept(ui, await where()),
      undo: () => undo(ui),
      log: () => log(ui),
    }[action];
    if (!run) return ctx.ui.notify(`Use /funmcp with ${ACTIONS.join(', ')}.`, 'warning');
    // Without a person at the screen nothing may change the settings.
    if (!ctx.hasUI && action !== 'status' && action !== 'log') {
      return ctx.ui.notify('This needs a person at an interactive session.', 'warning');
    }
    try {
      await run();
      ctx.ui.notify(lines.join('\n'), 'info');
    } catch (error) {
      ctx.ui.notify([...lines, `FunMCP: ${error instanceof Error ? error.message : String(error)}`].join('\n'), 'error');
    }
  },
});
