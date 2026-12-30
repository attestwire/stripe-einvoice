import { describe, expect, it } from "vitest";
import { parseCiiInvoice, parseUbl } from "@attestwire/en16931";
import {
  stripeInvoiceToInput, stripeInvoiceToXml, stripeCreditNoteToInput, StripeMappingError,
} from "../src/index.js";
import { OPTS, stripeInvoice, stripeCreditNote } from "./fixtures.js";

const id = "txr_manual";
const rate = { id, percentage: 10 };
const tax = {
  tax_behavior: "exclusive", taxability_reason: "not_available", amount: 1000,
  taxable_amount: 10000, tax_rate_details: { tax_rate: id },
};
const line = { id: "il_manual", amount: 10000, quantity: 1, taxes: [tax] };
const source = stripeInvoice([line], { total: 11000, amount_remaining: 0 });
const opts = { ...OPTS, taxRates: { [id]: rate }, verifiedStandardVatRateIds: [id] as const };

describe("caller-confirmed manual Stripe VAT", () => {
  it("never infers VAT from a positive percentage alone", () => {
    expect(() => stripeInvoiceToXml(source, { ...OPTS, taxRates: opts.taxRates })).toThrow(/verifiedStandardVatRateIds/);
    expect(() => stripeInvoiceToXml(source, { ...opts, verifiedStandardVatRateIds: ["txr_other"] })).toThrow(StripeMappingError);
    expect(() => stripeInvoiceToXml(source, { ...opts, taxRates: undefined })).toThrow(/options.taxRates/);
  });

  it("uses an explicitly verified manual rate on invoices and credits", () => {
    const { xml } = stripeInvoiceToXml(source, opts);
    expect(parseUbl(xml).invoice.lines[0]).toMatchObject({ vatCategory: "S", vatRate: 10 });
    const expanded = { ...line, taxes: [{ ...tax, tax_rate_details: { tax_rate: rate } }] };
    const invoice = stripeInvoice([expanded], { total: 11000 });
    const cii = stripeInvoiceToXml(invoice, { ...opts, taxRates: undefined, profile: "xrechnung-cii" });
    expect(parseCiiInvoice(cii.xml).invoice.lines[0]).toMatchObject({ vatCategory: "S", vatRate: 10 });
    const credit = stripeCreditNote([{ ...line, tax_rates: [rate] }], { total: 11000 });
    const { input } = stripeCreditNoteToInput(credit, { ...opts, taxRates: undefined });
    expect(input.lines[0]).toMatchObject({ vatCategory: "S", vatRate: 10 });
  });

  it.each(["portion_standard_rated", "proportionally_rated", "not_collecting", "not_supported", "future_reason", "", "constructor"])(
    "does not override %s", taxability_reason => {
      const original = stripeInvoice([{ ...line, taxes: [{ ...tax, taxability_reason }] }], { total: 11000 });
      expect(() => stripeInvoiceToInput(original, opts)).toThrow(StripeMappingError);
    },
  );

  it.each([["reverse_charge", "AE"], ["zero_rated", "Z"], ["customer_exempt", "E"]])(
    "keeps the explicit %s decision", (taxability_reason, vatCategory) => {
      const original = stripeInvoice([{ ...line, taxes: [{ ...tax, taxability_reason, amount: 0 }] }], { total: 10000 });
      expect(stripeInvoiceToInput(original, opts).input.lines[0]).toMatchObject({ vatCategory, vatRate: 0 });
    },
  );

  it("refuses partial taxes and multiple tax records even when only one has an amount", () => {
    const partial = { ...tax, taxability_reason: "portion_standard_rated", amount: 0 };
    for (const taxes of [[tax, partial], [partial, tax], [{ ...tax, taxable_amount: 9999 }]]) {
      const original = stripeInvoice([{ ...line, taxes }], { total: 11000 });
      expect(() => stripeInvoiceToInput(original, opts)).toThrow(StripeMappingError);
    }
  });

  it.each([0, -1, Infinity, NaN])("rejects an unusable rate %s", percentage => {
    expect(() => stripeInvoiceToInput(source, { ...opts, taxRates: { [id]: { id, percentage } } })).toThrow(StripeMappingError);
  });

  it("rejects inherited approvals, mismatched IDs and malformed options", () => {
    const inherited = Object.assign(Object.create({ verifiedStandardVatRateIds: [id] }), OPTS, { taxRates: opts.taxRates });
    const inheritedArray = new Array(1);
    Object.setPrototypeOf(inheritedArray, [id]);
    for (const options of [
      inherited,
      { ...opts, taxRates: Object.create(opts.taxRates) },
      { ...opts, taxRates: { [id]: { ...rate, id: "txr_other" } } },
      { ...opts, verifiedStandardVatRateIds: inheritedArray },
      { ...opts, verifiedStandardVatRateIds: id },
    ]) expect(() => stripeInvoiceToInput(source, options)).toThrow(StripeMappingError);
  });
});

it("does not override known sales tax, conflicting percentages or inherited rate details", () => {
  for (const other of [
    { ...rate, tax_type: "sales_tax" },
    { ...rate, percentage: 19 },
    Object.create(rate),
  ]) {
    const enriched = { ...line, tax_rates: [rate] };
    const invoice = stripeInvoice([enriched], { total: 11000 });
    expect(() => stripeInvoiceToInput(invoice, { ...opts, taxRates: { [id]: other } })).toThrow(StripeMappingError);
  }
});

it("does not opt into a different line by sharing the percentage", () => {
  const unknown = { ...tax, tax_rate_details: { tax_rate: { id: "txr_other", percentage: 10 } } };
  const second = { ...line, id: "il_other", taxes: [unknown] };
  expect(() => stripeInvoiceToXml(stripeInvoice([line, second], { total: 22000 }), opts)).toThrow(/line 2/);
});
