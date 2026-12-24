type Env = Record<string, string | undefined>;

/**
 * PLT-55: what the database can't see, and what every transaction that writes says at its start: whether 2.0 is on, and
 * whether the Worker's three LINE switches are on. A message that is made while the switch is off, or by a transaction
 * that says nothing, is closed silently and never sent later. A setting that is missing or can't be read isn't a switch:
 * then this still says "on", and staff read that the message wasn't sent.
 * Only fixed words go into the SQL, never the value of a variable.
 */
export function lineSwitchOn(env: Env = process.env): boolean {
  return env.LINE_PLATFORM_ENABLED === "true" && env.B137_LINE_PUSH_ENABLED === "true" && env.LINE_LIVE_TRANSPORT === "true";
}

/** The two settings as columns of a SELECT, for this transaction only. */
export function transactionSettings(env: Env = process.env): string {
  return `set_config('app.b120_env_v2', '${env.BRAND_V2 === "true"}', true), set_config('app.line_switch', '${lineSwitchOn(env) ? "on" : "off"}', true)`;
}
