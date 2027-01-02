/** What a message may give an ability. There is none for a person, a company, a lease, a bill, a state or an amount to be saved. */
export type Field = "day" | "last5" | "said_amount" | "month" | "item" | "symptom" | "started" | "slots";
export type Ability = {
  /** Never changed once it has been logged. */
  name: string;
  who: "tenant";
  fields: readonly Field[];
  /** Whether it ends in something being saved, always after the person pressed a card. */
  saves: boolean;
  /** For the model only: what the person says when they want this. Nobody else reads it. */
  tell: string;
};
/** The assistant's list. Each one runs through the app's own function; nothing here is a rule about rights or money. */
export const ABILITIES = [
  { name: "tenant.rent.state", who: "tenant", fields: ["month"], saves: false,
    tell: "The tenant wants to KNOW something about their own rent or bills: how much, until when, to which account, which months are paid, or whether money they sent has arrived. Also when they already paid and ask whether it arrived, or why it still shows as unpaid. One word like 帳單 is this too." },
  { name: "tenant.payment.report", who: "tenant", fields: ["day", "last5", "said_amount"], saves: true,
    tell: "The tenant TELLS that they themselves have already paid their rent or a bill that contains the rent, for example 我繳了, 轉了, 剛匯. Not a plan to pay later, not a question whether it arrived, not somebody else's payment, and not electricity, water, gas or management fee alone." },
  { name: "tenant.repair.report", who: "tenant", fields: ["item", "symptom", "started", "slots"], saves: true,
    tell: "Something in the tenant's home does not work or is damaged (rooms, doors, windows, lights, water, electricity, internet, furniture, appliances), or they say they want a repair. Not a car, a phone, an office, a shop or anything else outside the home, and not a repair that was already reported." },
  { name: "tenant.repair.state", who: "tenant", fields: [], saves: false,
    tell: "The tenant asks how far a repair they already reported is, or when somebody comes for it." },
  { name: "tenant.repair.time", who: "tenant", fields: ["slots"], saves: true,
    tell: "The tenant says when they are at home for the visit of a repair that was already reported, or wants to choose or change that time." },
  { name: "company.contact", who: "tenant", fields: [], saves: false,
    tell: "The message needs an answer or a decision from a person at the management company: asking to pay later or in parts, a wrong or missing payment, the deposit, the contract, moving out, a change of rent, a complaint, a permission, or they ask for a person." },
] as const satisfies readonly Ability[];
export type AbilityName = typeof ABILITIES[number]["name"];
