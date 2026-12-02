import { describe, expect, it } from "vitest";
import { dayEnd, dayStart } from "@/lib/dates";

describe("business day bounds", () => {
  it("start and end a Dubai day at local midnight", () => {
    expect(dayStart("2026-11-10").toISOString()).toBe("2026-11-09T20:00:00.000Z");
    expect(dayEnd("2026-11-10").toISOString()).toBe("2026-11-10T20:00:00.000Z");
  });
});
