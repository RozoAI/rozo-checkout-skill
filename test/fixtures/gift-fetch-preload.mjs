// Test-only preload (never shipped: test/ is not in the npm tarball). Replaces
// fetch in the CLI process so the bundled gift commands run end to end with
// no network at all.
//
//   TEST_GIFT_SCENARIO  JSON file: { "routes": { "<METHOD> <path[?query]>": [response, ...] } }
//                       A response is { status, body, headers, text } or
//                       { lost: true } (the request reaches the "server" but the
//                       answer is lost: fetch rejects). Responses are used in
//                       order across processes; the last one repeats.
//   TEST_GIFT_LOG       JSONL file; every request is appended (method, url,
//                       headers, body) BEFORE it is answered.
//
// Any other URL rejects, so a stray real request fails the test instead of
// leaving the machine.
import fs from 'node:fs';

const ORIGIN = 'https://apiserver.mpprouter.dev';
const scenarioFile = process.env.TEST_GIFT_SCENARIO;
const logFile = process.env.TEST_GIFT_LOG;

globalThis.fetch = async (input, init = {}) => {
  const url = new URL(String(input));
  if (url.origin !== ORIGIN) throw new Error(`unexpected fetch to ${url.origin}`);
  const method = (init.method || 'GET').toUpperCase();
  const withQuery = `${method} ${url.pathname}${url.search}`;
  const bare = `${method} ${url.pathname}`;
  const scenario = JSON.parse(fs.readFileSync(scenarioFile, 'utf8'));
  const key = scenario.routes[withQuery] ? withQuery : bare;
  const prior = fs.existsSync(logFile)
    ? fs.readFileSync(logFile, 'utf8').split('\n').filter(Boolean).map((l) => JSON.parse(l)).filter((r) => r.key === key).length
    : 0;
  fs.appendFileSync(
    logFile,
    `${JSON.stringify({ key, method, url: String(input), headers: init.headers || {}, body: init.body ? JSON.parse(init.body) : null })}\n`,
  );
  const list = scenario.routes[key];
  if (!list) return new Response('Not Found', { status: 404, headers: { 'content-type': 'text/plain' } });
  const r = list[Math.min(prior, list.length - 1)];
  if (r.lost) throw new TypeError('fetch failed: socket hang up');
  const text = r.text !== undefined ? r.text : JSON.stringify(r.body);
  return new Response(text, { status: r.status, headers: { 'content-type': 'application/json', ...(r.headers || {}) } });
};
