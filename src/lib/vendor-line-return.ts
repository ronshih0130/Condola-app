/** What a job page was opened with: the result of a visit to LINE. */
export type VendorLineReturn = "connected" | "refused" | "error";
export const vendorLineReturn = (value: unknown): VendorLineReturn | null =>
  value === "connected" || value === "refused" || value === "error" ? value : null;
