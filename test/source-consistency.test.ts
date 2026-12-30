import { describe, expect, it } from "vitest";
import { invoiceFinalizedEventToXml, stripeInvoiceToInput, stripeInvoiceToXml, stripeCreditNoteToInput } from "../src/index.js";
import { exclusiveLines, OPTS, stripeCreditNote, stripeInvoice } from "./fixtures.js";

const invoice = stripeInvoice(exclusiveLines, { total: 11834, status: "open" });
const original = { ...invoice, object: "invoice", livemode: true };
const items = exclusiveLines.map(line => ({
  ...line, invoice: original.id, currency: "eur", livemode: true, object: "line_item",
}));
const credit = {
  ...stripeCreditNote([], { invoice: original, total: 11834, status: "issued" }),
  object: "credit_note", livemode: true,
  lines: { data: exclusiveLines.map(line => ({
    ...line, id: "cnli_" + line.id, invoice_line_item: line.id,
    livemode: true, object: "credit_note_line_item",
  })) },
};

describe("equal totals cannot prove that Stripe records belong together", () => {
  it("accepts matching records, including nullable line references", () => {
    const lines = { data: [items[0]!, { ...items[1]!, invoice: null, currency: "EUR" }] };
    expect(stripeInvoiceToXml({ ...original, lines }, OPTS).xml).toContain("ACME-0042");
    expect(stripeCreditNoteToInput(credit, OPTS).input.invoiceTypeCode).toBe("381");
  });

  it.each([{ invoice: "in_other" }, { currency: "jpy" }, { livemode: false },
    { object: "credit_note_line_item" }])("refuses a mixed invoice page %j", change => {
    const lines = { data: [items[0]!, { ...items[1]!, ...change }] };
    expect(() => stripeInvoiceToXml({ ...original, lines }, OPTS)).toThrow(/line.*match/i);
  });

  it.each([{ invoice_line_item: "il_wrong" }, { livemode: false },
    { object: "line_item" }])("refuses a mixed credit page %j", change => {
    const lines = { data: [{ ...credit.lines.data[0]!, ...change }, credit.lines.data[1]!] };
    expect(() => stripeCreditNoteToInput({ ...credit, lines }, OPTS)).toThrow(/line.*match/i);
  });

  it.each([{ invoice: "in_other" }, { currency: "usd" }, { livemode: false },
    { object: "credit_note_line_item" }])("checks the source of the credited item %j", change => {
    const lines = { data: [{ ...items[0]!, ...change }, items[1]!] };
    const invoice = { ...original, lines };
    expect(() => stripeCreditNoteToInput({ ...credit, invoice }, OPTS)).toThrow(/line.*match/i);
  });

  it("uses credit line mode to check original lines when both parents omit it", () => {
    const lines = { data: items.map(line => ({ ...line, livemode: false })) };
    const invoice = { ...original, livemode: undefined, lines };
    expect(() => stripeCreditNoteToInput({ ...credit, livemode: undefined, invoice }, OPTS)).toThrow(/line.*match/i);
  });

  it("checks the event mode against fetched items when the invoice omits it", () => {
    const object = { ...original, livemode: undefined, lines: { data: items } };
    const event = { type: "invoice.finalized", livemode: false, data: { object } };
    expect(() => invoiceFinalizedEventToXml(event, OPTS)).toThrow(/mode/);
    expect(invoiceFinalizedEventToXml({ ...event, livemode: true }, OPTS).xml).toContain("ACME-0042");
    expect(object.livemode).toBeUndefined();
  });

  it("requires a complete original invoice to verify a credited item", () => {
    const invoice = { ...original, lines: { data: [items[0]!], has_more: true } };
    expect(() => stripeCreditNoteToInput({ ...credit, invoice }, OPTS)).toThrow(/listLineItems.*invoice: invoice.id.*options.originalInvoice/);
    const originalInvoice = { ...invoice, lines: { data: items } };
    expect(stripeCreditNoteToInput({ ...credit, invoice: invoice.id }, { ...OPTS, originalInvoice })
      .input.invoiceTypeCode).toBe("381");
  });

  it("keeps custom credits independent of invoice item IDs", () => {
    const lines = { data: credit.lines.data.map(line => ({ ...line, invoice_line_item: null })) };
    expect(stripeCreditNoteToInput({ ...credit, lines }, OPTS).input.invoiceTypeCode).toBe("381");
  });

  it("rejects a live invoice in a test event", () => {
    const event = { type: "invoice.finalized", livemode: false, data: { object: original } };
    expect(() => invoiceFinalizedEventToXml(event, OPTS)).toThrow(/mode/);
  });

  it.each(["draft", "void"])("rejects a %s original on an issued credit", status => {
    expect(() => stripeCreditNoteToInput({ ...credit, invoice: { ...original, status } }, OPTS)).toThrow(/finalized/);
  });

  it("rejects a test invoice paired with a live credit note", () => {
    const note = { ...credit, invoice: { ...original, livemode: false } };
    expect(() => stripeCreditNoteToInput(note, OPTS)).toThrow(/original invoice/i);
  });

  it("does not treat sales tax as VAT even with the same percentage", () => {
    const line = items[0]!;
    const taxes = [{ ...line.taxes![0]!, tax_rate_details: {
      tax_rate: { id: "txr_de19", percentage: 19, tax_type: "sales_tax" },
    } }];
    const lines = { data: [{ ...line, taxes }, items[1]!] };
    expect(() => stripeInvoiceToXml({ ...original, lines }, OPTS)).toThrow(/VAT/);
  });

  it.each([1789000000000, 1789000000.1, -125000000000])("rejects invalid issue timestamp %s", effective_at => {
    expect(() => stripeInvoiceToInput({ ...original, effective_at }, OPTS)).toThrow(/timestamp/i);
  });
});
