export default {
  name: 'dependency-wait',
  title: 'Wait before installing brand-new packages',
  cost: '',
  after: [],
  detect: () => ({ unknown: 'not built yet' }),
  steps: () => [],
  proof: () => '',
  undo: () => '',
};
