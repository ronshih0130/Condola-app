// PLT-75 AC5. Presentation only. Authorization still comes from the invitation.
export function phoneOutsideLine(ua: string) {
 return /\b(?:iPhone|iPod|Android)\b/i.test(ua) && !/\bLine\//i.test(ua);
}
