"""Recheck existing published listings; retain rejected/expired records for audit.

Run from the project root. Dry-run by default; --apply backs up SQLite first.
"""
import argparse
import json
import sqlite3
import sys
from datetime import datetime, timezone
from pathlib import Path

sys.path.insert(0, str(Path(__file__).resolve().parents[2]))

from backend.database.db import SessionLocal, OpportunityDB, engine
from backend.services.opportunity_service import get_all_opportunities
from backend.services.verification_service import evaluate_opportunity_verification
from backend.services.expiry_service import is_opportunity_expired
from backend.database.sync import sync_db_to_json


def revalidate(apply=False):
    if apply:
        database = engine.url.database
        if engine.url.get_backend_name() != "sqlite" or not database or database == ":memory:":
            raise RuntimeError("This maintenance command requires a file-backed SQLite database")
        backup = Path(database).with_name(f"career_hub.before-review-{datetime.now().strftime('%Y%m%d-%H%M%S')}.db")
        with sqlite3.connect(database) as source, sqlite3.connect(backup) as target:
            source.backup(target)
        print(f"Backup: {backup}")

    report = {"checked": 0, "expired": 0, "held_for_review": 0, "verified": 0}
    with SessionLocal() as session:
        for opp in get_all_opportunities(status="active"):
            if opp.verification_status == "REJECTED":
                continue
            report["checked"] += 1
            expired, reason = is_opportunity_expired(opp)
            status, _, checks, failures = evaluate_opportunity_verification(opp, db=session)
            if expired:
                report["expired"] += 1
            elif status != "VERIFIED":
                report["held_for_review"] += 1
            else:
                report["verified"] += 1
            if apply:
                row = session.get(OpportunityDB, opp.id)
                if expired:
                    row.status = "expired"
                row.verification_status = status
                row.verification_checks = json.dumps(checks)
                if status != "VERIFIED" and row.approval_status != "rejected":
                    row.approval_status = "pending"
                row.verification_notes = "; ".join(failures) or reason
                row.verified_at = datetime.now(timezone.utc).isoformat() if status == "VERIFIED" else None
        if apply:
            session.commit()
    if apply:
        sync_db_to_json()
    print(json.dumps(report, indent=2))
    return report


if __name__ == "__main__":
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--apply", action="store_true")
    revalidate(parser.parse_args().apply)
