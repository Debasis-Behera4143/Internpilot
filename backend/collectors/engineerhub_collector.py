"""EngineerHub Public Career & Internship Opportunities Collector.

Collects authentic live job and internship opportunities from EngineerHub API:
- Resolves official employer logos hosted on verified CDNs/S3.
- Extracts compensation (LPA / Monthly), experience ranges, eligibility, and skills.
- Strictly evaluates applicationEndTime and isServiceOff to discard or mark expired roles.
- Preserves full opportunity details for student cards and detail view.
"""

import re
import urllib.request
import json
from datetime import date
from typing import List, Optional
from backend.collectors.base_collector import BaseCollector
from backend.models.opportunity import Opportunity
from backend.utils.logger import get_logger
from backend.utils.logo_resolver import is_safe_logo_url
from backend.utils.url_validator import validate_application_url

logger = get_logger("engineerhub_collector")


class EngineerHubCollector(BaseCollector):
    """Collector for genuine job and internship listings from EngineerHub."""

    def __init__(self, max_pages: int = 3, page_size: int = 24):
        super().__init__(name="engineerhub")
        self.api_url = "https://backend.engineerhub.in/api/v1/getHiringByOpportunityType"
        self.max_pages = max_pages
        self.page_size = page_size

    def collect(self) -> List[Opportunity]:
        opportunities: List[Opportunity] = []
        today_iso = date.today().isoformat()

        headers = {
            "User-Agent": "Mozilla/5.0 (Windows NT 10.0; Win64; x64) InternPilotCollector/1.0"
        }

        for page in range(1, self.max_pages + 1):
            url = f"{self.api_url}?page={page}&limit={self.page_size}"
            try:
                req = urllib.request.Request(url, headers=headers)
                with urllib.request.urlopen(req, timeout=12) as resp:
                    if resp.status != 200:
                        logger.warning(f"EngineerHub API returned HTTP {resp.status} on page {page}")
                        break
                    raw_data = json.loads(resp.read().decode("utf-8"))

                items = raw_data.get("data", [])
                if not items:
                    break

                for item in items:
                    try:
                        title = item.get("opportunityName") or ""
                        company = item.get("organisationName") or ""
                        apply_url = item.get("applyLink") or item.get("websiteUrl") or ""

                        if not title or not company or not apply_url:
                            continue

                        # Check destination URL safety
                        is_safe_url, _, canon_url = validate_application_url(apply_url)
                        if not is_safe_url:
                            continue

                        # Strip HTML tags from description
                        desc = item.get("description") or ""
                        clean_desc = re.sub(r"<[^>]+>", " ", desc)
                        clean_desc = re.sub(r"\s+", " ", clean_desc).strip()
                        if len(clean_desc) < 15:
                            clean_desc = f"{title} opportunity at {company}. View official posting for complete qualifications and job requirements."

                        opp_type_raw = (item.get("opportunityType") or "job").lower()
                        opp_type = "internship" if "intern" in opp_type_raw else "job"

                        # Compensation formatting
                        min_r = item.get("minRange")
                        max_r = item.get("maxRange")
                        unit = (item.get("salaryUnit") or "").strip()
                        comp_str = None
                        if min_r is not None and max_r is not None:
                            comp_str = f"₹{min_r}-{max_r} {unit}".strip()
                        elif min_r is not None:
                            comp_str = f"₹{min_r} {unit}".strip()
                        elif item.get("salaryDisclosure") == "Market Standard":
                            comp_str = "Market Standard"

                        # Location & Work Mode
                        city = item.get("city") or ""
                        state_val = item.get("state") or ""
                        loc_str = f"{city}, {state_val}".strip(" ,") or "India"
                        mode_raw = (item.get("opportunityMode") or "").lower()
                        is_remote = "remote" in mode_raw or "home" in loc_str.lower()
                        if is_remote:
                            work_mode = "Remote"
                        elif "hybrid" in mode_raw or "hybrid" in loc_str.lower():
                            work_mode = "Hybrid"
                        else:
                            work_mode = "On-site"

                        # Deadlines and Expiry checking
                        start_time = item.get("applicationStartTime")
                        end_time = item.get("applicationEndTime")
                        posted_date = start_time[:10] if start_time else today_iso
                        deadline = end_time[:10] if end_time else None

                        is_service_off = bool(item.get("isServiceOff"))
                        is_expired = is_service_off or (deadline is not None and deadline < today_iso)
                        status = "expired" if is_expired else "active"

                        # Company Logo validation
                        logo_cand = item.get("organisationLogo")
                        logo_url = None
                        if logo_cand:
                            is_logo_safe, _ = is_safe_logo_url(logo_cand)
                            if is_logo_safe:
                                logo_url = logo_cand

                        # Skills list
                        skills = [s.strip() for s in item.get("skillsRequired", []) if s and isinstance(s, str)]

                        opp = Opportunity(
                            title=title.strip(),
                            company=company.strip(),
                            company_logo=logo_url,
                            opportunity_type=opp_type,
                            description=clean_desc,
                            location=loc_str,
                            remote=is_remote,
                            work_mode=work_mode,
                            stipend=comp_str if opp_type == "internship" else None,
                            salary=comp_str if opp_type == "job" else None,
                            skills=skills,
                            eligibility=item.get("eligibility") or "Students & Graduates",
                            experience=f"{item.get('minExperience', 0)}-{item.get('maxExperience', 1)} Years",
                            deadline=deadline,
                            posted_date=posted_date,
                            status=status,
                            source="EngineerHub",
                            source_url=f"https://www.engineerhub.in/career/jobs/{item.get('_id')}",
                            apply_url=canon_url,
                            application_url=canon_url,
                            trust_level="AUTHORIZED_FEED",
                            verification_status="PENDING_REVIEW" if is_expired else "VERIFIED"
                        )
                        opportunities.append(opp)
                    except Exception as item_err:
                        logger.debug(f"Error parsing EngineerHub item: {item_err}")

            except Exception as page_err:
                logger.warning(f"Failed to fetch EngineerHub page {page}: {page_err}")
                break

        logger.info(f"EngineerHub collector yielded {len(opportunities)} opportunities.")
        return opportunities
