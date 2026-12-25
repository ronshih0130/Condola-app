/** What decides where an expense counts and how much it is. A note or a vendor isn't part of it. */
export type ExpenseFigures = { propertyId: string; unitId: string | null; category: string; amount: number | undefined; day: string };

/** These figures in one text: the edit form sends the one it was opened with, and saving compares it with what is stored. */
export const expenseFigures = ({ propertyId, unitId, category, amount, day }: ExpenseFigures) => [propertyId, unitId ?? "", category, amount, day.slice(0, 10)].join("|");
