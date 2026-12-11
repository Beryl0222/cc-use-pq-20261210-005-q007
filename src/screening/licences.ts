import type { Origin } from "../exchange/delivery.js";
import { contains, intersects } from "../rights/catalogue.js";
import { order } from "../rights/check.js";
import { reference, type Grant, type Hold, type Renew } from "../rights/filings.js";
import type { Registry } from "../rights/register.js";
import type { Request, Slot } from "./requests.js";

export interface CarryEvidence {
  prior: string;
  remaining: number;
  vouchers: { event: string; origin: Origin }[];
}

export interface GrantEvidence {
  holder: string;
  reference: string;
  version: number;
  allowance: number;
  used: number;
  origin: Origin;
  carry?: CarryEvidence;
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

interface UsableGrant {
  row: Grant | Renew;
  reference: string;
  carry?: CarryEvidence;
}

function key(film: string, edition: string, district: string, purpose: string) {
  return [film, edition, district, purpose].join("/");
}

function group(rows: readonly UsableGrant[]) {
  const result = new Map<string, UsableGrant[]>();
  for (const row of rows) {
    const location = key(row.row.film, row.row.edition, row.row.district, row.row.use);
    const current = result.get(location) ?? [];
    current.push(row);
    result.set(location, current);
  }
  return result;
}

function grantOrder(a: UsableGrant, b: UsableGrant) {
  return a.row.end - b.row.end || b.row.begin - b.row.begin || a.row.seats - b.row.seats ||
    order(a.reference, b.reference);
}

export class LicenceDesk {
  private readonly grants: Map<string, UsableGrant[]>;
  private readonly holds: Map<string, Hold[]>;
  private readonly usages = new Map<string, number>();

  constructor(registry: Registry) {
    const usable: UsableGrant[] = [
      ...registry.grants.map((row): UsableGrant => ({ row, reference: reference(row) })),
      ...registry.renewals.map((row): UsableGrant => {
        const carried = registry.carryOver.find(item => item.renewal === reference(row));
        return {
          row,
          reference: reference(row),
          ...(carried ? {
            carry: {
              prior: carried.prior!,
              remaining: carried.remaining,
              vouchers: carried.vouchers.map(voucher => ({ event: voucher.event, origin: voucher.origin })),
            },
          } : {}),
        };
      }),
    ];
    this.grants = group(usable);
    this.holds = new Map();
    for (const row of registry.holds) {
      const location = key(row.film, row.edition, row.district, row.use);
      const current = this.holds.get(location) ?? [];
      current.push(row);
      this.holds.set(location, current);
    }
  }

  private evidence(item: UsableGrant): GrantEvidence {
    const ref = item.reference;
    return {
      holder: item.row.origin.partner,
      reference: ref,
      version: item.row.version,
      allowance: item.row.allowance,
      used: this.usages.get(ref) ?? 0,
      origin: item.row.origin,
      ...(item.carry ? { carry: item.carry } : {}),
    };
  }

  private holder(rows: UsableGrant[], holder: string, slot: Slot, request: Request): HolderResult {
    const scoped = rows.filter(row => row.row.origin.partner === holder && row.row.track === request.track);
    const covering = scoped.filter(row => contains(row.row, slot));
    const seating = covering.filter(row => row.row.seats >= request.seats).sort(grantOrder);
    const viable = seating.map(row => this.evidence(row));
    const selected = viable.find(row => row.used < row.allowance);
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
      row.used >= row.allowance)) {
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
}
