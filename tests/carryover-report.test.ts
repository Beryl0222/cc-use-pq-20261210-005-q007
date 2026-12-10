import assert from "node:assert/strict";
import { test } from "node:test";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { pack, readChunks } from "../src/exchange/delivery.js";
import { handoverFor } from "../src/exchange/handover.js";
import { compare } from "../src/reports/changes.js";
import { issue, verify } from "../src/reports/archive.js";
import { evidence } from "../src/reports/evidence.js";
import { grant, policy, renewal, request, choice, show, cancelShow } from "./fixtures.js";

const delivery = (partner: string, id: string, received: number, rows: string[][]) =>
  pack({ partner, id, received }, rows, "\r\n");

// Two old-season sessions actually held under NorthStudio/grant/RiverOne (allowance 2).
const oldSeal = delivery("NorthStudio", "OldSeal", 20, [
  grant("RiverOne", 1, { count: 2, begin: 90, end: 160 })]);
const eventOne = delivery("NorthStudio", "EventOne", 30, [show("HeldOne", 1, { begin: 100, end: 130 })]);
const eventTwo = delivery("NorthStudio", "EventTwo", 34, [show("HeldTwo", 1, { begin: 132, end: 162 })]);
// The renewal names the prior authorization and allows three further uses.
const renewalSeal = delivery("NorthStudio", "RenewalSeal", 40,
  [renewal("RiverNext", 1, "RiverOne", { count: 3, begin: 100, end: 260 })]);
const citySeal = delivery("CityUnit", "CitySeal", 22, [
  grant("CityFull", 1, { count: 4, begin: 90, end: 260 })]);
// A late withdrawal of the second confirmation arrives at minute 70.
const retract = delivery("NorthStudio", "EventRetract", 70, [cancelShow("HeldTwo", 2)]);

test("sealed reports trace carry-over from event evidence through the renewal to the balance used", async () => {
  const directory = await mkdtemp(join(tmpdir(), "screening-carry-"));
  const local = (name: string) => join(directory, name);
  const json = async (name: string, value: unknown) => writeFile(local(name), JSON.stringify(value) + "\n");
  try {
    const programme = { requests: [
      request("Next", { received: 60, choices: [choice("Slot", 120)] }),
    ], bookings: [] };
    const bytes = Buffer.concat([oldSeal, citySeal, eventOne, eventTwo, renewalSeal, retract]);
    const manifest = { sources: [{ label: "Intake", file: "receipts.csv", handover: "handover.json" }] };
    await Promise.all([
      json("policy.json", policy),
      json("programme.json", programme),
      json("manifest.json", manifest),
      writeFile(local("receipts.csv"), bytes),
      json("handover.json", { schema: "screening-handover/1", ...handoverFor(readChunks("Intake", [bytes]), 70) }),
    ]);
    const inputs = { policy: local("policy.json"), programme: local("programme.json"),
      manifest: local("manifest.json"), width: 8192 };

    // Before the withdrawal arrives, two carried sessions leave one new use; the screening runs.
    const before = await issue(inputs, 60, local("at-60.json"));
    assert.deepEqual(before.report.carryover.map(row => ({
      renewal: row.renewal, continues: row.continues, carried: row.carried, remaining: row.remaining,
    })), [{ renewal: "NorthStudio/grant/RiverNext", continues: "NorthStudio/grant/RiverOne",
      carried: 2, remaining: 1 }]);
    assert.equal(before.report.screenings[0].outcome, "allocated");
    const opening = before.report.screenings[0].attempts[0].holders
      ?.find(row => row.holder === "NorthStudio")?.selected?.opening;
    assert.deepEqual(opening, { continues: "NorthStudio/grant/RiverOne",
      allowance: 3, carried: 2, remaining: 1 });

    // After the withdrawal, only one carried session remains and two new uses are available.
    const after = await issue(inputs, 100, local("at-100.json"));
    assert.equal(after.report.carryover[0].carried, 1);
    assert.equal(after.report.carryover[0].remaining, 2);
    assert.deepEqual(after.report.carryover[0].shows.map(row => row.reference),
      ["NorthStudio/show/HeldOne"]);

    // Recomputation with different read widths reproduces both sealed documents.
    assert.equal((await verify(local("at-60.json"), { ...inputs, width: 1 })).verified, true);
    assert.equal((await verify(local("at-100.json"), { ...inputs, width: 7 })).verified, true);

    // The evidence trail cites the renewal, the original grant and the surviving event booklet.
    const citation = await evidence(local("at-100.json"), inputs.manifest, "Next");
    const texts = citation.records.map(row => row.text);
    assert.ok(texts.some(text => text.startsWith("GRANT,") && text.includes("RiverNext")));
    assert.ok(texts.some(text => text.startsWith("GRANT,") && text.includes("RiverOne")));
    assert.ok(texts.some(text => text.startsWith("EVENT,") && text.includes("HeldOne")));
    assert.ok(!texts.some(text => text.includes("HeldTwo")));

    // The two issues differ exactly by the recomputed carry-over, while inputs stay identical.
    const diff = await compare(local("at-60.json"), local("at-100.json"));
    assert.equal(diff.policyChanged, false);
    assert.equal(diff.programmeChanged, false);
    assert.deepEqual(diff.carryover, [{
      renewal: "NorthStudio/grant/RiverNext",
      change: "recomputed",
      before: { continues: "NorthStudio/grant/RiverOne", carried: 2, remaining: 1 },
      after: { continues: "NorthStudio/grant/RiverOne", carried: 1, remaining: 2 },
    }]);
  } finally {
    await rm(directory, { recursive: true, force: true });
  }
});
