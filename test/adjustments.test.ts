import { describe, expect, it } from "vitest";
import { computeTotals, parseUbl } from "@attestwire/en16931";
import {
  invoiceFinalizedEventToXml, stripeCreditNoteToInput, stripeInvoiceToXml, StripeMappingError,
} from "../src/index.js";
import { OPTS, rate, stripeCreditNote, stripeInvoice } from "./fixtures.js";

const seat = {
  id: "il_seat", description: "Team subscription", amount: 10000, quantity: 1,
  taxes: [{ amount: 1900, taxable_amount: 10000, tax_behavior: "exclusive",
    taxability_reason: "standard_rated", tax_rate_details: rate("txr_team", 19) }],
};
const shipping = { amount_subtotal: 1000, amount_tax: 190, amount_total: 1190 };
const grant = { type: "credit_balance_transaction", amount: 1000, credit_balance_transaction: "cbtxn_sample" };
const afterCredit = {
  ...seat, taxes: [{ ...seat.taxes[0]!, taxable_amount: 9000, amount: 1710 }],
};

describe("Stripe adjustments that would change the amount on the document", () => {
  it.each([
    { amount_shipping: 1190 },
    { shipping_cost: shipping },
    { shipping_cost: { amount_total: 1 } },
    { shipping_cost: { amount_tax: 1 } },
    { shipping_cost: { amount_subtotal: 1 } },
  ])("stops paid invoice, webhook and credit note exports for separate shipping %j", fields => {
    const invoice = stripeInvoice([seat], { ...fields, total: 13090, amount_remaining: 0 });
    const event = { type: "invoice.finalized", data: { object: invoice } };
    expect(() => stripeInvoiceToXml(invoice, OPTS)).toThrow(StripeMappingError);
    expect(() => invoiceFinalizedEventToXml(event, OPTS)).toThrow(/shipping.*check the total/i);
    const note = stripeCreditNote([seat], { ...fields, invoice, total: 13090 });
    expect(() => stripeCreditNoteToInput(note, OPTS)).toThrow(/shipping/i);
  });

  it.each([grant, { type: "future_credit", amount: 1000 }, { type: "discount", amount: 1000 }])(
    "stops unsupported or unmatched credits on a line or the whole document %j", credit => {
      const line = { ...afterCredit, pretax_credit_amounts: [credit] };
      const invoice = stripeInvoice([line], { total: 10710 });
      const summary = stripeInvoice([afterCredit], { total: 10710, total_pretax_credit_amounts: [credit] });
      expect(() => stripeInvoiceToXml(invoice, OPTS)).toThrow(/pretax credit.*check the total/i);
      expect(() => stripeInvoiceToXml(summary, OPTS)).toThrow(/pretax credit/i);
      const note = stripeCreditNote([line], { total: 10710, invoice });
      const creditSummary = stripeCreditNote([afterCredit], { total: 10710, invoice, pretax_credit_amounts: [credit] });
      expect(() => stripeCreditNoteToInput(note, OPTS)).toThrow(/pretax credit/i);
      expect(() => stripeCreditNoteToInput(creditSummary, OPTS)).toThrow(/pretax credit/i);
    },
  );

  it("counts the same discount once and permits free shipping and after-tax payments", () => {
    const discount = { type: "discount", amount: 1000 };
    const line = { ...afterCredit, discount_amounts: [{ amount: 1000 }], pretax_credit_amounts: [discount] };
    const invoice = stripeInvoice([line], {
      total: 10710, amount_remaining: 9710, amount_shipping: 0,
      shipping_cost: { amount_subtotal: 0, amount_tax: 0, amount_total: 0 },
      total_pretax_credit_amounts: [discount],
    });
    const { xml, notes } = stripeInvoiceToXml(invoice, OPTS);
    expect(notes).toEqual([]);
    expect(computeTotals(parseUbl(xml).invoice)).toMatchObject({ taxInclusiveAmount: 107.1, payableAmount: 97.1 });
    // The credit covers the item only. Shipping on the original is irrelevant.
    const note = stripeCreditNote([line], {
      total: 10710, shipping_cost: null, pretax_credit_amounts: [discount],
      invoice: { ...invoice, total: 11900, amount_shipping: 1190, shipping_cost: shipping },
    });
    expect(computeTotals(stripeCreditNoteToInput(note, OPTS).input).taxInclusiveAmount).toBe(107.1);
  });
});
