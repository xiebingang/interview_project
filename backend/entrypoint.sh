#!/bin/sh
set -e

# Only the designated replica (api-1) runs Alembic migrations to avoid race conditions
if [ "$RUN_MIGRATIONS" = "true" ]; then
    echo "Running database migrations..."
    alembic upgrade head
fi

exec "$@"
