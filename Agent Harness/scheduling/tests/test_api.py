import pytest
from httpx import ASGITransport, AsyncClient

from scheduler import solver
from scheduler.api import app

pytestmark = pytest.mark.anyio
GENERATE = "/v1/schedules/generate"
VALIDATE = "/v1/schedules/validate"


@pytest.fixture
def anyio_backend():
    return "asyncio"


@pytest.fixture
async def client():
    async with AsyncClient(transport=ASGITransport(app=app), base_url="http://scheduler.test") as session:
        yield session


@pytest.fixture
def payload():
    return {
        "companyId": "cafe-a", "timezone": "America/Chicago",
        "period": {"startDate": "2026-11-23", "endDate": "2026-11-29"},
        "operatingHours": [{"day": "monday", "open": "06:30", "close": "17:00"}],
        "employees": [{
            "employeeId": "barista-1", "name": "Sam", "roles": ["Barista"], "maxWeeklyHours": 12,
            "availability": [{"day": "monday", "start": "06:00", "end": "12:00"}],
        }],
        "shifts": [{
            "shiftId": "monday", "date": "2026-11-23", "start": "06:00", "end": "12:00", "requiredEmployees": 1,
            "requirements": [{"role": "Barista", "count": 1}],
        }],
    }


async def test_health_and_valid_generation(client, payload):
    assert (await client.get("/health")).json() == {"ok": True, "solver": "cp-sat"}
    response = await client.post(GENERATE, json=payload, headers={"X-Company-Id": "cafe-a"})
    assert response.status_code == 200
    result = response.json()
    assert result["solverStatus"] == "feasible"
    assert result["validation"]["complete"]
    checked = await client.post(VALIDATE, json={"problem": payload, "assignments": result["assignments"]})
    assert checked.status_code == 200
    assert checked.json()["validation"] == result["validation"]


async def test_invalid_json_is_structured(client):
    response = await client.post(GENERATE, content="{", headers={"Content-Type": "application/json"})
    assert response.status_code == 422
    assert response.json()["error"]["code"] == "invalid_input"


@pytest.mark.parametrize("field, value", [
    ("employees", []), ("shifts", []), ("period", {"startDate": "2026-02-29", "endDate": "2026-03-02"}),
])
async def test_invalid_dates_and_empty_inputs(client, payload, field, value):
    payload[field] = value
    response = await client.post(GENERATE, json=payload)
    assert response.status_code == 422
    assert response.json()["error"]["issues"]


@pytest.mark.parametrize("field", ["employees", "shifts"])
async def test_missing_inputs(client, payload, field):
    del payload[field]
    response = await client.post(GENERATE, json=payload)
    assert response.status_code == 422
    assert response.json()["error"]["issues"][0]["path"] == field


async def test_unknown_employee_is_validation_failure(client, payload):
    assignment = {"employeeId": "unknown", "shiftId": "monday", "requirementIndex": 0}
    response = await client.post(VALIDATE, json={"problem": payload, "assignments": [assignment]})
    assert response.status_code == 200
    validation = response.json()["validation"]
    assert not validation["valid"]
    assert validation["constraintViolations"][0]["code"] == "unknown_employee"


async def test_unauthorized_and_cross_company_calls(client, payload, monkeypatch):
    monkeypatch.setenv("SCHEDULING_API_KEY", "service-test-key")
    assert (await client.post(GENERATE, json=payload)).status_code == 401
    headers = {"Authorization": "Bearer service-test-key", "X-Company-Id": "cafe-b"}
    assert (await client.post(GENERATE, json=payload, headers=headers)).status_code == 403
    assert (await client.post(VALIDATE, json={"problem": payload, "assignments": []}, headers=headers)).status_code == 403
    headers["X-Company-Id"] = "cafe-a"
    assert (await client.post(GENERATE, json=payload, headers=headers)).status_code == 200


async def test_solver_exception_returns_safe_structured_failure(client, payload, monkeypatch):
    def broken(*_, **__):
        raise RuntimeError("details go to the application log")

    monkeypatch.setattr(solver, "solve", broken)
    response = await client.post(GENERATE, json=payload)
    assert response.status_code == 200
    result = response.json()
    assert result["solverStatus"] == "error"
    assert result["draftStatus"] == "none"
    assert result["assignments"] == []
    assert "application log" not in response.text
