// Text from a repo or from GitHub is untrusted. These keep it inside the line or block it is printed in.
const oneLine = (text) => String(text).replace(/[\u0000-\u001f\u007f\u2028\u2029]+/g, ' ').trim();

// Run through npx, the command is not on the PATH. What names a command as `teralyst …` says this once.
export const npxNote = 'If the shell does not know `teralyst`, write `npx github:geoff-jiang/teralyst` in its place.';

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
export function shell(text) {
  const path = text.startsWith('-') ? `./${text}` : text; // A leading dash would be read as an option.
  return /^[\w./@:-]+$/.test(path) ? path : `'${path.replaceAll("'", "'\\''")}'`;
}

export const indent = (text, spaces = 3) => text.replace(/^(?=.)/gm, ' '.repeat(spaces));
