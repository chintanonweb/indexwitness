import { SEED_DB, dbSizeMb, seedDatabase } from "../src/db/seed.js";

const t0 = performance.now();
const counts = seedDatabase(SEED_DB);
console.log(`Seeded ${SEED_DB} in ${((performance.now() - t0) / 1000).toFixed(1)} s`);
console.log(`${counts.customers} customers, ${counts.orders} orders, ${counts.items} order items, ${dbSizeMb(SEED_DB)} MB`);
