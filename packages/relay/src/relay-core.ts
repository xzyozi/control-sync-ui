import { RelayError } from "./errors.js";
import { RelayRuntime } from "./relay-logic.js";
import { InMemoryRelayStore, type PersistedRoomState, type RoomKey } from "./store.js";
import type {
  AcceptedEvent,
  ControlSnapshot,
  CreateRoomOptions,
  Envelope,
  LeaseAction,
  LeaseResult,
  NotificationListener,
  RelayOperation,
  RelayOptions,
  RelayRequestContext,
} from "./types.js";
import { parseLeaseAction, parseSendFilter, requireString } from "./validation.js";

/**
 * 同期版サーバー判定ロジック（DD F-005〜F-008、#8 認可・テナント分離・不変条件検証）。
 * 既定の `InMemoryRelayStore` を同期的に操作する。
 * 外部 DB / 非同期ストア（`RelayStorePort`）へ切り替える場合は `AsyncRelayCore` を使用する。
 */
export class RelayCore {
  private readonly store = new InMemoryRelayStore();
  private readonly runtime: RelayRuntime;

  constructor(options: RelayOptions = {}) {
    this.runtime = new RelayRuntime(options);
  }

  /** Room を作る。すでにある場合は、何もしない。`tenantId` を分けると物理分離される。 */
  createRoom(roomId: string, options: CreateRoomOptions = {}): void {
    const id = requireString(roomId, "roomId");
    const tenantId =
      options.tenantId !== undefined
        ? requireString(options.tenantId, "tenantId")
        : undefined;
    this.store.createRoom({ tenantId, roomId: id });
  }

  /** 期限を過ぎた lease を解放し（DD V-09）、期限が切れた presence を削除する。 */
  tick(): void {
    const now = this.runtime.now();
    for (const key of this.store.listExpiredLeaseRooms(now)) {
      const state = this.store.getRoom(key);
      if (state !== undefined) {
        this.expireLease(key, state, now);
      }
    }
    this.runtime.purgeExpiredPresence(now);
  }

  /** 次に lease が期限切れになる時刻（ミリ秒）。なければ null。 */
  nextExpiry(): number | null {
    return this.store.nextLeaseExpiry();
  }

  /** IF-001: 制御状態の取得。 */
  getControl(
    roomId: string,
    request: { targetId: string },
    env: Envelope,
    context?: RelayRequestContext,
  ): ControlSnapshot {
    return this.runtime.runSyncWithAudit(
      "getControl",
      roomId,
      env,
      context,
      {
        targetId:
          typeof request.targetId === "string" ? request.targetId : undefined,
      },
      () => {
        this.runtime.checkEnvelope(env);
        const targetId = requireString(request.targetId, "targetId");
        const { state } = this.prepareRoom("getControl", roomId, context, {
          targetId,
        });
        return { controlSeq: state.controlSeq, control: state.control };
      },
    );
  }

  /** IF-002: イベントの送信。 */
  pushEvents(
    roomId: string,
    request: { targetId: string; controlSeq: number; events: unknown },
    env: Envelope,
    context?: RelayRequestContext,
  ): { accepted: AcceptedEvent[] } {
    return this.runtime.runSyncWithAudit(
      "pushEvents",
      roomId,
      env,
      context,
      {
        targetId:
          typeof request.targetId === "string" ? request.targetId : undefined,
      },
      () => {
        this.runtime.checkEnvelope(env);
        const targetId = requireString(request.targetId, "targetId");
        const { controlSeq, events } = this.runtime.parseIncomingEvents(request);
        const { key, state } = this.prepareRoom("pushEvents", roomId, context, {
          targetId,
        });

        if (controlSeq > state.controlSeq) {
          throw new RelayError(
            "INVALID_MESSAGE",
            "controlSeq is newer than the server's",
          );
        }
        if (controlSeq < state.controlSeq) {
          throw new RelayError(
            "STALE_CONTROL_SEQ",
            "controlSeq is stale",
            state.controlSeq,
          );
        }

        this.runtime.runInvariant(this.runtime.onValidatePushEvents, {
          roomId: key.roomId,
          tenantId: key.tenantId,
          targetId,
          controlSeq,
          control: state.control,
          events,
          principal: context?.principal,
        });

        const result = this.store.appendEvents({
          room: key,
          expectedControlSeq: controlSeq,
          targetId,
          events,
        });
        if (!result.ok) {
          if (result.reason === "ROOM_NOT_FOUND") {
            throw new RelayError("ROOM_NOT_FOUND", "the room does not exist");
          }
          if (result.reason === "INVALID_CONTROL_SEQ") {
            throw new RelayError(
              "INVALID_MESSAGE",
              "controlSeq is newer than the server's",
            );
          }
          throw new RelayError(
            "STALE_CONTROL_SEQ",
            "controlSeq is stale",
            result.currentControlSeq,
          );
        }
        if (result.appended) {
          this.runtime.notify(
            key,
            "EVENTS_APPENDED",
            state.controlSeq,
            result.latestEventSeq,
          );
        }
        return { accepted: [...result.accepted] };
      },
    );
  }

  /** IF-003: 更新通知の接続。接続を閉じる関数を返す。 */
  connect(
    roomId: string,
    request: { targetId: string },
    listener: NotificationListener,
    env: Envelope,
    context?: RelayRequestContext,
  ): () => void {
    return this.runtime.runSyncWithAudit(
      "connect",
      roomId,
      env,
      context,
      {
        targetId:
          typeof request.targetId === "string" ? request.targetId : undefined,
      },
      () => {
        this.runtime.checkEnvelope(env);
        const targetId = requireString(request.targetId, "targetId");
        const { key } = this.prepareRoom("connect", roomId, context, {
          targetId,
        });
        return this.runtime.addConnection(key, targetId, listener);
      },
    );
  }

  /** IF-004: presence heartbeat。更新通知の接続がなくても、受け付ける。 */
  presence(
    roomId: string,
    request: { targetId: string },
    env: Envelope,
    context?: RelayRequestContext,
  ): void {
    this.runtime.runSyncWithAudit(
      "presence",
      roomId,
      env,
      context,
      {
        targetId:
          typeof request.targetId === "string" ? request.targetId : undefined,
      },
      () => {
        this.runtime.checkEnvelope(env);
        const targetId = requireString(request.targetId, "targetId");
        const { key } = this.prepareRoom("presence", roomId, context, {
          targetId,
        });
        this.runtime.recordPresence(key, targetId, this.runtime.now());
      },
    );
  }

  /** IF-005: lease の取得・更新・解放。 */
  lease(
    roomId: string,
    request: { operatorId: string; action: string },
    env: Envelope,
    context?: RelayRequestContext,
  ): LeaseResult {
    return this.runtime.runSyncWithAudit(
      "lease",
      roomId,
      env,
      context,
      {
        operatorId:
          typeof request.operatorId === "string"
            ? request.operatorId
            : undefined,
      },
      () => {
        this.runtime.checkEnvelope(env);
        const operatorId = requireString(request.operatorId, "operatorId");
        const action = parseLeaseAction(request.action);
        const { key, state } = this.prepareRoom("lease", roomId, context, {
          operatorId,
          action,
        });
        const now = this.runtime.now();
        const plan = this.runtime.computeLeaseTransition(
          state,
          operatorId,
          action,
          now,
        );
        this.runtime.runInvariant(this.runtime.onValidateLease, {
          roomId: key.roomId,
          tenantId: key.tenantId,
          operatorId,
          action,
          currentControl: state.control,
          controlSeq: state.controlSeq,
          principal: context?.principal,
        });

        const commit = this.store.commitControl({
          room: key,
          expectedControlSeq: state.controlSeq,
          expectedHolderId: state.control.holderId,
          expectedLeaseExpiresAt: state.leaseExpiresAt,
          nextControlSeq: plan.nextControlSeq,
          nextControl: plan.nextControl,
          nextLeaseExpiresAt: plan.nextLeaseExpiresAt,
          now,
        });
        if (!commit.ok) {
          if (commit.reason === "ROOM_NOT_FOUND") {
            throw new RelayError("ROOM_NOT_FOUND", "the room does not exist");
          }
          throw new Error("unexpected lease store conflict");
        }
        if (plan.seqBumped) {
          this.runtime.notify(key, "CONTROL_UPDATED", plan.nextControlSeq);
        }
        return {
          holderId: plan.nextControl.holderId,
          controlSeq: plan.nextControlSeq,
        };
      },
    );
  }

  /** IF-006: 送信対象フィルタの変更。 */
  changeControl(
    roomId: string,
    request: { operatorId: string; targetId: string; sendFilter: unknown },
    env: Envelope,
    context?: RelayRequestContext,
  ): { controlSeq: number } {
    return this.runtime.runSyncWithAudit(
      "changeControl",
      roomId,
      env,
      context,
      {
        operatorId:
          typeof request.operatorId === "string"
            ? request.operatorId
            : undefined,
        targetId:
          typeof request.targetId === "string" ? request.targetId : undefined,
      },
      () => {
        this.runtime.checkEnvelope(env);
        const requestId = requireString(env.requestId, "requestId");
        const operatorId = requireString(request.operatorId, "operatorId");
        const targetId = requireString(request.targetId, "targetId");
        const sendFilter = parseSendFilter(request.sendFilter);

        const { key, state } = this.prepareRoom(
          "changeControl",
          roomId,
          context,
          { operatorId, targetId },
        );

        const now = this.runtime.now();
        const cached = this.store.getControlResponse({
          room: key,
          requestId,
          now,
        });
        if (cached !== undefined) {
          return { controlSeq: cached };
        }

        this.runtime.assertHolder(state.control.holderId, operatorId);
        if (!this.runtime.isOnline(key, targetId, now)) {
          throw new RelayError("TARGET_OFFLINE", "the target is offline");
        }

        this.runtime.runInvariant(this.runtime.onValidateChangeControl, {
          roomId: key.roomId,
          tenantId: key.tenantId,
          operatorId,
          targetId,
          sendFilter,
          currentControl: state.control,
          controlSeq: state.controlSeq,
          principal: context?.principal,
        });

        const nextControlSeq = state.controlSeq + 1;
        const commit = this.store.commitControl({
          room: key,
          expectedControlSeq: state.controlSeq,
          expectedHolderId: state.control.holderId,
          expectedLeaseExpiresAt: state.leaseExpiresAt,
          nextControlSeq,
          nextControl: { ...state.control, sendFilter },
          nextLeaseExpiresAt: state.leaseExpiresAt,
          idempotency: {
            requestId,
            expiresAt: now + this.runtime.requestIdRetentionMs,
          },
          now,
        });
        if (!commit.ok) {
          if (commit.reason === "ROOM_NOT_FOUND") {
            throw new RelayError("ROOM_NOT_FOUND", "the room does not exist");
          }
          throw new Error("unexpected control store conflict");
        }
        this.runtime.notify(key, "CONTROL_UPDATED", nextControlSeq);
        return { controlSeq: nextControlSeq };
      },
    );
  }

  private prepareRoom(
    operation: RelayOperation,
    roomId: unknown,
    context: RelayRequestContext | undefined,
    actors: {
      readonly targetId?: string;
      readonly operatorId?: string;
      readonly action?: LeaseAction;
    } = {},
  ): { readonly key: RoomKey; readonly state: PersistedRoomState } {
    const id = requireString(roomId, "roomId");
    const tenantId = this.runtime.resolveTenantId(context);
    this.runtime.assertAuthorized({
      operation,
      roomId: id,
      tenantId,
      principal: context?.principal,
      ...actors,
    });
    const key: RoomKey = { tenantId, roomId: id };
    const rawState = this.store.getRoom(key);
    if (rawState === undefined) {
      throw new RelayError("ROOM_NOT_FOUND", "the room does not exist");
    }
    const state = this.expireLease(key, rawState, this.runtime.now());
    return { key, state };
  }

  private expireLease(
    key: RoomKey,
    state: PersistedRoomState,
    now: number,
  ): PersistedRoomState {
    if (
      state.control.holderId === null ||
      state.leaseExpiresAt === null ||
      now < state.leaseExpiresAt
    ) {
      return state;
    }
    const nextControlSeq = state.controlSeq + 1;
    const nextControl = { ...state.control, holderId: null };
    const commit = this.store.commitControl({
      room: key,
      expectedControlSeq: state.controlSeq,
      expectedHolderId: state.control.holderId,
      expectedLeaseExpiresAt: state.leaseExpiresAt,
      nextControlSeq,
      nextControl,
      nextLeaseExpiresAt: null,
      now,
    });
    if (!commit.ok) {
      if (commit.reason === "ROOM_NOT_FOUND") {
        throw new RelayError("ROOM_NOT_FOUND", "the room does not exist");
      }
      throw new Error("unexpected lease expiry store conflict");
    }
    this.runtime.notify(key, "CONTROL_UPDATED", nextControlSeq);
    return {
      controlSeq: nextControlSeq,
      control: nextControl,
      leaseExpiresAt: null,
      eventSeq: state.eventSeq,
    };
  }
}
