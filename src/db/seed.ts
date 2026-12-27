import type { DatabaseSync } from "node:sqlite";
import { createRequire } from "node:module";
const require = createRequire(import.meta.url);
const { DatabaseSync: DatabaseSyncImpl } = require("node:sqlite");
import { copyFileSync, existsSync, mkdirSync, rmSync, statSync } from "node:fs";
import path from "node:path";

export const DATA_DIR = path.resolve(process.cwd(), "data");
export const SEED_DB = path.join(DATA_DIR, "seed.db");
export const WORK_DB = path.join(DATA_DIR, "work.db");

export const SLOW_QUERY = `SELECT c.region,
       COUNT(DISTINCT o.id) AS orders,
       ROUND(SUM(i.quantity * i.unit_price_cents) / 100.0, 2) AS revenue
FROM orders o
JOIN customers c ON c.id = o.customer_id
JOIN order_items i ON i.order_id = o.id
WHERE o.status = 'paid'
  AND o.created_at >= '2026-09-01'
  AND o.created_at < '2026-12-01'
  AND c.region = 'EU'
GROUP BY c.region
ORDER BY revenue DESC;`;

function mulberry32(seed: number) {
  let a = seed >>> 0;
  return () => {
    a |= 0;
    a = (a + 0x6d2b79f5) | 0;
    let t = Math.imul(a ^ (a >>> 15), 1 | a);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

const REGIONS = ["EU", "NA", "APAC", "LATAM", "MEA"];
const STATUSES = ["paid", "paid", "paid", "paid", "paid", "paid", "paid", "paid", "pending", "refunded", "cancelled", "failed"];
const CARRIERS = ["dhl", "ups", "fedex", "usps", "dpd"];

export function seedDatabase(target: string = SEED_DB): { orders: number; items: number; customers: number } {
  mkdirSync(path.dirname(target), { recursive: true });
  rmSync(target, { force: true });
  const db = new DatabaseSyncImpl(target);
  db.exec("PRAGMA journal_mode = OFF; PRAGMA synchronous = OFF; PRAGMA temp_store = MEMORY;");

  db.exec(`
    CREATE TABLE customers (
      id INTEGER PRIMARY KEY,
      name TEXT NOT NULL,
      email TEXT NOT NULL,
      region TEXT NOT NULL,
      created_at TEXT NOT NULL
    );
    CREATE TABLE products (
      id INTEGER PRIMARY KEY,
      sku TEXT NOT NULL,
      name TEXT NOT NULL,
      category TEXT NOT NULL,
      price_cents INTEGER NOT NULL
    );
    CREATE TABLE orders (
      id INTEGER PRIMARY KEY,
      customer_id INTEGER NOT NULL REFERENCES customers(id),
      status TEXT NOT NULL,
      total_cents INTEGER NOT NULL,
      created_at TEXT NOT NULL,
      updated_at TEXT NOT NULL
    );
    CREATE TABLE order_items (
      id INTEGER PRIMARY KEY,
      order_id INTEGER NOT NULL REFERENCES orders(id),
      product_id INTEGER NOT NULL REFERENCES products(id),
      quantity INTEGER NOT NULL,
      unit_price_cents INTEGER NOT NULL
    );
    CREATE TABLE shipments (
      id INTEGER PRIMARY KEY,
      order_id INTEGER NOT NULL REFERENCES orders(id),
      carrier TEXT NOT NULL,
      status TEXT NOT NULL,
      shipped_at TEXT,
      delivered_at TEXT
    );
    CREATE TABLE refunds (
      id INTEGER PRIMARY KEY,
      order_id INTEGER NOT NULL REFERENCES orders(id),
      amount_cents INTEGER NOT NULL,
      reason TEXT NOT NULL,
      created_at TEXT NOT NULL
    );
  `);

  const rand = mulberry32(20261226);
  const pick = <T,>(arr: T[]): T => arr[Math.floor(rand() * arr.length)];

  const customerCount = 4_000;
  const productCount = 1_200;
  const orderCount = 420_000;

  const insCustomer = db.prepare("INSERT INTO customers (id, name, email, region, created_at) VALUES (?, ?, ?, ?, ?)");
  const insProduct = db.prepare("INSERT INTO products (id, sku, name, category, price_cents) VALUES (?, ?, ?, ?, ?)");
  const insOrder = db.prepare("INSERT INTO orders (id, customer_id, status, total_cents, created_at, updated_at) VALUES (?, ?, ?, ?, ?, ?)");
  const insItem = db.prepare("INSERT INTO order_items (id, order_id, product_id, quantity, unit_price_cents) VALUES (?, ?, ?, ?, ?)");
  const insShipment = db.prepare("INSERT INTO shipments (id, order_id, carrier, status, shipped_at, delivered_at) VALUES (?, ?, ?, ?, ?, ?)");
  const insRefund = db.prepare("INSERT INTO refunds (id, order_id, amount_cents, reason, created_at) VALUES (?, ?, ?, ?, ?)");

  const base = Date.UTC(2025, 0, 1);
  const end = Date.UTC(2026, 11, 20);
  const span = end - base;
  const iso = (ms: number) => new Date(ms).toISOString().slice(0, 19).replace("T", " ");

  let itemId = 1;
  let shipmentId = 1;
  let refundId = 1;
  let totalItems = 0;

  db.exec("BEGIN");
  for (let id = 1; id <= customerCount; id++) {
    insCustomer.run(id, `Customer ${id}`, `customer${id}@customers.invalid`, pick(REGIONS), iso(base + rand() * span));
  }
  for (let id = 1; id <= productCount; id++) {
    insProduct.run(id, `SKU-${String(id).padStart(5, "0")}`, `Product ${id}`, pick(["home", "electronics", "outdoor", "kitchen", "apparel"]), 499 + Math.floor(rand() * 24_000));
  }
  db.exec("COMMIT");

  db.exec("BEGIN");
  for (let id = 1; id <= orderCount; id++) {
    const customerId = 1 + Math.floor(rand() * customerCount);
    const status = pick(STATUSES);
    const createdAt = base + rand() * span;
    const updatedAt = createdAt + Math.floor(rand() * 14 * 24 * 3600 * 1000);
    const lineCount = 1 + Math.floor(rand() * 4);
    const lines: [number, number, number, number][] = [];
    let total = 0;
    for (let l = 0; l < lineCount; l++) {
      const productId = 1 + Math.floor(rand() * productCount);
      const qty = 1 + Math.floor(rand() * 3);
      const price = 499 + Math.floor(rand() * 24_000);
      lines.push([itemId++, productId, qty, price]);
      total += qty * price;
      totalItems++;
    }
    insOrder.run(id, customerId, status, total, iso(createdAt), iso(updatedAt));
    for (const [iid, productId, qty, price] of lines) {
      insItem.run(iid, id, productId, qty, price);
    }
    if (rand() < 0.72) {
      const shipped = createdAt + Math.floor(rand() * 3 * 24 * 3600 * 1000);
      insShipment.run(shipmentId++, id, pick(CARRIERS), rand() < 0.85 ? "delivered" : "in_transit", iso(shipped), rand() < 0.85 ? iso(shipped + 2 * 24 * 3600 * 1000) : null);
    }
    if (status === "refunded" && rand() < 0.8) {
      insRefund.run(refundId++, id, Math.floor(total * (0.4 + rand() * 0.6)), pick(["damaged", "late", "wrong_item", "changed_mind"]), iso(createdAt + 3 * 24 * 3600 * 1000));
    }
  }
  db.exec("COMMIT");

  db.exec(`
    CREATE INDEX idx_orders_customer_id ON orders(customer_id);
    CREATE INDEX idx_order_items_order_id ON order_items(order_id);
    CREATE INDEX idx_shipments_order_id ON shipments(order_id);
    CREATE UNIQUE INDEX idx_customers_email ON customers(email);
    CREATE UNIQUE INDEX idx_products_sku ON products(sku);
    ANALYZE;
  `);

  db.close();
  return { orders: orderCount, items: totalItems, customers: customerCount };
}

export function resetWorkDb(): void {
  if (!existsSync(SEED_DB)) seedDatabase(SEED_DB);
  mkdirSync(DATA_DIR, { recursive: true });
  rmSync(WORK_DB, { force: true });
  copyFileSync(SEED_DB, WORK_DB);
}

export function dbSizeMb(file: string = WORK_DB): number {
  try {
    return Math.round((statSync(file).size / (1024 * 1024)) * 100) / 100;
  } catch {
    return 0;
  }
}
