-- Restore the cached property address line from existing structured fields.
-- Mirror src/property-address.ts:7-9 and src/server/portfolio.ts:607-611.
BEGIN;
SET LOCAL lock_timeout = '5s';
SET LOCAL statement_timeout = '60s';

DO $backfill$
DECLARE
  -- ECMAScript String.trim() whitespace (including NBSP, ideographic space
  -- and BOM), rather than PostgreSQL's default space-only btrim().
  whitespace CONSTANT text := U&'\0009\000A\000B\000C\000D\0020\00A0\1680\2000\2001\2002\2003\2004\2005\2006\2007\2008\2009\200A\2028\2029\202F\205F\3000\FEFF';
  updated_count bigint;
BEGIN
  -- Keep the normal audit and address-key synchronization triggers active,
  -- attributing the data repair as in 20261123170000_b001_s3_brand_flags.sql.
  PERFORM set_config('app.change_reason', 'property_address_display_backfill', true);

  WITH missing AS (
    SELECT id, country_code, address
      FROM public.properties
     WHERE coalesce(btrim(address_display, whitespace), '') = ''
     FOR UPDATE
  ), parts AS (
    SELECT id, btrim(country_code, whitespace) AS country,
           NULLIF(btrim(address->>'city', whitespace), '') AS city,
           NULLIF(btrim(address->>'district', whitespace), '') AS district,
           NULLIF(btrim(address->>'street', whitespace), '') AS street
      FROM missing
  ), formatted AS (
    SELECT id, CASE WHEN country = 'TW'
                    THEN concat(city, district, street)
                    ELSE concat_ws(', ', street, city, district)
               END AS display
      FROM parts
  )
  UPDATE public.properties AS p
     SET address_display = f.display
    FROM formatted AS f
   WHERE p.id = f.id
     AND coalesce(btrim(p.address_display, whitespace), '') = ''
     AND f.display <> '';

  GET DIAGNOSTICS updated_count = ROW_COUNT;
  RAISE NOTICE 'property_address_display_backfill: % rows updated', updated_count;
END
$backfill$;

COMMIT;
