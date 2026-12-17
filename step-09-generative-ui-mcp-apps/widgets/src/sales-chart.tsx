import { useState } from "react";
import { createRoot } from "react-dom/client";
import type {
  SalesChartPayload,
  SummaryGroupByPayload,
} from "../../src/widget-types";
import {
  baseCss,
  formatCurrency,
  readStructured,
  safeAreaStyle,
  useWidgetHost,
  WidgetAlert,
  WidgetLoading,
} from "./ui";

const GROUP_LABELS: Record<SummaryGroupByPayload, string> = {
  month: "By month",
  product: "By product",
  customer: "By customer",
};

function isSalesChartPayload(value: unknown): value is SalesChartPayload {
  if (!value || typeof value !== "object") return false;
  const payload = value as Record<string, unknown>;
  return (
    (payload.groupBy === "month" ||
      payload.groupBy === "product" ||
      payload.groupBy === "customer") &&
    Array.isArray(payload.rows) &&
    payload.rows.every((row) => row !== null && typeof row === "object")
  );
}

interface ChartRow {
  key: string;
  label: string;
  revenue: number;
  detail: string;
}

function toChartRows(payload: SalesChartPayload): ChartRow[] {
  return payload.rows.map((row, index) => {
    const label = String(row.label ?? row.id ?? `Row ${index + 1}`);
    const revenueValue = Number(row.revenue ?? 0);
    const revenue = Number.isFinite(revenueValue) ? revenueValue : 0;
    const details: string[] = [];
    if (payload.groupBy === "product" && typeof row.units_sold === "number") {
      details.push(`${row.units_sold} unit${row.units_sold === 1 ? "" : "s"} sold`);
    }
    if (typeof row.order_count === "number") {
      details.push(`${row.order_count} order${row.order_count === 1 ? "" : "s"}`);
    }
    if (payload.groupBy === "customer" && typeof row.city === "string" && row.city) {
      details.push(row.city);
    }
    return {
      key: `${label}-${index}`,
      label,
      revenue,
      detail: details.join(" · "),
    };
  });
}

function SalesChart() {
  const [data, setData] = useChartState();
  const { isConnected, error, hostContext } = useWidgetHost(
    { name: "Stockroom Sales Chart", version: "0.1.0" },
    (result) => {
      const parsed = readStructured(result, isSalesChartPayload);
      setData({
        payload: parsed.data,
        error: parsed.error,
        fallbackText: parsed.data ? null : parsed.text,
      });
    }
  );

  const payload = data.payload;
  const rows = payload ? toChartRows(payload) : [];
  const maxRevenue = rows.reduce((max, row) => Math.max(max, row.revenue), 0);
  const totalRevenue = rows.reduce((sum, row) => sum + row.revenue, 0);
  const topRow = rows.reduce<ChartRow | null>(
    (best, row) => (!best || row.revenue > best.revenue ? row : best),
    null
  );

  return (
    <>
      <style>{baseCss}</style>
      <div className="sk-wrap" style={safeAreaStyle(hostContext)}>
        <div className="sk-head">
          <div>
            <h2 className="sk-title">Sales summary</h2>
            <p className="sk-sub">
              {payload?.description ?? "Signed-in company only"}
            </p>
          </div>
          <span className="sk-badge">
            {payload ? GROUP_LABELS[payload.groupBy] : "Stockroom"}
          </span>
        </div>

        {error ? (
          <WidgetAlert message={`Could not connect to the chat host: ${error.message}`} />
        ) : data.error ? (
          <WidgetAlert message={data.error} />
        ) : data.fallbackText && !payload ? (
          <pre className="sk-fallback">{data.fallbackText}</pre>
        ) : !payload ? (
          <WidgetLoading
            label={isConnected ? "Waiting for sales data…" : "Connecting to chat…"}
          />
        ) : rows.length === 0 ? (
          <div className="sk-empty">No sales data for this grouping yet.</div>
        ) : (
          <>
            <div className="sk-stats">
              <div className="sk-stat">
                <span className="sk-stat-label">Total revenue</span>
                <span className="sk-stat-value">{formatCurrency(totalRevenue)}</span>
              </div>
              <div className="sk-stat">
                <span className="sk-stat-label">Top group</span>
                <span className="sk-stat-value">{topRow ? topRow.label : "—"}</span>
              </div>
              <div className="sk-stat">
                <span className="sk-stat-label">Groups shown</span>
                <span className="sk-stat-value">{rows.length}</span>
              </div>
            </div>

            <figure style={{ margin: 0 }}>
              <figcaption className="sk-sr">
                Revenue {payload.groupBy === "month" ? "by month" : `by ${payload.groupBy}`}, highest value {formatCurrency(maxRevenue)}
              </figcaption>
              <ul className="sk-bars" aria-label={`Revenue ${GROUP_LABELS[payload.groupBy].toLowerCase()}`}>
                {rows.map((row) => {
                  const percent =
                    maxRevenue > 0
                      ? Math.max(1, Math.round((row.revenue / maxRevenue) * 100))
                      : 0;
                  return (
                    <li className="sk-bar-row" key={row.key}>
                      <span className="sk-bar-label">
                        {row.label}
                        {row.detail ? (
                          <span className="sk-bar-detail">{row.detail}</span>
                        ) : null}
                      </span>
                      <span className="sk-bar-track" aria-hidden="true">
                        <span
                          className="sk-bar-fill"
                          style={{ width: `${percent}%` }}
                        />
                      </span>
                      <span className="sk-bar-value">{formatCurrency(row.revenue)}</span>
                    </li>
                  );
                })}
              </ul>
            </figure>
            <p className="sk-note">
              Non-cancelled orders only. Bars scale to the highest group.
            </p>
          </>
        )}
      </div>
    </>
  );
}

interface ChartState {
  payload: SalesChartPayload | null;
  error: string | null;
  fallbackText: string | null;
}

function useChartState() {
  return useState<ChartState>({
    payload: null,
    error: null,
    fallbackText: null,
  });
}

const rootElement = document.getElementById("root");
if (rootElement) {
  createRoot(rootElement).render(<SalesChart />);
}
