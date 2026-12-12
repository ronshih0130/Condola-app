import { errorLogFields } from "./errors";

// Error names are mutable. Allow only known class labels, never arbitrary error
// names, messages, stacks, causes or request data.
const errorClasses = new Set([
  "Error", "TypeError", "RangeError", "SyntaxError", "ReferenceError", "URIError",
  "EvalError", "AggregateError", "DOMException", "AbortError", "NetworkError",
  "InvalidStateError", "NotSupportedError", "OperationError", "TimeoutError",
  "StampGenerationError", "FlowError",
]);

export function logStampFailure(
  event: "b065_stamp_font" | "b065_stamp_route" | "b065_vendor_pdf_font",
  stage: "fetch" | "length" | "hash" | "parse" | "fallback" | "generate" | "save",
  error: unknown,
  status?: number,
) {
  const cls = error instanceof Error && errorClasses.has(error.name) ? error.name : "UnknownError";
  console.error({
    event, stage, cls, ...(status === undefined ? {} : { status }),
    ...(event === "b065_stamp_route" ? errorLogFields(error) : {}),
  });
}
