/** PLT-81: what the server answers to the form for joining with a new account. The page keeps what was typed and shows it. */
export type JoinError =
  | "consent" | "mismatch" | "weak" | "required" | "email" | "account"
  /** Sending: the mail didn't go out, a limit is reached, or the last one is less than a minute old. */
  | "mail" | "hour" | "day" | "wait"
  | "expired" | "timeout" | "bound" | "seat" | "failed";
export type JoinAnswer = {
  /** After the right code. `exists`: the address has an account with a password. `line`: one that signs in with LINE.
   * `company`: one that can't join with this invitation, so the company has to help. Why isn't said.
   * `staff_account`: a colleague's account, which can't be a tenant or an owner too for now. `portal_account`: the other way round. */
  step: "form" | "code" | "exists" | "line" | "company" | "staff_account" | "portal_account";
  error?: JoinError;
  email?: string;
  state?: "code" | "code_wrong" | "code_expired" | "code_locked";
  /** Seconds until another mail may go out. Not a time: a phone's clock can be wrong. */
  wait?: number;
  blocked?: "hour" | "day" | null;
};
export const isJoinAnswer = (value: unknown): value is JoinAnswer => typeof value === "object" && value !== null && "step" in value;
