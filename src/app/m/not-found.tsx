import type { Metadata } from "next";
import { MissingPage, missingPageTitle } from "@/components/missing-page";

export const metadata: Metadata = {
  title: { absolute: missingPageTitle },
};

export default function ManagerNotFound() {
  return <MissingPage href="/m" />;
}
