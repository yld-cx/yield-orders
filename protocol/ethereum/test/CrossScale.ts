import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { F, PMIN } from "./reference.js";

describe("scalar Product-Sum precision bounds", () => {
  const maxPrincipal = 10n ** 66n;
  const maxProduct = 10n ** 66n;
  const events = (1n << 65n) - 1n;
  const maxSum = maxPrincipal * maxProduct * events;

  it("fits maximum directional historical sums in two limbs", () => {
    assert.ok(maxSum < 1n << 512n);
    assert.ok((maxSum * maxPrincipal * F) / (F - 1n) < 1n << 768n);
  });

  it("bounds omitted history beyond eighteen later scales below one X36 quantum", () => {
    // All omitted events can be bounded at the first omitted scale.
    assert.ok(maxSum * maxPrincipal < PMIN * F ** 19n);
  });

  it("bounds lifetime Linked funding quantization below 0.000019 raw units", () => {
    const totalShares = 10n ** 48n;
    const repayments = (1n << 64n) - 1n;
    assert.ok(totalShares * repayments * 1_000_000n < 19n * 10n ** 72n);
  });
});
