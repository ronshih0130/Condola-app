// Spec-Change: MGT-178 — the room page host edits, reversed exactly once each before the older byte pins.
// With brand_v3 OFF neither edit runs: the import is inert and the branch is skipped, so today's page renders.
const branch = (kind: "room" | "whole_unit") =>
  `  if (v3) { const room = await mgt178RoomPage(session, "${kind}", id, query); if (room) return room; }\n`;
const importLine = "import { mgt178RoomPage } from \"@/components/v3/m/properties/room-host\";\n";
export const MGT178_HOST_EDITS: Record<string, readonly string[]> = {
  "src/app/m/units/room/[id]/page.tsx": [importLine, branch("room")],
  "src/app/m/units/whole/[id]/page.tsx": [importLine, branch("whole_unit")],
};
export function withoutMgt178HostEdits(file: string, text: string) {
  return (MGT178_HOST_EDITS[file] ?? []).reduce((out, added) => {
    if (out.split(added).length - 1 !== 1) throw new Error(`MGT-178 host edit must apply exactly once: ${file}`);
    return out.replace(added, "");
  }, text);
}
