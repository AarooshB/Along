from hmac import compare_digest
from os import getenv

from fastapi import FastAPI, Request
from fastapi.exceptions import RequestValidationError
from fastapi.responses import JSONResponse

from .models import GenerationResponse, Problem, ValidationRequest, ValidationResponse
from .problem import ProblemTimeError, prepare
from .solver import generate
from .validation import check

app = FastAPI(title="Along Scheduling API", version="1.0.0")


def error(status: int, code: str, message: str, issues: list[dict[str, str]] | None = None) -> JSONResponse:
    detail = {"code": code, "message": message}
    if issues is not None:
        detail["issues"] = issues
    return JSONResponse(status_code=status, content={"error": detail})


@app.exception_handler(RequestValidationError)
async def invalid_request(_: Request, exc: RequestValidationError) -> JSONResponse:
    issues = [
        {"path": ".".join(map(str, item["loc"][1:])), "message": item["msg"]}
        for item in exc.errors()
    ]
    return error(422, "invalid_input", "Invalid scheduling request.", issues)


@app.exception_handler(ProblemTimeError)
async def invalid_time(_: Request, exc: ProblemTimeError) -> JSONResponse:
    return error(422, "invalid_input", "Invalid local time.", [{"path": exc.path, "message": str(exc)}])


def authorize(request: Request, problem: Problem) -> JSONResponse | None:
    key = getenv("SCHEDULING_API_KEY")
    if key and not compare_digest(request.headers.get("authorization", "").encode(), f"Bearer {key}".encode()):
        return error(401, "permission_denied", "Missing or invalid scheduling API key.")
    company = request.headers.get("x-company-id")
    if company is not None and company != problem.companyId:
        return error(403, "permission_denied", "The scheduling problem is outside the requested company.")
    return None


@app.get("/health")
def health() -> dict[str, bool | str]:
    return {"ok": True, "solver": "cp-sat"}


@app.post("/v1/schedules/generate", response_model=GenerationResponse)
def generate_schedule(problem: Problem, request: Request):
    if denied := authorize(request, problem):
        return denied
    return generate(prepare(problem))


@app.post("/v1/schedules/validate", response_model=ValidationResponse)
def validate_schedule(body: ValidationRequest, request: Request):
    if denied := authorize(request, body.problem):
        return denied
    return ValidationResponse(
        companyId=body.problem.companyId,
        period=body.problem.period,
        validation=check(prepare(body.problem), body.assignments),
    )
