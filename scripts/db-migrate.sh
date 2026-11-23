#!/usr/bin/env bash
# Apply supabase/migrations to the database in DATABASE_URL.
# Does not apply supabase/stub/supabase_stub.sql and does not seed.
# Re-runs skip files already recorded in condola_ops.schema_migrations.
#
# A first-line -- condola:no-transaction marker opts out of --single-transaction.
# Such migrations must tolerate retries after partial completion; the filename
# is recorded only after psql succeeds.
# Staging CI passes the Tokyo Supabase session connection (port 5432).
# Do not point this at the Worker transaction-pooler URL (port 6543).
# The script does not read .env.local and does not print DATABASE_URL.
set +x
set +a
set -euo pipefail
cd "$(dirname "$0")/.."

if [[ -z "${DATABASE_URL:-}" ]]; then
  echo "DATABASE_URL is required. Pass the staging Supabase session connection. Do not print it." >&2
  exit 1
fi

# Do not let inherited libpq settings supply a password or redirect the target.
unset PGPASSWORD PGSERVICE PGHOSTADDR
unset connection_key connection_value pass_record
pass_record=
parsed=0

# The URL parser is read into a variable first: macOS /bin/bash 3.2 cannot
# parse a here-document inside a process substitution (LPQ-59). It still
# reaches node on stdin, and DATABASE_URL still comes only from the
# environment, never from argv.
parse_url_js=
IFS= read -r -d '' parse_url_js <<'JS' || true
const { isIP } = require('node:net');

const queryEnv = new Map(Object.entries({
  application_name: 'PGAPPNAME',
  channel_binding: 'PGCHANNELBINDING',
  client_encoding: 'PGCLIENTENCODING',
  connect_timeout: 'PGCONNECT_TIMEOUT',
  gssdelegation: 'PGGSSDELEGATION',
  gssencmode: 'PGGSSENCMODE',
  gsslib: 'PGGSSLIB',
  krbsrvname: 'PGKRBSRVNAME',
  load_balance_hosts: 'PGLOADBALANCEHOSTS',
  options: 'PGOPTIONS',
  require_auth: 'PGREQUIREAUTH',
  requirepeer: 'PGREQUIREPEER',
  requiressl: 'PGREQUIRESSL',
  sslcert: 'PGSSLCERT',
  sslcertmode: 'PGSSLCERTMODE',
  sslcompression: 'PGSSLCOMPRESSION',
  sslcrl: 'PGSSLCRL',
  sslcrldir: 'PGSSLCRLDIR',
  sslkey: 'PGSSLKEY',
  sslmaxprotocolversion: 'PGSSLMAXPROTOCOLVERSION',
  sslminprotocolversion: 'PGSSLMINPROTOCOLVERSION',
  sslmode: 'PGSSLMODE',
  sslnegotiation: 'PGSSLNEGOTIATION',
  sslrootcert: 'PGSSLROOTCERT',
  sslsni: 'PGSSLSNI',
  target_session_attrs: 'PGTARGETSESSIONATTRS',
}));

function invalid() {
  throw new Error('Invalid connection parameters');
}

function decode(value) {
  const decoded = decodeURIComponent(value);
  // NUL breaks the field protocol; CR/LF cannot be stored in a passfile row.
  if (/[\0\r\n]/.test(decoded)) invalid();
  return decoded;
}

try {
  const url = process.env.DATABASE_URL;
  if (/[\x00-\x20\x7f]/.test(url)) invalid();
  const uri = /^postgres(?:ql)?:\/\/([^/?#]+)\/([^/?#]+)(?:\?([^#]*))?$/.exec(url);
  if (!uri) invalid();

  const authority = /^([^@]+)@(\[[^\]]+\]|[^:[\]@]+)(?::([0-9]+))?$/.exec(uri[1]);
  if (!authority) invalid();
  const [, userinfo, rawHost, rawPort = '5432'] = authority;
  const separator = userinfo.indexOf(':');
  const user = decode(separator === -1 ? userinfo : userinfo.slice(0, separator));
  const password = separator === -1 ? '' : decode(userinfo.slice(separator + 1));
  if (!user) invalid();

  const bracketed = rawHost.startsWith('[');
  const host = decode(bracketed ? rawHost.slice(1, -1) : rawHost);
  if (bracketed ? isIP(host) !== 6 : !/^[a-z0-9._-]+$/i.test(host)) invalid();
  const port = Number(rawPort);
  if (!Number.isInteger(port) || port < 1 || port > 65535) invalid();
  const database = decode(uri[2]);

  const fields = ['PGHOST', host, 'PGPORT', String(port), 'PGUSER', user, 'PGDATABASE', database];
  if (uri[3]) {
    for (const option of uri[3].split('&')) {
      const equals = option.indexOf('=');
      if (equals < 1) invalid();
      const variable = queryEnv.get(decode(option.slice(0, equals)));
      if (!variable) invalid();
      fields.push(variable, decode(option.slice(equals + 1)));
    }
  }

  if (password) {
    const escape = (value) => String(value).replace(/[\\:]/g, (char) => '\\' + char);
    fields.push('pass_record', [host, port, database, user, password].map(escape).join(':'));
  }
  fields.push('end', '');
  process.stdout.write(fields.join('\0') + '\0');
} catch {
  process.exitCode = 1;
}
JS

# NUL-delimited fields preserve decoded values without eval. The end marker is
# emitted only after validation, so a parser failure cannot reach psql.
while IFS= read -r -d '' connection_key && IFS= read -r -d '' connection_value; do
  case "${connection_key}" in
    PG*) export "${connection_key}=${connection_value}" ;;
    pass_record) pass_record="${connection_value}" ;;
    end) parsed=1 ;;
  esac
done < <(printf '%s' "${parse_url_js}" | node --input-type=commonjs - 2>/dev/null)
unset parse_url_js
unset DATABASE_URL connection_key connection_value

if [[ "${parsed}" != "1" ]]; then
  echo "Could not parse DATABASE_URL. Check the connection format and options, and ensure Node.js is available." >&2
  exit 1
fi

if [[ "${PGPORT}" == "5432" && "${PGUSER}" == "condola" && "${PGDATABASE}" == "condola" ]]; then
  if [[ "${PGHOST}" == "127.0.0.1" || "${PGHOST}" == "localhost" ]]; then
    if [[ "${CONDOLA_MIGRATE_LOCAL:-}" != "1" ]]; then
      echo "Refusing to migrate the local demo database. Set CONDOLA_MIGRATE_LOCAL=1 to rehearse the script locally." >&2
      exit 1
    fi
  fi
fi

if [[ "${PGPORT}" == "6543" ]]; then
  echo "Refusing the transaction pooler (port 6543). Migrations need the Tokyo session connection (port 5432)." >&2
  exit 1
fi

if [[ -n "${pass_record}" ]]; then
  passfile=
  cleanup_passfile() {
    if [[ -n "${passfile}" ]]; then
      rm -f -- "${passfile}"
    fi
  }
  trap cleanup_passfile EXIT
  trap 'exit 130' INT
  trap 'exit 143' TERM
  trap 'exit 129' HUP

  umask 077
  passfile="$(mktemp "${TMPDIR:-/tmp}/db-migrate-pgpass.XXXXXXXX")"
  chmod 600 "${passfile}"
  builtin printf '%s\n' "${pass_record}" > "${passfile}"
  export PGPASSFILE="${passfile}"
fi
unset pass_record

psql -X -v ON_ERROR_STOP=1 <<'SQL'
CREATE SCHEMA IF NOT EXISTS condola_ops;
CREATE TABLE IF NOT EXISTS condola_ops.schema_migrations (
  filename text PRIMARY KEY,
  applied_at timestamptz NOT NULL DEFAULT now()
);
SQL

shopt -s nullglob
files=(supabase/migrations/*.sql)
if [[ ${#files[@]} -eq 0 ]]; then
  echo "No files in supabase/migrations." >&2
  exit 1
fi

for migration in "${files[@]}"; do
  name="$(basename "${migration}")"
  case "${name}" in
    *stub*)
      echo "Refusing to apply ${name}." >&2
      exit 1
      ;;
  esac
  applied="$(psql -X -v ON_ERROR_STOP=1 -v "filename=${name}" -tA <<'SQL'
SELECT 1 FROM condola_ops.schema_migrations WHERE filename = :'filename'
SQL
)"
  if [[ "${applied}" == "1" ]]; then
    echo "already applied: ${name}"
    continue
  fi
  echo "applying: ${name}"
  transaction_args=(--single-transaction)
  IFS= read -r first_line < "${migration}" || true
  if [[ "${first_line}" == "-- condola:no-transaction" ]]; then
    transaction_args=()
  fi
  # Quoted ${arr[@]+...} stays unset-safe when the array is empty on Bash before 4.4.
  psql -X -v ON_ERROR_STOP=1 "${transaction_args[@]+"${transaction_args[@]}"}" -f "${migration}"
  psql -X -v ON_ERROR_STOP=1 -v "filename=${name}" <<'SQL'
INSERT INTO condola_ops.schema_migrations (filename) VALUES (:'filename')
SQL
done

echo "Migrations are applied."
