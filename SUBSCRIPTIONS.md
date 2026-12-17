# PhotoLab subscriptions

Do **not** run `016_subscriptions.sql` on production until you approve it. Apply it on each studio tenant database the same way as other numbered migrations.

## Audit (what already existed)

- Tenant MySQL, JWT auth, `tblCompany` / `tblEvent` / `tblPhoto` (`size_bytes`).
- S3 via `AWS_*` env (`storage.ts`). Old keys were `events/{eventId}/originals/…`.
- Razorpay in `lib/payments.ts` and `/api/payments/webhook`.
- Audit log and in-app notifications.

## What this adds

Plans (admin-configurable): Starter ₹799 / Professional ₹1,399 / Business ₹2,499 with event, **total** storage, **monthly** delivery, and staff limits. Storage add-ons ₹199 / ₹349 / ₹799.

S3 keys (bucket name unchanged, e.g. `AWS_BUCKET=studio`):

`companies/{companyId}/{YYYY-MM-DD}_{eventId}/originals|previews|thumbs|edits/{file}`

Usage: storage = sum of live photo `stored_bytes`; events counted in the billing cycle (deletes do not free slots); bandwidth counted when `/api/files` actually finishes sending originals, previews, or edits (not thumbs, not failed requests).

Lifecycle: trial (15 days) → active / payment_pending / grace / expired / cancelled. Expired studios cannot create events or upload; photos are **not** deleted.

Payments: checkout → Razorpay/devpay → **server** verify + webhook. Recurring gateway subscriptions are **not** auto-charged yet.

## Environment

Existing: `AWS_BUCKET`, `AWS_REGION`, `AWS_ACCESS_KEY`, `AWS_SECRET_KEY`, `RAZORPAY_*`, `CURRENCY`. No AWS prices are hardcoded into customer plans.

## API

| Method | Path | Notes |
|---|---|---|
| GET | `/api/subscriptions/catalog` | Public plan list |
| GET | `/api/subscriptions/mine` | Current studio usage |
| POST | `/api/subscriptions/checkout` | `{ planCode }` |
| POST | `/api/subscriptions/addons/checkout` | `{ addonCode }` |
| POST | `/api/subscriptions/devpay` | Test gateway only |
| POST | `/api/subscriptions/verify` | Signature + provider fetch |
| POST | `/api/subscriptions/cancel` | Cancel at period end |
| GET | `/api/subscriptions/admin` | Owner list |
| PATCH | `/api/subscriptions/admin/companies/:id` | Plan/status/extra GB |
| PATCH | `/api/subscriptions/admin/plans/:id` | Super Admin |
| PATCH | `/api/subscriptions/admin/addons/:id` | Super Admin |

Razorpay can keep using `/api/payments/webhook`; subscription invoices are matched by `provider_order_id`.

## Rollback

```sql
DROP TABLE IF EXISTS tblBandwidthLog, tblUsageCycle, tblSubscriptionInvoice, tblCompanyAddon, tblCompanySubscription, tblStorageAddon, tblSubscriptionPlan;
```

Leave `tblPhoto.stored_bytes` in place.
