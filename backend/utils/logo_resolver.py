"""Secure Company Logo Resolver and Validator Module.

Validates logo URL schemes and hosts, prohibiting internal networks and SSRF vectors.
Resolves official logos from trusted CDN / domain sources without hallucinating.
Provides polished initials fallback metadata when a logo is unavailable.
"""

import re
import urllib.parse
from typing import Optional, Dict, Any, Tuple
from backend.utils.url_validator import is_hostname_safe

# Curated, trusted domains from which company logos may be safely served
TRUSTED_LOGO_DOMAINS = {
    "logo.clearbit.com",
    "img.logo.dev",
    "unavatar.io",
    "icons.duckduckgo.com",
    "upload.wikimedia.org",
    "raw.githubusercontent.com",
    "avatars.githubusercontent.com",
    "cdn.jsdelivr.net",
    "res.cloudinary.com"
}

# Known enterprise official logo mappings for verified high-volume recruiters
KNOWN_COMPANY_LOGOS: Dict[str, str] = {
    "google": "https://upload.wikimedia.org/wikipedia/commons/2/2f/Google_2015_logo.svg",
    "microsoft": "https://upload.wikimedia.org/wikipedia/commons/9/96/Microsoft_logo_%282012%29.svg",
    "amazon": "https://upload.wikimedia.org/wikipedia/commons/a/a9/Amazon_logo.svg",
    "apple": "https://upload.wikimedia.org/wikipedia/commons/f/fa/Apple_logo_black.svg",
    "meta": "https://upload.wikimedia.org/wikipedia/commons/7/7b/Meta_Platforms_Inc._logo.svg",
    "netflix": "https://upload.wikimedia.org/wikipedia/commons/0/08/Netflix_2015_logo.svg",
    "tcs": "https://upload.wikimedia.org/wikipedia/commons/b/b1/Tata_Consultancy_Services_Logo.svg",
    "infosys": "https://upload.wikimedia.org/wikipedia/commons/9/95/Infosys_logo.svg",
    "wipro": "https://upload.wikimedia.org/wikipedia/commons/a/a0/Wipro_Logo_RGB.svg",
    "accenture": "https://upload.wikimedia.org/wikipedia/commons/c/cd/Accenture.svg",
    "capgemini": "https://upload.wikimedia.org/wikipedia/commons/9/9d/Capgemini_201x_logo.svg",
    "cognizant": "https://upload.wikimedia.org/wikipedia/commons/4/43/Cognizant_logo_2022.svg",
    "ibm": "https://upload.wikimedia.org/wikipedia/commons/5/51/IBM_logo.svg",
    "intel": "https://upload.wikimedia.org/wikipedia/commons/7/7d/Intel_logo_%282020%29.svg",
    "nvidia": "https://upload.wikimedia.org/wikipedia/commons/2/21/Nvidia_logo.svg",
    "adobe": "https://upload.wikimedia.org/wikipedia/commons/5/5f/Adobe_Corporate_Horizontal_Red_HEX.svg",
    "salesforce": "https://upload.wikimedia.org/wikipedia/commons/f/f9/Salesforce.com_logo.svg",
    "oracle": "https://upload.wikimedia.org/wikipedia/commons/5/50/Oracle_logo.svg",
    "cisco": "https://upload.wikimedia.org/wikipedia/commons/0/08/Cisco_logo_blue_2016.svg",
    "uber": "https://upload.wikimedia.org/wikipedia/commons/c/cc/Uber_logo_2018.png",
    "swiggy": "https://upload.wikimedia.org/wikipedia/en/1/12/Swiggy_logo.svg",
    "zomato": "https://upload.wikimedia.org/wikipedia/commons/b/bd/Zomato_Logo.svg",
    "flipkart": "https://upload.wikimedia.org/wikipedia/en/7/7a/Flipkart_logo.svg",
    "paytm": "https://upload.wikimedia.org/wikipedia/commons/2/24/Paytm_Logo_%28standalone%29.svg",
    "razorpay": "https://upload.wikimedia.org/wikipedia/commons/8/89/Razorpay_logo.svg",
    "phonepe": "https://upload.wikimedia.org/wikipedia/commons/7/71/PhonePe_Logo.svg",
    "github": "https://upload.wikimedia.org/wikipedia/commons/c/c2/GitHub_Invertocat_Logo.svg"
}


def is_safe_logo_url(url: Optional[str]) -> Tuple[bool, Optional[str]]:
    """Validate that a logo URL uses https, has a safe domain, and does not pose an SSRF risk."""
    if not url or not isinstance(url, str):
        return False, "Logo URL is empty"
    clean = url.strip()
    try:
        parsed = urllib.parse.urlparse(clean)
    except Exception:
        return False, "Malformed URL"

    if parsed.scheme != "https":
        return False, "Logo URL must use HTTPS scheme"

    host = (parsed.hostname or "").lower()
    if not host or "." not in host:
        return False, "Invalid logo hostname"

    # Check for private/loopback/cloud metadata SSRF hosts
    is_safe, msg = is_hostname_safe(host)
    if not is_safe:
        return False, f"Unsafe logo host ({msg})"

    # Only permit trusted CDN/logo providers, or official company domains with image extensions
    is_trusted_cdn = host in TRUSTED_LOGO_DOMAINS or any(host.endswith("." + d) for d in TRUSTED_LOGO_DOMAINS)
    valid_ext = any(parsed.path.lower().endswith(ext) for ext in (".png", ".jpg", ".jpeg", ".svg", ".webp", ".ico"))

    if is_trusted_cdn or valid_ext:
        return True, None

    return False, "Logo URL does not point to a trusted CDN or recognized image file"


def get_company_initials(company: Optional[str]) -> str:
    """Compute a 1-2 character initials fallback for avatar display."""
    if not company or company.strip().lower() in ("", "unknown", "n/a", "na", "not specified"):
        return "IP"
    words = re.findall(r"[A-Za-z0-9]+", company.strip())
    if not words:
        return "IP"
    if len(words) == 1:
        return words[0][:2].upper()
    return (words[0][0] + words[1][0]).upper()


def resolve_company_logo(
    company: Optional[str],
    existing_logo_url: Optional[str] = None,
    company_url: Optional[str] = None
) -> Tuple[Optional[str], str]:
    """Resolve official logo URL if safely valid, otherwise return (None, initials)."""
    initials = get_company_initials(company)

    # 1. Check existing_logo_url if provided and safe
    if existing_logo_url:
        is_safe, _ = is_safe_logo_url(existing_logo_url)
        if is_safe:
            return existing_logo_url.strip(), initials

    # 2. Check curated known enterprise logos
    if company:
        key = company.strip().lower()
        if key in KNOWN_COMPANY_LOGOS:
            return KNOWN_COMPANY_LOGOS[key], initials
        for k, v in KNOWN_COMPANY_LOGOS.items():
            if k in key or key in k:
                return v, initials

    return None, initials
