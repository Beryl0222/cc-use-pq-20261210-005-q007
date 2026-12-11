import type { Delivery, Origin, Source } from "../exchange/delivery.js";
import { distinct,order } from "./check.js";
import { findEdition,type Policy } from "./catalogue.js";
import { filing,reference,scope,type Confirm,type Filing,type Grant,type Hold,type Renew } from "./filings.js";
interface Reported {
  file:string; partner:string|null; delivery:string|null; received:number|null;
  start:number;end:number;sha:string;
  status:"received"|"repeat"|"competing"|"unclosed"|"unknown_partner";
  faults:Delivery["faults"];
}

function receive(policy:Policy,files:Source[],cutoff:number) {
  distinct(files.map(row=>row.label),"source label");
  const known=new Set(policy.partners);
  const all:Reported[]=[];
  const grouped=new Map<string,{note:Reported;delivery:Delivery}[]>();
  const sorted=files.slice().sort((a,b)=>order(a.label,b.label));
  for (const file of sorted) for (const delivery of file.deliveries) {
    const h=delivery.header;
    if (h&&h.received>cutoff) continue;
    const note:Reported={file:file.label,partner:h?.partner??null,delivery:h?.id??null,received:h?.received??null,
      start:delivery.start,end:delivery.end,sha:delivery.sha,status:"unclosed",faults:delivery.faults};
    all.push(note);
    if (!h||!delivery.valid) continue;
    if (!known.has(h.partner)) {
      note.status="unknown_partner";
      continue;
    }
    const key=h.partner+"/"+h.id;
    const found=grouped.get(key)??[];
    found.push({note,delivery});
    grouped.set(key,found);
  }
  const valid:Delivery[]=[];
  for (const next of grouped.values()) {
    if (next.some(row=>row.delivery.sha!==next[0].delivery.sha)) {
      for (const row of next) row.note.status="competing";
      continue;
    }
    const [first,...rest]=next;
    first.note.status="received";
    valid.push(first.delivery);
    for (const row of rest) row.note.status="repeat";
  }
  return {all,valid,loose:sorted.flatMap(row=>row.faults.length?[{file:row.label,faults:row.faults}]:[])};
}

export interface Disposition {
  ref:string|null;
  received:number;
  origin:Origin;
  prior?:Origin;
  outcome:string;
  detail?:string;
}

function validate(policy:Policy,value:Exclude<Filing,{kind:"cancel"}>):void {
  const material=findEdition(policy,value.film,value.edition);
  if (!material || !material.film.holders.includes(value.origin.partner)) {
    throw new Error("partner cannot file for this edition");
  }
  const areas=new Set(policy.rooms.map(room=>room.district));
  if (!areas.has(value.district)) throw new Error("district is unregistered");
  if (value.kind==="renew"&&!material.edition.tracks.includes(value.track)) throw new Error("edition has no such track");
  if (value.kind==="grant"&&!material.edition.tracks.includes(value.track)) throw new Error("edition has no such track");
  if (value.kind==="confirm"&&!material.edition.tracks.includes(value.track)) throw new Error("edition has no such track");
}

function qualified(policy:Policy,deliveries:Delivery[]) {
  const decisions:Disposition[]=[];
  const rows:Filing[]=[];
  for (const delivery of deliveries) for (const row of delivery.entries) {
    const minute=delivery.header!.received;
    let value:Filing|null=null;
    try {
      value=filing(row,minute);
      if (value.kind!=="cancel") validate(policy,value);
      rows.push(value);
    } catch(e) {
      if (!(e instanceof Error)) throw e;
      decisions.push({ref:value?reference(value):null,received:minute,origin:row.origin,outcome:"refused",detail:e.message});
    }
  }
  rows.sort((a,b)=>a.received-b.received||a.version-b.version||order(reference(a),reference(b))||
    order(a.origin.file,b.origin.file)||a.origin.start-b.origin.start);
  return {rows,decisions};
}

interface Position {
  last:Filing;
  live:Grant|Hold|null;
  originalScope:string;
}

function attempt(row:Filing) {
  return [reference(row),row.received,row.version].join("/");
}

function contests(entries:Filing[]) {
  const result=new Map<string,Set<string>>();
  for (const row of entries) {
    const key=attempt(row);
    const values=result.get(key)??new Set();
    values.add(row.origin.sha);
    result.set(key,values);
  }
  return result;
}

interface EventPosition {
  last:Confirm;
  live:boolean;
}

interface RenewPosition {
  last:Renew;
}

interface CarryVoucher {
  event:string;
  reference:string;
  received:number;
  origin:Origin;
}

export interface CarryOver {
  renewal:string;
  received:number;
  origin:Origin;
  prior:string|null;
  remaining:number;
  allowance:number;
  vouchers:CarryVoucher[];
}

export function replay(policy:Policy,files:Source[],cutoff:number) {
  const received=receive(policy,files,cutoff);
  const {rows,decisions}=qualified(policy,received.valid);
  const races=contests(rows);
  const state=new Map<string,Position>();
  const events=new Map<string,EventPosition>();
  const renewals=new Map<string,RenewPosition>();
  const liveGrants=new Map<string,Grant>();
  const carryVouchers=new Map<string,CarryVoucher[]>();
  const renewOutcomes:Disposition[]=[];

  const grantRef=(partner:string,key:string)=>[partner,"grant",key].join("/");

  for (const row of rows) {
    const ref=reference(row);

    if (row.kind==="confirm") {
      const before=events.get(row.event);
      if (before?.live) {
        renewOutcomes.push({ref,received:row.received,origin:row.origin,prior:before.last.origin,outcome:"duplicate_event"});
        continue;
      }
      const target=liveGrants.get(grantRef(row.origin.partner,row.grant));
      if (!target) {
        renewOutcomes.push({ref,received:row.received,origin:row.origin,outcome:"refused",detail:"redeemed grant is not in force"});
        continue;
      }
      if (target.track!==row.track||target.film!==row.film||target.edition!==row.edition||
          target.district!==row.district||target.use!==row.use) {
        renewOutcomes.push({ref,received:row.received,origin:row.origin,outcome:"refused",detail:"confirmation scope disagrees with grant"});
        continue;
      }
      const grantReference=grantRef(row.origin.partner,row.grant);
      events.set(row.event,{last:row,live:true});
      carryVouchers.set(grantReference,[...(carryVouchers.get(grantReference)??[]),
        {event:row.event,reference:grantReference,received:row.received,origin:row.origin}]);
      renewOutcomes.push({ref,received:row.received,origin:row.origin,outcome:"confirmed"});
      continue;
    }

    if (row.kind==="renew") {
      const before=renewals.get(ref);
      if (before) {
        renewOutcomes.push({ref,received:row.received,origin:row.origin,prior:before.last.origin,outcome:"duplicate_renewal"});
        continue;
      }
      if (row.prior) {
        const previous=state.get(grantRef(row.origin.partner,row.prior));
        const target=previous?.live;
        if (!target||target.kind!=="grant") {
          renewOutcomes.push({ref,received:row.received,origin:row.origin,outcome:"refused",detail:"continued grant is not in force"});
          continue;
        }
        if (scope(target)!==scope(row)) {
          renewOutcomes.push({ref,received:row.received,origin:row.origin,outcome:"refused",detail:"renewal scope disagrees with grant"});
          continue;
        }
        const held=carryVouchers.get(grantRef(row.origin.partner,row.prior))?.length??0;
        if (target.allowance-held<row.allowance) {
          renewOutcomes.push({ref,received:row.received,origin:row.origin,outcome:"refused",detail:"renewal allowance exceeds carried balance"});
          continue;
        }
      }
      renewals.set(ref,{last:row});
      renewOutcomes.push({ref,received:row.received,origin:row.origin,
        ...(row.prior?{prior:state.get(grantRef(row.origin.partner,row.prior))!.last.origin}:{}),
        outcome:row.prior?"renewed":"licensed"});
      continue;
    }

    if (row.kind==="cancel"&&row.target==="confirm") {
      const before=events.get(row.key);
      if (!before||!before.live) {
        renewOutcomes.push({ref,received:row.received,origin:row.origin,outcome:"missing_target"});
        continue;
      }
      const grantReference=grantRef(before.last.origin.partner,before.last.grant);
      const vouchers=carryVouchers.get(grantReference);
      const kept=(vouchers??[]).filter(voucher=>voucher.event!==row.key);
      carryVouchers.set(grantReference,kept);
      before.live=false;
      renewOutcomes.push({ref,received:row.received,origin:row.origin,prior:before.last.origin,outcome:"withdrawn"});
      continue;
    }

    const before=state.get(ref);
    const detail={ref,received:row.received,origin:row.origin,...(before?{prior:before.last.origin}:{})};
    let outcome:string;
    if (races.get(attempt(row))!.size>1) outcome="conflict";
    else if (before && row.version<=before.last.version) {
      outcome=row.version===before.last.version&&row.origin.sha===before.last.origin.sha?"duplicate":"stale";
    } else if (row.version!==(before?.last.version??0)+1) outcome="gap";
    else if (row.kind==="cancel" && !before?.live) outcome="missing_target";
    else if (row.kind!=="cancel" && before && before.originalScope!==scope(row as Grant|Hold)) outcome="changed_scope";
    else {
      outcome=row.kind==="cancel"?"cancelled":before?"revised":"applied";
      const live=row.kind==="cancel"?null:row as Grant|Hold;
      state.set(ref,{last:row,live,
        originalScope:before?.originalScope??scope(row as Grant|Hold)});
      if (row.kind==="grant") liveGrants.set(ref,row);
      if (row.kind==="cancel") liveGrants.delete(ref);
    }
    decisions.push({...detail,outcome});
  }
  decisions.push(...renewOutcomes);
  decisions.sort((a,b)=>a.received-b.received||order(a.origin.file,b.origin.file)||a.origin.start-b.origin.start);

  const current=[...state.values()].flatMap(row=>row.live?[row.live]:[]);
  const grants=current.filter((row):row is Grant=>row.kind==="grant");
  const holds=current.filter((row):row is Hold=>row.kind==="hold");

  const carry:CarryOver[]=[];
  const issued:Renew[]=[];
  for (const position of renewals.values()) {
    const row=position.last;
    const ref=reference(row);
    if (row.prior) {
      const target=state.get(grantRef(row.origin.partner,row.prior));
      const live=target?.live;
      if (!live||live.kind!=="grant") continue;
      const held=carryVouchers.get(grantRef(row.origin.partner,row.prior))?.length??0;
      const remaining=live.allowance-held;
      const renewed:Renew={...row,allowance:Math.min(row.allowance,remaining)};
      issued.push(renewed);
      carry.push({renewal:ref,received:row.received,origin:row.origin,prior:grantRef(row.origin.partner,row.prior),
        remaining,allowance:renewed.allowance,
        vouchers:carryVouchers.get(grantRef(row.origin.partner,row.prior))??[]});
    } else {
      issued.push(row);
    }
  }

  const confirmations=[...events.values()].map(position=>({
    event:position.last.event,
    reference:grantRef(position.last.origin.partner,position.last.grant),
    received:position.last.received,
    live:position.live,
    origin:position.last.origin,
  })).sort((a,b)=>order(a.event,b.event));

  return {sources:received.all,loose:received.loose,decisions,
    grants,holds,renewals:issued,confirmations,carryOver:carry};
}

export type Registry=ReturnType<typeof replay>;
