#!/usr/bin/env python3
"""Fetch raw AI scaling datasets from Epoch AI (CC-BY) and optional FRED CPI.

Usage:
    python3 pipeline/fetch.py
"""

from __future__ import annotations

import json
import sys
import urllib.error
import urllib.request
from datetime import datetime, timezone
from pathlib import Path

ROOT_DIR = Path(__file__).resolve().parent.parent
RAW_DIR = ROOT_DIR / "data" / "raw"

FEEDS: dict[str, dict[str, str | bool]] = {
    "notable_ai_models.csv": {
        "url": "https://epoch.ai/data/notable_ai_models.csv",
        "source": "Epoch AI – Data on AI Models (Notable)",
        "license": "CC-BY 4.0",
        "required": True,
    },
    "all_ai_models.csv": {
        "url": "https://epoch.ai/data/all_ai_models.csv",
        "source": "Epoch AI – Data on AI Models (All)",
        "license": "CC-BY 4.0",
        "required": True,
    },
    "ml_hardware.csv": {
        "url": "https://epoch.ai/data/ml_hardware.csv",
        "source": "Epoch AI – Data on Machine Learning Hardware",
        "license": "CC-BY 4.0",
        "required": True,
    },
    "ai_chip_sales_timelines_by_chip.csv": {
        "url": "https://epoch.ai/data/ai_chip_sales_timelines_by_chip.csv",
        "source": "Epoch AI – Data on AI Chip Sales (Timelines by Chip)",
        "license": "CC-BY 4.0",
        "required": True,
    },
    "ai_chip_sales_chip_types.csv": {
        "url": "https://epoch.ai/data/ai_chip_sales_chip_types.csv",
        "source": "Epoch AI – Data on AI Chip Sales (Chip Types)",
        "license": "CC-BY 4.0",
        "required": True,
    },
    "fred_cpiaucsl.csv": {
        "url": "https://fred.stlouisfed.org/graph/fredgraph.csv?id=CPIAUCSL",
        "source": "FRED – US CPI-U All Urban Consumers (CPIAUCSL)",
        "license": "Public Domain",
        "required": False,
    },
    "wb_gdp_growth.json": {
        "url": "https://api.worldbank.org/v2/country/WLD/indicator/NY.GDP.MKTP.KD.ZG?format=json&date=2019:2026&per_page=50",
        "source": "World Bank WDI – Real World GDP Growth (annual %, MER)",
        "license": "CC-BY 4.0",
        "required": False,
    },
    "wb_gdp_pc_growth.json": {
        "url": "https://api.worldbank.org/v2/country/WLD/indicator/NY.GDP.PCAP.KD.ZG?format=json&date=2019:2026&per_page=50",
        "source": "World Bank WDI – Real World GDP per Capita Growth (annual %)",
        "license": "CC-BY 4.0",
        "required": False,
    },
    "wb_gdp_nom_usd.json": {
        "url": "https://api.worldbank.org/v2/country/WLD/indicator/NY.GDP.MKTP.CD?format=json&date=2019:2026&per_page=50",
        "source": "World Bank WDI – Nominal World GDP (current USD)",
        "license": "CC-BY 4.0",
        "required": False,
    },
    "wb_gdp_const_usd.json": {
        "url": "https://api.worldbank.org/v2/country/WLD/indicator/NY.GDP.MKTP.KD?format=json&date=2019:2026&per_page=50",
        "source": "World Bank WDI – Real World GDP (constant 2015 USD)",
        "license": "CC-BY 4.0",
        "required": False,
    },
    "wb_gdp_ppp_const.json": {
        "url": "https://api.worldbank.org/v2/country/WLD/indicator/NY.GDP.MKTP.PP.KD?format=json&date=2019:2026&per_page=50",
        "source": "World Bank WDI – Real World GDP, PPP (constant 2021 intl $)",
        "license": "CC-BY 4.0",
        "required": False,
    },
    "wb_gdp_per_worker.json": {
        "url": "https://api.worldbank.org/v2/country/WLD/indicator/SL.GDP.PCAP.EM.KD?format=json&date=2019:2026&per_page=50",
        "source": "World Bank WDI – Global GDP per Person Employed (constant 2021 PPP $)",
        "license": "CC-BY 4.0",
        "required": False,
    },
    "frbsf_quarterly_tfp.xlsx": {
        "url": "https://www.frbsf.org/wp-content/uploads/quarterly_tfp.xlsx",
        "source": "Federal Reserve Bank of San Francisco – Quarterly Utilization-Adjusted TFP (Fernald)",
        "license": "Public / FRBSF Research Data",
        "required": False,
    },
}


def download_file(url: str, dest: Path, timeout: int = 30) -> int:
    req = urllib.request.Request(
        url,
        headers={
            "User-Agent": "ai-scaling-inputs-pipeline/1.0 (+https://github.com/jphua-agent/ai-scaling-inputs)"
        },
    )
    with urllib.request.urlopen(req, timeout=timeout) as resp:
        data = resp.read()
    dest.write_bytes(data)
    return len(data)


def main() -> int:
    RAW_DIR.mkdir(parents=True, exist_ok=True)
    manifest: dict[str, object] = {
        "fetched_at_utc": datetime.now(timezone.utc).isoformat(),
        "feeds": {},
    }

    failed_required: list[str] = []
    for filename, meta in FEEDS.items():
        url = str(meta["url"])
        dest = RAW_DIR / filename
        required = bool(meta["required"])
        timeout = 30 if required else 10
        try:
            nbytes = download_file(url, dest, timeout=timeout)
            print(f"[OK] {filename:<40} {nbytes:>10,} bytes  <- {url}")
            manifest["feeds"][filename] = {
                **meta,
                "status": "ok",
                "bytes": nbytes,
            }
        except (urllib.error.URLError, TimeoutError, OSError) as exc:
            status = "error" if required else "fallback"
            print(f"[{status.upper()}] {filename:<40} ({exc})")
            manifest["feeds"][filename] = {
                **meta,
                "status": status,
                "error": str(exc),
            }
            if required:
                failed_required.append(filename)

    manifest_path = RAW_DIR / "fetch_manifest.json"
    manifest_path.write_text(json.dumps(manifest, indent=2) + "\n", encoding="utf-8")
    print(f"\nManifest written to {manifest_path}")

    if failed_required:
        print(f"ERROR: Required feeds failed: {', '.join(failed_required)}", file=sys.stderr)
        return 1
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
