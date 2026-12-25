type Option = { propertyId: string; ownerId: string; property: string; owner: string; currency: string; minorUnit: number; archiveState: "active" | "archived"; periods: { from: string; to: string | null }[] };
export type TransferOwner<T extends Option = Option> = { key: string; owner: string; currency: string; properties: T[] };

/** 屋主轉帳紀錄: one choice per owner and currency. Reports add up all transfers to an owner, whichever property a record names. */
export function transferOwners<T extends Option>(options: T[]): TransferOwner<T>[] {
  const owners = new Map<string, TransferOwner<T>>();
  for (const option of options) {
    const key = `${option.ownerId}:${option.currency}`, found = owners.get(key);
    if (found) found.properties.push(option);
    else owners.set(key, { key, owner: option.owner, currency: option.currency, properties: [option] });
  }
  return [...owners.values()].sort((a, b) => a.owner.localeCompare(b.owner, "zh-TW") || a.key.localeCompare(b.key));
}

/** The property a record names: one that the owner had on that day, if possible one that isn't archived. None: undefined, and the save says so. */
export function transferProperty<T extends Option>(owner: TransferOwner<T> | undefined, day: string): T | undefined {
  const had = owner?.properties.filter(option => option.periods.some(period => period.from <= day && (!period.to || day <= period.to)));
  return had?.find(option => option.archiveState === "active") ?? had?.[0];
}
