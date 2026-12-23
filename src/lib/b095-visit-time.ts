import type { SlotKind } from "../server/b095-vendor-visit";

const DAY = 86400_000;
const HM = /^([01]\d|2[0-3]):([0-5]\d)$/;
const YMD = /^(\d{4})-(\d{2})-(\d{2})$/;
function dateMillis(value: string) {
  const m = YMD.exec(value);
  if (!m) return null;
  const ms = Date.UTC(Number(m[1]), Number(m[2]) - 1, Number(m[3]));
  return new Date(ms).toISOString().slice(0,10) === value ? ms : null;
}
function parts(instant: Date, timezone: string) {
  const f = new Intl.DateTimeFormat("en-CA", {
    timeZone: timezone, year:"numeric", month:"2-digit",day:"2-digit", hour:"2-digit",minute:"2-digit",hourCycle:"h23",
  });
  const entries = Object.fromEntries(f.formatToParts(instant).map(p => [p.type,p.value]));
  return { day:`${entries.year}-${entries.month}-${entries.day}`, time:`${entries.hour}:${entries.minute}` };
}

/** The approved seven property-local dates, with no browser-local date math. `standing`: the day of a visit that is ahead, also
 * when it is later than these seven. */
export function visitDays(now: Date, timezone: string, slots: readonly SlotKind[], mode: "propose" | "phone" = "propose", standing?: string | null) {
  try {
    const today = dateMillis(parts(now,timezone).day), later = standing ? dateMillis(standing) : null;
    if (today === null) return [];
    const offsets = [0,1,2,3,4,5,6];
    if (later !== null && later - today >= 7*DAY) offsets.push((later - today)/DAY);
    return offsets.map(i=>{
      const date = new Date(today + i*DAY);
      const day = date.toISOString().slice(0,10);
      const weekday = date.getUTCDay();
      const buttons = visitButtons(day, slots);
      const times = mode === "phone" || i > 0 ? buttons : buttons.filter(time =>
        isFutureVisit(visitInstant(day, time, timezone), now.getTime()));
      return { day, weekday, times };
    });
  } catch { return []; }
}

export function isFutureVisit(start: string | null, now: number) {
  return start !== null && Date.parse(start) > now;
}

/** Unfiltered slot template. Proposal controls use visitDays' filtered times. */
export function visitButtons(day: string, slots: readonly SlotKind[]) {
  const ms=dateMillis(day);
  if(ms===null)return [];
  const weekday=new Date(ms).getUTCDay();
  if(weekday===0||weekday===6) return slots.includes("weekend")?["10:00","14:00","16:00"]:[];
  return [...(slots.includes("weekday_day")?["10:00","14:00","16:00"]:[]),
    ...(slots.includes("weekday_evening")?["18:30","19:30"]:[])];
}

/** Approved R8 slot ranges. Use half-open intervals so 18:00 belongs to
 * weekday evening, not both, and 21:00 is the end rather than a later slot. */
export function insideVisitSlot(day: string, time: string, slots: readonly SlotKind[]) {
  const ms=dateMillis(day), m=HM.exec(time);
  if(ms===null||!m)return false;
  const minutes=Number(m[1])*60+Number(m[2]), weekday=new Date(ms).getUTCDay();
  return weekday===0||weekday===6 ? slots.includes("weekend")&&minutes>=540&&minutes<1260
    : (slots.includes("weekday_day")&&minutes>=540&&minutes<1080)
      || (slots.includes("weekday_evening")&&minutes>=1080&&minutes<1260);
}

/** Resolve the chosen property-local minute to a unique instant. A DST gap or
 * repeated minute is ambiguous; never silently select a different visit time. */
export function visitInstant(day: string, time: string, timezone: string): string | null {
  const ms=dateMillis(day), m=HM.exec(time);
  if(ms===null||!m)return null;
  const nominal=ms+Number(m[1])*3600_000+Number(m[2])*60_000;
  try {
    const offsets=new Set<number>();
    // A wide window captures the offsets on either side of a clock transition.
    for(const hours of [-36,-24,-12,0,12,24,36]){
      const candidate=nominal+hours*3600_000;
      const p=parts(new Date(candidate),timezone), d=dateMillis(p.day), t=HM.exec(p.time);
      if(d===null||!t)continue;
      offsets.add(d+Number(t[1])*3600_000+Number(t[2])*60_000-candidate);
    }
    const matches=[...offsets].map(offset=>nominal-offset).filter(value=>{
      const p=parts(new Date(value),timezone);
      return p.day===day&&p.time===time;
    });
    return matches.length===1?new Date(matches[0]).toISOString():null;
  }catch{return null;}
}

export function visitDisplay(start: string|null,timezone:string) {
  if(!start)return null;
  try {
    const p=parts(new Date(start),timezone);
    return `${Number(p.day.slice(5,7))}/${Number(p.day.slice(8,10))} ${p.time}`;
  }catch{return null;}
}

/** Exact current property-local selection for the prefilled phone dialog. */
export function visitSelection(start:string|null|undefined,timezone:string){
 if(!start)return null;
 try{return parts(new Date(start),timezone);}catch{return null;}
}
