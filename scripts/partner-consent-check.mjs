import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import { pathToFileURL } from "node:url";

function iso(value) {
  return typeof value === "string" && /^\d{4}-\d{2}-\d{2}$/.test(value)
    && Number.isFinite(Date.parse(value))
    && new Date(value).toISOString().slice(0, 10) === value;
}

function header(text, name) {
  const matches = [...text.matchAll(new RegExp("^[ \\t]*(?:-[ \\t]*)?" + name + "：[ \\t]*(.*?)[ \\t]*$", "gm"))];
  if (matches.length > 1) throw new Error(`duplicate ${name} header`);
  return matches[0]?.[1] ?? null;
}

export function checkPartnerDocuments(root = process.cwd()) {
  const errors = [];
  try {
    const config = JSON.parse(readFileSync(resolve(root, "config/partner-consent-documents.json"), "utf8"));
    const legal = readFileSync(resolve(root, "src/server/legal-versions.ts"), "utf8");
    const versions = [...legal.matchAll(/export\s+const\s+PRIVACY_VERSION\s*=\s*["']([^"']+)["']/g)];
    if (versions.length !== 1) throw new Error("privacy: cannot read one PRIVACY_VERSION constant");
    const privacyVersion = versions[0][1];
    if (typeof config.default_locale !== "string" || !config.default_locale.trim()) throw new Error("default_locale");
    const entries = config.documents?.privacy;
    if (!Array.isArray(entries) || !entries.length || Object.keys(config.documents).length !== 1
        || !entries.some((entry) => entry.locale === config.default_locale)) throw new Error("privacy: entries/fallback");
    // Partner consent is per company, but evidence is matched to the served locale. A second
    // privacy locale would re-gate staff of companies that consented in the other one.
    if (entries.length !== 1) throw new Error("privacy: exactly one locale (consent is matched to the served locale)");
    const locales = new Set();
    for (const entry of entries) {
      try {
        if (locales.has(entry.locale)) throw new Error("duplicate locale");
        locales.add(entry.locale);
        for (const key of ["locale", "version", "effective_date", "full_text_url", "source"]) {
          if (typeof entry[key] !== "string" || !entry[key].trim()) throw new Error("invalid " + key);
        }
        if (!iso(entry.effective_date)
            || !entry.full_text_url.startsWith("/") || entry.full_text_url.startsWith("//")
            || !entry.source.startsWith("content/") || entry.source.split("/").includes("..")
            || !entry.source.endsWith(".md")) throw new Error("invalid fields");
        if (!iso(entry.min_privacy_version)) throw new Error("invalid min_privacy_version");
        if (!iso(privacyVersion)) throw new Error("invalid PRIVACY_VERSION");
        if (privacyVersion < entry.min_privacy_version) {
          throw new Error(`PRIVACY_VERSION ${privacyVersion} < min ${entry.min_privacy_version}`);
        }
        const text = readFileSync(resolve(root, entry.source), "utf8");
        // The gate compares this number (partnerDocumentNumber in src/server/partner-consent-rules.ts).
        if (!/^v(0|[1-9]\d{0,3})\.(0|[1-9]\d{0,3})$/.test(entry.version)) throw new Error("version must be a number like v3.0");
        if (header(text, "版本") !== entry.version) throw new Error(`版本 header must equal ${entry.version}`);
        if (entry.effective_date !== privacyVersion || header(text, "生效日期") !== privacyVersion) {
          throw new Error(`生效日期 header must equal PRIVACY_VERSION ${privacyVersion}`);
        }
      } catch (error) {
        errors.push(`privacy/${entry?.locale}: ${error instanceof Error ? error.message : String(error)}`);
      }
    }
  } catch (error) {
    errors.push(`partner consent config: ${error instanceof Error ? error.message : String(error)}`);
  }
  return errors;
}

if (process.argv[1] && import.meta.url === pathToFileURL(resolve(process.argv[1])).href) {
  const errors = checkPartnerDocuments();
  if (errors.length) {
    for (const error of errors) console.error(error);
    process.exitCode = 1;
  } else {
    console.log("partner consent documents: OK");
  }
}
