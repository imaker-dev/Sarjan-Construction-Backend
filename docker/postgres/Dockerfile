FROM postgres:17-alpine

# Keep timestamps consistent across environments
ENV TZ=UTC

# Runs automatically on first initialization of an empty data volume.
# gen_random_uuid() is built into PostgreSQL 13+, so only btree_gist is needed.
COPY init/01-extensions.sql /docker-entrypoint-initdb.d/01-extensions.sql
