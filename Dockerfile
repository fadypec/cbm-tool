# Pinned by digest so rebuilds are reproducible; Dependabot proposes updates.
FROM python:3.15.3-slim-bookworm@sha256:703fe652e2a2e47adbeaad9e7513221004a80f013c7c2e01a5ddccf2854c43cc

WORKDIR /app

# Install only runtime dependencies (no OCR/extraction tools needed for API)
COPY requirements-api.txt .
RUN pip install --no-cache-dir -r requirements-api.txt

COPY api/ api/
COPY dashboard/ dashboard/

EXPOSE 8000

RUN adduser --disabled-password --gecos '' appuser
USER appuser

# exec replaces the shell with uvicorn so it runs as PID 1 and receives
# SIGTERM directly from Docker/Railway for graceful shutdown.
CMD ["sh", "-c", "exec uvicorn api.main:app --host 0.0.0.0 --port ${PORT:-8000}"]
