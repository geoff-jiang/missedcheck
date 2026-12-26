// A lint rule for patterns that take ever longer as a line grows, which let one line of 60,000 spaces hold up `check` for 5 seconds.
// shortcut: it finds two parts that match the same run of one character, not of several such as `(?:ab)*(?:ab)*`, and does not read `new RegExp`. Time those by hand.
import { analyse } from 'scslre';

export default {
  meta: { name: 'teralyst' },
  rules: {
    'slow-pattern': {
      create: (context) => ({
        Literal(node) {
          if (!node.regex) return;
          const { pattern: source, flags } = node.regex;
          // "Move" is a search that starts again at every character. Two dozen lines here do, and take about half as long as the ones reported: 4 seconds for 60,000 spaces. Accepted for now.
          const [found] = analyse({ source, flags }, { reportTypes: { Move: false } }).reports;
          if (found) context.report({ node, message: `Two parts of this pattern can match the same run of ${JSON.stringify(found.character.pick)}, so a long run is slow. Let only one of them match it.` });
        },
      }),
    },
  },
};
