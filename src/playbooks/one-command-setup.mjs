export default {
  name: 'one-command-setup',
  title: 'Start the app with one command',
  cost: 'One to two days. It rots without a weekly run in CI.',
  after: [],
  detect: () => ({ unknown: 'not built yet' }),
  steps: () => [],
  proof: () => '',
  undo: () => '',
};
