import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import test from "node:test";
import { createProcurementTwin, createTwin } from "../site/twin-core.mjs";

test("README static collection example uses a committed envelope", async () => {
  const suppliers = JSON.parse(
    await readFile(
      new URL(
        "../site/fscmRestApi/resources/11.13.18.05/suppliers.json",
        import.meta.url,
      ),
      "utf8",
    ),
  );
  assert.equal(suppliers.count, 12);
  assert.equal(typeof suppliers.items[0].Supplier, "string");
});

test("README Node runtime example executes exactly against generated seed", async () => {
  const seed = JSON.parse(
    await readFile(new URL("../data/seed.json", import.meta.url), "utf8"),
  );
  const twin = createTwin({ seed });
  const response = await twin.fetch(
    "/fscmRestApi/resources/11.13.18.05/requisitions"
      + "?q=Status='Pending Approval'&limit=3",
  );
  assert.equal(response.status, 200);
  assert.equal((await response.json()).count, 3);
});

test("README browser factory and retry query example are executable", async () => {
  const seed = JSON.parse(
    await readFile(new URL("../site/data/seed.json", import.meta.url), "utf8"),
  );
  const twin = createProcurementTwin({
    seed,
    retry: { maxAttempts: 3, baseDelayMs: 250, maxDelayMs: 5_000 },
  });
  const response = await twin.fetch(
    "/fscmRestApi/resources/11.13.18.05/purchaseOrders"
      + "?finder=OpenOrders&limit=2&orderBy=OrderNumber:asc",
  );
  assert.equal(response.status, 200);
  assert.equal((await response.json()).count, 2);
});
