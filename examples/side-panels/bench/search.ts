/** Times VectorStore.nearest over an in-memory table, so it runs without Postgres. */
import { VectorStore } from "../src/vectorStore.ts";

const ROWS = 4_000;
const DIMENSIONS = 256;
const QUERIES = 4;

let seed = 7;
const random = () => (seed = (seed * 48_271) % 2_147_483_647) / 2_147_483_647 - 0.5;
const vector = () => Array.from({ length: DIMENSIONS }, random);

const rows = Array.from({ length: ROWS }, (_, index) => ({
  key: `doc-${index}`,
  vector: vector(),
}));
const store = new VectorStore({ query: async () => ({ rows }) } as never);

const start = performance.now();
for (let query = 0; query < QUERIES; query++) await store.nearest(vector(), 10);
const msPerQuery = Math.round((performance.now() - start) / QUERIES);

console.log(JSON.stringify({ rows: ROWS, queries: QUERIES, msPerQuery }));
