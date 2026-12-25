// What differs between the settings a person accepted and the file as it is now, in words fit to show them.

const SECRET_FLAG = /^--?[\w.-]*((token|secret|passw|passphrase|authorization|cookie|credential|api[_-]?key)[\w.-]*|(?<![a-z])(key|pass|pwd|pat|session|auth))(=|$)/i;

/** Text from a file or an upstream: nothing in it may move, hide or restyle what is on the screen. */
export const plain = text => String(text).replaceAll(/[\p{Cc}\p{Cf}\p{Zl}\p{Zp}]/gu, ' ');

const quoted = value => plain(JSON.stringify(value));

/** Addresses keep their host and path; credentials and query values do not show. */
function address(value) {
  try {
    const url = new URL(value);
    if (url.username || url.password) { url.username = '***'; url.password = ''; }
    for (const name of [...url.searchParams.keys()]) url.searchParams.set(name, '***');
    return url.href;
  } catch {
    return value;
  }
}

/** Arguments with the values of secret-looking flags hidden, in either `--flag=value` or `--flag value` form. */
function args(values = []) {
  let hide = false;
  return values.map(value => {
    const text = String(value);
    if (hide) { hide = false; return '***'; }
    if (/^(bearer|basic) /i.test(text)) return '***';
    if (SECRET_FLAG.test(text)) {
      const equals = text.indexOf('=');
      if (equals < 0) { hide = true; return text; }
      return `${text.slice(0, equals)}=***`;
    }
    return /^[a-z][\w+.-]*:\/\//i.test(text) ? address(text) : text;
  });
}

const LISTS = ['allow', 'ask', 'deny', 'secret'];
const shown = (key, value) => value === undefined ? 'none'
  : key === 'url' ? quoted(address(value))
    : key === 'args' ? quoted(args(value))
      : quoted(value);
const same = (a, b) => JSON.stringify(a) === JSON.stringify(b);

/** Lines describing one server's entry: everything for a new one, otherwise only what differs. */
export function serverChanges(before, after) {
  const name = plain(after.name);
  const lines = [];
  if (!before) lines.push(`${name}: server added`);
  for (const key of Object.keys({ ...before, ...after })) {
    const [old, now] = [before?.[key], after[key]];
    if (key === 'name' || (before && same(old, now))) continue;
    if (LISTS.includes(key)) {
      const added = (now ?? []).filter(item => !old?.includes(item));
      const removed = (old ?? []).filter(item => !now?.includes(item));
      if (added.length > 0) lines.push(`${name}: ${key}${before ? ' added' : ''} ${added.map(quoted).join(', ')}`);
      if (removed.length > 0) lines.push(`${name}: ${key} removed ${removed.map(quoted).join(', ')}`);
    } else if (!before) lines.push(`${name}: ${key} ${shown(key, now)}`);
    else lines.push(`${name}: ${key} changed from ${shown(key, old)} to ${shown(key, now)}`);
  }
  return lines;
}

/** Lines for what applies to every server, and for servers that were taken out. */
export function sharedChanges(before, after) {
  const lines = [];
  for (const key of Object.keys({ ...before, ...after })) {
    if (key === 'servers' || same(before?.[key], after[key])) continue;
    lines.push(before ? `${plain(key)} changed from ${shown(key, before[key])} to ${shown(key, after[key])}` : `${plain(key)} ${shown(key, after[key])}`);
  }
  for (const server of before?.servers ?? []) {
    if (!after.servers.some(other => other.name === server.name)) lines.push(`${plain(server.name)}: server removed`);
  }
  return lines;
}
