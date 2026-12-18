"""Short transactions only. Compare-and-swap keeps slow model calls outside row locks."""

import json
import os
import sqlite3
import time
from contextlib import contextmanager

from fastapi import HTTPException


def postgres():
    return bool(os.getenv("DATABASE_URL"))


@contextmanager
def transaction():
    if postgres():
        import psycopg

        conn = psycopg.connect(os.environ["DATABASE_URL"], connect_timeout=5)
    else:
        if os.getenv("RENDER") or os.getenv("REQUIRE_POSTGRES"):
            raise RuntimeError("Set DATABASE_URL to a persistent PostgreSQL database.")
        conn = sqlite3.connect(os.getenv("LOCAL_DB", "turnwise.sqlite"), timeout=12)
        conn.execute("PRAGMA foreign_keys=ON")
    try:

        def execute(query, params=()):
            return conn.execute(
                query.replace("?", "%s") if postgres() else query, params
            )

        yield execute
        conn.commit()
    except Exception:
        conn.rollback()
        raise
    finally:
        conn.close()


def init():
    with transaction() as sql:
        if not postgres():
            # Local rehearsals use concurrent readers while one turn commits.
            sql("PRAGMA journal_mode=WAL").fetchone()
        sql(
            "CREATE TABLE IF NOT EXISTS quota (bucket TEXT PRIMARY KEY, used INTEGER NOT NULL)"
        )
        sql("""CREATE TABLE IF NOT EXISTS screens (
                id TEXT PRIMARY KEY, owner TEXT NOT NULL, created BIGINT NOT NULL,
                version INTEGER NOT NULL, document TEXT NOT NULL)""")
        sql("""CREATE TABLE IF NOT EXISTS evidence_checks (
            screen_id TEXT REFERENCES screens(id) ON DELETE CASCADE,
            turn_uid TEXT NOT NULL, lease BIGINT NOT NULL, result TEXT,
            PRIMARY KEY(screen_id,turn_uid))""")
        sql("CREATE INDEX IF NOT EXISTS by_owner ON screens(owner, created)")
        sql("DELETE FROM screens WHERE created < ?", (int(time.time()) - 604800,))


def insert(s, owner):
    with transaction() as sql:
        sql(
            "INSERT INTO screens VALUES (?, ?, ?, ?, ?)",
            (s["id"], owner, s["created"], s["version"], json.dumps(s)),
        )


def fetch(sid, owner=None):
    with transaction() as sql:
        row = sql(
            "SELECT document, owner FROM screens WHERE id=? AND created>=?",
            (sid, int(time.time()) - 604800),
        ).fetchone()
    if not row or (owner is not None and row[1] != owner):
        raise HTTPException(404, "Interview unavailable or expired.")
    return json.loads(row[0])


def recent(owner):
    with transaction() as sql:
        rows = sql(
            "SELECT document FROM screens WHERE owner=? AND created>=? ORDER BY created DESC LIMIT 100",
            (owner, int(time.time()) - 604800),
        ).fetchall()
    return [json.loads(row[0]) for row in rows]


def save(s):
    old = s["version"]
    s["version"] += 1
    with transaction() as sql:
        result = sql(
            "UPDATE screens SET version=?, document=? WHERE id=? AND version=?",
            (old + 1, json.dumps(s), s["id"], old),
        )
        if result.rowcount != 1:
            raise HTTPException(
                409, "Interview changed. Reconnect to the latest question."
            )


def delete(sid, owner):
    with transaction() as sql:
        sql("DELETE FROM screens WHERE id=? AND owner=?", (sid, owner))


def prune():
    with transaction() as sql:
        sql("DELETE FROM screens WHERE created < ?", (int(time.time()) - 604800,))


def reserve(name, amount, maximum):
    """Atomic daily reservations bound the cost even across restarts and retries."""
    bucket = name + ":" + str(int(time.time()) // 86400)
    with transaction() as sql:
        result = sql(
            """INSERT INTO quota(bucket, used) VALUES (?, ?)
            ON CONFLICT(bucket) DO UPDATE SET used=quota.used+excluded.used
            WHERE quota.used + excluded.used <= ?""",
            (bucket, amount, maximum),
        )
        return result.rowcount == 1


def claim(sid, uid, lease):
    """Only one worker can claim a pending audit. An expired lease can be recovered."""
    with transaction() as sql:
        result = sql(
            """INSERT INTO evidence_checks(screen_id,turn_uid,lease)
        SELECT id,?,? FROM screens WHERE id=?
        ON CONFLICT(screen_id,turn_uid) DO UPDATE SET lease=excluded.lease
        WHERE evidence_checks.result IS NULL AND evidence_checks.lease < ?""",
            (uid, lease, sid, lease - 30),
        )
        return result.rowcount == 1


def checked(sid, uid, lease, audit):
    with transaction() as sql:
        sql(
            """UPDATE evidence_checks SET result=? WHERE screen_id=? AND turn_uid=? AND lease=?""",
            (json.dumps(audit), sid, uid, lease),
        )


def checks(owner):
    with transaction() as sql:
        rows = sql(
            """SELECT c.screen_id,c.turn_uid,c.result FROM evidence_checks c
                    JOIN screens s ON s.id=c.screen_id WHERE s.owner=? AND c.result IS NOT NULL""",
            (owner,),
        ).fetchall()
    return {(sid, uid): json.loads(result) for sid, uid, result in rows}


def usage():
    suffix = str(int(time.time()) // 86400)
    with transaction() as sql:
        rows = sql(
            "SELECT bucket,used FROM quota WHERE bucket IN (?,?,?)",
            tuple(name + ":" + suffix for name in ("model", "listen", "speech")),
        ).fetchall()
    return {k.split(":")[0]: v for k, v in rows}
