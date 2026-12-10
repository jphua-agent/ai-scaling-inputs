#!/usr/bin/env python3
"""Normalize Epoch AI, FRED CPI, and curated backfill CSVs into dashboard JSON.

Usage:
    python3 pipeline/build_dataset.py
"""

from __future__ import annotations

import csv
import json
import math
import xml.etree.ElementTree as ET
import zipfile
from collections import defaultdict
from datetime import datetime, timezone
from pathlib import Path
from typing import Any

ROOT_DIR = Path(__file__).resolve().parent.parent
RAW_DIR = ROOT_DIR / "data" / "raw"
CURATED_DIR = ROOT_DIR / "data" / "curated"
PROCESSED_DIR = ROOT_DIR / "data" / "processed"
DASHBOARD_DIR = ROOT_DIR / "dashboard"

MIN_YEAR = 2020
BASE_USD_YEAR = 2026


def parse_float(val: Any) -> float | None:
    if val is None:
        return None
    s = str(val).strip().replace(",", "").replace("$", "")
    if not s or s.lower() in ("nan", "none", "null", "n/a"):
        return None
    try:
        v = float(s)
        return v if math.isfinite(v) else None
    except ValueError:
        return None


def parse_bool(val: Any) -> bool:
    return str(val or "").strip().lower() in ("true", "1", "yes", "checked")


def date_to_decimal_year(date_str: str) -> float | None:
    s = (date_str or "").strip()
    if len(s) < 4:
        return None
    try:
        if len(s) == 4:
            dt = datetime(int(s), 7, 1)
        elif len(s) == 7:
            dt = datetime(int(s[:4]), int(s[5:7]), 15)
        else:
            dt = datetime.strptime(s[:10], "%Y-%m-%d")
        year_start = datetime(dt.year, 1, 1)
        next_year = datetime(dt.year + 1, 1, 1)
        frac = (dt - year_start).total_seconds() / (next_year - year_start).total_seconds()
        return round(dt.year + frac, 4)
    except ValueError:
        return None


def date_to_quarter_label(date_str: str) -> str:
    year = int(date_str[:4])
    month = int(date_str[5:7])
    q = (month - 1) // 3 + 1
    return f"{year} Q{q}"


def quarter_to_midpoint_year(quarter: str) -> float:
    parts = quarter.split()
    year = int(parts[0])
    q = int(parts[1].replace("Q", ""))
    return round(year + (q - 0.5) / 4.0, 4)


def fit_log_linear_trend(points: list[tuple[float, float]]) -> dict[str, Any] | None:
    """Fit log10(y) = a + b * x and return annual multiplier, CAGR, doubling time, R^2."""
    valid = [(x, math.log10(y)) for x, y in points if x is not None and y is not None and y > 0]
    n = len(valid)
    if n < 3:
        return None

    mean_x = sum(x for x, _ in valid) / n
    mean_y = sum(ly for _, ly in valid) / n
    sxx = sum((x - mean_x) ** 2 for x, _ in valid)
    if sxx <= 1e-12:
        return None

    sxy = sum((x - mean_x) * (ly - mean_y) for x, ly in valid)
    slope = sxy / sxx  # orders of magnitude (log10) per year
    intercept = mean_y - slope * mean_x

    ss_tot = sum((ly - mean_y) ** 2 for _, ly in valid)
    ss_res = sum((ly - (intercept + slope * x)) ** 2 for x, ly in valid)
    r2 = 1.0 - (ss_res / ss_tot) if ss_tot > 1e-12 else 0.0

    annual_factor = 10 ** slope
    cagr_pct = (annual_factor - 1.0) * 100.0
    doubling_years = (math.log10(2.0) / slope) if slope > 1e-9 else None

    min_x = min(x for x, _ in valid)
    max_x = max(x for x, _ in valid)

    return {
        "n": n,
        "slope_oom_per_year": round(slope, 4),
        "intercept_log10": round(intercept, 4),
        "annual_factor": round(annual_factor, 3),
        "cagr_pct": round(cagr_pct, 1),
        "doubling_years": round(doubling_years, 2) if doubling_years is not None else None,
        "doubling_months": round(doubling_years * 12.0, 1) if doubling_years is not None else None,
        "r2": round(r2, 3),
        "x_start": round(min_x, 4),
        "x_end": round(max_x, 4),
        "y_start": 10 ** (intercept + slope * min_x),
        "y_end": 10 ** (intercept + slope * max_x),
    }


def compute_frontier_envelope(
    records: list[dict[str, Any]], x_key: str, y_key: str
) -> list[dict[str, Any]]:
    """Return strictly increasing frontier envelope points ordered by x_key."""
    valid = [
        r for r in records if r.get(x_key) is not None and r.get(y_key) is not None and r[y_key] > 0
    ]
    valid.sort(key=lambda r: (r[x_key], -r[y_key]))
    envelope: list[dict[str, Any]] = []
    best = -1.0
    for r in valid:
        val = float(r[y_key])
        if val > best:
            best = val
            envelope.append(r)
    return envelope


def load_cpi_deflator() -> tuple[dict[int, float], str]:
    """Load annual average US CPI-U from live FRED CSV with curated fallback."""
    curated_cpi: dict[int, float] = {}
    with open(CURATED_DIR / "us_cpi_u_annual.csv", newline="", encoding="utf-8") as f:
        for row in csv.DictReader(f):
            yr = int(row["year"])
            val = parse_float(row["cpi_u_annual_avg"])
            if val:
                curated_cpi[yr] = val

    fred_path = RAW_DIR / "fred_cpiaucsl.csv"
    if fred_path.exists():
        by_year: dict[int, list[float]] = defaultdict(list)
        with open(fred_path, newline="", encoding="utf-8") as f:
            reader = csv.reader(f)
            next(reader, None)
            for parts in reader:
                if len(parts) >= 2 and len(parts[0]) >= 4:
                    yr = int(parts[0][:4])
                    val = parse_float(parts[1])
                    if val and yr >= 2010:
                        by_year[yr].append(val)
        if by_year:
            merged = dict(curated_cpi)
            for yr, vals in by_year.items():
                merged[yr] = round(sum(vals) / len(vals), 2)
            return merged, "FRED CPIAUCSL (live)"

    return curated_cpi, "BLS / Minneapolis Fed CPI-U (curated fallback)"


def inflate_to_base_usd(amount: float | None, from_year: int, cpi: dict[int, float]) -> float | None:
    if amount is None:
        return None
    base_cpi = cpi.get(BASE_USD_YEAR) or cpi[max(cpi)]
    src_cpi = cpi.get(from_year) or cpi.get(min(cpi, key=lambda y: abs(y - from_year)))
    if not src_cpi:
        return amount
    return amount * (base_cpi / src_cpi)


def build_models_datasets(cpi: dict[int, float]) -> tuple[dict[str, Any], dict[str, Any]]:
    compute_records: list[dict[str, Any]] = []
    cost_records: list[dict[str, Any]] = []

    with open(RAW_DIR / "notable_ai_models.csv", newline="", encoding="utf-8") as f:
        for row in csv.DictReader(f):
            pub_date = (row.get("Publication date") or "").strip()
            x_year = date_to_decimal_year(pub_date)
            if x_year is None or x_year < MIN_YEAR:
                continue

            model = (row.get("Model") or "").strip()
            org = (row.get("Organization") or "Unknown").strip()
            domain = (row.get("Domain") or "").strip()
            confidence = (row.get("Confidence") or "Unverified").strip() or "Unverified"
            is_frontier = parse_bool(row.get("Frontier model"))
            hardware = (row.get("Training hardware") or "").strip()
            link = (row.get("Link") or "").strip()
            params = parse_float(row.get("Parameters"))

            compute_flop = parse_float(row.get("Training compute (FLOP)"))
            if compute_flop and compute_flop > 0:
                compute_records.append(
                    {
                        "model": model,
                        "organization": org,
                        "date": pub_date[:10],
                        "year": x_year,
                        "domain": domain,
                        "compute_flop": compute_flop,
                        "parameters": params,
                        "frontier": is_frontier,
                        "confidence": confidence,
                        "hardware": hardware,
                        "link": link,
                    }
                )

            cost_2023 = parse_float(row.get("Training compute cost (2023 USD)"))
            cost_cloud = parse_float(row.get("Training compute cost (cloud)"))
            if cost_2023 and cost_2023 > 0:
                cost_2026 = inflate_to_base_usd(cost_2023, 2023, cpi)
                cost_records.append(
                    {
                        "model": model,
                        "organization": org,
                        "date": pub_date[:10],
                        "year": x_year,
                        "domain": domain,
                        "cost_2026_usd": round(cost_2026 or cost_2023, 2),
                        "cost_2023_usd": round(cost_2023, 2),
                        "cost_cloud_usd": round(cost_cloud, 2) if cost_cloud else None,
                        "compute_flop": compute_flop,
                        "frontier": is_frontier,
                        "confidence": confidence,
                        "hardware": hardware,
                        "link": link,
                    }
                )

    compute_records.sort(key=lambda r: r["year"])
    cost_records.sort(key=lambda r: r["year"])

    frontier_compute_pts = [r for r in compute_records if r["frontier"]]
    compute_envelope = compute_frontier_envelope(compute_records, "year", "compute_flop")
    compute_trend = fit_log_linear_trend(
        [(r["year"], r["compute_flop"]) for r in frontier_compute_pts]
    )

    frontier_cost_pts = [r for r in cost_records if r["frontier"]]
    cost_envelope = compute_frontier_envelope(cost_records, "year", "cost_2026_usd")
    cost_trend = fit_log_linear_trend(
        [(r["year"], r["cost_2026_usd"]) for r in frontier_cost_pts]
    )

    max_compute = max(compute_records, key=lambda r: r["compute_flop"], default=None)
    max_cost = max(cost_records, key=lambda r: r["cost_2026_usd"], default=None)

    frontier_compute = {
        "records": compute_records,
        "frontier_envelope": [
            {"date": r["date"], "year": r["year"], "model": r["model"], "value": r["compute_flop"]}
            for r in compute_envelope
        ],
        "trend": compute_trend,
        "summary": {
            "total_models": len(compute_records),
            "frontier_models": len(frontier_compute_pts),
            "peak_model": max_compute["model"] if max_compute else None,
            "peak_value": max_compute["compute_flop"] if max_compute else None,
            "peak_date": max_compute["date"] if max_compute else None,
        },
    }

    frontier_cost = {
        "records": cost_records,
        "frontier_envelope": [
            {"date": r["date"], "year": r["year"], "model": r["model"], "value": r["cost_2026_usd"]}
            for r in cost_envelope
        ],
        "trend": cost_trend,
        "summary": {
            "total_models": len(cost_records),
            "frontier_models": len(frontier_cost_pts),
            "peak_model": max_cost["model"] if max_cost else None,
            "peak_value": max_cost["cost_2026_usd"] if max_cost else None,
            "peak_date": max_cost["date"] if max_cost else None,
            "base_usd_year": BASE_USD_YEAR,
        },
    }

    return frontier_compute, frontier_cost


def build_chip_shipments_dataset(cpi: dict[int, float]) -> dict[str, Any]:
    quarters: dict[str, dict[str, Any]] = {}

    def ensure_q(q_label: str, start_date: str) -> dict[str, Any]:
        if q_label not in quarters:
            quarters[q_label] = {
                "quarter": q_label,
                "start_date": start_date,
                "year": quarter_to_midpoint_year(q_label),
                "h100e_median": 0.0,
                "h100e_p5": 0.0,
                "h100e_p95": 0.0,
                "units_median": 0.0,
                "cost_nominal_usd": 0.0,
                "cost_2026_usd": 0.0,
                "total_tdp_gw": 0.0,
                "by_manufacturer": defaultdict(float),
                "chips": [],
                "is_backfill": False,
                "is_incomplete": False,
                "incomplete_rows": 0,
                "total_rows": 0,
            }
        return quarters[q_label]

    # 1. Load 2020-2021 curated backfill
    with open(CURATED_DIR / "chip_shipments_backfill_2020_2021.csv", newline="", encoding="utf-8") as f:
        for row in csv.DictReader(f):
            q_label = row["quarter"].strip()
            start_date = row["start_date"].strip()
            yr = int(start_date[:4])
            q_entry = ensure_q(q_label, start_date)
            h100e = parse_float(row["h100e_median"]) or 0.0
            p5 = parse_float(row["h100e_p5"]) or h100e * 0.65
            p95 = parse_float(row["h100e_p95"]) or h100e * 1.45
            units = parse_float(row["units_median"]) or 0.0
            cost_nom = parse_float(row["cost_usd_est"]) or 0.0
            cost_2026 = inflate_to_base_usd(cost_nom, yr, cpi) or cost_nom
            mfg = row["manufacturer"].strip()

            q_entry["h100e_median"] += h100e
            q_entry["h100e_p5"] += p5
            q_entry["h100e_p95"] += p95
            q_entry["units_median"] += units
            q_entry["cost_nominal_usd"] += cost_nom
            q_entry["cost_2026_usd"] += cost_2026
            q_entry["by_manufacturer"][mfg] += h100e
            q_entry["is_backfill"] = True
            q_entry["total_rows"] += 1
            q_entry["chips"].append(
                {
                    "chip_type": row["chip_type"].strip(),
                    "manufacturer": mfg,
                    "h100e_median": round(h100e, 1),
                    "cost_2026_usd": round(cost_2026, 0),
                    "is_backfill": True,
                }
            )

    # 2. Load live Epoch AI Chip Sales timelines (2022+)
    with open(RAW_DIR / "ai_chip_sales_timelines_by_chip.csv", newline="", encoding="utf-8") as f:
        for row in csv.DictReader(f):
            start_date = (row.get("Start date") or "").strip()
            if not start_date or int(start_date[:4]) < MIN_YEAR:
                continue
            q_label = date_to_quarter_label(start_date)
            yr = int(start_date[:4])
            q_entry = ensure_q(q_label, start_date)

            h100e = parse_float(row.get("Compute estimate in H100e (median)")) or 0.0
            p5 = parse_float(row.get("H100e (5th percentile)"))
            p95 = parse_float(row.get("H100e (95th percentile)"))
            units = parse_float(row.get("Number of Units")) or 0.0
            cost_nom = parse_float(row.get("Cost Estimate (USD)")) or 0.0
            cost_2026 = inflate_to_base_usd(cost_nom, yr, cpi) or cost_nom
            tdp_w = parse_float(row.get("Total TDP (W)")) or 0.0
            mfg = (row.get("Chip manufacturer") or "Other").strip()
            chip_type = (row.get("Chip type") or row.get("Name") or "").strip()
            inc = parse_bool(row.get("Incomplete"))

            q_entry["h100e_median"] += h100e
            q_entry["h100e_p5"] += p5 if p5 is not None else h100e
            q_entry["h100e_p95"] += p95 if p95 is not None else h100e
            q_entry["units_median"] += units
            q_entry["cost_nominal_usd"] += cost_nom
            q_entry["cost_2026_usd"] += cost_2026
            q_entry["total_tdp_gw"] += tdp_w / 1e9
            q_entry["by_manufacturer"][mfg] += h100e
            q_entry["total_rows"] += 1
            if inc:
                q_entry["incomplete_rows"] += 1
            q_entry["chips"].append(
                {
                    "chip_type": chip_type,
                    "manufacturer": mfg,
                    "h100e_median": round(h100e, 1),
                    "cost_2026_usd": round(cost_2026, 0),
                    "is_incomplete": inc,
                }
            )

    ordered = sorted(quarters.values(), key=lambda q: q["start_date"])

    # Determine incomplete quarters (tail quarters with partial reporting, e.g. 2026 Q3/Q4)
    # Note: 2022 Q4 has minor TPU/early-coverage rows marked incomplete while Nvidia is complete;
    # flag a quarter as incomplete if >= 30% of rows are incomplete AND year >= 2026, or all rows incomplete.
    cum_h100e = 0.0
    quarterly_out: list[dict[str, Any]] = []
    for q in ordered:
        inc_ratio = q["incomplete_rows"] / max(q["total_rows"], 1)
        is_inc = (q["incomplete_rows"] == q["total_rows"]) or (
            q["year"] >= 2026.5 and q["incomplete_rows"] > 0
        ) or (inc_ratio >= 0.5 and q["year"] >= 2026)
        q["is_incomplete"] = is_inc
        cum_h100e += q["h100e_median"]

        h100e_per_m_usd = (
            (q["h100e_median"] / (q["cost_2026_usd"] / 1e6))
            if q["cost_2026_usd"] > 0
            else None
        )

        quarterly_out.append(
            {
                "quarter": q["quarter"],
                "start_date": q["start_date"],
                "year": q["year"],
                "h100e_median": round(q["h100e_median"], 1),
                "h100e_p5": round(q["h100e_p5"], 1),
                "h100e_p95": round(q["h100e_p95"], 1),
                "cumulative_h100e": round(cum_h100e, 1),
                "units_median": round(q["units_median"], 0),
                "cost_nominal_usd": round(q["cost_nominal_usd"], 0),
                "cost_2026_usd": round(q["cost_2026_usd"], 0),
                "total_tdp_gw": round(q["total_tdp_gw"], 3),
                "h100e_per_million_2026_usd": round(h100e_per_m_usd, 2)
                if h100e_per_m_usd is not None
                else None,
                "by_manufacturer": {
                    k: round(v, 1) for k, v in sorted(q["by_manufacturer"].items())
                },
                "is_backfill": q["is_backfill"],
                "is_incomplete": is_inc,
            }
        )

    complete_epoch = [q for q in quarterly_out if not q["is_backfill"] and not q["is_incomplete"]]
    complete_all = [q for q in quarterly_out if not q["is_incomplete"]]

    trend_epoch = fit_log_linear_trend([(q["year"], q["h100e_median"]) for q in complete_epoch])
    trend_all = fit_log_linear_trend([(q["year"], q["h100e_median"]) for q in complete_all])
    latest_complete = complete_all[-1] if complete_all else None

    return {
        "quarterly": quarterly_out,
        "trend_2022_present": trend_epoch,
        "trend_2020_present": trend_all,
        "summary": {
            "latest_complete_quarter": latest_complete["quarter"] if latest_complete else None,
            "latest_complete_h100e": latest_complete["h100e_median"] if latest_complete else None,
            "latest_complete_cost_2026_usd": latest_complete["cost_2026_usd"]
            if latest_complete
            else None,
            "cumulative_h100e_all": round(cum_h100e, 1),
            "manufacturers": sorted(
                {m for q in quarterly_out for m in q["by_manufacturer"].keys()}
            ),
        },
    }


def build_hardware_datasets(
    cpi: dict[int, float], chip_shipments: dict[str, Any]
) -> tuple[dict[str, Any], dict[str, Any], dict[str, Any]]:
    overrides_path = CURATED_DIR / "hardware_overrides.json"
    hw_overrides: dict[str, dict[str, Any]] = {}
    if overrides_path.exists():
        hw_overrides = json.loads(overrides_path.read_text(encoding="utf-8")).get("overrides", {})

    hw_records: list[dict[str, Any]] = []

    with open(RAW_DIR / "ml_hardware.csv", newline="", encoding="utf-8") as f:
        for row in csv.DictReader(f):
            rel_date = (row.get("Release date") or "").strip()
            x_year = date_to_decimal_year(rel_date)
            if x_year is None or x_year < MIN_YEAR:
                continue

            name = (row.get("Hardware name") or "").strip()
            mfg = (row.get("Manufacturer") or "Unknown").strip()
            hw_type = (row.get("Type") or "Other").strip() or "Other"
            is_gpu = (
                "gpu" in hw_type.lower()
                and "trainium" not in name.lower()
                and "maia" not in name.lower()
                and "dojo" not in name.lower()
            )
            category = (
                "GPU"
                if is_gpu
                else ("TPU" if "tpu" in hw_type.lower() or "tpu" in name.lower() else "ASIC / Other")
            )

            tdp = parse_float(row.get("TDP (W)"))
            bw_bps = parse_float(row.get("Memory bandwidth (byte/s)"))
            bw_tbs = (bw_bps / 1e12) if bw_bps and bw_bps > 0 else None
            mem_bytes = parse_float(row.get("Memory (bytes)"))
            mem_gb = (mem_bytes / 1e9) if mem_bytes and mem_bytes > 0 else None
            intranode_bps = parse_float(row.get("Intranode bandwidth (byte/s)"))
            intranode_tbs = (intranode_bps / 1e12) if intranode_bps and intranode_bps > 0 else None

            override = hw_overrides.get(name, {})
            sram_only = bool(override.get("sram_only", False)) or (
                mem_gb is not None and mem_gb < 1.0
            )
            if "category" in override:
                category = str(override["category"])
            if "bw_tbs" in override:
                bw_tbs = float(override["bw_tbs"])
                bw_bps = bw_tbs * 1e12
            data_note = override.get("note")

            fp16 = parse_float(row.get("Tensor-FP16/BF16 performance (FLOP/s)"))
            fp8 = parse_float(row.get("FP8 performance (FLOP/s)"))
            fp4 = parse_float(row.get("FP4 performance (FLOP/s)"))
            int8 = parse_float(row.get("INT8 performance (OP/s)"))
            ml_op = parse_float(row.get("ML OP/s"))
            tpp = parse_float(row.get("Total processing performance (bit-OP/s)"))
            if tpp is None:
                candidates = [
                    v
                    for v in (
                        fp16 * 16 if fp16 else None,
                        fp8 * 8 if fp8 else None,
                        int8 * 8 if int8 else None,
                        fp4 * 4 if fp4 else None,
                    )
                    if v is not None
                ]
                tpp = max(candidates) if candidates else None

            price_nom = parse_float(row.get("Release price (USD)"))
            rel_yr = int(rel_date[:4])
            price_2026 = inflate_to_base_usd(price_nom, rel_yr, cpi) if price_nom else None

            hw_records.append(
                {
                    "name": name,
                    "manufacturer": mfg,
                    "type": hw_type,
                    "category": category,
                    "sram_only": sram_only,
                    "data_note": data_note,
                    "date": rel_date[:10],
                    "year": x_year,
                    "tdp_w": tdp,
                    "mem_gb": round(mem_gb, 1) if mem_gb else None,
                    "bw_tbs": round(bw_tbs, 3) if bw_tbs else None,
                    "intranode_tbs": round(intranode_tbs, 3) if intranode_tbs else None,
                    "fp16_tflops": round(fp16 / 1e12, 2) if fp16 else None,
                    "fp8_tflops": round(fp8 / 1e12, 2) if fp8 else None,
                    "ml_tops": round(ml_op / 1e12, 2) if ml_op else None,
                    "tpp_bit_ops": tpp,
                    "price_nominal_usd": round(price_nom, 2) if price_nom else None,
                    "price_2026_usd": round(price_2026, 2) if price_2026 else None,
                    # Derived efficiency metrics (GFLOP/s per Watt == GFLOP/J)
                    "ml_gops_per_watt": round((ml_op / tdp) / 1e9, 2) if (ml_op and tdp and tdp > 0) else None,
                    "fp16_gflops_per_watt": round((fp16 / tdp) / 1e9, 2) if (fp16 and tdp and tdp > 0) else None,
                    "tpp_gbit_ops_per_watt": round((tpp / tdp) / 1e9, 2) if (tpp and tdp and tdp > 0) else None,
                    # Derived price-performance metrics (per constant 2026 USD)
                    "ml_gops_per_usd": round((ml_op / price_2026) / 1e9, 2) if (ml_op and price_2026 and price_2026 > 0) else None,
                    "fp16_gflops_per_usd": round((fp16 / price_2026) / 1e9, 2) if (fp16 and price_2026 and price_2026 > 0) else None,
                    "tpp_gbit_ops_per_usd": round((tpp / price_2026) / 1e9, 2) if (tpp and price_2026 and price_2026 > 0) else None,
                    # Arithmetic intensity (FLOP/byte at FP16)
                    "fp16_flop_per_byte": round(fp16 / bw_bps, 1) if (fp16 and bw_bps and bw_bps > 0) else None,
                    "datasheet": (row.get("Link to datasheet") or "").strip(),
                }
            )

    hw_records.sort(key=lambda r: r["year"])

    # 4. AI Chip Performance per Dollar (Sales-weighted quarterly + Chip release frontier)
    sales_weighted = [
        {
            "quarter": q["quarter"],
            "year": q["year"],
            "h100e_per_million_2026_usd": q["h100e_per_million_2026_usd"],
            "cost_2026_usd": q["cost_2026_usd"],
            "h100e_median": q["h100e_median"],
            "is_backfill": q["is_backfill"],
            "is_incomplete": q["is_incomplete"],
        }
        for q in chip_shipments["quarterly"]
        if q["h100e_per_million_2026_usd"] is not None
    ]
    sw_complete_2023 = [
        q for q in sales_weighted if q["year"] >= 2023.0 and not q["is_incomplete"]
    ]
    sw_trend_2023 = fit_log_linear_trend(
        [(q["year"], q["h100e_per_million_2026_usd"]) for q in sw_complete_2023]
    )
    priced_hw = [r for r in hw_records if r["tpp_gbit_ops_per_usd"] is not None]
    priced_frontier = compute_frontier_envelope(priced_hw, "year", "tpp_gbit_ops_per_usd")
    priced_trend = fit_log_linear_trend(
        [(r["year"], r["tpp_gbit_ops_per_usd"]) for r in priced_frontier]
    )

    chip_perf_per_dollar = {
        "sales_weighted_quarterly": sales_weighted,
        "sales_weighted_trend_2023_present": sw_trend_2023,
        "hardware_releases": priced_hw,
        "release_frontier_envelope": [
            {
                "date": r["date"],
                "year": r["year"],
                "name": r["name"],
                "value": r["tpp_gbit_ops_per_usd"],
            }
            for r in priced_frontier
        ],
        "release_frontier_trend": priced_trend,
        "summary": {
            "latest_complete_quarter": sw_complete_2023[-1]["quarter"] if sw_complete_2023 else None,
            "latest_h100e_per_million_usd": sw_complete_2023[-1]["h100e_per_million_2026_usd"]
            if sw_complete_2023
            else None,
            "q1_2023_h100e_per_million_usd": sw_complete_2023[0]["h100e_per_million_2026_usd"]
            if sw_complete_2023
            else None,
            "priced_chips_count": len(priced_hw),
        },
    }

    # 5. GPU Energy Efficiency
    eff_records = [r for r in hw_records if r["ml_gops_per_watt"] is not None]
    eff_gpus = [r for r in eff_records if r["category"] == "GPU"]
    eff_ml_env = compute_frontier_envelope(eff_gpus, "year", "ml_gops_per_watt")
    eff_fp16_env = compute_frontier_envelope(eff_gpus, "year", "fp16_gflops_per_watt")
    eff_ml_trend = fit_log_linear_trend([(r["year"], r["ml_gops_per_watt"]) for r in eff_ml_env])
    eff_fp16_trend = fit_log_linear_trend(
        [(r["year"], r["fp16_gflops_per_watt"]) for r in eff_fp16_env]
    )
    peak_eff_gpu = max(eff_gpus, key=lambda r: r["ml_gops_per_watt"], default=None)

    gpu_energy_efficiency = {
        "records": eff_records,
        "gpu_frontier_ml_op": [
            {"date": r["date"], "year": r["year"], "name": r["name"], "value": r["ml_gops_per_watt"]}
            for r in eff_ml_env
        ],
        "gpu_frontier_fp16": [
            {
                "date": r["date"],
                "year": r["year"],
                "name": r["name"],
                "value": r["fp16_gflops_per_watt"],
            }
            for r in eff_fp16_env
        ],
        "trend_gpu_ml_op": eff_ml_trend,
        "trend_gpu_fp16": eff_fp16_trend,
        "summary": {
            "total_accelerators": len(eff_records),
            "gpu_count": len(eff_gpus),
            "peak_gpu": peak_eff_gpu["name"] if peak_eff_gpu else None,
            "peak_ml_gops_per_watt": peak_eff_gpu["ml_gops_per_watt"] if peak_eff_gpu else None,
            "peak_fp16_gflops_per_watt": peak_eff_gpu["fp16_gflops_per_watt"]
            if peak_eff_gpu
            else None,
        },
    }

    # 6. GPU Memory Bandwidth
    bw_records = [r for r in hw_records if r["bw_tbs"] is not None]
    bw_gpus = [r for r in bw_records if r["category"] == "GPU" and not r["sram_only"]]
    bw_env = compute_frontier_envelope(bw_gpus, "year", "bw_tbs")
    bw_trend = fit_log_linear_trend([(r["year"], r["bw_tbs"]) for r in bw_env])
    peak_bw_gpu = max(bw_gpus, key=lambda r: r["bw_tbs"], default=None)

    gpu_memory_bandwidth = {
        "records": bw_records,
        "gpu_frontier_envelope": [
            {"date": r["date"], "year": r["year"], "name": r["name"], "value": r["bw_tbs"]}
            for r in bw_env
        ],
        "trend_gpu_bw": bw_trend,
        "summary": {
            "total_accelerators": len(bw_records),
            "gpu_count": len(bw_gpus),
            "peak_gpu": peak_bw_gpu["name"] if peak_bw_gpu else None,
            "peak_bw_tbs": peak_bw_gpu["bw_tbs"] if peak_bw_gpu else None,
            "peak_date": peak_bw_gpu["date"] if peak_bw_gpu else None,
        },
    }

    return chip_perf_per_dollar, gpu_energy_efficiency, gpu_memory_bandwidth


def _load_wb_indicator(filename: str) -> dict[int, float]:
    path = RAW_DIR / filename
    if not path.exists():
        return {}
    try:
        raw = json.loads(path.read_text(encoding="utf-8"))
        if not isinstance(raw, list) or len(raw) < 2 or not isinstance(raw[1], list):
            return {}
        out: dict[int, float] = {}
        for item in raw[1]:
            yr_s = str(item.get("date") or "").strip()
            val = parse_float(item.get("value"))
            if yr_s.isdigit() and val is not None:
                out[int(yr_s)] = val
        return out
    except (ValueError, OSError):
        return {}


def build_world_economy_dataset(
    frontier_compute: dict[str, Any],
    chip_shipments: dict[str, Any],
    gpu_memory_bandwidth: dict[str, Any],
) -> dict[str, Any]:
    """Build World Economic Growth baseline (World Bank WDI + IMF WEO) & AI-vs-GDP ratios."""
    curated: dict[int, dict[str, Any]] = {}
    with open(CURATED_DIR / "world_gdp_fallback.csv", newline="", encoding="utf-8") as f:
        for row in csv.DictReader(f):
            yr = int(row["year"])
            curated[yr] = {
                "year": yr,
                "gdp_real_growth_mer_pct": parse_float(row["gdp_real_growth_mer_pct"]),
                "gdp_real_growth_ppp_pct": parse_float(row["gdp_real_growth_ppp_pct"]),
                "gdp_per_capita_growth_pct": parse_float(row["gdp_per_capita_growth_pct"]),
                "gdp_nominal_usd_trillions": parse_float(row["gdp_nominal_usd_trillions"]),
                "gdp_const_2015_usd_trillions": parse_float(row["gdp_const_2015_usd_trillions"]),
                "gdp_ppp_const_2021_intl_trillions": parse_float(
                    row["gdp_ppp_const_2021_intl_trillions"]
                ),
                "is_projection": parse_bool(row["is_projection"]),
                "source": row["source"].strip(),
            }

    wb_growth = _load_wb_indicator("wb_gdp_growth.json")
    wb_pc = _load_wb_indicator("wb_gdp_pc_growth.json")
    wb_nom = _load_wb_indicator("wb_gdp_nom_usd.json")
    wb_const = _load_wb_indicator("wb_gdp_const_usd.json")
    wb_ppp = _load_wb_indicator("wb_gdp_ppp_const.json")
    live_wb = bool(wb_growth or wb_nom or wb_ppp)

    years = sorted(set(curated.keys()) | set(wb_growth.keys()) | set(wb_nom.keys()))
    merged: dict[int, dict[str, Any]] = {}
    for yr in years:
        base = dict(curated.get(yr, {"year": yr, "is_projection": False, "source": "World Bank WDI (live)"}))
        if yr in wb_growth:
            base["gdp_real_growth_mer_pct"] = round(wb_growth[yr], 3)
            base["is_projection"] = False
            base["source"] = "World Bank WDI (live)"
        if yr in wb_pc:
            base["gdp_per_capita_growth_pct"] = round(wb_pc[yr], 3)
        if yr in wb_nom:
            base["gdp_nominal_usd_trillions"] = round(wb_nom[yr] / 1e12, 3)
        if yr in wb_const:
            base["gdp_const_2015_usd_trillions"] = round(wb_const[yr] / 1e12, 3)
        if yr in wb_ppp:
            base["gdp_ppp_const_2021_intl_trillions"] = round(wb_ppp[yr] / 1e12, 3)
        merged[yr] = base

    # Compute exact PPP YoY growth from constant 2021 intl-$ when both t and t-1 exist from WB
    for yr in sorted(merged):
        if (yr - 1) in wb_ppp and yr in wb_ppp and wb_ppp[yr - 1] > 0:
            merged[yr]["gdp_real_growth_ppp_pct"] = round(
                (wb_ppp[yr] / wb_ppp[yr - 1] - 1.0) * 100.0, 2
            )

    # Aggregate annual AI chip spend (nominal & 2026 USD) and shipped H100e from complete quarters
    spend_nom_by_yr: dict[int, float] = defaultdict(float)
    spend_real_by_yr: dict[int, float] = defaultdict(float)
    h100e_by_yr: dict[int, float] = defaultdict(float)
    q_count_by_yr: dict[int, int] = defaultdict(int)
    for q in chip_shipments["quarterly"]:
        if q["is_incomplete"]:
            continue
        yr = int(q["quarter"][:4])
        spend_nom_by_yr[yr] += q["cost_nominal_usd"]
        spend_real_by_yr[yr] += q["cost_2026_usd"]
        h100e_by_yr[yr] += q["h100e_median"]
        q_count_by_yr[yr] += 1

    # Frontier compute & GPU bandwidth annual max envelope (2020..2026)
    fc_env_by_yr: dict[int, float] = {}
    bw_env_by_yr: dict[int, float] = {}
    for yr in range(MIN_YEAR, BASE_USD_YEAR + 1):
        fc_vals = [
            r["compute_flop"]
            for r in frontier_compute["records"]
            if r["frontier"] and r["year"] < yr + 1
        ]
        if fc_vals:
            fc_env_by_yr[yr] = max(fc_vals)
        bw_vals = [
            r["bw_tbs"]
            for r in gpu_memory_bandwidth["records"]
            if r["category"] == "GPU" and not r["sram_only"] and r["year"] < yr + 1
        ]
        if bw_vals:
            bw_env_by_yr[yr] = max(bw_vals)

    # Build 2020+ annual series with cumulative index (2020 = 100) and AI chip spend % of GDP
    annual: list[dict[str, Any]] = []
    idx_mer = 100.0
    idx_ppp = 100.0
    base_2020_const = merged[MIN_YEAR].get("gdp_const_2015_usd_trillions")
    base_2020_ppp = merged[MIN_YEAR].get("gdp_ppp_const_2021_intl_trillions")

    for yr in sorted(y for y in merged if y >= MIN_YEAR):
        row = merged[yr]
        if yr == MIN_YEAR:
            idx_mer = 100.0
            idx_ppp = 100.0
        else:
            if base_2020_const and row.get("gdp_const_2015_usd_trillions"):
                idx_mer = (row["gdp_const_2015_usd_trillions"] / base_2020_const) * 100.0
            elif row.get("gdp_real_growth_mer_pct") is not None:
                idx_mer *= 1.0 + row["gdp_real_growth_mer_pct"] / 100.0

            if base_2020_ppp and row.get("gdp_ppp_const_2021_intl_trillions"):
                idx_ppp = (row["gdp_ppp_const_2021_intl_trillions"] / base_2020_ppp) * 100.0
            elif row.get("gdp_real_growth_ppp_pct") is not None:
                idx_ppp *= 1.0 + row["gdp_real_growth_ppp_pct"] / 100.0

        nq = q_count_by_yr.get(yr, 0)
        annualize_factor = (4.0 / nq) if (0 < nq < 4) else 1.0
        ai_spend_nom_b = (spend_nom_by_yr[yr] * annualize_factor) / 1e9 if nq > 0 else None
        ai_spend_real_b = (spend_real_by_yr[yr] * annualize_factor) / 1e9 if nq > 0 else None
        ai_h100e_yr = (h100e_by_yr[yr] * annualize_factor) if nq > 0 else None
        nom_gdp_t = row.get("gdp_nominal_usd_trillions")
        pct_gdp = (
            round((ai_spend_nom_b / (nom_gdp_t * 1000.0)) * 100.0, 4)
            if (ai_spend_nom_b is not None and nom_gdp_t and nom_gdp_t > 0)
            else None
        )

        annual.append(
            {
                "year": yr,
                "gdp_real_growth_mer_pct": row["gdp_real_growth_mer_pct"],
                "gdp_real_growth_ppp_pct": row["gdp_real_growth_ppp_pct"],
                "gdp_per_capita_growth_pct": row["gdp_per_capita_growth_pct"],
                "real_gdp_index_mer": round(idx_mer, 2),
                "real_gdp_index_ppp": round(idx_ppp, 2),
                "gdp_nominal_usd_trillions": nom_gdp_t,
                "gdp_ppp_const_trillions": row.get("gdp_ppp_const_2021_intl_trillions"),
                "ai_chip_spend_nominal_billions": round(ai_spend_nom_b, 2)
                if ai_spend_nom_b is not None
                else None,
                "ai_chip_spend_2026_billions": round(ai_spend_real_b, 2)
                if ai_spend_real_b is not None
                else None,
                "ai_chip_h100e_annual": round(ai_h100e_yr, 0) if ai_h100e_yr is not None else None,
                "ai_spend_pct_world_gdp": pct_gdp,
                "ai_spend_annualized": 0 < nq < 4,
                "complete_quarters_used": nq,
                "is_projection": row["is_projection"],
                "source": row["source"],
            }
        )

    # Indexed scaling comparison (2020 = 1.0x)
    base_row = annual[0]
    base_fc = fc_env_by_yr.get(MIN_YEAR)
    base_bw = bw_env_by_yr.get(MIN_YEAR)
    base_spend = base_row.get("ai_chip_spend_2026_billions")
    base_h100e = base_row.get("ai_chip_h100e_annual")

    indexed_vs_2020: list[dict[str, Any]] = []
    for a in annual:
        yr = a["year"]
        indexed_vs_2020.append(
            {
                "year": yr,
                "world_real_gdp": round(a["real_gdp_index_mer"] / 100.0, 3),
                "gpu_memory_bw": round(bw_env_by_yr[yr] / base_bw, 2)
                if (base_bw and yr in bw_env_by_yr)
                else None,
                "ai_chip_spend": round(a["ai_chip_spend_2026_billions"] / base_spend, 2)
                if (base_spend and a["ai_chip_spend_2026_billions"])
                else None,
                "ai_chip_compute": round(a["ai_chip_h100e_annual"] / base_h100e, 2)
                if (base_h100e and a["ai_chip_h100e_annual"])
                else None,
                "frontier_compute": round(fc_env_by_yr[yr] / base_fc, 2)
                if (base_fc and yr in fc_env_by_yr)
                else None,
                "is_projection": a["is_projection"],
            }
        )

    actuals = [a for a in annual if not a["is_projection"]]
    latest_actual = actuals[-1] if actuals else annual[-1]
    latest_all = annual[-1]
    gdp_trend = fit_log_linear_trend(
        [(float(a["year"]), a["real_gdp_index_mer"]) for a in annual]
    )

    return {
        "annual": annual,
        "indexed_vs_2020": indexed_vs_2020,
        "trend_real_gdp_mer": gdp_trend,
        "summary": {
            "wb_source_mode": "World Bank WDI API (live) + IMF WEO Oct 2026 (2026 est.)"
            if live_wb
            else "World Bank WDI + IMF WEO Oct 2026 (curated fallback)",
            "latest_actual_year": latest_actual["year"],
            "latest_actual_mer_growth_pct": latest_actual["gdp_real_growth_mer_pct"],
            "latest_actual_ppp_growth_pct": latest_actual["gdp_real_growth_ppp_pct"],
            "latest_actual_nominal_gdp_t": latest_actual["gdp_nominal_usd_trillions"],
            "latest_year": latest_all["year"],
            "latest_ppp_growth_pct": latest_all["gdp_real_growth_ppp_pct"],
            "latest_ai_spend_pct_gdp": latest_all["ai_spend_pct_world_gdp"],
            "cumulative_real_gdp_multiple": indexed_vs_2020[-1]["world_real_gdp"],
        },
    }


def _parse_frbsf_quarterly_tfp() -> list[dict[str, Any]]:
    """Parse FRBSF Fernald quarterly_tfp.xlsx ('quarterly' tab) using pure Python stdlib."""
    xlsx_path = RAW_DIR / "frbsf_quarterly_tfp.xlsx"
    if not xlsx_path.exists():
        return []
    ns = {"m": "http://schemas.openxmlformats.org/spreadsheetml/2006/main"}
    try:
        with zipfile.ZipFile(xlsx_path) as z:
            ss: list[str] = []
            if "xl/sharedStrings.xml" in z.namelist():
                sst = ET.fromstring(z.read("xl/sharedStrings.xml"))
                for si in sst.findall("m:si", ns):
                    ss.append("".join(t.text or "" for t in si.findall(".//m:t", ns)))
            # Locate the 'quarterly' sheet path via workbook.xml
            wb = ET.fromstring(z.read("xl/workbook.xml"))
            sheet_idx = 2
            for idx, s in enumerate(wb.findall(".//m:sheet", ns), start=1):
                if s.attrib.get("name", "").strip().lower() == "quarterly":
                    sheet_idx = idx
                    break
            sheet_xml = ET.fromstring(z.read(f"xl/worksheets/sheet{sheet_idx}.xml"))
            rows: list[dict[str, str]] = []
            for row in sheet_xml.findall(".//m:sheetData/m:row", ns):
                vals: dict[str, str] = {}
                for c in row.findall("m:c", ns):
                    ref = "".join(ch for ch in c.attrib["r"] if ch.isalpha())
                    t = c.attrib.get("t")
                    v = c.find("m:v", ns)
                    if v is None or v.text is None:
                        continue
                    vals[ref] = ss[int(v.text)] if t == "s" else v.text
                if vals:
                    rows.append(vals)
    except (zipfile.BadZipFile, KeyError, ET.ParseError, OSError):
        return []

    # Locate header row containing 'date' and 'dtfp_util'
    col_map: dict[str, str] = {}
    header_idx = -1
    for i, r in enumerate(rows[:10]):
        if "date" in r.values() and "dtfp_util" in r.values():
            col_map = {v.strip(): k for k, v in r.items()}
            header_idx = i
            break
    if header_idx < 0:
        return []

    parsed: list[dict[str, Any]] = []
    for r in rows[header_idx + 1 :]:
        dt = (r.get(col_map["date"]) or "").strip()
        if ":" not in dt or len(dt) < 7:
            continue
        yr_s, q_s = dt.split(":", 1)
        if not yr_s.isdigit() or not q_s.upper().startswith("Q"):
            continue
        yr = int(yr_s)
        if yr < 2019:
            continue
        q_num = int(q_s[1])
        q_label = f"{yr} Q{q_num}"
        d_lp = parse_float(r.get(col_map.get("dLP", "")))
        d_tfp = parse_float(r.get(col_map.get("dtfp", "")))
        d_tfp_util = parse_float(r.get(col_map.get("dtfp_util", "")))
        d_k = parse_float(r.get(col_map.get("dk", "")))
        d_hours = parse_float(r.get(col_map.get("dhours", "")))
        alpha = parse_float(r.get(col_map.get("alpha", "")))
        cap_deep = (
            round(alpha * (d_k - d_hours), 2)
            if (alpha is not None and d_k is not None and d_hours is not None)
            else None
        )
        if d_lp is None and d_tfp is None:
            continue
        parsed.append(
            {
                "quarter": q_label,
                "year": quarter_to_midpoint_year(q_label),
                "cal_year": yr,
                "dLP_ann_pct": round(d_lp, 2) if d_lp is not None else None,
                "dtfp_ann_pct": round(d_tfp, 2) if d_tfp is not None else None,
                "dtfp_util_ann_pct": round(d_tfp_util, 2) if d_tfp_util is not None else None,
                "cap_deepening_contrib_pct": cap_deep,
            }
        )
    return parsed


def build_productivity_dataset() -> dict[str, Any]:
    """Build Labor Productivity (US & Global) and Total Factor Productivity (FRBSF Fernald) dataset."""
    # 1. US Quarterly Labor Productivity & TFP (FRBSF Fernald)
    raw_q = _parse_frbsf_quarterly_tfp()
    # Cumulate from 2019 Q4 = 100.0 using exp(rate / 400) since FRBSF rates are 400 * d(ln)
    lp_idx = 100.0
    tfp_idx = 100.0
    util_idx = 100.0
    # Anchor 2019 Q4 = 100 by running forward from 2019 Q1 and rebasing to 2019 Q4
    temp_series: list[dict[str, Any]] = []
    for row in raw_q:
        if row["dLP_ann_pct"] is not None:
            lp_idx *= math.exp(row["dLP_ann_pct"] / 400.0)
        if row["dtfp_ann_pct"] is not None:
            tfp_idx *= math.exp(row["dtfp_ann_pct"] / 400.0)
        if row["dtfp_util_ann_pct"] is not None:
            util_idx *= math.exp(row["dtfp_util_ann_pct"] / 400.0)
        temp_series.append(
            {
                **row,
                "_lp": lp_idx,
                "_tfp": tfp_idx,
                "_util": util_idx,
            }
        )

    anchor = next((r for r in temp_series if r["quarter"] == "2019 Q4"), None)
    base_lp = anchor["_lp"] if anchor else 100.0
    base_tfp = anchor["_tfp"] if anchor else 100.0
    base_util = anchor["_util"] if anchor else 100.0

    for r in temp_series:
        r["us_lp_index"] = round((r["_lp"] / base_lp) * 100.0, 2)
        r["us_tfp_index"] = round((r["_tfp"] / base_tfp) * 100.0, 2)
        r["us_tfp_util_index"] = round((r["_util"] / base_util) * 100.0, 2)

    us_quarterly: list[dict[str, Any]] = []
    for i, r in enumerate(temp_series):
        if r["cal_year"] < MIN_YEAR:
            continue
        prev4 = temp_series[i - 4] if i >= 4 else None
        us_quarterly.append(
            {
                "quarter": r["quarter"],
                "year": r["year"],
                "us_lp_index": r["us_lp_index"],
                "us_tfp_index": r["us_tfp_index"],
                "us_tfp_util_index": r["us_tfp_util_index"],
                "us_lp_yoy_pct": round((r["_lp"] / prev4["_lp"] - 1.0) * 100.0, 2)
                if prev4
                else None,
                "us_tfp_yoy_pct": round((r["_tfp"] / prev4["_tfp"] - 1.0) * 100.0, 2)
                if prev4
                else None,
                "us_tfp_util_yoy_pct": round((r["_util"] / prev4["_util"] - 1.0) * 100.0, 2)
                if prev4
                else None,
                "dLP_ann_pct": r["dLP_ann_pct"],
                "dtfp_ann_pct": r["dtfp_ann_pct"],
                "dtfp_util_ann_pct": r["dtfp_util_ann_pct"],
                "cap_deepening_contrib_pct": r["cap_deepening_contrib_pct"],
            }
        )

    # 2. Global Output per Employed Worker (World Bank SL.GDP.PCAP.EM.KD, constant 2021 PPP $)
    curated_pw: dict[int, float] = {}
    with open(CURATED_DIR / "wb_gdp_per_worker_fallback.csv", newline="", encoding="utf-8") as f:
        for row in csv.DictReader(f):
            val = parse_float(row["gdp_per_worker_2021_ppp_usd"])
            if val:
                curated_pw[int(row["year"])] = val

    live_pw = _load_wb_indicator("wb_gdp_per_worker.json")
    pw_by_yr = dict(curated_pw)
    for yr, val in live_pw.items():
        pw_by_yr[yr] = round(val, 1)

    base_pw_2019 = pw_by_yr.get(2019) or pw_by_yr.get(MIN_YEAR) or 1.0
    global_annual: list[dict[str, Any]] = []
    for yr in sorted(y for y in pw_by_yr if y >= MIN_YEAR):
        val = pw_by_yr[yr]
        prev = pw_by_yr.get(yr - 1)
        yoy = round((val / prev - 1.0) * 100.0, 2) if prev else None
        global_annual.append(
            {
                "year": yr,
                "year_mid": yr + 0.5,
                "gdp_per_worker_2021_ppp_usd": round(val, 1),
                "global_lp_index_2019": round((val / base_pw_2019) * 100.0, 2),
                "global_lp_yoy_pct": yoy,
                "source": "World Bank WDI API (live)" if yr in live_pw else "World Bank WDI (curated)",
            }
        )

    latest_us = us_quarterly[-1] if us_quarterly else None
    latest_gl = global_annual[-1] if global_annual else None
    us_lp_trend = fit_log_linear_trend([(r["year"], r["us_lp_index"]) for r in us_quarterly])
    us_tfp_util_trend = fit_log_linear_trend(
        [(r["year"], r["us_tfp_util_index"]) for r in us_quarterly]
    )
    global_lp_trend = fit_log_linear_trend(
        [(float(r["year"]), r["global_lp_index_2019"]) for r in global_annual]
    )

    return {
        "us_quarterly": us_quarterly,
        "global_annual": global_annual,
        "trend_us_lp": us_lp_trend,
        "trend_us_tfp_util": us_tfp_util_trend,
        "trend_global_lp": global_lp_trend,
        "summary": {
            "latest_us_quarter": latest_us["quarter"] if latest_us else None,
            "latest_us_lp_index": latest_us["us_lp_index"] if latest_us else None,
            "latest_us_lp_yoy_pct": latest_us["us_lp_yoy_pct"] if latest_us else None,
            "latest_us_tfp_index": latest_us["us_tfp_index"] if latest_us else None,
            "latest_us_tfp_yoy_pct": latest_us["us_tfp_yoy_pct"] if latest_us else None,
            "latest_us_tfp_util_index": latest_us["us_tfp_util_index"] if latest_us else None,
            "latest_us_tfp_util_yoy_pct": latest_us["us_tfp_util_yoy_pct"] if latest_us else None,
            "latest_global_year": latest_gl["year"] if latest_gl else None,
            "latest_global_lp_index": latest_gl["global_lp_index_2019"] if latest_gl else None,
            "latest_global_lp_yoy_pct": latest_gl["global_lp_yoy_pct"] if latest_gl else None,
            "latest_global_gdp_per_worker": latest_gl["gdp_per_worker_2021_ppp_usd"]
            if latest_gl
            else None,
        },
    }


def main() -> int:
    cpi, cpi_source = load_cpi_deflator()
    frontier_compute, frontier_cost = build_models_datasets(cpi)
    chip_shipments = build_chip_shipments_dataset(cpi)
    chip_perf_per_dollar, gpu_energy_efficiency, gpu_memory_bandwidth = build_hardware_datasets(
        cpi, chip_shipments
    )
    world_economy = build_world_economy_dataset(
        frontier_compute, chip_shipments, gpu_memory_bandwidth
    )
    productivity = build_productivity_dataset()

    payload = {
        "metadata": {
            "generated_at_utc": datetime.now(timezone.utc).isoformat(),
            "start_year": MIN_YEAR,
            "base_usd_year": BASE_USD_YEAR,
            "cpi_source": cpi_source,
            "cpi_annual": {str(k): v for k, v in sorted(cpi.items()) if k >= 2019},
            "sources": [
                {
                    "name": "Epoch AI – Data on AI Models",
                    "url": "https://epoch.ai/data/ai-models",
                    "license": "CC-BY 4.0",
                },
                {
                    "name": "Epoch AI – Data on Machine Learning Hardware",
                    "url": "https://epoch.ai/data/machine-learning-hardware",
                    "license": "CC-BY 4.0",
                },
                {
                    "name": "Epoch AI – Data on AI Chip Sales",
                    "url": "https://epoch.ai/data/ai-chip-sales",
                    "license": "CC-BY 4.0",
                },
                {
                    "name": "FRED – US CPI-U (CPIAUCSL)",
                    "url": "https://fred.stlouisfed.org/series/CPIAUCSL",
                    "license": "Public Domain",
                },
                {
                    "name": "World Bank WDI – World GDP (MER, PPP, Per Capita & Output/Worker)",
                    "url": "https://data.worldbank.org/indicator/NY.GDP.MKTP.KD.ZG",
                    "license": "CC-BY 4.0",
                },
                {
                    "name": "IMF World Economic Outlook (October 2026) – 2026 Projection",
                    "url": "https://www.imf.org/en/publications/weo",
                    "license": "IMF Open Data",
                },
                {
                    "name": "Federal Reserve Bank of San Francisco – Quarterly Utilization-Adjusted TFP (Fernald)",
                    "url": "https://www.frbsf.org/research-and-insights/data-and-indicators/total-factor-productivity-tfp/",
                    "license": "Public Research Data",
                },
                {
                    "name": "Curated 2020–2021 NVIDIA Data Center Shipments Backfill",
                    "url": "data/curated/chip_shipments_backfill_2020_2021.csv",
                    "license": "Derived from NVIDIA SEC 10-K/10-Q filings",
                },
            ],
        },
        "frontier_compute": frontier_compute,
        "frontier_cost": frontier_cost,
        "chip_shipments": chip_shipments,
        "chip_perf_per_dollar": chip_perf_per_dollar,
        "gpu_energy_efficiency": gpu_energy_efficiency,
        "gpu_memory_bandwidth": gpu_memory_bandwidth,
        "world_economy": world_economy,
        "productivity": productivity,
    }

    PROCESSED_DIR.mkdir(parents=True, exist_ok=True)
    out_json = PROCESSED_DIR / "dashboard_data.json"
    serialized = json.dumps(payload, indent=2)
    out_json.write_text(serialized + "\n", encoding="utf-8")

    # Also write a browser-loadable JS global so dashboard/index.html works over both HTTP and file://
    DASHBOARD_DIR.mkdir(parents=True, exist_ok=True)
    out_js = DASHBOARD_DIR / "data.js"
    out_js.write_text(
        f"// Auto-generated by pipeline/build_dataset.py — do not edit manually.\n"
        f"window.__AI_SCALING_DATA__ = {json.dumps(payload, separators=(',', ':'))};\n",
        encoding="utf-8",
    )

    print(f"Built {out_json} ({out_json.stat().st_size:,} bytes)")
    print(f"Built {out_js} ({out_js.stat().st_size:,} bytes)")
    print("\n=== Summary ===")
    print(
        f"1. Frontier Compute:   {frontier_compute['summary']['frontier_models']} frontier / "
        f"{frontier_compute['summary']['total_models']} models | Peak: {frontier_compute['summary']['peak_model']} "
        f"({frontier_compute['summary']['peak_value']:.2e} FLOP) | Trend: {frontier_compute['trend']['annual_factor']}x/yr"
    )
    print(
        f"2. Frontier Run Cost:  {frontier_cost['summary']['frontier_models']} frontier / "
        f"{frontier_cost['summary']['total_models']} models | Peak: {frontier_cost['summary']['peak_model']} "
        f"(${frontier_cost['summary']['peak_value']/1e6:.1f}M 2026 USD) | Trend: {frontier_cost['trend']['annual_factor']}x/yr"
    )
    print(
        f"3. AI Chip Shipped:    Latest complete {chip_shipments['summary']['latest_complete_quarter']}: "
        f"{chip_shipments['summary']['latest_complete_h100e']:,.0f} H100e/qtr | "
        f"2022+ Trend: {chip_shipments['trend_2022_present']['annual_factor']}x/yr "
        f"(doubling {chip_shipments['trend_2022_present']['doubling_months']} mo)"
    )
    print(
        f"4. Chip Perf / USD:    Latest complete {chip_perf_per_dollar['summary']['latest_complete_quarter']}: "
        f"{chip_perf_per_dollar['summary']['latest_h100e_per_million_usd']} H100e/$1M (2026 USD) | "
        f"2023+ Sales-Weighted CAGR: +{chip_perf_per_dollar['sales_weighted_trend_2023_present']['cagr_pct']}%/yr"
    )
    print(
        f"5. GPU Energy Eff.:    {gpu_energy_efficiency['summary']['gpu_count']} GPUs | "
        f"Peak: {gpu_energy_efficiency['summary']['peak_gpu']} "
        f"({gpu_energy_efficiency['summary']['peak_ml_gops_per_watt']:,.0f} GOP/s/W ML OP) | "
        f"GPU Frontier CAGR: +{gpu_energy_efficiency['trend_gpu_ml_op']['cagr_pct']}%/yr"
    )
    print(
        f"6. GPU Memory BW:      {gpu_memory_bandwidth['summary']['gpu_count']} GPUs | "
        f"Peak: {gpu_memory_bandwidth['summary']['peak_gpu']} "
        f"({gpu_memory_bandwidth['summary']['peak_bw_tbs']} TB/s) | "
        f"GPU Frontier CAGR: +{gpu_memory_bandwidth['trend_gpu_bw']['cagr_pct']}%/yr"
    )
    print(
        f"7. World Economy:      {world_economy['summary']['latest_actual_year']} Real GDP: "
        f"+{world_economy['summary']['latest_actual_mer_growth_pct']}% MER / "
        f"+{world_economy['summary']['latest_actual_ppp_growth_pct']}% PPP | "
        f"2026 Est: +{world_economy['summary']['latest_ppp_growth_pct']}% PPP | "
        f"AI Chip Spend: {world_economy['summary']['latest_ai_spend_pct_gdp']}% of World GDP"
    )
    ps = productivity["summary"]
    print(
        f"8. Productivity:       US {ps['latest_us_quarter']} LP={ps['latest_us_lp_index']} ({ps['latest_us_lp_yoy_pct']:+}% YoY) | "
        f"Raw TFP={ps['latest_us_tfp_index']} ({ps['latest_us_tfp_yoy_pct']:+}% YoY) | "
        f"Util-Adj TFP={ps['latest_us_tfp_util_index']} ({ps['latest_us_tfp_util_yoy_pct']:+}% YoY) | "
        f"Global {ps['latest_global_year']} GDP/Worker=${ps['latest_global_gdp_per_worker']:,.0f} ({ps['latest_global_lp_yoy_pct']:+}% YoY)"
    )
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
