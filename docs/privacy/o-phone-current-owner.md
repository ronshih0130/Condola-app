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
  linked owner contact with an ownership end date after database `current_date`
  or no end date. Membership grants the phone on every returned row.
