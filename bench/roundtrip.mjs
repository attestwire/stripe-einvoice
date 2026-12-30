// npm run build && node bench/roundtrip.mjs [seed]
// This checks fictional Stripe-shaped records locally. No network or account.
import assert from "node:assert/strict";
import { randomBytes } from "node:crypto";
import { minimalXRechnung, parseCiiInvoice, parseUbl, validate } from "@attestwire/en16931";
import { stripeInvoiceToXml, StripeMappingError } from "../dist/index.js";

const seed = Number(process.argv[2] ?? process.env.STRIPE_FUZZ_SEED ?? randomBytes(4).readUInt32LE());
assert.ok(Number.isInteger(seed) && seed >= 0 && seed <= 0xffffffff, "Expected an unsigned 32-bit seed");
console.log("Replay with node bench/roundtrip.mjs", seed);
let state = seed;
function rand(n) {
  state = (Math.imul(1664525, state) + 1013904223) >>> 0;
  return Math.floor(state / 4294967296 * n);
}

// Work in integer cents and tenths of one percentage point. Never derive an
// expected balance or price from the adapter or the engine's totals function.
const rates = [55, 70, 81, 90, 190, 200, 210, 250];
const vat = (net, rate) => Math.sign(net) * Math.floor((Math.abs(net) * rate + 500) / 1000);
const cents = value => Math.round(value * 100);
const options = {
  seller: minimalXRechnung.seller, payment: minimalXRechnung.payment,
  buyerReference: "04011000-1234512345-06",
};
const count = 4000;
let adjustments = 0;
let controls = 0;
for (let i = 0; i < count; i++) {
  const profile = i % 2 ? "facturx-en16931" : "xrechnung-ubl";
  const parse = i % 2 ? parseCiiInvoice : parseUbl;
  const label = "seed=" + seed + ", document=" + i + ", " + profile;
  const groups = new Map();
  const lines = [];
  let total = 0;
  const length = 1 + rand(9);
  for (let j = 0; j < length; j++) {
    const rate = rates[rand(rates.length)];
    let net = rand(120000) + 1;
    if (total >= 4 && rand(3) === 0) net = -Math.min(net, Math.floor(total / 2));
    const discount = net > 0 ? rand(100) : 0;
    const tax = vat(net, rate);
    const inclusive = rand(2) === 0;
    lines.push({
      id: "il_" + j, amount: net + discount + (inclusive ? tax : 0),
      description: "Seat " + j, quantity_decimal: String((1 + rand(10000000)) / 1000),
      discount_amounts: [{ amount: discount }],
      taxes: [{
        taxable_amount: net, tax_behavior: inclusive ? "inclusive" : "exclusive",
        amount: tax, taxability_reason: "standard_rated",
        tax_rate_details: { tax_rate: { id: "txr_" + rate, percentage: rate / 10 } },
      }],
    });
    total += net + tax;
    groups.set(rate, (groups.get(rate) ?? 0) + net);
  }
  let gross = 0;
  for (const [rate, net] of groups) gross += net + vat(net, rate);
  const remaining = [0, total, rand(total + 1), 1][Math.floor(i / 2) % 4];
  const source = {
    id: "in_" + i, number: "TEST-" + i, created: 1789000000, currency: "eur",
    customer_name: "Example GmbH", customer_email: "ap@example.org",
    customer_address: { city: "Köln", line1: "Street 5", postal_code: "50667", country: "DE" },
    total, amount_remaining: remaining, lines: { data: lines },
  };
  try {
    const { xml, notes } = stripeInvoiceToXml(source, { ...options, profile });
    const result = validate(xml);
    assert.equal(result.valid, true, JSON.stringify(result.errors.map(e => e.rule)));
    const parsed = parse(xml).invoice;
    const stated = parsed.declaredTotals;
    assert.equal(parsed.currency, "EUR");
    assert.equal(parsed.invoiceNumber, source.number);
    assert.equal(parsed.buyerReference, options.buyerReference);
    assert.equal(parsed.buyer.name, source.customer_name);
    assert.equal(parsed.lines.length, lines.length);
    assert.equal(cents(stated.taxInclusiveAmount), gross);
    assert.equal(cents(parsed.paidAmount ?? 0), total - remaining);
    assert.equal(cents(parsed.roundingAmount ?? 0), total - gross);
    assert.equal(cents(stated.payableAmount), remaining);
    assert.equal(notes.length, total === gross ? 0 : 1);
    if (gross !== total) adjustments++;
    // Ensure a changed source total cannot accidentally pass the same path.
    if (i % 20 < 2) {
      assert.throws(() => stripeInvoiceToXml({ ...source, total: total + 1 }, { ...options, profile }),
        e => e instanceof StripeMappingError && /total/.test(e.message));
      controls++;
    }
  } catch (error) {
    throw new Error(label, { cause: error });
  }
}
assert.ok(adjustments > 0);
console.log({ seed, invoices: count, adjustments, rejectedControls: controls });
