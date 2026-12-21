import { describe, expect, it } from "vitest";
import { detectRegion } from "@/lib/region-detect";

const regions = [
  { code: "dubai", keywords: ["dubai", "uae"] },
  { code: "eu", keywords: ["eu", "europe"] },
  { code: "romania", keywords: ["romania", "ro"] },
  { code: "switzerland", keywords: ["switzerland", "(ch)"] },
];

describe("detectRegion", () => {
  it("prefers the campaign over the form name", () => {
    expect(detectRegion(regions, "14.11.25 | Leadform | Switzerland | TOF", "Switzerland | 30-55", "EU (CH) - New ShortForm")).toBe("switzerland");
  });

  it("falls back to the ad set, then the form", () => {
    expect(detectRegion(regions, "21.12.26 | Leadform | TOF", "Switzerland | 30-55", "EU (CH) - New ShortForm")).toBe("switzerland");
    expect(detectRegion(regions, "21.12.26 | Leadform | TOF", null, "EU (CH) - New ShortForm")).toBe("eu");
  });

  it("matches short keywords only as whole words", () => {
    expect(detectRegion(regions, "Museum promo")).toBeNull();
    expect(detectRegion(regions, "Leadform | RO | video")).toBe("romania");
    expect(detectRegion(regions, "01.12.26 | Leadform | video| Romania | New ShortForm")).toBe("romania");
    expect(detectRegion(regions, "06.11.26 | Leadform | 1_Dubai | New ShortForm")).toBe("dubai");
  });
});
