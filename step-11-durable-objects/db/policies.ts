/**
 * The two sample companies' sales policies.
 *
 * Each document is written so that one rule is one line, which becomes one
 * passage with that line number. The shared company allows a higher new-customer
 * discount (15%) than the enterprise company (10%), so the same question gets
 * each company's own rule. `npm run embed` loads these into the shared and
 * enterprise Neon databases.
 */

export interface PolicyDocumentSeed {
  documentId: string;
  title: string;
  content: string;
}

export type PolicyCompany = "shared" | "enterprise";

export const POLICY_SETS: Record<PolicyCompany, PolicyDocumentSeed[]> = {
  shared: [
    {
      documentId: "discounts",
      title: "Discount Policy",
      content: `# Discount Policy

1. A new customer may receive a discount of up to 15% on the first order.
2. An existing customer may receive a discount of up to 10% on a repeat order.
3. Any discount above these limits needs written approval from a company admin.
4. Discounts apply to the catalog price before tax and never to delivery fees.
`,
    },
    {
      documentId: "returns",
      title: "Returns Policy",
      content: `# Returns Policy

1. Unopened goods may be returned within 30 days of delivery for a full refund.
2. Opened food and beverage items cannot be returned unless the packaging was damaged on arrival.
3. Damaged or short deliveries must be reported within 3 days with photos of the carton.
4. Refunds go back to the original payment method within 7 working days.
`,
    },
    {
      documentId: "credit-terms",
      title: "Credit Terms",
      content: `# Credit Terms

1. New customers pay cash on delivery for their first three orders.
2. After three paid orders a customer may apply for 30-day credit terms.
3. Credit invoices are due within 30 days of the invoice date.
4. Overdue invoices pause new orders until the balance is cleared.
`,
    },
  ],
  enterprise: [
    {
      documentId: "discounts",
      title: "Discount Policy",
      content: `# Discount Policy

1. A new customer may receive a discount of up to 10% on the first order.
2. An existing customer may receive a discount of up to 5% on a repeat order.
3. Any discount above these limits needs written approval from a company admin.
4. Discounts apply to the catalog price before tax and never to delivery fees.
`,
    },
    {
      documentId: "returns",
      title: "Returns Policy",
      content: `# Returns Policy

1. Unopened goods may be returned within 14 days of delivery for a full refund.
2. Opened food and beverage items cannot be returned unless the packaging was damaged on arrival.
3. Damaged or short deliveries must be reported within 2 days with photos of the carton.
4. Refunds go back to the original payment method within 5 working days.
`,
    },
    {
      documentId: "credit-terms",
      title: "Credit Terms",
      content: `# Credit Terms

1. New customers pay cash on delivery for their first five orders.
2. After five paid orders a customer may apply for 45-day credit terms.
3. Credit invoices are due within 45 days of the invoice date.
4. Overdue invoices pause new orders until the balance is cleared.
`,
    },
  ],
};
