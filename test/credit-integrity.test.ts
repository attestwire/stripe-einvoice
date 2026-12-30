import { describe, expect, it } from "vitest";
import { computeTotals, generateCii, generateXRechnungUBL, parseCiiInvoice, parseUbl, validate } from "@attestwire/en16931";
import { stripeCreditNoteToInput } from "../src/index.js";
import { OPTS, stripeCreditNote, stripeInvoice } from "./fixtures.js";

// Stripe's amount and the pre/post-payment split are independent evidence.
// A well-formed document can still reverse a credit or misstate its value.
function partial(total = 1000) {
  return stripeCreditNote([{
    id: "cnli_demo", amount: total, description: "Partial credit", quantity: 1,
    taxes: [{ tax_behavior: "exclusive", taxability_reason: "zero_rated", amount: 0, taxable_amount: total }],
  }], { total, status: "issued" });
}

describe("Stripe credit-note source integrity", () => {
  it.each(["", null, false])("rejects an explicitly invalid credit status %s", status => {
    const note = { ...partial(), status: status as unknown as string };
    expect(() => stripeCreditNoteToInput(note, OPTS)).toThrow(/issued/i);
  });
  it("allows legacy snapshots without a status", () => {
    expect(() => stripeCreditNoteToInput({ ...partial(), status: undefined }, OPTS)).not.toThrow();
  });
  it.each([100, 999])("rejects a larger credit than the original %s cents", total => {
    const originalInvoice = stripeInvoice(partial(total).lines.data, {
      status: "paid", total, amount_paid: total, amount_remaining: 0,
    });
    const note = { ...partial(), amount: 1000, pre_payment_amount: 0, post_payment_amount: 1000 };
    expect(() => stripeCreditNoteToInput(note, { ...OPTS, originalInvoice })).toThrow(/invoice total/i);
    expect(() => stripeCreditNoteToInput({ ...note, invoice: originalInvoice }, OPTS)).toThrow(/invoice total/i);
  });
  it("allows a full credit even when the invoice has no remaining balance", () => {
    const originalInvoice = stripeInvoice(partial().lines.data, {
      status: "paid", total: 1000, amount_paid: 1000, amount_remaining: 0,
    });
    expect(() => stripeCreditNoteToInput(partial(), { ...OPTS, originalInvoice })).not.toThrow();
  });
  it("stops negative credits before they can reverse a refund", () => {
    expect(() => stripeCreditNoteToInput(partial(-1000), OPTS)).toThrow(/negative credit/i);
  });
  it("stops a changed line and total even when the XML arithmetic would agree", () => {
    const source = { ...partial(900), amount: 1000 };
    expect(() => stripeCreditNoteToInput(source, OPTS)).toThrow(/credit amount/i);
  });
  it.each([
    [0, 100], [100, 0], [1001, -1], [-1, 1001], [999, 2], [1.5, 998.5],
    [undefined, 1000], [1000, undefined], [0, NaN], [0, Infinity],
  ])("stops an inconsistent split %s + %s", (pre, post) => {
    const source = { ...partial(), amount: 1000, pre_payment_amount: pre, post_payment_amount: post };
    expect(() => stripeCreditNoteToInput(source, OPTS)).toThrow(/credit amount/i);
  });
  it("accepts every cent split and rejects a one-cent change on either side", () => {
    const note = { ...partial(), amount: 1000 };
    for (let pre = 0; pre <= note.amount; pre++) {
      const split = { ...note, pre_payment_amount: pre, post_payment_amount: note.amount - pre };
      const { input } = stripeCreditNoteToInput(split, OPTS);
      expect(computeTotals(input).taxInclusiveAmount).toBe(10);
      for (const delta of [-1, 1]) {
        for (const key of ["pre_payment_amount", "post_payment_amount", "amount"] as const) {
          const changed = { ...split, [key]: split[key] + delta };
          expect(() => stripeCreditNoteToInput(changed, OPTS)).toThrow(/credit amount/i);
        }
      }
    }
  });
  it.each(["xrechnung-ubl", "xrechnung-cii"] as const)("preserves partial and legacy credit amounts in %s", profile => {
    const ubl = profile === "xrechnung-ubl";
    for (const split of [{}, ...[0, 1, 499, 500, 501, 999, 1000].map(pre => ({
      amount: 1000, pre_payment_amount: pre, post_payment_amount: 1000 - pre,
    }))]) {
      const {input} = stripeCreditNoteToInput({...partial(), ...split}, {...OPTS, profile});
      const xml = (ubl ? generateXRechnungUBL : generateCii)(input);
      expect(validate(xml).valid).toBe(true);
      expect(computeTotals((ubl ? parseUbl(xml) : parseCiiInvoice(xml)).invoice).taxInclusiveAmount).toBe(10);
    }
  });
});
