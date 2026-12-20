import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { EffectsStore, effectKey } from "../src/state/effects.js";

const store = () => new EffectsStore(join(mkdtempSync(join(tmpdir(), "effects-")), "state", "effects.json"));

describe("effectKey", () => {
  it("joins incident, step and attempt", () => {
    expect(effectKey("inc-004", "open_pr", 1)).toBe("inc-004:open_pr:1");
  });
  it.each([
    ["", "open_pr", 0],
    ["inc-1", "", 0],
    ["inc-1", "open_pr", -1],
    ["inc-1", "open_pr", 1.5],
  ])("rejects bad parts %s/%s/%s", (i, s, a) => {
    expect(() => effectKey(i, s, a)).toThrow();
  });
});

describe("EffectsStore.once", () => {
  it("runs an effect once and returns the stored result after", async () => {
    const s = store();
    let calls = 0;
    const act = async () => ({ pr: ++calls });
    const first = await s.once("inc-1:open_pr:0", act);
    const second = await s.once("inc-1:open_pr:0", act);
    expect(first).toEqual({ result: { pr: 1 }, skipped: false, via: "ran" });
    expect(second).toEqual({ result: { pr: 1 }, skipped: true, via: "ledger" });
    expect(calls).toBe(1);
  });

  it("trusts the remote probe when the ledger missed the write (crash after the PR opened)", async () => {
    const s = store();
    let calls = 0;
    const r = await s.once(
      "inc-2:open_pr:0",
      async () => ++calls,
      async () => 42,
    );
    expect(r).toEqual({ result: 42, skipped: true, via: "remote" });
    expect(calls).toBe(0);
    expect(s.get("inc-2:open_pr:0")?.source).toBe("remote");
  });

  it("runs when neither the ledger nor the remote knows the effect", async () => {
    const s = store();
    const r = await s.once(
      "inc-3:label:0",
      async () => "added",
      async () => undefined,
    );
    expect(r.via).toBe("ran");
  });

  it("does not record an effect whose action failed", async () => {
    const s = store();
    await expect(
      s.once("inc-4:push:0", async () => {
        throw new Error("network");
      }),
    ).rejects.toThrow("network");
    expect(s.get("inc-4:push:0")).toBeUndefined();
  });
});
