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
    gdpMode: "growth",
    macroCompareMode: "pct_gdp",
    lpMode: "index",
    tfpMode: "index",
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

    // 7 & 8. Macroeconomic Baseline
    if (DATA.world_economy) {
      renderMacroPanels(isLog);
    }
  }

  function renderMacroKPIs() {
    const we = DATA.world_economy;
    const pr = DATA.productivity;
    if (!we) return;
    const s = we.summary;
    const ps = pr ? pr.summary : null;
    const cards = [
      {
        href: "#panel-world-gdp",
        label: `World Real GDP (${s.latest_actual_year})`,
        value: `+${s.latest_actual_ppp_growth_pct.toFixed(1)}% PPP`,
        sub: `+${s.latest_actual_mer_growth_pct.toFixed(2)}% MER · 2026 est +${s.latest_ppp_growth_pct}%`,
        rate: `$${s.latest_actual_nominal_gdp_t.toFixed(1)}T`,
      },
      {
        href: "#panel-ai-vs-gdp",
        label: "AI Chip Spend / World GDP",
        value: `${s.latest_ai_spend_pct_gdp.toFixed(2)}%`,
        sub: `${(s.latest_ai_spend_pct_gdp * 100).toFixed(1)} bps (2026 H1 ann.)`,
        rate: "~41× vs 2020",
      },
      ...(ps
        ? [
            {
              href: "#panel-labor-prod",
              label: `US Labor Productivity (${ps.latest_us_quarter})`,
              value: `${ps.latest_us_lp_index.toFixed(1)}`,
              sub: `Global ${ps.latest_global_year}: $${(ps.latest_global_gdp_per_worker / 1000).toFixed(1)}K/worker`,
              rate: `${ps.latest_us_lp_yoy_pct > 0 ? "+" : ""}${ps.latest_us_lp_yoy_pct.toFixed(2)}% YoY`,
            },
            {
              href: "#panel-tfp",
              label: `US Util-Adj TFP (${ps.latest_us_quarter})`,
              value: `${ps.latest_us_tfp_util_index.toFixed(1)}`,
              sub: `Raw TFP: ${ps.latest_us_tfp_index.toFixed(1)} (${ps.latest_us_tfp_yoy_pct > 0 ? "+" : ""}${ps.latest_us_tfp_yoy_pct}%)`,
              rate: `${ps.latest_us_tfp_util_yoy_pct > 0 ? "+" : ""}${ps.latest_us_tfp_util_yoy_pct.toFixed(2)}% YoY`,
            },
          ]
        : []),
    ];
    const grid = document.getElementById("macro-kpi-grid");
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

  function renderWorldGdpGrowthChart(container, annual) {
    container.innerHTML = "";
    const W = 620;
    const H = 300;
    const margin = { top: 18, right: 20, bottom: 34, left: 54 };
    const plotW = W - margin.left - margin.right;
    const plotH = H - margin.top - margin.bottom;

    const allVals = annual.flatMap((r) => [
      r.gdp_real_growth_ppp_pct,
      r.gdp_real_growth_mer_pct,
      r.gdp_per_capita_growth_pct,
    ]).filter((v) => v != null);
    const minY = Math.min(-4.5, Math.floor(Math.min(...allVals) - 0.5));
    const maxY = Math.max(7.5, Math.ceil(Math.max(...allVals) + 0.5));
    const yScale = (v) => margin.top + plotH * (1 - (v - minY) / (maxY - minY));
    const zeroY = yScale(0);

    const svg = svgEl("svg", { viewBox: `0 0 ${W} ${H}`, class: "chart-svg", role: "img" });
    const ticks = [-4, -2, 0, 2, 4, 6];
    for (const t of ticks) {
      if (t < minY || t > maxY) continue;
      const py = yScale(t);
      svg.appendChild(
        svgEl("line", {
          x1: margin.left,
          x2: W - margin.right,
          y1: py,
          y2: py,
          class: t === 0 ? "svg-axis" : "svg-grid",
        })
      );
      svg.appendChild(
        svgEl(
          "text",
          { x: margin.left - 8, y: py + 3.5, "text-anchor": "end", class: "svg-axis-label" },
          `${t > 0 ? "+" : ""}${t}%`
        )
      );
    }

    const groupSlot = plotW / annual.length;
    const subW = Math.min(18, (groupSlot * 0.72) / 3);
    const seriesDefs = [
      { key: "gdp_real_growth_ppp_pct", label: "PPP-weighted", color: cssVar("--c-primary") },
      { key: "gdp_real_growth_mer_pct", label: "Market FX (MER)", color: cssVar("--c-secondary") },
      { key: "gdp_per_capita_growth_pct", label: "Per capita", color: cssVar("--c-amber") },
    ];

    annual.forEach((r, idx) => {
      const gx = margin.left + idx * groupSlot + (groupSlot - subW * 3 - 4) / 2;
      const tooltipRows = [
        ["Real GDP (PPP)", `${r.gdp_real_growth_ppp_pct > 0 ? "+" : ""}${r.gdp_real_growth_ppp_pct}%`],
        ["Real GDP (MER)", `${r.gdp_real_growth_mer_pct > 0 ? "+" : ""}${r.gdp_real_growth_mer_pct}%`],
        ["Real GDP / capita", `${r.gdp_per_capita_growth_pct > 0 ? "+" : ""}${r.gdp_per_capita_growth_pct}%`],
        ["Nominal World GDP", `$${r.gdp_nominal_usd_trillions.toFixed(1)}T`],
      ];
      const note = r.is_projection
        ? `${r.source} (forecast)`
        : `${r.source}`;

      seriesDefs.forEach((s, si) => {
        const val = r[s.key];
        if (val == null) return;
        const bx = gx + si * (subW + 2);
        const yVal = yScale(val);
        const top = Math.min(zeroY, yVal);
        const height = Math.max(1.5, Math.abs(yVal - zeroY));
        const rect = svgEl("rect", {
          x: bx.toFixed(1),
          y: top.toFixed(1),
          width: subW.toFixed(1),
          height: height.toFixed(1),
          fill: s.color,
          opacity: r.is_projection ? 0.5 : 0.9,
          stroke: r.is_projection ? s.color : "none",
          "stroke-dasharray": r.is_projection ? "3 2" : null,
          rx: 1.5,
          class: "svg-bar",
        });
        rect.addEventListener("mouseenter", (e) =>
          showTooltip(e, `${r.year}${r.is_projection ? " (est.)" : ""}`, tooltipRows, note)
        );
        rect.addEventListener("mousemove", moveTooltip);
        rect.addEventListener("mouseleave", hideTooltip);
        svg.appendChild(rect);
      });

      svg.appendChild(
        svgEl(
          "text",
          {
            x: (margin.left + idx * groupSlot + groupSlot / 2).toFixed(1),
            y: H - 12,
            "text-anchor": "middle",
            class: "svg-axis-label",
          },
          r.is_projection ? `${r.year}*` : String(r.year)
        )
      );
    });

    svg.appendChild(svgEl("line", { x1: margin.left, x2: margin.left, y1: margin.top, y2: margin.top + plotH, class: "svg-axis" }));
    container.appendChild(svg);
  }

  function renderMultiLineChart(container, years, seriesList, yFormatter, isLog) {
    container.innerHTML = "";
    const W = 620;
    const H = 300;
    const margin = { top: 18, right: 98, bottom: 34, left: 58 };
    const plotW = W - margin.left - margin.right;
    const plotH = H - margin.top - margin.bottom;

    const ys = seriesList.flatMap((s) => s.points.map((p) => p.y)).filter((v) => v != null && v > 0);
    const { domainMin, domainMax, ticks } = getYTicks(Math.min(...ys), Math.max(...ys), isLog);
    const xMin = years[0];
    const xMax = years[years.length - 1];
    const xScale = (yr) => margin.left + ((yr - xMin) / Math.max(1, xMax - xMin)) * plotW;
    const yScale = (y) => {
      if (isLog) {
        const ly = Math.log10(Math.max(y, domainMin));
        return margin.top + plotH * (1 - (ly - Math.log10(domainMin)) / (Math.log10(domainMax) - Math.log10(domainMin)));
      }
      return margin.top + plotH * (1 - (y - domainMin) / (domainMax - domainMin));
    };

    const svg = svgEl("svg", { viewBox: `0 0 ${W} ${H}`, class: "chart-svg", role: "img" });
    for (const t of ticks) {
      const py = yScale(t);
      if (py < margin.top - 4 || py > margin.top + plotH + 4) continue;
      svg.appendChild(svgEl("line", { x1: margin.left, x2: W - margin.right, y1: py, y2: py, class: "svg-grid" }));
      svg.appendChild(
        svgEl("text", { x: margin.left - 8, y: py + 3.5, "text-anchor": "end", class: "svg-axis-label" }, yFormatter(t))
      );
    }
    for (const yr of years) {
      const px = xScale(yr);
      svg.appendChild(svgEl("line", { x1: px, x2: px, y1: margin.top, y2: margin.top + plotH, class: "svg-grid" }));
      svg.appendChild(
        svgEl("text", { x: px, y: H - 12, "text-anchor": "middle", class: "svg-axis-label" }, String(yr))
      );
    }
    svg.appendChild(svgEl("line", { x1: margin.left, x2: W - margin.right, y1: margin.top + plotH, y2: margin.top + plotH, class: "svg-axis" }));
    svg.appendChild(svgEl("line", { x1: margin.left, x2: margin.left, y1: margin.top, y2: margin.top + plotH, class: "svg-axis" }));

    const endLabelYs = [];
    for (const s of seriesList) {
      const valid = s.points.filter((p) => p.y != null && p.y > 0);
      if (valid.length < 2) continue;
      svg.appendChild(
        svgEl("polyline", {
          points: valid.map((p) => `${xScale(p.x).toFixed(1)},${yScale(p.y).toFixed(1)}`).join(" "),
          fill: "none",
          stroke: s.color,
          "stroke-width": s.width || 2.1,
          "stroke-dasharray": s.dashed ? "5 3" : null,
        })
      );
      for (const p of valid) {
        const c = svgEl("circle", {
          cx: xScale(p.x).toFixed(1),
          cy: yScale(p.y).toFixed(1),
          r: 3.8,
          fill: p.isProj ? cssVar("--surface") : s.color,
          stroke: s.color,
          "stroke-width": 1.6,
          class: "svg-point",
        });
        c.addEventListener("mouseenter", (e) => showTooltip(e, `${s.label} (${p.x})`, p.tooltipRows, p.note));
        c.addEventListener("mousemove", moveTooltip);
        c.addEventListener("mouseleave", hideTooltip);
        svg.appendChild(c);
      }
      const last = valid[valid.length - 1];
      let ly = yScale(last.y) + 3.5;
      while (endLabelYs.some((prev) => Math.abs(prev - ly) < 13)) {
        ly += 13;
      }
      endLabelYs.push(ly);
      svg.appendChild(
        svgEl(
          "text",
          {
            x: (xScale(last.x) + 8).toFixed(1),
            y: Math.min(margin.top + plotH - 2, Math.max(margin.top + 10, ly)).toFixed(1),
            class: "svg-annotation",
            fill: s.color,
          },
          s.endLabel(last.y)
        )
      );
    }
    container.appendChild(svg);
  }

  function renderAiPctGdpChart(container, annual, isLog) {
    container.innerHTML = "";
    const rows = annual.filter((r) => r.ai_spend_pct_world_gdp != null);
    const W = 620;
    const H = 300;
    const margin = { top: 20, right: 20, bottom: 34, left: 60 };
    const plotW = W - margin.left - margin.right;
    const plotH = H - margin.top - margin.bottom;

    const vals = rows.map((r) => r.ai_spend_pct_world_gdp);
    const { domainMin, domainMax, ticks } = getYTicks(Math.min(...vals), Math.max(...vals), isLog);
    const yScale = (y) => {
      if (isLog) {
        const ly = Math.log10(Math.max(y, domainMin));
        return margin.top + plotH * (1 - (ly - Math.log10(domainMin)) / (Math.log10(domainMax) - Math.log10(domainMin)));
      }
      return margin.top + plotH * (1 - (y - domainMin) / (domainMax - domainMin));
    };

    const svg = svgEl("svg", { viewBox: `0 0 ${W} ${H}`, class: "chart-svg", role: "img" });
    for (const t of ticks) {
      const py = yScale(t);
      if (py < margin.top - 4 || py > margin.top + plotH + 4) continue;
      svg.appendChild(svgEl("line", { x1: margin.left, x2: W - margin.right, y1: py, y2: py, class: "svg-grid" }));
      svg.appendChild(
        svgEl(
          "text",
          { x: margin.left - 8, y: py + 3.5, "text-anchor": "end", class: "svg-axis-label" },
          t >= 0.1 ? `${t.toFixed(2)}%` : `${t.toFixed(3)}%`
        )
      );
    }

    const baseLine = margin.top + plotH;
    const slot = plotW / rows.length;
    const barW = Math.min(44, slot * 0.62);

    rows.forEach((r, idx) => {
      const bx = margin.left + idx * slot + (slot - barW) / 2;
      const topY = yScale(r.ai_spend_pct_world_gdp);
      const rect = svgEl("rect", {
        x: bx.toFixed(1),
        y: topY.toFixed(1),
        width: barW.toFixed(1),
        height: Math.max(2, baseLine - topY).toFixed(1),
        fill: r.year <= 2021 ? cssVar("--c-slate") : cssVar("--c-primary"),
        opacity: r.ai_spend_annualized ? 0.6 : 0.9,
        stroke: r.ai_spend_annualized ? cssVar("--c-primary") : "none",
        "stroke-dasharray": r.ai_spend_annualized ? "4 2" : null,
        rx: 2,
        class: "svg-bar",
      });
      const tooltipRows = [
        ["AI chip spend / World GDP", `${r.ai_spend_pct_world_gdp.toFixed(3)}% (${(r.ai_spend_pct_world_gdp * 100).toFixed(1)} bps)`],
        ["Annual AI chip spend", `$${r.ai_chip_spend_nominal_billions.toFixed(1)}B`],
        ["Nominal World GDP", `$${r.gdp_nominal_usd_trillions.toFixed(1)}T`],
      ];
      const note = r.ai_spend_annualized
        ? `Annualized from ${r.complete_quarters_used} complete 2026 quarters vs. IMF WEO 2026 nominal GDP estimate.`
        : r.year <= 2021
        ? "Uses 2020–2021 NVIDIA SEC Data Center revenue backfill."
        : "Epoch AI annual chip sales vs. World Bank nominal World GDP.";
      rect.addEventListener("mouseenter", (e) => showTooltip(e, `${r.year}${r.ai_spend_annualized ? " (H1 ann.)" : ""}`, tooltipRows, note));
      rect.addEventListener("mousemove", moveTooltip);
      rect.addEventListener("mouseleave", hideTooltip);
      svg.appendChild(rect);

      svg.appendChild(
        svgEl(
          "text",
          {
            x: (bx + barW / 2).toFixed(1),
            y: Math.max(margin.top + 10, topY - 5).toFixed(1),
            "text-anchor": "middle",
            class: "svg-axis-label",
          },
          r.ai_spend_pct_world_gdp >= 0.05
            ? `${r.ai_spend_pct_world_gdp.toFixed(2)}%`
            : `${r.ai_spend_pct_world_gdp.toFixed(3)}%`
        )
      );
      svg.appendChild(
        svgEl(
          "text",
          { x: (bx + barW / 2).toFixed(1), y: H - 12, "text-anchor": "middle", class: "svg-axis-label" },
          r.ai_spend_annualized ? `${r.year}*` : String(r.year)
        )
      );
    });

    svg.appendChild(svgEl("line", { x1: margin.left, x2: W - margin.right, y1: baseLine, y2: baseLine, class: "svg-axis" }));
    svg.appendChild(svgEl("line", { x1: margin.left, x2: margin.left, y1: margin.top, y2: baseLine, class: "svg-axis" }));
    container.appendChild(svg);
  }

  function renderMacroPanels(isLog) {
    const we = DATA.world_economy;
    const annual = we.annual;
    const years = annual.map((r) => r.year);

    // Panel 7: World Economic Growth
    if (state.gdpMode === "growth") {
      document.getElementById("stats-world-gdp").innerHTML = `
        <span>2025 Actual: <strong>+${we.summary.latest_actual_ppp_growth_pct}% PPP</strong> / <strong>+${we.summary.latest_actual_mer_growth_pct}% MER</strong></span>
        <span>2026 IMF Est.: <strong>+${we.summary.latest_ppp_growth_pct}% PPP</strong></span>
      `;
      renderWorldGdpGrowthChart(document.getElementById("chart-world-gdp"), annual);
      renderLegend(document.getElementById("legend-world-gdp"), [
        { label: "Real GDP (PPP-weighted)", color: cssVar("--c-primary"), kind: "square" },
        { label: "Real GDP (Market FX / MER)", color: cssVar("--c-secondary"), kind: "square" },
        { label: "Real GDP per capita", color: cssVar("--c-amber"), kind: "square" },
      ]);
    } else {
      document.getElementById("stats-world-gdp").innerHTML = `
        <span>2020→2026 Cumulative: <strong>${annual[annual.length - 1].real_gdp_index_ppp}</strong> (PPP) / <strong>${annual[annual.length - 1].real_gdp_index_mer}</strong> (MER)</span>
        <span>Avg CAGR: <strong>+${we.trend_real_gdp_mer.cagr_pct}%/yr</strong></span>
      `;
      renderMultiLineChart(
        document.getElementById("chart-world-gdp"),
        years,
        [
          {
            label: "Real GDP Index (PPP)",
            color: cssVar("--c-primary"),
            endLabel: (v) => `PPP ${v.toFixed(1)}`,
            points: annual.map((r) => ({
              x: r.year,
              y: r.real_gdp_index_ppp,
              isProj: r.is_projection,
              tooltipRows: [
                ["Index (2020 = 100)", r.real_gdp_index_ppp.toFixed(1)],
                ["Annual PPP growth", `${r.gdp_real_growth_ppp_pct > 0 ? "+" : ""}${r.gdp_real_growth_ppp_pct}%`],
                ["PPP GDP (2021 intl $)", `$${r.gdp_ppp_const_trillions.toFixed(1)}T`],
              ],
              note: r.source,
            })),
          },
          {
            label: "Real GDP Index (MER)",
            color: cssVar("--c-secondary"),
            dashed: true,
            endLabel: (v) => `MER ${v.toFixed(1)}`,
            points: annual.map((r) => ({
              x: r.year,
              y: r.real_gdp_index_mer,
              isProj: r.is_projection,
              tooltipRows: [
                ["Index (2020 = 100)", r.real_gdp_index_mer.toFixed(1)],
                ["Annual MER growth", `${r.gdp_real_growth_mer_pct > 0 ? "+" : ""}${r.gdp_real_growth_mer_pct}%`],
                ["Nominal World GDP", `$${r.gdp_nominal_usd_trillions.toFixed(1)}T`],
              ],
              note: r.source,
            })),
          },
        ],
        (v) => v.toFixed(0),
        false
      );
      renderLegend(document.getElementById("legend-world-gdp"), [
        { label: "Real World GDP Index — PPP (2020=100)", color: cssVar("--c-primary"), kind: "line" },
        { label: "Real World GDP Index — MER (2020=100)", color: cssVar("--c-secondary"), kind: "line" },
      ]);
    }

    // Panel 8: AI Scaling vs. World Economy
    if (state.macroCompareMode === "pct_gdp") {
      const first = annual[0];
      const last = annual[annual.length - 1];
      document.getElementById("stats-ai-vs-gdp").innerHTML = `
        <span>2020: <strong>${first.ai_spend_pct_world_gdp.toFixed(3)}%</strong></span>
        <span>2025: <strong>${annual[annual.length - 2].ai_spend_pct_world_gdp.toFixed(2)}%</strong></span>
        <span>2026 (H1 ann.): <strong>${last.ai_spend_pct_world_gdp.toFixed(2)}%</strong> ($${last.ai_chip_spend_nominal_billions.toFixed(0)}B)</span>
      `;
      renderAiPctGdpChart(document.getElementById("chart-ai-vs-gdp"), annual, isLog);
      renderLegend(document.getElementById("legend-ai-vs-gdp"), [
        { label: "Epoch AI chip spend / World Bank GDP (2022–2026*)", color: cssVar("--c-primary"), kind: "square" },
        { label: "2020–2021 SEC backfill / World Bank GDP", color: cssVar("--c-slate"), kind: "square" },
      ]);
    } else {
      const idxRows = we.indexed_vs_2020;
      const last = idxRows[idxRows.length - 1];
      document.getElementById("stats-ai-vs-gdp").innerHTML = `
        <span>World GDP: <strong>${last.world_real_gdp.toFixed(2)}×</strong></span>
        <span>Chip $: <strong>${last.ai_chip_spend.toFixed(0)}×</strong></span>
        <span>Chip H100e: <strong>${last.ai_chip_compute.toFixed(0)}×</strong></span>
        <span>Frontier FLOP: <strong>${fmtCompact(last.frontier_compute)}×</strong></span>
      `;
      renderMultiLineChart(
        document.getElementById("chart-ai-vs-gdp"),
        years,
        [
          {
            label: "Frontier Compute",
            color: cssVar("--c-crimson"),
            endLabel: (v) => `FLOP ${fmtCompact(v)}×`,
            points: idxRows.map((r) => ({
              x: r.year,
              y: r.frontier_compute,
              tooltipRows: [["Cumulative vs 2020", `${fmtCompact(r.frontier_compute)}×`]],
            })),
          },
          {
            label: "AI Chip Compute Shipped",
            color: cssVar("--c-primary"),
            endLabel: (v) => `H100e ${fmtCompact(v)}×`,
            points: idxRows.map((r) => ({
              x: r.year,
              y: r.ai_chip_compute,
              isProj: r.is_projection,
              tooltipRows: [["Cumulative vs 2020", `${fmtCompact(r.ai_chip_compute)}×`]],
            })),
          },
          {
            label: "AI Chip Spend (2026 $)",
            color: cssVar("--c-amber"),
            endLabel: (v) => `Spend ${v.toFixed(0)}×`,
            points: idxRows.map((r) => ({
              x: r.year,
              y: r.ai_chip_spend,
              isProj: r.is_projection,
              tooltipRows: [["Cumulative vs 2020", `${r.ai_chip_spend.toFixed(1)}×`]],
            })),
          },
          {
            label: "GPU Memory BW",
            color: cssVar("--c-secondary"),
            endLabel: (v) => `BW ${v.toFixed(1)}×`,
            points: idxRows.map((r) => ({
              x: r.year,
              y: r.gpu_memory_bw,
              tooltipRows: [["Cumulative vs 2020", `${r.gpu_memory_bw.toFixed(1)}×`]],
            })),
          },
          {
            label: "World Real GDP",
            color: cssVar("--c-slate"),
            dashed: true,
            width: 2.4,
            endLabel: (v) => `GDP ${v.toFixed(2)}×`,
            points: idxRows.map((r) => ({
              x: r.year,
              y: r.world_real_gdp,
              isProj: r.is_projection,
              tooltipRows: [["Cumulative vs 2020", `${r.world_real_gdp.toFixed(3)}× (+${((r.world_real_gdp - 1) * 100).toFixed(1)}%)`]],
            })),
          },
        ],
        (v) => `${fmtCompact(v)}×`,
        isLog
      );
      renderLegend(document.getElementById("legend-ai-vs-gdp"), [
        { label: "Frontier Compute", color: cssVar("--c-crimson"), kind: "line" },
        { label: "AI Chip H100e Shipped", color: cssVar("--c-primary"), kind: "line" },
        { label: "AI Chip Spend (2026 USD)", color: cssVar("--c-amber"), kind: "line" },
        { label: "GPU Memory BW", color: cssVar("--c-secondary"), kind: "line" },
        { label: "World Real GDP (MER)", color: cssVar("--c-slate"), kind: "line" },
      ]);
    }

    if (DATA.productivity) {
      renderProductivityPanels();
    }
  }

  function renderSignedLineChart(container, xMin, xMax, seriesList, yFormatter, zeroLine) {
    container.innerHTML = "";
    const W = 620;
    const H = 300;
    const margin = { top: 18, right: 102, bottom: 34, left: 56 };
    const plotW = W - margin.left - margin.right;
    const plotH = H - margin.top - margin.bottom;

    const ys = seriesList.flatMap((s) => s.points.map((p) => p.y)).filter((v) => v != null && isFinite(v));
    if (!ys.length) return;
    let minY = Math.min(...ys);
    let maxY = Math.max(...ys);
    if (zeroLine) {
      minY = Math.min(minY, -0.5);
      maxY = Math.max(maxY, 1.0);
    }
    const pad = Math.max((maxY - minY) * 0.12, 0.5);
    minY -= pad;
    maxY += pad;

    const rawStep = (maxY - minY) / 5;
    const mag = Math.pow(10, Math.floor(Math.log10(Math.max(rawStep, 1e-6))));
    const norm = rawStep / mag;
    const step = (norm <= 1 ? 1 : norm <= 2 ? 2 : norm <= 5 ? 5 : 10) * mag;
    const tickStart = Math.ceil(minY / step) * step;
    const ticks = [];
    for (let t = tickStart; t <= maxY + step * 0.01; t += step) {
      ticks.push(Math.round(t * 1000) / 1000);
    }

    const xScale = (x) => margin.left + ((x - xMin) / Math.max(0.1, xMax - xMin)) * plotW;
    const yScale = (y) => margin.top + plotH * (1 - (y - minY) / (maxY - minY));

    const svg = svgEl("svg", { viewBox: `0 0 ${W} ${H}`, class: "chart-svg", role: "img" });
    for (const t of ticks) {
      const py = yScale(t);
      if (py < margin.top - 4 || py > margin.top + plotH + 4) continue;
      svg.appendChild(
        svgEl("line", {
          x1: margin.left,
          x2: W - margin.right,
          y1: py,
          y2: py,
          class: zeroLine && Math.abs(t) < 1e-6 ? "svg-axis" : "svg-grid",
        })
      );
      svg.appendChild(
        svgEl("text", { x: margin.left - 8, y: py + 3.5, "text-anchor": "end", class: "svg-axis-label" }, yFormatter(t))
      );
    }
    for (let yr = Math.ceil(xMin); yr <= Math.floor(xMax); yr++) {
      const px = xScale(yr);
      svg.appendChild(svgEl("line", { x1: px, x2: px, y1: margin.top, y2: margin.top + plotH, class: "svg-grid" }));
      svg.appendChild(svgEl("text", { x: px, y: H - 12, "text-anchor": "middle", class: "svg-axis-label" }, String(yr)));
    }
    svg.appendChild(svgEl("line", { x1: margin.left, x2: W - margin.right, y1: margin.top + plotH, y2: margin.top + plotH, class: "svg-axis" }));
    svg.appendChild(svgEl("line", { x1: margin.left, x2: margin.left, y1: margin.top, y2: margin.top + plotH, class: "svg-axis" }));

    const endLabelYs = [];
    for (const s of seriesList) {
      const valid = s.points.filter((p) => p.y != null && isFinite(p.y));
      if (valid.length < 2) continue;
      svg.appendChild(
        svgEl("polyline", {
          points: valid.map((p) => `${xScale(p.x).toFixed(1)},${yScale(p.y).toFixed(1)}`).join(" "),
          fill: "none",
          stroke: s.color,
          "stroke-width": s.width || 2.0,
          "stroke-dasharray": s.dashed ? "5 3" : null,
        })
      );
      for (const p of valid) {
        const c = svgEl("circle", {
          cx: xScale(p.x).toFixed(1),
          cy: yScale(p.y).toFixed(1),
          r: s.radius || 3.2,
          fill: s.hollow ? cssVar("--surface") : s.color,
          stroke: s.color,
          "stroke-width": 1.5,
          class: "svg-point",
        });
        c.addEventListener("mouseenter", (e) => showTooltip(e, p.title, p.tooltipRows, p.note));
        c.addEventListener("mousemove", moveTooltip);
        c.addEventListener("mouseleave", hideTooltip);
        svg.appendChild(c);
      }
      const last = valid[valid.length - 1];
      let ly = yScale(last.y) + 3.5;
      while (endLabelYs.some((prev) => Math.abs(prev - ly) < 13)) {
        ly += 13;
      }
      endLabelYs.push(ly);
      svg.appendChild(
        svgEl(
          "text",
          {
            x: (xScale(last.x) + 7).toFixed(1),
            y: Math.min(margin.top + plotH - 2, Math.max(margin.top + 10, ly)).toFixed(1),
            class: "svg-annotation",
            fill: s.color,
          },
          s.endLabel(last.y)
        )
      );
    }
    container.appendChild(svg);
  }

  function renderProductivityPanels() {
    const pr = DATA.productivity;
    const usQ = pr.us_quarterly;
    const glA = pr.global_annual;
    const ps = pr.summary;

    // Panel 9: Labor Productivity (US Quarterly Output/Hr & Global Annual Output/Worker)
    if (state.lpMode === "index") {
      document.getElementById("stats-labor-prod").innerHTML = `
        <span>US ${ps.latest_us_quarter}: <strong>${ps.latest_us_lp_index.toFixed(1)}</strong> (${pr.trend_us_lp ? `+${pr.trend_us_lp.cagr_pct}%/yr` : "—"})</span>
        <span>Global ${ps.latest_global_year}: <strong>${ps.latest_global_lp_index.toFixed(1)}</strong> ($${(ps.latest_global_gdp_per_worker / 1000).toFixed(1)}K/worker)</span>
      `;
      renderSignedLineChart(
        document.getElementById("chart-labor-prod"),
        2020,
        2027,
        [
          {
            label: "US Output / Hour",
            color: cssVar("--c-primary"),
            radius: 2.8,
            endLabel: (v) => `US ${v.toFixed(1)}`,
            points: usQ.map((r) => ({
              x: r.year,
              y: r.us_lp_index,
              title: `US Business Labor Productivity (${r.quarter})`,
              tooltipRows: [
                ["Index (2019 Q4 = 100)", r.us_lp_index.toFixed(2)],
                ["4-Qtr YoY Growth", r.us_lp_yoy_pct != null ? `${r.us_lp_yoy_pct > 0 ? "+" : ""}${r.us_lp_yoy_pct}%` : "—"],
                ["Quarterly Ann. dLP", `${r.dLP_ann_pct > 0 ? "+" : ""}${r.dLP_ann_pct}%`],
              ],
              note: "San Francisco Fed (Fernald) US business-sector growth accounting.",
            })),
          },
          {
            label: "Global Output / Worker",
            color: cssVar("--c-secondary"),
            dashed: true,
            radius: 4.2,
            endLabel: (v) => `Global ${v.toFixed(1)}`,
            points: glA.map((r) => ({
              x: r.year_mid,
              y: r.global_lp_index_2019,
              title: `Global GDP per Worker (${r.year})`,
              tooltipRows: [
                ["Index (2019 = 100)", r.global_lp_index_2019.toFixed(2)],
                ["GDP / Worker (2021 PPP $)", `$${r.gdp_per_worker_2021_ppp_usd.toLocaleString()}`],
                ["Annual YoY Growth", `${r.global_lp_yoy_pct > 0 ? "+" : ""}${r.global_lp_yoy_pct}%`],
              ],
              note: r.source,
            })),
          },
        ],
        (v) => v.toFixed(0),
        false
      );
      renderLegend(document.getElementById("legend-labor-prod"), [
        { label: "US Business Output / Hour (FRBSF, 2019 Q4=100)", color: cssVar("--c-primary"), kind: "line" },
        { label: "Global GDP / Employed Worker (World Bank PPP, 2019=100)", color: cssVar("--c-secondary"), kind: "line" },
      ]);
    } else {
      document.getElementById("stats-labor-prod").innerHTML = `
        <span>US ${ps.latest_us_quarter}: <strong>${ps.latest_us_lp_yoy_pct > 0 ? "+" : ""}${ps.latest_us_lp_yoy_pct}% YoY</strong></span>
        <span>Global ${ps.latest_global_year}: <strong>${ps.latest_global_lp_yoy_pct > 0 ? "+" : ""}${ps.latest_global_lp_yoy_pct}% YoY</strong></span>
      `;
      renderSignedLineChart(
        document.getElementById("chart-labor-prod"),
        2020,
        2027,
        [
          {
            label: "US LP YoY %",
            color: cssVar("--c-primary"),
            radius: 2.8,
            endLabel: (v) => `US ${v > 0 ? "+" : ""}${v.toFixed(1)}%`,
            points: usQ.map((r) => ({
              x: r.year,
              y: r.us_lp_yoy_pct,
              title: `US Labor Productivity YoY (${r.quarter})`,
              tooltipRows: [
                ["4-Qtr YoY Growth", `${r.us_lp_yoy_pct > 0 ? "+" : ""}${r.us_lp_yoy_pct}%`],
                ["Quarterly Ann. dLP", `${r.dLP_ann_pct > 0 ? "+" : ""}${r.dLP_ann_pct}%`],
                ["Index (2019 Q4=100)", r.us_lp_index.toFixed(1)],
              ],
              note: "4-quarter log-cumulated percent change from FRBSF Fernald data.",
            })),
          },
          {
            label: "Global LP YoY %",
            color: cssVar("--c-secondary"),
            dashed: true,
            radius: 4.2,
            endLabel: (v) => `Global +${v.toFixed(1)}%`,
            points: glA.map((r) => ({
              x: r.year_mid,
              y: r.global_lp_yoy_pct,
              title: `Global Output / Worker YoY (${r.year})`,
              tooltipRows: [
                ["Annual YoY Growth", `${r.global_lp_yoy_pct > 0 ? "+" : ""}${r.global_lp_yoy_pct}%`],
                ["GDP / Worker (2021 PPP $)", `$${r.gdp_per_worker_2021_ppp_usd.toLocaleString()}`],
              ],
              note: r.source,
            })),
          },
        ],
        (v) => `${v > 0 ? "+" : ""}${v.toFixed(1)}%`,
        true
      );
      renderLegend(document.getElementById("legend-labor-prod"), [
        { label: "US Output / Hour (4-Qtr YoY %)", color: cssVar("--c-primary"), kind: "line" },
        { label: "Global GDP / Employed Worker (Annual YoY %)", color: cssVar("--c-secondary"), kind: "line" },
      ]);
    }

    // Panel 10: Total Factor Productivity (US Labor Prod vs Raw TFP vs Utilization-Adjusted TFP)
    if (state.tfpMode === "index") {
      document.getElementById("stats-tfp").innerHTML = `
        <span>LP: <strong>${ps.latest_us_lp_index.toFixed(1)}</strong></span>
        <span>Raw TFP: <strong>${ps.latest_us_tfp_index.toFixed(1)}</strong></span>
        <span>Util-Adj TFP: <strong>${ps.latest_us_tfp_util_index.toFixed(1)}</strong> (${pr.trend_us_tfp_util ? `+${pr.trend_us_tfp_util.cagr_pct}%/yr` : "—"})</span>
      `;
      renderSignedLineChart(
        document.getElementById("chart-tfp"),
        2020,
        2027,
        [
          {
            label: "US Labor Productivity",
            color: cssVar("--c-slate"),
            dashed: true,
            radius: 2.5,
            endLabel: (v) => `LP ${v.toFixed(1)}`,
            points: usQ.map((r) => ({
              x: r.year,
              y: r.us_lp_index,
              title: `US Business Productivity (${r.quarter})`,
              tooltipRows: [
                ["Labor Productivity", r.us_lp_index.toFixed(2)],
                ["Raw TFP", r.us_tfp_index.toFixed(2)],
                ["Util-Adjusted TFP", r.us_tfp_util_index.toFixed(2)],
                ...(r.cap_deepening_contrib_pct != null ? [["Capital deepening (ann.)", `${r.cap_deepening_contrib_pct > 0 ? "+" : ""}${r.cap_deepening_contrib_pct}%`]] : []),
              ],
              note: "Gap between LP and TFP reflects capital deepening (incl. AI capex) & labor quality.",
            })),
          },
          {
            label: "Raw TFP",
            color: cssVar("--c-amber"),
            radius: 2.8,
            endLabel: (v) => `TFP ${v.toFixed(1)}`,
            points: usQ.map((r) => ({
              x: r.year,
              y: r.us_tfp_index,
              title: `US Raw TFP (${r.quarter})`,
              tooltipRows: [
                ["Raw TFP Index", r.us_tfp_index.toFixed(2)],
                ["4-Qtr YoY", `${r.us_tfp_yoy_pct > 0 ? "+" : ""}${r.us_tfp_yoy_pct}%`],
                ["Util-Adj TFP Index", r.us_tfp_util_index.toFixed(2)],
              ],
              note: "Unadjusted Solow residual (includes cyclical utilization swings).",
            })),
          },
          {
            label: "Util-Adjusted TFP",
            color: cssVar("--c-crimson"),
            width: 2.3,
            radius: 3.1,
            endLabel: (v) => `Util-TFP ${v.toFixed(1)}`,
            points: usQ.map((r) => ({
              x: r.year,
              y: r.us_tfp_util_index,
              title: `US Utilization-Adjusted TFP (${r.quarter})`,
              tooltipRows: [
                ["Util-Adj TFP Index", r.us_tfp_util_index.toFixed(2)],
                ["4-Qtr YoY", `${r.us_tfp_util_yoy_pct > 0 ? "+" : ""}${r.us_tfp_util_yoy_pct}%`],
                ["Quarterly Ann. dTFP_util", `${r.dtfp_util_ann_pct > 0 ? "+" : ""}${r.dtfp_util_ann_pct}%`],
              ],
              note: "Fernald utilization-adjusted TFP — strips out cyclical effort & capacity utilization.",
            })),
          },
        ],
        (v) => v.toFixed(0),
        false
      );
      renderLegend(document.getElementById("legend-tfp"), [
        { label: "US Labor Productivity (LP)", color: cssVar("--c-slate"), kind: "line" },
        { label: "US Raw TFP", color: cssVar("--c-amber"), kind: "line" },
        { label: "US Utilization-Adjusted TFP (pure tech efficiency)", color: cssVar("--c-crimson"), kind: "line" },
      ]);
    } else {
      document.getElementById("stats-tfp").innerHTML = `
        <span>${ps.latest_us_quarter} Raw TFP: <strong>${ps.latest_us_tfp_yoy_pct > 0 ? "+" : ""}${ps.latest_us_tfp_yoy_pct}% YoY</strong></span>
        <span>Util-Adj TFP: <strong>${ps.latest_us_tfp_util_yoy_pct > 0 ? "+" : ""}${ps.latest_us_tfp_util_yoy_pct}% YoY</strong></span>
      `;
      renderSignedLineChart(
        document.getElementById("chart-tfp"),
        2020,
        2027,
        [
          {
            label: "Raw TFP YoY %",
            color: cssVar("--c-amber"),
            radius: 2.8,
            endLabel: (v) => `Raw ${v > 0 ? "+" : ""}${v.toFixed(1)}%`,
            points: usQ.map((r) => ({
              x: r.year,
              y: r.us_tfp_yoy_pct,
              title: `US Raw TFP 4-Qtr YoY (${r.quarter})`,
              tooltipRows: [
                ["Raw TFP 4-Qtr YoY", `${r.us_tfp_yoy_pct > 0 ? "+" : ""}${r.us_tfp_yoy_pct}%`],
                ["Util-Adj TFP 4-Qtr YoY", `${r.us_tfp_util_yoy_pct > 0 ? "+" : ""}${r.us_tfp_util_yoy_pct}%`],
                ["Labor Productivity YoY", `${r.us_lp_yoy_pct > 0 ? "+" : ""}${r.us_lp_yoy_pct}%`],
              ],
            })),
          },
          {
            label: "Util-Adj TFP YoY %",
            color: cssVar("--c-crimson"),
            width: 2.3,
            radius: 3.1,
            endLabel: (v) => `Util ${v > 0 ? "+" : ""}${v.toFixed(1)}%`,
            points: usQ.map((r) => ({
              x: r.year,
              y: r.us_tfp_util_yoy_pct,
              title: `US Utilization-Adjusted TFP YoY (${r.quarter})`,
              tooltipRows: [
                ["Util-Adj TFP 4-Qtr YoY", `${r.us_tfp_util_yoy_pct > 0 ? "+" : ""}${r.us_tfp_util_yoy_pct}%`],
                ["Quarterly Ann. dTFP_util", `${r.dtfp_util_ann_pct > 0 ? "+" : ""}${r.dtfp_util_ann_pct}%`],
                ["Raw TFP 4-Qtr YoY", `${r.us_tfp_yoy_pct > 0 ? "+" : ""}${r.us_tfp_yoy_pct}%`],
              ],
            })),
          },
        ],
        (v) => `${v > 0 ? "+" : ""}${v.toFixed(1)}%`,
        true
      );
      renderLegend(document.getElementById("legend-tfp"), [
        { label: "US Raw TFP (4-Qtr YoY %)", color: cssVar("--c-amber"), kind: "line" },
        { label: "US Utilization-Adjusted TFP (4-Qtr YoY %)", color: cssVar("--c-crimson"), kind: "line" },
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
    else if (sectionKey === "world_economy") rows = DATA.world_economy.annual;
    else if (sectionKey === "ai_vs_gdp") {
      rows =
        state.macroCompareMode === "pct_gdp"
          ? DATA.world_economy.annual
          : DATA.world_economy.indexed_vs_2020;
    } else if (sectionKey === "productivity_global") rows = DATA.productivity.global_annual;
    else if (sectionKey === "productivity_us") rows = DATA.productivity.us_quarterly;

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
      "Annual World Real GDP growth (MER, PPP, per-capita), nominal GDP & global output per worker (2020–2025)",
      "2026 global real GDP projection (+3.1% PPP) extending the macro baseline through 2026",
      "Quarterly US business-sector Labor Productivity, Raw TFP & Utilization-Adjusted TFP (2020 Q1–2026 Q3)",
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
    renderMacroKPIs();
    renderSources();
    renderAll();
  }

  init().catch((err) => {
    console.error("Failed to load AI scaling dashboard data:", err);
    document.getElementById("meta-updated").textContent = "Error loading data";
  });
})();
