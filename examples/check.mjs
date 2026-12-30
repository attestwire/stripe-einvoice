// Fictional Stripe invoice. No network requests, payment or files written.
import { stripeInvoiceToXml } from '@attestwire/stripe-einvoice';
import { minimalXRechnung, validate } from '@attestwire/en16931';

const invoice = {
  id: 'in_example', number: 'DEMO-1', currency: 'eur', status: 'open',
  created: 1789000000, due_date: 1790209600,
  customer_name: 'Demo GmbH', customer_email: 'buyer@example.com',
  customer_address: { line1: 'Demo 1', city: 'Berlin', postal_code: '10115', country: 'DE' },
  total: 11900, amount_remaining: 11900,
  lines: { has_more: false, data: [{
    id: 'il_example', amount: 10000, quantity: 1, description: 'Support',
    taxes: [{ amount: 1900, taxable_amount: 10000, tax_behavior: 'exclusive',
      taxability_reason: 'standard_rated', tax_rate_details: { tax_rate: { id: 'txr_example', percentage: 19 } } }]
  }] }
};
const { xml, notes } = stripeInvoiceToXml(invoice, {
  seller: minimalXRechnung.seller, payment: minimalXRechnung.payment,
  buyerReference: 'DEMO-PO-1', timeZone: 'Europe/Berlin'
});
for (const note of notes) console.warn(note);
const correct = ['TaxInclusiveAmount', 'PayableAmount'].every(
  tag => xml.includes(`<cbc:${tag} currencyID="EUR">119.00</cbc:${tag}>`)
);
if (!validate(xml).valid || !correct) throw Error('Example failed. Check the engine version and rerun the original example.');
console.log('Example passed. The XML total and balance both match €119.00. No invoice was sent.');
