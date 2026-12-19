"""FastAPI application entrypoint for AI-Powered Student Career & Opportunity Hub."""

from pathlib import Path
from contextlib import asynccontextmanager
from fastapi import FastAPI, Request, Depends, HTTPException, status
from fastapi.middleware.cors import CORSMiddleware
from fastapi.staticfiles import StaticFiles
from fastapi.responses import FileResponse, RedirectResponse
from sqlalchemy.orm import Session

from backend.utils.config import settings
from backend.database.db import SessionLocal, UserDB, get_db
from backend.database.sync import sync_json_to_db
from backend.api.routes_auth import router as auth_router
from backend.api.routes_admin import router as admin_router
from backend.api.routes_opportunities import router as opps_router
from backend.api.routes_students import router as student_router, plural_router as students_router
from backend.api.routes_matching import router as matching_router
from backend.api.routes_tracker import router as tracker_router


from backend.services.scheduler_service import start_background_scheduler, stop_background_scheduler


from backend.utils.logger import get_logger
logger = get_logger("app")

async def _async_background_data_sync():
    """Run JSON to DB sync asynchronously so it never delays web server readiness."""
    import asyncio
    try:
        logger.info("[BACKGROUND] Starting JSON-to-DB database synchronization...")
        await asyncio.to_thread(sync_json_to_db)
        logger.info("[BACKGROUND] Database synchronization completed.")
    except Exception as e:
        logger.error(f"[BACKGROUND] Error in background data synchronization: {e}", exc_info=True)


@asynccontextmanager
async def lifespan(app: FastAPI):
    """Ensure fast startup: minimal database init, immediate yield for health check, and async background operations."""
    import asyncio
    logger.info("[STARTUP] FastAPI application initializing...")
    
    # 1. Lightweight DB & admin check
    try:
        from backend.database.db import init_db
        init_db()
        logger.info("[STARTUP] Database schema ready.")
    except Exception as e:
        logger.error(f"[STARTUP] Error during minimal database setup: {e}", exc_info=True)

    # 2. Start non-blocking background tasks
    asyncio.create_task(_async_background_data_sync())
    start_background_scheduler()
    logger.info("[STARTUP] Application ready. Yielding for HTTP traffic.")

    try:
        yield
    finally:
        logger.info("[SHUTDOWN] Application shutting down...")
        stop_background_scheduler()


app = FastAPI(
    title="AI-Powered Student Career & Opportunity Hub",
    description="Intelligent platform aggregating, matching, ranking, and tracking student internship and career opportunities.",
    version="1.0.0",
    lifespan=lifespan,
)

from fastapi.responses import FileResponse, RedirectResponse, JSONResponse
from fastapi.exceptions import RequestValidationError

# Include Security Headers & Rate Limiting Middleware
from backend.api.middleware import SecurityHeadersMiddleware
app.add_middleware(SecurityHeadersMiddleware)

@app.exception_handler(RequestValidationError)
async def validation_error_handler(_request: Request, exc: RequestValidationError):
    # Return field names and messages without echoing submitted passwords or tokens.
    errors = [{key: error[key] for key in ("loc", "msg", "type")} for error in exc.errors()]
    return JSONResponse(status_code=422, content={"detail": errors})


@app.exception_handler(Exception)
async def api_global_exception_handler(request: Request, exc: Exception):
    """Ensure any unhandled exception on API endpoints returns standard structured JSON, never empty or HTML."""
    if request.url.path.startswith("/api"):
        logger.error(f"[API ERROR] Unhandled exception on {request.url.path}: {exc}", exc_info=True)
        return JSONResponse(
            status_code=500,
            content={"detail": "An internal server error occurred while processing your request. Please try again shortly."}
        )
    # Re-raise for Starlette standard error handling on non-API routes
    raise exc

# Enable CORS safely:
# For production same-origin serving and local development without wildcard credentials violation
cors_origins = [
    "http://localhost:8000",
    "http://127.0.0.1:8000",
    "http://localhost:3000",
    "https://internpilot-jql6.onrender.com",
    "https://internpilot-jl6l.onrender.com",
]
if settings.APP_ENV == "development":
    cors_origins.append("*")

app.add_middleware(
    CORSMiddleware,
    allow_origins=cors_origins if "*" not in cors_origins else ["*"],
    allow_credentials=False,
    allow_methods=["GET", "POST", "PUT", "DELETE", "OPTIONS", "PATCH"],
    allow_headers=["*"],
)

# Include API routers
app.include_router(auth_router)
app.include_router(admin_router)
app.include_router(opps_router)
app.include_router(student_router)
app.include_router(students_router)
app.include_router(matching_router)
app.include_router(tracker_router)


@app.get("/api/health", tags=["Health"])
def health_check():
    """Immediate, non-blocking health check endpoint."""
    return {
        "status": "healthy",
        "app": settings.APP_NAME,
        "environment": settings.APP_ENV,
    }


# Robust Frontend Directory Resolution
def get_frontend_dir() -> Path:
    """Resolve frontend directory across varied working directories or deployment environments."""
    candidates = [
        settings.ROOT_DIR / "frontend",
        Path(__file__).resolve().parent.parent.parent / "frontend",
        Path.cwd() / "frontend",
    ]
    for candidate in candidates:
        if candidate.exists() and (candidate / "index.html").exists():
            return candidate
    # Default fallback to settings.ROOT_DIR / "frontend"
    return settings.ROOT_DIR / "frontend"

frontend_dir = get_frontend_dir()
if frontend_dir.exists():
    app.mount("/static", StaticFiles(directory=str(frontend_dir)), name="static")


def _serve_index_file():
    """Helper to serve frontend index.html or fallback diagnostic message."""
    idx = get_frontend_dir() / "index.html"
    if idx.exists():
        return FileResponse(str(idx))
    return {"message": f"Welcome to {settings.APP_NAME} API. Visit /docs for Swagger UI."}


@app.get("/", include_in_schema=False)
def serve_frontend_index():
    return _serve_index_file()


@app.get("/admin", include_in_schema=False)
@app.get("/admin/{full_path:path}", include_in_schema=False)
def serve_admin_portal(
    request: Request,
    db: Session = Depends(get_db)
):
    """Enforce backend authentication and authorization for /admin access."""
    from backend.api.deps import get_current_user_optional
    user = get_current_user_optional(request, token=None, db=db)
    
    # If unauthenticated, redirect to login page with clear feedback or reject
    accept_header = request.headers.get("accept", "")
    if not user:
        if "text/html" in accept_header or not accept_header:
            return RedirectResponse(url="/?auth=login&redirect=/admin&error=unauthorized", status_code=302)
        raise HTTPException(
            status_code=status.HTTP_401_UNAUTHORIZED,
            detail="Authentication required to access admin portal",
            headers={"WWW-Authenticate": "Bearer"},
        )

    # If authenticated but not an ADMIN, return 403 Forbidden immediately
    if user.role != "ADMIN":
        if "text/html" in accept_header or not accept_header:
            raise HTTPException(
                status_code=status.HTTP_403_FORBIDDEN,
                detail="Forbidden: Admin privileges required to access this resource"
            )
        raise HTTPException(
            status_code=status.HTTP_403_FORBIDDEN,
            detail="Forbidden: Admin privileges required"
        )

    # Authorized Admin: serve the application with admin context
    return _serve_index_file()


# SPA Fallback for direct browser URLs (e.g. /login, /register, /dashboard, /opportunities, /applications, /profile)
@app.get("/{full_path:path}", include_in_schema=False)
def serve_spa_fallback(full_path: str, request: Request, db: Session = Depends(get_db)):
    """Serve SPA index.html for frontend routes while preserving 404 for nonexistent API routes."""
    # Do NOT swallow API routes or documentation
    clean_path = full_path.strip("/")
    if clean_path.startswith("api/") or clean_path == "api":
        raise HTTPException(status_code=status.HTTP_404_NOT_FOUND, detail="API endpoint not found")
    if clean_path in ("docs", "redoc", "openapi.json"):
        raise HTTPException(status_code=status.HTTP_404_NOT_FOUND, detail="Resource not found")
    
    # Protect /admin routes via RBAC
    if clean_path == "admin" or clean_path.startswith("admin/"):
        return serve_admin_portal(request, db)

    # Check if a static file in frontend directory was requested directly
    frontend_root = get_frontend_dir().resolve()
    frontend_target = (frontend_root / clean_path).resolve()
    if frontend_target.is_relative_to(frontend_root) and frontend_target.is_file() and not clean_path.endswith(".py"):
        return FileResponse(str(frontend_target))

    return _serve_index_file()


