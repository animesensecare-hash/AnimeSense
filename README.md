# AnimeSense Backend — Complete Single System

## What this is
A complete backend that handles:
- Shopify order webhooks (new orders, carts, customers)
- WhatsApp Business Cloud API (order confirm, tracking, invoices, reviews, abandoned carts)
- Qikink client (auto-create orders, balance check, low-balance alerts)
- Invoice PDF generation (WhatsApp delivery)
- Customer account API (stats, history, details)
- Cron jobs (abandoned cart reminders, review requests, balance checks)

## Setup
1. Copy .env.example → .env
2. Fill all values (Shopify, WhatsApp, Qikink, etc.)
3. npm install
4. NODE_ENV=production node server.js

## Deploy to Render
1. Create new Web Service on Render
2. Set build command: `npm install && npm run start`
3. Set start command: `node server.js`
4. Add environment variables from .env
5. Deploy

## Theme Integration
The theme already calls:
- /api/customer?email=... (customer info)
- /api/order-stats?email=... (dashboard stats)
- /api/order-history?email=... (order history)
- /api/order-detail/:id?email=... (order details)

No changes needed to theme except:
- Add WhatsApp opt-in at checkout (already possible via existing form)
- Add login enforcement (can be done via Shopify settings)

## Testing Locally
1. Run `npm run dev` (nodemon)
2. Open http://localhost:3000/health
3. Test API routes with curl or Postman