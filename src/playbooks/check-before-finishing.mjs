export default {
  name: 'check-before-finishing',
  title: 'Run the check before the agent says it is done',
  cost: '',
  after: ['quiet-check', 'stop-hidden-flakes'],
  detect: () => ({ unknown: 'not built yet' }),
  steps: () => [],
  proof: () => '',
  undo: () => '',
};
