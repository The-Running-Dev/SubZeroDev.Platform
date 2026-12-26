/** AI authoring S6: the format an author is given is one the check accepts. */
import { describe, expect, it } from "vitest";

import { checkPack } from "../src/check/run.js";
import { packFormat } from "../src/format/index.js";

describe("the format for a kind", () => {
  it.each(["story-graph", "simulation", "world-graph"])("%s: the example passes every check", (kind) => {
    const format = packFormat(kind)!;
    expect(format.kindId).toBe(kind);
    expect(Object.keys(format.campaignSchema["definitions"] as object).length).toBeGreaterThan(0);
    expect(checkPack({ ...format.example, id: "example-pack", version: "1.0.0" }, 20)).toStrictEqual({ passed: true, findings: [] });
  });

  it("knows no other kind", () => {
    expect(packFormat("chess")).toBeUndefined();
    expect(packFormat("constructor")).toBeUndefined();
  });
});
