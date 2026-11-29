#!/usr/bin/env node
/**
 * Compare the bundled merchant SNAPSHOT with the live
 * https://checkout.rozo.ai/services.json, field by field (name, site, blurb,
 * category, rails, aliases). Exit 0 when they match, 1 on drift, 2 when the
 * live file cannot be read. Run: npm run merchants:check
 */

import { SERVICES_JSON_URL, SNAPSHOT, SNAPSHOT_AS_OF, MAX_BODY_BYTES, readCapped, validateCatalogue, diffSnapshot } from './src/lib/merchants.mjs';

const ctl = new AbortController();
const timer = setTimeout(() => ctl.abort(), 10_000);
let live;
try {
  const res = await fetch(SERVICES_JSON_URL, { headers: { accept: 'application/json' }, signal: ctl.signal });
  if (!res.ok) throw new Error(`HTTP ${res.status}`);
  const raw = await readCapped(res, MAX_BODY_BYTES);
  if (raw === null) throw new Error('response too large');
  live = validateCatalogue(JSON.parse(raw));
  if (!live) throw new Error('no valid entries');
} catch (err) {
  console.error(`cannot read ${SERVICES_JSON_URL}: ${err.message}`);
  process.exit(2);
} finally {
  clearTimeout(timer);
}

const d = diffSnapshot(live, SNAPSHOT);
console.log(`live entries: ${live.length}, snapshot entries: ${SNAPSHOT.length} (as of ${SNAPSHOT_AS_OF})`);
if (d.ok) {
  console.log('snapshot matches services.json');
  process.exit(0);
}
if (d.missing.length) console.log(`missing from snapshot: ${d.missing.join(', ')}`);
if (d.extra.length) console.log(`in snapshot but not live: ${d.extra.join(', ')}`);
for (const c of d.changed) console.log(`changed: ${c.slug} (${c.fields.join(', ')})`);
console.log('update SNAPSHOT and SNAPSHOT_AS_OF in scripts/src/lib/merchants.mjs, then npm run build');
process.exit(1);
