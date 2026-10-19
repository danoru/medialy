import { describe, expect, it, vi } from "vitest";

// The component module imports a server action; only its pure helpers are
// under test here.
vi.mock("@/app/media/actions", () => ({ setMediaStatus: vi.fn() }));
vi.mock("@/components/shared/Toasts", () => ({ useToast: vi.fn() }));

const { ratingAfterKey, starsAtFraction } = await import("./StarRating");

describe("starsAtFraction", () => {
  it("rounds up to the half-star under the pointer", () => {
    expect(starsAtFraction(0.01)).toBe(0.5);
    expect(starsAtFraction(0.1)).toBe(0.5);
    expect(starsAtFraction(0.11)).toBe(1);
    expect(starsAtFraction(0.5)).toBe(2.5);
    expect(starsAtFraction(0.55)).toBe(3);
    expect(starsAtFraction(1)).toBe(5);
  });

  it("stays within half a star and five stars at the edges", () => {
    expect(starsAtFraction(0)).toBe(0.5);
    expect(starsAtFraction(-0.2)).toBe(0.5);
    expect(starsAtFraction(1.3)).toBe(5);
  });
});

describe("ratingAfterKey", () => {
  it("steps half a star with the arrow keys", () => {
    expect(ratingAfterKey("ArrowRight", 3)).toBe(3.5);
    expect(ratingAfterKey("ArrowUp", null)).toBe(0.5);
    expect(ratingAfterKey("ArrowLeft", 3)).toBe(2.5);
    expect(ratingAfterKey("ArrowDown", 1)).toBe(0.5);
  });

  it("clears when stepping below half a star, and caps at five", () => {
    expect(ratingAfterKey("ArrowLeft", 0.5)).toBeNull();
    expect(ratingAfterKey("ArrowDown", null)).toBeNull();
    expect(ratingAfterKey("ArrowRight", 5)).toBe(5);
  });

  it("jumps to the ends and clears with Delete or Backspace", () => {
    expect(ratingAfterKey("Home", 4)).toBe(0.5);
    expect(ratingAfterKey("End", 1)).toBe(5);
    expect(ratingAfterKey("Delete", 4)).toBeNull();
    expect(ratingAfterKey("Backspace", 4)).toBeNull();
  });

  it("ignores other keys", () => {
    expect(ratingAfterKey("Tab", 3)).toBeUndefined();
    expect(ratingAfterKey("a", 3)).toBeUndefined();
  });
});
