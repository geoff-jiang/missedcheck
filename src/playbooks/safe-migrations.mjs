export default {
  name: 'safe-migrations',
  title: 'Catch migrations that lock or lose data',
  cost: 'Two hours. False alarms on tiny tables. It does not test the data.',
  after: [],
  detect: () => ({ unknown: 'not built yet' }),
  steps: () => [],
  proof: () => '',
  undo: () => '',
};
