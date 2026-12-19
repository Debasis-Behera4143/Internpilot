import asyncio
from threading import Event
from unittest.mock import Mock

import requests

from backend.collectors import career_page_collector
from backend.collectors.career_page_collector import CareerPageCollector
from backend.database import db
from backend.services import expiry_service, ingestion_service, opportunity_service, verification_service
from backend.api.routes_opportunities import refresh_opportunities
from backend.services import scheduler_service


def test_background_refresh_joins_active_run_and_reports_completion(monkeypatch):
    for name in ("_ingestion_task", "_run_id", "_last_run_time", "_last_run_result", "_last_error"):
        monkeypatch.setattr(scheduler_service, name, None)
    monkeypatch.setattr(scheduler_service, "_run_history", [])
    release = Event()
    pipeline = Mock(side_effect=lambda: {"found": 4, "verified": 2} if release.wait(5) else {})
    monkeypatch.setattr(ingestion_service, "run_ingestion_pipeline", pipeline)

    async def exercise():
        first = await refresh_opportunities(background=True)
        second = await refresh_opportunities(background=True)
        assert first["status"] == "started"
        assert second == {"status": "running", "run_id": first["run_id"]}
        assert scheduler_service.get_scheduler_status()["is_ingesting"]

        release.set()
        await scheduler_service._ingestion_task
        status = scheduler_service.get_scheduler_status()
        assert not status["is_ingesting"]
        assert status["run_history"][0]["run_id"] == first["run_id"]
        assert status["run_history"][0]["status"] == "success"
        assert status["last_run_result"]["verified"] == 2
        pipeline.assert_called_once()

        pipeline.side_effect = RuntimeError("Feed unavailable")
        failed = await refresh_opportunities(background=True)
        assert failed["run_id"] != first["run_id"]
        await scheduler_service._ingestion_task
        status = scheduler_service.get_scheduler_status()
        assert not status["is_ingesting"]
        assert status["run_history"][0]["run_id"] == failed["run_id"]
        assert status["run_history"][0]["status"] == "error"
        assert status["last_run_result"]["error"] == "Feed unavailable"

    asyncio.run(exercise())


def test_public_board_updates_and_removals(monkeypatch, tmp_path):
    engine = db.create_engine(f"sqlite:///{tmp_path / 'jobs.db'}")
    db.Base.metadata.create_all(engine)
    sessions = db.sessionmaker(bind=engine)
    for module in (db, expiry_service, opportunity_service, verification_service):
        monkeypatch.setattr(module, "SessionLocal", sessions)
    monkeypatch.setattr(ingestion_service, "sync_db_to_json", lambda: None)
    monkeypatch.setattr(expiry_service, "sync_db_to_json", lambda: None)

    url = "https://boards-api.greenhouse.io/v1/boards/figma/jobs"
    collector = CareerPageCollector(targets=[{"company": "Figma", "url": url, "type": "greenhouse_api"}])
    jobs = [
        {
            "id": number,
            "title": "Software Engineer",
            "absolute_url": f"https://job-boards.greenhouse.io/figma/jobs/{number}",
            "location": {"name": city},
            "content": "&lt;p&gt;Build and maintain applications with Python.&lt;/p&gt;",
        }
        for number, city in ((100, "New York"), (200, "San Francisco"))
    ]
    response = Mock()
    response.json.return_value = {"jobs": jobs, "meta": {"total": 2}}
    fetch = Mock(return_value=response)
    monkeypatch.setattr(career_page_collector.requests, "get", fetch)

    def sync():
        return ingestion_service.run_ingestion_pipeline(collectors=[collector], allow_sample_fallback=False)

    def published():
        return opportunity_service.get_all_opportunities(verified_only=True)

    assert sync()["published"] == 2
    first = {job.apply_url: job.id for job in published()}
    assert len(first) == 2
    assert all("Python" in job.skills and job.experience == "Not specified" for job in published())

    fetch.side_effect = requests.Timeout("Employer board timed out")
    assert sync()["errors"]
    assert {job.apply_url: job.id for job in published()} == first

    fetch.side_effect = None
    jobs[0]["content"] = "Build and maintain applications with React."
    response.json.return_value = {"jobs": jobs[:1], "meta": {"total": 2}}
    assert sync()["closed"] == 0
    assert len(published()) == 2

    response.json.return_value = {"jobs": jobs[:1], "meta": {"total": 1}}
    assert sync()["closed"] == 1
    (remaining,) = published()
    assert remaining.id == first[jobs[0]["absolute_url"]]
    assert remaining.description == jobs[0]["content"]
    assert "React" in remaining.skills
    assert sync()["saved"] == 0

    response.json.return_value = {"jobs": jobs, "meta": {"total": 2}}
    assert sync()["saved"] == 0
    assert {job.apply_url: job.id for job in published()} == first

    with sessions() as session:
        row = session.get(db.OpportunityDB, remaining.id)
        row.approval_status = "pending"
        session.commit()
    sync()
    with sessions() as session:
        assert session.get(db.OpportunityDB, remaining.id).approval_status == "pending"
