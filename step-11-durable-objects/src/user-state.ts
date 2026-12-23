import { DurableObject } from "cloudflare:workers";
import { tenantObjectName, type TenantContext } from "./tenant";

/**
 * UserState: one Durable Object per signed-in user, named
 * `org:<orgId>:user:<userId>` by the tenant helper. It holds exactly two
 * kinds of short-lived, strongly consistent state that does not belong in
 * Neon: the user's draft order and their write-tool rate-limit window.
 *
 * Every request for the same name reaches the same single-threaded object, so
 * two truly simultaneous write-tool calls cannot both read a stale counter.
 * The object's SQLite storage survives eviction from memory; an alarm wakes it
 * to delete a draft left untouched for 24 hours.
 */

export const RATE_LIMIT_MAX_WRITES = 20;
export const RATE_LIMIT_WINDOW_MS = 60_000;
export const DRAFT_TTL_MS = 24 * 60 * 60 * 1000;
export const MAX_DRAFT_LINES = 20;
export const MAX_LINE_QUANTITY = 10_000;

const DRAFT_KEY = "draft";
const LAST_SUBMISSION_KEY = "last_submission";

export type DraftStatus = "pending" | "paid";

export interface DraftItem {
  productId: string;
  quantity: number;
}

export interface DraftOrder {
  id: string;
  customerId: string | null;
  status: DraftStatus;
  items: DraftItem[];
  updatedAt: string;
  updatedAtMs: number;
}

export interface DraftView {
  draftId: string;
  customerId: string | null;
  status: DraftStatus;
  items: DraftItem[];
  itemCount: number;
  totalQuantity: number;
  updatedAt: string;
  expiresAt: string;
}

export interface RateLimitDecision {
  allowed: boolean;
  limit: number;
  windowSeconds: number;
  remaining: number;
  /** Whole seconds until the oldest hit leaves the window; 0 when allowed. */
  retryAfterSeconds: number;
  /** ISO time when the next write will be accepted; null when allowed. */
  resetAt: string | null;
}

export interface AddToDraftInput {
  customerId?: string;
  status?: DraftStatus;
  productId?: string;
  quantity?: number;
}

export type AddToDraftResult =
  | { ok: true; draft: DraftView }
  | {
      ok: false;
      reason:
        | "empty_change"
        | "invalid_input"
        | "too_many_lines"
        | "quantity_too_large";
    };

export interface SubmittedOrder {
  orderId: string;
  orderDate: string;
  status: string;
  customerId: string;
  customerName: string;
  total: number;
  items: Array<{
    lineNo: number;
    productId: string;
    productName: string;
    quantity: number;
    unitPriceCents: number;
  }>;
}

export interface ReadyDraft {
  id: string;
  customerId: string;
  status: DraftStatus;
  items: DraftItem[];
  updatedAt: string;
}

export type PrepareSubmitResult =
  | { kind: "empty" }
  | { kind: "replay"; order: SubmittedOrder }
  | { kind: "incomplete"; reason: string }
  | { kind: "ready"; draft: ReadyDraft };

interface LastSubmission {
  draftId: string;
  order: SubmittedOrder;
}

/** The RPC surface the Worker's tools and tests use. */
export interface UserStateApi {
  checkWriteLimit(now?: number): Promise<RateLimitDecision>;
  getDraft(): Promise<DraftView | null>;
  addToDraft(input: AddToDraftInput): Promise<AddToDraftResult>;
  clearDraft(): Promise<boolean>;
  prepareSubmit(): Promise<PrepareSubmitResult>;
  completeSubmit(
    draftId: string,
    order: SubmittedOrder
  ): Promise<{ cleared: boolean }>;
}

export interface UserStateEnv {
  USER_STATE: DurableObjectNamespace<UserState>;
}

/** The one place a user's object name is built: from verified IDs only. */
export function userStateObjectName(ctx: TenantContext): string {
  return tenantObjectName(ctx, "user", ctx.userId);
}

export function getUserState(
  env: UserStateEnv,
  ctx: TenantContext
): UserStateApi {
  return env.USER_STATE.getByName(userStateObjectName(ctx));
}

/**
 * Deterministic order ID for a draft submission. Reusing the same draft ID
 * makes a retried submit hit the same Neon primary key, so the database
 * returns the saved order instead of creating a second one.
 */
export function draftOrderId(draftId: string): string {
  const compact = draftId.replace(/[^A-Za-z0-9]/g, "").toUpperCase();
  return `ORD-${compact.slice(0, 12)}`;
}

export function rateLimitMessage(decision: RateLimitDecision): string {
  return (
    `Rate limit reached: at most ${decision.limit} write tool calls per user per minute. ` +
    `Try again in ${decision.retryAfterSeconds} second(s) ` +
    `(at ${decision.resetAt ?? "the end of the window"}). ` +
    "Retrying sooner will not work."
  );
}

function toDraftView(draft: DraftOrder): DraftView {
  return {
    draftId: draft.id,
    customerId: draft.customerId,
    status: draft.status,
    items: draft.items.map((item) => ({ ...item })),
    itemCount: draft.items.length,
    totalQuantity: draft.items.reduce((sum, item) => sum + item.quantity, 0),
    updatedAt: draft.updatedAt,
    expiresAt: new Date(draft.updatedAtMs + DRAFT_TTL_MS).toISOString(),
  };
}

export class UserState extends DurableObject<Env> implements UserStateApi {
  constructor(ctx: DurableObjectState, env: Env) {
    super(ctx, env);
    const name = ctx.id.name ?? "";
    if (!/^org:[^:]+:user:[^:]+$/.test(name)) {
      // Fail closed: an object not addressed by the tenant helper must never
      // hold a user's draft or rate-limit counter.
      throw new Error(
        "UserState must be named org:<orgId>:user:<userId>; refusing to start."
      );
    }
    // SQLite-backed Durable Object storage. Synchronous statements run to
    // completion without yielding, which is what makes the rate-limit check
    // and the draft update atomic under truly simultaneous calls.
    this.ctx.storage.sql.exec(
      "CREATE TABLE IF NOT EXISTS state (key TEXT PRIMARY KEY, value TEXT NOT NULL)"
    );
    this.ctx.storage.sql.exec(
      "CREATE TABLE IF NOT EXISTS write_hits (hit_at INTEGER NOT NULL)"
    );
  }

  private readJson<T>(key: string): T | null {
    const rows = this.ctx.storage.sql
      .exec<{ value: string }>("SELECT value FROM state WHERE key = ?", key)
      .toArray();
    if (rows.length === 0) return null;
    try {
      return JSON.parse(rows[0].value) as T;
    } catch {
      return null;
    }
  }

  private writeJson(key: string, value: unknown): void {
    this.ctx.storage.sql.exec(
      "INSERT INTO state (key, value) VALUES (?, ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value",
      key,
      JSON.stringify(value)
    );
  }

  private readDraft(): DraftOrder | null {
    return this.readJson<DraftOrder>(DRAFT_KEY);
  }

  private readLastSubmission(): LastSubmission | null {
    return this.readJson<LastSubmission>(LAST_SUBMISSION_KEY);
  }

  /**
   * Sliding one-minute window, max 20 write-tool calls per user. A denied call
   * is NOT added to the window, so retrying sooner keeps the same wait time
   * and never pushes the reset time further out.
   */
  async checkWriteLimit(now: number = Date.now()): Promise<RateLimitDecision> {
    const windowStart = now - RATE_LIMIT_WINDOW_MS;
    this.ctx.storage.sql.exec(
      "DELETE FROM write_hits WHERE hit_at <= ?",
      windowStart
    );
    const count = this.ctx.storage.sql
      .exec<{ count: number }>("SELECT COUNT(*) AS count FROM write_hits")
      .one().count;

    if (count >= RATE_LIMIT_MAX_WRITES) {
      const oldest = this.ctx.storage.sql
        .exec<{ hit_at: number }>(
          "SELECT hit_at FROM write_hits ORDER BY hit_at ASC LIMIT 1"
        )
        .one();
      const waitMs = Math.max(1, oldest.hit_at + RATE_LIMIT_WINDOW_MS - now);
      return {
        allowed: false,
        limit: RATE_LIMIT_MAX_WRITES,
        windowSeconds: RATE_LIMIT_WINDOW_MS / 1000,
        remaining: 0,
        retryAfterSeconds: Math.max(1, Math.ceil(waitMs / 1000)),
        resetAt: new Date(oldest.hit_at + RATE_LIMIT_WINDOW_MS).toISOString(),
      };
    }

    this.ctx.storage.sql.exec("INSERT INTO write_hits (hit_at) VALUES (?)", now);
    const oldest = this.ctx.storage.sql
      .exec<{ hit_at: number }>(
        "SELECT hit_at FROM write_hits ORDER BY hit_at ASC LIMIT 1"
      )
      .one();
    return {
      allowed: true,
      limit: RATE_LIMIT_MAX_WRITES,
      windowSeconds: RATE_LIMIT_WINDOW_MS / 1000,
      remaining: RATE_LIMIT_MAX_WRITES - (count + 1),
      retryAfterSeconds: 0,
      resetAt: null,
    };
  }

  async getDraft(): Promise<DraftView | null> {
    const draft = this.readDraft();
    return draft ? toDraftView(draft) : null;
  }

  async addToDraft(input: AddToDraftInput): Promise<AddToDraftResult> {
    if (
      input.customerId === undefined &&
      input.status === undefined &&
      input.productId === undefined
    ) {
      return { ok: false, reason: "empty_change" };
    }
    if (
      input.customerId !== undefined &&
      (input.customerId.trim().length === 0 || input.customerId.length > 64)
    ) {
      return { ok: false, reason: "invalid_input" };
    }
    if (
      input.productId !== undefined &&
      (input.productId.trim().length === 0 || input.productId.length > 64)
    ) {
      return { ok: false, reason: "invalid_input" };
    }

    const now = Date.now();
    let draft = this.readDraft();
    if (!draft) {
      // A new draft starts a new submission identity; the previous completed
      // submission must not be replayed for it.
      this.ctx.storage.sql.exec("DELETE FROM state WHERE key = ?", LAST_SUBMISSION_KEY);
      draft = {
        id: crypto.randomUUID(),
        customerId: null,
        status: "pending",
        items: [],
        updatedAt: new Date(now).toISOString(),
        updatedAtMs: now,
      };
    }

    if (input.customerId !== undefined) {
      draft.customerId = input.customerId.trim();
    }
    if (input.status !== undefined) {
      draft.status = input.status;
    }
    if (input.productId !== undefined) {
      const productId = input.productId.trim();
      const quantity = input.quantity ?? 1;
      if (!Number.isInteger(quantity) || quantity < 1) {
        return { ok: false, reason: "invalid_input" };
      }
      const existing = draft.items.find((item) => item.productId === productId);
      if (existing) {
        if (existing.quantity + quantity > MAX_LINE_QUANTITY) {
          return { ok: false, reason: "quantity_too_large" };
        }
        existing.quantity += quantity;
      } else {
        if (draft.items.length >= MAX_DRAFT_LINES) {
          return { ok: false, reason: "too_many_lines" };
        }
        if (quantity > MAX_LINE_QUANTITY) {
          return { ok: false, reason: "quantity_too_large" };
        }
        draft.items.push({ productId, quantity });
      }
    }

    draft.updatedAt = new Date(now).toISOString();
    draft.updatedAtMs = now;
    this.writeJson(DRAFT_KEY, draft);
    // Reset the 24-hour clean-up timer on every touch of the draft.
    await this.ctx.storage.setAlarm(now + DRAFT_TTL_MS);
    return { ok: true, draft: toDraftView(draft) };
  }

  async clearDraft(): Promise<boolean> {
    const hadDraft = this.readDraft() !== null;
    this.ctx.storage.sql.exec(
      "DELETE FROM state WHERE key IN (?, ?)",
      DRAFT_KEY,
      LAST_SUBMISSION_KEY
    );
    await this.ctx.storage.deleteAlarm();
    return hadDraft;
  }

  async prepareSubmit(): Promise<PrepareSubmitResult> {
    const draft = this.readDraft();
    if (!draft) {
      const last = this.readLastSubmission();
      return last
        ? { kind: "replay", order: last.order }
        : { kind: "empty" };
    }
    if (!draft.customerId) {
      return {
        kind: "incomplete",
        reason: "The draft has no customer yet. Call add_to_draft with a customerId.",
      };
    }
    if (draft.items.length === 0) {
      return {
        kind: "incomplete",
        reason:
          "The draft has no products yet. Call add_to_draft with a productId and quantity.",
      };
    }
    return {
      kind: "ready",
      draft: {
        id: draft.id,
        customerId: draft.customerId,
        status: draft.status,
        items: draft.items.map((item) => ({ ...item })),
        updatedAt: draft.updatedAt,
      },
    };
  }

  async completeSubmit(
    draftId: string,
    order: SubmittedOrder
  ): Promise<{ cleared: boolean }> {
    const draft = this.readDraft();
    if (!draft) {
      const last = this.readLastSubmission();
      if (!last || last.draftId === draftId) {
        this.writeJson(LAST_SUBMISSION_KEY, { draftId, order });
      }
      await this.ctx.storage.deleteAlarm();
      return { cleared: false };
    }
    if (draft.id !== draftId) {
      return { cleared: false };
    }
    // Clear the draft only after Neon saved the order.
    this.ctx.storage.sql.exec("DELETE FROM state WHERE key = ?", DRAFT_KEY);
    this.writeJson(LAST_SUBMISSION_KEY, { draftId, order });
    await this.ctx.storage.deleteAlarm();
    return { cleared: true };
  }

  /**
   * Alarm handler: delete a draft left untouched for 24 hours. The object may
   * have been evicted from memory since the alarm was set; Cloudflare reloads
   * it from storage to run this method. If the draft was touched in the
   * meantime (or the alarm fires early), reschedule for the new expiry.
   */
  async alarm(): Promise<void> {
    const draft = this.readDraft();
    if (!draft) {
      await this.ctx.storage.deleteAlarm();
      return;
    }
    const expiresAt = draft.updatedAtMs + DRAFT_TTL_MS;
    const now = Date.now();
    if (now < expiresAt) {
      await this.ctx.storage.setAlarm(expiresAt);
      return;
    }
    this.ctx.storage.sql.exec("DELETE FROM state WHERE key = ?", DRAFT_KEY);
    await this.ctx.storage.deleteAlarm();
  }
}
