#!/usr/bin/env bash
# From a fresh clone to a running app with test data. Safe to run again.
#   scripts/setup          set everything up
#   scripts/setup doctor   only check, and print the fix for each problem
# Change the lines marked EDIT. Output names variables and never prints their values.
# The first run installs and can take minutes. Running doctor is quick.
set -euo pipefail
cd "$(dirname "$0")/.."

ENV_EXAMPLE=.env.example                            # EDIT
ENV_FILE=.env                                       # EDIT
COMPOSE=(docker compose -f docker-compose.yml)      # EDIT the compose file
SERVICES=(postgres)                                 # EDIT the services to start, as named in the compose file
DATABASE_URL_NAME=DATABASE_URL                      # EDIT the variable that holds the database address
install() { npm ci; }                               # EDIT
check_app_env() { true; }                           # EDIT: run the app's own environment check, which names every missing variable
migrate() { npm run db:migrate; }                   # EDIT
seed() { npm run db:seed; }                         # EDIT: it must be safe to run twice, and use invented data only

problems=0
problem() { printf 'PROBLEM: %s\n  FIX: %s\n' "$1" "$2"; problems=$((problems + 1)); }

check_tools() {
  command -v docker >/dev/null 2>&1 || problem "docker is not installed" "install Docker and start it"
  docker compose version >/dev/null 2>&1 || problem "docker compose is not available" "install Docker Compose v2.1 or later"
  # EDIT: one line per tool and version the repository states, for example:
  command -v node >/dev/null 2>&1 || problem "node is not installed" "install the version in .nvmrc or the engines field of package.json"
}

names() { sed -n -E 's/^[[:space:]]*(export[[:space:]]+)?([A-Za-z_][A-Za-z0-9_]*)[[:space:]]*=.*/\2/p' "$1" | sort -u; }

check_env() {
  [ -f "$ENV_FILE" ] || { problem "$ENV_FILE does not exist" "run scripts/setup, which copies $ENV_EXAMPLE"; return; }
  local missing
  missing=$(comm -23 <(names "$ENV_EXAMPLE") <(names "$ENV_FILE") | tr '\n' ' ')
  [ -z "$missing" ] || problem "$ENV_FILE has no value for: $missing" "add each name to $ENV_FILE, copying the line from $ENV_EXAMPLE"
}

check_services() {
  local service state
  for service in "${SERVICES[@]}"; do
    state=$("${COMPOSE[@]}" ps --format '{{.State}} {{.Health}}' "$service" 2>/dev/null || true)
    case "$state" in
      "running healthy" | "running ") ;;
      *) problem "$service is not running and healthy" "run scripts/setup, or look at: ${COMPOSE[*]} logs $service" ;;
    esac
  done
}

# The value of a variable from the environment or the env file, never printed.
value_of() {
  if [ -n "${!1:-}" ]; then printf '%s' "${!1}"; return; fi
  sed -n -E "s/^[[:space:]]*(export[[:space:]]+)?$1[[:space:]]*=[[:space:]]*//p" "$ENV_FILE" | tail -1 | tr -d "\"'"
}

require_local_database() {
  local url host
  url=$(value_of "$DATABASE_URL_NAME")
  host=${url#*://}; host=${host#*@}; host=${host%%[/?]*}
  case "$host" in "["*) host=${host%%]*}"]" ;; *) host=${host%%:*} ;; esac
  case " localhost 127.0.0.1 [::1] ${SERVICES[*]} " in
    *" $host "*) ;;
    *) echo "Refusing to continue: $DATABASE_URL_NAME does not point at a local database." >&2; exit 1 ;;
  esac
}

if [ "${1:-}" = doctor ]; then
  check_tools
  [ -f "$ENV_EXAMPLE" ] || problem "$ENV_EXAMPLE is missing" "restore it from Git"
  [ "$problems" -gt 0 ] || { check_env; check_services; }
  [ "$problems" -eq 0 ] && echo "Everything looks right." || exit 1
  exit 0
fi

check_tools
[ "$problems" -eq 0 ] || exit 1
[ -f "$ENV_FILE" ] || { cp "$ENV_EXAMPLE" "$ENV_FILE"; echo "Created $ENV_FILE from $ENV_EXAMPLE."; }
check_env
[ "$problems" -eq 0 ] || exit 1
install
check_app_env
"${COMPOSE[@]}" up -d --wait "${SERVICES[@]}"
require_local_database
migrate
seed
echo "Ready."
