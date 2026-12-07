export type InviteScreen = "panel" | "qr" | "print" | "rotate" | "tenants" | "remove" | "lease";
export type InviteOptions = { bindingId?: string; leaseId?: string; notice?: "rotated" | "removed" | "saved" };
export const staffInvitePath = (unitId: string) => `/m/units/${encodeURIComponent(unitId)}/invite`;
export const staffInviteApiPath = (unitId: string) => `/api/m/units/${encodeURIComponent(unitId)}/staff-invite`;
/** B-102 INV-ROOM: a room's own invite (brand_v3 only). The screens are the unit invite's screens. */
export const staffRoomInvitePath = (roomId: string) => `/m/rooms/${encodeURIComponent(roomId)}/invite`;
export const staffRoomInviteApiPath = (roomId: string) => `/api/m/rooms/${encodeURIComponent(roomId)}/staff-invite`;
export const inviteDate = (value: string) => {
  const date = new Date(value);
  return `${String(date.getUTCMonth() + 1).padStart(2, "0")}/${String(date.getUTCDate()).padStart(2, "0")}`;
};
export const staffInviteHeaders: Record<string, string> = {
  "Referrer-Policy": "no-referrer", "Cache-Control": "no-store",
  "Content-Security-Policy": "default-src 'none'; script-src 'self'; frame-ancestors 'none'",
  "X-Content-Type-Options": "nosniff",
};

/** MGT-171: carry a room-scoped entry into the wizard. */
export function leaseWizardPath(roomId?: string) {
  return roomId ? `/m/leases/new?roomId=${encodeURIComponent(roomId)}` : "/m/leases/new";
}
