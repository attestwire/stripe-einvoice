import { expect, it } from "vitest";
import { stripeInvoiceToInput, StripeMappingError } from "../src/index.js";
import { OPTS, exclusiveLines, stripeInvoice } from "./fixtures.js";

it("keeps invoice dates independent when switching and evicting billing zones", () => {
  const zones = [
    "Europe/Paris",
    "America/New_York",
    "UTC",
    "Europe/London",
    "Asia/Tokyo",
    "Australia/Sydney",
    "Pacific/Auckland",
    "America/Chicago",
    "America/Los_Angeles",
    "Asia/Kolkata",
  ];
  const original = stripeInvoice(exclusiveLines, { total: 11834 });
  for (const timeZone of [...zones, ...zones.slice().reverse()]) {
    const target = Date.parse("2026-03-31T22:30:00Z");
    const invoice = { ...original, effective_at: target / 1000 };
    // A European and a US customer see different days at this instant.
    const expected = [
      "America/New_York",
      "America/Chicago",
      "America/Los_Angeles",
      "UTC",
      "Europe/London",
    ].includes(timeZone)
      ? "2026-03-31"
      : "2026-04-01";
    const convert = () => stripeInvoiceToInput(invoice, { ...OPTS, timeZone }).input.issueDate;
    expect(convert()).toBe(expected);
    expect(() => stripeInvoiceToInput(invoice, { ...OPTS, timeZone: "Invalid/Zone" })).toThrow(
      StripeMappingError,
    );
    expect(convert()).toBe(expected);
    expect(
      stripeInvoiceToInput({ ...invoice, effective_at: target / 1000 + 86400 }, { ...OPTS, timeZone }).input
        .issueDate,
    ).not.toBe(expected);
  }
});
