import assert from "node:assert/strict";
import { test } from "node:test";
import { readChunks } from "../src/exchange/delivery.js";
import { readPolicy } from "../src/rights/catalogue.js";
import { replay } from "../src/rights/register.js";
import { allocate } from "../src/screening/allocate.js";
import { readProgramme } from "../src/screening/requests.js";
import {
  cancel, cancelShow, choice, delivery, grant, policy, renewal, request, show,
} from "./fixtures.js";

const catalogue = readPolicy(policy);
const source = (name: string, ...bytes: Buffer[]) => readChunks(name, bytes);
const north = (id: string, received: number, rows: string[][]) => delivery("NorthStudio", id, received, rows);
const city = (id: string, received: number, rows: string[][]) => delivery("CityUnit", id, received, rows);

// Old season: NorthStudio grant "RiverOne" with allowance 2; two sessions actually held.
const oldGrant = north("OldSeal", 20, [grant("RiverOne", 1, { count: 2, begin: 90, end: 160 })]);
const firstEvent = north("EventOne", 30, [show("HeldOne", 1, { begin: 100, end: 130 })]);
const secondEvent = north("EventTwo", 32, [show("HeldTwo", 1, { begin: 132, end: 162 })]);
// A resend of the same confirmation in another sealed booklet is the same evidence, not another session.
const eventResend = north("EventCopy", 33, [show("HeldOne", 1, { begin: 100, end: 130 })]);
// New season wording: the renewal keeps the prior authorization reference and grants 3 more uses.
const renewed = north("RenewalSeal", 40, [renewal("RiverNext", 1, "RiverOne", { count: 3, begin: 100, end: 260 })]);
// Every co-holder of "Reeds" must cover a screening; CityUnit's independent licence supplies that.
const cityCover = city("CitySeal", 22, [grant("CityFull", 1, { count: 5, begin: 90, end: 260 })]);

function season(extra: Buffer[] = [], cutoff = 100) {
  return replay(catalogue, [source("Intake",
    oldGrant, firstEvent, secondEvent, eventResend, renewed, cityCover, ...extra)], cutoff);
}

test("renewal carries only confirmed held sessions and duplicate confirmations count once", () => {
  const registry = season();
  const showRefs = registry.shows.map(row => [row.origin.delivery, row.grant]);
  assert.deepEqual(showRefs, [["EventOne", "RiverOne"], ["EventTwo", "RiverOne"]]);
  const programme = readProgramme({ requests: [
    request("R1", { received: 60, choices: [choice("A", 110)] }),
    request("R2", { received: 61, choices: [choice("B", 111)] }),
    request("R3", { received: 62, choices: [choice("C", 112)] }),
  ], bookings: [] }, catalogue);
  const answers = allocate(catalogue, programme, registry, 100);
  const [carry] = answers.carryover;
  assert.equal(carry.renewal, "NorthStudio/grant/RiverNext");
  assert.equal(carry.continues, "NorthStudio/grant/RiverOne");
  assert.equal(carry.allowance, 3);
  assert.equal(carry.carried, 2);
  assert.equal(carry.remaining, 1);
  assert.deepEqual(carry.shows.map(row => row.reference),
    ["NorthStudio/show/HeldOne", "NorthStudio/show/HeldTwo"]);
  // Only one new screening fits the remaining balance; the others exhaust the renewal.
  assert.deepEqual(answers.decisions.map(row => row.outcome),
    ["allocated", "refused", "refused"]);
  // Every co-holder covering the allocated screening is committed once.
  assert.deepEqual(answers.usage, [
    { reference: "CityUnit/grant/CityFull", count: 1 },
    { reference: "NorthStudio/grant/RiverNext", count: 1 },
  ]);
});

test("a late event confirmation changes availability only at the cutoff that received it", () => {
  const late = north("LateEvent", 55, [show("HeldThree", 1, { begin: 102, end: 132 })]);
  const booklets = [oldGrant, firstEvent, secondEvent, eventResend, renewed, cityCover, late];
  const before = replay(catalogue, [source("Intake", ...booklets)], 54);
  const after = replay(catalogue, [source("Intake", ...booklets)], 55);
  const programme = readProgramme({ requests: [
    request("R1", { received: 50, choices: [choice("A", 110)] }),
  ], bookings: [] }, catalogue);
  const early = allocate(catalogue, programme, before, 54);
  assert.equal(early.carryover[0].carried, 2);
  assert.equal(early.carryover[0].remaining, 1);
  assert.equal(early.decisions[0].outcome, "allocated");
  const lateView = allocate(catalogue, programme, after, 55);
  assert.equal(lateView.carryover[0].carried, 3);
  assert.equal(lateView.carryover[0].remaining, 0);
  assert.equal(lateView.decisions[0].outcome, "refused");
  assert.equal(lateView.decisions[0].attempts[0].holders?.find(row => row.holder === "NorthStudio")?.reason,
    "exhausted");
});

test("a withdrawn event confirmation returns its session to the renewal balance", () => {
  const withdrawal = north("EventRetract", 56, [cancelShow("HeldTwo", 2)]);
  const registry = season([withdrawal]);
  assert.deepEqual(registry.shows.map(row => row.key), ["HeldOne"]);
  const programme = readProgramme({ requests: [
    request("R1", { received: 50, choices: [choice("A", 110)] }),
  ], bookings: [] }, catalogue);
  const answers = allocate(catalogue, programme, registry, 100);
  assert.equal(answers.carryover[0].carried, 1);
  assert.equal(answers.carryover[0].remaining, 2);
  const filing = registry.decisions.find(row => row.origin.delivery === "EventRetract");
  assert.equal(filing?.outcome, "cancelled");
  assert.equal(filing?.prior?.delivery, "EventTwo");
});

test("renewals and event confirmations cannot target missing or cancelled grants", () => {
  const orphanRenewal = north("Orphan", 25, [renewal("Ghost", 1, "NeverFiled", { count: 1 })]);
  const orphanEvent = north("OrphanEvent", 26, [show("Lone", 1, { grant: "NeverFiled" })]);
  const registry = replay(catalogue, [source("Intake", oldGrant, orphanRenewal, orphanEvent)], 100);
  assert.equal(registry.decisions.find(row => row.origin.delivery === "Orphan")?.outcome,
    "renewal_without_origin");
  assert.equal(registry.decisions.find(row => row.origin.delivery === "OrphanEvent")?.outcome,
    "show_without_grant");
  assert.deepEqual(registry.grants.map(row => row.key), ["RiverOne"]);
  assert.deepEqual(registry.shows, []);

  const cancelledOrigin = north("CancelOld", 24, [cancel("RiverOne", 2)]);
  const afterCancel = replay(catalogue, [source("Intake", oldGrant, cancelledOrigin, renewed)], 100);
  assert.equal(afterCancel.decisions.find(row => row.origin.delivery === "RenewalSeal")?.outcome,
    "renewal_without_origin");
});

test("incomplete receipts and competing copies never become carry-over evidence", () => {
  // A booklet whose close row is broken contributes no entries at all.
  const broken = Buffer.from(delivery("NorthStudio", "BrokenEvent", 34,
    [show("HeldBroken", 1, { begin: 104, end: 134 })]).toString().replace("CLOSE,1", "CLOSE,9"));
  const registry = season([broken]);
  assert.ok(registry.sources.some(row => row.delivery === "BrokenEvent" && row.status === "unclosed"));
  assert.equal(registry.shows.length, 2);
  // Competing content under one partner/delivery id blocks the whole receipt.
  const competing = north("EventOne", 36, [show("HeldOne", 1, { begin: 101, end: 129 })]);
  const contested = replay(catalogue,
    [source("First", oldGrant, firstEvent), source("Second", competing)], 100);
  const eventReceipts = contested.sources.filter(row => row.delivery === "EventOne");
  assert.ok(eventReceipts.length === 2 && eventReceipts.every(row => row.status === "competing"));
  assert.deepEqual(contested.shows, []);
});

test("a screening fails once one co-holder's carried renewal runs dry", () => {
  // Two carried sessions leave exactly one new use on the renewal; CityUnit has room for both.
  const cityGrant = city("CitySeal", 22, [grant("CityFull", 1, { count: 2, begin: 90, end: 260 })]);
  const registry = replay(catalogue, [source("Intake", oldGrant, firstEvent, secondEvent, eventResend,
    renewed, cityGrant)], 100);
  const programme = readProgramme({ requests: [
    request("R1", { received: 50, choices: [choice("A", 110)] }),
    request("R2", { received: 51, choices: [choice("B", 111)] }),
  ], bookings: [] }, catalogue);
  const answers = allocate(catalogue, programme, registry, 100);
  assert.equal(answers.carryover[0].remaining, 1);
  // The first screening spends the renewal's last balance; the second cannot satisfy both holders.
  assert.deepEqual(answers.decisions.map(row => row.outcome), ["allocated", "refused"]);
  assert.deepEqual(answers.usage, [
    { reference: "CityUnit/grant/CityFull", count: 1 },
    { reference: "NorthStudio/grant/RiverNext", count: 1 },
  ]);
  const refused = answers.decisions[1].attempts[0].holders?.find(row => row.holder === "NorthStudio");
  assert.equal(refused?.reason, "exhausted");
});

test("grants without a continuation reference keep the current single-season rules", () => {
  // "Chalk" has a single holder, so no second co-holder licence is needed.
  const plain = delivery("GuestArchive", "PlainSeal", 20,
    [grant("Standalone", 1, { film: "Chalk", edition: "Full", track: "main", begin: 90, end: 260 })]);
  const registry = replay(catalogue, [source("Intake", plain)], 100);
  const programme = readProgramme({ requests: [
    request("R1", { film: "Chalk", received: 50, choices: [choice("A", 110)] }),
    request("R2", { film: "Chalk", received: 51, choices: [choice("B", 111)] }),
  ], bookings: [] }, catalogue);
  const answers = allocate(catalogue, programme, registry, 100);
  assert.deepEqual(answers.carryover, []);
  const evidence = answers.decisions[0].attempts[0].holders?.find(row => row.holder === "GuestArchive")
    ?.candidates[0];
  assert.equal(evidence?.opening, undefined);
  assert.deepEqual(answers.decisions.map(row => row.outcome), ["allocated", "refused"]);
});

test("a renewal supersedes its origin and the old grant cannot be renewed twice", () => {
  // A second grant claiming the same already-continued origin is refused, leaving the first renewal live.
  const duplicate = north("DuplicateSeal", 48, [renewal("RiverDuplicate", 1, "RiverOne", { count: 1 })]);
  const registry = replay(catalogue,
    [source("Intake", oldGrant, renewed, duplicate, cityCover)], 100);
  assert.deepEqual(registry.superseded.map(row => row.key), ["RiverOne"]);
  assert.deepEqual(registry.grants.map(row => row.key).sort(), ["CityFull", "RiverNext"]);
  assert.equal(registry.decisions.find(row => row.origin.delivery === "DuplicateSeal")?.outcome,
    "renewal_without_origin");

  // The valid way to extend is a chain: the new renewal continues the currently live renewal.
  const chained = north("ChainSeal", 50, [renewal("RiverChain", 1, "RiverNext", { count: 1 })]);
  const linked = replay(catalogue,
    [source("Intake", oldGrant, renewed, chained, cityCover)], 100);
  assert.equal(linked.decisions.find(row => row.origin.delivery === "ChainSeal")?.outcome, "applied");
  assert.deepEqual(linked.superseded.map(row => row.key).sort(), ["RiverNext", "RiverOne"]);
  assert.deepEqual(linked.grants.map(row => row.key).sort(), ["CityFull", "RiverChain"]);
});

test("the supersession note identifies which renewal replaced an old grant", () => {
  const registry = season();
  const note = registry.decisions.find(row => row.outcome === "superseded");
  assert.equal(note?.ref, "NorthStudio/grant/RiverOne");
  assert.equal(note?.detail, "NorthStudio/grant/RiverNext");
});
