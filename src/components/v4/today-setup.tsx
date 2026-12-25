import type { ReactNode } from "react";
import Link from "@/components/link";
import { makeT, type Locale } from "@/i18n";
import { setupCopy } from "@/i18n/lanes/brand-v3-setup";
import { EMPTY_ACTIONS, emptyActionAllowed, resolveEmptyCta } from "@/lib/empty-cta";
import type { SetupProgress } from "@/server/onboarding-progress";
import type { Session } from "@/server/types";

/** What 今天 shows of setting up a company. `old`: no list of steps and no unit, which has an empty page of its own in 3.0. */
export function setupStage(setup: SetupProgress | undefined, role: Session["role"]): "none" | "running" | "done" | "old" {
  if (!setup || (role !== "admin" && role !== "manager")) return "none";
  if (!setup.checklistOn || !setup.checklist) return setup.hasUnits ? "none" : "old";
  if (!setup.checklist.completedAt) return setup.v3 ? "running" : "old";
  return setup.hasUnits ? "done" : "old";
}

/** The next step and its button, as 3.0 resolves them: only steps and links this person has a right to. */
export function setupNext(setup: SetupProgress) {
  const step = (setup.checklist?.steps.find(item => !item.done)?.index ?? 4) as SetupProgress["step"], shown = { ...setup, step }, can = (key: SetupProgress["permissions"][number]) => setup.permissions.includes(key);
  const start = step === 0 && emptyActionAllowed(EMPTY_ACTIONS.property, shown, can);
  return { step, start, sample: start && emptyActionAllowed(EMPTY_ACTIONS.sample, shown, can), action: step > 0 && step < 4 ? resolveEmptyCta({ page: "DASH", setup: shown, can }).primary : null };
}

const Tick = () => <svg viewBox="0 0 24 24" width="16" height="16" fill="none" stroke="currentColor" strokeWidth="2.2" strokeLinecap="round" strokeLinejoin="round"><path d="M5 12.5l4.5 4.5L19 7.5" /></svg>;

/** The sign that a folded line opens; the browser's own one is gone, because the line is a flex row. */
export const FoldMark = () => <svg viewBox="0 0 24 24" width="18" height="18" fill="none" stroke="currentColor" strokeWidth="1.8" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true"><path d="M9 6l6 6-6 6" /></svg>;

/** The steps under each other: alone on the page, and in the folded 「設定完成」. */
function StepList({ setup, step, locale }: { setup: SetupProgress; step: number; locale: Locale }) {
  const t = makeT(locale);
  return <ol className="b4-setup" role="list">{setup.checklist!.steps.map((item, n) => <li key={item.id} className={item.done ? "dn" : item.index === step ? "nw" : undefined} aria-current={!item.done && item.index === step ? "step" : undefined}>
    <span className="b4-setup-no" aria-hidden="true">{item.done ? <Tick /> : n + 1}</span><span>{t(item.key)}{item.index === 3 && step === 3 ? <><br /><span className="b4-m">{t("es_setup_wait")}</span></> : null}</span></li>)}</ol>;
}

/** hub wave6 `f-0` to `f-3`, `f-work`. `strip`: with other work on the page the steps are one line, so that today's first row stays in sight on a phone. */
export function SetupV4({ setup, locale, strip }: { setup: SetupProgress; locale: Locale; strip: boolean }) {
  const t = makeT(locale), copy = setupCopy[locale], list = setup.checklist!, { step, start, sample, action } = setupNext(setup);
  if (!list.steps.length) return null;
  let button: ReactNode = action ? <div className="b4-setup-go"><Link className="b4-btn pri" href={action.href}>{t(action.key)}</Link></div> : null;
  // MGT-54-AC9: a computer imports many at once, a phone adds one property. Both are here; the width shows one.
  if (start) button = <>
    <div className="b4-setup-go b4-setup-wide" data-testid="setup-start-wide"><Link className="b4-btn pri" href={EMPTY_ACTIONS.import.href}>{copy.importAll}</Link><Link className="b4-lk" href={EMPTY_ACTIONS.property.href}>{t(EMPTY_ACTIONS.manual.key)}</Link>
      {sample ? <Link className="b4-lk" href={EMPTY_ACTIONS.sample.href}>{t(EMPTY_ACTIONS.sample.key)}</Link> : null}</div>
    <div className="b4-setup-go b4-setup-phone" data-testid="setup-start-phone"><Link className="b4-btn pri" href={EMPTY_ACTIONS.property.href}>{t(EMPTY_ACTIONS.property.key)}</Link>
      {copy.phoneImport ? <p className="b4-m">{copy.phoneImport}</p> : null}</div></>;
  return <section data-testid="live-onboarding"><h2 className="b4-h2">{t("es_setup_title")} <span className="b4-m">{list.completed}／{list.total}</span></h2>
    {strip ? <><ol className="b4-steps" role="list">{list.steps.map(item => <li key={item.id} className={item.done ? "dn" : item.index === step ? "nw" : undefined} aria-current={!item.done && item.index === step ? "step" : undefined}>{t(item.key)}</li>)}</ol>
      {step === 3 ? <p className="b4-m b4-setup-wait">{t("es_setup_wait")}</p> : null}</> : <StepList setup={setup} step={step} locale={locale} />}
    {button}</section>;
}

/** `f-4`: finished. The last thing on the page, folded. */
export function SetupDoneV4({ setup, locale }: { setup: SetupProgress; locale: Locale }) {
  const t = makeT(locale);
  return <details className="b4-fold b4-setup-done" data-testid="live-onboarding"><summary><span><b>{t("es_setup_done")}</b><br /><span className="b4-m">{t("es_setup_collapsed")}</span></span><FoldMark /></summary>
    <StepList setup={setup} step={4} locale={locale} /></details>;
}
