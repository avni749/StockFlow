# StockFlow

StockFlow is a multi-tenant inventory management and storefront order platform built with Express, Mongoose (MongoDB), and React (Vite).

## Main Features
- **Multi-tenant workspaces:** Each registered business gets an isolated workspace (`tenantId` derived from the authenticated JWT, never from the request body) with `BUSINESS_ADMIN` and `STAFF` roles, plus a `SUPER_ADMIN` role for tenant lifecycle management.
- **Catalog, Suppliers & Purchases:** Manage products (unique `SKU` per tenant), suppliers, and purchase orders (`PENDING` → `RECEIVED`).
- **Inventory & Movement Ledger:** Tracks `available`, `reserved`, and `sold` counts per product alongside an append-only `InventoryMovement` ledger (`PURCHASE_RECEIVED`, `ORDER_RESERVED`, `ORDER_SOLD`, `ORDER_RELEASED`).
- **Low-Stock Alerts:** Background scheduler checks thresholds and sends SMTP email alerts (when configured) to business admins.
- **Public Storefront & Razorpay Test Checkout:** Customers can browse `/<slug>`, add items to cart (up to 20 per product), place orders, pay via Razorpay **test mode** (`rzp_test_...`), and view order status via a private `#token=...` link.

## How Stock & Payments Work
- **Stock Invariant:** `available + reserved + sold` always equals the total units received from purchases. All stock mutations go through `server/src/services/stockService.js` inside MongoDB transactions using conditional updates.
- **Reservation & Checkout:** Placing an order moves units from `available` to `reserved` (`PENDING_PAYMENT` with an `expiresAt` deadline).
- **Failed Payments:** A failed payment (`payment.failed` webhook) **does NOT release stock**. Stock remains `reserved` until the order is paid, explicitly cancelled, or expired by the scheduler.
- **Idempotent Settlement:** `verifyPayment` and the `payment.captured` webhook share `paymentService.applySuccessfulPayment`. A payment moves stock from `reserved` to `sold` at most once.
- **Manual Resolution:** Late payments (after expiry or cancellation) are recorded as `MANUAL_RESOLUTION` without modifying stock, flagged with `paymentNeedsReview: true` in the business Orders view.
- **Razorpay Test Mode Only:** Only `rzp_test_...` key IDs are accepted. Key and webhook secrets are encrypted at rest with AES-256-GCM using `PAYMENT_SECRETS_KEY`.

## Local Setup

### Server
```bash
cd server
npm install
cp .env.example .env
# Fill in your values in server/.env
npm start
```

### Client
```bash
cd client
npm install
npm run dev
```

## Environment Variables (`server/.env.example`)
- `PORT` — API server port (default `5000`)
- `MONGO_URI` — MongoDB connection string (replica set required for transactions)
- `JWT_SECRET` — Secret for signing auth JWTs
- `JWT_EXPIRES_IN` — JWT lifetime (e.g. `1d`)
- `PAYMENT_SECRETS_KEY` — 32-byte base64 key for AES-256-GCM encryption of Razorpay secrets
- `PUBLIC_API_URL` — Public base URL of the backend API (for example `https://<backend-url>`). Used to build the Razorpay webhook URL (`<PUBLIC_API_URL>/api/v1/webhooks/razorpay`) behind proxies like Render.
- `CLIENT_URL` — Comma-separated allowed CORS origins for the frontend (for example `https://<frontend-url>`). Requests from unlisted origins do not receive CORS headers. Outside production, `http://localhost:5173` is also allowed.
- `SUPER_ADMIN_NAME`, `SUPER_ADMIN_EMAIL`, `SUPER_ADMIN_PASSWORD` — Credentials for `src/seed/superAdmin.js`
- `SMTP_HOST`, `SMTP_PORT`, `SMTP_USER`, `SMTP_PASS`, `SMTP_FROM` — Optional SMTP settings for low-stock alert emails

## Running Tests & Build
Server tests use `node --test`, `supertest`, and `mongodb-memory-server` (`MongoMemoryReplSet`) so they never touch `MONGO_URI`:
```bash
cd server
npm test
```
Client production build:
```bash
cd client
npm run build
```

## Deployment

### Backend (Render)
`render.yaml` defines the `stockflow-backend` web service (`rootDir: server`, `npm install`, `node index.js`) with `NODE_ENV=production` and `sync: false` placeholders for secrets and URLs. Set `PUBLIC_API_URL` to your Render backend URL and `CLIENT_URL` to your Vercel frontend URL.

### Frontend (Vercel)
Deploy the `client/` directory as a Vite project on Vercel:
- **Root Directory:** `client`
- **Build Command:** `npm run build`
- **Output Directory:** `dist`
- **Environment Variable:** `VITE_API_URL=https://<backend-url>/api/v1`

### Razorpay Webhook Setup (Test Mode)
1. In your business **Settings → Payments (Razorpay)** card, copy the **Webhook URL** (`<PUBLIC_API_URL>/api/v1/webhooks/razorpay`).
2. In the Razorpay Test Dashboard, create a webhook with that URL and your chosen webhook secret, and subscribe to these two events:
   - `payment.captured`
   - `payment.failed`

## Known Limits
- Payments work in **Razorpay test mode only** (`rzp_test_...`).
- No fulfillment/shipping status tracking beyond `PENDING_PAYMENT`, `PAID`, `CANCELLED`, and `EXPIRED`.
- No returns workflow or automatic Razorpay refunds (`MANUAL_RESOLUTION` orders must be reviewed in Razorpay and handled with the customer).
- Not formally audited for WCAG accessibility compliance.
