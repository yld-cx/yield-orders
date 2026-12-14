import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { F, PMIN } from "./reference.js";

describe("scalar Product-Sum precision bounds", () => {
  const maxPrincipal = 10n ** 66n;
  const maxProduct = 10n ** 66n;
  const maxRawAmount = 10n ** 30n;
  const unit = 10n ** 36n;
  const maxUses = (1n << 64n) - 1n;
  // Each Use generates at most one unit of ceiling error per nonzero tranche.
  const maxYield = (2n * maxRawAmount - 1n) * maxUses * unit;
  const maxQuote = 2n * maxPrincipal * maxUses; // Swaps plus Closes.
  const maxSum = maxQuote * maxProduct;

  it("fits maximum directional historical sums in two limbs", () => {
    assert.ok(maxYield < maxQuote);
    assert.ok(maxSum < 1n << 512n);
    assert.ok((maxSum * maxPrincipal * F) / (F - 1n) < 1n << 768n);
    // The provider held these shares throughout the checkpoint interval, so
    // shares <= totalShares for every funding event in the difference.
    const linkedCheckpointNumerator = maxYield * unit + unit - 1n;
    assert.ok(linkedCheckpointNumerator < 1n << 512n);
  });

  it("bounds omitted history beyond eighteen later scales below one X36 quantum", () => {
    // All omitted events can be bounded at the first omitted scale.
    assert.ok(maxSum * maxPrincipal < PMIN * F ** 19n);
  });

  it("bounds per-action and lifetime Linked funding quantization across all partial repayments", () => {
    const totalShares = 10n ** 48n;
    const repayments = maxUses * maxRawAmount;
    assert.ok(repayments > (1n << 128n));
    assert.ok((totalShares * 10n ** 24n) <= unit * unit);
    assert.ok(totalShares * repayments < 185n * 10n ** 23n * unit * unit);
  });

  it("bounds scalar scale and generation counters under the EVM execution envelope", () => {
    // At most 2^64 block heights with less than 2^64 gas per block.
    // Each transition emits a log costing at least 375 gas before the 20% refund cap.
    const chainGas = (1n << 64n) * ((1n << 64n) - 1n);
    const transitions = chainGas / (375n * 4n / 5n);
    assert.ok(transitions * 8n <= (1n << 128n) - 1n);
  });
});
