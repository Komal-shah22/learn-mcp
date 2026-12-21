import { useState } from "react";
import { createRoot } from "react-dom/client";
import type {
  OrdersTablePayload,
  OrderSummaryPayload,
  ToolResultLike,
} from "../../src/widget-types";
import {
  baseCss,
  formatCurrency,
  readStructured,
  safeAreaStyle,
  statusPillClass,
  useWidgetHost,
  WidgetAlert,
  WidgetLoading,
} from "./ui";

function isOrderSummary(value: unknown): value is OrderSummaryPayload {
  if (!value || typeof value !== "object") return false;
  const order = value as Record<string, unknown>;
  return (
    typeof order.order_id === "string" &&
    typeof order.order_date === "string" &&
    typeof order.status === "string" &&
    typeof order.customer_name === "string" &&
    typeof order.total === "number"
  );
}

function isOrdersTablePayload(value: unknown): value is OrdersTablePayload {
  if (!value || typeof value !== "object") return false;
  const payload = value as Record<string, unknown>;
  return (
    Array.isArray(payload.orders) &&
    payload.orders.every(isOrderSummary) &&
    typeof payload.hasMore === "boolean"
  );
}

function initialListArgs(args: Record<string, unknown>): Record<string, unknown> {
  const allowed = [
    "startDate",
    "endDate",
    "customerId",
    "productId",
    "status",
    "limit",
  ] as const;
  const out: Record<string, unknown> = {};
  for (const key of allowed) {
    if (args[key] !== undefined) out[key] = args[key];
  }
  return out;
}

function filterSummary(args: Record<string, unknown>): string {
  const parts: string[] = [];
  if (typeof args.startDate === "string") parts.push(`from ${args.startDate}`);
  if (typeof args.endDate === "string") parts.push(`to ${args.endDate}`);
  if (typeof args.status === "string") parts.push(`status ${args.status}`);
  if (typeof args.customerId === "string") parts.push(`customer ${args.customerId}`);
  if (typeof args.productId === "string") parts.push(`product ${args.productId}`);
  return parts.length > 0 ? parts.join(" · ") : "Newest first";
}

function OrdersTable() {
  const [data, setData] = useState<OrdersTablePayload | null>(null);
  const [resultError, setResultError] = useState<string | null>(null);
  const [fallbackText, setFallbackText] = useState<string | null>(null);
  const [args, setArgs] = useState<Record<string, unknown>>({});
  const [loadingMore, setLoadingMore] = useState(false);
  const [moreError, setMoreError] = useState<string | null>(null);

  const { app, isConnected, error, hostContext } = useWidgetHost(
    { name: "Stockroom Orders Table", version: "0.1.0" },
    (result) => {
      const parsed = readStructured(result, isOrdersTablePayload);
      setData(parsed.data);
      setResultError(parsed.error);
      setFallbackText(parsed.data ? null : parsed.text);
      setMoreError(null);
    },
    (input) => setArgs(input)
  );

  async function loadMore() {
    if (!app || !data?.nextCursor || loadingMore) return;
    setLoadingMore(true);
    setMoreError(null);
    try {
      const result = (await app.callServerTool({
        name: "list_orders",
        arguments: {
          ...initialListArgs(args),
          cursor: data.nextCursor,
        },
      })) as unknown as ToolResultLike;
      const parsed = readStructured(result, isOrdersTablePayload);
      if (!parsed.data) {
        setMoreError(parsed.error ?? parsed.text ?? "Could not load more orders.");
        return;
      }
      const nextPage = parsed.data;
      setData((previous) => {
        if (!previous) return nextPage;
        const seen = new Set(previous.orders.map((order) => order.order_id));
        const merged = [
          ...previous.orders,
          ...nextPage.orders.filter((order) => !seen.has(order.order_id)),
        ];
        return {
          orders: merged,
          count: merged.length,
          hasMore: nextPage.hasMore,
          nextCursor: nextPage.nextCursor,
        };
      });
    } catch (err) {
      setMoreError(
        err instanceof Error
          ? err.message
          : "Could not reach the server to load more orders."
      );
    } finally {
      setLoadingMore(false);
    }
  }

  return (
    <>
      <style>{baseCss}</style>
      <div className="sk-wrap" style={safeAreaStyle(hostContext)}>
        <div className="sk-head">
          <div>
            <h2 className="sk-title">Orders</h2>
            <p className="sk-sub">
              {data
                ? `${data.orders.length} order${data.orders.length === 1 ? "" : "s"} · ${filterSummary(args)}`
                : "Signed-in company only"}
            </p>
          </div>
          <span className="sk-badge">Stockroom</span>
        </div>

        {error ? (
          <WidgetAlert message={`Could not connect to the chat host: ${error.message}`} />
        ) : resultError ? (
          <WidgetAlert message={resultError} />
        ) : fallbackText && !data ? (
          <pre className="sk-fallback">{fallbackText}</pre>
        ) : !data ? (
          <WidgetLoading
            label={isConnected ? "Waiting for orders…" : "Connecting to chat…"}
          />
        ) : (
          <>
            {data.orders.length === 0 ? (
              <div className="sk-empty">No orders matched those filters.</div>
            ) : (
              <div className="sk-table-wrap">
                <table className="sk-table">
                  <caption className="sk-sr">
                    Stockroom orders for the signed-in company, newest first
                  </caption>
                  <thead>
                    <tr>
                      <th scope="col">Order</th>
                      <th scope="col">Date</th>
                      <th scope="col">Customer</th>
                      <th scope="col">Status</th>
                      <th scope="col" className="num">
                        Total
                      </th>
                    </tr>
                  </thead>
                  <tbody>
                    {data.orders.map((order) => (
                      <tr key={order.order_id}>
                        <td className="sk-mono">{order.order_id}</td>
                        <td>{order.order_date}</td>
                        <td>{order.customer_name}</td>
                        <td>
                          <span className={statusPillClass(order.status)}>
                            {order.status}
                          </span>
                        </td>
                        <td className="num">{formatCurrency(order.total)}</td>
                      </tr>
                    ))}
                  </tbody>
                </table>
              </div>
            )}

            {moreError ? <WidgetAlert message={moreError} /> : null}

            <div className="sk-footer">
              <span>
                {data.hasMore
                  ? "More orders are available."
                  : data.orders.length > 0
                    ? "End of results."
                    : ""}
              </span>
              {data.hasMore && data.nextCursor ? (
                <button
                  type="button"
                  className="sk-btn"
                  onClick={loadMore}
                  disabled={loadingMore || !isConnected}
                  aria-busy={loadingMore}
                >
                  {loadingMore ? "Loading…" : "Load more"}
                </button>
              ) : null}
            </div>
          </>
        )}
      </div>
    </>
  );
}

const rootElement = document.getElementById("root");
if (rootElement) {
  createRoot(rootElement).render(<OrdersTable />);
}
