// The questions of setup, accept and undo, and of a call that needs a person, asked with the dialogs of the agent
// FunMCP runs in. Only a person can answer them.

// Agents page or cut a tall dialog, and nothing makes a person look at page two. So the report is paged here, to
// pages that fit, and the question comes only after the last of them.
const columns = () => Math.max(20, Math.min(100, (process.stdout.columns ?? 80) - 8));
// oh-my-pi's dialog gets min(15, rows - 12) rows, at least 4, and the answers take two of them; Pi needs no less.
const rows = () => Math.max(1, Math.min(12, Math.max(4, Math.min(15, (process.stdout.rows ?? 24) - 12)) - 3));

/** Rows no wider than the dialog, broken after a space where there is one; joined they are the text again. */
function wrap(text, width) {
  const wrapped = [];
  let row = '';
  let used = 0;
  for (const word of text.match(/[^ ]* +|[^ ]+/g) ?? ['']) {
    for (const char of word) {
      const size = char.codePointAt(0) > 0x2e7f ? 2 : 1;
      const rest = char === word[0] ? [...word].length : 1;
      if (used + size > width || (used > 0 && rest > 1 && rest <= width && used + rest > width)) {
        wrapped.push(row);
        row = '';
        used = 0;
      }
      row += char;
      used += size;
    }
  }
  wrapped.push(row);
  return wrapped;
}

const pagesOf = (lines, size) =>
  Array.from({ length: Math.ceil(lines.length / size) }, (_, index) => lines.slice(index * size, (index + 1) * size));

/** `checkboxes`: the agent's list can mark several options itself; otherwise the marks are part of the labels. */
export function dialogs(ctx, lines, { checkboxes = true } = {}) {
  let shown = 0;

  /** Shows everything printed since the last question, then asks; undefined when the person leaves. */
  async function ask(question, answers, signal) {
    const size = rows();
    const report = lines.slice(shown).flatMap(line => line.split('\n')).flatMap(line => wrap(line, columns()));
    // Without a question the answers belong to the report itself and stand under its last page.
    const asked = question ? wrap(question, columns()) : [];
    const gap = report.length > 0 && question ? [''] : [];
    const together = report.length + gap.length + asked.length <= size;
    const pages = together ? [[...report, ...gap, ...asked]] : [...pagesOf(report, size), ...pagesOf(asked, size)];
    for (const [index, page] of pages.entries()) {
      const last = index === pages.length - 1;
      const title = `FunMCP ${index + 1}/${pages.length}\n${page.join('\n')}`;
      const answer = await ctx.ui.select(title, last ? answers : ['Next page', 'Cancel'], signal && { signal });
      if (signal?.aborted) return undefined;
      if (last) {
        if (answer !== undefined) shown = lines.length;
        return answer;
      }
      if (answer !== 'Next page') return undefined;
    }
  }

  return {
    ask,
    print: text => void lines.push(text),
    async confirm(question, fallback) {
      const answer = await ask(question, fallback ? ['Yes', 'No'] : ['No', 'Yes']);
      return answer === undefined ? undefined : answer === 'Yes';
    },
    async choose(question, names) {
      if (lines.length > shown && (await ask('Continue to the choice?', ['Continue', 'Cancel'])) !== 'Continue') return undefined;
      const chosen = new Set(names);
      let cursor = 0;
      for (;;) {
        const done = `Continue with ${chosen.size} selected`;
        // Without a list that keeps its place, the way on comes first: it is where every answer returns to.
        const labels = checkboxes ? [...names, done] : [done, ...names.map(name => `[${chosen.has(name) ? 'x' : ' '}] ${name}`)];
        const answer = await ctx.ui.select(question, labels, checkboxes ? {
          selectionMarker: 'checkbox',
          checkedIndices: names.flatMap((name, index) => (chosen.has(name) ? [index] : [])),
          markableCount: names.length,
          initialIndex: cursor,
        } : undefined);
        if (answer === undefined) return undefined;
        if (answer === done) return names.filter(name => chosen.has(name));
        cursor = labels.indexOf(answer) - (checkboxes ? 0 : 1);
        const name = names[cursor];
        if (!chosen.delete(name)) chosen.add(name);
      }
    },
    async pick(question, options) {
      const answer = await ctx.ui.select(question, options.map(option => option.label));
      return options.find(option => option.label === answer)?.value;
    },
  };
}

/** Whether a person agreed to send exactly this call. Pressing Enter without reading does not. */
export async function approve(ctx, message, signal) {
  // Fewer blank rows keep a usual call on one page, where the answer is given in sight of the arguments.
  const answer = await dialogs(ctx, [message.replace(/\n{2,}/g, '\n')]).ask('', ['Do not send', 'Send'], signal);
  return answer === 'Send';
}
