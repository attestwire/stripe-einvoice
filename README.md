# @attestwire/stripe-einvoice

**Turn a Stripe invoice or credit note into the XML your customer requested.** Check the buyer, dates and totals before you send the file. If a blocking rule fails, use the suggested fix and check the export again.

The package creates XRechnung XML or the XML inside a Factur-X or ZUGFeRD invoice. It checks the data on your server for free. No Attestwire key is required. Fetching invoices from Stripe still contacts Stripe. The [optional PDF service](#optional-the-hosted-pdf) sends invoice data to Attestwire.

Confirm the buyer’s requirements and supply any missing seller, payment or buyer details from trusted records. A successful check cannot guarantee acceptance. Recheck your examples after updating the engine because the rules can change.

[Try free examples](https://attestwire.com/start?via=stripe) · [Compare validator results](https://attestwire.com/validator-benchmark?via=stripe)

## What changed in 0.3.1

Version 0.3.1 stops an export if Stripe lists a separate shipping charge or a pretax credit the adapter cannot apply. Earlier versions could leave out shipping or overstate the amount due after a credit. Check affected invoices and credit notes against Stripe before sending. Use a billing tool that includes those amounts. Ordinary line discounts and free shipping still work.

## Install

```bash
npm install @attestwire/stripe-einvoice stripe @attestwire/en16931
```

Use Node.js 20 or later for these examples. They use the Stripe SDK on your server. Set `STRIPE_SECRET_KEY` there and start with a test key. If you already have the Stripe data as JSON, the adapter also works without the Stripe SDK.

## Export an invoice

Replace the example seller and payment details. Set `timeZone` to the zone used on your Stripe invoices. For example, a timestamp of 22:30 UTC on 31 March 2026 is already 1 April in Paris. If you omit the option, the adapter uses UTC.

Run `exportInvoice` with a finalized Stripe invoice ID. Review any warnings and compare the XML with the original before sending. The code saves the XML on your server using the Stripe invoice ID as the filename.

```ts
import { writeFileSync } from "node:fs";
import Stripe from "stripe";
import { stripeInvoiceToXml } from "@attestwire/stripe-einvoice";

const stripe = new Stripe(process.env.STRIPE_SECRET_KEY!);

async function ratesFor(lines: Array<Stripe.InvoiceLineItem | Stripe.CreditNoteLineItem>) {
  const ids = new Set(lines.flatMap(line => (line.taxes ?? [])
    .map(t => t.tax_rate_details?.tax_rate)
    .filter((id): id is string => typeof id === "string")));
  return Object.fromEntries(await Promise.all([...ids].map(async id => [id, await stripe.taxRates.retrieve(id)])));
}

export async function exportInvoice(invoiceId: string) {
  const invoice = await stripe.invoices.retrieve(invoiceId);

  // Fetch every page so the export includes every line.
  const lines = [];
  for await (const line of stripe.invoices.listLineItems(invoiceId, { limit: 100 })) lines.push(line);

  const taxRates = await ratesFor(lines);

  // Validates first (validateInput), then generates. Throws with every rule,
  // business term and fix if the invoice does not satisfy the profile.
  const { input, xml, notes } = stripeInvoiceToXml(
    { ...invoice, lines: { data: lines, has_more: false } },
    {
      timeZone: "Europe/Paris",
      seller: {
        name: "Your Company GmbH",
        vatId: "DE123456789",
        address: { line1: "Musterstraße 1", city: "Berlin", postalCode: "10115", countryCode: "DE" },
        electronicAddress: { schemeId: "EM", value: "invoices@yourcompany.example" },
        contact: { name: "Accounts", email: "invoices@yourcompany.example", phone: "+49 30 1234567" },
      },
      payment: { meansCode: "58", iban: "DE02120300000000202051" }, // SEPA credit transfer
      // BT-10, required by XRechnung: the buyer's Leitweg-ID (public sector) or
      // the reference they gave you. Or set metadata.buyer_reference in Stripe.
      buyerReference: invoice.metadata?.buyer_reference,
      taxRates,
    },
  );

  for (const note of notes) console.warn(note);
  writeFileSync(`${invoice.id}.xml`, xml);
  return input;
}
```

### From a webhook

```ts
import { invoiceFinalizedEventToXml } from "@attestwire/stripe-einvoice";

app.post("/webhooks/stripe", async (req, res) => {
  const event = stripe.webhooks.constructEvent(req.rawBody, req.headers["stripe-signature"], endpointSecret);
  if (event.type !== "invoice.finalized") return res.sendStatus(200);

  // Use exportInvoice(event.data.object.id) above if lines or tax rates are missing.
  const { xml, profile } = invoiceFinalizedEventToXml(event, options);
  // ... store xml, attach to the invoice record, send to the buyer, etc.
  res.sendStatus(200);
});
```

`invoiceFinalizedEventToXml` and `stripeInvoiceToXml` run **only** the local
engine: mapping, `validateInput`, then `generateXRechnungUBL` or `generateCii`
depending on `profile`. Nothing is sent anywhere. A fatal validation finding
throws before anything is generated, with every failing rule, the business
term it constrains, and the fix.

For CII instead of UBL, pass `profile: "xrechnung-cii"` (XRechnung, CII
syntax) or `profile: "facturx-en16931"` (the CII payload of a Factur-X /
ZUGFeRD PDF). **This library writes the Factur-X XML, not the PDF** — see
[Optional: the hosted PDF](#optional-the-hosted-pdf) below, or embed the XML
yourself with a PDF/A-3 tool of your choice.

## What Stripe doesn't know, and how to supply it

Pass these as `options` to every function in this package:

| Missing from Stripe | Option | Why |
| --- | --- | --- |
| Your legal name, address, VAT ID, contact | `seller: Party` | Stripe has your account name and country, not the seller block BG-4/BG-5/BG-6 requires. |
| How to pay you | `payment: PaymentInstructions` | XRechnung requires payment instructions (BG-16, rule BR-DE-1) — e.g. `{ meansCode: "58", iban }`. |
| The buyer reference | `buyerReference` | XRechnung requires BT-10 (BR-DE-15). For a German public-sector buyer this is their Leitweg-ID. Falls back to `metadata.buyer_reference` on the Stripe object. |
| Peppol participant IDs | `seller.electronicAddress` / `buyer.electronicAddress` | `{ schemeId, value }` — e.g. a German seller's Leitweg-ID scheme `"9930"`, or scheme `"EM"` with an email address (what this package defaults the buyer to, from `customer_email`). |
| VAT exemption reason text | `vatExemptionReasons` | BT-120. Category `E` (exempt) has no standard wording and needs one per BR-E-10; `AE`/`K`/`G`/`O` get sensible defaults from the engine. |
| Tax rate percentages | `taxRates` | Stripe states a line's tax **amount**, not its percentage — that's on the `TaxRate` object. Use `ratesFor` above or pass the rates you already have, keyed by Stripe rate ID. |

Nothing is invented on your behalf: a missing customer name or address goes
through as an empty string, and `validateInput` (or the throw from
`stripeInvoiceToXml`) reports the exact rule — BR-07, BR-11, BR-DE-8, and so
on — rather than silently passing with a placeholder.

## Subscription changes

When a customer switches plans, Stripe may subtract unused time from the new charge. The adapter uses a negative quantity and a positive unit price for that credit. For example, a €100 charge and a €30 credit give a €70 subtotal before tax. Check the subtotal and amount due against Stripe. If they differ, review the returned `notes` before sending. If the whole invoice is a credit and nothing is due, the adapter stops so you can check the customer balance in Stripe.

## How it maps

| EN 16931 | From Stripe |
|---|---|
| BT-1 invoice number | `number` (a draft has none, so drafts are refused) |
| BT-2 issue date | `effective_at` first, then `status_transitions.finalized_at` on invoices, then `created` |
| BT-9 due date | `due_date` |
| BT-44 / BG-8 buyer | `customer_name`, `customer_address` |
| BT-48 buyer VAT ID | the `eu_vat` entry in `customer_tax_ids`, else any `*_vat` |
| BT-49 buyer electronic address | `customer_email`, scheme `EM` |
| BT-129 / BT-146 quantity, net price | `quantity_decimal`, `pricing.unit_amount_decimal` (tax-exclusive); `taxable_amount ÷ quantity` (tax-inclusive) |
| BT-149 base quantity | the line quantity, when the unit amount does not multiply out to the line amount (package or tiered pricing) |
| BG-27 line allowance | the line's `discount_amounts` (tax-exclusive lines) |
| BT-151 / BT-152 VAT category, rate | `taxability_reason` and the tax rate's `percentage` |
| BG-26 line period | the line's `period` |
| BT-113 paid amount | `total − amount_remaining`: includes payments and customer balance applied after tax |

VAT categories: `standard_rated` and `reduced_rated` become S, `zero_rated`
becomes Z, `reverse_charge` becomes AE, the `*_exempt` reasons become E, and
`not_subject_to_tax` becomes O. An exempt (E) line also needs
`vatExemptionReasons: { E: "…" }` (BR-E-10). The invoice's own
`customer_tax_exempt` snapshot (`"none"` / `"exempt"` / `"reverse"`) is
cross-checked against the lines' own categories, and a mismatch — Stripe
recorded the customer as reverse-charge but no line came out AE — is
returned as a `note`, not silently dropped.

## What it refuses, and why

`stripeInvoiceToInput` / `stripeCreditNoteToInput` throw `StripeMappingError`
with the reason when:

- **Stripe lists shipping separately and charges for it.** The XML would omit that charge.
- **A pretax credit is unsupported or a discount differs from the line discounts.** The XML could show the wrong total. See [what changed in 0.3.1](#what-changed-in-031).
- **the currency has three decimals** (BHD, JOD, KWD, OMR, TND). EN 16931
  amounts have two, and this package won't round money. Zero-decimal
  currencies such as JPY are read in whole units.
- **the amount due includes a previous debt.** EN 16931 has nowhere to carry
  a balance from another invoice.
- **the invoice or credit note is a draft / has no number.**
- **a line has no tax information.** Every EN 16931 line needs a VAT category,
  zero-rated and reverse-charge lines included. Use Stripe Tax or tax rates.
- **a line has two taxes.** An EN 16931 line carries one rate. Split the item.
- **a taxability reason has no single category**, such as `not_collecting`,
  `portion_*` or `proportionally_rated`.
- **the invoice has more lines than are embedded.** Fetch them all with
  `stripe.invoices.listLineItems()` (or `creditNotes.listLineItems()`) first.

## Credit notes

A Stripe credit note links to the original invoice. Expand that link to use the buyer’s details as billed, even if the customer’s account has since changed. The adapter also copies the invoice number and issue date so the buyer can match the credit.

Add this function to the invoice example above. Pass the issued credit note ID and your seller, payment, buyer reference and time zone options. It retrieves the note, invoice, lines and tax rates from Stripe. The XML stays on your server.

```ts
import { stripeCreditNoteToInput, type StripeMappingOptions } from "@attestwire/stripe-einvoice";
import { generateXRechnungUBL, validateInput } from "@attestwire/en16931";

export async function exportCredit(id: string, options: StripeMappingOptions) {
  const note = await stripe.creditNotes.retrieve(id, { expand: ["invoice"] });
  const lines = [];
  for await (const line of stripe.creditNotes.listLineItems(id, { limit: 100 })) lines.push(line);
  const { input, notes } = stripeCreditNoteToInput(
    { ...note, lines: { data: lines } },
    { ...options, profile: "xrechnung-ubl", taxRates: await ratesFor(lines) },
  );
  const result = validateInput(input);
  if (!result.valid) throw new Error(result.errors.map(e => e.message + " " + e.fix).join("\n"));
  for (const warning of notes) console.warn(warning);
  writeFileSync(`${note.id}.xml`, generateXRechnungUBL(input));
}
```

If you already have the invoice, pass it as `options.originalInvoice` with the unexpanded credit note. If the reference or buyer differs, retrieve the original invoice again and check the invoice ID, customer and currency. Retry and confirm the XML names the correct buyer and original invoice. A credit note uses document code 381. Keep the credited amounts positive.

## Optional: the hosted PDF

If your customer needs a readable PDF with the invoice XML inside, use `requestFacturXPdf`. It sends mapped invoice data to Attestwire. Use it only with permission. Each successful request uses one document.

Use the `input` returned by `exportInvoice` after you review the mapped details.

[Get a free API key](https://attestwire.com/pricing?via=stripe#keyform) for a watermarked preview. Set `ATTESTWIRE_API_KEY` on your server. Use the preview to check the layout before sending. Solo removes the watermark for €9 a month plus applicable tax and includes 1,000 documents per month. It renews monthly until cancelled. You can keep generating XML locally for free.

```ts
import { requestFacturXPdf } from "@attestwire/stripe-einvoice";
import { validateInput } from "@attestwire/en16931";

// Inside exportInvoice, after mapping the Stripe invoice
const facturxInput = { ...input, profile: "facturx-en16931" as const };
if (validateInput(facturxInput).valid) {
  const pdf = await requestFacturXPdf(facturxInput, { apiKey: process.env.ATTESTWIRE_API_KEY! });
  writeFileSync(`${invoice.id}.pdf`, pdf);
}
```

The helper accepts `profile: "facturx-en16931"` and returns the PDF bytes. The PDF includes the CII XML as `factur-x.xml`. Review the result before sending. See the [PDF request limits and error codes](https://api.attestwire.com/docs#facturx-pdf).

## API

```ts
stripeInvoiceToInput(invoice, options): { input: InvoiceInput; notes: string[] }
stripeCreditNoteToInput(creditNote, options): { input: InvoiceInput; notes: string[] }
stripeInvoiceToXml(invoice, options): { input, xml, profile, syntax, notes }
invoiceFinalizedEventToXml(event, options): { input, xml, profile, syntax, notes }
requestFacturXPdf(input, { apiKey, origin?, fetch? }): Promise<Uint8Array>
```

All the Stripe-shaped types (`StripeInvoice`, `StripeInvoiceLine`,
`StripeCreditNote`, `StripeMappingOptions`, …) and `StripeMappingError` /
`HostedApiError` are exported too. See the source doc-comments in
[`src/mapping.ts`](src/mapping.ts), [`src/webhook.ts`](src/webhook.ts) and
[`src/hosted.ts`](src/hosted.ts) for the full field-by-field reasoning —
they're written to be read.

## Scope

**In scope:** mapping a finalized Stripe invoice or credit note to an EN 16931
`InvoiceInput`; local, free generation and validation of XRechnung UBL and
Factur-X/XRechnung CII XML; a webhook helper; an optional hosted-API PDF
helper.

**Not in scope:**

- **Creating a PDF offline.** To keep the invoice local, embed the generated CII XML with your own PDF/A-3 software.
- **Transmission.** Nothing is sent to a buyer, a Peppol access point or
  Chorus Pro. This package produces the document; delivery is yours.
- **More than one tax jurisdiction per line**, or two taxes on one line — an
  EN 16931 line has exactly one VAT category and rate.
- **Stripe invoices in more than one currency mismatch** — VAT reporting in a
  currency other than the invoice's own (BT-6/BT-111) needs an exchange rate
  Stripe does not carry; supply `vatAccountingCurrency` /
  `taxAmountInAccountingCurrency` on the mapped `input` yourself if you need
  it.

## Development

```bash
npm install
npm test          # vitest run
npm run typecheck
npm run build      # tsc
```

## Related

- [`@attestwire/en16931`](https://github.com/attestwire/en16931): the rule
  engine this package maps Stripe invoices into.
- [Rule reference](https://attestwire.com/rules/): one page per rule, with the
  reason and the fix.
- [Attestwire API docs](https://api.attestwire.com/docs): the hosted
  validate/generate API `requestFacturXPdf` calls.

## License

MIT.

## Trademark

"Attestwire"™ and the Attestwire logo are trademarks of this project's owner. The
MIT license covers the code and grants no trademark rights. You may say your
integration uses this package, or is built on it; you may not name or brand a
product or service "Attestwire", or imply that we endorse yours.
