export default {
  name: 'show-your-work',
  title: 'Show your work',
  cost: 'A day for the first area. Proof can show the wrong thing; a person still judges fit.',
  after: ['one-command-setup'],
  detect: () => ({ unknown: 'not built yet' }),
  steps: () => [],
  proof: () => '',
  undo: () => '',
};
