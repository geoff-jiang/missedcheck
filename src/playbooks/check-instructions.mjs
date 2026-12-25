export default {
  name: 'check-instructions',
  title: 'Keep agent instructions true and short',
  cost: 'An hour. Cutting a rule that mattered is possible, so list every deletion in the pull request.',
  after: [],
  detect: () => ({ unknown: 'not built yet' }),
  steps: () => [],
  proof: () => '',
  undo: () => '',
};
