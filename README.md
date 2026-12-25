# All Allurel — Backend API

Express 5 + TypeScript + PostgreSQL + Prisma 7. Base path `/api/v1`, port `5000`.
Serves both the customer storefront and the admin studio.

## Setup

1. Node.js 20.19+ and PostgreSQL.
2. `npm install`
3. Copy `.env.example` to `.env` and fill it in (each variable is commented).
4. `npm run db:generate`, then `npm run db:migrate`
5. `npm run db:seed:admin` creates an admin account, or resets its password, from `ADMIN_EMAIL` / `ADMIN_PASSWORD`.
   `ADMIN_ROLE` is optional (STAFF, ADMIN or SUPER_ADMIN). A new account defaults to ADMIN, and an existing account keeps its role.
   PowerShell: `$env:ADMIN_EMAIL="you@shop.in"; $env:ADMIN_PASSWORD="StrongPass123!"; npm run db:seed:admin`
6. `npm run dev`

Check before deploying: `npx tsc --noEmit`, then `npm run build`.

## Architecture

```text
src/
  server.ts               Starts HTTP, the unpaid-order expiry job (every 5 min), graceful shutdown
  app.ts                  Middleware order: helmet, CORS, raw webhook body, JSON, rate limits, routes, errors
  config/                 env.ts (validated with Zod, strict in production), database.ts (Prisma)
  middleware/             auth.ts (requireAuth / requireAdmin / requireAdminManager), error-handler.ts
  utils/                  api-response.ts (success envelope), http-error.ts
  routes/                 Mounts every module router under /api/v1
  modules/
    health/               /health, /ready
    auth/                 register, login, refresh, logout, forgot/reset password
    account/              profile, password change, addresses
    catalog/              categories, products (+ reviews), collections, search, filters
    cms/                  public settings, homepage sections, navigation, footer, pages, banners, contact
    cart/                 cart + wishlist
    checkout/             checkout.routes.ts (summary, place order, Razorpay create/verify)
                          payment.service.ts (stock reserve/deduct/release, payment confirm, webhook, expiry)
    orders/               my orders, cancel, returns, exchanges
    settings/             store-settings.ts (one registry of editable settings: defaults, validation, cache)
    admin/
      admin.routes.ts     Admin login + the /admin guard, then mounts the modules below
      admin.shared.ts     onlySent() (PATCH keeps only the fields that were sent)
      uploads.routes.ts   Cloudinary image uploads
      catalog.routes.ts   categories, products, variants (size/colour/price/stock), images
      inventory.routes.ts stock, adjustments, history, low stock
      orders.routes.ts    orders, status workflow, payments
      aftersales.routes.ts returns, exchanges, refunds, reviews, enquiries
      content.routes.ts   homepage sections, navigation, footer, pages, collections
      banners.routes.ts   banners
      users.routes.ts     staff and customer accounts
      reports.routes.ts   dashboard + report summaries
      settings.routes.ts  store settings
```

## Business rules (all editable in Admin → Settings)

Settings come from the `settings` table, with defaults in `modules/settings/store-settings.ts`:
store details, return window, tax %, shipping fee, free-shipping threshold, COD on/off,
COD fee and limit, online payment on/off, and minimum order. Checkout reads them on every
request, with a 30-second cache that is cleared on save.

## Orders, stock and payments

- **COD:** the order is CONFIRMED immediately and stock is deducted.
- **Razorpay:** stock is reserved. It is confirmed on `/payments/verify` or the webhook
  (idempotent). Unpaid orders expire after 30 minutes and the stock is released.
  A payment that arrives after expiry queues a refund.
- Stock updates use a conditional SQL update, so two buyers cannot both buy the last item.
- Cancelling an order (by the customer or an admin) restocks it and queues a refund if it was paid.
  Admins process refunds through Razorpay or record a manual reference.
- Returns: REQUESTED → APPROVED → RECEIVED (restocked) → REFUND_QUEUED.

## Clients

- **Storefront** (`D:\Poject\storefront`) calls this API only from its own server, and keeps shopper tokens in httpOnly cookies.
  Set the same `INTERNAL_PROXY_SECRET` on both, so the login rate limit counts each shopper separately rather than the storefront server as one client.
- **Admin Studio** (`D:\Poject\frontend`) calls the API from the browser. Its origin must be listed in `CORS_ORIGIN`.

## Security

- JWT (HS256 pinned, a unique `jti` per token). The refresh token is stored as a session row, rotated on use, and all sessions are revoked when the password changes.
- In production the server refuses to start with weak or identical JWT secrets, a wildcard CORS origin, or Razorpay without a webhook secret.
- Rate limits: login 10 attempts per 15 minutes, signup/contact 10 per hour, 300 requests per 15 minutes overall.
- Customers can only see their own orders, carts and addresses. Admin routes return 401 without a token and 403 to customers.
- Public and customer endpoints never return draft products, cost prices, stock counts or courier charges. Cart and wishlist lines are cleaned before they are sent. Links are checked to block `javascript:` URLs.
- Webhook signatures and payment signatures are compared in constant time.

API reference: `docs/openapi.yaml`, Postman collection: `postman/`.
# kalpman_backend
