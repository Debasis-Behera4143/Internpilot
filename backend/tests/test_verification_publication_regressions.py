"""Offline gate regressions. Run with --noconftest and DATABASE_URL=sqlite:///:memory:."""
from datetime import date, timedelta

import pytest
from sqlalchemy import create_engine
from sqlalchemy.orm import sessionmaker

from backend.database.db import Base, OpportunityDB
from backend.api.routes_admin import get_admin_verification_eligibility
from backend.models.opportunity import Opportunity
from backend.services import verification_service as service


@pytest.fixture
def db(monkeypatch):
    engine = create_engine("sqlite:///:memory:")
    Base.metadata.create_all(engine)
    with sessionmaker(bind=engine)() as session:
        monkeypatch.setattr(service, "log_audit_event", lambda **kwargs: None)
        # Exercise trust parsing independently of external DNS availability.
        monkeypatch.setattr(service, "validate_application_url", lambda url: (True, "", url))
        yield session
    engine.dispose()


def opportunity(**changes):
    data = dict(title="Software Engineer Intern", company="Acme",
                description="Build and test backend services using Python.",
                apply_url="https://boards.greenhouse.io/acme/jobs/123",
                source="direct", posted_date=date.today().isoformat())
    data.update(changes)
    return Opportunity(**data)


def official_opportunity(**changes):
    data = dict(source="COMPANY_CAREERS", company="Figma",
                source_name="https://boards-api.greenhouse.io/v1/boards/figma/jobs",
                apply_url="https://job-boards.greenhouse.io/figma/jobs/123")
    data.update(changes)
    return opportunity(**data)


def record(db, **changes):
    data = opportunity().model_dump()
    data = {key: value for key, value in data.items() if key in OpportunityDB.__table__.columns}
    data.update(id="job-test", skills="[]", created_at=None)
    data.update(changes)
    row = OpportunityDB(**data)
    db.add(row)
    db.commit()
    return row


@pytest.mark.parametrize("url", [
    "https://greenhouse.io.attacker.example/acme",
    "https://attacker.example/jobs/123?next=greenhouse.io",
    "https://careers.attacker.example/acme",
    "https://attacker.example/careers/acme",
    "https://forms.gle/arbitrary-form",
])
def test_destination_strings_do_not_establish_trust(db, url):
    assert service.evaluate_opportunity_verification(opportunity(apply_url=url), db)[0] != "VERIFIED"


@pytest.mark.parametrize("changes", [
    {"source": "not-a-direct-source"}, {"source_id": "missing"},
    {"status": "CLOSED"}, {"deadline": "tomorrow"},
    {"deadline": (date.today() - timedelta(days=1)).isoformat()},
    {"posted_date": (date.today() - timedelta(days=90)).isoformat()},
    {"description": "This position has been closed. Backend engineering role."},
    {"company_confidence": 0.0},
    {"application_url": "https://attacker.example/apply"},
])
def test_gate_fails_closed(db, changes):
    assert service.evaluate_opportunity_verification(opportunity(**changes), db)[0] != "VERIFIED"


def test_dict_preserves_expiry_and_confidence(db):
    data = opportunity(status="expired", company_confidence=0).model_dump()
    assert service.evaluate_opportunity_verification(data, db)[0] != "VERIFIED"


@pytest.mark.parametrize("action", ["verify_opportunity", "approve_opportunity",
                                   "bulk_verify_opportunities", "bulk_approve_opportunities"])
@pytest.mark.parametrize("changes", [{"status": "expired"}, {"company_confidence": 0.0},
                                      {"deadline": "invalid"}])
def test_publication_actions_cannot_bypass_gate(db, action, changes):
    row = record(db, **changes)
    fn = getattr(service, action)
    if action.startswith("bulk"):
        fn(db, [row.id], "reviewer")
    else:
        fn(db, row.id, "reviewer")
    db.refresh(row)
    assert row.verification_status != "VERIFIED"
    assert row.approval_status != "approved"
    if "status" in changes:
        assert row.status == changes["status"]


def test_good_destination_and_today_deadline(db):
    assert service.evaluate_opportunity_verification(
        official_opportunity(deadline=date.today().isoformat()), db)[0] == "VERIFIED"


def test_bulk_eligibility_uses_same_gate(db):
    record(db, deadline="invalid")
    assert service.get_bulk_verification_eligibility(db)["eligible_for_verification"] == 0


def test_bulk_approval_preview_counts_pending_and_reports_held(db):
    row = record(db, approval_status="pending", deadline="invalid")
    preview = get_admin_verification_eligibility(approval_only=True, db=db)
    assert preview["data"] == {"pending_count": 1}

    result = service.bulk_approve_opportunities(db)
    assert result["approved_count"] == 0
    assert result["held_count"] == 1
    assert row.approval_status == "pending"


@pytest.mark.parametrize("source", ["TELEGRAM", "WHATSAPP", "COMPANY_CAREERS", "CSV"])
def test_initial_source_hints_are_not_publication_verification(source):
    assert service.auto_determine_trust_and_verification(
        source, apply_url="https://boards.greenhouse.io/acme/jobs/123")[1] == "PENDING_REVIEW"
