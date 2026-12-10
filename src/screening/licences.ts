import type { Origin } from "../exchange/delivery.js";
import { contains, intersects } from "../rights/catalogue.js";
import { order } from "../rights/check.js";
import { reference, type Grant, type Hold, type Show } from "../rights/filings.js";
import type { Registry } from "../rights/register.js";
import type { Request, Slot } from "./requests.js";

export interface GrantEvidence {
  holder: string;
  reference: string;
  version: number;
  allowance: number;
  used: number;
  origin: Origin;
  opening?: {
    continues: string;
    allowance: number;
    carried: number;
    remaining: number;
  };
}

export interface HoldEvidence {
  reference: string;
  version: number;
  origin: Origin;
}

export interface HolderResult {
  holder: string;
  reason: "covered" | "missing" | "window" | "seats" | "exhausted";
  candidates: GrantEvidence[];
  selected?: GrantEvidence;
}

export interface CarryoverShow {
  reference: string;
  version: number;
  origin: Origin;
  event: { begin: number; end: number };
}

export interface Carryover {
  renewal: string;
  version: number;
  origin: Origin;
  continues: string;
  continuedOrigin: Origin;
  allowance: number;
  carried: number;
  remaining: number;
  shows: CarryoverShow[];
}

function key(film: string, edition: string, district: string, purpose: string) {
  return [film, edition, district, purpose].join("/");
}

function group<T extends Grant | Hold>(rows: readonly T[]) {
  const result = new Map<string, T[]>();
  for (const row of rows) {
    const location = key(row.film, row.edition, row.district, row.use);
    const current = result.get(location) ?? [];
    current.push(row);
    result.set(location, current);
  }
  return result;
}

function grantOrder(a: Grant, b: Grant) {
  return a.end - b.end || b.begin - a.begin || a.seats - b.seats ||
    order(reference(a), reference(b));
}

function showOrder(a: Show, b: Show) {
  return a.begin - b.begin || a.end - b.end || order(reference(a), reference(b)) ||
    a.version - b.version || order(a.origin.file, b.origin.file) || a.origin.start - b.origin.start;
}

export class LicenceDesk {
  private readonly grants: Map<string, Grant[]>;
  private readonly holds: Map<string, Hold[]>;
  private readonly grantById = new Map<string, Grant>();
  private readonly carriedByGrant = new Map<string, Show[]>();
  private readonly usages = new Map<string, number>();

  constructor(registry: Registry) {
    this.grants = group(registry.grants);
    this.holds = group(registry.holds);
    for (const grant of [...registry.grants, ...registry.superseded]) {
      this.grantById.set(reference(grant), grant);
    }
    for (const show of registry.shows) {
      const target = [show.origin.partner, "grant", show.grant].join("/");
      const current = this.carriedByGrant.get(target) ?? [];
      current.push(show);
      this.carriedByGrant.set(target, current);
    }
  }

  private carried(ref: string) {
    return this.carriedByGrant.get(ref) ?? [];
  }

  private opening(row: Grant) {
    if (row.continues === undefined) return undefined;
    const origin = [row.origin.partner, "grant", row.continues].join("/");
    const carried = this.carried(origin).length;
    const remaining = row.allowance - carried;
    return { continues: origin, allowance: row.allowance, carried, remaining };
  }

  private evidence(row: Grant): GrantEvidence {
    const ref = reference(row);
    const opening = this.opening(row);
    return {
      holder: row.origin.partner,
      reference: ref,
      version: row.version,
      allowance: row.allowance,
      used: this.usages.get(ref) ?? 0,
      origin: row.origin,
      ...(opening ? { opening } : {}),
    };
  }

  private holder(rows: Grant[], holder: string, slot: Slot, request: Request): HolderResult {
    const scoped = rows.filter(row => row.origin.partner === holder && row.track === request.track);
    const covering = scoped.filter(row => contains(row, slot));
    const seating = covering.filter(row => row.seats >= request.seats).sort(grantOrder);
    const viable = seating.map(row => this.evidence(row));
    const selected = viable.find(row => {
      const available = row.opening ? row.opening.remaining : row.allowance;
      return row.used < available;
    });
    const reason = selected ? "covered" : !scoped.length ? "missing" : !covering.length ? "window" :
      !seating.length ? "seats" : "exhausted";
    return { holder, reason, candidates: (viable.length ? viable : covering.length ?
      covering.map(row => this.evidence(row)) : scoped.map(row => this.evidence(row))),
      ...(selected ? { selected } : {}) };
  }

  inspect(request: Request, slot: Slot) {
    const location = key(request.film, request.edition, slot.room.district, request.use);
    const available = this.grants.get(location) ?? [];
    const holds = (this.holds.get(location) ?? []).filter(row => intersects(row, slot))
      .map(row => ({ reference: reference(row), version: row.version, origin: row.origin }))
      .sort((a, b) => order(a.reference, b.reference));
    const holders = slot.film.holders.map(holder => this.holder(available, holder, slot, request));
    return { holds, holders };
  }

  commit(holders: HolderResult[]) {
    const selected = holders.map(row => row.selected);
    if (selected.some(row => !row || (this.usages.get(row.reference) ?? 0) !== row.used ||
      row.used >= (row.opening ? row.opening.remaining : row.allowance))) {
      throw new Error("licence accounting changed before commitment");
    }
    for (const row of selected) {
      this.usages.set(row!.reference, row!.used + 1);
    }
  }

  usage() {
    return [...this.usages].sort(([a], [b]) => order(a, b))
      .map(([reference, count]) => ({ reference, count }));
  }

  carryover(): Carryover[] {
    const renewals = [...this.grants.values()].flat().filter(row => row.continues !== undefined);
    return renewals.sort(grantOrder).map(row => {
      const renewal = reference(row);
      const opening = this.opening(row)!;
      const continued = this.grantById.get(opening.continues);
      if (!continued) throw new Error("renewal origin missing from registry");
      return {
        renewal,
        version: row.version,
        origin: row.origin,
        continues: opening.continues,
        continuedOrigin: continued.origin,
        allowance: opening.allowance,
        carried: opening.carried,
        remaining: opening.remaining,
        shows: this.carried(opening.continues).slice().sort(showOrder).map(show => ({
          reference: reference(show),
          version: show.version,
          origin: show.origin,
          event: { begin: show.begin, end: show.end },
        })),
      };
    });
  }
}
