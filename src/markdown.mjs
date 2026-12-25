// Text from a repo or from GitHub is untrusted. These keep it inside the line or block it is printed in.
const oneLine = (text) => String(text).replace(/[\u0000-\u001f\u007f\u2028\u2029]+/g, ' ').trim();

export const plain = (text) => oneLine(text).replace(/[\\`*_[\]<>|~]/g, '\\$&');

export function code(text) {
  const line = oneLine(text);
  const fence = '`'.repeat(Math.max(0, ...[...line.matchAll(/`+/g)].map(([run]) => run.length)) + 1);
  return /^`|`$/.test(line) ? `${fence} ${line} ${fence}` : `${fence}${line}${fence}`;
}

export function block(text, language = '') {
  const fence = '`'.repeat(Math.max(2, ...[...text.matchAll(/`+/g)].map(([run]) => run.length)) + 1);
  return `${fence}${language}\n${text.replace(/\n$/, '')}\n${fence}`;
}

// A path from the repository inside a printed shell command, such as app/[locale]/page.tsx.
export const shell = (path) => (/^[\w./@:-]+$/.test(path) ? path : `'${path.replaceAll("'", "'\\''")}'`);

export const indent = (text, spaces = 3) => text.replace(/^(?=.)/gm, ' '.repeat(spaces));
