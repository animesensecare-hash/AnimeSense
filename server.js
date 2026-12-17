/**
 * ============================================================================
 * AnimeSense — Complete Single Backend
 * ============================================================================
 *
 * Handles EVERYTHING for your store:
 *   • Shopify webhooks (new orders, carts, customers)
 *   • WhatsApp Business Cloud API (order confirm, tracking, invoices, reviews, abandoned carts)
 *   • Qikink (auto-create orders, balance check, low-balance alerts)
 *   • Invoice PDF generation
 *   • Customer account page API (stats, history, details)
 *   • Login-before-purchase enforcement helpers
 *   • Cron jobs (abandoned cart reminders, review requests, balance checks)
 *
 * Setup:
 *   npm install
 *   cp .env.example .env   (fill every value)
 *   NODE_ENV=production node server.js
 *
 * Shopify webhooks to add in Admin > Settings > Notifications > Webhooks:
 *   • orders/create        → /webhooks/shopify/orders/create
 *   • carts/create         → /webhooks/shopify/carts/create
 *   • customers/create     → /webhooks/shopify/customers/create
 *   • orders/paid          → /webhooks/shopify/orders/paid   (optional)
 *
 * WhatsApp webhook (Meta) → /webhooks/whatsapp  (for message status / replies)
 *
 ============================================================================ */

require('dotenv').config();
const path = require('path');
const fs = require('fs');
const crypto = require('crypto');
const express = require('express');
const cors = require('cors');
const fetch = require('node-fetch');
const Database = require('better-sqlite3');
const { v4: uuidv4 } = require('uuid');
const PDFDocument = require('pdfkit');
const cron = require('node-cron');

const app = express();
const PORT = process.env.PORT || 3000;

// ============================ CONFIGURATION =================================

const CONFIG = {
  SHOPIFY_DOMAIN: process.env.SHOPIFY_STORE_DOMAIN,
  SHOPIFY_CLIENT_ID: process.env.SHOPIFY_CLIENT_ID,
  SHOPIFY_CLIENT_SECRET: process.env.SHOPIFY_CLIENT_SECRET,
  SHOPIFY_WEBHOOK_SECRET: process.env.SHOPIFY_WEBHOOK_SECRET,
  SHOP_NAME: process.env.SHOP_NAME || 'AnimeSense',
  SHOP_SUPPORT_NUMBER: process.env.SHOP_SUPPORT_NUMBER || '',
  SHOP_SUPPORT_EMAIL: process.env.SHOP_SUPPORT_EMAIL || '',
  BASE_URL: process.env.BASE_URL || '',

  WHATSAPP_TOKEN: process.env.WHATSAPP_TOKEN,
  WHATSAPP_PHONE_ID: process.env.WHATSAPP_PHONE_ID,
  WHATSAPP_VERIFY_TOKEN: process.env.WHATSAPP_VERIFY_TOKEN,
  WHATSAPP_OWNER_NUMBER: process.env.WHATSAPP_OWNER_NUMBER,

  QIKINK_USERNAME: process.env.QIKINK_USERNAME,
  QIKINK_PASSWORD: process.env.QIKINK_PASSWORD,
  QIKINK_LOW_BALANCE_THRESHOLD: parseInt(process.env.QIKINK_LOW_BALANCE_THRESHOLD || '500', 10),

  RAZORPAY_KEY_ID: process.env.RAZORPAY_KEY_ID,
  RAZORPAY_KEY_SECRET: process.env.RAZORPAY_KEY_SECRET,

  SMTP_HOST: process.env.SMTP_HOST,
  SMTP_PORT: process.env.SMTP_PORT,
  SMTP_USER: process.env.SMTP_USER,
  SMTP_PASS: process.env.SMTP_PASS,
};

// ============================== DATABASE ====================================
// Single SQLite file. Every table below serves one purpose.

const DB_PATH = path.join(__dirname, 'animesense.db');
const db = new Database(DB_PATH);
db.pragma('journal_mode = WAL');

db.exec(`
  CREATE TABLE IF NOT EXISTS customers (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    shopify_customer_id TEXT,
    email TEXT UNIQUE NOT NULL,
    phone TEXT,
    first_name TEXT,
    last_name TEXT,
    whatsapp_opt_in INTEGER DEFAULT 0,
    created_at TEXT DEFAULT CURRENT_TIMESTAMP,
    updated_at TEXT DEFAULT CURRENT_TIMESTAMP
  );

  CREATE TABLE IF NOT EXISTS orders (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    shopify_order_id TEXT UNIQUE NOT NULL,
    order_name TEXT,
    customer_email TEXT,
    customer_phone TEXT,
    total_price REAL,
    currency TEXT DEFAULT 'INR',
    status TEXT DEFAULT 'live',
    financial_status TEXT,
    fulfilment_status TEXT,
    qikink_order_id TEXT,
    qikink_status TEXT,
    qikink_error TEXT,
    balance_deducted INTEGER DEFAULT 0,
    invoice_sent INTEGER DEFAULT 0,
    review_sent INTEGER DEFAULT 0,
    whatsapp_sent INTEGER DEFAULT 0,
    created_at TEXT DEFAULT CURRENT_TIMESTAMP,
    updated_at TEXT DEFAULT CURRENT_TIMESTAMP
  );

  CREATE TABLE IF NOT EXISTS order_items (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    order_id INTEGER NOT NULL,
    shopify_line_item_id TEXT,
    product_title TEXT,
    quantity INTEGER,
    price REAL,
    qikink_product_id TEXT,
    qikink_status TEXT,
    FOREIGN KEY(order_id) REFERENCES orders(id)
  );

  CREATE TABLE IF NOT EXISTS abandoned_carts (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    checkout_token TEXT,
    customer_email TEXT,
    customer_phone TEXT,
    cart_total REAL,
    reminder_sent_count INTEGER DEFAULT 0,
    last_reminder_at TEXT,
    converted INTEGER DEFAULT 0,
    created_at TEXT DEFAULT CURRENT_TIMESTAMP
  );

  CREATE TABLE IF NOT EXISTS whatsapp_logs (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    to_number TEXT,
    message_type TEXT,
    message_body TEXT,
    whatsapp_message_id TEXT,
    status TEXT,
    sent_at TEXT DEFAULT CURRENT_TIMESTAMP
  );

  CREATE TABLE IF NOT EXISTS alerts (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    type TEXT,
    message TEXT,
    resolved INTEGER DEFAULT 0,
    created_at TEXT DEFAULT CURRENT_TIMESTAMP
  );

  CREATE TABLE IF NOT EXISTS review_requests (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    order_id INTEGER NOT NULL,
    customer_email TEXT,
    sent INTEGER DEFAULT 0,
    sent_at TEXT,
    responded INTEGER DEFAULT 0,
    FOREIGN KEY(order_id) REFERENCES orders(id)
  );
`);

const insertCustomer = db.prepare(
  'INSERT OR IGNORE INTO customers (shopify_customer_id, email, phone, first_name, last_name) VALUES (?, ?, ?, ?, ?)'
);
const updateCustomer = db.prepare(
  'UPDATE customers SET phone = COALESCE(?, phone), first_name = COALESCE(?, first_name), last_name = COALESCE(?, last_name), updated_at = CURRENT_TIMESTAMP WHERE email = ?'
);
const insertOrder = db.prepare(
  'INSERT OR IGNORE INTO orders (shopify_order_id, order_name, customer_email, customer_phone, total_price, currency, status, financial_status, fulfilment_status) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)'
);
const updateOrderStatus = db.prepare(
  'UPDATE orders SET status = ?, financial_status = ?, fulfilment_status = ?, updated_at = CURRENT_TIMESTAMP WHERE shopify_order_id = ?'
);
const setQikinkOrder = db.prepare(
  'UPDATE orders SET qikink_order_id = ?, qikink_status = ?, qikink_error = ?, balance_deducted = ?, updated_at = CURRENT_TIMESTAMP WHERE shopify_order_id = ?'
);
const markInvoiceSent = db.prepare(
  'UPDATE orders SET invoice_sent = 1, updated_at = CURRENT_TIMESTAMP WHERE shopify_order_id = ?'
);
const markReviewSent = db.prepare(
  'UPDATE orders SET review_sent = 1, updated_at = CURRENT_TIMESTAMP WHERE shopify_order_id = ?'
);
const markWhatsAppSent = db.prepare(
  'UPDATE orders SET whatsapp_sent = 1, updated_at = CURRENT_TIMESTAMP WHERE shopify_order_id = ?'
);
const insertReviewRequest = db.prepare(
  'INSERT OR IGNORE INTO review_requests (order_id, customer_email, sent, sent_at) VALUES (?, ?, 1, CURRENT_TIMESTAMP)'
);
const insertAbandonedCart = db.prepare(
  'INSERT OR IGNORE INTO abandoned_carts (checkout_token, customer_email, customer_phone, cart_total) VALUES (?, ?, ?, ?)'
);
const incrementAbandonedReminder = db.prepare(
  'UPDATE abandoned_carts SET reminder_sent_count = reminder_sent_count + 1, last_reminder_at = CURRENT_TIMESTAMP WHERE id = ?'
);
const markAbandonedConverted = db.prepare(
  'UPDATE abandoned_carts SET converted = 1 WHERE checkout_token = ?'
);
const insertWhatsAppLog = db.prepare(
  'INSERT INTO whatsapp_logs (to_number, message_type, message_body, whatsapp_message_id, status) VALUES (?, ?, ?, ?, ?)'
);
const insertAlert = db.prepare(
  'INSERT INTO alerts (type, message) VALUES (?, ?)'
);

// ============================ MIDDLEWARE ====================================
app.use(cors());
app.use(express.json({ limit: '2mb' }));
app.use(express.urlencoded({ extended: false, limit: '2mb' }));

// Raw body for Shopify webhook signature verification
app.use('/webhooks/shopify', express.raw({ type: '*/*' }));

app.use((req, res, next) => {
  res.setHeader('X-Powered-By', 'AnimeSense Backend');
  next();
});

// ============================ HELPERS =======================================

function normalizePhone(phone) {
  if (!phone) return '';
  let p = String(phone).replace(/\D/g, '');
  if (p.startsWith('0')) p = '91' + p;
  if (!p.startsWith('91')) p = '91' + p;
  return '+' + p;
}

function cleanPhone(phone) {
  return normalizePhone(phone).replace('+', '');
}

function nowISO() {
  return new Date().toISOString();
}

function logWhatsApp(toNumber, type, body, messageId, status) {
  try {
    insertWhatsAppLog.run(toNumber, type, body, messageId || null, status || 'sent');
  } catch (e) {
    console.error('WhatsApp log error:', e.message);
  }
}

function addAlert(type, message) {
  try {
    insertAlert.run(type, message);
  } catch (e) {
    console.error('Alert error:', e.message);
  }
}

// ============================ WHATSAPP CLIENT ===============================

async function whatsappSend(toNumber, body, type = 'text') {
  if (!CONFIG.WHATSAPP_TOKEN || !CONFIG.WHATSAPP_PHONE_ID) {
    throw new Error('WhatsApp not configured');
  }

  const phone = cleanPhone(toNumber);
  const url = `https://graph.facebook.com/v18.0/${CONFIG.WHATSAPP_PHONE_ID}/messages`;

  let payload;
  if (type === 'template') {
    payload = {
      messaging_product: 'whatsapp',
      to: phone,
      type: 'template',
      template: body,
    };
  } else {
    payload = {
      messaging_product: 'whatsapp',
      to: phone,
      type: 'text',
      text: { body },
    };
  }

  const res = await fetch(url, {
    method: 'POST',
    headers: {
      Authorization: `Bearer ${CONFIG.WHATSAPP_TOKEN}`,
      'Content-Type': 'application/json',
    },
    body: JSON.stringify(payload),
  });

  const data = await res.json().catch(() => ({}));
  const messageId = data.messages?.[0]?.id || null;
  const status = res.ok ? 'sent' : 'failed';

  logWhatsApp(phone, type, JSON.stringify(body), messageId, status);

  if (!res.ok) {
    console.error('WhatsApp API error:', data);
    throw new Error(`WhatsApp send failed: ${res.status} ${JSON.stringify(data)}`);
  }

  return data;
}

async function whatsappSendInvoice(toNumber, orderName, pdfBuffer, invoiceNumber) {
  if (!CONFIG.WHATSAPP_TOKEN || !CONFIG.WHATSAPP_PHONE_ID) {
    throw new Error('WhatsApp not configured');
  }

  // Upload media to WhatsApp
  const uploadUrl = `https://graph.facebook.com/v18.0/${CONFIG.WHATSAPP_PHONE_ID}/media`;
  const form = new FormData(); // Node 18+ global
  form.append('file', pdfBuffer, { filename: `invoice-${invoiceNumber}.pdf` });
  form.append('type', 'application/pdf');
  form.append('messaging_product', 'whatsapp');

  const uploadRes = await fetch(uploadUrl, {
    method: 'POST',
    headers: { Authorization: `Bearer ${CONFIG.WHATSAPP_TOKEN}` },
    body: form,
  });

  const uploadData = await uploadRes.json().catch(() => ({}));
  const mediaId = uploadData.id;

  if (!mediaId) {
    throw new Error('WhatsApp media upload failed: ' + JSON.stringify(uploadData));
  }

  // Send document message
  const phone = cleanPhone(toNumber);
  const msgUrl = `https://graph.facebook.com/v18.0/${CONFIG.WHATSAPP_PHONE_ID}/messages`;
  const payload = {
    messaging_product: 'whatsapp',
    to: phone,
    type: 'document',
    document: {
      link: `https://api.facebook.com/v18.0/${mediaId}`,
      filename: `Invoice-${invoiceNumber}.pdf`,
      caption: `🧾 Your AnimeSense Invoice — Order #${orderName}`,
    },
  };

  const msgRes = await fetch(msgUrl, {
    method: 'POST',
    headers: {
      Authorization: `Bearer ${CONFIG.WHATSAPP_TOKEN}`,
      'Content-Type': 'application/json',
    },
    body: JSON.stringify(payload),
  });

  const msgData = await msgRes.json().catch(() => ({}));
  const messageId = msgData.messages?.[0]?.id || null;
  logWhatsApp(phone, 'invoice', `Invoice ${invoiceNumber} for ${orderName}`, messageId, msgRes.ok ? 'sent' : 'failed');

  if (!msgRes.ok) {
    throw new Error(`WhatsApp invoice send failed: ${msgRes.status} ${JSON.stringify(msgData)}`);
  }

  return msgData;
}

// ============================ QIKINK CLIENT =================================

function qikinkAuth() {
  return Buffer.from(`${CONFIG.QIKINK_USERNAME}:${CONFIG.QIKINK_PASSWORD}`).toString('base64');
}

async function qikinkRequest(method, endpoint, body) {
  if (!CONFIG.QIKINK_USERNAME || !CONFIG.QIKINK_PASSWORD) {
    throw new Error('Qikink not configured');
  }

  const base = 'https://api.qikink.com';
  const url = base + endpoint;

  const res = await fetch(url, {
    method,
    headers: {
      Authorization: 'Basic ' + qikinkAuth(),
      'Content-Type': 'application/json',
      Accept: 'application/json',
    },
    body: body ? JSON.stringify(body) : undefined,
  });

  const data = await res.json().catch(() => ({}));
  if (!res.ok) {
    throw new Error(`Qikink API ${method} ${endpoint} failed: ${res.status} ${JSON.stringify(data)}`);
  }
  return data;
}

async function qikinkGetBalance() {
  // Qikink balance endpoint — adjust if their API path differs
  return qikinkRequest('GET', '/api/v1/wallet/balance');
}

async function qikinkCreateOrder(orderData) {
  return qikinkRequest('POST', '/api/v1/orders', orderData);
}

// ============================ INVOICE PDF ===================================

function generateInvoicePDF(order, items) {
  return new Promise((resolve, reject) => {
    const doc = new PDFDocument({ margin: 50, size: 'A4' });
    const chunks = [];
    doc.on('data', (c) => chunks.push(c));
    doc.on('end', () => resolve(Buffer.concat(chunks)));
    doc.on('error', reject);

    const invoiceNumber = `INV-${order.order_name || order.shopify_order_id}`;
    const date = new Date(order.created_at).toLocaleDateString();

    doc.fontSize(22).font('Helvetica-Bold').fillColor('#7c3aed').text('AnimeSense', 50, 45);
    doc.fontSize(10).font('Helvetica').fillColor('#666').text('INVOICE', 400, 50, { align: 'right' });
    doc.moveDown(0.5);

    doc.fontSize(9).text(`Invoice #: ${invoiceNumber}`, 50, null, { continued: true });
    doc.text(`   Date: ${date}`, { align: 'right' });
    doc.text(`Order #: ${order.order_name}`);
    doc.text(`Customer: ${order.customer_email}`);
    if (order.customer_phone) doc.text(`Phone: ${order.customer_phone}`);
    doc.moveDown(1);

    // Items table
    const tableTop = doc.y;
    const headers = ['Product', 'Qty', 'Price', 'Total'];
    const colX = [50, 250, 320, 400];

    doc.fontSize(8).font('Helvetica-Bold').fillColor('#7c3aed');
    headers.forEach((h, i) => doc.text(h, colX[i], tableTop));
    doc.moveDown(0.3);

    doc.fontSize(8).font('Helvetica').fillColor('#111');
    let grandTotal = 0;
    let y = tableTop + 20;
    items.forEach((item) => {
      const lineTotal = (item.price || 0) * (item.quantity || 1);
      grandTotal += lineTotal;
      doc.text(item.product_title, 50, y);
      doc.text(String(item.quantity), 250, y);
      doc.text(`₹${item.price}`, 320, y);
      doc.text(`₹${lineTotal.toFixed(2)}`, 400, y);
      y += 16;
    });

    doc.moveTo(50, y).lineTo(550, y).stroke();
    y += 10;
    doc.fontSize(10).font('Helvetica-Bold').text('TOTAL', 400, y, { align: 'right' });
    doc.text(`₹${grandTotal.toFixed(2)}`, 500, y, { align: 'right' });

    doc.moveDown(2);
    doc.fontSize(8).font('Helvetica').fillColor('#666');
    doc.text(`Thank you for shopping with ${CONFIG.SHOP_NAME}!`, 50, y + 20);
    doc.text(`For support: ${CONFIG.SHOP_SUPPORT_EMAIL} | ${CONFIG.SHOP_SUPPORT_NUMBER}`, 50, null);

    doc.end();
  });
}

// ============================ SHOPIFY HELPERS ===============================

let shopifyTokenCache = { token: null, expiresAt: 0 };

async function getShopifyAccessToken() {
  if (shopifyTokenCache.token && Date.now() < shopifyTokenCache.expiresAt - 5 * 60 * 1000) {
    return shopifyTokenCache.token;
  }
  const res = await fetch(`https://${CONFIG.SHOPIFY_DOMAIN}/admin/oauth/access_token`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({
      client_id: CONFIG.SHOPIFY_CLIENT_ID,
      client_secret: CONFIG.SHOPIFY_CLIENT_SECRET,
      grant_type: 'client_credentials',
    }),
  });
  const data = await res.json().catch(() => ({}));
  if (!res.ok || !data.access_token) {
    throw new Error(`Shopify token request failed: ${res.status} ${JSON.stringify(data)}`);
  }
  shopifyTokenCache = {
    token: data.access_token,
    expiresAt: Date.now() + (data.expires_in || 86399) * 1000,
  };
  return shopifyTokenCache.token;
}

async function shopifyHeaders() {
  return {
    'X-Shopify-Access-Token': await getShopifyAccessToken(),
    'Content-Type': 'application/json',
    Accept: 'application/json',
  };
}

async function shopifyGet(path) {
  const url = `https://${CONFIG.SHOPIFY_DOMAIN}/admin/api/2024-01${path}`;
  const res = await fetch(url, { headers: await shopifyHeaders() });
  if (!res.ok) {
    const text = await res.text().catch(() => '');
    throw new Error(`Shopify GET ${path} failed: ${res.status} ${text}`);
  }
  return res.json();
}

async function shopifyPut(path, body) {
  const url = `https://${CONFIG.SHOPIFY_DOMAIN}/admin/api/2024-01${path}`;
  const res = await fetch(url, {
    method: 'PUT',
    headers: await shopifyHeaders(),
    body: JSON.stringify(body),
  });
  if (!res.ok) {
    const text = await res.text().catch(() => '');
    throw new Error(`Shopify PUT ${path} failed: ${res.status} ${text}`);
  }
  return res.json();
}

// ============================ WEBHOOK VERIFICATION ==========================

function verifyShopifyHmac(rawBody, hmacHeader) {
  if (!CONFIG.SHOPIFY_WEBHOOK_SECRET) return true; // dev mode
  const hmac = crypto.createHmac('sha256', CONFIG.SHOPIFY_WEBHOOK_SECRET);
  hmac.update(rawBody);
  const digest = hmac.digest('base64');
  return crypto.timingSafeEqual(Buffer.from(digest), Buffer.from(hmacHeader || ''));
}

// ============================ ROUTES ========================================

// Health
app.get('/health', (req, res) => {
  res.json({ ok: true, service: 'animesense-backend', time: nowISO() });
});

// ---- Customer account API (used by theme) ----

// GET /api/customer?email=...  -> customer info + opt-in status
app.get('/api/customer', async (req, res) => {
  try {
    const email = req.query.email;
    if (!email) return res.status(400).json({ ok: false, error: 'email required' });

    const row = db.prepare('SELECT * FROM customers WHERE email = ?').get(email);
    if (!row) {
      return res.json({ ok: true, exists: false, email, whatsapp_opt_in: 0 });
    }
    res.json({ ok: true, exists: true, ...row });
  } catch (e) {
    res.status(500).json({ ok: false, error: e.message });
  }
});

// POST /api/customer/whatsapp-opt-in  -> set WhatsApp opt-in
app.post('/api/customer/whatsapp-opt-in', async (req, res) => {
  try {
    const { email, optIn } = req.body;
    if (!email) return res.status(400).json({ ok: false, error: 'email required' });

    // Ensure customer exists
    db.prepare('INSERT OR IGNORE INTO customers (email) VALUES (?)').run(email);
    const stmt = db.prepare(
      'UPDATE customers SET whatsapp_opt_in = ?, updated_at = CURRENT_TIMESTAMP WHERE email = ?'
    );
    stmt.run(optIn ? 1 : 0, email);

    res.json({ ok: true, email, whatsapp_opt_in: optIn ? 1 : 0 });
  } catch (e) {
    res.status(500).json({ ok: false, error: e.message });
  }
});

// GET /api/order-stats?email=...
app.get('/api/order-stats', async (req, res) => {
  try {
    const email = req.query.email;
    if (!email) return res.status(400).json({ ok: false, error: 'email required' });

    const rows = db.prepare(
      'SELECT * FROM orders WHERE customer_email = ? ORDER BY created_at DESC'
    ).all(email);

    let total = 0, completed = 0, cancelled = 0, live = 0;
    rows.forEach((o) => {
      total++;
      if (o.status === 'cancelled' || o.fulfilment_status === 'cancelled') cancelled++;
      else if (o.fulfilment_status === 'fulfilled') completed++;
      else live++;
    });

    res.json({ ok: true, email, total, completed, cancelled, live });
  } catch (e) {
    res.status(500).json({ ok: false, error: e.message });
  }
});

// GET /api/order-history?email=&limit=50
app.get('/api/order-history', async (req, res) => {
  try {
    const email = req.query.email;
    const limit = Math.min(parseInt(req.query.limit, 10) || 50, 200);
    if (!email) return res.status(400).json({ ok: false, error: 'email required' });

    const rows = db.prepare(
      'SELECT * FROM orders WHERE customer_email = ? ORDER BY created_at DESC LIMIT ?'
    ).all(email, limit);

    const orders = rows.map((o) => ({
      id: o.shopify_order_id,
      name: o.order_name,
      created_at: o.created_at,
      status_label: o.status.toUpperCase(),
      status_class: 'is-' + o.status,
      financial_status: o.financial_status,
      fulfilment_status: o.fulfilment_status,
      total_price: o.total_price,
      currency: o.currency,
      email: o.customer_email,
      cancelled: o.status === 'cancelled',
      qikink_order_id: o.qikink_order_id,
      qikink_status: o.qikink_status,
    }));

    res.json({ ok: true, email, orders, count: orders.length });
  } catch (e) {
    res.status(500).json({ ok: false, error: e.message });
  }
});

// GET /api/order-detail/:id?email=...
app.get('/api/order-detail/:id', async (req, res) => {
  try {
    const id = req.params.id;
    const email = req.query.email;
    if (!email) return res.status(400).json({ ok: false, error: 'email required' });

    const order = db.prepare('SELECT * FROM orders WHERE shopify_order_id = ?').get(id);
    if (!order) return res.status(404).json({ ok: false, error: 'Order not found' });
    if (order.customer_email !== email) {
      return res.status(403).json({ ok: false, error: 'Order does not belong to this customer' });
    }

    const items = db.prepare('SELECT * FROM order_items WHERE order_id = (SELECT id FROM orders WHERE shopify_order_id = ?)').all(id);

    res.json({
      ok: true,
      order: {
        id: order.shopify_order_id,
        name: order.order_name,
        created_at: order.created_at,
        status_label: order.status.toUpperCase(),
        financial_status: order.financial_status,
        fulfilment_status: order.fulfilment_status,
        total_price: order.total_price,
        currency: order.currency,
        email: order.customer_email,
        phone: order.customer_phone,
        qikink_order_id: order.qikink_order_id,
        qikink_status: order.qikink_status,
        invoice_sent: order.invoice_sent,
        review_sent: order.review_sent,
        whatsapp_sent: order.whatsapp_sent,
      },
      items: items.map((i) => ({
        title: i.product_title,
        quantity: i.quantity,
        price: i.price,
        qikink_status: i.qikink_status,
      })),
    });
  } catch (e) {
    res.status(500).json({ ok: false, error: e.message });
  }
});

// POST /api/customer/update  -> update customer details (phone, name)
app.post('/api/customer/update', async (req, res) => {
  try {
    const { email, phone, first_name, last_name } = req.body;
    if (!email) return res.status(400).json({ ok: false, error: 'email required' });

    db.prepare('INSERT OR IGNORE INTO customers (email) VALUES (?)').run(email);
    updateCustomer.run(phone || null, first_name || null, last_name || null, email);

    res.json({ ok: true, email });
  } catch (e) {
    res.status(500).json({ ok: false, error: e.message });
  }
});

// ---- Internal: record a new order from Shopify webhook ----

function recordShopifyOrder(order) {
  const shopifyId = String(order.id);
  const email = order.email || order.customer?.email || '';
  const phone = normalizePhone(
    (order.billing_address && order.billing_address.phone) ||
    (order.shipping_address && order.shipping_address.phone) ||
    (order.customer && order.customer.phone) ||
    ''
  );

  const existing = db.prepare('SELECT id FROM orders WHERE shopify_order_id = ?').get(shopifyId);
  if (!existing) {
    insertOrder.run(
      shopifyId,
      order.name || `#${order.order_number}`,
      email,
      phone,
      parseFloat(order.total_price || 0),
      order.currency || 'INR',
      'live',
      order.financial_status || 'pending',
      order.fulfillment_status || 'unfulfilled'
    );
  } else {
    updateOrderStatus.run(
      'live',
      order.financial_status || 'pending',
      order.fulfillment_status || 'unfulfilled',
      shopifyId
    );
  }

  // Ensure customer row
  if (email) {
    db.prepare('INSERT OR IGNORE INTO customers (email, phone, first_name, last_name) VALUES (?, ?, ?, ?)').run(
      email,
      phone || null,
      order.customer?.first_name || null,
      order.customer?.last_name || null
    );
  }

  // Record line items
  const orderRow = db.prepare('SELECT id FROM orders WHERE shopify_order_id = ?').get(shopifyId);
  (order.line_items || []).forEach((item) => {
    db.prepare(
      'INSERT OR IGNORE INTO order_items (order_id, shopify_line_item_id, product_title, quantity, price) VALUES (?, ?, ?, ?, ?)'
    ).run(
      orderRow.id,
      String(item.id),
      item.title,
      item.quantity,
      parseFloat(item.price || 0)
    );
  });

  return { shopifyId, email, phone };
}

// ---- Shopify webhooks ----

app.post('/webhooks/shopify/orders/create', (req, res) => {
  const hmac = req.headers['x-shopify-hmac-sha256'];
  if (!verifyShopifyHmac(req.body, hmac)) {
    return res.status(401).json({ ok: false, error: 'Invalid HMAC' });
  }

  try {
    const order = JSON.parse(req.body.toString());
    const info = recordShopifyOrder(order);

    // Fire-and-forget async processing
    processNewOrder(order, info.email, info.phone).catch((e) => {
      console.error('processNewOrder error:', e.message);
      addAlert('order_processing', `Failed to process order ${order.name}: ${e.message}`);
    });

    res.json({ ok: true, received: true });
  } catch (e) {
    console.error('Webhook orders/create error:', e.message);
    res.status(400).json({ ok: false, error: e.message });
  }
});

app.post('/webhooks/shopify/orders/paid', (req, res) => {
  const hmac = req.headers['x-shopify-hmac-sha256'];
  if (!verifyShopifyHmac(req.body, hmac)) return res.status(401).json({ ok: false, error: 'Invalid HMAC' });
  try {
    const order = JSON.parse(req.body.toString());
    updateOrderStatus.run('live', 'paid', order.fulfillment_status || 'unfulfilled', String(order.id));
    res.json({ ok: true });
  } catch (e) {
    res.status(400).json({ ok: false, error: e.message });
  }
});

app.post('/webhooks/shopify/carts/create', (req, res) => {
  const hmac = req.headers['x-shopify-hmac-sha256'];
  if (!verifyShopifyHmac(req.body, hmac)) return res.status(401).json({ ok: false, error: 'Invalid HMAC' });
  try {
    const cart = JSON.parse(req.body.toString());
    const email = cart.email || '';
    const phone = normalizePhone(cart.phone || '');
    const total = parseFloat(cart.total_price || 0);

    if (email || phone) {
      insertAbandonedCart.run(cart.token, email || null, phone || null, total);
    }
    res.json({ ok: true });
  } catch (e) {
    res.status(400).json({ ok: false, error: e.message });
  }
});

app.post('/webhooks/shopify/customers/create', (req, res) => {
  const hmac = req.headers['x-shopify-hmac-sha256'];
  if (!verifyShopifyHmac(req.body, hmac)) return res.status(401).json({ ok: false, error: 'Invalid HMAC' });
  try {
    const c = JSON.parse(req.body.toString());
    db.prepare(
      'INSERT OR IGNORE INTO customers (shopify_customer_id, email, phone, first_name, last_name) VALUES (?, ?, ?, ?, ?)'
    ).run(String(c.id), c.email, normalizePhone(c.phone), c.first_name, c.last_name);
    res.json({ ok: true });
  } catch (e) {
    res.status(400).json({ ok: false, error: e.message });
  }
});

// ---- WhatsApp webhook (Meta message status / replies) ----

app.get('/webhooks/whatsapp', (req, res) => {
  const mode = req.query['hub.mode'];
  const token = req.query['hub.verify_token'];
  const challenge = req.query['hub.challenge'];
  if (mode === 'subscribe' && token === CONFIG.WHATSAPP_VERIFY_TOKEN) {
    return res.status(200).send(challenge);
  }
  res.sendStatus(403);
});

app.post('/webhooks/whatsapp', express.json(), (req, res) => {
  try {
    const entry = req.body.entry?.[0];
    if (!entry) return res.json({ ok: true });

    const changes = entry.changes || [];
    changes.forEach((change) => {
      const value = change.value || {};
      const messages = value.messages || [];
      messages.forEach((msg) => {
        // Store inbound replies if you want later — for now just acknowledge
        console.log('WhatsApp inbound:', msg.from, msg.type);
      });
      const statuses = value.statuses || [];
      statuses.forEach((s) => {
        console.log('WhatsApp status:', s.id, s.status);
      });
    });

    res.json({ ok: true });
  } catch (e) {
    console.error('WhatsApp webhook error:', e.message);
    res.json({ ok: true });
  }
});

// ============================ CORE ORDER FLOW ===============================

/**
 * processNewOrder — runs after every new Shopify order.
 * 1. Auto-create Qikink order
 * 2. Send WhatsApp order confirmation (if opted in)
 * 3. If Qikink balance low → alert owner
 */
async function processNewOrder(order, customerEmail, customerPhone) {
  const orderName = order.name || `#${order.order_number}`;
  const items = (order.line_items || []).map((i) => ({
    title: i.title,
    quantity: i.quantity,
    price: i.price,
    sku: i.sku || '',
  }));

  // ---- 1. Qikink auto-create ----
  let qikinkResult = null;
  let balanceLow = false;

  try {
    const qikinkPayload = {
      customer_name: (order.customer && order.customer.first_name) || order.email,
      customer_email: order.email,
      customer_phone: customerPhone || order.phone || '',
      shipping_address: order.shipping_address || {},
      items: items.map((i) => ({
        product_name: i.title,
        quantity: i.quantity,
      })),
      order_id: orderName,
      payment_mode: order.financial_status === 'paid' ? 'Prepaid' : 'COD',
      total_amount: order.total_price,
    };

    qikinkResult = await qikinkCreateOrder(qikinkPayload);

    const qikinkOrderId = qikinkResult.order_id || qikinkResult.id || qikinkResult.data?.order_id;
    const qikinkStatus = qikinkResult.status || qikinkResult.data?.status || 'created';

    const orderRow = db.prepare('SELECT id FROM orders WHERE shopify_order_id = ?').get(String(order.id));
    if (orderRow && qikinkOrderId) {
      setQikinkOrder.run(qikinkOrderId, qikinkStatus, null, 1, String(order.id));
    }

    // Check balance after creating
    try {
      const bal = await qikinkGetBalance();
      const avail = parseFloat(bal.available_balance || bal.balance || bal.data?.available_balance || 0);
      if (avail < CONFIG.QIKINK_LOW_BALANCE_THRESHOLD) {
        balanceLow = true;
        addAlert('low_balance', `Qikink balance low: ₹${avail}. Top up before fulfilling more orders.`);
        if (CONFIG.WHATSAPP_OWNER_NUMBER) {
          await whatsappSend(
            CONFIG.WHATSAPP_OWNER_NUMBER,
            `⚠️ *AnimeSense Alert*\nQikink balance is low (₹${avail.toFixed(2)}). Please top up to auto-fulfil new orders.\nOrder ${orderName} was just placed.`,
            'text'
          );
        }
      }
    } catch (balErr) {
      console.error('Qikink balance check failed:', balErr.message);
    }
  } catch (qErr) {
    console.error('Qikink create failed for', orderName, qErr.message);
    const orderRow = db.prepare('SELECT id FROM orders WHERE shopify_order_id = ?').get(String(order.id));
    if (orderRow) {
      setQikinkOrder.run(null, 'failed', qErr.message, 0, String(order.id));
    }
    addAlert('qikink_error', `Qikink order failed for ${orderName}: ${qErr.message}`);
  }

  // ---- 2. WhatsApp order confirmation ----
  const shouldSendWhatsApp = customerPhone && CONFIG.WHATSAPP_TOKEN && CONFIG.WHATSAPP_PHONE_ID;
  if (shouldSendWhatsApp) {
    try {
      const itemsText = items.map((i) => `• ${i.title} ×${i.quantity}`).join('\n');
      const body =
        `✅ *Order Confirmed — AnimeSense*\n\n` +
        `Order: *${orderName}*\n` +
        `Items:\n${itemsText}\n\n` +
        `Total: ₹${parseFloat(order.total_price || 0).toFixed(2)}\n` +
        `Status: ${qikinkResult ? 'Sent to fulfilment' : 'Pending fulfilment'}\n\n` +
        `We'll WhatsApp you the tracking link once it ships.\n` +
        `Thank you! 🎌`;

      await whatsappSend(customerPhone, body, 'text');
      const orderRow = db.prepare('SELECT id FROM orders WHERE shopify_order_id = ?').get(String(order.id));
      if (orderRow) markWhatsAppSent.run(String(order.id));
    } catch (wErr) {
      console.error('WhatsApp confirmation failed:', wErr.message);
    }
  }

  return { qikinkResult, balanceLow };
}

// ---- Manual order detail route (theme clicks View More) ----

// POST /api/order/create-qikink  -> manually push an existing order to Qikink
app.post('/api/order/create-qikink', async (req, res) => {
  try {
    const { shopify_order_id } = req.body;
    if (!shopify_order_id) return res.status(400).json({ ok: false, error: 'shopify_order_id required' });

    const order = db.prepare('SELECT * FROM orders WHERE shopify_order_id = ?').get(shopify_order_id);
    if (!order) return res.status(404).json({ ok: false, error: 'Order not found' });

    const items = db.prepare(
      'SELECT * FROM order_items WHERE order_id = (SELECT id FROM orders WHERE shopify_order_id = ?)'
    ).all(shopify_order_id);

    const qikinkPayload = {
      customer_name: order.order_name,
      customer_email: order.customer_email,
      customer_phone: order.customer_phone || '',
      items: items.map((i) => ({ product_name: i.product_title, quantity: i.quantity })),
      order_id: order.order_name,
      payment_mode: order.financial_status === 'paid' ? 'Prepaid' : 'COD',
      total_amount: order.total_price,
    };

    const result = await qikinkCreateOrder(qikinkPayload);
    const qikinkOrderId = result.order_id || result.id || result.data?.order_id;
    const qikinkStatus = result.status || result.data?.status || 'created';

    setQikinkOrder.run(qikinkOrderId, qikinkStatus, null, 1, shopify_order_id);

    res.json({ ok: true, qikink: result });
  } catch (e) {
    res.status(500).json({ ok: false, error: e.message });
  }
});

// ---- Generate + WhatsApp invoice for an order ----

app.post('/api/order/invoice', async (req, res) => {
  try {
    const { shopify_order_id, to_number } = req.body;
    if (!shopify_order_id) return res.status(400).json({ ok: false, error: 'shopify_order_id required' });

    const order = db.prepare('SELECT * FROM orders WHERE shopify_order_id = ?').get(shopify_order_id);
    if (!order) return res.status(404).json({ ok: false, error: 'Order not found' });

    const items = db.prepare(
      'SELECT * FROM order_items WHERE order_id = (SELECT id FROM orders WHERE shopify_order_id = ?)'
    ).all(shopify_order_id);

    const pdf = await generateInvoicePDF(order, items);
    const target = to_number || order.customer_phone;
    if (!target) return res.status(400).json({ ok: false, error: 'No phone number' });

    await whatsappSendInvoice(target, order.order_name, pdf, order.order_name || order.shopify_order_id);
    markInvoiceSent.run(shopify_order_id);

    res.json({ ok: true, sent: true });
  } catch (e) {
    res.status(500).json({ ok: false, error: e.message });
  }
});

// ============================ ABANDONED CARTS ===============================

/**
 * Send abandoned cart reminder to customers who added phone + opted in.
 * Runs once daily via cron.
 */
async function sendAbandonedCartReminders() {
  const carts = db.prepare(
    'SELECT * FROM abandoned_carts WHERE converted = 0 AND reminder_sent_count < 3 AND customer_phone IS NOT NULL'
  ).all();

  for (const cart of carts) {
    if (!CONFIG.WHATSAPP_TOKEN || !CONFIG.WHATSAPP_PHONE_ID) break;

    try {
      const body =
        `🛒 *You left items in your AnimeSense cart!*\n\n` +
        `Cart value: ₹${parseFloat(cart.cart_total || 0).toFixed(2)}\n\n` +
        `Complete your order now:\n${CONFIG.BASE_URL || CONFIG.SHOPIFY_STOREFRONT_DOMAIN}/cart\n\n` +
        `Need help? Reply to this message.`;

      await whatsappSend(cart.customer_phone, body, 'text');
      incrementAbandonedReminder.run(cart.id);
    } catch (e) {
      console.error('Abandoned cart reminder failed:', e.message);
    }
  }
}

// ============================ REVIEW REQUESTS ===============================

/**
 * Ask for review + images 7 days after order fulfilled.
 * Runs once daily via cron.
 */
async function sendReviewRequests() {
  const sevenDaysAgo = new Date(Date.now() - 7 * 24 * 60 * 60 * 1000).toISOString();

  const orders = db.prepare(
    `SELECT o.*, r.sent as review_sent FROM orders o
     LEFT JOIN review_requests r ON r.order_id = o.id
     WHERE o.fulfilment_status = 'fulfilled'
       AND o.status != 'cancelled'
       AND o.created_at < ?
       AND (r.sent IS NULL OR r.sent = 0)`
  ).all(sevenDaysAgo);

  for (const o of orders) {
    if (!CONFIG.WHATSAPP_TOKEN || !CONFIG.WHATSAPP_PHONE_ID) break;
    if (!o.customer_phone) continue;

    try {
      const body =
        `⭐ *How was your AnimeSense order?*\n\n` +
        `Order #${o.order_name} was delivered.\n\n` +
        `We'd love your review and a photo of your purchase!\n` +
        `Reply with your rating (1–5 stars) and attach a photo.\n\n` +
        `Thank you! 🎌`;

      await whatsappSend(o.customer_phone, body, 'text');
      insertReviewRequest.run(o.id, o.customer_email);
      markReviewSent.run(o.shopify_order_id);
    } catch (e) {
      console.error('Review request failed:', e.message);
    }
  }
}

// ============================ CRON JOBS =====================================

// Abandoned cart reminders — every morning 9 AM IST
cron.schedule('0 3 * * *', () => {
  console.log('[CRON] Abandoned cart reminders');
  sendAbandonedCartReminders().catch(console.error);
}, { timezone: 'Asia/Kolkata' });

// Review requests — every morning 10 AM IST
cron.schedule('0 4 * * *', () => {
  console.log('[CRON] Review requests');
  sendReviewRequests().catch(console.error);
}, { timezone: 'Asia/Kolkata' });

// Qikink balance check — every 6 hours
cron.schedule('0 */6 * * *', async () => {
  console.log('[CRON] Qikink balance check');
  try {
    const bal = await qikinkGetBalance();
    const avail = parseFloat(bal.available_balance || bal.balance || bal.data?.available_balance || 0);
    if (avail < CONFIG.QIKINK_LOW_BALANCE_THRESHOLD) {
      addAlert('low_balance', `Qikink balance low: ₹${avail}`);
      if (CONFIG.WHATSAPP_OWNER_NUMBER) {
        await whatsappSend(
          CONFIG.WHATSAPP_OWNER_NUMBER,
          `⚠️ *AnimeSense Qikink Balance Low*\n₹${avail.toFixed(2)} remaining. Please top up.`,
          'text'
        );
      }
    }
  } catch (e) {
    console.error('Balance cron error:', e.message);
  }
}, { timezone: 'Asia/Kolkata' });

// ============================ CHECKOUT ORDER CREATION ======================
// The theme checkout drawer calls these. They price items honestly from their
// variantIds (no fake "original prices" — totals are checked against the cart),
// create a REAL Shopify order via the Admin API (that's how your current
// checkout works), record it locally, then run the same WhatsApp/Qikink flow.

const SHOPIFY_API = `https://` + CONFIG.SHOPIFY_DOMAIN + `/admin/api/2024-01`;
const PREPAID_HOLD_MS = Number(process.env.PREPAID_HOLD_MINUTES || 30) * 60 * 1000;
const pendingPrepaid = new Map(); // razorpayOrderId -> {data, checkout, createdAt}

async function shopifyGraphQL(query, variables) {
  const res = await fetch(`${SHOPIFY_API}/graphql.json`, {
    method: 'POST',
    headers: await shopifyHeaders(),
    body: JSON.stringify({ query, variables }),
  });
  const json = await res.json().catch(() => ({}));
  if (!res.ok || json.errors) throw new Error(json.errors?.[0]?.message || `Shopify GraphQL failed: ${res.status}`);
  return json.data;
}

async function shopifyREST(method, pathName, body) {
  const res = await fetch(SHOPIFY_API + pathName, {
    method,
    headers: await shopifyHeaders(),
    body: body ? JSON.stringify(body) : undefined,
  });
  const json = await res.json().catch(() => ({}));
  if (!res.ok) throw new Error(json.errors?.error || json.errors || `Shopify ${method} ${pathName} failed: ${res.status}`);
  return json;
}

function checkoutError(message) {
  const e = new Error(message);
  e.status = 400;
  return e;
}

/** Price the requested items server-side from their variantIds. Pure money math. */
async function priceItems(items, discountCode) {
  if (!Array.isArray(items) || !items.length) throw checkoutError('Cart is empty.');
  const byId = {};
  for (const it of items) {
    const vid = it.variantId || it.variant_id;
    if (!vid || !Number.isInteger(Number(it.quantity)) || Number(it.quantity) < 1) throw checkoutError('Invalid cart item.');
    const key = String(vid);
    byId[key] = (byId[key] || 0) + Number(it.quantity);
  }
  const ids = Object.keys(byId);
  const data = await shopifyGraphQL(
    `query($ids:[ID!]!){ nodes(ids:$ids){ ... on ProductVariant { id availableForSale
      product{id title} price } } }`,
    { ids }
  );
  const nodes = data.nodes || [];
  let subtotal = 0;
  const priced = [];
  nodes.forEach((n, i) => {
    if (!n) throw checkoutError('One of the items in your cart is no longer available.');
    const unit = Number(n.price);
    const qty = byId[ids[i]];
    subtotal += unit * qty;
    priced.push({ variantId: ids[i], title: (n.product && n.product.title) || 'Product', unitPrice: unit, quantity: qty, lineTotal: unit * qty });
  });

  let discount = 0;
  let appliedCode = '';
  if (discountCode) {
    let node = null;
    try {
      const d = await shopifyGraphQL(
        `query($code:String!){ codeDiscountNodeByCode(code:$code){ codeDiscount{ ... on DiscountCodeBasic{ status startsAt endsAt
          customerGets{ value{ ... on DiscountPercentage{ percentage } ... on DiscountAmount{ amount{ amount currencyCode } } } items{ ... on AllItems{ __typename } ... on ProductItems{ __typename } } } } } } }`,
        { code: String(discountCode).toUpperCase().trim() }
      );
      node = d.codeDiscountNodeByCode;
    } catch (_) { /* unknown/expired code -> discount stays 0 */ }
    const cd = node && node.codeDiscount;
    if (cd && cd.status === 'ACTIVE' && (!(cd.startsAt) || new Date(cd.startsAt) <= new Date()) && (!(cd.endsAt) || new Date(cd.endsAt) >= new Date())) {
      const v = cd.customerGets && cd.customerGets.value;
      const allItems = cd.customerGets && cd.customerGets.items && cd.customerGets.items.__typename === 'AllItems';
      if (allItems && v) {
        if (v.percentage != null) discount = subtotal * Number(v.percentage);
        else if (v.amount) discount = Number(v.amount.amount);
        discount = Math.min(discount, subtotal);
        if (discount > 0) appliedCode = String(discountCode).toUpperCase().trim();
      }
    }
  }

  const shipping = subtotal - discount >= 1499 ? 0 : 79;
  const total = Math.max(0, subtotal - discount) + shipping;
  return { subtotal, discount, shipping, total, items: priced, appliedCode };
}

function validateCheckoutBody(body) {
  const c = (body && body.customer) || {};
  const a = (body && body.shippingAddress) || {};
  if (!c.firstName || !c.email || !c.phone) throw checkoutError('Please fill name, email and mobile.');
  if (String(c.phone).replace(/\D/g, '').slice(-10).length !== 10) throw checkoutError('Please enter a valid 10 digit mobile number.');
  if (!a.address1 || !a.city || !a.state || !a.postalCode) throw checkoutError('Please fill the complete address.');
  return { customer: c, addr: a };
}

async function verifyExpected(body, checkout) {
  if (body.expectedSubtotal != null) {
    const net = checkout.subtotal - checkout.discount;
    if (net > Number(body.expectedSubtotal) + 1) {
      throw checkoutError('Price mismatch detected. Please refresh the page and try again, or contact support.');
    }
  }
}

function buildOrderPayload(body, checkout, financialStatus) {
  const { customer: c, addr: a } = validateCheckoutBody(body);
  const order = {
    customer: { email: c.email, first_name: c.firstName, last_name: c.lastName || '', phone: c.phone },
    line_items: checkout.items.map((it) => ({ variant_id: Number(String(it.variantId).split('/').pop()), quantity: it.quantity })),
    shipping_address: {
      first_name: a.recipientName ? String(a.recipientName).split(' ')[0] : c.firstName,
      last_name: c.lastName || '', address1: a.address1, address2: a.address2 || '', city: a.city,
      province: a.state, zip: a.postalCode, country: 'India', phone: a.phone || c.phone, name: a.recipientName || `${c.firstName} ${c.lastName || ''}`.trim(),
    },
    financial_status: financialStatus,
    currency: 'INR',
    note_attributes: [{ name: 'source', value: 'VYNIX Custom Checkout' }],
    tags: 'vynix-custom-checkout',
    send_fulfillment_request: true,
  };
  if (checkout.discount > 0 && checkout.appliedCode) {
    order.discount_codes = [{ code: checkout.appliedCode, amount: checkout.discount.toFixed(2), type: 'fixed_amount' }];
  }
  return order;
}

async function createShopifyOrder(orderPayload) {
  const json = await shopifyREST('POST', '/orders.json', { order: orderPayload });
  if (!json.order || !json.order.id) throw checkoutError('Could not complete the Shopify order. Please contact support.');
  return json.order;
}

function sendCheckoutSuccess(orderId, checkout, extra) {
  recordShopifyOrder({
    id: orderId,
    name: '',
    email: '',
    customer: {},
    billing_address: {},
    shipping_address: {},
    line_items: [],
    total_price: checkout ? checkout.total : 0,
    currency: 'INR',
    financial_status: 'pending',
    fulfillment_status: 'unfulfilled',
  });
  if (checkout) {
    const row = db.prepare('SELECT id FROM orders WHERE shopify_order_id = ?').get(String(orderId));
    if (row) {
      db.prepare('UPDATE orders SET total_price = ? WHERE shopify_order_id = ?').run(checkout.total, String(orderId));
      const ins = db.prepare('INSERT INTO order_items (order_id, product_title, quantity, price) VALUES (?, ?, ?, ?)');
      checkout.items.forEach((it) => ins.run(row.id, it.title, it.quantity, it.unitPrice));
    }
  }
  return { success: true, orderCreated: true, ...(extra || {}) };
}

app.post('/api/checkout/validate', async (req, res) => {
  try {
    const body = req.body || {};
    const checkout = await priceItems(body.items, body.discountCode);
    res.json({ success: true, checkout: { subtotal: checkout.subtotal, discount: checkout.discount, shipping: checkout.shipping, total: checkout.total } });
  } catch (e) {
    res.status(e.status || 500).json({ success: false, message: e.message || 'Unable to apply this discount code.' });
  }
});

app.post('/api/checkout/cod', async (req, res) => {
  try {
    const body = req.body || {};
    validateCheckoutBody(body);
    const checkout = await priceItems(body.items, body.discountCode);
    await verifyExpected(body, checkout);
    const payload = buildOrderPayload(body, checkout, 'pending');
    const created = await createShopifyOrder(payload);
    sendCheckoutSuccess(created.id, checkout);
    // WhatsApp + Qikink for this order (best-effort, never blocks checkout)
    processNewOrder({ id: created.id, name: created.name, order_number: created.order_number, line_items: created.line_items, financial_status: created.financial_status, email: created.email, customer: created.customer, shipping_address: created.shipping_address, billing_address: created.billing_address, total_price: created.total_price }, created.email || body.customer.email, normalizePhone(body.customer.phone)).catch((e) => console.error('COD post-order error:', e.message));
    res.json({ success: true, orderCreated: true, orderId: created.id, checkout: { subtotal: checkout.subtotal, discount: checkout.discount, shipping: checkout.shipping, total: checkout.total } });
  } catch (e) {
    res.status(e.status || 500).json({ success: false, message: e.message || 'Unable to place your COD order.' });
  }
});

app.post('/api/checkout/prepaid/create', async (req, res) => {
  try {
    const body = req.body || {};
    validateCheckoutBody(body);
    const checkout = await priceItems(body.items, body.discountCode);
    await verifyExpected(body, checkout);
    const amountPaise = Math.round(checkout.total * 100);
    if (!Number.isFinite(amountPaise) || amountPaise < 100) throw checkoutError('Invalid order amount.');

    let rzpOrder;
    try {
      const rzpRes = await fetch('https://api.razorpay.com/v1/orders', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', Authorization: 'Basic ' + Buffer.from(`${CONFIG.RAZORPAY_KEY_ID}:${CONFIG.RAZORPAY_KEY_SECRET}`).toString('base64') },
        body: JSON.stringify({ amount: amountPaise, currency: 'INR', receipt: `as_${Date.now()}` }),
      });
      rzpOrder = await rzpRes.json().catch(() => ({}));
      if (!rzpRes.ok || !rzpOrder.id) throw new Error(rzpOrder.error?.description || `Razorpay create failed: ${rzpRes.status}`);
    } catch (e) {
      return res.status(502).json({ success: false, message: 'Could not start payment. Please try again.' });
    }

    pendingPrepaid.set(rzpOrder.id, { body, checkout, createdAt: Date.now() });
    res.json({ success: true, orderId: rzpOrder.id, keyId: CONFIG.RAZORPAY_KEY_ID, amount: amountPaise, currency: 'INR', checkout: { subtotal: checkout.subtotal, discount: checkout.discount, shipping: checkout.shipping, total: checkout.total } });
  } catch (e) {
    res.status(e.status || 500).json({ success: false, message: e.message || 'Unable to start prepaid payment.' });
  }
});

app.post('/api/checkout/prepaid/verify', async (req, res) => {
  try {
    const body = req.body || {};
    const { razorpayOrderId, razorpayPaymentId, razorpaySignature } = body;
    if (!razorpayOrderId || !razorpayPaymentId || !razorpaySignature) throw checkoutError('Missing payment details.');
    const held = pendingPrepaid.get(razorpayOrderId);
    if (!held) throw checkoutError('Payment session expired. Please retry checkout.');
    if (Date.now() - held.createdAt > PREPAID_HOLD_MS) { pendingPrepaid.delete(razorpayOrderId); throw checkoutError('Payment session expired. Please retry checkout.'); }

    const expected = crypto.createHmac('sha256', CONFIG.RAZORPAY_KEY_SECRET).update(`${razorpayOrderId}|${razorpayPaymentId}`).digest('hex');
    const ok = expected.length === String(razorpaySignature).length && crypto.timingSafeEqual(Buffer.from(expected), Buffer.from(String(razorpaySignature)));
    if (!ok) { pendingPrepaid.delete(razorpayOrderId); throw checkoutError('Payment verification failed. Please try again.'); }

    pendingPrepaid.delete(razorpayOrderId);
    const payload = buildOrderPayload(held.body, held.checkout, 'paid');
    payload.transactions = [{ kind: 'sale', gateway: 'Razorpay', status: 'success', amount: held.checkout.total.toFixed(2), currency: 'INR' }];
    let created;
    try {
      created = await createShopifyOrder(payload);
    } catch (e) {
      return res.status(502).json({ success: false, paymentCaptured: true, message: 'Your payment was received, but the order could not be completed automatically. Please contact support before making another payment.' });
    }
    sendCheckoutSuccess(created.id, held.checkout, { orderId: created.id, paymentCaptured: true });
    processNewOrder({ id: created.id, name: created.name, order_number: created.order_number, line_items: created.line_items, financial_status: created.financial_status, email: created.email, customer: created.customer, shipping_address: created.shipping_address, billing_address: created.billing_address, total_price: created.total_price }, created.email || held.body.customer.email, normalizePhone(held.body.customer.phone)).catch((e) => console.error('Prepaid post-order error:', e.message));
    res.json({ success: true, orderCreated: true, paymentCaptured: true, orderId: created.id });
  } catch (e) {
    res.status(e.status || 500).json({ success: false, message: e.message || 'Payment verification failed. Please try again.' });
  }
});

// Cancel request from account page (tags the order; backend applies review workflow)
app.post('/api/cancel-order', async (req, res) => {
  try {
    const orderId = String((req.body || {}).order_id || '');
    if (!orderId) return res.status(400).json({ ok: false, error: 'order_id required' });
    const numeric = orderId.replace('gid://shopify/Order/', '');
    await shopifyREST('PUT', `/orders/${numeric}.json`, { order: { tags: 'vynix-cancel-requested' } }).catch(async () => {
      // Fallback: append tag
      const cur = await shopifyREST('GET', `/orders/${numeric}.json`);
      const tags = [cur.order.tags || '', 'vynix-cancel-requested'].filter(Boolean).join(', ');
      await shopifyREST('PUT', `/orders/${numeric}.json`, { order: { tags } });
    });
    res.json({ ok: true, message: 'Your cancellation request has been received.' });
  } catch (e) {
    res.status(500).json({ ok: false, error: e.message || 'Cancellation request failed.' });
  }
});

// ============================ START =========================================

app.listen(PORT, () => {
  console.log(`================================================`);
  console.log(`  AnimeSense Backend running on :${PORT}`);
  console.log(`  Store: ${CONFIG.SHOPIFY_DOMAIN}`);
  console.log(`  DB: ${DB_PATH}`);
  console.log(`  WhatsApp: ${CONFIG.WHATSAPP_PHONE_ID ? 'configured' : 'NOT configured'}`);
  console.log(`  Qikink: ${CONFIG.QIKINK_USERNAME ? 'configured' : 'NOT configured'}`);
  console.log(`================================================`);
});

module.exports = app;
