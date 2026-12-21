import { describe, expect, it } from "vitest";
import {
  assertEmbeddings,
  createTestEmbedder,
  parseVectorLiteral,
  toVectorLiteral,
} from "../src/embedding";
import { PolicyDocumentError, splitPolicyPassages } from "../src/retrieval-core";
import { createRetrievalService } from "../src/retrieval-service";
import { tenantContext } from "../tests/tenancy/helpers";
import { FakeRetrievalStore } from "./retrieval-fakes";

const embedder = createTestEmbedder();

function sharedContext(role = "admin") {
  return tenantContext({
    orgId: "org-shared-policies",
    userId: "user-shared-admin",
    role,
    tier: "shared",
  });
}

function enterpriseContext() {
  return tenantContext({
    orgId: "org-enterprise-policies",
    userId: "user-enterprise-admin",
    tier: "enterprise",
  });
}

async function seededStore() {
  const store = new FakeRetrievalStore(embedder);
  const shared = sharedContext();
  const enterprise = enterpriseContext();

  await store.addPolicyDocument(shared, "discounts", "Discount Policy", [
    "A new customer may receive a discount of up to 15% on the first order.",
    "An existing customer may receive a discount of up to 10% on a repeat order.",
  ]);
  await store.addPolicyDocument(shared, "returns", "Returns Policy", [
    "Unopened goods may be returned within 30 days of delivery for a full refund.",
  ]);
  await store.addPolicyDocument(enterprise, "discounts", "Discount Policy", [
    "A new customer may receive a discount of up to 10% on the first order.",
    "An existing customer may receive a discount of up to 5% on a repeat order.",
  ]);
  await store.addProduct(
    shared,
    "prod-cold",
    "Insulated Cold Box 24L",
    "An insulated box that keeps vaccines, dairy and frozen goods cold during delivery."
  );
  await store.addProduct(
    enterprise,
    "prod-pallet",
    "Retail Pallet",
    "A shrink-wrapped pallet of mixed household goods for large stores."
  );

  return { store, shared, enterprise };
}

describe("retrieval core", () => {
  it("splits one passage per rule and keeps the document's own line numbers", () => {
    const passages = splitPolicyPassages(
      "# Discount Policy\n\n1. First rule.\n2. Second rule.\n"
    );
    expect(passages).toEqual([
      { line: 3, content: "1. First rule." },
      { line: 4, content: "2. Second rule." },
    ]);
  });

  it("fails loudly on the wrong dimensions or the wrong vector count", () => {
    expect(() => assertEmbeddings([[1, 2, 3]], 1)).toThrow(/dimension/i);
    expect(() => assertEmbeddings([[1, 2]], 2)).toThrow(/vector\(s\)/i);
    expect(() =>
      assertEmbeddings([new Array(1024).fill(Number.NaN)], 1)
    ).toThrow(/non-finite/i);
  });

  it("round-trips the vector literal stored in Postgres", () => {
    const vector = new Array(1024).fill(0).map((_, index) => index / 1024);
    expect(parseVectorLiteral(toVectorLiteral(vector))).toEqual(vector);
  });

  it("rejects a vector with the wrong length before it reaches the column", () => {
    expect(() => toVectorLiteral([1, 2, 3])).toThrow(/1024/);
  });
});

describe("retrieval service", () => {
  it("returns the signed-in company's own passage and never another company's", async () => {
    const { store, shared, enterprise } = await seededStore();
    const retrieval = createRetrievalService(store.runner, embedder, {
      minSimilarity: 0.1,
    });

    const result = await retrieval.searchPolicy(
      shared,
      "Can a new customer get a 15% discount on their first order?",
      3
    );
    expect(result.abstained).toBe(false);
    expect(result.passages.length).toBeGreaterThan(0);
    expect(result.passages[0]).toMatchObject({
      documentId: "discounts",
      line: 1,
    });
    expect(result.passages[0].content).toContain("15%");

    const enterpriseResult = await retrieval.searchPolicy(
      enterprise,
      "Can a new customer get a 15% discount on their first order?",
      3
    );
    expect(enterpriseResult.passages[0].content).toContain("10%");
    expect(enterpriseResult.passages[0].content).not.toContain("15%");

    // Even a tenant that owns rows in both buckets cannot see across them.
    expect(store.allPassagesFor(shared).map((p) => p.content).join(" ")).not.toContain(
      "up to 10% on the first order"
    );
  });

  it("abstains when nothing reaches the threshold", async () => {
    const { store, shared } = await seededStore();
    const retrieval = createRetrievalService(store.runner, embedder, {
      minSimilarity: 0.99,
    });

    const result = await retrieval.searchPolicy(
      shared,
      "What is the parental leave policy?",
      3
    );
    expect(result.abstained).toBe(true);
    expect(result.passages).toEqual([]);
  });

  it("finds products by meaning inside the company only", async () => {
    const { store, shared, enterprise } = await seededStore();
    const retrieval = createRetrievalService(store.runner, embedder, {
      minSimilarity: 0.1,
    });

    const sharedResult = await retrieval.findProducts(
      shared,
      "something for keeping vaccines cold",
      3
    );
    expect(sharedResult.matches[0]?.productId).toBe("prod-cold");

    const enterpriseResult = await retrieval.findProducts(
      enterprise,
      "something for keeping vaccines cold",
      3
    );
    expect(enterpriseResult.matches.map((match) => match.productId)).not.toContain(
      "prod-cold"
    );
  });

  it("replaces the previous version of a document in one transaction", async () => {
    const { store, shared } = await seededStore();
    const retrieval = createRetrievalService(store.runner, embedder, {
      minSimilarity: 0.1,
    });

    const first = await retrieval.addPolicyDocument(shared, {
      documentId: "credit-terms",
      title: "Credit Terms",
      content: "# Credit Terms\n1. First rule.\n2. Second rule.\n3. Third rule.",
    });
    expect(first.passageCount).toBe(3);

    const second = await retrieval.addPolicyDocument(shared, {
      documentId: "credit-terms",
      title: "Credit Terms (2027)",
      content: "# Credit Terms\n1. The only rule now.",
    });
    expect(second.passageCount).toBe(1);

    const creditPassages = store
      .allPassagesFor(shared)
      .filter((passage) => passage.documentId === "credit-terms");
    expect(creditPassages).toHaveLength(1);
    expect(creditPassages[0].content).toBe("1. The only rule now.");
    expect(creditPassages[0].title).toBe("Credit Terms (2027)");
  });

  it("refuses a member and a document that is too large", async () => {
    const { store, shared } = await seededStore();
    const retrieval = createRetrievalService(store.runner, embedder, {
      minSimilarity: 0.1,
    });

    await expect(
      retrieval.addPolicyDocument(sharedContext("member"), {
        documentId: "discounts",
        title: "Discount Policy",
        content: "1. Members cannot change this.",
      })
    ).rejects.toThrow(/403/);

    await expect(
      retrieval.addPolicyDocument(shared, {
        documentId: "discounts",
        title: "Discount Policy",
        content: "1. " + "x".repeat(20_000),
      })
    ).rejects.toBeInstanceOf(PolicyDocumentError);

    // The previous document is untouched after both refusals.
    expect(
      store
        .allPassagesFor(shared)
        .filter((passage) => passage.documentId === "discounts")
    ).toHaveLength(2);
  });
});
