import { describe, expect, it } from "vitest";
import { computeObserveLayout } from "./terminal_layout.ts";

describe("computeObserveLayout", () => {
  it("keeps the native size when the remote terminal fits", () => {
    expect(computeObserveLayout(968, 480, 1000, 500)).toEqual({
      scale: 1,
      stageWidth: 968,
      stageHeight: 480,
    });
  });

  it("scales wider remote terminals to fit the viewer width", () => {
    const layout = computeObserveLayout(1608, 1928, 1000, 500);
    expect(layout.scale).toBeCloseTo(1000 / 1608, 5);
    expect(layout.stageWidth).toBe(1000);
    expect(layout.stageHeight).toBe(Math.round(1928 * (1000 / 1608)));
  });

  it("falls back safely for unmeasured or invalid sizes", () => {
    expect(computeObserveLayout(800, 400, 0, 0)).toEqual({
      scale: 1,
      stageWidth: 800,
      stageHeight: 400,
    });
    expect(computeObserveLayout(0, -5, 100, 100).stageWidth).toBeGreaterThanOrEqual(1);
  });
});
