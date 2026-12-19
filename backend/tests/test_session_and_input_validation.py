"""Regression checks for cookie sessions, account boundaries, and API input constraints."""

from fastapi.testclient import TestClient

from backend.api.app import app


def test_session_cookie_requires_browser_request_header():
    client = TestClient(app)
    login = client.post("/api/auth/login", json={
        "email": "default_student@example.com", "password": "DefaultStudentPass123!",
    })
    assert login.status_code == 200
    attributes = login.headers["set-cookie"].lower()
    assert "httponly" in attributes and "samesite=lax" in attributes
    session = client.get("/api/auth/me")
    assert session.status_code == 200
    assert "no-store" in session.headers["Cache-Control"]
    assert client.post("/api/auth/logout").status_code == 403
    assert client.post("/api/auth/logout", headers={"X-InternPilot-Request": "1"}).status_code == 200
    assert client.get("/api/auth/me").status_code == 401
    assert client.get("/api/auth/me", headers={
        "Authorization": f"Bearer {login.json()['access_token']}",
    }).status_code == 401


def test_auth_validation_does_not_echo_password():
    password = "test confidential password"
    response = TestClient(app).post("/api/auth/register", json={
        "email": "invalid-address", "name": "  ",
        "password": password, "confirm_password": "sample-7",
    })
    assert response.status_code == 422
    assert password not in response.text
    assert "sample-7" not in response.text
    assert {error["loc"][-1] for error in response.json()["detail"]} >= {
        "email", "name", "confirm_password",
    }


def test_google_requires_a_credential():
    response = TestClient(app).post("/api/auth/google", json={})
    assert response.status_code == 422


def test_invalid_listing_filters_return_field_errors():
    response = TestClient(app).get("/api/opportunities", params={
        "sort_by": "unknown", "work_mode": "unknown", "posted_within_days": 0, "page": 0,
    })
    assert response.status_code == 422
    assert {error["loc"][-1] for error in response.json()["detail"]} == {
        "sort_by", "work_mode", "posted_within_days", "page",
    }


def test_invalid_tracker_fields_rejected(authed_client):
    response = authed_client.post("/api/applications", json={
        "company": "  ", "role": "Developer", "status": "Unknown",
        "apply_url": "invalid URL",
    })
    assert response.status_code == 422
    assert {error["loc"][-1] for error in response.json()["detail"]} == {
        "company", "status", "apply_url",
    }


def test_tracker_records_stay_with_their_owner(authed_client, admin_client):
    created = authed_client.post("/api/applications", json={
        "company": "Northgate Labs", "role": "Developer", "notes": "Private notes",
    })
    assert created.status_code == 200
    application_id = created.json()["id"]
    path = f"/api/applications/{application_id}"

    listed = admin_client.get("/api/applications")
    assert listed.status_code == 200
    assert application_id not in {record["id"] for record in listed.json()}
    assert admin_client.patch(path, json={"status": "Interviewing"}).status_code == 404
    assert admin_client.delete(path).status_code == 404
    assert authed_client.patch(path, json={"status": "Interviewing"}).status_code == 200
    assert authed_client.delete(path).status_code == 204
    assert application_id not in {record["id"] for record in authed_client.get("/api/applications").json()}


def test_profile_fields_and_resume_reference_are_validated(authed_client):
    bad_profile = authed_client.put("/api/student", json={
        "name": "  ", "email": "missing-domain", "graduation_year": 1000, "cgpa": 11,
    })
    assert bad_profile.status_code == 422
    assert {error["loc"][-1] for error in bad_profile.json()["detail"]} == {
        "name", "email", "graduation_year", "cgpa",
    }
    bad_reference = authed_client.put("/api/student", json={
        "name": "Test Student", "resume_path": "unsupported.pdf",
    })
    assert bad_reference.status_code == 422


def test_compensation_sort_compares_monthly_and_annual_inr():
    from backend.services.opportunity_service import _annual_inr

    assert _annual_inr("\u20b935,000/month", monthly_default=True) == 420_000
    assert _annual_inr("3.5\u20134.5 LPA", monthly_default=False) == 350_000
    assert _annual_inr("USD 70,000/year", monthly_default=False) == 0


def test_bookmark_endpoints_require_authentication():
    client = TestClient(app)
    assert client.get("/api/opportunities/saved").status_code == 401
    assert client.get("/api/opportunities/saved/ids").status_code == 401
    assert client.post("/api/opportunities/example/save").status_code == 401
    assert client.delete("/api/opportunities/example/save").status_code == 401


def test_google_login_uses_verified_subject_without_linking_local_accounts(monkeypatch):
    from backend.api import routes_auth

    claims = {
        "sub": "google-subject-for-regression-test",
        "email": "federated-student@example.test",
        "email_verified": True,
        "name": "Federated Student",
    }
    monkeypatch.setattr(routes_auth, "_verify_google_token", lambda credential: claims.copy())
    client = TestClient(app)
    credential = {"credential": "mocked-provider-response"}
    first_login = client.post("/api/auth/google", json=credential)
    assert first_login.status_code == 200
    assert first_login.json()["is_new_user"] is True
    assert first_login.json()["user"]["role"] == "STUDENT"

    # A provider email change does not move the Google subject to a different account.
    claims["email"] = "default_student@example.com"
    again = client.post("/api/auth/google", json=credential)
    assert again.status_code == 200
    assert again.json()["user"]["id"] == first_login.json()["user"]["id"]

    claims["sub"] = "another-google-subject"
    assert client.post("/api/auth/google", json=credential).status_code == 409
    claims["email_verified"] = False
    assert client.post("/api/auth/google", json=credential).status_code == 401
