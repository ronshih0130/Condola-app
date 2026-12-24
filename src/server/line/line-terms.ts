import type { TermsChange } from "../../lib/shown-terms";
import { compareShownTerms, shownTerms } from "../shown-terms";
import { LineError } from "./login-token";

/** `unknown`: the page didn't say which texts it showed. `shown` is what its next click sends. */
export type LineTermsRefusal = { change: TermsChange | "unknown"; shown: string };
export class LineTermsError extends LineError {
 constructor(public terms: LineTermsRefusal) { super(409, "terms_changed"); }
}

/** What a page showed against what is served now, as in the web forms. Null: the same texts. */
export async function lineTermsRefusal(shown: unknown): Promise<LineTermsRefusal | null> {
 const result = await compareShownTerms(shown);
 return result === "unknown" ? { change: result, shown: await shownTerms() } : result;
}
/** Call it before an attempt, a code or LINE's answer is used. The page keeps everything but the tick. */
export async function requireShownTerms(shown: unknown): Promise<void> {
 const terms = await lineTermsRefusal(shown);
 if (terms) throw new LineTermsError(terms);
}
