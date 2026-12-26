/** `property_owners.can_view_tenant_phone` for a new link: what the company chose in 「讓屋主看到租客電話」 at that moment, off when nothing is
 * chosen (Ron 2026-12-26). A link that exists keeps its own value; the box on the property still changes one property.
 * `org`: the parameter that holds the company's id. */
export const ownerPhoneChoiceSql = (org: "$1") =>
  `coalesce((SELECT o.settings -> 'show_tenant_phone' = 'true'::jsonb FROM organizations o WHERE o.id = ${org}), false)`;
