type Target = { scrollIntoView(options: { block: "start" }): void };

/** MGT-54-AC10: `#tenant-invite`, or one tenant's `#tenant-invite-<contact>`. Any other address leaves the page where it is. */
export function landOnInvite(doc: { getElementById(id: string): Target | null }, hash: string): boolean {
  const target = /^#tenant-invite(-[0-9a-f-]{36})?$/.test(hash) ? doc.getElementById(hash.slice(1)) : null;
  target?.scrollIntoView({ block: "start" });
  return !!target;
}
