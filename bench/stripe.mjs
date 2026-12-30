// npm run build && node bench/stripe.mjs [path/to/other/dist/index.js]
// Warm in-process times, milliseconds per operation. No API calls or file I/O in timed loops.
import assert from "node:assert/strict";
import { pathToFileURL } from "node:url";
import { minimalXRechnung, validate } from "@attestwire/en16931";
const variants = [await import("../dist/index.js")];
if (process.argv[2]) variants.push(await import(pathToFileURL(process.argv[2]).href));
const base = {
  seller: minimalXRechnung.seller,
  payment: minimalXRechnung.payment,
  buyerReference: "04011000-1234512345-06",
};
function example(n, distinct) {
  const lines = Array.from({ length: n }, (_, i) => ({
    id: "il_" + i,
    amount: 10000,
    quantity: 1,
    description: "Support " + i,
    period: { start: 1786000000 + (distinct ? i : 0), end: 1788592000 + (distinct ? i : 0) },
    taxes: [
      {
        amount: 1900,
        taxable_amount: 10000,
        tax_behavior: "exclusive",
        taxability_reason: "standard_rated",
        tax_rate_details: { tax_rate: { id: "txr_de19", percentage: 19 } },
      },
    ],
  }));
  return {
    id: "in_example",
    number: "TEST-001",
    created: 1789000000,
    status: "open",
    status_transitions: { finalized_at: 1789003600 },
    due_date: 1790209600,
    currency: "eur",
    customer_name: "Example GmbH",
    customer_email: "ap@buyer.example",
    customer_address: { line1: "Hauptstraße 5", city: "Köln", postal_code: "50667", country: "DE" },
    customer_tax_ids: [{ type: "eu_vat", value: "DE123456789" }],
    lines: { data: lines, has_more: false },
    total: n * 11900,
    amount_remaining: n * 11900,
  };
}
const median = (xs) => xs.sort((a, b) => a - b)[xs.length >> 1];
const zones = ["Europe/Paris", "America/New_York"];
for (const [n, distinct, rotate] of [
  [1, false, false],
  [1, false, true],
  [100, false, false],
  [100, true, false],
  [1000, false, false],
]) {
  const invoice = example(n, distinct);
  const opts = zones.map((timeZone) => ({ ...base, timeZone }));
  for (const option of opts) {
    const results = variants.map((v) => v.stripeInvoiceToXml(invoice, option));
    for (const r of results) {
      assert.deepEqual(r, results[0]);
      assert.equal(validate(r.xml).valid, true);
      for (const field of ["PayableAmount", "TaxInclusiveAmount"]) {
        const amount = r.xml.match(
          new RegExp("<cbc:" + field + ' currencyID="EUR">([0-9.]+)</cbc:' + field + ">"),
        );
        assert.equal(Number(amount?.[1]), 119 * n);
      }
    }
  }
  for (const method of ["stripeInvoiceToInput", "stripeInvoiceToXml"]) {
    const times = variants.map(() => []);
    const iters = n === 1 ? 120 : n === 100 ? 10 : 2;
    for (let round = 0; round < 9; round++)
      for (let j = 0; j < variants.length; j++) {
        const k = (round + j) % variants.length;
        const run = variants[k][method];
        let result;
        const start = performance.now();
        for (let i = 0; i < iters; i++) result = run(invoice, opts[rotate ? i % 2 : 0]);
        const elapsed = (performance.now() - start) / iters;
        assert.equal(result.input.lines.length, n);
        if (round >= 2) times[k].push(elapsed);
      }
    console.log(JSON.stringify({ n, distinct, rotate, method, medianMs: times.map(median) }));
  }
}
