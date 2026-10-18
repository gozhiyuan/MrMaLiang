"""MrMaLiang's own bookkeeping tables, in the shared MalaClaw database."""

from __future__ import annotations

import sqlite3
import time
from contextlib import contextmanager

from malaclaw.home import Home
from malaclaw.store import new_id

SCHEMA = """
CREATE TABLE IF NOT EXISTS maliang_runs(run_id TEXT PRIMARY KEY, kind TEXT NOT NULL, parent_run TEXT,
  bundle_dir TEXT NOT NULL, question TEXT, created_at REAL NOT NULL);
CREATE TABLE IF NOT EXISTS maliang_reviews(id TEXT PRIMARY KEY, run_id TEXT NOT NULL, job_run TEXT,
  kind TEXT NOT NULL, manuscript_sha TEXT NOT NULL, status TEXT NOT NULL, review_sha TEXT, context_sha TEXT,
  version INTEGER, created_at REAL NOT NULL, updated_at REAL NOT NULL);
"""


class ReviewStore:
    def __init__(self, home: Home):
        self.home = home.ensure()
        with self._conn() as c:
            c.executescript(SCHEMA)
            cols = {r["name"] for r in c.execute("PRAGMA table_info(maliang_runs)")}
            if "intent" not in cols:
                c.execute("ALTER TABLE maliang_runs ADD COLUMN intent TEXT")

    @contextmanager
    def _conn(self):
        c = sqlite3.connect(self.home.db_path, timeout=30, isolation_level=None)
        c.row_factory = sqlite3.Row
        c.execute("PRAGMA busy_timeout=30000")
        try:
            yield c
        finally:
            c.close()

    def link(self, run_id: str, kind: str, bundle_dir: str, parent: str | None = None, question: str | None = None,
             intent: dict | None = None):
        import json

        with self._conn() as c:
            c.execute("INSERT OR IGNORE INTO maliang_runs(run_id, kind, parent_run, bundle_dir, question, created_at,"
                      " intent) VALUES(?,?,?,?,?,?,?)", (run_id, kind, parent, bundle_dir, question, time.time(),
                                                         json.dumps(intent) if intent else None))

    def intent(self, run_id: str) -> dict:
        import json

        info = self.run_info(run_id) or {}
        return json.loads(info["intent"]) if info.get("intent") else {}

    def set_intent(self, run_id: str, intent: dict) -> None:
        import json

        with self._conn() as c:
            c.execute("UPDATE maliang_runs SET intent=? WHERE run_id=?", (json.dumps(intent), run_id))

    def run_info(self, run_id: str) -> dict | None:
        with self._conn() as c:
            r = c.execute("SELECT * FROM maliang_runs WHERE run_id=?", (run_id,)).fetchone()
        return dict(r) if r else None

    def add_review(self, run_id: str, kind: str, manuscript_sha: str, version: int, context_sha: str | None = None
                   ) -> str:
        rid = new_id("rev")
        t = time.time()
        with self._conn() as c:
            c.execute("INSERT INTO maliang_reviews VALUES(?,?,?,?,?,?,?,?,?,?,?)",
                      (rid, run_id, None, kind, manuscript_sha, "pending", None, context_sha, version, t, t))
        return rid

    def update_review(self, rid: str, **fields) -> None:
        fields["updated_at"] = time.time()
        cols = ", ".join(f"{k}=?" for k in fields)
        with self._conn() as c:
            c.execute(f"UPDATE maliang_reviews SET {cols} WHERE id=?", (*fields.values(), rid))

    def reviews(self, run_id: str, kind: str | None = None) -> list[dict]:
        q, args = "SELECT * FROM maliang_reviews WHERE run_id=?", [run_id]
        if kind:
            q += " AND kind=?"
            args.append(kind)
        with self._conn() as c:
            return [dict(r) for r in c.execute(q + " ORDER BY created_at DESC", args)]

    def mark_stale(self, run_id: str, current_sha: str) -> None:
        with self._conn() as c:
            c.execute("UPDATE maliang_reviews SET status='stale', updated_at=? WHERE run_id=? AND "
                      "manuscript_sha!=? AND status IN ('available','partial','pending','failed')",
                      (time.time(), run_id, current_sha))
