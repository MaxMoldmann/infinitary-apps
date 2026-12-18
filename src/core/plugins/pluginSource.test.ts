import { describe, expect, it } from "vitest";
import { npmPackEntry } from "./pluginSource";

const packed = {
  name: "@acme/token-meter",
  version: "2.0.0",
  filename: "acme-token-meter-2.0.0.tgz",
  integrity: "sha512-abc",
};

describe("npmPackEntry", () => {
  it("reads the one-element array older npm versions printed", () => {
    expect(npmPackEntry(`${JSON.stringify([packed])}\n`)).toEqual(packed);
  });

  it("reads the npm 12 object keyed by package name", () => {
    expect(npmPackEntry(JSON.stringify({ "@acme/token-meter": packed }))).toEqual(packed);
  });

  it("reads the entry after a line npm wrote before the JSON", () => {
    expect(npmPackEntry(`npm notice packed\n${JSON.stringify([packed])}`)).toEqual(packed);
  });

  it("is nothing when the output holds no package entry", () => {
    expect(npmPackEntry("not json")).toBeUndefined();
    expect(npmPackEntry(JSON.stringify(["not an entry"]))).toBeUndefined();
  });
});
