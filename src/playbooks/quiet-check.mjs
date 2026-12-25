export default {
  name: 'quiet-check',
  title: 'One check command with short output',
  cost: 'An hour or two. Trimming can hide the real cause, so always print the log path.',
  after: [],
  detect: () => ({ unknown: 'not built yet' }),
  steps: () => [],
  proof: () => '',
  undo: () => '',
};
