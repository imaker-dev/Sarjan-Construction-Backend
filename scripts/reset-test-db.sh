#!/usr/bin/env bash
# Reset the disposable integration-test database from the migrated template.
# Usage: bash scripts/reset-test-db.sh
# The template is built once per migration-set change:
#   docker exec sarjan-erp-test-postgres psql -U test -d postgres -c "DROP DATABASE IF EXISTS erp_test_template;" -c "CREATE DATABASE erp_test_template;"
#   DATABASE_URL="postgresql://test:test@127.0.0.1:55432/erp_test_template" npx prisma migrate deploy
set -e
docker exec sarjan-erp-test-postgres psql -U test -d postgres \
  -c "SELECT pg_terminate_backend(pid) FROM pg_stat_activity WHERE datname='erp_test' AND pid <> pg_backend_pid();" >/dev/null 2>&1 || true
docker exec sarjan-erp-test-postgres psql -U test -d postgres \
  -c "DROP DATABASE IF EXISTS erp_test;" \
  -c "CREATE DATABASE erp_test TEMPLATE erp_test_template;"
echo "erp_test reset from template"
