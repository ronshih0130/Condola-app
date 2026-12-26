import type { BigFeeRule } from "../owner-net-ledger-rules";

// MGT-59-AC4. Hand-worked amounts in minor units for both implementations.
export const percent = { kind: "percent", percent_bp: 750, hybrid_mode: null, fixed_amount_minor: null, minimum_minor: null };
const twd = { ...percent, rounding: 100 };
const minimum = { ...twd, kind: "hybrid", hybrid_mode: "percent_with_minimum" };
const greater = { ...minimum, hybrid_mode: "greater_of" };
const plus = { ...minimum, hybrid_mode: "fixed_plus_percent" };

export const feeCases: [string, BigFeeRule, string, string][] = [
  ["TWD 12,500 at 7.5%", twd, "1250000", "93800"],
  ["TWD 12,498.67 at 7.5%", twd, "1249867", "93700"],
  ["937.49925 must not round to cents first", twd, "1249999", "93700"],
  ["USD 12,500", { ...percent, rounding: 1 }, "1250000", "93750"],
  ["USD half cent", { ...percent, rounding: 1 }, "1250020", "93752"],
  ["ten minor units per displayed unit", { ...percent, rounding: 10 }, "1250060", "93750"],
  ["fixed 1,500", { ...twd, kind: "fixed", fixed_amount_minor: "150000" }, "1250000", "150000"],
  ["fixed with cents", { ...twd, kind: "fixed", fixed_amount_minor: "150035" }, "1250000", "150035"],
  ["minimum wins before rounding", { ...minimum, minimum_minor: "93760" }, "1250000", "93760"],
  ["minimum ties", { ...minimum, minimum_minor: "93750" }, "1250000", "93750"],
  ["percentage beats minimum", { ...minimum, minimum_minor: "90000" }, "1250000", "93800"],
  ["greater of, fixed wins", { ...greater, fixed_amount_minor: "93760" }, "1250000", "93760"],
  ["greater of, percentage wins", { ...greater, fixed_amount_minor: "93749" }, "1250000", "93800"],
  ["fixed plus percent", { ...plus, fixed_amount_minor: "150000" }, "1250000", "243800"],
  ["combine before rounding 0.15 + 937.40025", { ...plus, fixed_amount_minor: "15" }, "1249867", "93800"],
  ["zero rent", twd, "0", "0"],
  ["large rent just below half", { ...twd, percent_bp: 1 }, "9000000000000499999", "900000000000000"],
  // Rent is never below 0 in a report. Both implementations still round the same way, towards the lower number after adding half.
  ["negative rent", twd, "-1250000", "-93700"],
  ["negative rent, old terms", percent, "-750000", "-56250"],
  ["legacy percent", percent, "1250000", "93750"],
  ["legacy half cent", percent, "1250020", "93752"],
  ["legacy fixed", { ...percent, kind: "fixed", fixed_amount_minor: "150035" }, "1250000", "150035"],
  ["legacy minimum", { ...percent, kind: "hybrid", hybrid_mode: "percent_with_minimum", minimum_minor: "93760" }, "1250000", "93760"],
  ["legacy greater of", { ...percent, kind: "hybrid", hybrid_mode: "greater_of", fixed_amount_minor: "90000" }, "1250000", "93750"],
  ["legacy sum", { ...percent, kind: "hybrid", hybrid_mode: "fixed_plus_percent", fixed_amount_minor: "15" }, "1249867", "93755"],
];
