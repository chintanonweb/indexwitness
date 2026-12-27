import { SLOW_QUERY } from "./seed.js";

export type QueryId = "revenue" | "product";

export interface WorkloadQuery {
  id: QueryId;
  label: string;
  sql: string;
  /** Alias to table name, needed to read "SCAN o" in a query plan. */
  aliases: Record<string, string>;
}

export const WORKLOAD: Record<QueryId, WorkloadQuery> = {
  revenue: {
    id: "revenue",
    label: "Paid EU revenue, last quarter",
    sql: SLOW_QUERY,
    aliases: { c: "customers", o: "orders", i: "order_items" },
  },
  product: {
    id: "product",
    label: "Units sold for one product",
    sql: `SELECT p.sku,
       SUM(i.quantity) AS units
FROM order_items i
JOIN orders o ON o.id = i.order_id
JOIN products p ON p.id = i.product_id
WHERE p.sku = 'SKU-00042'
  AND o.status = 'paid'
GROUP BY p.sku;`,
    aliases: { i: "order_items", o: "orders", p: "products" },
  },
};

export function isQueryId(value: unknown): value is QueryId {
  return typeof value === "string" && Object.hasOwn(WORKLOAD, value);
}
