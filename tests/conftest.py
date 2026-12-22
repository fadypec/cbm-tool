"""Shared fixtures: the FastAPI app with its database pool replaced by a mock."""

import os
from unittest.mock import MagicMock, patch

import pytest

# Env vars must be set before api.main is imported (it refuses to start without
# DATABASE_URL). Nothing connects to this address: the pool is mocked below.
os.environ.setdefault("DATABASE_URL", "postgresql://cbm:cbm@localhost/cbm")
os.environ.setdefault("REVIEW_API_KEY", "test-review-key")

from fastapi.testclient import TestClient  # noqa: E402

from api.main import app  # noqa: E402


@pytest.fixture()
def mock_pool():
    pool = MagicMock()
    pool.maxconn = 10
    # psycopg2 reports an open connection as closed == 0
    pool.getconn.return_value.closed = 0
    return pool


@pytest.fixture()
def client(mock_pool):
    """TestClient with lifespan DB pool replaced by a mock."""
    with patch("psycopg2.pool.ThreadedConnectionPool", return_value=mock_pool):
        with TestClient(app) as c:
            # Reset per-process state so tests are not affected by previous
            # test invocations within the same session.
            from api.main import _cache, _nq_client, _review_lockout, limiter

            limiter.reset()
            _cache.clear()
            _review_lockout.reset()
            _nq_client.cache_clear()
            yield c, mock_pool
