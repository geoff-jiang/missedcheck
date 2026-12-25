export default {
  name: 'no-new-any',
  title: 'Stop new holes in the types',
  cost: '',
  after: ['require-checks'],
  detect: () => ({ unknown: 'not built yet' }),
  steps: () => [],
  proof: () => '',
  undo: () => '',
};
