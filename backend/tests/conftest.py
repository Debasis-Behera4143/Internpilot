"""Pytest configuration and test authentication setup."""

import os
from pathlib import Path
from shutil import copyfile
from tempfile import TemporaryDirectory

import pytest

# Settings and the database engine are initialized on import. Keep all test
# writes, including uploads and JSON exports, out of the running app's data.
_test_dir = TemporaryDirectory(prefix="internpilot-tests-", ignore_cleanup_errors=True)
_test_data = Path(_test_dir.name)
_project_data = Path(__file__).resolve().parents[2] / "data"
for _name in ("demo_students.json", "demo_opportunities_realistic.csv"):
    copyfile(_project_data / _name, _test_data / _name)

os.environ.update(
    APP_ENV="testing",
    DATA_DIR=str(_test_data),
    DATABASE_URL=f"sqlite:///{(_test_data / 'career_hub.db').as_posix()}",
    PROFILE_PATH=str(_test_data / "profile.json"),
    JOBS_PATH=str(_test_data / "jobs.json"),
    APPLICATIONS_PATH=str(_test_data / "applications.json"),
    SEEN_JOBS_PATH=str(_test_data / "seen_jobs.json"),
    AUTO_INGEST_ON_STARTUP="False",
    AUTO_INGEST_INTERVAL_MINUTES="0",
)

from fastapi.testclient import TestClient
from backend.api.app import app
from backend.database.db import SessionLocal, UserDB, StudentDB, engine
from backend.utils.security import hash_password, create_access_token


def pytest_sessionfinish():
    engine.dispose()
    _test_dir.cleanup()


@pytest.fixture(scope="session", autouse=True)
def setup_test_users():
    """Ensure default test student and test admin users exist in the SQLite database."""
    session = SessionLocal()
    try:
        # Default Student
        default_student_user = session.query(UserDB).filter(UserDB.email == "default_student@example.com").first()
        if not default_student_user:
            default_student_user = UserDB(
                id="default_student",
                email="default_student@example.com",
                password_hash=hash_password("DefaultStudentPass123!"),
                role="STUDENT",
                is_active=True,
            )
            session.merge(default_student_user)
        else:
            default_student_user.password_hash = hash_password("DefaultStudentPass123!")

        # Ensure default student profile exists
        default_student_prof = session.query(StudentDB).filter(StudentDB.id == "default_student").first()
        if not default_student_prof:
            default_student_prof = StudentDB(
                id="default_student",
                user_id="default_student",
                name="Debasis Behera",
                email="default_student@example.com",
                skills='["Python", "PyTorch", "Machine Learning"]',
                preferred_roles='["AI Engineer Intern", "Machine Learning Intern"]',
                preferred_locations='["Remote", "Bengaluru"]',
                remote_preference=True,
            )
            session.add(default_student_prof)

        # Default Admin
        default_admin_user = session.query(UserDB).filter(UserDB.email == "admin@careerhub.local").first()
        if not default_admin_user:
            default_admin_user = UserDB(
                id="default_admin",
                email="admin@careerhub.local",
                password_hash=hash_password("CareerHubAdmin2026!"),
                role="ADMIN",
                is_active=True,
            )
            session.merge(default_admin_user)
        else:
            default_admin_user.password_hash = hash_password("CareerHubAdmin2026!")

        session.commit()
    finally:
        session.close()


@pytest.fixture
def auth_student_token():
    """Generate a valid JWT token for default student."""
    return create_access_token({
        "sub": "default_student",
        "email": "default_student@example.com",
        "role": "STUDENT",
    })


@pytest.fixture
def auth_admin_token():
    """Generate a valid JWT token for default admin."""
    return create_access_token({
        "sub": "default_admin",
        "email": "admin@careerhub.local",
        "role": "ADMIN",
    })


@pytest.fixture
def auth_student_headers(auth_student_token):
    """Authorization header dictionary for default student."""
    return {"Authorization": f"Bearer {auth_student_token}"}


@pytest.fixture
def auth_admin_headers(auth_admin_token):
    """Authorization header dictionary for default admin."""
    return {"Authorization": f"Bearer {auth_admin_token}"}


@pytest.fixture
def authed_client(auth_student_headers):
    """FastAPI TestClient pre-configured with student authorization headers."""
    c = TestClient(app)
    c.headers.update(auth_student_headers)
    return c


@pytest.fixture
def admin_client(auth_admin_headers):
    """FastAPI TestClient pre-configured with admin authorization headers."""
    c = TestClient(app)
    c.headers.update(auth_admin_headers)
    return c
