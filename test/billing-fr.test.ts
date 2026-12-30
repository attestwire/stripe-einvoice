import { describe, expect, it } from "vitest";
import { computeTotals, generateXRechnungUBL, parseCiiInvoice, parseUbl, validateInput } from "@attestwire/en16931";
import { stripeCreditNoteToInput, stripeInvoiceToInput, stripeInvoiceToXml } from "../src/index.js";
import { OPTS, stripeInvoice, rate } from "./fixtures.js";

const at = (s: string) => Date.parse(s) / 1000;
const day = at("2026-03-31T22:30:00Z");
const line = {
  id: "il_seats", amount: 10000, quantity: 2, description: "Seats",
  taxes: [{ amount: 1900, tax_behavior: "exclusive", taxability_reason: "standard_rated",
    taxable_amount: 10000, tax_rate_details: rate("txr_one", 19) }],
};
const invoice = { ...stripeInvoice([line], { total: 11900, effective_at: day }), customer: "cus_one" };
const note = {
  id: "cn_one", number: "CN-1", invoice: invoice.id, customer: "cus_one", created: day,
  total: 11900, currency: "eur", status: "issued",
  lines: { data: [{ ...line, id: "cnli_seats" }] },
};
const options = { ...OPTS, timeZone: "Europe/Paris" };
describe("Stripe credit note with the original finalized invoice", () => {
  it("uses the historical buyer, tax rate and reference from an expanded invoice", () => {
    const data = [{ ...line, tax_rates: [{ id: "txr_one", percentage: 19 }],
      taxes: [{ ...line.taxes[0]!, tax_rate_details: { tax_rate: "txr_one" } }] }];
    const { input, notes } = stripeCreditNoteToInput({ ...note, invoice, lines: { data } }, options);
    expect(input.buyer.name).toBe(invoice.customer_name);
    expect(input.issueDate).toBe("2026-04-01");
    expect(input.precedingInvoices).toEqual([{ invoiceNumber: invoice.number, issueDate: "2026-04-01" }]);
    expect(notes).toEqual([]);
    const parsed = parseUbl(generateXRechnungUBL(input)).invoice;
    expect(parsed.buyer.name).toBe(invoice.customer_name);
    expect(validateInput(parsed).errors).toEqual([]);
  });
  it("also accepts an unexpanded invoice ID and separately supplied invoice", () => {
    expect(stripeCreditNoteToInput(note, { ...options, originalInvoice: invoice }).input.buyer.vatId).toBe("DE123456789");
  });
  it("explains how to retrieve missing buyer data", () => {
    expect(() => stripeCreditNoteToInput(note, options)).toThrow(/originalInvoice/);
  });
  for (const change of [{ id: "in_other" }, { currency: "usd" }, { customer: "cus_other" }, { number: null }]) {
    it("rejects a mismatched or incomplete source " + JSON.stringify(change), () => {
      expect(() => stripeCreditNoteToInput(note, { ...options, originalInvoice: { ...invoice, ...change } })).toThrow(/invoice/i);
    });
  }
  it("refuses a void credit note or conflicting reference", () => {
    expect(() => stripeCreditNoteToInput({ ...note, status: "void", invoice }, options)).toThrow(/void/);
    expect(() => stripeCreditNoteToInput({ ...note, invoice }, { ...options, precedingInvoice: { invoiceNumber: "WRONG" } })).toThrow(/precedingInvoice/);
  });
});
describe("Negative subscription adjustments", () => {
  for (const inclusive of [true, false]) {
    for (const profile of ["xrechnung-ubl", "facturx-en16931"] as const) {
      it("keeps the signed net amount with a positive price " + profile + " inclusive=" + inclusive, () => {
        const credit = { ...line, id: "il_proration", amount: inclusive ? -3570 : -3000, quantity: 3,
          pricing: { unit_amount_decimal: "-4900" },
          taxes: [{ ...line.taxes[0]!, tax_behavior: inclusive ? "inclusive" : "exclusive", amount: -570, taxable_amount: -3000 }] };
        const { input, xml, notes } = stripeInvoiceToXml(stripeInvoice([line, credit], { total: 8330 }), { ...options, profile });
        expect(input.lines[1]!.unitPrice).toBeGreaterThan(0);
        expect(input.lines[1]!.quantity).toBe(-3);
        expect(notes).toEqual([]);
        const parsed = (profile === "xrechnung-ubl" ? parseUbl(xml) : parseCiiInvoice(xml)).invoice;
        expect(validateInput(parsed).errors).toEqual([]);
        expect(computeTotals(parsed).taxInclusiveAmount).toBe(83.30);
      });
    }
  }
});
describe("Billing calendar", () => {
  it("uses effective_at, handles daylight saving and applies one zone to all dates", () => {
    const start = at("2026-02-28T23:00:00Z");
    const end = at("2026-03-31T22:00:00Z");
    const doc = { ...invoice, due_date: day, lines: { data: [{ ...line, period: { start, end } }] } };
    const { input } = stripeInvoiceToInput(doc, options);
    expect(input.issueDate).toBe("2026-04-01");
    expect(input.dueDate).toBe("2026-04-01");
    expect(input.lines[0]!.period).toEqual({ startDate: "2026-03-01", endDate: "2026-03-31" });
    expect(stripeInvoiceToInput(doc, OPTS).input.issueDate).toBe("2026-03-31");
    expect(stripeInvoiceToInput(doc, { ...OPTS, timeZone: "America/New_York" }).input.issueDate).toBe("2026-03-31");
  });
  it("rejects an invalid time zone", () => {
    expect(() => stripeInvoiceToInput(invoice, { ...OPTS, timeZone: "Europe/Gotham" })).toThrow(/timeZone/);
  });
});

it("does not describe a net credit as a debt beyond the invoice", () => {
  const doc = stripeInvoice([{ ...line, amount: -10000 }], { total: -11900, amount_remaining: 0 });
  expect(() => stripeInvoiceToInput(doc, options)).toThrow(/net credit/);
});

it("rejects a rate from a different Stripe tax record", () => {
  const taxes = [{ ...line.taxes[0]!, tax_rate_details: { tax_rate: "txr_de" } }];
  const doc = stripeInvoice([{ ...line, taxes }], { total: 11900 });
  expect(() => stripeInvoiceToInput(doc, { ...OPTS, taxRates: { txr_de: { id: "txr_fr", percentage: 20 } } })).toThrow(/options.taxRates/);
});
