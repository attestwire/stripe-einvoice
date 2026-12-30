import { describe, expect, it } from "vitest";
import { computeTotals, generateCii, parseCiiInvoice, parseUbl, validateInput } from "@attestwire/en16931";
import { stripeInvoiceToXml, stripeCreditNoteToInput, StripeMappingError } from "../src/index.js";
import { OPTS, stripeInvoice, stripeCreditNote, rate } from "./fixtures.js";

function item(net: number, tax: number, id = "il_1") {
  return { id, amount: net, quantity: 1, taxes: [{
    tax_behavior: "exclusive", taxable_amount: net, amount: tax,
    taxability_reason: "standard_rated", tax_rate_details: rate("txr_19", 19),
  }] };
}
const seat = item(10000, 1900);
const invoice = stripeInvoice([seat], { total: 11900 });
describe("invoice lifecycle and source money", () => {
  it.each(["draft", "void"])("stops numbered %s invoices, even on backfills", status => {
    const original = { ...invoice, status };
    expect(() => stripeInvoiceToXml(original, OPTS)).toThrow(/finalized/);
    expect(() => stripeCreditNoteToInput(stripeCreditNote([seat], { invoice: original, total:11900 }), OPTS)).toThrow(/finalized/);
  });
  it.each([
    { amount_remaining: -1 }, { amount_remaining: NaN }, { amount_remaining: undefined },
    { amount_remaining: 0, amount_overpaid: 10 }, { amount_remaining: 0, amount_due: 12000 },
    { amount_remaining: 1, status: "paid" }, { total: 11900.1 }, { total: Infinity },
  ])("stops invalid or unsupported balances %j", data => {
    const source = { ...invoice, ...data } as typeof invoice;
    expect(() => stripeInvoiceToXml(source, OPTS)).toThrow(StripeMappingError);
  });
  it.each(["ugx","isk","jpy","eur"])("uses Stripe charge units for %s", currency => {
    const original = { ...invoice, currency };
    const { xml } = stripeInvoiceToXml(original, OPTS);
    expect(computeTotals(parseUbl(xml).invoice).payableAmount).toBe(currency === "jpy" ? 11900 : 119);
  });
  it("stops an export when the total cannot be explained by the lines", () => {
    for (const delta of [-1000,-1,1,1000]) {
      const original = stripeInvoice([seat], { total: 11900 + delta, amount_remaining: 0 });
      expect(() => stripeInvoiceToXml(original, OPTS)).toThrow(/total/);
      expect(() => stripeCreditNoteToInput(stripeCreditNote([seat], { total:11900 + delta }), OPTS)).toThrow(/total/);
    }
  });
  it("refuses offsetting errors even when the total appears correct", () => {
    const lines = [item(10000, 1800), item(10000, 2000, "il_2")];
    expect(() => stripeInvoiceToXml(stripeInvoice(lines, { total:23800 }), OPTS)).toThrow(/tax/i);
  });
  it("preserves each unpaid balance across half-cent VAT boundaries in both syntaxes", () => {
    let seed = 873245;
    for (const profile of ["xrechnung-ubl","facturx-en16931"] as const) {
      for (let i = 0; i < 128; i++) {
        seed = (Math.imul(seed,1664525) + 1013904223) >>> 0;
        const net = 1 + (seed % 500);
        const tax = Math.floor((19 * net + 50) / 100);
        const lines = [item(net,tax),item(net,tax,"il_2")];
        const total = 2 * (net + tax);
        const remaining = [0,1,total-1,total][i % 4]!;
        const doc = stripeInvoice(lines, { total, amount_remaining:remaining });
        const { xml } = stripeInvoiceToXml(doc, { ...OPTS,profile });
        const mapped = (profile === "xrechnung-ubl" ? parseUbl(xml) : parseCiiInvoice(xml)).invoice;
        expect(validateInput(mapped).errors).toEqual([]);
        expect(computeTotals(mapped)).toMatchObject({ paidAmount:(total-remaining)/100, payableAmount:remaining/100 });
      }
    }
  });
  it("preserves the refund stated by Stripe across VAT rounding", () => {
    const lines = [item(3,1),item(3,1,"il_2")];
    const { input, notes } = stripeCreditNoteToInput(stripeCreditNote(lines, { total:8 }), { ...OPTS,profile:"facturx-en16931" });
    expect(notes.join(" ")).toMatch(/rounding/i);
    expect(computeTotals(parseCiiInvoice(generateCii(input)).invoice).payableAmount).toBe(0.08);
  });
});

describe("source reconciliation around partial exports", () => {
  it("rejects a duplicated page even if a missing page had the same amount", () => {
    expect(() => stripeInvoiceToXml(stripeInvoice([seat, seat], { total:23800 }), OPTS)).toThrow(/twice/);
  });
  it("preserves a credit-note discount from either Stripe representation once", () => {
    for (const discount_amounts of [undefined, [], [{ amount:1000 }]]) {
      const line = { ...item(9000,1710), amount:10000, discount_amount:1000, discount_amounts };
      const { input } = stripeCreditNoteToInput(stripeCreditNote([line], { total:10710 }), OPTS);
      expect(computeTotals(input).payableAmount).toBe(107.10);
    }
  });
  it("refuses a price mismatch between the credit summary and its details", () => {
    const line = { ...item(9000,1710), amount:10000, discount_amount:999, discount_amounts:[{ amount:1000 }] };
    expect(() => stripeCreditNoteToInput(stripeCreditNote([line], { total:10710 }), OPTS)).toThrow(/discount/);
  });
  it("rejects unexplained cents even if adding them to the tax matches the total", () => {
    for (const amount of [1899,1901]) {
      expect(() => stripeInvoiceToXml(stripeInvoice([item(10000,amount)], { total:10000+amount }), OPTS)).toThrow(/tax/i);
    }
  });
  it("rejects mismatched, malformed or incomplete Stripe records before generating XML", () => {
    for (const data of [
      { currency:"" }, { currency:undefined }, { lines:null }, { lines:{ data:null } },
      { lines:{ data:[null] } }, { lines:{ data:[{...seat,taxes:[null]}] } },
      { lines:{ data:[{...seat,quantity_decimal:"0x10"}] } },
      { lines:{ data:[{...seat,period:{start:500,end:1}}] } },
      { amount_due:1,amount_remaining:10 }, { amount_due:-1 },
    ]) {
      const original = { ...invoice, ...data } as typeof invoice;
      expect(() => stripeInvoiceToXml(original,OPTS), JSON.stringify(data)).toThrow(StripeMappingError);
    }
  });
});

describe("pagination data from Stripe", () => {
  it.each([0, 2, -1, 1.5])("rejects a conflicting count of %s even when has_more is false", total_count => {
    const lines = { data: [seat], total_count, has_more: false };
    expect(() => stripeInvoiceToXml({ ...invoice, lines }, OPTS)).toThrow(/stripe\.invoices\.listLineItems/);
    const note = stripeCreditNote([seat], { lines, total:11900 });
    expect(() => stripeCreditNoteToInput(note, OPTS)).toThrow(/stripe\.creditNotes\.listLineItems/);
  });
  it.each([undefined, null, 1])("allows complete pages with total_count %s", total_count => {
    const lines = { data: [seat], total_count, has_more: false };
    expect(stripeInvoiceToXml({ ...invoice, lines }, OPTS).notes).toEqual([]);
    expect(stripeCreditNoteToInput(stripeCreditNote([seat], { lines, total:11900 }), OPTS).notes).toEqual([]);
  });
});

describe("customer balance and payment lifecycle", () => {
  const small = stripeInvoice([item(10,2)], { total:12, amount_remaining:0 });
  it("never labels an amount moved to the next invoice as a payment", () => {
    const deferred = { ...small, status:"paid", amount_due:0, amount_paid:0, starting_balance:0, ending_balance:12 };
    expect(() => stripeInvoiceToXml(deferred, OPTS)).toThrow(/next invoice/);
  });
  it.each([
    { status:"paid", amount_due:12, amount_paid:0, amount_remaining:0 },
    { status:"open", amount_due:12, amount_paid:12, amount_remaining:12 },
    { amount_paid:13, amount_remaining:0 },
    { amount_paid:NaN, amount_remaining:0 },
  ])("rejects inconsistent payments and balances %j", fields => {
    expect(() => stripeInvoiceToXml({ ...small, ...fields }, OPTS)).toThrow(/balance/);
  });
  it("keeps credit notes separate from payments", () => {
    const credited = { ...small, status:"paid", amount_due:0, amount_paid:0, pre_payment_credit_notes_amount:12 };
    expect(() => stripeInvoiceToXml(credited, OPTS)).toThrow(/invoice.finalized/);
  });
  it.each([
    { amount_due:0, amount_paid:0, starting_balance:-15, ending_balance:-3, amount_remaining:0 },
    { amount_due:10, amount_paid:3, starting_balance:-2, ending_balance:0, amount_remaining:7 },
    { amount_due:12, amount_paid:12, starting_balance:0, ending_balance:0, amount_remaining:0 },
  ])("retains payments and applied customer credit %j", fields => {
    const { xml } = stripeInvoiceToXml({ ...small, ...fields }, OPTS);
    expect(computeTotals(parseUbl(xml).invoice)).toMatchObject({
      paidAmount:(12-fields.amount_remaining)/100, payableAmount:fields.amount_remaining/100,
    });
  });
});
