/**
 * Regression coverage for the chronicle-topic matcher. Every entry here is a
 * mismatch we've shipped a fix for — losing any of them regresses the Content
 * Gate's "chronicle topic not found" warning on topics that actually exist in
 * Bubble.
 *
 * Add to this file BEFORE touching normalizeTopicKey or lookupTopicWithArticle.
 */

import { describe, it, expect } from "vitest";
import { normalizeTopicKey, lookupTopicWithArticle } from "./bubble-sync-eidarix";

function makeMap(names: string[]): Map<string, string> {
  return new Map(names.map(n => [normalizeTopicKey(n), n]));
}

describe("normalizeTopicKey", () => {
  it("collapses NBSP + other whitespace to a single ASCII space", () => {
    expect(normalizeTopicKey("Alpha  Beta")).toBe("alpha beta");
    expect(normalizeTopicKey("Alpha\tBeta\nGamma")).toBe("alpha beta gamma");
  });

  it("lowercases and trims", () => {
    expect(normalizeTopicKey("  ALM Derivatives  ")).toBe("alm derivatives");
  });

  it("coalesces every dash variant to ASCII hyphen", () => {
    const variants = [
      "Principle‐Based",  // HYPHEN
      "Principle‑Based",  // NON-BREAKING HYPHEN
      "Principle‒Based",  // FIGURE DASH
      "Principle–Based",  // EN DASH
      "Principle—Based",  // EM DASH
      "Principle―Based",  // HORIZONTAL BAR
      "Principle−Based",  // MINUS SIGN
      "Principle-Based",       // ASCII HYPHEN
    ];
    for (const v of variants) {
      expect(normalizeTopicKey(v)).toBe("principle-based");
    }
  });
});

describe("lookupTopicWithArticle", () => {
  it("1. exact normalized match", () => {
    const m = makeMap(["ALM Derivatives"]);
    expect(lookupTopicWithArticle(m, "ALM Derivatives")).toBe("ALM Derivatives");
  });

  it("2. leading 'The' toggle — agent drops The", () => {
    const m = makeMap(["The NAIC Investment Oversight Framework"]);
    expect(lookupTopicWithArticle(m, "NAIC Investment Oversight Framework"))
      .toBe("The NAIC Investment Oversight Framework");
  });

  it("2. leading 'The' toggle — agent adds The", () => {
    const m = makeMap(["Collateral Loans"]);
    expect(lookupTopicWithArticle(m, "The Collateral Loans")).toBe("Collateral Loans");
  });

  it("3. unique-prefix-with-separator (agent truncates)", () => {
    const m = makeMap(["Liquidity Stress Tests (LSTs) & Macroprudential Risks"]);
    expect(lookupTopicWithArticle(m, "Liquidity Stress Tests (LSTs)"))
      .toBe("Liquidity Stress Tests (LSTs) & Macroprudential Risks");
  });

  it("4. unique word-boundary suffix (agent drops leading qualifier)", () => {
    const m = makeMap(["Life RBC Covariance & Asset Concentration Risk"]);
    expect(lookupTopicWithArticle(m, "RBC Covariance & Asset Concentration Risk"))
      .toBe("Life RBC Covariance & Asset Concentration Risk");
  });

  it("6. agent-superset-of-Bubble (agent extends Bubble title)", () => {
    const m = makeMap(["ALM Derivatives"]);
    expect(lookupTopicWithArticle(m, "ALM Derivatives & Derivative Wrapped Investments"))
      .toBe("ALM Derivatives");
  });

  it("7. first-word plural-strip (agent pluralises first word)", () => {
    // Real 2026-12-02 regression: agent emitted "Principles-Based Bond Definition…"
    // but Bubble has "Principle-Based Bond Definition…".
    const m = makeMap(["Principle-Based Bond Definition and Reporting"]);
    expect(lookupTopicWithArticle(m, "Principles-Based Bond Definition and Reporting"))
      .toBe("Principle-Based Bond Definition and Reporting");
  });

  it("dash variant + plural combo (real 2026-12-02 shape)", () => {
    const m = makeMap(["Principle-Based Bond Definition and Reporting"]);
    // En-dash + plural first word — both fixes must apply.
    expect(lookupTopicWithArticle(m, "Principles–Based Bond Definition and Reporting"))
      .toBe("Principle-Based Bond Definition and Reporting");
  });

  it("returns undefined for ambiguous / unmatched", () => {
    const m = makeMap(["ALM Derivatives", "ALM Hedging"]);
    // Prefix matches two Bubble titles → ambiguous → fall through.
    expect(lookupTopicWithArticle(m, "ALM")).toBeUndefined();
    expect(lookupTopicWithArticle(m, "")).toBeUndefined();
    expect(lookupTopicWithArticle(m, "Completely Unrelated Topic")).toBeUndefined();
  });

  it("plural-strip does not false-match short words", () => {
    // "as" or "is" ending in 's' must NOT be stripped (length < 5 guard).
    const m = makeMap(["a General Topic"]);
    // "as General Topic" should NOT resolve to "a General Topic" via plural-strip.
    expect(lookupTopicWithArticle(m, "as General Topic")).toBeUndefined();
  });
});
