import type { ExampleContract } from '../src/types/streamsplit.ts';

export const EXAMPLE_CONTRACTS: ExampleContract[] = [
  {
    id: 'SS-CREATOR-001',
    title: 'Creator–Studio Production & Recoupment Agreement',
    category: 'creator_studio',
    subtitle: 'Advance recoupment ($1,500), tiered creator splits (70/30 -> 80/20), and ambiguous gross vs. net tier basis.',
    text: `CREATOR–STUDIO PRODUCTION & REVENUE SHARING AGREEMENT
Contract Reference: SS-CREATOR-001
Effective Date: November 1, 2026
Parties: Aria Vance ("Creator") and Northstar Digital Studio LLC ("Studio_A")
Currency: USD

Section 1. Definitions & Gross Receipts
1.1 "Gross Revenue" means all cash receipts actually collected from digital subscriptions, storefront purchases, and licensing fees attributable to the Series before any deductions.
1.2 "Payment Processing Fee" means the third-party merchant gateway fee equal to 3.0% of Gross Revenue, retained by the Payment_Gateway prior to studio settlement.

Section 2. Waterfall & Revenue Allocation
2.1 Production Advance Recoupment: Prior to any revenue split between Creator and Studio_A, Studio_A shall recoup 100% of its documented production advance up to an aggregate cap of $1,500.00 USD ("Recoupment Cap").
2.2 Tier I Revenue Split: For cumulative revenue above $1,500.00 up to $5,000.00, net distributable proceeds shall be split 70% to Creator and 30% to Studio_A. (Note: This clause refers to "cumulative revenue" without explicitly stating whether the $5,000.00 threshold is measured on Gross Revenue or Net Revenue after Payment Processing Fees.)
2.3 Tier II Escalator Split: For cumulative revenue exceeding $5,000.00, proceeds shall be split 80% to Creator and 20% to Studio_A.

Section 3. Payment & Settlement Conditions
3.1 Settlements are calculated monthly in USD and disbursed within 15 days of period close, provided the Creator payable balance exceeds $50.00.`,
    default_simulation: {
      gross_revenue: '6000.00',
      prior_cumulative_revenue: '0.00',
      prior_recouped_by_recipient: { Studio_A: '0.00' },
      rounding_mode: 'ROUND_HALF_EVEN',
    },
    sample_webhooks: [
      {
        id: 'wh-creator-nominal',
        label: 'Nominal Stripe Settlement ($6,000 Gross)',
        description: 'Accurate payout matching 3% fee ($180), $1,500 recoupment, Tier I & Tier II splits.',
        payload: {
          webhook_id: 'evt_3Qx9CreatorNominal',
          provider: 'Stripe Connect',
          event_type: 'payout.settled',
          timestamp: '2026-11-26T18:00:00Z',
          currency: 'USD',
          gross_reported: '6000.00',
          fees_reported: '180.00',
          net_reported: '5820.00',
          prior_cumulative_revenue: '0.00',
          prior_recouped_by_recipient: { Studio_A: '0.00' },
          payouts_reported: {
            Payment_Gateway: '180.00',
            Studio_A: '2714.00',
            Creator: '3106.00',
          },
          raw_notes: 'Monthly settlement batch #2026-11 (net threshold basis applied).',
        },
      },
      {
        id: 'wh-creator-hidden-fee',
        label: 'Hidden Fee + Wrong Tier Rate ($6,000 Gross)',
        description: 'Processor deducted an extra 2% "FX Admin Fee" ($120) and kept Tier I 70/30 rate past $5,000.',
        payload: {
          webhook_id: 'evt_3Qx9CreatorDiscrepancy',
          provider: 'Stripe Connect',
          event_type: 'payout.settled',
          timestamp: '2026-11-26T18:05:00Z',
          currency: 'USD',
          gross_reported: '6000.00',
          fees_reported: '300.00',
          net_reported: '5700.00',
          prior_cumulative_revenue: '0.00',
          prior_recouped_by_recipient: { Studio_A: '0.00' },
          payouts_reported: {
            Payment_Gateway: '300.00',
            Studio_A: '2760.00',
            Creator: '2940.00',
          },
          raw_notes: 'Includes 3.0% gateway + 2.0% uncontracted platform admin fee; flat 70/30 applied above $1,500.',
        },
      },
      {
        id: 'wh-creator-double-recoup',
        label: 'Unapplied Prior Recoupment ($4,000 Gross)',
        description: 'Studio_A already recouped $1,500 previously, yet webhook deducted $1,500 recoupment again.',
        payload: {
          webhook_id: 'evt_3Qx9DoubleRecoup',
          provider: 'Stripe Connect',
          event_type: 'payout.settled',
          timestamp: '2026-11-26T18:10:00Z',
          currency: 'USD',
          gross_reported: '4000.00',
          fees_reported: '120.00',
          net_reported: '3880.00',
          prior_cumulative_revenue: '6000.00',
          prior_recouped_by_recipient: { Studio_A: '1500.00' },
          payouts_reported: {
            Payment_Gateway: '120.00',
            Studio_A: '2214.00',
            Creator: '1666.00',
          },
          raw_notes: 'Recoupment counter was reset in billing script despite $1,500 prior recoupment.',
        },
      },
    ],
  },
  {
    id: 'SS-SAAS-002',
    title: 'B2B SaaS Channel Reseller & Co-Sell Partnership',
    category: 'saas_partnership',
    subtitle: 'Explicit Net Revenue basis, 5% cloud & billing fee, $4,000 enablement recoupment, and 65/35 -> 75/25 ARR tiers.',
    text: `B2B SAAS CHANNEL RESELLER & CO-SELL AGREEMENT
Contract Reference: SS-SAAS-002
Parties: Meridian Cloud Inc. ("Creator" / ISV) and Apex Enterprise Partners ("Studio_A" / Channel Partner)
Currency: USD

Section 1. Revenue Definitions
1.1 "Gross Billings" means total invoiced and collected enterprise subscription fees from Referred Customers.
1.2 "Net Revenue" is explicitly defined as Gross Billings minus the 5.0% Cloud Infrastructure & Billing Fee ("Platform_Fee"). All revenue tier thresholds in Section 2 are explicitly measured on cumulative Net Revenue.

Section 2. Waterfall Distribution Priority
2.1 First Priority — Platform Infrastructure Fee: Meridian Cloud Inc. ("Platform_Fee") retains 5.0% of Gross Billings to cover hosting, metering, and payment rail costs.
2.2 Second Priority — Partner Enablement Recoupment: Studio_A shall recoup 100% of its co-sell onboarding investment up to a strict cap of $4,000.00 USD before net profit splits commence.
2.3 Third Priority — Tier 1 Net Revenue Split: For cumulative Net Revenue from $4,000.00 up to $25,000.00, proceeds are split 65% to Creator (ISV) and 35% to Studio_A (Channel Partner).
2.4 Fourth Priority — Tier 2 Net Revenue Split: For cumulative Net Revenue exceeding $25,000.00, proceeds are split 75% to Creator (ISV) and 25% to Studio_A (Channel Partner).

Section 3. Payment Terms
3.1 Payouts settle quarterly via ACH in USD with a minimum disbursement threshold of $250.00.`,
    default_simulation: {
      gross_revenue: '32000.00',
      prior_cumulative_revenue: '0.00',
      prior_recouped_by_recipient: { Studio_A: '0.00' },
      rounding_mode: 'ROUND_HALF_EVEN',
    },
    sample_webhooks: [
      {
        id: 'wh-saas-understated-gross',
        label: 'Understated Gross Billings ($32,000 vs $29,500)',
        description: 'Partner reported $29,500 Gross instead of $32,000 invoiced, reducing Tier 2 payout.',
        payload: {
          webhook_id: 'evt_SaasReseller_092',
          provider: 'Stripe Billing Enterprise',
          event_type: 'invoice.batch_settled',
          timestamp: '2026-11-26T17:30:00Z',
          currency: 'USD',
          gross_reported: '29500.00',
          fees_reported: '1475.00',
          net_reported: '28025.00',
          prior_cumulative_revenue: '0.00',
          prior_recouped_by_recipient: { Studio_A: '0.00' },
          payouts_reported: {
            Platform_Fee: '1475.00',
            Studio_A: '12106.25',
            Creator: '15918.75',
          },
          raw_notes: 'Reported $29,500 gross; missing $2,500 annual seat expansion invoice #INV-884.',
        },
      },
    ],
  },
  {
    id: 'SS-AFFILIATE-003',
    title: 'Performance Affiliate & Content Licensing Agreement',
    category: 'affiliate',
    subtitle: 'Contains conflicting deduction order clauses (Section 3.1 vs Section 4.2) to demonstrate conflict detection.',
    text: `PERFORMANCE AFFILIATE & CONTENT LICENSING AGREEMENT
Contract Reference: SS-AFFILIATE-003
Parties: Horizon Media ("Creator" / Publisher) and Lumina Commerce ("Studio_A" / Affiliate Network)
Currency: USD

Section 1. Gross Commerce Volume
1.1 "Gross Receipts" means total checkout value collected from affiliate referral links, excluding sales tax and chargebacks.

Section 2. Commission Tiers
2.1 Base Tier: For cumulative revenue from $0.00 up to $10,000.00, Creator receives 20% and Studio_A retains 80%.
2.2 Accelerator Tier: For cumulative revenue above $10,000.00, Creator receives 30% and Studio_A retains 70%.

Section 3. Fee Deduction Priority (Conflicting Clause A)
3.1 A 4.0% Payment_Gateway processing fee shall be deducted from Gross Receipts prior to calculating any Creator commission split.

Section 4. Calculation Basis (Conflicting Clause B)
4.2 Notwithstanding other provisions, Creator commission shall be calculated directly on 100% of Gross Receipts prior to any payment processing or network fee deductions.

Section 5. Settlement Cadence
5.1 Net-30 monthly payout via wire transfer; minimum payout $100.00.`,
    default_simulation: {
      gross_revenue: '14000.00',
      prior_cumulative_revenue: '0.00',
      prior_recouped_by_recipient: {},
      rounding_mode: 'ROUND_HALF_EVEN',
    },
    sample_webhooks: [
      {
        id: 'wh-affiliate-fee-conflict',
        label: 'Double Fee Deduction ($14,000 Gross)',
        description: 'Network deducted 4% fee before split AND deducted 4% again from Creator payout.',
        payload: {
          webhook_id: 'evt_AffPayout_441',
          provider: 'Impact / PartnerStack Webhook',
          event_type: 'commission.payout',
          timestamp: '2026-11-26T16:45:00Z',
          currency: 'USD',
          gross_reported: '14000.00',
          fees_reported: '560.00',
          net_reported: '13440.00',
          prior_cumulative_revenue: '0.00',
          prior_recouped_by_recipient: {},
          payouts_reported: {
            Payment_Gateway: '560.00',
            Creator: '2912.00',
            Studio_A: '10528.00',
          },
          raw_notes: '4% deducted off top AND 4% deducted from Creator share.',
        },
      },
    ],
  },
];
