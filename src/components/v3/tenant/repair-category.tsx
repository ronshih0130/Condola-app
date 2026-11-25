"use client";

import React, { useState } from "react";
import { isRepairCategory, REPAIR_CATEGORIES, REPAIR_CATEGORY_LABEL, REPAIR_CATEGORY_TIPS, type RepairCategory } from "../../../lib/repair-category";

/** TEN-56-AC11: optional, clearable chips; advice never adds a submission gate. */
export function RepairCategoryField({ initial = "" }: { initial?: string }) {
  const [category, setCategory] = useState<RepairCategory | "">(isRepairCategory(initial) ? initial : "");
  const tip = category ? REPAIR_CATEGORY_TIPS[category] : null;
  return <div className="fg" data-testid="repair-category">
    <fieldset className="t-rp-category">
      <legend className="f">{REPAIR_CATEGORY_LABEL}</legend>
      <input type="hidden" name="repairCategory" value={category} />
      <div className="t-rp-pills">
        {REPAIR_CATEGORIES.map(value => <button key={value} type="button" className="t-rp-category-chip"
          aria-pressed={category === value} onClick={() => setCategory(category === value ? "" : value)}>{value}</button>)}
      </div>
      {tip ? <p className="t-rp-muted" role="note" aria-live="polite" data-testid="repair-category-tip">{tip}</p> : null}
    </fieldset>
  </div>;
}
