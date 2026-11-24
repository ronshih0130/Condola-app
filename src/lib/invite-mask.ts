// B-005 S2 (MGT-160-AC1, AC2): the 「寄到」 value on the 3.0 invite card. Pure; never imports the SMS module.
// Email as drawn (c***@gmail.com); a Taiwan mobile as drawn (09**-***-678); any other number shows its last 3 digits.

export function maskInviteEmail(email: string): string {
  const value = email.trim();
  const at = value.lastIndexOf("@");
  if (at < 1 || at === value.length - 1) return "";
  return `${value[0]}***@${value.slice(at + 1)}`;
}

export function maskInvitePhone(e164: string): string {
  const digits = e164.trim().replace(/[^\d+]/g, "");
  const tw = /^\+8869(\d{8})$/.exec(digits);
  if (tw) return `09**-***-${tw[1].slice(-3)}`;
  const tail = digits.replace(/\D/g, "").slice(-3);
  return tail.length === 3 ? `•••${tail}` : "";
}

/** 「邀請時間」: MM/DD HH:mm in Asia/Taipei, as drawn (11/20 10:12). */
export function inviteSentAt(date: Date): string {
  const parts = new Intl.DateTimeFormat("en-CA", {
    timeZone: "Asia/Taipei", month: "2-digit", day: "2-digit", hour: "2-digit", minute: "2-digit", hourCycle: "h23",
  }).formatToParts(date);
  const get = (type: string) => parts.find((part) => part.type === type)?.value ?? "";
  return `${get("month")}/${get("day")} ${get("hour")}:${get("minute")}`;
}
