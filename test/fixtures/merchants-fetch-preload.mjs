// Test-only preload (never shipped: test/ is not in the npm tarball). Answers
// the services.json request from the bundled CLI without the network:
// TEST_SERVICES_MODE=ok serves TEST_SERVICES_BODY, anything else fails the fetch.
const URL_ = 'https://checkout.rozo.ai/services.json';
globalThis.fetch = async (url) => {
  if (String(url) !== URL_) throw new Error(`unexpected fetch ${url}`);
  if (process.env.TEST_SERVICES_MODE !== 'ok') throw new Error('offline');
  return new Response(process.env.TEST_SERVICES_BODY || '[]', { status: 200, headers: { 'content-type': 'application/json' } });
};
