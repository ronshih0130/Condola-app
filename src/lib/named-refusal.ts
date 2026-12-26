/**
 * A refusal that is clearly ours, "errors.<name>": it is given before anything is saved, or everything is rolled back with it.
 * Every other answer says nothing about whether the save is there. So does errors.generic: it is also the answer when the database's reply to COMMIT got lost, after the save.
 */
export const namedRefusal = (error: unknown): error is string => typeof error === "string" && /^errors\.(?!generic$)/.test(error);
