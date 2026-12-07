# Client Rewards Store: Demo Run-Sheet

Audience: leadership and the renewals team. Goal: show how a points program tied to funding and renewals gives merchants a reason to come back, pay on time and refer others. Running time: about 12 minutes plus questions.

## Before the meeting (10 minutes)

1. Open the Vercel URL in Chrome and confirm the sign-in page loads with the demo accounts listed. If it shows "Setup needed", `SESSION_SECRET` is missing in Vercel (see the README).
2. Sign in as **Renewals Manager (staff)**, open the dashboard and click **Reset demo data**. This restores every balance, claim and setting to the starting fixture.
3. Sign out, then return to the sign-in page. Leave it on screen.
4. Set browser zoom to 100% and close other tabs. Use a window at least 1280 pixels wide so the sidebar shows.
5. Optional: open the site on a phone to show the mobile layout during questions.

Note: the hosted demo keeps data in temporary storage on the server. If the site sits idle for a while, Vercel may start a fresh copy, which simply returns to the starting data. Resetting before the meeting avoids surprises.

## Walkthrough

### 1. Sign-in (30 seconds)

"Every merchant gets a rewards account. In the demo we can step into any merchant or staff member." Click **Coastal Kitchen & Co.** (marked "Start here").

### 2. Overview: value at a glance (2 minutes)

- **5,250 available points** from four fundings, including three renewals.
- **3,200 pending points** from the most recent renewal. They become spendable after 8 on-time payments. *Retention point: points reward on-time repayment as well as the funding itself.*
- **Gold tier**, 7,250 points from Platinum. *Retention point: the next renewal is the fastest way up.*
- The membership card and the "Your next reward" card show what the merchant can claim right now.

### 3. Rewards catalog (1.5 minutes)

- Open **Rewards catalog**. Show the category filters and toggle **Affordable with my points**.
- Point out tier-locked rewards (Smart Watch, Weekend Getaway at Platinum) and the out-of-stock state. *Aspirational rewards give merchants a reason to keep funding with us.*

### 4. Redeem a reward (2 minutes)

- Open **Premium Headphones**. Choose a color and enter a street address and ZIP.
- Click **Review claim**. The confirmation shows points spent and the remaining balance (750).
- Confirm. Show the receipt and its fulfillment progress. The balance in the header updates immediately.

### 5. Activity, benefits and referrals (2 minutes)

- **Points activity**: every point is traceable to a funding, bonus or redemption.
- **Member benefits**: Silver, Gold and Platinum, plus milestones such as anniversaries.
- **Refer a business**: copy the referral link, or submit a referral. *Acquisition point: referrals are rewarded only when the referred business funds.*

### 6. Staff view (3 minutes)

Open the account menu, choose **Switch demo account**, then pick **Renewals Manager**.

- **Dashboard**: claims waiting, points outstanding and a ledger check confirming every balance reconciles.
- **Claims queue**: open the headphones claim from step 4 and click **Mark delivered**. The merchant sees the update.
- **Merchants → Coastal Kitchen & Co.**: the full ledger. Click **Simulate funding** and record a renewal; then submit the same external ID again to show the duplicate is ignored. *This is how Salesforce or n8n will feed funding events without double-awarding.*
- **Program settings**: earning rate, release rule, tiers and bonuses are all configurable, and every change requires a reason.
- **Audit log**: every staff action is recorded with who, when and why.

### 7. Close (30 seconds)

"The merchant experience and the staff tooling are built. To go live we need decisions on the program economics, a fulfillment vendor and the Salesforce connection." Then reset the demo data for the next viewing.

## Questions to expect

| Question | Answer |
| --- | --- |
| Is this connected to Salesforce? | Not yet. The endpoint that receives funding events is built and protected against duplicates. The Salesforce field mapping needs to be agreed with the Salesforce owner. |
| Are gift cards real? | No. Claims go to a staff fulfillment queue. A gift card vendor can be connected later without changing the merchant experience. |
| How do merchants log in? | The demo uses a sample-account picker. Production needs a real sign-in, such as an email magic link or the company identity provider. |
| Are the point values final? | No. Earning rate, tiers, bonuses, limits and reward prices are placeholders, adjustable in Program settings. |
| What does it cost to run? | Hosting on Vercel plus a hosted database for production. Reward costs depend on the point values the business approves. |
| Can points be gamed? | Points are an auditable ledger. Funding events cannot be counted twice, balances cannot go negative, and staff adjustments require a reason and are logged. |

## Path from demo to launch

| Area | Status | Needed to launch |
| --- | --- | --- |
| Merchant experience and staff tools | Built and tested | Final copy review |
| Brand | Aligned with bigthinkcapital.com (logo mark, Sora and DM Sans, navy, blue and gold) | Marketing sign-off |
| Data storage | Temporary demo database | Hosted database (for example Vercel Postgres, Supabase or Turso) |
| Merchant sign-in | Demo account picker | Real sign-in and merchant onboarding |
| Funding events | Endpoint built; simulator in admin | Salesforce or n8n workflow with agreed field mapping |
| Payment status for releasing points | Manual release in admin | Signal from the servicing system |
| Reward fulfillment | Manual staff queue | Gift card vendor and merchandise process |
| Program economics | Placeholder values | Approval from renewals, marketing, finance and compliance |
| Terms and tax treatment | Draft text | Legal and compliance review |
