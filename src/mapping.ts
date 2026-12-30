/**
 * A Stripe invoice or credit note → an EN 16931 `InvoiceInput`, ready for
 * `generateXRechnungUBL`, `generateCii` and `validateInput`.
 *
 * Adapted from `@attestwire/en16931`'s `examples/stripe/stripe-to-en16931.ts`
 * recipe (read that file's comments for the original rationale) and packaged
 * so it can be depended on, versioned and tested on its own rather than
 * copy-pasted. The Stripe shapes below are the subset this reads. They accept
 * both the SDK's objects (`stripe` 22, API 2026-08-26.dahlia) and raw API JSON
 * such as a webhook payload, where the decimal fields are strings rather than
 * the SDK's `Decimal`.
 *
 * WHAT STRIPE DOES NOT KNOW, and you must pass in: the seller (Stripe has your
 * account name and country, not your address or VAT number as they must appear
 * on the invoice) and the payment instructions (BG-16, which XRechnung
 * requires by BR-DE-1). See the package README's "What Stripe doesn't know"
 * section.
 *
 * THE DECISIONS, stated here so you can disagree with them in one place:
 *
 * 1. Amounts are Stripe's integer minor units (cents, or whole yen for a
 *    zero-decimal currency). Nothing is re-derived from a rounded decimal. A
 *    tax-exclusive line keeps its unit price and quantity when they multiply
 *    out to the line amount, and otherwise states the line amount as the
 *    price of that quantity (BT-149), so package and tiered pricing stay
 *    exact. Its Stripe discount becomes a line allowance (BG-27). A
 *    tax-inclusive line has no net unit price in Stripe at all, so its net
 *    price is the line's `taxable_amount` divided by the quantity, at 8
 *    decimals, and any discount is already inside it.
 * 2. One VAT rate per line. EN 16931 cannot express two taxes on one line, so
 *    a line with two non-zero taxes is refused rather than summed.
 * 3. Nothing is invented. A missing customer name or address reaches the
 *    validator as an empty string, which reports the exact rule (BR-07,
 *    BR-10, BR-DE-8…) instead of this file substituting a placeholder that
 *    passes.
 * 4. Stripe's own total is compared with the total the engine computes, and a
 *    difference is accepted only after the source lines and taxes reconcile.
 *    BT-114 discloses VAT rounding so the original payments and amount due
 *    survive generation. Unexplained differences stop the export.
 * 5. A Stripe credit note (a separate object from an invoice) maps through the
 *    same line logic, with `invoiceTypeCode: "381"` and amounts stated
 *    positively. The buyer snapshot comes from the original invoice.
 * 6. Use the Stripe issue date in the billing time zone, UTC by default.
 *    A negative invoice adjustment uses a negative quantity and positive price.
 *
 * Out of scope: invoices in more than one tax jurisdiction per line, and
 * writing the Factur-X PDF (this library reads Factur-X PDFs but does not
 * write them; `generateCii` gives you the XML a PDF/A-3 tool embeds, or see
 * `./hosted.js` for the hosted API's PDF).
 */

import {
  computeTotals,
  lineNetAmount,
  type InvoiceInput,
  type InvoiceLine,
  type Party,
  type PaymentInstructions,
  type PostalAddress,
  type PrecedingInvoiceReference,
  type Profile,
  type VatCategory,
} from "@attestwire/en16931";

// --- the Stripe subset this reads --------------------------------------------

/** A decimal as raw JSON sends it (a string) or as the SDK types it (`Decimal`). */
export type StripeDecimal = string | { toString(): string };

export interface StripeAddress {
  line1?: string | null;
  line2?: string | null;
  city?: string | null;
  postal_code?: string | null;
  state?: string | null;
  country?: string | null;
}

export interface StripeTaxRate {
  id: string;
  tax_type?: string | null;
  percentage: number;
}

export interface StripeLineTax {
  amount: number;
  /** "exclusive" or "inclusive"; typed as string because the SDK types it as an open union. */
  tax_behavior: string;
  taxability_reason: string;
  taxable_amount: number | null;
  tax_rate_details?: { tax_rate: string | StripeTaxRate } | null;
}

interface PretaxCredit {
  amount: number;
  type: string;
}

interface ShippingFields {
  amount_shipping?: number;
  shipping_cost?: {
    amount_subtotal?: number;
    amount_tax?: number;
    amount_total?: number;
  } | null;
}

export interface StripeInvoiceLine {
  object?: string;
  livemode?: boolean;
  invoice?: string | null;
  currency?: string;
  /** On a credit note this identifies the original item, unless the credit is custom. */
  invoice_line_item?: string | null;
  pretax_credit_amounts?: PretaxCredit[] | null;
  id: string;
  description?: string | null;
  amount: number;
  quantity?: number | null;
  quantity_decimal?: StripeDecimal | null;
  pricing?: { unit_amount_decimal?: StripeDecimal | null } | null;
  /** Credit-note lines also provide an aggregate discount. */
  discount_amount?: number;
  discount_amounts?: { amount: number }[] | null;
  taxes?: StripeLineTax[] | null;
  tax_rates?: StripeTaxRate[] | null;
  period?: { start: number; end: number } | null;
}

type StripeCustomerRef = string | { id: string } | null;

export interface StripeInvoice extends ShippingFields {
  object?: string;
  livemode?: boolean;
  status?: string | null;
  amount_due?: number;
  amount_paid?: number;
  starting_balance?: number;
  ending_balance?: number | null;
  pre_payment_credit_notes_amount?: number;
  amount_overpaid?: number;
  total_pretax_credit_amounts?: PretaxCredit[] | null;
  customer?: StripeCustomerRef;
  effective_at?: number | null;
  id: string;
  number: string | null;
  created: number;
  status_transitions?: { finalized_at?: number | null } | null;
  due_date?: number | null;
  currency: string;
  description?: string | null;
  customer_name?: string | null;
  customer_email?: string | null;
  customer_address?: StripeAddress | null;
  customer_tax_ids?: { type: string; value: string | null }[] | null;
  /**
   * The customer's tax status as Stripe Tax saw it when the invoice was
   * finalized: `"none"`, `"exempt"` or `"reverse"`. Informational only — this
   * recipe categorises each *line* from its own `taxes[].taxability_reason`,
   * which is what Stripe Tax actually computed, and cross-checks this field
   * only to raise a note if the two disagree (see `notes`).
   */
  customer_tax_exempt?: string | null;
  lines: { data: StripeInvoiceLine[]; has_more?: boolean; total_count?: number | null };
  total: number;
  /** What is still owed. Card payments, customer balance and credits have been taken off. */
  amount_remaining: number;
  metadata?: Record<string, string> | null;
}

/** A Stripe credit note line. Assumed to carry the same tax shape as an invoice line — see decision 5 above. */
export type StripeCreditNoteLine = StripeInvoiceLine;

/** A Stripe credit note: its own object, not an invoice with a negative amount. */
export interface StripeCreditNote extends ShippingFields {
  object?: string;
  livemode?: boolean;
  /** Native Stripe totals. Older snapshots may omit the payment split entirely. */
  amount?: number;
  pre_payment_amount?: number;
  post_payment_amount?: number;
  pretax_credit_amounts?: PretaxCredit[] | null;
  id: string;
  number: string | null;
  /** Expand invoice to read the buyer as billed. Otherwise supply options.originalInvoice. */
  invoice?: string | StripeInvoice | null;
  customer?: StripeCustomerRef;
  status?: string;
  created: number;
  effective_at?: number | null;
  currency: string;
  memo?: string | null;
  reason?: string | null;
  customer_name?: string | null;
  customer_email?: string | null;
  customer_address?: StripeAddress | null;
  customer_tax_ids?: { type: string; value: string | null }[] | null;
  lines: { data: StripeCreditNoteLine[]; has_more?: boolean; total_count?: number | null };
  total: number;
  metadata?: Record<string, string> | null;
}

// --- options and result ------------------------------------------------------

export interface StripeMappingOptions {
  /** Billing calendar for all timestamps. Use an IANA zone such as Europe/Paris. Default UTC. */
  timeZone?: string;
  /** You, as the invoice must name you: legal name, VAT ID, address. */
  seller: Party;
  /** BG-16. XRechnung requires it (BR-DE-1); e.g. `{ meansCode: "58", iban }`. */
  payment: PaymentInstructions;
  /** Default `xrechnung-ubl`. Use `xrechnung-cii` or `facturx-en16931` for CII. */
  profile?: Profile;
  /**
   * BT-10. A German public-sector buyer's Leitweg-ID, or any reference a
   * business buyer gave you. Falls back to `metadata.buyer_reference` on the
   * Stripe invoice. XRechnung requires it (BR-DE-15).
   */
  buyerReference?: string;
  /** Tax rates by ID. Stripe can send a rate ID without the percentage. */
  taxRates?: Record<string, StripeTaxRate>;
  /**
   * Only for a single manual Stripe tax with taxability_reason "not_available".
   * List a rate ID only after confirming that the tax is positive standard VAT
   * (category S). A positive percentage alone does not establish VAT.
   */
  verifiedStandardVatRateIds?: readonly string[];
  /** BT-120 per category. Category E has no default, so an exempt line needs one (BR-E-10). */
  vatExemptionReasons?: Partial<Record<VatCategory, string>>;
  /** BT-130 for every line. Default `C62` ("one"). */
  unitCode?: string;
}

export interface StripeCreditNoteMappingOptions extends StripeMappingOptions {
  /** The finalized invoice named by note.invoice, if that field is only an ID. */
  originalInvoice?: StripeInvoice;
  /**
   * BG-3. The invoice this credit note corrects. Not required by EN 16931 for
   * a credit note, but its absence is worth flagging
   * (`ATW-CREDIT-NOTE-NO-PRECEDING-INVOICE`, information-level) — supply the
   * original invoice's number (and, if you have it, its issue date) so an
   * auditor can trace the credit back.
   */
  precedingInvoice?: PrecedingInvoiceReference;
}

export interface StripeMappingResult {
  input: InvoiceInput;
  /** Things worth a look that are not errors, such as a cent of VAT rounding against Stripe. */
  notes: string[];
}

/** A Stripe invoice or credit note this recipe cannot turn into an EN 16931 document as it stands. */
export class StripeMappingError extends Error {
  override name = "StripeMappingError";
}

// --- helpers -----------------------------------------------------------------

// Intl setup is expensive on backfills. Retain up to eight zones and no
// invoice data. Bind the returned function to its own formatter so a later
// call for a different merchant cannot change its time zone.
const formatters = new Map<string, Intl.DateTimeFormat>();
function billingCalendar(timeZone = "UTC") {
  let formatter: Intl.DateTimeFormat;
  try {
    const cached = formatters.get(timeZone);
    if (cached) {
      formatter = cached;
    } else {
      formatter = new Intl.DateTimeFormat("en-US", {
        timeZone, year: "numeric", month: "2-digit", day: "2-digit",
      });
      if (typeof timeZone === "string") {
        if (formatters.size >= 8) formatters.delete(formatters.keys().next().value!);
        formatters.set(timeZone, formatter);
      }
    }
  } catch {
    throw new StripeMappingError('Unknown billing time zone. Set options.timeZone to your Stripe billing zone, such as "Europe/Paris", then retry.');
  }
  // Many subscription lines share the same two period boundaries. Keep
  // this cache local to one conversion and bounded on long invoices.
  const dates = new Map<number, string>();
  return (seconds: number) => {
    if (!Number.isSafeInteger(seconds) || seconds < 0 || seconds > 253_402_300_799) {
      throw new StripeMappingError("Invalid Stripe date. Supply the original Unix timestamp in seconds and retry.");
    }
    const previous = dates.get(seconds);
    if (previous !== undefined) return previous;
    const parts = Object.fromEntries(formatter.formatToParts(seconds * 1000).map(p => [p.type, p.value]));
    if (parts.year?.length !== 4) {
      throw new StripeMappingError("Invalid Stripe date. Supply the original Unix timestamp in seconds and retry.");
    }
    const formatted = [parts.year, parts.month, parts.day].join("-");
    if (dates.size < 8) dates.set(seconds, formatted);
    return formatted;
  };
}

type Calendar = ReturnType<typeof billingCalendar>;
const issueDate = (invoice: StripeInvoice, date: Calendar) =>
  date(invoice.effective_at ?? invoice.status_transitions?.finalized_at ?? invoice.created);
const round8 = (n: number) => Math.round(n * 1e8) / 1e8;
const text = (s: string | null | undefined) => (typeof s === "string" ? s.trim() : "");

/**
 * Stripe states money in the currency's minor unit: cents for EUR, but whole
 * yen for JPY. From Stripe's list of zero-decimal currencies.
 * Stripe still transmits ISK and UGX in hundredths for compatibility.
 * https://docs.stripe.com/currencies#special-cases
 */
const ZERO_DECIMAL = new Set(
  "BIF CLP DJF GNF JPY KMF KRW MGA PYG RWF VND VUV XAF XOF XPF".split(" "),
);
/** Three-decimal currencies. EN 16931 amounts have at most two decimals (BR-DEC-*). */
const THREE_DECIMAL = new Set("BHD JOD KWD OMR TND".split(" "));

interface Money {
  /** An amount in minor units to the invoice's units. Stripe amounts are whole minor units. */
  amount: (minorUnits: number) => number;
  /** A price in minor units, which may carry up to 12 decimals, NOT rounded. */
  price: (minorUnits: number) => number;
  /** For messages: whole yen print as 1468, cents as 14.68. */
  format: (value: number) => string;
}

function moneyFor(currency: string): Money {
  const code = currency.toUpperCase();
  if (THREE_DECIMAL.has(code)) {
    throw new StripeMappingError(
      `${code} has three decimal places in Stripe, and EN 16931 amounts have at most two, so an ` +
        "amount like 1.234 cannot be stated exactly. This recipe does not round money for you.",
    );
  }
  const divisor = ZERO_DECIMAL.has(code) ? 1 : 100;
  return {
    amount: (minorUnits) => Math.round(minorUnits) / divisor,
    price: (minorUnits) => minorUnits / divisor,
    format: (value) => (divisor === 1 && Number.isInteger(value) ? String(value) : value.toFixed(2)),
  };
}

/**
 * Quantity and price for a line whose net amount Stripe states as `amountMinor`.
 *
 * The unit price is used only when the engine's own arithmetic (quantity ×
 * price, rounded) gives back exactly Stripe's amount. Otherwise, because of
 * package or tiered pricing, a sub-cent price, or a quantity so large that 8
 * decimals of price are not enough, the line amount is stated as the price of
 * `quantity` units (BT-149 base quantity). That is exact by construction.
 */
function priced(
  base: InvoiceLine,
  quantity: number,
  amountMinor: number,
  unitMinor: number | null,
  money: Money,
  allowances?: InvoiceLine["allowances"],
): Pick<InvoiceLine, "unitPrice" | "baseQuantity"> {
  const target = money.amount(amountMinor);
  if (quantity === 0) {
    return { unitPrice: unitMinor !== null ? round8(money.price(unitMinor)) : 0 };
  }
  const candidate = round8(money.price(unitMinor ?? amountMinor / quantity));
  // Checked WITH the line's allowances, because the engine rounds the line
  // once, after them: 3 × 0.125 − 0.38 is −0.005, which rounds to −0.01, while
  // Stripe states 0.38 − 0.38 = 0. Without them the unit price passed and the
  // line came out a cent wrong.
  const discount = (allowances ?? []).reduce((sum, a) => sum + a.amount, 0);
  const expected = (Math.round(target * 100) - Math.round(discount * 100)) / 100;
  const check = { ...base, quantity, unitPrice: candidate, allowances, charges: undefined };
  try {
    if (lineNetAmount(check) === expected) return { unitPrice: candidate };
  } catch {
    // Out of range or not finite: fall through to the exact form, and let
    // validateInput report the amount if it is still a problem.
  }
  return { unitPrice: Math.abs(target), baseQuantity: Math.abs(quantity) };
}

function address(a: StripeAddress | null | undefined): PostalAddress {
  return {
    line1: text(a?.line1) || undefined,
    line2: text(a?.line2) || undefined,
    city: text(a?.city),
    postalCode: text(a?.postal_code),
    countrySubdivision: text(a?.state) || undefined,
    countryCode: text(a?.country).toUpperCase(),
  };
}

/** The buyer's VAT number: an `eu_vat` ID first, then any other `*_vat`. */
function buyerVatId(ids: { type: string; value: string | null }[] | null | undefined): string | undefined {
  const usable = (ids ?? []).filter((t) => text(t.value));
  const pick = usable.find((t) => t.type === "eu_vat") ?? usable.find((t) => t.type.endsWith("_vat"));
  return pick ? text(pick.value) : undefined;
}

function buyerFrom(source: {
  customer_name?: string | null;
  customer_email?: string | null;
  customer_address?: StripeAddress | null;
  customer_tax_ids?: { type: string; value: string | null }[] | null;
}): Party {
  const email = text(source.customer_email);
  return {
    name: text(source.customer_name),
    vatId: buyerVatId(source.customer_tax_ids),
    address: address(source.customer_address),
    // BT-49. XRechnung requires an electronic address for the buyer; an email
    // address under scheme EM is the one Stripe always has.
    electronicAddress: email ? { schemeId: "EM", value: email } : undefined,
    contact: email ? { email } : undefined,
  };
}

/**
 * Stripe's taxability reason → EN 16931's VAT category.
 *
 * Only the reasons with an unambiguous category are mapped. The rest
 * (`not_collecting`, `portion_*`, `proportionally_rated`, …) mean the line's
 * tax was split or not computed, and an EN 16931 line cannot say that.
 */
const CATEGORY_BY_REASON: Record<string, VatCategory> = {
  standard_rated: "S",
  reduced_rated: "S",
  taxable_basis_reduced: "S",
  zero_rated: "Z",
  reverse_charge: "AE",
  customer_exempt: "E",
  product_exempt: "E",
  product_exempt_holiday: "E",
  not_subject_to_tax: "O",
};

type LineOptions = Pick<StripeMappingOptions, "taxRates" | "verifiedStandardVatRateIds" | "unitCode">;

function confirmedManualVat(opts: LineOptions, id: string | undefined): boolean {
  const ids = opts.verifiedStandardVatRateIds;
  return !!id && /^txr_[A-Za-z0-9_]+$/.test(id) &&
    Object.hasOwn(opts, "verifiedStandardVatRateIds") && Array.isArray(ids) &&
    ids.some((value, index) => Object.hasOwn(ids, index) && value === id);
}

function lineTax(
  line: StripeInvoiceLine,
  n: number,
  opts: LineOptions,
): { tax: StripeLineTax; category: VatCategory; rate: number } {
  const taxes = line.taxes ?? [];
  if (taxes.length === 0) {
    throw new StripeMappingError(
      `Line ${n} (${line.id}) has no tax information. EN 16931 needs a VAT category on every line: ` +
        "enable Stripe Tax or attach tax rates, including for zero-rated and reverse-charge sales.",
    );
  }
  const charged = taxes.filter((t) => t.amount !== 0);
  if (charged.length > 1) {
    throw new StripeMappingError(
      `Line ${n} (${line.id}) carries ${charged.length} taxes. An EN 16931 invoice line has exactly one ` +
        "VAT category and rate, so it cannot be expressed. Split the item into one line per rate.",
    );
  }
  const tax = charged[0] ?? taxes[0]!;
  const ref = tax.tax_rate_details?.tax_rate;
  const id = typeof ref === "string" ? ref : ref?.id;
  const manual = tax.taxability_reason === "not_available";
  if (manual && (taxes.length !== 1 || !Object.hasOwn(tax, "taxability_reason") ||
      !confirmedManualVat(opts, id))) {
    throw new StripeMappingError(
      `Stripe did not identify the tax category on line ${n}. A percentage alone cannot confirm VAT. ` +
      "Only if the line has one tax and you have confirmed standard VAT, add its Stripe rate ID to options.verifiedStandardVatRateIds. " +
      "Otherwise, check the tax setup in Stripe before exporting.",
    );
  }
  const category = manual ? "S" :
    Object.hasOwn(CATEGORY_BY_REASON, tax.taxability_reason) ? CATEGORY_BY_REASON[tax.taxability_reason] : undefined;
  if (!category) {
    throw new StripeMappingError(
      `Line ${n} (${line.id}) has taxability_reason "${tax.taxability_reason}", which has no single ` +
        "EN 16931 VAT category. Supported: " + Object.keys(CATEGORY_BY_REASON).join(", ") + ".",
    );
  }
  if (category !== "S") return { tax, category, rate: 0 };

  const supplied = id && Object.hasOwn(opts, "taxRates") && opts.taxRates && Object.hasOwn(opts.taxRates, id)
    ? opts.taxRates[id] : undefined;
  const rateObject = typeof ref === "string" ? line.tax_rates?.find(r => r.id === ref) ?? supplied : ref;
  if (!rateObject || (typeof ref === "string" && rateObject.id !== ref) ||
      !Number.isFinite(rateObject.percentage) || rateObject.percentage <= 0) {
    throw new StripeMappingError(
      `Line ${n} needs a valid positive VAT percentage for Stripe rate ${id ?? "(missing ID)"}. ` +
        "Use stripe.taxRates.retrieve(id) and pass the result in options.taxRates keyed by rate ID.",
    );
  }
  const sameRate = (value: StripeTaxRate) =>
    Object.hasOwn(value, "id") && value.id === id &&
    Object.hasOwn(value, "percentage") && value.percentage === rateObject.percentage &&
    (value.tax_type == null || value.tax_type === "vat");
  if (!sameRate(rateObject) || (supplied && !sameRate(supplied)) ||
      line.tax_rates?.some(value => value.id === id && !sameRate(value))) {
    throw new StripeMappingError(
      `The Stripe rate on line ${n} conflicts with the VAT details. ` +
      "Check the tax type and percentage in Stripe before exporting.",
    );
  }
  return { tax, category, rate: rateObject.percentage };
}

function mapLine(
  line: StripeInvoiceLine,
  n: number,
  opts: LineOptions,
  money: Money,
  isoDate: Calendar,
): InvoiceLine {
  const { tax, category, rate } = lineTax(line, n, opts);
  const quantityText = String(line.quantity_decimal ?? line.quantity ?? 1);
  const units = Number(quantityText);
  const signedAmount = tax.tax_behavior === "inclusive" ? tax.taxable_amount : line.amount;
  if (!/^\d+(?:\.\d+)?$/.test(quantityText) || !Number.isFinite(units) || units < 0 || (units === 0 && signedAmount !== 0)) {
    throw new StripeMappingError(`Line ${n} has an invalid quantity. Check the original Stripe quantity and amount before retrying.`);
  }
  // BR-27 requires a nonnegative unit price. Stripe gives a positive quantity
  // for unused subscription time and carries the sign on the line amount.
  const quantity = signedAmount != null && signedAmount < 0 ? -units : units;
  const discountCents = lineDiscount(line);
  const inclusive = tax.tax_behavior === "inclusive";
  const net = line.amount - discountCents - (inclusive ? tax.amount : 0);
  const exactTax = net * rate / 100;
  // Stripe sometimes apportions a one-unit tax remainder between lines.
  // Require the correct tax base and rate even when opposite errors cancel.
  if ((!inclusive && tax.tax_behavior !== "exclusive") ||
      (inclusive && tax.taxable_amount == null) ||
      (tax.taxable_amount != null && tax.taxable_amount !== net) ||
      (category !== "S" && tax.amount !== 0) ||
      (tax.amount !== Math.floor(exactTax + 1e-8) && tax.amount !== Math.ceil(exactTax - 1e-8))) {
    throw new StripeMappingError(
      `Line ${n} has inconsistent tax details. Check the price, discounts and tax rate on the original Stripe line before exporting again.`,
    );
  }

  if (line.period && line.period.start > line.period.end) {
    throw new StripeMappingError(`Line ${n} ends before it starts. Check the service dates in Stripe before retrying.`);
  }
  const base: InvoiceLine = {
    id: String(n),
    description: text(line.description) || line.id,
    quantity,
    unitCode: opts.unitCode ?? "C62",
    unitPrice: 0,
    vatCategory: category,
    vatRate: rate,
    sellerItemId: line.id,
    // A subscription period ends at the instant the next one starts (Aug 6 to
    // Sep 6, 00:00). BT-135 is a calendar date, so the last second of the
    // period decides it: Sep 5.
    period: line.period
      ? {
          startDate: isoDate(line.period.start),
          endDate: isoDate(Math.max(line.period.start, line.period.end - 1)),
        }
      : undefined,
  };

  if (tax.tax_behavior === "inclusive") {
    // Stripe's price includes the tax, and EN 16931's BT-146 is net. The one
    // net figure Stripe states is taxable_amount: the line after discounts and
    // before tax. Divide that, not the gross price.
    return {
      ...base,
      ...priced(base, quantity, net, null, money),
      note: discountCents
        ? `Net of a discount of ${money.format(money.amount(discountCents))} (tax-inclusive price).`
        : undefined,
    };
  }

  // Tax-exclusive: Stripe's unit amount is already net, in minor units, with
  // up to 12 decimals.
  const allowances = discountCents
    ? [{ amount: money.amount(discountCents), reason: "Discount", reasonCode: "95" }]
    : undefined;
  const unitMinor =
    line.pricing?.unit_amount_decimal != null ? Math.abs(Number(String(line.pricing.unit_amount_decimal))) : null;

  // line.amount is before discounts; the discount is the allowance above.
  return { ...base, ...priced(base, quantity, line.amount, unitMinor, money, allowances), allowances };
}

// Stripe reports discounts twice. A discount is already mapped through
// discount_amounts. A grant or a new credit type cannot be assumed to be one.
function checkCredits(credits: PretaxCredit[] | null | undefined, discount: number) {
  if (credits == null) return;
  if (!Array.isArray(credits) ||
      credits.some(c => !Number.isSafeInteger(c?.amount) || c.amount < 0 || (c.amount !== 0 && c.type !== "discount")) ||
      (credits.length > 0 &&
      credits.reduce((sum, c) => sum + c.amount, 0) !== discount)) {
    throw new StripeMappingError(
      "This export stopped because the adapter cannot apply a Stripe pretax credit. " +
      "The total could be wrong. Use a billing tool that includes the credit and check the total against Stripe.",
    );
  }
}

function lineDiscount(line: StripeInvoiceLine) {
  if (!line.discount_amounts?.length) return line.discount_amount ?? 0;
  return line.discount_amounts.reduce((sum, d) => sum + d.amount, 0);
}

function checkSource(document: StripeInvoice | StripeCreditNote) {
  if (!Array.isArray(document?.lines?.data) || !document.lines.data.length ||
      !/^[a-z]{3}$/i.test(text(document.currency)) || !Number.isSafeInteger(document.total)) {
    throw new StripeMappingError("The Stripe record is incomplete. Retrieve the full document with all lines, currency and total, then retry.");
  }
}

function incomplete(lines: StripeInvoice["lines"]) {
  return lines.has_more || (lines.total_count != null && lines.total_count !== lines.data.length);
}

function checkFinalized(invoice: StripeInvoice) {
  if (invoice.status !== undefined && invoice.status !== "open" &&
      invoice.status !== "paid" && invoice.status !== "uncollectible") {
    throw new StripeMappingError(
      "This invoice cannot be exported in its current state. Retrieve the finalized invoice in Stripe and check that it has not been voided.",
    );
  }
}

// Verify item identity without applying the original invoice's adjustments to a credit.
function checkPages(
  document: StripeInvoice | StripeCreditNote,
  kind: "invoice" | "credit_note",
  expectedLive?: boolean,
) {
  if (document.object !== undefined && document.object !== kind) {
    throw new StripeMappingError("This Stripe object does not match the requested export. Retrieve the invoice or credit note by its own ID and retry.");
  }
  const lineKind = kind === "invoice" ? "line_item" : "credit_note_line_item";
  const ids = new Set<string>();
  let live = document.livemode ?? expectedLive;
  for (const line of document.lines.data) {
    if (!text(line?.id) || (line.taxes != null && !Array.isArray(line.taxes)) ||
        (line.discount_amounts != null && !Array.isArray(line.discount_amounts))) {
      throw new StripeMappingError("A Stripe line is incomplete. Retrieve the original lines with their IDs, taxes and discounts before retrying.");
    }
    live ??= line.livemode;
    if ((line.object !== undefined && line.object !== lineKind) ||
        (line.livemode !== undefined && line.livemode !== live) ||
        (line.currency !== undefined && text(line.currency).toUpperCase() !== document.currency.toUpperCase()) ||
        (kind === "invoice" && line.invoice != null && line.invoice !== document.id)) {
      throw new StripeMappingError(
        "A Stripe line does not match this document. Fetch every page again using the same document ID, currency and test or live mode.",
      );
    }
    if (ids.has(line.id)) {
      throw new StripeMappingError("A Stripe line appears twice. Fetch all pages again and include each line ID once.");
    }
    ids.add(line.id);
  }
  return { ids, live };
}

function checkAdjustments(
  document: StripeInvoice | StripeCreditNote,
  kind: "invoice" | "credit_note",
  credits: PretaxCredit[] | null | undefined,
) {
  const { live } = checkPages(document, kind);
  const shipping = document.shipping_cost;
  if ([document.amount_shipping, shipping?.amount_subtotal, shipping?.amount_tax, shipping?.amount_total]
    .some(amount => amount != null && amount !== 0)) {
    throw new StripeMappingError(
      "This export stopped because the adapter would omit a separate Stripe shipping charge. " +
      "Use a billing tool that includes shipping and check the total against Stripe.",
    );
  }
  let discounts = 0;
  let gross = 0;
  for (const line of document.lines.data) {
    if (!Number.isSafeInteger(line.amount) ||
        line.discount_amounts?.some(d => !Number.isSafeInteger(d?.amount) || d.amount < 0) ||
        line.taxes?.some(t => !Number.isSafeInteger(t?.amount))) {
      throw new StripeMappingError("A line amount, discount or tax is missing or invalid. Use the original integer amounts from Stripe.");
    }
    const discount = lineDiscount(line);
    if (!Number.isSafeInteger(discount) || discount < 0 ||
        (line.discount_amount !== undefined && line.discount_amount !== discount)) {
      throw new StripeMappingError("The Stripe line discount is invalid or differs from its details. Retrieve all discounts and check the credited amount before retrying.");
    }
    checkCredits(line.pretax_credit_amounts, discount);
    discounts += discount;
    gross += line.amount - discount;
    for (const tax of line.taxes ?? []) {
      if (tax.tax_behavior === "exclusive") gross += tax.amount;
    }
  }
  checkCredits(credits, discounts);
  return { gross, live };
}

// A difference between source and computed gross must come entirely from
// VAT rounding. Preserve actual settlements in BT-113 and disclose BT-114.
function reconcile(input: InvoiceInput, gross: number, total: number, money: Money): string[] {
  if (total !== gross) {
    throw new StripeMappingError(
      "The Stripe total differs from the lines after discounts and tax. Fetch all lines again and compare the total with Stripe before sending.",
    );
  }
  let computed: number;
  try {
    computed = computeTotals(input).taxInclusiveAmount;
  } catch {
    // validateInput identifies the specific field that prevented calculation.
    return [];
  }
  const stated = money.amount(total);
  const difference = Math.round(stated * 100) - Math.round(computed * 100);
  if (!difference) return [];
  input.roundingAmount = difference / 100;
  return [
    `Stripe's total for ${input.invoiceNumber} is ${money.format(stated)} but the EN 16931 total is ${money.format(computed)}. ` +
    `The XML includes a VAT rounding adjustment of ${money.format(input.roundingAmount)} ${input.currency}. ` +
    (input.invoiceTypeCode === "381"
      ? "Check the credit amount against Stripe before sending."
      : "Check the remaining balance against Stripe before sending."),
  ];
}

// Stripe can mark a record paid when a charge is deferred or a credit
// note cancels a balance. Neither case is a payment against this invoice.
function settledAmount(invoice: StripeInvoice) {
  const {
    total, amount_due: due, amount_paid: paid, amount_remaining: remaining,
    starting_balance: start, ending_balance: end,
  } = invoice;
  if (total < 0) {
    throw new StripeMappingError(
      "The invoice has a net credit. Check the customer balance in Stripe before exporting. " +
      "If Stripe issued a separate credit note, use stripeCreditNoteToInput with that note.",
    );
  }
  if (invoice.amount_overpaid !== undefined && invoice.amount_overpaid !== 0) {
    throw new StripeMappingError("This invoice has an overpayment. Check the customer balance in Stripe and use a billing tool that records the extra credit separately.");
  }
  if (invoice.pre_payment_credit_notes_amount !== undefined && invoice.pre_payment_credit_notes_amount !== 0) {
    throw new StripeMappingError(
      "A credit note reduced this balance without a payment. Export the original invoice.finalized snapshot " +
      "and use stripeCreditNoteToInput for each issued credit note.",
    );
  }
  if (remaining > total || (due !== undefined && due > total)) {
    throw new StripeMappingError(
      "The amount due exceeds this invoice’s total. Check the previous balance in Stripe and record that debt separately.",
    );
  }
  if ((end != null && end > 0 && end > (start ?? 0)) ||
      (due !== undefined && due < total && start !== undefined && start >= 0)) {
    throw new StripeMappingError(
      "Stripe may have moved part of this amount to the next invoice. Check the customer balance in Stripe " +
      "before exporting so the amount is not recorded as a payment.",
    );
  }
  if (!Number.isSafeInteger(remaining) || remaining < 0 ||
      (invoice.status === "paid" && remaining !== 0) ||
      (due !== undefined && (!Number.isSafeInteger(due) || due < remaining)) ||
      (paid !== undefined && (!Number.isSafeInteger(paid) || paid < 0 ||
        paid > total - remaining || (due !== undefined && due - paid !== remaining))) ||
      (start !== undefined && !Number.isSafeInteger(start)) ||
      (end != null && !Number.isSafeInteger(end)) ||
      (start !== undefined && end != null && due !== undefined && total + start - end !== due)) {
    throw new StripeMappingError(
      "The invoice balance is missing or inconsistent. Retrieve the latest invoice from Stripe " +
      "and check amount_due, amount_paid and amount_remaining before retrying.",
    );
  }
  return total - remaining;
}

// --- the mappings -------------------------------------------------------------

export function stripeInvoiceToInput(invoice: StripeInvoice, opts: StripeMappingOptions): StripeMappingResult {
  checkSource(invoice);
  checkFinalized(invoice);
  if (typeof invoice.number !== "string" || !invoice.number.trim()) {
    throw new StripeMappingError(
      `Stripe invoice ${invoice.id} has no number: it is still a draft. Finalize it first; ` +
        "an invoice number (BT-1) is assigned at finalization.",
    );
  }
  if (incomplete(invoice.lines)) {
    throw new StripeMappingError(
      `The line list for Stripe invoice ${invoice.id} is incomplete or inconsistent. ` +
        "Fetch every page with stripe.invoices.listLineItems(invoice.id) and pass { ...invoice, lines: { data: allLines } }.",
    );
  }

  const isoDate = billingCalendar(opts.timeZone);
  const { gross } = checkAdjustments(invoice, "invoice", invoice.total_pretax_credit_amounts);
  const buyer = buyerFrom(invoice);
  const money = moneyFor(invoice.currency);

  const settled = settledAmount(invoice);

  const lines = invoice.lines.data.map((line, i) => mapLine(line, i + 1, opts, money, isoDate));
  const input: InvoiceInput = {
    profile: opts.profile ?? "xrechnung-ubl",
    invoiceNumber: invoice.number,
    issueDate: issueDate(invoice, isoDate),
    dueDate: invoice.due_date != null ? isoDate(invoice.due_date) : undefined,
    currency: invoice.currency.toUpperCase(),
    note: text(invoice.description) || undefined,
    buyerReference: opts.buyerReference ?? (text(invoice.metadata?.buyer_reference) || undefined),
    seller: opts.seller,
    buyer,
    lines,
    payment: opts.payment,
    paidAmount: settled > 0 ? money.amount(settled) : undefined,
    vatExemptionReasons: opts.vatExemptionReasons,
  };

  const notes = reconcile(input, gross, invoice.total, money);

  // customer_tax_exempt is Stripe's account-level snapshot of the customer's
  // tax status; the category above came from each line's own
  // taxability_reason, which is what Stripe Tax actually computed for that
  // line. The two should agree. When Stripe marked the customer "reverse" but
  // not one line came out AE, something in the tax configuration (a tax rate
  // set up outside Stripe Tax, a product marked exempt) overrode it — worth a
  // look before the invoice goes out, so this is a note, not a refusal.
  if (invoice.customer_tax_exempt === "reverse" && !lines.some((l) => l.vatCategory === "AE")) {
    notes.push(
      `Stripe recorded this customer's tax status as "reverse" (reverse charge), but no line on invoice ` +
        `${invoice.number} came out as VAT category AE. Check the tax rates or product tax codes used on this invoice.`,
    );
  }

  return { input, notes };
}

export function stripeCreditNoteToInput(
  note: StripeCreditNote,
  opts: StripeCreditNoteMappingOptions,
): StripeMappingResult {
  checkSource(note);
  // Stripe applies a credit to the outstanding balance first. The rest
  // can be a refund, customer credit or an out-of-band adjustment.
  // Neither part on its own proves that a refund settled.
  const { total, amount, pre_payment_amount: pre, post_payment_amount: post } = note;
  if (total < 0) {
    throw new StripeMappingError(
      "A negative credit would reverse the adjustment. Retrieve the issued credit note from Stripe and retry with its original positive amounts.",
    );
  }
  if ((amount !== undefined && amount !== total) ||
      ((pre !== undefined || post !== undefined) &&
        (pre === undefined || post === undefined || !Number.isSafeInteger(pre) ||
          !Number.isSafeInteger(post) || pre < 0 || post < 0 || pre + post !== total))) {
    throw new StripeMappingError(
      "Check the credit amount before you export. Retrieve the issued credit note from Stripe. " +
      "Both amount and total must equal pre_payment_amount plus post_payment_amount.",
    );
  }
  if (typeof note.number !== "string" || !note.number.trim()) {
    throw new StripeMappingError(`Stripe credit note ${note.id} has no number.`);
  }
  if (incomplete(note.lines)) {
    throw new StripeMappingError(
      `The line list for Stripe credit note ${note.id} is incomplete or inconsistent. ` +
        "Fetch every page with stripe.creditNotes.listLineItems(note.id) and pass { ...note, lines: { data: allLines } }.",
    );
  }

  if (note.status !== undefined && note.status !== "issued") {
    throw new StripeMappingError("We could not confirm that Stripe issued this credit note. Retrieve it from Stripe. Retry only if its status is issued and the credit has not been voided.");
  }
  const isoDate = billingCalendar(opts.timeZone);
  const { gross, live } = checkAdjustments(note, "credit_note", note.pretax_credit_amounts);
  const original = typeof note.invoice === "string" ? opts.originalInvoice : note.invoice ?? opts.originalInvoice;
  let preceding = opts.precedingInvoice;
  if (original) {
    checkFinalized(original);
    const id = typeof note.invoice === "string" ? note.invoice : note.invoice?.id;
    const customerId = (c: StripeCustomerRef | undefined) => typeof c === "string" ? c : c?.id;
    const customer = customerId(note.customer);
    if (!id || original.id !== id || !original.number?.trim() ||
        (original.object !== undefined && original.object !== "invoice") ||
        (original.livemode !== undefined && live !== undefined && original.livemode !== live) ||
        (opts.originalInvoice && opts.originalInvoice.id !== id) ||
        original.currency?.toUpperCase() !== note.currency.toUpperCase() ||
        (customer && customerId(original.customer) !== customer)) {
      throw new StripeMappingError("The original invoice is missing its number or does not match this credit note. Retrieve the credit note again with expand: ['invoice'] and check the buyer and currency.");
    }
    // Compare the original gross total, not the balance after a payment.
    // Earlier credits and independent refunds need a separate ledger check.
    if (!Number.isSafeInteger(original.total) || total > original.total) {
      throw new StripeMappingError(
        "We could not verify this credit against the original invoice total. " +
        "Retrieve both records from Stripe. Check that the credit does not exceed the invoice total before retrying.",
      );
    }
    // A custom credit need not identify a specific invoice line.
    if (note.lines.data.some(line => line.invoice_line_item != null)) {
      if (!Array.isArray(original.lines?.data) || incomplete(original.lines)) {
        throw new StripeMappingError(
          "To check which items this credit covers, fetch every page with stripe.invoices.listLineItems(invoice.id). Replace invoice.lines with { data: allLines }. Pass { ...note, invoice: invoice.id } and set options.originalInvoice to the complete invoice.",
        );
      }
      const { ids } = checkPages(original, "invoice", live);
      if (note.lines.data.some(line => line.invoice_line_item != null && !ids.has(line.invoice_line_item))) {
        throw new StripeMappingError(
          "A credited line does not match any item on the original invoice. Retrieve both records from Stripe and check which item you credited.",
        );
      }
    }
    const date = issueDate(original, isoDate);
    if (preceding && (preceding.invoiceNumber !== original.number || (preceding.issueDate && preceding.issueDate !== date))) {
      throw new StripeMappingError("The precedingInvoice reference differs from the Stripe invoice. Check the number and timeZone or omit precedingInvoice to use the original invoice details.");
    }
    preceding = { invoiceNumber: original.number, issueDate: date };
  } else if (!text(note.customer_name)) {
    throw new StripeMappingError("The credit note needs the buyer from the original invoice. Retrieve it with stripe.creditNotes.retrieve(id, { expand: ['invoice'] }) or pass the matching invoice as options.originalInvoice.");
  }
  // Older integrations can still supply their own snapshot on the credit note.
  const buyer = buyerFrom(original ?? note);
  const money = moneyFor(note.currency);
  const lines = note.lines.data.map((line, i) => mapLine(line, i + 1, opts, money, isoDate));

  const input: InvoiceInput = {
    profile: opts.profile ?? "xrechnung-ubl",
    invoiceTypeCode: "381",
    invoiceNumber: note.number,
    issueDate: isoDate(note.effective_at ?? note.created),
    currency: note.currency.toUpperCase(),
    note: text(note.memo) || undefined,
    buyerReference: opts.buyerReference ?? (text(note.metadata?.buyer_reference) || text(original?.metadata?.buyer_reference) || undefined),
    precedingInvoices: preceding ? [preceding] : undefined,
    seller: opts.seller,
    buyer,
    lines,
    payment: opts.payment,
    vatExemptionReasons: opts.vatExemptionReasons,
  };

  const notes = reconcile(input, gross, note.total, money);
  return { input, notes };
}
