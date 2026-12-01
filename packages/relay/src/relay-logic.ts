import { DEFAULTS } from "./defaults.js";
import { RelayError } from "./errors.js";
import { type PersistedRoomState, type RoomKey, roomKeyString } from "./store.js";
import type {
  ChangeControlValidationContext,
  ControlState,
  Envelope,
  IncomingEventRecord,
  LeaseAction,
  LeaseValidationContext,
  Notification,
  NotificationListener,
  NotificationType,
  PushEventsValidationContext,
  RelayAuditEvent,
  RelayAuthorizer,
  RelayInvariantHook,
  RelayOperation,
  RelayOptions,
  RelayPrincipal,
  RelayRequestContext,
} from "./types.js";
import { isRecord, requireSeq, requireString } from "./validation.js";

declare const console: { error: (...data: unknown[]) => void };

function isThenable(value: unknown): value is PromiseLike<unknown> {
  return (
    (typeof value === "object" || typeof value === "function") &&
    value !== null &&
    typeof (value as { then?: unknown }).then === "function"
  );
}

export interface LeaseTransitionPlan {
  readonly nextControlSeq: number;
  readonly nextControl: ControlState;
  readonly nextLeaseExpiresAt: number | null;
  readonly seqBumped: boolean;
}

/**
 * `RelayCore`（同期）と `AsyncRelayCore`（非同期 `RelayStorePort`）で共通利用する
 * 検証・認可・不変条件・presence・SSE 通知・監査ロジック。
 */
export class RelayRuntime {
  readonly now: () => number;
  readonly schemaVersion: string;
  readonly leaseTtlMs: number;
  readonly presenceTtlMs: number;
  readonly requestIdRetentionMs: number;
  readonly requireTenant: boolean;
  readonly authorize: RelayAuthorizer | undefined;
  readonly onValidatePushEvents:
    | RelayInvariantHook<PushEventsValidationContext>
    | undefined;
  readonly onValidateChangeControl:
    | RelayInvariantHook<ChangeControlValidationContext>
    | undefined;
  readonly onValidateLease:
    | RelayInvariantHook<LeaseValidationContext>
    | undefined;

  private readonly onListenerError: (error: unknown) => void;
  private readonly onAudit: ((event: RelayAuditEvent) => void) | undefined;
  private readonly presence = new Map<string, Map<string, number>>();
  private readonly connections = new Map<
    string,
    Map<string, Set<NotificationListener>>
  >();

  constructor(options: RelayOptions = {}) {
    this.onListenerError =
      options.onListenerError ??
      ((error) => console.error("[relay] listener failed:", error));
    this.now = options.now ?? (() => Date.now());
    this.schemaVersion = options.schemaVersion ?? DEFAULTS.schemaVersion;
    this.leaseTtlMs = options.leaseTtlMs ?? DEFAULTS.leaseTtlMs;
    this.presenceTtlMs = options.presenceTtlMs ?? DEFAULTS.presenceTtlMs;
    this.requestIdRetentionMs =
      options.requestIdRetentionMs ?? DEFAULTS.requestIdRetentionMs;
    this.requireTenant = options.requireTenant ?? false;
    this.authorize = options.authorize;
    this.onValidatePushEvents = options.onValidatePushEvents;
    this.onValidateChangeControl = options.onValidateChangeControl;
    this.onValidateLease = options.onValidateLease;
    this.onAudit = options.onAudit;
  }

  checkEnvelope(env: Envelope): void {
    if (
      typeof env.schemaVersion !== "string" ||
      env.schemaVersion.length === 0 ||
      typeof env.requestId !== "string" ||
      env.requestId.length === 0
    ) {
      throw new RelayError(
        "INVALID_MESSAGE",
        "schemaVersion and requestId are required",
      );
    }
    if (env.schemaVersion !== this.schemaVersion) {
      throw new RelayError(
        "SCHEMA_VERSION_MISMATCH",
        "schemaVersion does not match",
      );
    }
  }

  resolveTenantId(context: RelayRequestContext | undefined): string | undefined {
    const principalTenant = context?.principal?.tenantId;
    const contextTenant = context?.tenantId;
    if (
      principalTenant !== undefined &&
      contextTenant !== undefined &&
      principalTenant !== contextTenant
    ) {
      throw new RelayError("FORBIDDEN", "tenant mismatch");
    }
    const resolved = principalTenant ?? contextTenant;
    return resolved !== undefined
      ? requireString(resolved, "tenantId")
      : undefined;
  }

  assertAuthorized(params: {
    readonly operation: RelayOperation;
    readonly roomId: string;
    readonly tenantId: string | undefined;
    readonly principal: RelayPrincipal | undefined;
    readonly targetId?: string | undefined;
    readonly operatorId?: string | undefined;
    readonly action?: LeaseAction | undefined;
  }): void {
    if (this.requireTenant && params.tenantId === undefined) {
      throw new RelayError("FORBIDDEN", "tenantId is required");
    }
    const { principal } = params;
    if (principal !== undefined) {
      if (
        principal.allowedRoomIds !== undefined &&
        !principal.allowedRoomIds.includes(params.roomId)
      ) {
        throw new RelayError("FORBIDDEN", "room access denied");
      }
      if (
        params.targetId !== undefined &&
        principal.targetIds !== undefined &&
        !principal.targetIds.includes(params.targetId)
      ) {
        throw new RelayError("FORBIDDEN", "targetId is not permitted");
      }
      if (
        params.operatorId !== undefined &&
        principal.operatorIds !== undefined &&
        !principal.operatorIds.includes(params.operatorId)
      ) {
        throw new RelayError("FORBIDDEN", "operatorId is not permitted");
      }
    }
    if (this.authorize !== undefined && !this.authorize(params)) {
      throw new RelayError("FORBIDDEN", "operation not authorized");
    }
  }

  parseIncomingEvents(request: {
    controlSeq: number;
    events: unknown;
  }): { readonly controlSeq: number; readonly events: readonly IncomingEventRecord[] } {
    const controlSeq = requireSeq(request.controlSeq, "controlSeq");
    if (!Array.isArray(request.events) || request.events.length === 0) {
      throw new RelayError(
        "INVALID_MESSAGE",
        "events must be a non-empty array",
      );
    }
    const events: IncomingEventRecord[] = request.events.map((item: unknown) => {
      if (!isRecord(item) || !isRecord(item.payload)) {
        throw new RelayError(
          "INVALID_MESSAGE",
          "each event needs eventId and payload",
        );
      }
      return {
        eventId: requireString(item.eventId, "eventId"),
        payload: item.payload,
      };
    });
    return { controlSeq, events };
  }

  assertHolder(holderId: string | null, operatorId: string): void {
    if (holderId !== operatorId) {
      throw new RelayError("LOCK_NOT_HELD", "the lease is not held");
    }
  }

  computeLeaseTransition(
    room: PersistedRoomState,
    operatorId: string,
    action: LeaseAction,
    now: number,
  ): LeaseTransitionPlan {
    const holder = room.control.holderId;
    switch (action) {
      case "ACQUIRE":
        if (holder !== null && holder !== operatorId) {
          throw new RelayError(
            "LOCK_HELD_BY_OTHER",
            "the lease is held by another operator",
          );
        }
        if (holder === null) {
          return {
            nextControlSeq: room.controlSeq + 1,
            nextControl: { ...room.control, holderId: operatorId },
            nextLeaseExpiresAt: now + this.leaseTtlMs,
            seqBumped: true,
          };
        }
        return {
          nextControlSeq: room.controlSeq,
          nextControl: room.control,
          nextLeaseExpiresAt: now + this.leaseTtlMs,
          seqBumped: false,
        };
      case "RENEW":
        this.assertHolder(holder, operatorId);
        return {
          nextControlSeq: room.controlSeq,
          nextControl: room.control,
          nextLeaseExpiresAt: now + this.leaseTtlMs,
          seqBumped: false,
        };
      case "RELEASE":
        this.assertHolder(holder, operatorId);
        return {
          nextControlSeq: room.controlSeq + 1,
          nextControl: { ...room.control, holderId: null },
          nextLeaseExpiresAt: null,
          seqBumped: true,
        };
      default: {
        const unreachable: never = action;
        return unreachable;
      }
    }
  }

  runInvariant<T>(
    hook: RelayInvariantHook<T> | undefined,
    context: T,
  ): void {
    if (hook === undefined) {
      return;
    }
    let result: unknown;
    try {
      result = hook(context);
    } catch (error) {
      if (error instanceof RelayError) {
        throw error;
      }
      const message =
        error instanceof Error && error.message.length > 0
          ? error.message
          : "invariant violation";
      throw new RelayError("INVARIANT_VIOLATION", message);
    }
    // 不変条件フックは同期で判定する。Promise を返すフックは結果を待てず、
    // 違反を見逃して Mutation を適用してしまう（fail-open）ため、拒否する。
    if (isThenable(result)) {
      // 未処理の rejection を残さない。
      result.then(undefined, () => undefined);
      throw new RelayError(
        "INVARIANT_VIOLATION",
        "invariant hook must be synchronous (a Promise was returned)",
      );
    }
    if (isRecord(result) && result.valid === false) {
      throw new RelayError(
        "INVARIANT_VIOLATION",
        typeof result.message === "string" && result.message.length > 0
          ? result.message
          : "invariant violation",
      );
    }
  }

  recordPresence(room: RoomKey, targetId: string, now: number): void {
    const key = roomKeyString(room);
    let targets = this.presence.get(key);
    if (targets === undefined) {
      targets = new Map();
      this.presence.set(key, targets);
    }
    targets.set(targetId, now + this.presenceTtlMs);
  }

  purgeExpiredPresence(now: number): void {
    for (const [key, targets] of this.presence) {
      for (const [targetId, expiresAt] of targets) {
        if (expiresAt <= now) {
          targets.delete(targetId);
        }
      }
      if (targets.size === 0) {
        this.presence.delete(key);
      }
    }
  }

  isOnline(room: RoomKey, targetId: string, now: number): boolean {
    const key = roomKeyString(room);
    const connected = (this.connections.get(key)?.get(targetId)?.size ?? 0) > 0;
    const expiresAt = this.presence.get(key)?.get(targetId);
    return connected && expiresAt !== undefined && expiresAt > now;
  }

  addConnection(
    room: RoomKey,
    targetId: string,
    listener: NotificationListener,
  ): () => void {
    const key = roomKeyString(room);
    let roomConns = this.connections.get(key);
    if (roomConns === undefined) {
      roomConns = new Map();
      this.connections.set(key, roomConns);
    }
    let listeners = roomConns.get(targetId);
    if (listeners === undefined) {
      listeners = new Set();
      roomConns.set(targetId, listeners);
    }
    listeners.add(listener);
    return () => {
      const currentRoom = this.connections.get(key);
      if (currentRoom === undefined) {
        return;
      }
      const current = currentRoom.get(targetId);
      if (current === undefined) {
        return;
      }
      current.delete(listener);
      if (current.size === 0) {
        currentRoom.delete(targetId);
      }
      if (currentRoom.size === 0) {
        this.connections.delete(key);
      }
    };
  }

  notify(
    room: RoomKey,
    type: NotificationType,
    controlSeq: number,
    eventSeq?: number,
  ): void {
    const roomConns = this.connections.get(roomKeyString(room));
    if (roomConns === undefined) {
      return;
    }
    const notification: Notification = {
      schemaVersion: this.schemaVersion,
      type,
      controlSeq,
      ...(eventSeq !== undefined ? { eventSeq } : {}),
    };
    for (const listeners of roomConns.values()) {
      for (const listener of listeners) {
        try {
          listener(notification);
        } catch (error) {
          this.onListenerError(error);
        }
      }
    }
  }

  runSyncWithAudit<T>(
    operation: RelayOperation,
    roomId: unknown,
    env: Envelope,
    context: RelayRequestContext | undefined,
    actors: { readonly targetId?: string; readonly operatorId?: string },
    fn: () => T,
  ): T {
    if (this.onAudit === undefined) {
      return fn();
    }
    try {
      const result = fn();
      this.emitAudit(operation, roomId, env, context, actors, "ALLOWED");
      return result;
    } catch (error) {
      if (error instanceof RelayError) {
        this.emitAudit(
          operation,
          roomId,
          env,
          context,
          actors,
          "DENIED",
          error.code,
        );
      }
      throw error;
    }
  }

  async runAsyncWithAudit<T>(
    operation: RelayOperation,
    roomId: unknown,
    env: Envelope,
    context: RelayRequestContext | undefined,
    actors: { readonly targetId?: string; readonly operatorId?: string },
    fn: () => Promise<T>,
  ): Promise<T> {
    if (this.onAudit === undefined) {
      return await fn();
    }
    try {
      const result = await fn();
      this.emitAudit(operation, roomId, env, context, actors, "ALLOWED");
      return result;
    } catch (error) {
      if (error instanceof RelayError) {
        this.emitAudit(
          operation,
          roomId,
          env,
          context,
          actors,
          "DENIED",
          error.code,
        );
      }
      throw error;
    }
  }

  private emitAudit(
    operation: RelayOperation,
    roomId: unknown,
    env: Envelope,
    context: RelayRequestContext | undefined,
    actors: { readonly targetId?: string; readonly operatorId?: string },
    outcome: "ALLOWED" | "DENIED",
    errorCode?: RelayError["code"],
  ): void {
    const safeRoomId = typeof roomId === "string" ? roomId : "";
    const tenantId = context?.principal?.tenantId ?? context?.tenantId;
    const subject = context?.principal?.subject;
    const requestId =
      typeof env.requestId === "string" && env.requestId.length > 0
        ? env.requestId
        : undefined;
    try {
      this.onAudit?.({
        timestampMs: this.now(),
        operation,
        roomId: safeRoomId,
        tenantId,
        subject,
        requestId,
        ...(actors.targetId !== undefined ? { targetId: actors.targetId } : {}),
        ...(actors.operatorId !== undefined
          ? { operatorId: actors.operatorId }
          : {}),
        outcome,
        ...(errorCode !== undefined ? { errorCode } : {}),
      });
    } catch (error) {
      this.onListenerError(error);
    }
  }
}
