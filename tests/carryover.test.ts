import assert from "node:assert/strict";
import { test } from "node:test";
import { readChunks } from "../src/exchange/delivery.js";
import { readPolicy } from "../src/rights/catalogue.js";
import { replay } from "../src/rights/register.js";
import { allocate } from "../src/screening/allocate.js";
import { readProgramme } from "../src/screening/requests.js";
import { cancel, choice, confirmRow, delivery, grant, policy, renew, request } from "./fixtures.js";

const catalogue = readPolicy(policy);
const source = (name: string, ...bytes: Buffer[]) => readChunks(name, bytes);
const north = (id: string, received: number, rows: string[][]) => delivery("NorthStudio", id, received, rows);
const city = (id: string, received: number, rows: string[][]) => delivery("CityUnit", id, received, rows);

// NorthStudio/grant/RiverOne allows one screening; CityUnit/grant/CityFull allows three (window 100-190).
const base = Buffer.concat([
  north("NorthOriginal", 40, [grant("RiverOne", 1, { count: 1 })]),
  city("CityOriginal", 45, [grant("CityFull", 1, { count: 3 })]),
]);

test("only distinct confirmed events are deducted; copies count once and late intakes stay invisible", () => {
  const one = north("ConfirmOne", 60, [confirmRow("EventA", "RiverOne")]);
  const repeated = north("ConfirmOneCopy", 61, [confirmRow("EventA", "RiverOne")]);
  const other = city("ConfirmTwo", 62, [confirmRow("EventB", "CityFull")]);
  const inputs = [source("Intake", base, one, repeated, other)];
  const registry = replay(catalogue, inputs, 70);
  assert.deepEqual(registry.decisions.map(row => row.outcome).filter(value =>
    ["confirmed", "duplicate_event"].includes(value)),
    ["confirmed", "duplicate_event", "confirmed"]);
  const [a] = registry.confirmations;
  assert.equal(a.event, "EventA");
  assert.equal(a.reference, "NorthStudio/grant/RiverOne");
  assert.equal(a.live, true);
  assert.deepEqual(registry.confirmations.map(row => row.event), ["EventA", "EventB"]);
  // At cutoff 59 none of the confirmations had arrived; the old view must not carry any voucher.
  const earlier = replay(catalogue, inputs, 59);
  assert.deepEqual(earlier.confirmations, []);
});

test("a renewal carries only the balance left after held events and names its evidence chain", () => {
  const held = city("ConfirmOne", 60, [confirmRow("EventA", "CityFull")]);
  const renewed = city("Renewal", 90, [renew("NextSeason", 1, { count: 2, prior: "CityFull" })]);
  const registry = replay(catalogue, [source("Intake", base, held, renewed)], 100);
  const outcome = registry.decisions.find(row => row.ref === "CityUnit/renew/NextSeason")!;
  assert.equal(outcome.outcome, "renewed");
  assert.equal(outcome.prior?.delivery, "CityOriginal");
  assert.equal(registry.carryOver.length, 1);
  const carry = registry.carryOver[0];
  assert.equal(carry.renewal, "CityUnit/renew/NextSeason");
  assert.equal(carry.prior, "CityUnit/grant/CityFull");
  assert.equal(carry.remaining, 2);
  assert.equal(carry.allowance, 2);
  assert.deepEqual(carry.vouchers.map(row => row.event), ["EventA"]);
  const issued = registry.renewals.find(row => row.key === "NextSeason")!;
  assert.equal(issued.allowance, 2);
});

test("a renewal cannot claim more than the carried balance; a fresh licence keeps its own allowance", () => {
  const held = city("ConfirmOne", 60, [confirmRow("EventA", "CityFull")]);
  const greedy = city("Greedy", 90, [renew("TooMuch", 1, { count: 3, prior: "CityFull" })]);
  const fresh = north("Fresh", 91, [renew("BrandNew", 1, { count: 4 })]);
  const registry = replay(catalogue, [source("Intake", base, held, greedy, fresh)], 100);
  const refused = registry.decisions.find(row => row.ref === "CityUnit/renew/TooMuch")!;
  assert.equal(refused.outcome, "refused");
  assert.match(refused.detail!, /carried balance/);
  assert.equal(registry.renewals.some(row => row.key === "TooMuch"), false);
  const licensed = registry.decisions.find(row => row.ref === "NorthStudio/renew/BrandNew")!;
  assert.equal(licensed.outcome, "licensed");
  assert.equal(registry.renewals.find(row => row.key === "BrandNew")!.allowance, 4);
});

test("late withdrawals release the balance at their receipt minute; earlier replays still count the event", () => {
  const held = city("ConfirmOne", 60, [confirmRow("EventA", "CityFull")]);
  const withdrawn = city("WithdrawEvent", 80, [cancel("EventA", 1, "confirm")]);
  const renewed = city("Renewal", 95, [renew("NextSeason", 1, { count: 3, prior: "CityFull" })]);
  const inputs = [source("Intake", base, held, withdrawn, renewed)];
  const before = replay(catalogue, inputs, 75);
  assert.equal(before.confirmations[0].live, true);
  const after = replay(catalogue, inputs, 100);
  const event = after.confirmations.find(row => row.event === "EventA")!;
  assert.equal(event.live, false);
  const carry = after.carryOver[0];
  assert.equal(carry.remaining, 3);
  assert.deepEqual(carry.vouchers, []);
  const outcome = after.decisions.find(row => row.outcome === "withdrawn")!;
  assert.equal(outcome.prior?.delivery, "ConfirmOne");
});

test("a confirmation that redeems a missing or mismatched grant is refused", () => {
  const ghost = north("Ghost", 60, [confirmRow("EventGhost", "NeverIssued")]);
  const mismatch = north("Mismatch", 61, [confirmRow("EventWrong", "RiverOne", 1, { track: "caption" })]);
  const registry = replay(catalogue, [source("Intake", base, ghost, mismatch)], 70);
  assert.deepEqual(
    registry.decisions.filter(row => row.outcome === "refused").map(row => row.detail),
    ["redeemed grant is not in force", "confirmation scope disagrees with grant"],
  );
  assert.deepEqual(registry.confirmations, []);
});

test("renewals supply next-season screenings and the decision cites the carried licence chain", () => {
  const held = city("ConfirmOne", 60, [confirmRow("EventA", "CityFull")]);
  // NorthStudio has no renewal; CityUnit renews with two carried uses.
  const renewed = city("Renewal", 90, [renew("CityNext", 1, { count: 2, prior: "CityFull",
    begin: 300, end: 400 })]);
  const registry = replay(catalogue, [source("Intake", base, held, renewed)], 100);
  const programme = readProgramme({ requests: [
    request("First", { choices: [choice("Morning", 310)], earliest: 300, latest: 400 }),
  ], bookings: [] }, catalogue);
  const answers = allocate(catalogue, programme, registry, 100);
  const first = answers.decisions[0];
  assert.equal(first.outcome, "refused");
  const cityHolder = first.attempts[0].holders!.find(row => row.holder === "CityUnit")!;
  assert.equal(cityHolder.reason, "covered");
  assert.equal(cityHolder.selected!.reference, "CityUnit/renew/CityNext");
  assert.equal(cityHolder.selected!.carry!.prior, "CityUnit/grant/CityFull");
  assert.equal(cityHolder.selected!.carry!.remaining, 2);
  assert.deepEqual(cityHolder.selected!.carry!.vouchers.map(row => row.event), ["EventA"]);
  const northHolder = first.attempts[0].holders!.find(row => row.holder === "NorthStudio")!;
  assert.equal(northHolder.reason, "window");
});

test("a withdrawn event can be re-confirmed later and counts again at the later receipt", () => {
  const held = city("ConfirmOne", 60, [confirmRow("EventA", "CityFull")]);
  const withdrawn = city("WithdrawEvent", 80, [cancel("EventA", 1, "confirm")]);
  const reconfirmed = city("Reconfirm", 85, [confirmRow("EventA", "CityFull")]);
  const renewed = city("Renewal", 95, [renew("NextSeason", 1, { count: 2, prior: "CityFull" })]);
  const registry = replay(catalogue, [source("Intake", base, held, withdrawn, reconfirmed, renewed)], 100);
  const outcomes = registry.decisions
    .filter(row => row.origin.delivery === "ConfirmOne" || row.origin.delivery === "Reconfirm")
    .map(row => row.outcome);
  assert.deepEqual(outcomes, ["confirmed", "confirmed"]);
  const event = registry.confirmations.find(row => row.event === "EventA")!;
  assert.equal(event.live, true);
  assert.equal(event.origin.delivery, "Reconfirm");
  // The event consumed one use again, leaving two of the original three.
  assert.equal(registry.carryOver[0].remaining, 2);
  assert.deepEqual(registry.carryOver[0].vouchers.map(row => row.origin.delivery), ["Reconfirm"]);
});

test("a confirmation inside an unclosed delivery never becomes a carry voucher", () => {
  const held = city("ConfirmOne", 60, [confirmRow("EventA", "CityFull")]);
  const truncated = held.subarray(0, held.lastIndexOf("CLOSE"));
  const renewed = city("Renewal", 90, [renew("NextSeason", 1, { count: 3, prior: "CityFull" })]);
  const registry = replay(catalogue, [source("Intake", base, truncated, renewed)], 100);
  assert.deepEqual(registry.confirmations, []);
  // With no valid voucher the whole original allowance carries forward.
  assert.equal(registry.carryOver[0].remaining, 3);
  assert.equal(registry.sources.some(row => row.status === "unclosed"), true);
});

test("a renewal whose scope changes cannot continue the prior authorization", () => {
  const held = city("ConfirmOne", 60, [confirmRow("EventA", "CityFull")]);
  const moved = city("Moved", 90, [renew("NextSeason", 1, { district: "East", prior: "CityFull" })]);
  const registry = replay(catalogue, [source("Intake", base, held, moved)], 100);
  const outcome = registry.decisions.find(row => row.ref === "CityUnit/renew/NextSeason")!;
  assert.equal(outcome.outcome, "refused");
  assert.match(outcome.detail!, /scope disagrees/);
  assert.deepEqual(registry.carryOver, []);
});

test("a carried balance funds an allocated screening and exhausts after its remaining uses", () => {
  // Chalk has a single holder (GuestArchive), so its carried balance alone gates every screening.
  const chalkGrant = delivery("GuestArchive", "ChalkOriginal", 44,
    [grant("ChalkSeat", 1, { film: "Chalk", edition: "Full", count: 3 })]);
  const held = delivery("GuestArchive", "ChalkConfirm", 60,
    [confirmRow("ChalkEvent", "ChalkSeat", 1, { film: "Chalk", edition: "Full" })]);
  const renewed = delivery("GuestArchive", "ChalkRenewal", 90,
    [renew("ChalkNext", 1, { film: "Chalk", edition: "Full", count: 2, prior: "ChalkSeat",
      begin: 300, end: 420 })]);
  const registry = replay(catalogue, [source("Intake", chalkGrant, held, renewed)], 100);
  assert.equal(registry.carryOver[0].remaining, 2);
  const programme = readProgramme({ requests: [
    request("First", { film: "Chalk", edition: "Full", choices: [choice("One", 310)],
      earliest: 300, latest: 420 }),
    request("Second", { film: "Chalk", edition: "Full", choices: [choice("Two", 345)],
      earliest: 300, latest: 420 }),
    request("Third", { film: "Chalk", edition: "Full", choices: [choice("Three", 380)],
      earliest: 300, latest: 420 }),
  ], bookings: [] }, catalogue);
  const answers = allocate(catalogue, programme, registry, 100);
  assert.deepEqual(answers.decisions.map(row => row.outcome), ["allocated", "allocated", "refused"]);
  assert.deepEqual(answers.usage, [{ reference: "GuestArchive/renew/ChalkNext", count: 2 }]);
  // The rooms are free; only the carried quota stops the third screening.
  const third = answers.decisions[2];
  assert.equal(third.attempts[0].code, "rights_missing");
  assert.equal(third.attempts[0].holders![0].reason, "exhausted");
  const chosen = answers.decisions[0].attempts[0].holders![0].selected!;
  assert.equal(chosen.carry!.prior, "GuestArchive/grant/ChalkSeat");
  assert.deepEqual(chosen.carry!.vouchers.map(row => row.event), ["ChalkEvent"]);
});
