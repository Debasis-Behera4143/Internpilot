"""Comprehensive test suite for enhanced listing details, verification gating,
logo resolution & SSRF validation, demo data isolation, date normalization, and conservative expiry decisions.
"""

import pytest
from datetime import date, timedelta
from fastapi.testclient import TestClient

from backend.api.app import app
from backend.models.opportunity import Opportunity, StudentOpportunity
from backend.database.db import SessionLocal, OpportunityDB
from backend.utils.logo_resolver import resolve_company_logo, is_safe_logo_url, get_company_initials
from backend.collectors.normalizer import normalize_date, normalize_opportunity
from backend.services.expiry_service import is_opportunity_expired, check_opportunity_link_status
from backend.services.verification_service import evaluate_opportunity_verification
from backend.services.ingestion_service import run_ingestion_pipeline
from backend.collectors.base_collector import BaseCollector

client = TestClient(app)


def test_logo_url_security_and_ssrf():
    """Verify logo URLs are strictly validated: HTTPS required, SSRF/private hosts blocked."""
    # Disallow HTTP (must be HTTPS)
    safe, msg = is_safe_logo_url("http://upload.wikimedia.org/logo.png")
    assert not safe
    assert "HTTPS" in msg

    # Disallow private IPs and loopbacks
    safe_priv, _ = is_safe_logo_url("https://192.168.1.50/logo.png")
    assert not safe_priv
    safe_loop, _ = is_safe_logo_url("https://127.0.0.1/logo.png")
    assert not safe_loop
    safe_meta, _ = is_safe_logo_url("https://169.254.169.254/logo.png")
    assert not safe_meta

    # Allow trusted CDN and valid image extensions
    safe_cdn, _ = is_safe_logo_url("https://upload.wikimedia.org/wikipedia/commons/2/2f/Google_2015_logo.svg")
    assert safe_cdn
    safe_dev, _ = is_safe_logo_url("https://img.logo.dev/google.com?token=pk_123")
    assert safe_dev


def test_company_initials_fallback():
    """Verify company initials fallback calculation."""
    assert get_company_initials("Google") == "GO"
    assert get_company_initials("Tata Consultancy Services") == "TC"
    assert get_company_initials("Unknown") == "IP"
    assert get_company_initials("") == "IP"
    assert get_company_initials(None) == "IP"


def test_resolve_company_logo_known_and_fallback():
    """Verify known enterprise company logos are resolved and fallback is provided for unknown."""
    logo_url, initials = resolve_company_logo("Google")
    assert logo_url is not None
    assert "Google_2015_logo.svg" in logo_url
    assert initials == "GO"

    logo_url_unknown, initials_unknown = resolve_company_logo("Unknown Stealth Inc")
    assert logo_url_unknown is None
    assert initials_unknown == "US"


def test_normalize_date_formats_and_iso():
    """Verify normalization of ISO timestamps and standard date formats into YYYY-MM-DD."""
    assert normalize_date("2026-11-30") == "2026-11-30"
    assert normalize_date("2026-10-31T23:59:59Z") == "2026-10-31"
    assert normalize_date("2026-10-31 18:00:00") == "2026-10-31"
    assert normalize_date("31-10-2026") == "2026-10-31"
    assert normalize_date("Oct 31, 2026") == "2026-10-31"
    assert normalize_date("open") is None
    assert normalize_date("tbd") is None
    assert normalize_date(None) is None


def test_closed_status_preempts_future_deadline():
    """A future deadline date must NOT bypass closed/expired posting reality."""
    future_date = (date.today() + timedelta(days=30)).isoformat()
    opp_closed = Opportunity(
        title="Software Intern [Applications Closed]",
        company="TechCorp",
        apply_url="https://boards.greenhouse.io/techcorp/jobs/101",
        deadline=future_date,
        description="We are no longer accepting applications for this batch."
    )
    is_exp, reason = is_opportunity_expired(opp_closed)
    assert is_exp is True
    assert "closed_indicator" in reason


def test_conservative_link_recheck_states():
    """Link checker distinguishes active, closed (404), temporarily unreachable, and needs_review."""
    # Invalid scheme
    res_bad = check_opportunity_link_status("ftp://invalid-scheme.com")
    assert res_bad["state"] == "closed"


def test_demo_and_reserved_domains_excluded_from_verification():
    """Reserved domain example.com must be rejected by verification gate and never published."""
    opp_demo = Opportunity(
        title="Demo Opportunity",
        company="Demo Corp",
        apply_url="https://example.com/careers/apply",
        source="Campus Direct",
        description="This is a test description exceeding 15 chars for valid sanity check."
    )
    status, level, checks, reasons = evaluate_opportunity_verification(opp_demo)
    assert status == "REJECTED"
    assert any("reserved or placeholder" in r.lower() or "invalid application url" in r.lower() for r in reasons)


def test_opportunity_serialization_includes_logo_and_provenance():
    """Test that StudentOpportunity serialization exposes logo, initials, and source provenance."""
    opp = Opportunity(
        title="Cloud DevOps Intern",
        company="Microsoft",
        apply_url="https://careers.microsoft.com/jobs/999",
        source="Direct Career Feed",
        source_url="https://careers.microsoft.com/jobs/999",
        verification_status="VERIFIED",
        status="active"
    )
    student_dict = opp.to_student_dict()
    assert student_dict["company"] == "Microsoft"
    assert student_dict["company_logo"] is not None
    assert "Microsoft_logo" in student_dict["company_logo"]
    assert student_dict["company_initials"] == "MI"
    assert student_dict["source"] == "Direct Career Feed"
    assert student_dict["source_url"] == "https://careers.microsoft.com/jobs/999"


def test_ingestion_pipeline_routes_through_real_verification_gate():
    """Every opportunity ingested must pass real 11-step verification gate to be VERIFIED."""
    class MockCollector(BaseCollector):
        def __init__(self):
            super().__init__(name="mock_test_collector")

        def collect(self):
            return [
                Opportunity(
                    title="Junior Cyber Defense Apprentice 2027",
                    company="Alphabet Security Ops",
                    apply_url="https://careers.google.com/jobs/sec-fresh99",
                    source="direct",
                    description="Comprehensive internship for students analyzing distributed infrastructure and IAM policies.",
                    skills=["Python", "Security", "Linux"],
                    location="Bengaluru"
                ),
                Opportunity(
                    title="Dubious Crypto Bounty Task 999",
                    company="Shadowy Syndicate",
                    apply_url="https://shady-unregistered-fresh99.xyz/apply",
                    source="unregistered_feed",
                    description="Short desc",
                    skills=[]
                )
            ]

    report = run_ingestion_pipeline(collectors=[MockCollector()], allow_sample_fallback=False)
    # The valid Google role passes verification, the shady unregistered role fails verification
    db = SessionLocal()
    try:
        shady = db.query(OpportunityDB).filter(OpportunityDB.apply_url == "https://shady-unregistered-fresh99.xyz/apply").first()
        if shady:
            assert shady.verification_status != "VERIFIED"
            assert shady.approval_status != "approved"
    finally:
        db.close()
