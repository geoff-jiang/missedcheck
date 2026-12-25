export default {
  name: 'stop-hidden-flakes',
  title: 'Make flaky tests visible, then fix them',
  cost: 'An hour for reporting; fixes vary. Turning on the last step early blocks the team.',
  after: [],
  detect: () => ({ unknown: 'not built yet' }),
  steps: () => [],
  proof: () => '',
  undo: () => '',
};
