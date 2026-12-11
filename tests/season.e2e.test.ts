import assert from "node:assert/strict";
import { test } from "node:test";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { readChunks } from "../src/exchange/delivery.js";
import { handoverFor } from "../src/exchange/handover.js";
import { choice, confirmRow, delivery, grant, policy, renew, request } from "./fixtures.js";
import { issue, verify } from "../src/reports/archive.js";
import { evidence } from "../src/reports/evidence.js";
import { inspectIntake } from "../src/reports/intake.js";
import { compare } from "../src/reports/changes.js";

async function workspace() {
  const directory = await mkdtemp(join(tmpdir(), "screening-carry-"));
  const local = (name: string) => join(directory, name);
  const json = async (name: string, value: unknown) => writeFile(local(name), JSON.stringify(value) + "\n");
  // GuestArchive/grant/ChalkSeat allows three Chalk screenings in the old season.
  const original = delivery("GuestArchive", "ChalkOriginal", 44,
    [grant("ChalkSeat", 1, { film: "Chalk", edition: "Full", count: 3 })]);
  // One screening was actually held; a byte-identical resend under a new receipt must not deduct it twice.
  const held = delivery("GuestArchive", "ChalkConfirm", 60,
    [confirmRow("ChalkEvent", "ChalkSeat", 1, { film: "Chalk", edition: "Full" })]);
  const resend = delivery("GuestArchive", "ChalkConfirmCopy", 61,
    [confirmRow("ChalkEvent", "ChalkSeat", 1, { film: "Chalk", edition: "Full" })]);
  // Next season: renew with the two-use balance and spend them on new screenings.
  const renewed = delivery("GuestArchive", "ChalkRenewal", 90,
    [renew("ChalkNext", 1, { film: "Chalk", edition: "Full", count: 2, prior: "ChalkSeat",
      begin: 300, end: 420 })]);
  const bytes = Buffer.concat([original, held, resend, renewed]);
  const manifest = { sources: [{ label: "Intake", file: "receipts.csv", handover: "handover.json" }] };
  const programme = { requests: [
    request("NextOne", { film: "Chalk", edition: "Full", choices: [choice("A", 310)],
      earliest: 300, latest: 420 }),
    request("NextTwo", { film: "Chalk", edition: "Full", choices: [choice("B", 345)],
      earliest: 300, latest: 420 }),
  ], bookings: [] };
  const handover = handoverFor(readChunks("Intake", [bytes]), 96);
  await Promise.all([
    json("policy.json", policy),
    json("programme.json", programme),
    json("manifest.json", manifest),
    json("handover.json", { schema: "screening-handover/1", ...handover }),
    writeFile(local("receipts.csv"), bytes),
  ]);
  const inputs = { policy: local("policy.json"), programme: local("programme.json"),
    manifest: local("manifest.json"), width: 7 };
  return {
    directory, local, inputs, bytes,
    close: () => rm(directory, { recursive: true, force: true }),
  };
}

test("the sealed report carries the confirmation, the carry-over and a verifiable evidence chain", async t => {
  const work = await workspace();
  t.after(work.close);
  const sealed = await issue(work.inputs, 100, work.local("season.json"));
  const report = sealed.report;
  // The duplicated resend is collapsed: exactly one distinct event voucher survives.
  assert.deepEqual(report.confirmations.map(row => [row.event, row.live]), [["ChalkEvent", true]]);
  const carry = report.carryOver[0];
  assert.equal(carry.prior, "GuestArchive/grant/ChalkSeat");
  assert.equal(carry.remaining, 2);
  assert.deepEqual(carry.vouchers.map(row => row.event), ["ChalkEvent"]);
  // Both next-season screenings are funded by the carried two-use balance.
  assert.deepEqual(report.screenings.map(row => row.outcome), ["allocated", "allocated"]);
  assert.deepEqual(report.usage, [{ reference: "GuestArchive/renew/ChalkNext", count: 2 }]);
  // The decision itself names the prior licence and the event that consumed the old use.
  const selected = report.screenings[0].attempts[0].holders![0].selected!;
  assert.equal(selected.carry!.prior, "GuestArchive/grant/ChalkSeat");
  assert.deepEqual(selected.carry!.vouchers.map(row => row.event), ["ChalkEvent"]);
  // Verification reproduces the sealed document byte-for-byte, including at a 1-byte read width.
  assert.equal((await verify(work.local("season.json"), { ...work.inputs, width: 1 })).verified, true);
  // Evidence walks back from the decision to the exact renewal and confirmation bytes.
  const citation = await evidence(work.local("season.json"), work.inputs.manifest, "NextOne");
  const texts = citation.records.map(row => row.text);
  assert.ok(texts.some(text => text.startsWith("RENEW,")));
  for (const record of citation.records) {
    assert.equal(record.text, work.bytes.subarray(record.start, record.end).toString());
  }
  // The intake view ties the confirmation delivery to its event and the renewal delivery to the spend.
  const confirmIntake = await inspectIntake(work.local("season.json"), "GuestArchive", "ChalkConfirm");
  assert.ok(confirmIntake.filings.some(row => row.outcome === "confirmed"));
  const renewalIntake = await inspectIntake(work.local("season.json"), "GuestArchive", "ChalkRenewal");
  assert.ok(renewalIntake.filings.some(row => row.outcome === "renewed"));
  assert.ok(renewalIntake.screenings.some(row => row.request === "NextOne"));
});

test("an earlier cutoff replays the old season without late confirmations, renewals or carried uses", async t => {
  const work = await workspace();
  t.after(work.close);
  const oldSeal = await issue(work.inputs, 55, work.local("old.json"));
  const newSeal = await issue(work.inputs, 100, work.local("new.json"));
  assert.deepEqual(oldSeal.report.confirmations, []);
  assert.deepEqual(oldSeal.report.carryOver, []);
  // At minute 55 neither the requests, confirmation nor renewal had arrived, so nothing is decided.
  assert.ok(oldSeal.report.screenings.every(row => row.outcome === "received_later"));
  assert.deepEqual(oldSeal.report.usage, []);
  assert.deepEqual(newSeal.report.screenings.map(row => row.outcome), ["allocated", "allocated"]);
  const changes = await compare(work.local("old.json"), work.local("new.json"));
  assert.ok(changes.licenceUsage.some(row => row.reference === "GuestArchive/renew/ChalkNext"
    && row.before === 0 && row.after === 2));
  assert.ok(changes.intake.some(row => row.receipt === "GuestArchive/ChalkConfirm"));
});
