import type { CSSProperties } from "react";
import { useRef, useState } from "react";
import {
  useApp,
  useHostStyles,
  type McpUiHostContext,
} from "@modelcontextprotocol/ext-apps/react";
import type { ToolResultLike } from "../../src/widget-types";

/**
 * Host-aware base styles. Every colour falls back to light-dark() tokens so the
 * widget stays legible when a host injects no style variables, while host
 * variables (applied by useHostStyles / applyHostStyleVariables) win when
 * present. No external fonts, images or stylesheets are referenced, which keeps
 * the iframe CSP happy.
 */
export const baseCss = `
:root {
  color-scheme: light dark;
  --sk-bg: var(--color-background-primary, transparent);
  --sk-surface: var(--color-background-secondary, light-dark(#f4f6f8, #1e2329));
  --sk-surface-3: var(--color-background-tertiary, light-dark(#e9edf2, #282e36));
  --sk-ink: var(--color-text-primary, light-dark(#111827, #f3f4f6));
  --sk-muted: var(--color-text-secondary, light-dark(#4b5563, #b9c0ca));
  --sk-line: var(--color-border-primary, light-dark(#cfd6df, #3c444e));
  --sk-line-soft: var(--color-border-secondary, light-dark(#e2e7ed, #303740));
  --sk-accent: var(--color-text-info, light-dark(#1d4ed8, #93c5fd));
  --sk-accent-bg: var(--color-background-info, light-dark(#1d4ed8, #93c5fd));
  --sk-on-accent: var(--color-text-inverse, light-dark(#ffffff, #0b1220));
  --sk-danger: var(--color-text-danger, light-dark(#b91c1c, #fca5a5));
  --sk-success: var(--color-text-success, light-dark(#166534, #86efac));
  --sk-warning: var(--color-text-warning, light-dark(#92400e, #fcd34d));
  --sk-radius: var(--border-radius-md, 8px);
  --sk-font: var(--font-sans, system-ui, -apple-system, "Segoe UI", Roboto, sans-serif);
}
* { box-sizing: border-box; }
html, body { margin: 0; background: transparent; color: var(--sk-ink); font-family: var(--sk-font); font-size: 14px; line-height: 1.45; }
body { padding: 0; }
button, input, select { font: inherit; color: inherit; }
button { cursor: pointer; }
button:disabled { cursor: not-allowed; opacity: .6; }
:focus-visible { outline: 2px solid var(--sk-accent); outline-offset: 2px; }
.sk-wrap { padding: 12px 14px 14px; }
.sk-head { display: flex; flex-wrap: wrap; align-items: baseline; justify-content: space-between; gap: 6px 12px; margin-bottom: 10px; }
.sk-title { margin: 0; font-size: 16px; line-height: 1.25; font-weight: 650; letter-spacing: -.01em; }
.sk-sub { margin: 2px 0 0; color: var(--sk-muted); font-size: 12.5px; }
.sk-badge { display: inline-flex; align-items: center; gap: 4px; padding: 2px 8px; border-radius: 999px; font-size: 11.5px; font-weight: 600; color: var(--sk-muted); background: var(--sk-surface); border: 1px solid var(--sk-line-soft); white-space: nowrap; }
.sk-sr { position: absolute; width: 1px; height: 1px; padding: 0; margin: -1px; overflow: hidden; clip: rect(0, 0, 0, 0); white-space: nowrap; border: 0; }
.sk-table-wrap { overflow-x: auto; border: 1px solid var(--sk-line-soft); border-radius: calc(var(--sk-radius) - 2px); background: var(--sk-bg); }
.sk-table { border-collapse: collapse; width: 100%; min-width: 540px; }
.sk-table th, .sk-table td { text-align: left; padding: 8px 10px; border-bottom: 1px solid var(--sk-line-soft); vertical-align: middle; }
.sk-table th { font-size: 11.5px; text-transform: uppercase; letter-spacing: .045em; color: var(--sk-muted); background: var(--sk-surface); font-weight: 650; white-space: nowrap; }
.sk-table tbody tr:last-child td { border-bottom: 0; }
.sk-table tbody tr:hover td { background: var(--sk-surface); }
.sk-table .num { text-align: right; font-variant-numeric: tabular-nums; white-space: nowrap; }
.sk-mono { font-family: var(--font-mono, ui-monospace, SFMono-Regular, Menlo, Consolas, monospace); font-size: 12.5px; }
.sk-pill { display: inline-block; padding: 2px 8px; border-radius: 999px; font-size: 11.5px; font-weight: 650; text-transform: capitalize; border: 1px solid transparent; }
.sk-pill-paid { color: var(--sk-success); background: color-mix(in srgb, var(--sk-success) 12%, transparent); border-color: color-mix(in srgb, var(--sk-success) 28%, transparent); }
.sk-pill-pending { color: var(--sk-warning); background: color-mix(in srgb, var(--sk-warning) 12%, transparent); border-color: color-mix(in srgb, var(--sk-warning) 28%, transparent); }
.sk-pill-cancelled { color: var(--sk-danger); background: color-mix(in srgb, var(--sk-danger) 12%, transparent); border-color: color-mix(in srgb, var(--sk-danger) 28%, transparent); }
.sk-pill-neutral { color: var(--sk-muted); background: var(--sk-surface); border-color: var(--sk-line-soft); }
.sk-empty { padding: 18px 12px; text-align: center; color: var(--sk-muted); }
.sk-footer { display: flex; flex-wrap: wrap; align-items: center; justify-content: space-between; gap: 8px; margin-top: 10px; color: var(--sk-muted); font-size: 12.5px; }
.sk-btn { display: inline-flex; align-items: center; justify-content: center; gap: 6px; padding: 7px 12px; border-radius: calc(var(--sk-radius) - 2px); border: 1px solid var(--sk-line); background: var(--sk-surface); color: var(--sk-ink); font-weight: 600; line-height: 1.2; }
.sk-btn:hover:not(:disabled) { background: var(--sk-surface-3); }
.sk-btn-primary { border-color: transparent; background: var(--sk-accent-bg); color: var(--sk-on-accent); }
.sk-btn-primary:hover:not(:disabled) { background: var(--sk-accent-bg); filter: brightness(.95); }
.sk-btn-ghost-danger { border-color: transparent; background: transparent; color: var(--sk-danger); padding: 6px 8px; }
.sk-btn-ghost-danger:hover:not(:disabled) { background: color-mix(in srgb, var(--sk-danger) 10%, transparent); }
.sk-alert { padding: 9px 11px; border-radius: calc(var(--sk-radius) - 2px); border: 1px solid color-mix(in srgb, var(--sk-danger) 35%, transparent); background: color-mix(in srgb, var(--sk-danger) 10%, transparent); color: var(--sk-danger); margin: 8px 0; }
.sk-note { color: var(--sk-muted); font-size: 12.5px; margin: 8px 0 0; }
.sk-fallback { margin: 0; white-space: pre-wrap; word-break: break-word; font-family: var(--font-mono, ui-monospace, SFMono-Regular, Menlo, Consolas, monospace); font-size: 12.5px; }
.sk-loading { display: flex; align-items: center; gap: 8px; color: var(--sk-muted); padding: 10px 0; }
.sk-spinner { width: 14px; height: 14px; border-radius: 50%; border: 2px solid var(--sk-line); border-top-color: var(--sk-accent); animation: sk-spin .8s linear infinite; }
@keyframes sk-spin { to { transform: rotate(360deg); } }
.sk-stats { display: grid; grid-template-columns: repeat(auto-fit, minmax(120px, 1fr)); gap: 8px; margin-bottom: 12px; }
.sk-stat { padding: 9px 11px; border: 1px solid var(--sk-line-soft); border-radius: calc(var(--sk-radius) - 2px); background: var(--sk-surface); }
.sk-stat-label { display: block; font-size: 11.5px; color: var(--sk-muted); text-transform: uppercase; letter-spacing: .04em; }
.sk-stat-value { display: block; margin-top: 2px; font-size: 16px; font-weight: 650; font-variant-numeric: tabular-nums; overflow-wrap: anywhere; }
.sk-bars { list-style: none; margin: 0; padding: 0; display: grid; gap: 9px; }
.sk-bar-row { display: grid; grid-template-columns: minmax(96px, 28%) 1fr auto; gap: 10px; align-items: center; }
.sk-bar-label { min-width: 0; overflow-wrap: anywhere; font-weight: 550; }
.sk-bar-detail { display: block; font-size: 11.5px; font-weight: 400; color: var(--sk-muted); }
.sk-bar-track { height: 14px; border-radius: 999px; background: var(--sk-surface); overflow: hidden; }
.sk-bar-fill { display: block; height: 100%; border-radius: 999px; background: var(--sk-accent-bg); min-width: 2px; }
.sk-bar-value { font-variant-numeric: tabular-nums; font-weight: 600; white-space: nowrap; }
.sk-form { display: grid; gap: 12px; }
.sk-grid-2 { display: grid; grid-template-columns: repeat(auto-fit, minmax(190px, 1fr)); gap: 10px; }
.sk-field { display: grid; gap: 4px; min-width: 0; }
.sk-field label, .sk-legend { font-size: 12.5px; font-weight: 600; color: var(--sk-ink); }
.sk-help { font-size: 12px; color: var(--sk-muted); }
.sk-input { width: 100%; padding: 7px 9px; border: 1px solid var(--sk-line); border-radius: calc(var(--sk-radius) - 2px); background: var(--sk-bg); color: var(--sk-ink); }
.sk-input:disabled { opacity: .65; }
.sk-items { border: 1px solid var(--sk-line-soft); border-radius: calc(var(--sk-radius) - 2px); padding: 10px; margin: 0; display: grid; gap: 8px; background: var(--sk-surface); }
.sk-item-row { display: grid; grid-template-columns: minmax(0, 1fr) 88px auto; gap: 8px; align-items: end; }
.sk-total-row { display: flex; flex-wrap: wrap; align-items: center; justify-content: space-between; gap: 8px; padding-top: 2px; }
.sk-total { font-size: 15px; font-weight: 650; font-variant-numeric: tabular-nums; }
.sk-success { border: 1px solid color-mix(in srgb, var(--sk-success) 35%, transparent); background: color-mix(in srgb, var(--sk-success) 8%, transparent); border-radius: calc(var(--sk-radius) - 2px); padding: 12px; }
.sk-success h3 { margin: 0 0 6px; font-size: 15px; color: var(--sk-success); }
.sk-dl { display: grid; grid-template-columns: max-content minmax(0, 1fr); gap: 3px 12px; margin: 8px 0; }
.sk-dl dt { color: var(--sk-muted); }
.sk-dl dd { margin: 0; overflow-wrap: anywhere; }
.sk-actions { display: flex; flex-wrap: wrap; gap: 8px; margin-top: 10px; }
@media (max-width: 480px) {
  .sk-bar-row { grid-template-columns: 1fr auto; gap: 3px 10px; }
  .sk-bar-track { grid-column: 1 / -1; grid-row: 2; }
  .sk-item-row { grid-template-columns: minmax(0, 1fr) 76px; }
  .sk-item-row .sk-remove { grid-column: 1 / -1; justify-self: start; }
}
@media (prefers-reduced-motion: reduce) {
  .sk-spinner { animation: none; }
}
`;

export type ToolHandler = (result: ToolResultLike) => void;
export type InputHandler = (args: Record<string, unknown>) => void;

/**
 * Connects the React tree to the host through the standard MCP Apps App class
 * and keeps host theme variables/fonts in sync (including live theme changes).
 */
export function useWidgetHost(
  appInfo: { name: string; version: string },
  onResult: ToolHandler,
  onInput?: InputHandler
) {
  const [hostContext, setHostContext] = useState<McpUiHostContext | undefined>(
    undefined
  );
  const handlers = useRef({ onResult, onInput });
  handlers.current = { onResult, onInput };

  const { app, isConnected, error } = useApp({
    appInfo,
    capabilities: {},
    onAppCreated: (created) => {
      created.ontoolresult = (params) => {
        handlers.current.onResult(params as unknown as ToolResultLike);
      };
      created.ontoolinput = (params) => {
        handlers.current.onInput?.(
          (params.arguments ?? {}) as Record<string, unknown>
        );
      };
      created.onhostcontextchanged = (ctx) => {
        setHostContext((prev) => ({ ...(prev ?? {}), ...ctx }));
      };
    },
  });

  // Applies host CSS variables, theme (color-scheme/light-dark) and fonts, and
  // subscribes to live hostcontextchanged updates.
  useHostStyles(app, app?.getHostContext() ?? hostContext);

  return { app, isConnected, error, hostContext };
}

export function safeAreaStyle(ctx?: McpUiHostContext): CSSProperties {
  const insets = ctx?.safeAreaInsets;
  return {
    paddingTop: 12 + (insets?.top ?? 0),
    paddingBottom: 14 + (insets?.bottom ?? 0),
    paddingLeft: 14 + (insets?.left ?? 0),
    paddingRight: 14 + (insets?.right ?? 0),
  };
}

export function resultText(result: ToolResultLike): string | null {
  const text = (result.content ?? [])
    .filter(
      (block) =>
        block &&
        (block.type === undefined || block.type === "text") &&
        typeof block.text === "string"
    )
    .map((block) => block.text as string)
    .join("\n")
    .trim();
  return text || null;
}

export interface ParsedResult<T> {
  data: T | null;
  error: string | null;
  text: string | null;
}

/**
 * Prefers standard structuredContent, falls back to parsing JSON text content,
 * and treats isError results as errors with the server's message.
 */
export function readStructured<T>(
  result: ToolResultLike,
  isValid: (value: unknown) => value is T
): ParsedResult<T> {
  const text = resultText(result);
  if (result.isError) {
    return {
      data: null,
      error: text ?? "The tool returned an error.",
      text,
    };
  }
  if (result.structuredContent !== undefined && isValid(result.structuredContent)) {
    return { data: result.structuredContent, error: null, text };
  }
  if (text) {
    try {
      const parsed: unknown = JSON.parse(text);
      if (isValid(parsed)) {
        return { data: parsed, error: null, text };
      }
    } catch {
      // Plain-text fallback from a host that dropped structuredContent.
    }
  }
  return {
    data: null,
    error: text ? null : "The tool returned no data.",
    text,
  };
}

export function formatCurrency(value: number): string {
  const safe = Number.isFinite(value) ? value : 0;
  try {
    return new Intl.NumberFormat(undefined, {
      style: "currency",
      currency: "USD",
      minimumFractionDigits: 2,
      maximumFractionDigits: 2,
    }).format(safe);
  } catch {
    return `$${safe.toFixed(2)}`;
  }
}

export function statusPillClass(status: string): string {
  const normalized = status.toLowerCase();
  if (normalized === "paid" || normalized === "pending" || normalized === "cancelled") {
    return `sk-pill sk-pill-${normalized}`;
  }
  return "sk-pill sk-pill-neutral";
}

export function WidgetLoading({ label }: { label: string }) {
  return (
    <div className="sk-loading" role="status" aria-live="polite">
      <span className="sk-spinner" aria-hidden="true" />
      <span>{label}</span>
    </div>
  );
}

export function WidgetAlert({ message }: { message: string }) {
  return (
    <div className="sk-alert" role="alert">
      {message}
    </div>
  );
}
