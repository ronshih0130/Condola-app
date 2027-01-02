# Legacy /o tenant phone access

## O_PHONE_CURRENT_OWNER (MGT-138, OWN-33)

- Given a login with multiple links to one property, when the owner reads
  `public.owner_lease_tenants`, only the caller's unarchived owner contacts
  in the property's organization count. Ownership starts on `effective_from`
  and ends before `effective_to`, using the organization's calendar date
  as in B-092. An open end date has no cutoff.
- Given no current link, the view returns no lease for that property. Given
  a current link denying phone access and an archived link allowing it, the
  lease remains visible with `tenant_phone = NULL` and `phone_visible = false`.
  Any current link for that caller granting access enables both fields.
  The page still applies the company's phone setting.
- Given an organization member, the existing inner join still requires a
  linked owner contact with an ownership end date after the organization's
  day or no end date. Membership grants the phone on every returned row.
  This branch still has no start or archive filter. The overdue invoice
  count keeps its own clock.

## First and last day (B-042b, OWN-33, MGT-176, MGT-200-AC7, MGT-236)

- Given an owner added at 00:30 or 07:59 Taipei on February 1, when the
  home and January close are read, the home is visible and January has no
  missing report for this link. At 08:01 the answers are unchanged. At
  16:30 Los Angeles on January 31 (PST), the start is still January 31.
- Given only an ownership link, the property policies admit the first
  company day, deny a future start and exclude the end day. Reading one's
  own link is separate from reading a home. Staff and tenants retain their
  independent permissions. Reports still check every property.
- Given two companies or a home in another zone, use the owning company's
  transaction day, including for new lease payees and settlement forecasts.
  Payees and renewal intents still include the end day. Settlement entries
  keep the existing owner fallback, top-up dates and saved allocations.
  Historical sends use their recorded instant in the company zone.
