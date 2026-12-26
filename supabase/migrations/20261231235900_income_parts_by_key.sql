-- MGT-157: 收支報表 joins its thousands of payments and bill lines without nested loops (b3-income-report.ts). A setting of the
-- statement also reaches the functions it calls. This one looks up the few rows of ONE bill, so it keeps the look-up by key.
ALTER FUNCTION app.b011_income_parts(uuid,uuid) SET enable_nestloop = on;
