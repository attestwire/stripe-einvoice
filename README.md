# @attestwire/stripe-einvoice

**Turn a Stripe invoice or credit note into the XML your customer requested.** Check the buyer, dates and totals before you send the file. If a blocking rule fails, use the suggested fix and check the export again.

The package creates XRechnung XML or the XML inside a Factur-X or ZUGFeRD invoice. It checks the data on your server for free. No Attestwire key is required. Fetching invoices from Stripe still contacts Stripe. The [optional PDF service](#optional-the-hosted-pdf) sends invoice data to Attestwire.

Confirm the buyer’s requirements and supply any missing seller, payment or buyer details from trusted records. A successful check cannot guarantee acceptance. Recheck your examples after updating the engine because the rules can change.

[Try free examples](https://attestwire.com/start?via=stripe) · [Compare validator results](https://attestwire.com/validator-benchmark?via=stripe)

## Check a fictional invoice first

See whether the XML asks for the right amount. Run these commands in a Node.js project with Node 20 or later. You do not need Stripe credentials. After installation, the example runs locally and sends nothing.

```sh
npm install @attestwire/stripe-einvoice
node node_modules/@attestwire/stripe-einvoice/examples/check.mjs
```

You should see **Example passed**. The example checks a €100 service plus €19 VAT. Both the total and the unpaid balance should be €119. Open [the example](examples/check.mjs) to see the Stripe fields and the two amounts it checks.

## Use your own data

If you have the complete Stripe record as JSON, call `stripeInvoiceToXml` with your own seller, payment and buyer information. To fetch a record from Stripe, install the SDK and the engine for the examples below. Set `STRIPE_SECRET_KEY` on your server. Use a test key first.

```sh
npm install stripe @attestwire/en16931
```

**Upgrading to 0.4.0?** The exporter stops if Stripe’s payment or credit figures disagree. Refresh the invoice and credit notes from Stripe, then check the balance before you retry.  Recheck earlier exports that include separate shipping, pretax credits, UGX or ISK amounts. Compare the total, payments and balance with Stripe before sending. Earlier versions could omit charges or show the wrong amount. Version 0.3.1 began stopping exports with separate shipping charges or unsupported pretax credits. Free shipping and ordinary line discounts still work.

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

  // Use a complete embedded list. Otherwise fetch every page, starting at the first.
  const lines = invoice.lines.has_more === false ? invoice.lines.data : [];
  if (invoice.lines.has_more !== false) {
    for await (const line of stripe.invoices.listLineItems(invoiceId, { limit: 100 })) lines.push(line);
  }

  const taxRates = await ratesFor(lines);

  // Validates first (validateInput), then generates. Throws with every rule,
  // business term and fix if the invoice does not satisfy the profile.
  const { input, xml, notes } = stripeInvoiceToXml(
    { ...invoice, lines: { ...invoice.lines, data: lines, has_more: false } },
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

Use your existing webhook handler with the raw request body, endpoint secret and mapping options. Keep the original finalized event. Fetching the invoice again can return a newer balance. If details are missing, reconcile the complete record with that event before you export it.

Implement `enqueueOnce` in your own durable queue. Use the event ID to prevent retries from creating duplicate jobs. Acknowledge delivery only after saving the event. In your worker, supply the mapping options and implement `saveForReviewOnce` with the same ID. Hold failed jobs for correction and review any notes before sending.

```ts
import { invoiceFinalizedEventToXml } from "@attestwire/stripe-einvoice";

app.post("/webhooks/stripe", async (req, res) => {
  const event = stripe.webhooks.constructEvent(req.rawBody, req.headers["stripe-signature"], endpointSecret);
  if (event.type !== "invoice.finalized") return res.sendStatus(200);

  await enqueueOnce(event.id, event);
  res.sendStatus(200);
});

// Run this separately in your queue worker.
async function processInvoice(event, options) {
  const { xml, profile, notes } = invoiceFinalizedEventToXml(event, options);
  await saveForReviewOnce(event.id, { xml, profile, notes });
}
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

## Check the balance before sending

A payment, a credit note and an amount carried to the next bill affect the balance differently. If a credit note reduced the original amount before payment, use the original `invoice.finalized` snapshot and export the credit note separately. For an overpayment or a balance carried forward, review the customer balance in Stripe. Use a billing tool that shows the separate adjustment.

Stripe can round tax by line while the invoice standard rounds by tax rate. When the source amounts reconcile, the adapter can record a rounding adjustment (BT-114) to preserve the balance. Review the note and compare the adjusted amount due with Stripe. Unexplained differences stop the export.

If a manual rate has `taxability_reason: "not_available"`, confirm the VAT category first. Only for a verified positive standard VAT rate, supply its exact ID as `verifiedStandardVatRateIds: ["txr_replace_with_your_verified_id"]` and its percentage in `taxRates`. A percentage alone cannot tell you which category applies.

## What it refuses, and why

`stripeInvoiceToInput` / `stripeCreditNoteToInput` throw `StripeMappingError`
with the reason when:

- **Stripe lists shipping separately and charges for it.** The XML would omit that charge.
- **A pretax credit is unsupported or a discount differs from the line discounts.** The XML could show the wrong total. Compare each discount with Stripe.
- **the currency has three decimals** (BHD, JOD, KWD, OMR, TND). EN 16931
  amounts have two, and this package won't round money. Zero-decimal
  currencies such as JPY are read in whole units. Stripe represents UGX and ISK in hundredths. For example, 10000 represents 100 UGX.
- **the amount due includes a previous debt.** EN 16931 has nowhere to carry
  a balance from another invoice.
- **the invoice or credit note is a draft / has no number.**
- **A line belongs to another document, currency or Stripe mode.** Equal totals can hide a mix-up. Fetch every page again with the same document ID in the same Stripe mode.
- **A taxable line has a conflicting tax type or percentage.** Check the rate in Stripe. Sales tax cannot be exported as VAT.
- **a line has no tax information.** Every EN 16931 line needs a VAT category,
  zero-rated and reverse-charge lines included. Use Stripe Tax or tax rates.
- **A line has multiple nonzero taxes or a manual rate with other tax entries.** Check each tax in Stripe and split the item if it needs more than one VAT rate.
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
  const invoice = note.invoice;
  if (!invoice || typeof invoice === "string") throw new Error("Expand the original invoice to check the credited items.");
  const lines = note.lines.has_more === false ? note.lines.data : [];
  if (note.lines.has_more !== false) {
    for await (const line of stripe.creditNotes.listLineItems(id, { limit: 100 })) lines.push(line);
  }
  if (invoice.lines.has_more && lines.some(line => line.invoice_line_item != null)) {
    const data: Stripe.InvoiceLineItem[] = [];
    for await (const line of stripe.invoices.listLineItems(invoice.id, { limit: 100 })) data.push(line);
    invoice.lines = { ...invoice.lines, data, has_more: false };
  }
  const { input, notes } = stripeCreditNoteToInput(
    { ...note, lines: { ...note.lines, data: lines, has_more: false } },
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
