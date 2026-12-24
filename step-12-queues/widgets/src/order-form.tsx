import { useEffect, useRef, useState, type FormEvent } from "react";
import { createRoot } from "react-dom/client";
import type {
  CreatedOrderPayload,
  OrderFormPayload,
  OrderFormProduct,
  ToolResultLike,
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

function isOrderFormPayload(value: unknown): value is OrderFormPayload {
  if (!value || typeof value !== "object") return false;
  const payload = value as Record<string, unknown>;
  const customersOk =
    Array.isArray(payload.customers) &&
    payload.customers.every(
      (customer) =>
        customer !== null &&
        typeof customer === "object" &&
        typeof (customer as Record<string, unknown>).id === "string" &&
        typeof (customer as Record<string, unknown>).name === "string"
    );
  const productsOk =
    Array.isArray(payload.products) &&
    payload.products.every(
      (product) =>
        product !== null &&
        typeof product === "object" &&
        typeof (product as Record<string, unknown>).id === "string" &&
        typeof (product as Record<string, unknown>).name === "string" &&
        typeof (product as Record<string, unknown>).priceCents === "number"
    );
  return customersOk && productsOk;
}

function isCreatedOrderResult(
  value: unknown
): value is { order: CreatedOrderPayload } {
  if (!value || typeof value !== "object") return false;
  const order = (value as Record<string, unknown>).order;
  if (!order || typeof order !== "object") return false;
  const candidate = order as Record<string, unknown>;
  return (
    typeof candidate.orderId === "string" &&
    typeof candidate.customerName === "string" &&
    typeof candidate.status === "string" &&
    typeof candidate.total === "number" &&
    Array.isArray(candidate.items)
  );
}

interface LineItemState {
  key: number;
  productId: string;
  quantity: string;
}

const MAX_LINE_ITEMS = 20;
const MAX_QUANTITY = 10000;

function OrderForm() {
  const [payload, setPayload] = useState<OrderFormPayload | null>(null);
  const [resultError, setResultError] = useState<string | null>(null);
  const [fallbackText, setFallbackText] = useState<string | null>(null);
  const [initialArgs, setInitialArgs] = useState<Record<string, unknown>>({});
  const [ready, setReady] = useState(false);

  const [customerId, setCustomerId] = useState("");
  const [status, setStatus] = useState<"pending" | "paid">("pending");
  const [items, setItems] = useState<LineItemState[]>([]);
  const [submitting, setSubmitting] = useState(false);
  const [submitError, setSubmitError] = useState<string | null>(null);
  const [createdOrder, setCreatedOrder] = useState<CreatedOrderPayload | null>(
    null
  );
  const [sending, setSending] = useState(false);
  const [messageSent, setMessageSent] = useState(false);
  const [messageError, setMessageError] = useState<string | null>(null);

  const nextKey = useRef(1);
  const touched = useRef(false);

  const { app, isConnected, error, hostContext } = useWidgetHost(
    { name: "Stockroom Order Form", version: "0.1.0" },
    (result) => {
      const parsed = readStructured(result, isOrderFormPayload);
      setPayload(parsed.data);
      setResultError(parsed.error);
      setFallbackText(parsed.data ? null : parsed.text);
    },
    (input) => setInitialArgs(input)
  );

  // Fill the form from show_order_form's options and any prefill arguments.
  // Re-runs if the tool-input notification arrives after the tool result,
  // until the user edits a field.
  useEffect(() => {
    if (!payload || touched.current) return;
    const preferredCustomer =
      typeof initialArgs.customerId === "string" &&
      payload.customers.some((customer) => customer.id === initialArgs.customerId)
        ? initialArgs.customerId
        : (payload.customers[0]?.id ?? "");
    const preferredProduct =
      typeof initialArgs.productId === "string" &&
      payload.products.some((product) => product.id === initialArgs.productId)
        ? initialArgs.productId
        : (payload.products[0]?.id ?? "");
    const rawQuantity = initialArgs.quantity;
    const preferredQuantity =
      typeof rawQuantity === "number" &&
      Number.isInteger(rawQuantity) &&
      rawQuantity >= 1 &&
      rawQuantity <= MAX_QUANTITY
        ? String(rawQuantity)
        : "1";

    setCustomerId(preferredCustomer);
    setStatus(initialArgs.status === "paid" ? "paid" : "pending");
    setItems(
      payload.products.length > 0
        ? [
            {
              key: nextKey.current++,
              productId: preferredProduct,
              quantity: preferredQuantity,
            },
          ]
        : []
    );
    setReady(true);
  }, [payload, initialArgs]);

  const productsById = new Map<string, OrderFormProduct>(
    (payload?.products ?? []).map((product) => [product.id, product])
  );
  const estimatedTotal = items.reduce((sum, item) => {
    const product = productsById.get(item.productId);
    const quantity = Number(item.quantity);
    if (!product || !Number.isInteger(quantity) || quantity < 1) return sum;
    return sum + product.priceCents * quantity;
  }, 0);
  const maxLines = Math.min(MAX_LINE_ITEMS, payload?.products.length ?? 0);

  function markTouched() {
    touched.current = true;
  }

  function updateItem(key: number, patch: Partial<LineItemState>) {
    markTouched();
    setItems((previous) =>
      previous.map((item) => (item.key === key ? { ...item, ...patch } : item))
    );
    setSubmitError(null);
  }

  function addItem() {
    if (!payload || items.length >= maxLines) return;
    markTouched();
    const used = new Set(items.map((item) => item.productId));
    const nextProduct =
      payload.products.find((product) => !used.has(product.id))?.id ??
      payload.products[0]?.id ??
      "";
    setItems((previous) => [
      ...previous,
      { key: nextKey.current++, productId: nextProduct, quantity: "1" },
    ]);
  }

  function removeItem(key: number) {
    markTouched();
    setItems((previous) => previous.filter((item) => item.key !== key));
    setSubmitError(null);
  }

  function resetForAnotherOrder() {
    if (!payload) return;
    touched.current = true;
    setCreatedOrder(null);
    setSubmitError(null);
    setMessageError(null);
    setMessageSent(false);
    setCustomerId(payload.customers[0]?.id ?? "");
    setStatus("pending");
    setItems(
      payload.products.length > 0
        ? [
            {
              key: nextKey.current++,
              productId: payload.products[0]?.id ?? "",
              quantity: "1",
            },
          ]
        : []
    );
  }

  async function handleSubmit(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    if (!payload || !app) {
      setSubmitError("The form is not connected to the host yet.");
      return;
    }
    if (!payload.customers.some((customer) => customer.id === customerId)) {
      setSubmitError("Choose a customer for this order.");
      return;
    }
    if (items.length === 0) {
      setSubmitError("Add at least one product to the order.");
      return;
    }
    const seen = new Set<string>();
    const preparedItems: Array<{ productId: string; quantity: number }> = [];
    for (const item of items) {
      if (!productsById.has(item.productId)) {
        setSubmitError("Choose a product for every line.");
        return;
      }
      if (seen.has(item.productId)) {
        setSubmitError(
          "Each product may appear only once per order. Remove the duplicate line or change its product."
        );
        return;
      }
      seen.add(item.productId);
      const trimmed = item.quantity.trim();
      const quantity = Number(trimmed);
      if (
        !/^\d+$/.test(trimmed) ||
        !Number.isInteger(quantity) ||
        quantity < 1 ||
        quantity > MAX_QUANTITY
      ) {
        setSubmitError(
          `Enter a whole quantity between 1 and ${MAX_QUANTITY.toLocaleString()} for every item.`
        );
        return;
      }
      preparedItems.push({ productId: item.productId, quantity });
    }

    setSubmitting(true);
    setSubmitError(null);
    try {
      // Calls create_order back through the host. The server resolves the
      // company from the caller's verified token again, so the widget cannot
      // reach another company's customers or products.
      const result = (await app.callServerTool({
        name: "create_order",
        arguments: {
          customerId,
          status,
          items: preparedItems,
        },
      })) as unknown as ToolResultLike;
      const parsed = readStructured(result, isCreatedOrderResult);
      if (parsed.data?.order) {
        setCreatedOrder(parsed.data.order);
        setMessageSent(false);
        setMessageError(null);
        return;
      }
      setSubmitError(
        parsed.error ?? parsed.text ?? "create_order did not return an order."
      );
    } catch (err) {
      setSubmitError(
        err instanceof Error
          ? `Could not reach the server: ${err.message}`
          : "Could not reach the server. No changes were made."
      );
    } finally {
      setSubmitting(false);
    }
  }

  async function sendSummaryToChat() {
    if (!app || !createdOrder || sending) return;
    setSending(true);
    setMessageError(null);
    try {
      await app.sendMessage({
        role: "user",
        content: [
          {
            type: "text",
            text: `Order ${createdOrder.orderId} was created for ${createdOrder.customerName} (${createdOrder.status}) with total ${formatCurrency(createdOrder.total)}.`,
          },
        ],
      });
      setMessageSent(true);
    } catch {
      setMessageError(
        "The host could not send a chat message. The order was still created."
      );
    } finally {
      setSending(false);
    }
  }

  const hasOptions =
    payload !== null &&
    payload.customers.length > 0 &&
    payload.products.length > 0;

  return (
    <>
      <style>{baseCss}</style>
      <div className="sk-wrap" style={safeAreaStyle(hostContext)}>
        <div className="sk-head">
          <div>
            <h2 className="sk-title">New order</h2>
            <p className="sk-sub">
              {payload
                ? `For ${payload.companyName || "your company"}`
                : "Signed-in company only"}
            </p>
          </div>
          <span className="sk-badge">Stockroom</span>
        </div>

        {error ? (
          <WidgetAlert message={`Could not connect to the chat host: ${error.message}`} />
        ) : resultError ? (
          <WidgetAlert message={resultError} />
        ) : fallbackText && !payload ? (
          <pre className="sk-fallback">{fallbackText}</pre>
        ) : !payload || !ready ? (
          <WidgetLoading
            label={isConnected ? "Preparing the order form…" : "Connecting to chat…"}
          />
        ) : createdOrder ? (
          <div className="sk-success" role="status" aria-live="polite">
            <h3>Order created</h3>
            <dl className="sk-dl">
              <dt>Order</dt>
              <dd className="sk-mono">{createdOrder.orderId}</dd>
              <dt>Date</dt>
              <dd>{createdOrder.orderDate}</dd>
              <dt>Customer</dt>
              <dd>{createdOrder.customerName}</dd>
              <dt>Status</dt>
              <dd style={{ textTransform: "capitalize" }}>{createdOrder.status}</dd>
              <dt>Total</dt>
              <dd>{formatCurrency(createdOrder.total)}</dd>
            </dl>
            <ul className="sk-bars" aria-label="Order line items">
              {createdOrder.items.map((item) => (
                <li
                  key={`${item.lineNo}-${item.productId}`}
                  className="sk-footer"
                  style={{ marginTop: 0 }}
                >
                  <span>
                    {item.quantity} × {item.productName}
                  </span>
                  <span>
                    {formatCurrency((item.unitPriceCents * item.quantity) / 100)}
                  </span>
                </li>
              ))}
            </ul>
            {messageError ? <WidgetAlert message={messageError} /> : null}
            {messageSent ? (
              <p className="sk-note" role="status">
                Summary sent to the chat.
              </p>
            ) : null}
            <div className="sk-actions">
              <button
                type="button"
                className="sk-btn"
                onClick={sendSummaryToChat}
                disabled={sending}
              >
                {sending ? "Sending…" : "Send summary to chat"}
              </button>
              <button
                type="button"
                className="sk-btn"
                onClick={resetForAnotherOrder}
              >
                Create another order
              </button>
            </div>
          </div>
        ) : !hasOptions ? (
          <div className="sk-empty">
            This company needs at least one customer and one product before an
            order can be created.
          </div>
        ) : (
          <form className="sk-form" onSubmit={handleSubmit} noValidate>
            <div className="sk-grid-2">
              <div className="sk-field">
                <label htmlFor="sk-customer">Customer</label>
                <select
                  id="sk-customer"
                  className="sk-input"
                  value={customerId}
                  onChange={(event) => {
                    markTouched();
                    setCustomerId(event.target.value);
                    setSubmitError(null);
                  }}
                  required
                >
                  {payload.customers.map((customer) => (
                    <option key={customer.id} value={customer.id}>
                      {customer.name}
                      {customer.city ? ` — ${customer.city}` : ""} ({customer.id})
                    </option>
                  ))}
                </select>
              </div>
              <div className="sk-field">
                <label htmlFor="sk-status">Initial status</label>
                <select
                  id="sk-status"
                  className="sk-input"
                  value={status}
                  onChange={(event) => {
                    markTouched();
                    setStatus(event.target.value === "paid" ? "paid" : "pending");
                    setSubmitError(null);
                  }}
                >
                  <option value="pending">Pending</option>
                  <option value="paid">Paid</option>
                </select>
              </div>
            </div>

            <fieldset className="sk-items">
              <legend className="sk-legend">Items</legend>
              {items.map((item, index) => {
                const product = productsById.get(item.productId);
                const usedElsewhere = new Set(
                  items
                    .filter((other) => other.key !== item.key)
                    .map((other) => other.productId)
                );
                return (
                  <div className="sk-item-row" key={item.key}>
                    <div className="sk-field">
                      <label htmlFor={`sk-product-${item.key}`}>
                        Product for line {index + 1}
                      </label>
                      <select
                        id={`sk-product-${item.key}`}
                        className="sk-input"
                        value={item.productId}
                        onChange={(event) =>
                          updateItem(item.key, { productId: event.target.value })
                        }
                      >
                        {payload.products.map((option) => (
                          <option
                            key={option.id}
                            value={option.id}
                            disabled={usedElsewhere.has(option.id)}
                          >
                            {option.name} — {formatCurrency(option.priceCents / 100)}
                          </option>
                        ))}
                      </select>
                    </div>
                    <div className="sk-field">
                      <label htmlFor={`sk-qty-${item.key}`}>Quantity</label>
                      <input
                        id={`sk-qty-${item.key}`}
                        className="sk-input"
                        type="number"
                        inputMode="numeric"
                        min={1}
                        max={MAX_QUANTITY}
                        step={1}
                        value={item.quantity}
                        onChange={(event) =>
                          updateItem(item.key, { quantity: event.target.value })
                        }
                      />
                    </div>
                    <button
                      type="button"
                      className="sk-btn sk-btn-ghost-danger sk-remove"
                      onClick={() => removeItem(item.key)}
                      disabled={items.length <= 1}
                      aria-label={`Remove line ${index + 1}`}
                    >
                      Remove
                    </button>
                    {product ? (
                      <span className="sk-help" style={{ gridColumn: "1 / -1" }}>
                        Line total: {formatCurrency(
                          (product.priceCents *
                            Math.max(0, Number(item.quantity) || 0)) /
                            100
                        )}
                      </span>
                    ) : null}
                  </div>
                );
              })}
              <div>
                <button
                  type="button"
                  className="sk-btn"
                  onClick={addItem}
                  disabled={items.length >= maxLines}
                >
                  Add item
                </button>
                {items.length >= maxLines ? (
                  <span className="sk-help" style={{ marginLeft: 8 }}>
                    {maxLines >= MAX_LINE_ITEMS
                      ? "Maximum 20 lines per order."
                      : "All available products are already on the order."}
                  </span>
                ) : null}
              </div>
            </fieldset>

            {submitError ? (
              <div className="sk-alert" role="alert">
                {submitError}
              </div>
            ) : null}

            <div className="sk-total-row">
              <span className="sk-total">
                Estimated total: {formatCurrency(estimatedTotal / 100)}
              </span>
              <button
                type="submit"
                className="sk-btn sk-btn-primary"
                disabled={submitting || !isConnected || !app}
                aria-busy={submitting}
              >
                {submitting ? "Creating order…" : "Create order"}
              </button>
            </div>
            <p className="sk-note">
              Submitting calls <span className="sk-mono">create_order</span>{" "}
              through the host. The server re-checks your company and copies
              catalog prices in one transaction.
            </p>
          </form>
        )}
      </div>
    </>
  );
}

const rootElement = document.getElementById("root");
if (rootElement) {
  createRoot(rootElement).render(<OrderForm />);
}
