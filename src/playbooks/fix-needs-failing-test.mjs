export default {
  name: 'fix-needs-failing-test',
  title: 'A bug fix brings a test that failed before it',
  cost: 'Half a day. About 1 fix in 10 lands in "could not check".',
  after: [],
  detect: () => ({ unknown: 'not built yet' }),
  steps: () => [],
  proof: () => '',
  undo: () => '',
};
