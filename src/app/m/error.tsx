"use client";

import { useEffect } from "react";
import { PageError } from "@/components/page-error";
import { BUILD_SHA } from "@/build-info";
import { attemptChunkReload } from "@/lib/chunk-reload";

export default function ManagerError({ error, reset }: { error: Error & { digest?: string }; reset: () => void }) {
  useEffect(() => {
    attemptChunkReload(error, {
      buildId: BUILD_SHA,
      storage: window.sessionStorage,
      reload: () => window.location.reload(),
    });
  }, [error]);

  return <PageError reset={reset} />;
}
