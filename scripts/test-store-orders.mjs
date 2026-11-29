// Guard for the 14–29 Nov 2026 incident: stripe-checkout stopped sending the
// order metadata to Stripe, so the webhook skipped every paid store order.
// Run before deploying worker.js:  node scripts/test-store-orders.mjs
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
const src = readFileSync(fileURLToPath(new URL('../worker.js', import.meta.url)), 'utf8');
const i = src.indexOf("service === 'stripe-checkout'");
const j = src.indexOf('api.stripe.com/v1/checkout/sessions', i);
const branch = i >= 0 && j > i ? src.slice(i, j) : '';
const checks = {
  'stripe-checkout passes body.metadata to Stripe': branch.includes('body.metadata') && branch.includes('metadata[${'),
  'webhook alerts when host_id is missing': src.includes('payment NOT saved as an order'),
  'daily reconciliation runs from the cron': src.includes('reconcileStoreOrders(env)'),
};
let ok = true;
for (const [name, pass] of Object.entries(checks)) { console.log((pass ? 'PASS ' : 'FAIL ') + name); ok = ok && pass; }
if (!ok) { console.error('Do not deploy hostie-hub-ai: paid store orders would be lost.'); process.exit(1); }
