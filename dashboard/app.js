/* AI Scaling Inputs — Interactive SVG Charting & State Engine */

(function () {
  "use strict";

  const state = {
    scale: "log",
    showTrend: true,
    includeSpeculative: true,
    includeBackfill: true,
    includeIncomplete: false,
    computeFilter: "all",
    costFilter: "all",
    shipmentMode: "quarterly",
    perfUsdMode: "sales",
    effPrecision: "ml_gops_per_watt",
    effScope: "gpu",
    bwScope: "gpu",
  };

  let DATA = null;
  const tooltipEl = document.getElementById("tooltip");

  // Palette helpers resolved from CSS tokens
  function cssVar(name) {
    return getComputedStyle(document.documentElement).getPropertyValue(name).trim();
  }

  function mfgColor(mfg) {
    const map = {
      Nvidia: cssVar("--c-primary"),
      NVIDIA: cssVar("--c-primary"),
      Google: cssVar("--c-secondary"),
      AMD: cssVar("--c-crimson"),
      Amazon: cssVar("--c-amber"),
      Huawei: cssVar("--c-terracotta"),
      Cambricon: cssVar("--c-olive"),
    };
    return map[mfg] || cssVar("--c-slate");
  }

  function categoryColor(cat) {
    if (cat === "GPU") return cssVar("--c-primary");
    if (cat === "TPU") return cssVar("--c-secondary");
    return cssVar("--c-amber");
  }

  // Formatting utilities
  function fmtSci(v) {
    if (v == null || !isFinite(v)) return "—";
    if (v === 0) return "0";
    const exp = Math.floor(Math.log10(Math.abs(v)));
    const mant = v / Math.pow(10, exp);
    return `${mant.toFixed(1)}×10^${exp}`;
  }

  function fmtSciTick(v) {
    if (v <= 0) return "0";
    const exp = Math.round(Math.log10(v));
    if (Math.abs(Math.log10(v) - exp) < 0.05) {
      return `10^${exp}`;
    }
    return fmtCompact(v);
  }

  function fmtUSD(v) {
    if (v == null || !isFinite(v)) return "—";
    if (v >= 1e9) return `$${(v / 1e9).toFixed(2)}B`;
    if (v >= 1e6) return `$${(v / 1e6).toFixed(1)}M`;
    if (v >= 1e3) return `$${(v / 1e3).toFixed(0)}K`;
    return `$${v.toFixed(0)}`;
  }

  function fmtCompact(v) {
    if (v == null || !isFinite(v)) return "—";
    if (Math.abs(v) >= 1e9) return `${(v / 1e9).toFixed(2)}B`;
    if (Math.abs(v) >= 1e6) return `${(v / 1e6).toFixed(2)}M`;
    if (Math.abs(v) >= 1e3) return `${(v / 1e3).toFixed(1)}K`;
    if (Math.abs(v) >= 10) return v.toFixed(1);
    return v.toFixed(2);
  }

  function fmtRate(trend) {
    if (!trend) return "—";
    if (trend.annual_factor >= 1.8) return `${trend.annual_factor.toFixed(2)}×/yr`;
    return `+${trend.cagr_pct.toFixed(1)}%/yr`;
  }

  function fmtDoubling(trend) {
    if (!trend || !trend.doubling_months) return "—";
    if (trend.doubling_months < 24) return `${trend.doubling_months.toFixed(1)} mo`;
    return `${trend.doubling_years.toFixed(2)} yr`;
  }

  // Tooltip controls
  function showTooltip(evt, title, rows, note) {
    let html = `<div class="tooltip-title">${escapeHtml(title)}</div>`;
    for (const [label, val] of rows) {
      html += `<div class="tooltip-row"><span>${escapeHtml(label)}</span><strong class="mono">${escapeHtml(String(val))}</strong></div>`;
    }
    if (note) {
      html += `<div class="tooltip-note">${escapeHtml(note)}</div>`;
    }
    tooltipEl.innerHTML = html;
    tooltipEl.classList.add("visible");
    moveTooltip(evt);
  }

  function moveTooltip(evt) {
    const pad = 14;
    const rect = tooltipEl.getBoundingClientRect();
    let x = evt.clientX + pad;
    let y = evt.clientY - rect.height / 2;
    if (x + rect.width > window.innerWidth - 10) {
      x = evt.clientX - rect.width - pad;
    }
    if (y < 10) y = 10;
    if (y + rect.height > window.innerHeight - 10) {
      y = window.innerHeight - rect.height - 10;
    }
    tooltipEl.style.left = `${x}px`;
    tooltipEl.style.top = `${y}px`;
  }

  function hideTooltip() {
    tooltipEl.classList.remove("visible");
  }

  function escapeHtml(s) {
    return String(s)
      .replace(/&/g, "&amp;")
      .replace(/</g, "&lt;")
      .replace(/>/g, "&gt;")
      .replace(/"/g, "&quot;");
  }

  // SVG element builder
  function svgEl(tag, attrs, text) {
    const el = document.createElementNS("http://www.w3.org/2000/svg", tag);
    if (attrs) {
      for (const [k, v] of Object.entries(attrs)) {
        if (v !== undefined && v !== null) el.setAttribute(k, String(v));
      }
    }
    if (text !== undefined) el.textContent = String(text);
    return el;
  }

  // Fit log-linear OLS on filtered series in JS for dynamic toggles
  function fitLogTrend(points) {
    const valid = points.filter((p) => p.x != null && p.y != null && p.y > 0);
    const n = valid.length;
    if (n < 3) return null;
    const mx = valid.reduce((a, p) => a + p.x, 0) / n;
    const my = valid.reduce((a, p) => a + Math.log10(p.y), 0) / n;
    let sxx = 0;
    let sxy = 0;
    let sst = 0;
    for (const p of valid) {
      const lx = p.x - mx;
      const ly = Math.log10(p.y) - my;
      sxx += lx * lx;
      sxy += lx * ly;
      sst += ly * ly;
    }
    if (sxx < 1e-12) return null;
    const slope = sxy / sxx;
    const intercept = my - slope * mx;
    let ssr = 0;
    for (const p of valid) {
      const pred = intercept + slope * p.x;
      const err = Math.log10(p.y) - pred;
      ssr += err * err;
    }
    const r2 = sst > 1e-12 ? 1 - ssr / sst : 0;
    const annual_factor = Math.pow(10, slope);
    const doubling_years = slope > 1e-9 ? Math.log10(2) / slope : null;
    const xMin = Math.min(...valid.map((p) => p.x));
    const xMax = Math.max(...valid.map((p) => p.x));
    return {
      n,
      slope,
      intercept,
      annual_factor,
      cagr_pct: (annual_factor - 1) * 100,
      doubling_years,
      doubling_months: doubling_years ? doubling_years * 12 : null,
      r2,
      x_start: xMin,
      x_end: xMax,
      y_start: Math.pow(10, intercept + slope * xMin),
      y_end: Math.pow(10, intercept + slope * xMax),
    };
  }

  function computeEnvelope(points) {
    const sorted = [...points]
      .filter((p) => p.x != null && p.y != null && p.y > 0)
      .sort((a, b) => a.x - b.x || b.y - a.y);
    const env = [];
    let best = -1;
    for (const p of sorted) {
      if (p.y > best) {
        best = p.y;
        env.push(p);
      }
    }
    return env;
  }

  // Generate nice ticks for log or linear y-axis
  function getYTicks(minVal, maxVal, isLog) {
    if (isLog) {
      const minExp = Math.floor(Math.log10(Math.max(minVal, 1e-9)));
      const maxExp = Math.ceil(Math.log10(Math.max(maxVal, 1e-8)));
      const span = maxExp - minExp;
      const ticks = [];
      if (span <= 2) {
        for (let e = minExp; e <= maxExp; e++) {
          for (const m of [1, 2, 5]) {
            const v = m * Math.pow(10, e);
            if (v >= minVal * 0.85 && v <= maxVal * 1.15) ticks.push(v);
          }
        }
      } else {
        const step = span > 6 ? 2 : 1;
        for (let e = minExp; e <= maxExp; e += step) {
          ticks.push(Math.pow(10, e));
        }
      }
      if (ticks.length < 2) {
        ticks.push(Math.pow(10, minExp), Math.pow(10, maxExp));
      }
      const lo = Math.min(minVal * 0.75, ticks[0]);
      const hi = Math.max(maxVal * 1.25, ticks[ticks.length - 1]);
      return { domainMin: lo, domainMax: hi, ticks };
    } else {
      const rawMax = maxVal * 1.12;
      const stepPow = Math.pow(10, Math.floor(Math.log10(rawMax / 4)));
      const normalized = rawMax / 4 / stepPow;
      const niceMult = normalized <= 1 ? 1 : normalized <= 2 ? 2 : normalized <= 5 ? 5 : 10;
      const step = niceMult * stepPow;
      const ticks = [];
      for (let v = 0; v <= rawMax + step * 0.5; v += step) {
        ticks.push(v);
      }
      return { domainMin: 0, domainMax: ticks[ticks.length - 1], ticks };
    }
  }

  // Generic Scatter + Envelope + Trendline SVG Renderer
  function renderScatterChart(container, config) {
    const {
      points,
      envelope,
      trend,
      yFormatter,
      isLog,
      xMin = 2020,
      xMax = 2027,
      annotations = [],
    } = config;

    container.innerHTML = "";
    if (!points.length) {
      container.innerHTML = `<div style="padding:40px;text-align:center;color:var(--text-muted)">No data points match current filters.</div>`;
      return;
    }

    const W = 620;
    const H = 300;
    const margin = { top: 18, right: 24, bottom: 32, left: 66 };
    const plotW = W - margin.left - margin.right;
    const plotH = H - margin.top - margin.bottom;

    const ys = points.map((p) => p.y).filter((v) => v > 0);
    const minY = Math.min(...ys);
    const maxY = Math.max(...ys);
    const { domainMin, domainMax, ticks } = getYTicks(minY, maxY, isLog);

    const xScale = (x) => margin.left + ((x - xMin) / (xMax - xMin)) * plotW;
    const yScale = (y) => {
      if (isLog) {
        const ly = Math.log10(Math.max(y, domainMin));
        const l0 = Math.log10(domainMin);
        const l1 = Math.log10(domainMax);
        return margin.top + plotH * (1 - (ly - l0) / (l1 - l0));
      }
      return margin.top + plotH * (1 - (y - domainMin) / (domainMax - domainMin));
    };

    const svg = svgEl("svg", {
      viewBox: `0 0 ${W} ${H}`,
      class: "chart-svg",
      role: "img",
    });

    // Horizontal gridlines & Y labels
    for (const t of ticks) {
      const py = yScale(t);
      if (py < margin.top - 4 || py > margin.top + plotH + 4) continue;
      svg.appendChild(
        svgEl("line", {
          x1: margin.left,
          x2: W - margin.right,
          y1: py,
          y2: py,
          class: "svg-grid",
        })
      );
      svg.appendChild(
        svgEl(
          "text",
          {
            x: margin.left - 8,
            y: py + 3.5,
            "text-anchor": "end",
            class: "svg-axis-label",
          },
          yFormatter(t)
        )
      );
    }

    // X axis ticks (years 2020..2027)
    for (let yr = Math.ceil(xMin); yr <= Math.floor(xMax); yr++) {
      const px = xScale(yr);
      svg.appendChild(
        svgEl("line", {
          x1: px,
          x2: px,
          y1: margin.top,
          y2: margin.top + plotH,
          class: "svg-grid",
        })
      );
      svg.appendChild(
        svgEl(
          "text",
          {
            x: px,
            y: H - 10,
            "text-anchor": "middle",
            class: "svg-axis-label",
          },
          String(yr)
        )
      );
    }

    // Axis frame lines
    svg.appendChild(
      svgEl("line", {
        x1: margin.left,
        x2: W - margin.right,
        y1: margin.top + plotH,
        y2: margin.top + plotH,
        class: "svg-axis",
      })
    );
    svg.appendChild(
      svgEl("line", {
        x1: margin.left,
        x2: margin.left,
        y1: margin.top,
        y2: margin.top + plotH,
        class: "svg-axis",
      })
    );

    // Frontier step/line envelope
    if (state.showTrend && envelope && envelope.length >= 2) {
      const ptsStr = envelope.map((p) => `${xScale(p.x).toFixed(1)},${yScale(p.y).toFixed(1)}`).join(" ");
      svg.appendChild(
        svgEl("polyline", {
          points: ptsStr,
          fill: "none",
          stroke: cssVar("--c-primary"),
          "stroke-width": 1.6,
          "stroke-opacity": 0.45,
        })
      );
    }

    // Exponential trendline
    if (state.showTrend && trend) {
      const steps = isLog ? 2 : 36;
      const tPts = [];
      for (let i = 0; i <= steps; i++) {
        const x = trend.x_start + ((trend.x_end - trend.x_start) * i) / steps;
        const y = Math.pow(10, trend.intercept + trend.slope * x);
        if (y >= domainMin * 0.5 && y <= domainMax * 1.4) {
          tPts.push(`${xScale(x).toFixed(1)},${yScale(Math.min(Math.max(y, domainMin), domainMax)).toFixed(1)}`);
        }
      }
      if (tPts.length >= 2) {
        svg.appendChild(
          svgEl("polyline", {
            points: tPts.join(" "),
            fill: "none",
            stroke: cssVar("--c-crimson"),
            "stroke-width": 1.75,
            "stroke-dasharray": "5 4",
            "stroke-opacity": 0.85,
          })
        );
      }
    }

    // Data points (draw non-highlighted first, highlighted on top)
    const sortedDraw = [...points].sort((a, b) => (a.highlight ? 1 : 0) - (b.highlight ? 1 : 0));
    for (const p of sortedDraw) {
      const cx = xScale(p.x);
      const cy = yScale(p.y);
      const r = p.radius || (p.highlight ? 4.8 : 3.3);
      const circle = svgEl("circle", {
        cx: cx.toFixed(1),
        cy: cy.toFixed(1),
        r,
        fill: p.hollow ? "transparent" : p.color,
        stroke: p.hollow ? p.color : p.highlight ? cssVar("--surface") : "none",
        "stroke-width": p.hollow ? 1.8 : p.highlight ? 1.1 : 0,
        opacity: p.opacity ?? (p.highlight ? 0.94 : 0.45),
        class: "svg-point",
      });
      circle.addEventListener("mouseenter", (e) => {
        circle.setAttribute("r", String(r + 2.2));
        showTooltip(e, p.title, p.tooltipRows, p.tooltipNote);
      });
      circle.addEventListener("mousemove", moveTooltip);
      circle.addEventListener("mouseleave", () => {
        circle.setAttribute("r", String(r));
        hideTooltip();
      });
      svg.appendChild(circle);
    }

    // Selective non-overlapping annotations on key frontier points
    const placedBoxes = [];
    for (const ann of annotations) {
      const cx = xScale(ann.x);
      const cy = yScale(ann.y);
      const anchorRight = cx > W - 125;
      const tx = anchorRight ? cx - 8 : cx + 8;
      const ty = Math.max(margin.top + 11, cy - 6);
      const estW = ann.label.length * 6.2;
      const bx0 = anchorRight ? tx - estW : tx;
      const bx1 = anchorRight ? tx : tx + estW;
      const overlaps = placedBoxes.some(
        (b) => !(bx1 < b.x0 - 4 || bx0 > b.x1 + 4 || ty + 4 < b.y0 - 11 || ty - 11 > b.y1 + 4)
      );
      if (overlaps) continue;
      placedBoxes.push({ x0: bx0, x1: bx1, y0: ty - 10, y1: ty + 2 });
      svg.appendChild(
        svgEl(
          "text",
          {
            x: tx.toFixed(1),
            y: ty.toFixed(1),
            "text-anchor": anchorRight ? "end" : "start",
            class: "svg-annotation",
          },
          ann.label
        )
      );
    }

    container.appendChild(svg);
  }

  // Stacked Quarterly Bar Chart for Chip Shipments
  function renderChipShipmentsChart(container, rows, mode, isLog, trend) {
    container.innerHTML = "";
    if (!rows.length) return;

    const W = 620;
    const H = 300;
    const margin = { top: 18, right: 20, bottom: 38, left: 62 };
    const plotW = W - margin.left - margin.right;
    const plotH = H - margin.top - margin.bottom;

    const mfgs = ["Nvidia", "Google", "Amazon", "AMD", "Huawei", "Cambricon"];
    const totals = rows.map((r) => (mode === "cumulative" ? r.cumulative_h100e : r.h100e_median));
    const minY = Math.min(...totals.filter((v) => v > 0));
    const maxY = Math.max(...totals);
    const { domainMin, domainMax, ticks } = getYTicks(minY, maxY, isLog);

    const barSlot = plotW / rows.length;
    const barW = Math.max(6, barSlot * 0.72);
    const yScale = (y) => {
      if (isLog) {
        const ly = Math.log10(Math.max(y, domainMin));
        const l0 = Math.log10(domainMin);
        const l1 = Math.log10(domainMax);
        return margin.top + plotH * (1 - (ly - l0) / (l1 - l0));
      }
      return margin.top + plotH * (1 - (y - domainMin) / (domainMax - domainMin));
    };

    const svg = svgEl("svg", { viewBox: `0 0 ${W} ${H}`, class: "chart-svg", role: "img" });

    // Hatch pattern for backfill & incomplete bars
    const defs = svgEl("defs");
    const pat = svgEl("pattern", {
      id: "hatch-backfill",
      width: 6,
      height: 6,
      patternTransform: "rotate(45 0 0)",
      patternUnits: "userSpaceOnUse",
    });
    pat.appendChild(svgEl("rect", { width: 6, height: 6, fill: cssVar("--c-slate"), opacity: 0.35 }));
    pat.appendChild(svgEl("line", { x1: 0, y1: 0, x2: 0, y2: 6, stroke: cssVar("--c-slate"), "stroke-width": 2.2 }));
    defs.appendChild(pat);
    svg.appendChild(defs);

    // Y gridlines
    for (const t of ticks) {
      const py = yScale(t);
      if (py < margin.top - 4 || py > margin.top + plotH + 4) continue;
      svg.appendChild(
        svgEl("line", { x1: margin.left, x2: W - margin.right, y1: py, y2: py, class: "svg-grid" })
      );
      svg.appendChild(
        svgEl(
          "text",
          { x: margin.left - 8, y: py + 3.5, "text-anchor": "end", class: "svg-axis-label" },
          fmtCompact(t)
        )
      );
    }

    // Bars
    const baseLine = margin.top + plotH;
    rows.forEach((r, idx) => {
      const bx = margin.left + idx * barSlot + (barSlot - barW) / 2;
      const total = mode === "cumulative" ? r.cumulative_h100e : r.h100e_median;
      const topY = yScale(total);

      const tooltipRows = [
        [mode === "cumulative" ? "Cumulative H100e" : "Quarterly H100e", fmtCompact(total)],
        ["Quarterly spend (2026 USD)", fmtUSD(r.cost_2026_usd)],
        ["Est. units", fmtCompact(r.units_median)],
      ];
      if (mode === "quarterly") {
        for (const m of mfgs) {
          if (r.by_manufacturer[m]) {
            tooltipRows.push([m, `${fmtCompact(r.by_manufacturer[m])} H100e`]);
          }
        }
      }
      const note = r.is_backfill
        ? "Backfill derived from NVIDIA SEC 10-Q/10-K Data Center revenue."
        : r.is_incomplete
        ? "Partial/incomplete quarter in Epoch AI feed."
        : "Epoch AI Chip Sales median estimate (90% CI roughly ±1.5×).";

      if (mode === "cumulative" || isLog || r.is_backfill) {
        const fill = r.is_backfill ? "url(#hatch-backfill)" : cssVar("--c-primary");
        const rect = svgEl("rect", {
          x: bx.toFixed(1),
          y: topY.toFixed(1),
          width: barW.toFixed(1),
          height: Math.max(1, baseLine - topY).toFixed(1),
          fill,
          opacity: r.is_incomplete ? 0.42 : 0.88,
          "stroke-dasharray": r.is_incomplete ? "3 2" : null,
          stroke: r.is_incomplete ? cssVar("--text-muted") : "none",
          rx: 1.5,
          class: "svg-bar",
        });
        rect.addEventListener("mouseenter", (e) => showTooltip(e, r.quarter, tooltipRows, note));
        rect.addEventListener("mousemove", moveTooltip);
        rect.addEventListener("mouseleave", hideTooltip);
        svg.appendChild(rect);
      } else {
        // Linear stacked bar by manufacturer
        let acc = 0;
        for (const m of mfgs) {
          const val = r.by_manufacturer[m] || 0;
          if (val <= 0) continue;
          const y0 = yScale(acc);
          const y1 = yScale(acc + val);
          acc += val;
          const seg = svgEl("rect", {
            x: bx.toFixed(1),
            y: y1.toFixed(1),
            width: barW.toFixed(1),
            height: Math.max(0.8, y0 - y1).toFixed(1),
            fill: mfgColor(m),
            opacity: r.is_incomplete ? 0.45 : 0.9,
            class: "svg-bar",
          });
          seg.addEventListener("mouseenter", (e) => showTooltip(e, r.quarter, tooltipRows, note));
          seg.addEventListener("mousemove", moveTooltip);
          seg.addEventListener("mouseleave", hideTooltip);
          svg.appendChild(seg);
        }
      }

      // X-axis label on Q1 of each year
      if (r.quarter.endsWith("Q1") || idx === rows.length - 1) {
        svg.appendChild(
          svgEl(
            "text",
            {
              x: (bx + barW / 2).toFixed(1),
              y: H - 14,
              "text-anchor": "middle",
              class: "svg-axis-label",
            },
            r.quarter.endsWith("Q1") ? r.quarter.slice(0, 4) : r.quarter
          )
        );
      }
    });

    // Trendline overlay for quarterly flow
    if (state.showTrend && mode === "quarterly" && trend) {
      const completeRows = rows.filter((r) => !r.is_backfill && !r.is_incomplete);
      if (completeRows.length >= 2) {
        const pts = completeRows.map((r) => {
          const idx = rows.indexOf(r);
          const cx = margin.left + idx * barSlot + barSlot / 2;
          const y = Math.pow(10, trend.intercept + trend.slope * r.year);
          return `${cx.toFixed(1)},${yScale(Math.min(Math.max(y, domainMin), domainMax)).toFixed(1)}`;
        });
        svg.appendChild(
          svgEl("polyline", {
            points: pts.join(" "),
            fill: "none",
            stroke: cssVar("--c-crimson"),
            "stroke-width": 1.8,
            "stroke-dasharray": "5 4",
          })
        );
      }
    }

    svg.appendChild(svgEl("line", { x1: margin.left, x2: W - margin.right, y1: baseLine, y2: baseLine, class: "svg-axis" }));
    svg.appendChild(svgEl("line", { x1: margin.left, x2: margin.left, y1: margin.top, y2: baseLine, class: "svg-axis" }));

    container.appendChild(svg);
  }

  // Render Legend Helper
  function renderLegend(el, items) {
    el.innerHTML = items
      .map(
        (it) =>
          `<span class="legend-item"><span class="legend-swatch ${it.kind || ""}" style="background:${it.color};color:${it.color}"></span>${escapeHtml(it.label)}</span>`
      )
      .join("");
  }

  // Render KPI Summary Cards
  function renderKPIs() {
    const fc = DATA.frontier_compute;
    const fcost = DATA.frontier_cost;
    const cs = DATA.chip_shipments;
    const ppd = DATA.chip_perf_per_dollar;
    const eff = DATA.gpu_energy_efficiency;
    const bw = DATA.gpu_memory_bandwidth;

    const cards = [
      {
        href: "#panel-compute",
        label: "1. Frontier Compute",
        value: fmtSci(fc.summary.peak_value) + " FLOP",
        sub: fc.summary.peak_model || "—",
        rate: fmtRate(fc.trend),
      },
      {
        href: "#panel-cost",
        label: "2. Training Run Cost",
        value: fmtUSD(fcost.summary.peak_value),
        sub: fcost.summary.peak_model || "—",
        rate: fmtRate(fcost.trend),
      },
      {
        href: "#panel-shipments",
        label: "3. New AI Chips / Qtr",
        value: fmtCompact(cs.summary.latest_complete_h100e) + " H100e",
        sub: cs.summary.latest_complete_quarter || "—",
        rate: fmtRate(cs.trend_2022_present),
      },
      {
        href: "#panel-perf-usd",
        label: "4. Chip Perf / $1M",
        value: `${ppd.summary.latest_h100e_per_million_usd} H100e`,
        sub: `${ppd.summary.latest_complete_quarter} (2026 USD)`,
        rate: fmtRate(ppd.sales_weighted_trend_2023_present),
      },
      {
        href: "#panel-efficiency",
        label: "5. GPU Energy Eff.",
        value: `${fmtCompact(eff.summary.peak_ml_gops_per_watt)} GOP/W`,
        sub: eff.summary.peak_gpu || "—",
        rate: fmtRate(eff.trend_gpu_ml_op),
      },
      {
        href: "#panel-bandwidth",
        label: "6. GPU Memory BW",
        value: `${bw.summary.peak_bw_tbs} TB/s`,
        sub: bw.summary.peak_gpu || "—",
        rate: fmtRate(bw.trend_gpu_bw),
      },
    ];

    const grid = document.getElementById("kpi-grid");
    grid.innerHTML = cards
      .map(
        (c) => `
      <a class="kpi-card" href="${c.href}">
        <span class="kpi-label">${escapeHtml(c.label)}</span>
        <span class="kpi-value mono">${escapeHtml(c.value)}</span>
        <span class="kpi-sub">
          <span style="overflow:hidden;text-overflow:ellipsis;white-space:nowrap;">${escapeHtml(c.sub)}</span>
          <span class="kpi-rate mono">${escapeHtml(c.rate)}</span>
        </span>
      </a>`
      )
      .join("");
  }

  // Render All 6 Charts
  function renderAll() {
    const isLog = state.scale === "log";

    // 1. Frontier Training Compute
    {
      let rows = DATA.frontier_compute.records.filter((r) => {
        if (!state.includeSpeculative && r.confidence === "Speculative") return false;
        if (state.computeFilter === "frontier" && !r.frontier) return false;
        return true;
      });
      const points = rows.map((r) => ({
        x: r.year,
        y: r.compute_flop,
        highlight: r.frontier,
        hollow: r.confidence === "Speculative",
        color: r.frontier ? cssVar("--c-primary") : cssVar("--c-slate"),
        title: r.model,
        tooltipRows: [
          ["Organization", r.organization],
          ["Date", r.date],
          ["Training compute", `${fmtSci(r.compute_flop)} FLOP`],
          ["Confidence", r.confidence],
          ["Frontier model", r.frontier ? "Yes (Top 5)" : "No"],
        ],
        tooltipNote: r.hardware ? `Hardware: ${r.hardware}` : null,
      }));
      const frontierOnly = points.filter((p) => p.highlight);
      const env = computeEnvelope(frontierOnly.length >= 2 ? frontierOnly : points);
      const trend = fitLogTrend(frontierOnly.length >= 3 ? frontierOnly : points);

      document.getElementById("stats-compute").innerHTML = `
        <span>Rate: <strong>${fmtRate(trend)}</strong></span>
        <span>Doubling: <strong>${fmtDoubling(trend)}</strong></span>
        <span>Models: <strong>${points.length}</strong></span>
      `;
      renderScatterChart(document.getElementById("chart-compute"), {
        points,
        envelope: env,
        trend,
        isLog,
        yFormatter: fmtSciTick,
        annotations: env.slice(-5).map((p) => ({ x: p.x, y: p.y, label: p.title })),
      });
      renderLegend(document.getElementById("legend-compute"), [
        { label: "Frontier model (top 5 at release)", color: cssVar("--c-primary") },
        { label: "Other notable model", color: cssVar("--c-slate") },
        { label: "Speculative estimate (±30×)", color: cssVar("--c-primary"), kind: "hollow" },
        { label: "Frontier log-linear trend", color: cssVar("--c-crimson"), kind: "line" },
      ]);
    }

    // 2. Frontier Training Run Cost
    {
      let rows = DATA.frontier_cost.records.filter((r) => {
        if (!state.includeSpeculative && r.confidence === "Speculative") return false;
        if (state.costFilter === "frontier" && !r.frontier) return false;
        return true;
      });
      const points = rows.map((r) => ({
        x: r.year,
        y: r.cost_2026_usd,
        highlight: r.frontier,
        hollow: r.confidence === "Speculative",
        color: r.frontier ? cssVar("--c-secondary") : cssVar("--c-slate"),
        title: r.model,
        tooltipRows: [
          ["Organization", r.organization],
          ["Date", r.date],
          ["Run cost (2026 USD)", fmtUSD(r.cost_2026_usd)],
          ["Run cost (2023 USD)", fmtUSD(r.cost_2023_usd)],
          ...(r.cost_cloud_usd ? [["Cloud rental est.", fmtUSD(r.cost_cloud_usd)]] : []),
          ["Confidence", r.confidence],
        ],
        tooltipNote: r.hardware ? `Hardware: ${r.hardware}` : null,
      }));
      const frontierOnly = points.filter((p) => p.highlight);
      const env = computeEnvelope(frontierOnly.length >= 2 ? frontierOnly : points);
      const trend = fitLogTrend(frontierOnly.length >= 3 ? frontierOnly : points);

      document.getElementById("stats-cost").innerHTML = `
        <span>Rate: <strong>${fmtRate(trend)}</strong></span>
        <span>Doubling: <strong>${fmtDoubling(trend)}</strong></span>
        <span>Models: <strong>${points.length}</strong></span>
      `;
      renderScatterChart(document.getElementById("chart-cost"), {
        points,
        envelope: env,
        trend,
        isLog,
        yFormatter: fmtUSD,
        annotations: env.slice(-5).map((p) => ({ x: p.x, y: p.y, label: p.title })),
      });
      renderLegend(document.getElementById("legend-cost"), [
        { label: "Frontier model", color: cssVar("--c-secondary") },
        { label: "Other notable model", color: cssVar("--c-slate") },
        { label: "Speculative estimate", color: cssVar("--c-secondary"), kind: "hollow" },
        { label: "Frontier cost trend", color: cssVar("--c-crimson"), kind: "line" },
      ]);
    }

    // 3. New Global AI Chip Compute Shipped
    {
      const rows = DATA.chip_shipments.quarterly.filter((r) => {
        if (!state.includeBackfill && r.is_backfill) return false;
        if (!state.includeIncomplete && r.is_incomplete) return false;
        return true;
      });
      const trend = DATA.chip_shipments.trend_2022_present;
      document.getElementById("stats-shipments").innerHTML = `
        <span>2022+ Rate: <strong>${fmtRate(trend)}</strong></span>
        <span>Doubling: <strong>${fmtDoubling(trend)}</strong></span>
        <span>Latest complete: <strong>${fmtCompact(DATA.chip_shipments.summary.latest_complete_h100e)} H100e</strong></span>
      `;
      renderChipShipmentsChart(
        document.getElementById("chart-shipments"),
        rows,
        state.shipmentMode,
        isLog,
        trend
      );
      const legItems =
        state.shipmentMode === "quarterly" && !isLog
          ? ["Nvidia", "Google", "Amazon", "AMD", "Huawei", "Cambricon"].map((m) => ({
              label: m,
              color: mfgColor(m),
              kind: "square",
            }))
          : [
              { label: "Epoch AI (2022–2026)", color: cssVar("--c-primary"), kind: "square" },
              { label: "2020–2021 SEC backfill", color: cssVar("--c-slate"), kind: "square" },
              { label: "2022+ exponential fit", color: cssVar("--c-crimson"), kind: "line" },
            ];
      renderLegend(document.getElementById("legend-shipments"), legItems);
    }

    // 4. AI Chip Performance per Dollar
    {
      if (state.perfUsdMode === "sales") {
        const rows = DATA.chip_perf_per_dollar.sales_weighted_quarterly.filter((r) => {
          if (!state.includeBackfill && r.is_backfill) return false;
          if (!state.includeIncomplete && r.is_incomplete) return false;
          return true;
        });
        const points = rows.map((r) => ({
          x: r.year,
          y: r.h100e_per_million_2026_usd,
          highlight: !r.is_backfill && !r.is_incomplete,
          hollow: r.is_backfill || r.is_incomplete,
          radius: Math.max(3.8, Math.min(11, 3 + Math.sqrt(r.cost_2026_usd / 1e9) * 0.9)),
          color: r.is_backfill ? cssVar("--c-slate") : cssVar("--c-amber"),
          title: r.quarter,
          tooltipRows: [
            ["Compute / $1M (2026 USD)", `${r.h100e_per_million_2026_usd} H100e`],
            ["Quarterly spend (2026 USD)", fmtUSD(r.cost_2026_usd)],
            ["Total compute shipped", `${fmtCompact(r.h100e_median)} H100e`],
          ],
          tooltipNote: r.is_backfill
            ? "2020–2021 SEC revenue backfill."
            : "Bubble size reflects quarterly spend in constant 2026 USD.",
        }));
        const trend = fitLogTrend(
          points.filter((p) => p.x >= 2023 && p.highlight)
        );
        document.getElementById("stats-perf-usd").innerHTML = `
          <span>2023+ CAGR: <strong>${fmtRate(trend)}</strong></span>
          <span>Doubling: <strong>${fmtDoubling(trend)}</strong></span>
          <span>Unit: <strong>H100e / $1M (2026 USD)</strong></span>
        `;
        renderScatterChart(document.getElementById("chart-perf-usd"), {
          points,
          envelope: points.filter((p) => p.highlight),
          trend,
          isLog,
          yFormatter: (v) => `${fmtCompact(v)}`,
          annotations: [points[0], points[points.length - 1]]
            .filter(Boolean)
            .map((p) => ({ x: p.x, y: p.y, label: `${p.title}: ${p.y}` })),
        });
        renderLegend(document.getElementById("legend-perf-usd"), [
          { label: "Quarterly sales-weighted mix (size = spend)", color: cssVar("--c-amber") },
          { label: "2020–2021 backfill", color: cssVar("--c-slate"), kind: "hollow" },
          { label: "2023+ exponential trend", color: cssVar("--c-crimson"), kind: "line" },
        ]);
      } else {
        const rows = DATA.chip_perf_per_dollar.hardware_releases;
        const points = rows.map((r) => ({
          x: r.year,
          y: r.tpp_gbit_ops_per_usd,
          highlight: true,
          color: categoryColor(r.category),
          title: r.name,
          tooltipRows: [
            ["Manufacturer", r.manufacturer],
            ["Release date", r.date],
            ["TPP / 2026 USD", `${fmtCompact(r.tpp_gbit_ops_per_usd)} Gbit-OP/s/$`],
            ["Release price (2026 USD)", fmtUSD(r.price_2026_usd)],
            ...(r.ml_gops_per_usd ? [["ML OP/s / USD", `${fmtCompact(r.ml_gops_per_usd)} GOP/s/$`]] : []),
          ],
          tooltipNote: "Launch purchase price deflated via US CPI-U to 2026 USD.",
        }));
        const env = computeEnvelope(points);
        const trend = fitLogTrend(env);
        document.getElementById("stats-perf-usd").innerHTML = `
          <span>Launch Frontier: <strong>${fmtRate(trend)}</strong></span>
          <span>Doubling: <strong>${fmtDoubling(trend)}</strong></span>
          <span>Priced chips: <strong>${points.length}</strong></span>
        `;
        renderScatterChart(document.getElementById("chart-perf-usd"), {
          points,
          envelope: env,
          trend,
          isLog,
          yFormatter: (v) => fmtCompact(v),
          annotations: env.slice(-5).map((p) => ({ x: p.x, y: p.y, label: p.title })),
        });
        renderLegend(document.getElementById("legend-perf-usd"), [
          { label: "GPU", color: cssVar("--c-primary") },
          { label: "TPU", color: cssVar("--c-secondary") },
          { label: "ASIC / Other", color: cssVar("--c-amber") },
          { label: "Frontier trend", color: cssVar("--c-crimson"), kind: "line" },
        ]);
      }
    }

    // 5. GPU Energy Efficiency
    {
      const key = state.effPrecision;
      const unitLabel =
        key === "fp16_gflops_per_watt"
          ? "GFLOP/s per W (FP16)"
          : key === "tpp_gbit_ops_per_watt"
          ? "Gbit-OP/s per W (TPP)"
          : "GOP/s per W (ML OP)";
      const rows = DATA.gpu_energy_efficiency.records.filter((r) => {
        if (r[key] == null || r[key] <= 0) return false;
        if (state.effScope === "gpu" && r.category !== "GPU") return false;
        return true;
      });
      const points = rows.map((r) => ({
        x: r.year,
        y: r[key],
        highlight: r.category === "GPU",
        color: categoryColor(r.category),
        title: r.name,
        tooltipRows: [
          ["Manufacturer", `${r.manufacturer} (${r.category})`],
          ["Release date", r.date],
          [unitLabel, fmtCompact(r[key])],
          ["TDP", `${r.tdp_w} W`],
          ...(r.fp16_tflops ? [["Dense FP16/BF16", `${fmtCompact(r.fp16_tflops)} TFLOP/s`]] : []),
          ...(r.ml_tops ? [["Peak ML OP/s", `${fmtCompact(r.ml_tops)} TOP/s`]] : []),
        ],
        tooltipNote: r.data_note || null,
      }));
      const env = computeEnvelope(points);
      const trend = fitLogTrend(env);

      document.getElementById("stats-efficiency").innerHTML = `
        <span>Frontier CAGR: <strong>${fmtRate(trend)}</strong></span>
        <span>Doubling: <strong>${fmtDoubling(trend)}</strong></span>
        <span>Chips: <strong>${points.length}</strong></span>
      `;
      renderScatterChart(document.getElementById("chart-efficiency"), {
        points,
        envelope: env,
        trend,
        isLog,
        yFormatter: (v) => fmtCompact(v),
        annotations: env.slice(-5).map((p) => ({ x: p.x, y: p.y, label: p.title })),
      });
      renderLegend(document.getElementById("legend-efficiency"), [
        { label: "GPU", color: cssVar("--c-primary") },
        ...(state.effScope === "all"
          ? [
              { label: "TPU", color: cssVar("--c-secondary") },
              { label: "ASIC / Other", color: cssVar("--c-amber") },
            ]
          : []),
        { label: "Frontier log-linear trend", color: cssVar("--c-crimson"), kind: "line" },
      ]);
    }

    // 6. GPU Memory Bandwidth
    {
      const rows = DATA.gpu_memory_bandwidth.records.filter((r) => {
        if (r.sram_only) return false;
        if (state.bwScope === "gpu" && r.category !== "GPU") return false;
        return true;
      });
      const points = rows.map((r) => ({
        x: r.year,
        y: r.bw_tbs,
        highlight: r.category === "GPU",
        color: categoryColor(r.category),
        title: r.name,
        tooltipRows: [
          ["Manufacturer", `${r.manufacturer} (${r.category})`],
          ["Release date", r.date],
          ["Memory bandwidth", `${r.bw_tbs} TB/s`],
          ...(r.mem_gb ? [["Memory capacity", `${r.mem_gb} GB`]] : []),
          ...(r.fp16_flop_per_byte ? [["Arithmetic intensity", `${r.fp16_flop_per_byte} FLOP/byte`]] : []),
          ...(r.intranode_tbs ? [["Intranode BW", `${r.intranode_tbs} TB/s`]] : []),
        ],
        tooltipNote: r.data_note || null,
      }));
      const env = computeEnvelope(points);
      const trend = fitLogTrend(env);

      document.getElementById("stats-bandwidth").innerHTML = `
        <span>Frontier CAGR: <strong>${fmtRate(trend)}</strong></span>
        <span>Doubling: <strong>${fmtDoubling(trend)}</strong></span>
        <span>Chips: <strong>${points.length}</strong></span>
      `;
      renderScatterChart(document.getElementById("chart-bandwidth"), {
        points,
        envelope: env,
        trend,
        isLog,
        yFormatter: (v) => `${fmtCompact(v)} TB/s`,
        annotations: env.slice(-6).map((p) => ({ x: p.x, y: p.y, label: p.title })),
      });
      renderLegend(document.getElementById("legend-bandwidth"), [
        { label: "GPU (HBM / GDDR)", color: cssVar("--c-primary") },
        ...(state.bwScope === "all"
          ? [
              { label: "TPU", color: cssVar("--c-secondary") },
              { label: "ASIC / Other", color: cssVar("--c-amber") },
            ]
          : []),
        { label: "Frontier log-linear trend", color: cssVar("--c-crimson"), kind: "line" },
      ]);
    }
  }

  // Export panel dataset as CSV
  function exportCSV(sectionKey) {
    let rows = [];
    if (sectionKey === "frontier_compute") rows = DATA.frontier_compute.records;
    else if (sectionKey === "frontier_cost") rows = DATA.frontier_cost.records;
    else if (sectionKey === "chip_shipments") rows = DATA.chip_shipments.quarterly;
    else if (sectionKey === "chip_perf_per_dollar") {
      rows =
        state.perfUsdMode === "sales"
          ? DATA.chip_perf_per_dollar.sales_weighted_quarterly
          : DATA.chip_perf_per_dollar.hardware_releases;
    } else if (sectionKey === "gpu_energy_efficiency") rows = DATA.gpu_energy_efficiency.records;
    else if (sectionKey === "gpu_memory_bandwidth") rows = DATA.gpu_memory_bandwidth.records;

    if (!rows.length) return;
    const cols = Object.keys(rows[0]).filter((k) => typeof rows[0][k] !== "object" || rows[0][k] === null);
    const csvLines = [cols.join(",")];
    for (const r of rows) {
      csvLines.push(
        cols
          .map((c) => {
            const v = r[c] == null ? "" : String(r[c]);
            return /[",\n]/.test(v) ? `"${v.replace(/"/g, '""')}"` : v;
          })
          .join(",")
      );
    }
    const blob = new Blob([csvLines.join("\n")], { type: "text/csv;charset=utf-8;" });
    const url = URL.createObjectURL(blob);
    const a = document.createElement("a");
    a.href = url;
    a.download = `ai_scaling_${sectionKey}.csv`;
    a.click();
    URL.revokeObjectURL(url);
  }

  function renderSources() {
    const roles = [
      "Frontier training compute & training run cost (2020–present)",
      "GPU energy efficiency, memory bandwidth & launch price-performance (2020–present)",
      "Quarterly new global AI chip compute shipped & sales-weighted perf/USD (2022–present)",
      "Inflation adjustment of all USD values to constant 2026 dollars",
      "Bridges 2020–2021 quarterly AI chip shipments prior to Epoch AI coverage",
    ];
    const tbody = document.getElementById("sources-tbody");
    tbody.innerHTML = DATA.metadata.sources
      .map((s, i) => {
        const link = s.url.startsWith("http")
          ? `<a href="${escapeHtml(s.url)}" target="_blank" rel="noopener">${escapeHtml(s.name)}</a>`
          : `<span class="mono">${escapeHtml(s.name)}</span>`;
        return `<tr><td>${link}</td><td>${escapeHtml(s.license)}</td><td>${escapeHtml(roles[i] || "")}</td></tr>`;
      })
      .join("");

    const dt = new Date(DATA.metadata.generated_at_utc);
    document.getElementById("meta-updated").textContent =
      `Updated ${dt.toISOString().slice(0, 10)} · ${DATA.metadata.cpi_source}`;
  }

  function bindEvents() {
    // Global log/linear scale
    document.querySelectorAll("[data-scale]").forEach((btn) => {
      btn.addEventListener("click", () => {
        document.querySelectorAll("[data-scale]").forEach((b) => b.classList.remove("active"));
        btn.classList.add("active");
        state.scale = btn.dataset.scale;
        renderAll();
      });
    });

    // Global checkboxes
    document.getElementById("toggle-trend").addEventListener("change", (e) => {
      state.showTrend = e.target.checked;
      renderAll();
    });
    document.getElementById("toggle-speculative").addEventListener("change", (e) => {
      state.includeSpeculative = e.target.checked;
      renderAll();
    });
    document.getElementById("toggle-backfill").addEventListener("change", (e) => {
      state.includeBackfill = e.target.checked;
      renderAll();
    });
    document.getElementById("toggle-incomplete").addEventListener("change", (e) => {
      state.includeIncomplete = e.target.checked;
      renderAll();
    });

    // Per-panel segmented controls
    document.querySelectorAll("[data-control]").forEach((btn) => {
      btn.addEventListener("click", () => {
        const ctrl = btn.dataset.control;
        document.querySelectorAll(`[data-control="${ctrl}"]`).forEach((b) => b.classList.remove("active"));
        btn.classList.add("active");
        state[ctrl] = btn.dataset.value;
        renderAll();
      });
    });

    // CSV export buttons
    document.querySelectorAll(".export-btn").forEach((btn) => {
      btn.addEventListener("click", () => exportCSV(btn.dataset.export));
    });

    // Theme toggle
    const themeBtn = document.getElementById("theme-toggle");
    themeBtn.addEventListener("click", () => {
      const isDark = document.documentElement.getAttribute("data-theme") === "dark";
      document.documentElement.setAttribute("data-theme", isDark ? "light" : "dark");
      themeBtn.textContent = isDark ? "Dark mode" : "Light mode";
      renderAll();
    });
  }

  async function init() {
    if (window.__AI_SCALING_DATA__) {
      DATA = window.__AI_SCALING_DATA__;
    } else {
      const resp = await fetch("../data/processed/dashboard_data.json");
      DATA = await resp.json();
    }
    bindEvents();
    renderKPIs();
    renderSources();
    renderAll();
  }

  init().catch((err) => {
    console.error("Failed to load AI scaling dashboard data:", err);
    document.getElementById("meta-updated").textContent = "Error loading data";
  });
})();
