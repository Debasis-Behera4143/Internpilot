"""Focused expiry regressions; DB evaluation uses a fake session only."""

from datetime import date
from types import SimpleNamespace
from unittest.mock import Mock

import pytest

from backend.models.opportunity import Opportunity
from backend.services import expiry_service as expiry


@pytest.mark.parametrize("value", [
    "Oct 31, 2026", "October 31, 2026", "31 Oct 2026", "31 October 2026",
    "  October 31, 2026  ", "2026-10-31", "31-10-2026", "2026/10/31",
    "31/10/2026", "2026-10-31T23:59:59Z", "2026-10-31 12:00:00",
    "2026-10-31T23:59:59+05:30",
])
def test_supported_dates(value):
    assert expiry.parse_date(value) == date(2026, 10, 31)


@pytest.mark.parametrize("value", [None, "", "   ", "TBD", "n/a", "open", "null",
                                        "February 30, 2026", "2026-99-31", "nonsense"])
def test_unknown_dates(value):
    assert expiry.parse_date(value) is None


@pytest.mark.parametrize("reference,expired", [(date(2026, 10, 30), False),
                                               (date(2026, 10, 31), False),
                                               (date(2026, 11, 1), True)])
def test_text_deadline_boundary(reference, expired):
    opp = Opportunity(title="Intern", company="Example", apply_url="https://example.com/job",
                      deadline="31 October 2026", posted_date="2026-01-01")
    result, reason = expiry.is_opportunity_expired(opp, reference_date=reference)
    assert result is expired
    assert reason.startswith("deadline_passed" if expired else "deadline_active")


def test_text_posted_date_staleness():
    opp = Opportunity(title="Intern", company="Example", apply_url="https://example.com/job",
                      posted_date="1 January 2026")
    expired, reason = expiry.is_opportunity_expired(opp, reference_date=date(2026, 4, 1))
    assert expired
    assert reason.startswith("stale_inactivity")


def test_db_evaluation_includes_description(monkeypatch):
    records = [SimpleNamespace(title="Intern", company="Example",
                              apply_url="https://example.com/job", deadline="2099-12-31",
                              posted_date=None, collected_date="2026-10-01", source_name=None,
                              status="active", description=description)
               for description in ("Applications closed", "Applications welcome")]
    session = Mock()
    session.query.return_value.all.return_value = records
    monkeypatch.setattr(expiry, "SessionLocal", Mock(return_value=session))
    sync = Mock()
    monkeypatch.setattr(expiry, "sync_db_to_json", sync)

    report = expiry.evaluate_and_update_expiry_in_db()

    assert [record.status for record in records] == ["expired", "active"]
    assert report == dict(total_checked=2, newly_expired=1, active_count=1, expired_count=1)
    session.commit.assert_called_once_with()
    session.close.assert_called_once_with()
    sync.assert_called_once_with()
