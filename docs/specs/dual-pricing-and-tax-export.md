# Dual Pricing & Tax Export — Spec

**Phase:** 5.0 — Incentives Phase 1
**Goal:** Give customers a visible, immediate reason to pay with Bitcoin. Give them a tax CSV so they aren't scared to. Ship to Black Bear first.
**Strategy basis:** `docs/core/incentives.md`

---

## What Changes for the Customer

### Checkout Page (`/pay/[merchant-id]`)

When a merchant has a BTC discount enabled, the checkout page shows both prices:

```
┌─────────────────────────────────┐
│                                 │
│   Black Bear Window Cleaning    │
│                                 │
│   Amount: 500,000 sats          │
│   ≈ $152.50 USD                 │
│                                 │
│   ┌───────────────────────────┐ │
│   │  You save $7.63 (5%)     │ │
│   │  vs paying by card        │ │
│   └───────────────────────────┘ │
│                                 │
│   [ Pay with Lightning ⚡ ]     │
│                                 │
└─────────────────────────────────┘
```

**Rules:**
- The savings callout only appears when `btcDiscountPercent > 0`
- Savings calculated as: `usdAmount * (btcDiscountPercent / 100)`
- The sats amount is NOT discounted — it reflects the real BTC/USD rate. The "savings" is vs. what they'd pay on a card. The merchant charges less in USD-equivalent because they're saving on fees.
- If the merchant sets a fixed sats amount (e.g., POS keypad entry), show: "≈ $152.50 USD — you save 5% vs card"
- Keep it simple. One line. No modal, no explainer, no tooltip.

### Payment Confirmation

After successful payment, the confirmation screen adds:

```
Payment complete ✓
500,000 sats to Black Bear Window Cleaning

You saved $7.63 by paying with Bitcoin.
```

### Invoice Email

If the customer provides an email (existing flow), the receipt email includes:
- Amount paid (sats + USD equivalent)
- "You saved $X.XX (Y%) vs card payment"
- Date, time, merchant name — needed for tax records

---

## What Changes for the Merchant

### Settings Page (`/merchant-dashboard/settings`)

New section: **"Bitcoin Discount"** — sits between Payment Settings and Notifications.

```
Bitcoin Discount
─────────────────────────────────────
Offer customers a discount for paying with Bitcoin.
You still save vs. card processing fees.

[ ] Enable BTC discount

  Discount: [  5  ] %

  Preview:
  On a $100 sale, your customer saves $5.
  Your processing cost: $0.95 (ArxMint 1%)
  With a credit card it would be: $2.90 + $0.30
  You save: $1.65 per transaction vs. cards.
─────────────────────────────────────
```

**Validation:**
- Discount range: 1–15% (reject outside this)
- Default when enabled: 5%
- The preview updates live as the merchant adjusts the percentage
- Below 2%: show note "Tip: A bigger discount gives customers a stronger reason to pay with Bitcoin"
- At or above the ArxMint fee (e.g., 1%): always valid — merchant is always better off than cards even at high discounts

### Dashboard Home (`/merchant-dashboard`)

Add to the "Today's Activity" card:

```
Today: 3 payments · 1,500,000 sats ($457.50)
Customer savings: $22.88 in BTC discounts
Your fee savings vs. cards: $8.43
```

The fee savings comparison: `(usdVolume * 0.029 + 0.30 * txCount) - (usdVolume * 0.01)`

This reinforces that the discount is worth it — the merchant sees their net savings every day.

---

## Tax Export

### What Exists Today

`GET /api/merchant-dashboard/export` already generates a CSV with:
```
Date,Description,Credit (USD),Debit (USD)
```

This is a merchant accounting export. It doesn't help the *customer* with taxes.

### What We Add: Customer Tax CSV

New endpoint: `GET /api/tax-export`

**Query params:**
- `email` — customer's email (used to look up their payments)
- `year` — tax year (e.g., 2026)
- `token` — HMAC token sent to customer's email (prevents scraping)

**Flow:**
1. Customer visits `arxmint.com/tax-export`
2. Enters their email
3. ArxMint sends a magic link to that email with an HMAC token
4. Customer clicks link, gets CSV download

**CSV format:**
```
Date,Time (UTC),Merchant,Amount (sats),Amount (USD at time of payment),BTC Price (USD),Payment Hash
2026-03-15,14:23:07,Black Bear Window Cleaning,500000,152.50,30500.00,abc123...
2026-04-02,09:11:33,Black Bear Window Cleaning,200000,62.40,31200.00,def456...
```

**Why this format:**
- IRS requires: date, fair market value at time of transaction, amount
- BTC price column lets accountants verify the USD conversion
- Payment hash is proof of payment if audited
- No personal info in the CSV beyond what the customer already knows

**Privacy:**
- We only know payments by email if the customer provided one at checkout
- Customers who paid without an email can't use this — and that's fine (privacy-first users probably handle their own tax reporting)
- The HMAC link expires after 24 hours
- No account needed. No login. Just email verification.

### Merchant Tax Export Enhancement

Update the existing merchant export CSV to include:

```
Date,Time (UTC),Amount (sats),Amount (USD),BTC Price (USD),Discount (%),Discount (USD),ArxMint Fee (sats),Payment Hash
```

New columns: `BTC Price`, `Discount (%)`, `Discount (USD)`, `ArxMint Fee (sats)`, `Payment Hash`. Merchants need these for their own books.

---

## Database Changes

### `merchant_wallets` table — add columns:

```sql
ALTER TABLE merchant_wallets
ADD COLUMN btc_discount_enabled BOOLEAN DEFAULT false,
ADD COLUMN btc_discount_percent NUMERIC(4,2) DEFAULT 5.00;
```

### `checkout_sessions` table — add columns:

```sql
ALTER TABLE checkout_sessions
ADD COLUMN btc_discount_percent NUMERIC(4,2) DEFAULT 0,
ADD COLUMN btc_price_usd NUMERIC(12,2),
ADD COLUMN customer_email TEXT;
```

`btc_discount_percent` is snapshotted per session so historical records are accurate even if the merchant changes their discount later. `btc_price_usd` is the BTC/USD rate at invoice creation time — needed for accurate tax reporting instead of looking it up after the fact.

---

## API Changes

### `PUT /api/merchant-dashboard/settings` — add fields:

```typescript
interface SettingsUpdateBody {
  // ... existing fields ...
  btcDiscountEnabled?: boolean;
  btcDiscountPercent?: number;  // 1-15, server validates
}
```

### `POST /api/checkout` — discount-aware:

```typescript
// When creating a session, read merchant's discount config
const merchant = await getMerchantWallet(merchantId);
const btcDiscountPercent = merchant.btc_discount_enabled
  ? merchant.btc_discount_percent
  : 0;

// Store in checkout session for display and records
// The invoice amount in sats stays the same — the discount
// is a USD-side concept (customer pays fewer USD-equivalent)
await createCheckoutSession({
  ...existing,
  btcDiscountPercent,
  btcPriceUsd: currentBtcPrice,
  customerEmail: body.customerEmail || null,
});
```

**Important:** The sats amount on the invoice is NOT reduced. The discount is conceptual — "this costs $95 in BTC vs $100 on a card." The merchant sets their sats price based on what they want to receive. The savings callout is calculated from the USD equivalent.

### `GET /api/tax-export` — new endpoint:

```typescript
// 1. Receive email, send HMAC magic link
// 2. On valid token, query checkout_sessions WHERE customer_email = email AND year = year
// 3. Join with payment status (paid only)
// 4. Return CSV with columns above
```

### `GET /api/merchant-dashboard/export` — enhanced:

Add `btc_discount_percent`, `btc_price_usd`, fee sats, and payment hash to the CSV output. Read from `checkout_sessions` instead of (or in addition to) raw LNbits payment data.

---

## Implementation Order

### Block 1: Merchant Config (settings page)
- Add `btc_discount_enabled` + `btc_discount_percent` columns to `merchant_wallets`
- Add form fields to settings page with live preview
- Update settings PUT endpoint with validation (1-15%)
- **Test:** Toggle discount on/off in Black Bear's settings

### Block 2: Checkout Display
- Read merchant discount config in checkout flow
- Add savings callout to checkout page (one line, conditional)
- Add savings line to payment confirmation screen
- Snapshot `btc_discount_percent` + `btc_price_usd` in `checkout_sessions`
- **Test:** Pay Black Bear with discount enabled, verify display

### Block 3: Dashboard Metrics
- Add "Customer savings" and "Fee savings vs. cards" to dashboard home
- Calculate from checkout_sessions with discount > 0
- **Test:** Verify numbers match after a few test payments

### Block 4: Invoice Email Update
- Add savings line to receipt email template
- Add BTC price and payment hash to email for tax records
- **Test:** Send test invoice with discount, verify email

### Block 5: Merchant Tax Export Enhancement
- Add new columns to existing CSV export
- Pull from checkout_sessions (discount %, BTC price, fee, hash)
- **Test:** Export CSV, verify columns, open in Excel

### Block 6: Customer Tax Export
- Build `/tax-export` page (email input form)
- Build `GET /api/tax-export` with HMAC email verification
- Generate CSV from checkout_sessions by customer email + year
- **Test:** Export as a customer, verify format matches IRS needs

---

## Edge Cases

**Merchant changes discount percentage mid-month:**
Each checkout session snapshots the discount at creation time. Historical records aren't affected. Dashboard metrics use the snapshotted value.

**Customer doesn't provide email:**
No savings callout in email (no email sent). No tax export available for that payment. That's fine — privacy-first users handle their own reporting.

**BTC price moves between page load and payment:**
The savings callout uses the price at page load. The snapshotted `btc_price_usd` uses the price at invoice creation. Small discrepancy is acceptable — the tax export uses the invoice-creation price, which is the legally relevant one.

**Merchant sets 0% discount:**
Same as disabled. No savings callout shown. No discount columns in export.

**Very small payments (< 1000 sats):**
Savings might be fractions of a cent. Show savings only when ≥ $0.01. Below that, hide the callout.

---

## What We Don't Build Yet

- Sats-back rewards (Phase 2)
- Cashu token issuance (Phase 2)
- B2B supplier routing (Phase 3)
- Referral system (Phase 3)
- Volume-based fee tiers (deprioritized — doesn't change consumer behavior)

---

## Success Metrics

After shipping to Black Bear:

1. **Do customers choose BTC more often?** Compare BTC payment rate before/after discount enabled.
2. **What discount % does Evan settle on?** Start at 5%, let him adjust. His preference informs the default for future merchants.
3. **Does anyone use the tax export?** If zero downloads in 60 days, deprioritize tax tooling for Phase 2.
4. **Does Evan reference the "savings vs. cards" metric?** If he mentions it to other merchants, it's working as a sales tool.
