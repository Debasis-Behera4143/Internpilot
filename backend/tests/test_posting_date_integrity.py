from backend.collectors.normalizer import normalize_opportunity
from backend.models.opportunity import Opportunity


def test_unknown_posting_date_is_not_replaced_with_collection_date():
    job = Opportunity(title="Software Engineer", company="Figma",
                      apply_url="https://job-boards.greenhouse.io/figma/jobs/123",
                      posted_date=None, collected_date="2026-11-29")
    normalized = normalize_opportunity(job)
    assert normalized.posted_date is None
    assert normalized.to_student_dict()["posted_date"] is None


def test_actual_posting_date_survives_normalization():
    job = Opportunity(title="Software Engineer", company="Figma",
                      apply_url="https://job-boards.greenhouse.io/figma/jobs/123",
                      posted_date="2026-11-20", collected_date="2026-11-29")
    assert normalize_opportunity(job).to_student_dict()["posted_date"] == "2026-11-20"
