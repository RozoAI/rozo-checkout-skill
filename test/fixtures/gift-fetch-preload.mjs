// Test-only preload (never shipped: test/ is not in the npm tarball). Answers
// the managed gift requests of the bundled CLI without the network, in order,
// from TEST_GIFT_FIXTURES (a JSON array of { status?, body }). Any request
// outside the managed gift prefix, or past the last fixture, fails.
const PREFIX = 'https://apiserver.mpprouter.dev/v1/bitrefill/managed/';
const fixtures = JSON.parse(process.env.TEST_GIFT_FIXTURES || '[]');
globalThis.fetch = async (url, options = {}) => {
  if (!String(url).startsWith(PREFIX)) throw new Error('unexpected fetch');
  if (options.redirect !== 'error') throw new Error('redirects must be refused');
  const next = fixtures.shift();
  if (!next) throw new Error('offline');
  return new Response(JSON.stringify(next.body), {
    status: next.status || 200,
    headers: { 'content-type': 'application/json' },
  });
};
