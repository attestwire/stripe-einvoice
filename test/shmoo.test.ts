import { describe, expect, it } from "vitest";
import {
  computeTotals, generateCii, generateXRechnungUBL, lineNetAmount, parseCiiInvoice, parseUbl, validateInput,
} from "@attestwire/en16931";
import { stripeCreditNoteToInput, stripeInvoiceToXml } from "../src/index.js";
import { OPTS, stripeInvoice } from "./fixtures.js";

// Independent integer-cent oracle. Stripe rounds each line, EN 16931 each rate.
const vat = (net: number, pct: number) => Math.sign(net) * Math.floor((Math.abs(net) * pct + 50) / 100);
const taxRates = {
  txr_7: { id: "txr_7", percentage: 7 },
  txr_19: { id: "txr_19", percentage: 19 },
};
function item(id: string, net: number, pct: number, inclusive = false, units = 1, discount = 0) {
  const tax = vat(net, pct);
  const amount = net + discount + (inclusive ? tax : 0);
  return {
    id, amount, description: net < 0 ? "Unused plan time" : "Seats & support",
    quantity: Number.isInteger(units) ? units : null,
    quantity_decimal: String(units),
    pricing: { unit_amount_decimal: net < 0 ? "4900" : (amount / units).toFixed(10) },
    discount_amounts: discount ? [{ amount: discount }] : [],
    taxes: [{
      amount: tax, taxable_amount: net, tax_behavior: inclusive ? "inclusive" : "exclusive",
      taxability_reason: pct === 7 ? "reduced_rated" : "standard_rated",
      tax_rate_details: { tax_rate: "txr_" + pct },
    }],
  };
}

const at = (iso: string) => Date.parse(iso) / 1000;
for (const profile of ["xrechnung-ubl", "facturx-en16931"] as const) {
  const read = (xml: string) => (profile === "xrechnung-ubl" ? parseUbl(xml) : parseCiiInvoice(xml)).invoice;
  describe("Stripe XML reconciliation " + profile, () => {
    for (const inclusive of [false, true]) {
      for (const pct of [7, 19]) {
        it("reconciles mixed rates and unused time at " + pct + "% inclusive=" + inclusive, () => {
          let seed = 0x441212;
          const sample = (max: number) => {
            seed = (Math.imul(seed, 1664525) + 1013904223) >>> 0;
            return Math.floor((seed / 2 ** 32) * max);
          };
          const other = pct === 7 ? 19 : 7;
          for (const units of [1, 3, 1.375, 100003]) {
            for (const discount of [0, 1, 379]) {
              for (const net of [1, 50, 100 + sample(99900)]) {
                const adjustment = -1 - sample(9999);
                const lines = [
                  item("il_base", 10000, pct),
                  item("il_extra", net, pct, inclusive, units, discount),
                  item("il_credit", adjustment, pct, inclusive, units),
                  item("il_other", 2000, other),
                ];
                const subtotal = 10000 + net + adjustment;
                const total = subtotal + vat(10000, pct) + vat(net, pct) + vat(adjustment, pct) + 2000 + vat(2000, other);
                const expected = subtotal + vat(subtotal, pct) + 2000 + vat(2000, other);
                const remaining = [total, total - 1500, 0][sample(3)]!;
                const invoice = stripeInvoice(lines, { total, amount_remaining: remaining });
                const { xml, notes } = stripeInvoiceToXml(invoice, { ...OPTS, profile, taxRates });
                const parsed = read(xml);
                const label = JSON.stringify({ units, net, discount, adjustment });
                expect(validateInput(parsed).errors, label).toEqual([]);
                expect(parsed.lines.map(line => lineNetAmount(line)), label).toEqual([100, net / 100, adjustment / 100, 20]);
                expect(parsed.lines[2]!.quantity, label).toBe(-units);
                expect(parsed.lines[2]!.unitPrice, label).toBeGreaterThan(0);
                expect(notes.length, label).toBe(expected === total ? 0 : 1);
                const totals = computeTotals(parsed);
                expect(totals.taxInclusiveAmount, label).toBe(expected / 100);
                expect(totals.paidAmount, label).toBe((total - remaining) / 100);
                expect(totals.roundingAmount, label).toBe((total - expected) / 100);
                expect(totals.payableAmount, label).toBe(remaining / 100);
              }
            }
          }
        });
      }
    }

    // Intervals span 23 and 25 hours. Local midnight starts the next period.
    it.each([
      ["Europe/Paris", "2026-03-28T23:00:00Z", "2026-03-29T22:00:00Z", "2026-03-29", "2026-03-30"],
      ["Europe/Paris", "2026-10-24T22:00:00Z", "2026-10-25T23:00:00Z", "2026-10-25", "2026-10-26"],
      ["America/New_York", "2026-03-08T05:00:00Z", "2026-03-09T04:00:00Z", "2026-03-08", "2026-03-09"],
      ["America/New_York", "2026-11-01T04:00:00Z", "2026-11-02T05:00:00Z", "2026-11-01", "2026-11-02"],
    ])("retains local dates and credit reference for %s starting %s", (timeZone, from, to, day, next) => {
      const start = at(from), end = at(to);
      const opts = { ...OPTS, profile, timeZone, taxRates };
      const line = { ...item("il_seat", 10000, 19), period: { start, end } };
      const invoice = stripeInvoice([line], {
        customer: "cus_fictional", total: 11900, created: start - 120,
        status_transitions: { finalized_at: start }, due_date: end,
      });
      const original = read(stripeInvoiceToXml(invoice, opts).xml);
      expect(original.issueDate).toBe(day);
      expect(original.dueDate).toBe(next);
      expect(original.lines[0]!.period).toMatchObject({ startDate: day, endDate: day });
      const creditLine = {
        id: "cnli_seat", object: "credit_note_line_item", type: "invoice_line_item",
        invoice_line_item: line.id, description: line.description, amount: 10000,
        discount_amount: 0, discount_amounts: [], quantity: 1, unit_amount: 10000,
        unit_amount_decimal: "10000", tax_rates: [taxRates.txr_19], taxes: line.taxes,
      };
      const note = {
        id: "cn_example", number: "CN-12", customer: invoice.customer, invoice, status: "issued",
        currency: "eur", total: 11900, created: end + 60, effective_at: end,
        lines: { data: [creditLine], has_more: false },
      };
      const { input, notes } = stripeCreditNoteToInput(note, opts);
      expect(notes).toEqual([]);
      const credit = read(profile === "xrechnung-ubl" ? generateXRechnungUBL(input) : generateCii(input));
      expect(validateInput(credit).errors).toEqual([]);
      expect(credit.issueDate).toBe(next);
      expect(credit.precedingInvoices?.[0]).toMatchObject({ invoiceNumber: invoice.number, issueDate: day });
      expect(credit.invoiceTypeCode).toBe("381");
      expect(computeTotals(credit).taxInclusiveAmount).toBe(119);
    });
  });
}
