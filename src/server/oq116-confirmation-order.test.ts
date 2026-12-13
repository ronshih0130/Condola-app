import assert from "node:assert/strict";
import { readdirSync, readFileSync } from "node:fs";
import test from "node:test";

// OQ-116 (hub 20-build/OPEN-QUESTIONS.md): inspect the effective migration,
// rather than probing payment state through an unauthorized actor.
test("OQ-116 confirmation authorizes the actor before validating the transition", () => {
  const migrations = new URL("../../supabase/migrations/", import.meta.url);
  const definitions = readdirSync(migrations).filter(name => name.endsWith(".sql")).sort()
    .flatMap(name => [...readFileSync(new URL(name, migrations), "utf8").matchAll(
      /CREATE OR REPLACE FUNCTION app\.b010_record_confirmation\([\s\S]*?END \$\$;/g,
    )].map(match => match[0]));
  const definition = definitions.at(-1);
  assert.ok(definition, "effective confirmation definition missing");
  const authorization = definition.match(/IF v_collector='management'[\s\S]*?ELSE\s+RAISE EXCEPTION 'Payment result unavailable' USING ERRCODE='42501';\s+END IF;/);
  assert.ok(authorization, "complete authorization guard missing");
  const transition = definition.indexOf("IF v_payment.status IS DISTINCT FROM 'confirmed'");
  const requirement = definition.indexOf("FROM app.b010_payment_requirements");
  assert.ok(transition >= 0 && requirement > transition, "transition guards missing");
  assert.ok(definition.indexOf(authorization[0]) + authorization[0].length < transition,
    "OQ-116: authorization must complete before transition validation");
});
