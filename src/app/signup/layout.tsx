import { SignupBrandV4Provider } from "@/components/v3/signup/signup-shell";
import { brandV4PublicEnabled } from "@/server/brand-v4";

export const dynamic = "force-dynamic";

/** Brand 4.0 step 0: hands BRAND_V4_PUBLIC (default OFF) to the sign-up shell. No reads and no markup of its own. */
export default function SignupLayout({ children }: { children: React.ReactNode }) {
  return <SignupBrandV4Provider on={brandV4PublicEnabled()}>{children}</SignupBrandV4Provider>;
}
