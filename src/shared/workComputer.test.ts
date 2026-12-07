import { describe, expect, it } from "vitest";
import { refuseHomeWithoutWork, resolveWorkComputer } from "./workComputer";

// INF-1582: starting or placing work accepts a computer's name, without guessing a target.
const computers = [
  { id: "mini-1", name: "Kun's Mac mini" },
  { id: "studio-1", name: "Mac Studio" },
];

describe("work computer names", () => {
  it("resolves full names regardless of case and surrounding spaces to stable IDs", () => {
    expect(resolveWorkComputer("Kun's Mac mini", computers)).toBe("mini-1");
    expect(resolveWorkComputer("  KUN'S MAC MINI  ", computers)).toBe("mini-1");
    expect(resolveWorkComputer("Mac Studio", computers)).toBe("studio-1");
  });

  it("keeps explicit IDs and placement modes, even if a name collides", () => {
    const collision = [...computers, { id: "other", name: "mini-1" }];
    for (const selector of ["mini-1", "this-mac", "automatic"])
      expect(resolveWorkComputer(selector, collision)).toBe(selector);
  });

  it("refuses duplicate names with the IDs needed to disambiguate", () => {
    expect(() =>
      resolveWorkComputer("Kun's Mac mini", [
        ...computers,
        { id: "mini-2", name: "Kun's Mac mini" },
      ]),
    ).toThrow(/More than one.*mini-1.*mini-2/);
  });

  it("never guesses a partial, missing or empty name", () => {
    for (const selector of ["mini", "Missing", " "])
      expect(() => resolveWorkComputer(selector, computers)).toThrow(/No computer/);
  });
});

// Outside request #341 - docs/devices.md, "The first mate's own computer": a
// project or task cannot be set to run on the first mate's computer while
// its Can take work is off, and the refusal says how to turn it on.
describe("setting work to run on the first mate's computer", () => {
  const off = { takesWork: false, name: "MacBook Pro" };
  it("is refused while that computer takes no work, and allowed elsewhere or once it does", () => {
    for (const here of [null, "this-mac"])
      expect(() => refuseHomeWithoutWork(here, off)).toThrow(
        "MacBook Pro takes no work. Turn on Can take work for it in Settings → Devices.",
      );
    for (const elsewhere of ["mini-1", "automatic", undefined])
      expect(() => refuseHomeWithoutWork(elsewhere, off)).not.toThrow();
    expect(() => refuseHomeWithoutWork(null, { ...off, takesWork: true })).not.toThrow();
  });
});
