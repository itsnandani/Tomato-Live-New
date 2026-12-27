#!/usr/bin/env bash
# Read-only resource telemetry collector for isolated Docker staging benchmarks.
# Default sleep is 2s; because `docker stats --no-stream` itself takes ~1-2s,
# the effective sampling cadence is typically ~2-4 seconds per row.
# Writes CSV time series into OUTPUT_DIR (default: ./bench-results).
# NEVER reads or prints passwords, tokens, .env files, or production URLs.
set -u

COMPOSE_FILE="${COMPOSE_FILE:-docker-compose.staging.yml}"
OUTPUT_DIR="${OUTPUT_DIR:-bench-results}"
SAMPLE_INTERVAL_SEC="${SAMPLE_INTERVAL_SEC:-2}"
HEALTH_URL="${HEALTH_URL:-http://127.0.0.1:5080/health}"
STAGING_PG_DB="${STAGING_PG_DB:-tomato_live_staging}"
STAGING_PG_USER="${STAGING_PG_USER:-postgres}"

mkdir -p "$OUTPUT_DIR"

echo "ts,container,cpu_pct,mem_usage,mem_pct,net_io,block_io,pids" > "$OUTPUT_DIR/docker-stats.csv"
echo "ts,total,active,idle,idle_in_tx,waiting,max_connections" > "$OUTPUT_DIR/pg-activity.csv"
echo "ts,cl_active,cl_waiting,sv_active,sv_idle,sv_used,sv_tested,sv_login,maxwait_sec" > "$OUTPUT_DIR/pgbouncer-pools.csv"
echo "ts,used_memory_bytes,used_memory_human,ops_per_sec,evicted_keys,rejected_connections,connected_clients" > "$OUTPUT_DIR/redis-stats.csv"
echo "ts,http_status,waiting,active,delayed,completed,failed" > "$OUTPUT_DIR/queue-health.csv"

STOP_FILE="$OUTPUT_DIR/.stop-sampler"
rm -f "$STOP_FILE"

PG_MAX_CONN="$(docker compose -f "$COMPOSE_FILE" exec -T postgres \
  psql -U "$STAGING_PG_USER" -d "$STAGING_PG_DB" -At -c "SHOW max_connections;" 2>/dev/null | tr -d '\r\n' || echo "")"

extract_json_int() {
  local body="$1"
  local key="$2"
  echo "$body" | grep -oE "\"${key}\":[0-9]+" | head -n 1 | cut -d: -f2
}

while [ ! -f "$STOP_FILE" ]; do
  ts="$(date -u +%Y-%m-%dT%H:%M:%SZ)"

  # 1. Docker CPU / RAM / I/O per container
  docker stats --no-stream --format "{{.Name}},{{.CPUPerc}},{{.MemUsage}},{{.MemPerc}},{{.NetIO}},{{.BlockIO}},{{.PIDs}}" 2>/dev/null \
    | grep -E "tomato|postgres|pgbouncer|redis|backend|nginx" \
    | while IFS= read -r line; do
        echo "${ts},${line}" >> "$OUTPUT_DIR/docker-stats.csv"
      done

  # 2. PostgreSQL pg_stat_activity (read-only)
  pg_row="$(docker compose -f "$COMPOSE_FILE" exec -T postgres \
    psql -U "$STAGING_PG_USER" -d "$STAGING_PG_DB" -At -F ',' -c \
    "SELECT count(*)::int, count(*) FILTER (WHERE state='active')::int, count(*) FILTER (WHERE state='idle')::int, count(*) FILTER (WHERE state LIKE 'idle in transaction%')::int, count(*) FILTER (WHERE state='active' AND wait_event_type IS NOT NULL)::int FROM pg_stat_activity WHERE datname = current_database();" \
    2>/dev/null | tr -d '\r\n' || true)"
  if [ -n "$pg_row" ]; then
    echo "${ts},${pg_row},${PG_MAX_CONN}" >> "$OUTPUT_DIR/pg-activity.csv"
  fi

  # 3. PgBouncer SHOW POOLS (read-only via staging postgres container using internal network)
  if [ -n "${STAGING_POSTGRES_PASSWORD:-}" ]; then
    pgb_line="$(docker compose -f "$COMPOSE_FILE" exec -T -e "PGPASSWORD=${STAGING_POSTGRES_PASSWORD}" postgres \
      psql -h pgbouncer -p 5432 -U "$STAGING_PG_USER" -d pgbouncer -At -F ',' -c "SHOW POOLS;" \
      2>/dev/null | tr -d '\r' | grep "^${STAGING_PG_DB}," | head -n 1 || true)"
    if [ -n "$pgb_line" ]; then
      IFS=',' read -r _db _usr cl_a cl_w _car _cwr sv_a _sac _sbc sv_i sv_u sv_t sv_l maxw _rest <<< "$pgb_line"
      echo "${ts},${cl_a:-0},${cl_w:-0},${sv_a:-0},${sv_i:-0},${sv_u:-0},${sv_t:-0},${sv_l:-0},${maxw:-0}" >> "$OUTPUT_DIR/pgbouncer-pools.csv"
    fi
  fi

  # 4. Redis targeted INFO sections only (avoids heavy `INFO all`)
  redis_info="$(printf 'INFO memory\nINFO stats\nINFO clients\n' \
    | docker compose -f "$COMPOSE_FILE" exec -T redis redis-cli 2>/dev/null | tr -d '\r' || true)"
  if [ -n "$redis_info" ]; then
    mem_b="$(echo "$redis_info" | awk -F: '/^used_memory:/{print $2; exit}')"
    mem_h="$(echo "$redis_info" | awk -F: '/^used_memory_human:/{print $2; exit}')"
    ops="$(echo "$redis_info" | awk -F: '/^instantaneous_ops_per_sec:/{print $2; exit}')"
    evict="$(echo "$redis_info" | awk -F: '/^evicted_keys:/{print $2; exit}')"
    rej="$(echo "$redis_info" | awk -F: '/^rejected_connections:/{print $2; exit}')"
    clients="$(echo "$redis_info" | awk -F: '/^connected_clients:/{print $2; exit}')"
    echo "${ts},${mem_b:-0},${mem_h:-0},${ops:-0},${evict:-0},${rej:-0},${clients:-0}" >> "$OUTPUT_DIR/redis-stats.csv"
  fi

  # 5. BullMQ queue counts via Nginx /health (lightweight regex parse, no node process spawn)
  h_tmp="$(curl -sS -m 3 -w '\n%{http_code}' "$HEALTH_URL" 2>/dev/null || printf '{}\n000')"
  h_code="$(echo "$h_tmp" | tail -n 1)"
  h_body="$(echo "$h_tmp" | sed '$d')"
  q_wait="$(extract_json_int "$h_body" waiting)"
  q_act="$(extract_json_int "$h_body" active)"
  q_del="$(extract_json_int "$h_body" delayed)"
  q_comp="$(extract_json_int "$h_body" completed)"
  q_fail="$(extract_json_int "$h_body" failed)"
  echo "${ts},${h_code},${q_wait:-},${q_act:-},${q_del:-},${q_comp:-},${q_fail:-}" >> "$OUTPUT_DIR/queue-health.csv"

  sleep "$SAMPLE_INTERVAL_SEC"
done
