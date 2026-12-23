import React from "react";
import type { Locale } from "../../../../i18n";
import { mgt226Copy } from "../../../../i18n/lanes/brand-v3-mgt226";

/** MGT-226-AC4, AC5: the question 「是同一筆，還是另一筆」 in words. `note` quotes the sentence that the tenant will read. Apart from
 * recordedTexts, so that the panel in the browser doesn't load every language's dictionary. */
export type RecordedTexts = { shown: string; ask: string; report: string; recorded: { id: string; text: string; /** String 10 (AC11). */ matched?: string }[]; note: string };

export function RecordedRows({ texts, locale }: { texts: RecordedTexts; locale: Locale }) {
  const c = mgt226Copy(locale);
  return <dl className="v3-ops-kv" data-testid="recorded-rows">
    <dt>{c.report}</dt><dd>{texts.report}</dd>
    {texts.recorded.map(row => <React.Fragment key={row.id}><dt>{c.recorded}</dt><dd>{row.text}{row.matched && <p data-testid="recorded-matched">{row.matched}</p>}</dd></React.Fragment>)}
  </dl>;
}
