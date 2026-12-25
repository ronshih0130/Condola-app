import type { ReactNode } from "react";
import type { Locale } from "@/i18n";
import type { VendorTokenBrand } from "@/server/vendor-token-brand";
import { vendorTenantPhone } from "@/server/b098-vendor-phone";
import type { VendorCaseDrawing } from "../v3/vendor/vendor-case";
import { VendorJobV4 } from "./vendor-job";

/** The 4.0 drawing of the admitted job. The tenant's number comes from the reader the time page uses: it answers only an accepted,
 * open job, and it is read here because in 4.0 the call button also stands on the job once a time was sent. */
export async function vendorJobDrawV4({ locale, token, brand, place, open, line, lineDone }: {
  locale: Locale; token: string; brand: VendorTokenBrand; place: string; open: boolean; line: ReactNode; lineDone: ReactNode;
}): Promise<(view: VendorCaseDrawing) => ReactNode> {
  const phone = open ? await vendorTenantPhone(token).catch(() => null) : null;
  return function drawVendorJobV4(view) {
    return <VendorJobV4 view={view} locale={locale} token={token} company={brand.company} property={brand.property} place={place} phone={phone?.phone ?? null}
      line={line} lineDone={lineDone} />;
  };
}
