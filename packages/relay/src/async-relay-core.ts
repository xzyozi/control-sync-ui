import { RelayError } from "./errors.js";
import { RelayRuntime } from "./relay-logic.js";
import {
  InMemoryRelayStore,
  type PersistedRoomState,
  type RelayStorePort,
  type RoomKey,
} from "./store.js";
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

const MAX_CAS_ATTEMPTS = 8;

export interface AsyncRelayOptions extends RelayOptions {
  /** 永続化ストア（省略時は `InMemoryRelayStore`）。外部 DB / DAO ブリッジへ差し替え可能。 */
  readonly store?: RelayStorePort;
}

/**
 * 差し替え可能な `RelayStorePort`（同期・非同期両対応）を用いた非同期リレーコア。
 * 外部 SQL ストアや Python `db-foundation-` ブリッジ等を `store` として注入できる。
 */
export class AsyncRelayCore {
  private readonly store: RelayStorePort;
  private readonly runtime: RelayRuntime;

  constructor(options: AsyncRelayOptions = {}) {
    this.store = options.store ?? new InMemoryRelayStore();
    this.runtime = new RelayRuntime(options);
  }

  /** Room を作る。すでにある場合は、何もしない。`tenantId` を分けると物理分離される。 */
  async createRoom(
    roomId: string,
    options: CreateRoomOptions = {},
  ): Promise<void> {
    const id = requireString(roomId, "roomId");
    const tenantId =
      options.tenantId !== undefined
        ? requireString(options.tenantId, "tenantId")
        : undefined;
    await this.store.createRoom({ tenantId, roomId: id });
  }

  /** 期限を過ぎた lease を解放し（DD V-09）、期限が切れた presence を削除する。 */
  async tick(): Promise<void> {
    const now = this.runtime.now();
    const expired = await this.store.listExpiredLeaseRooms(now);
    for (const key of expired) {
      const state = await this.store.getRoom(key);
      if (state !== undefined) {
        await this.expireLease(key, state, now);
      }
    }
    this.runtime.purgeExpiredPresence(now);
  }

  /** 次に lease が期限切れになる時刻（ミリ秒）。なければ null。 */
  async nextExpiry(): Promise<number | null> {
    return await this.store.nextLeaseExpiry();
  }

  /** IF-001: 制御状態の取得。 */
  async getControl(
    roomId: string,
    request: { targetId: string },
    env: Envelope,
    context?: RelayRequestContext,
  ): Promise<ControlSnapshot> {
    return await this.runtime.runAsyncWithAudit(
      "getControl",
      roomId,
      env,
      context,
      {
        targetId:
          typeof request.targetId === "string" ? request.targetId : undefined,
      },
      async () => {
        this.runtime.checkEnvelope(env);
        const targetId = requireString(request.targetId, "targetId");
        const { state } = await this.prepareRoom(
          "getControl",
          roomId,
          context,
          { targetId },
        );
        return { controlSeq: state.controlSeq, control: state.control };
      },
    );
  }

  /** IF-002: イベントの送信。 */
  async pushEvents(
    roomId: string,
    request: { targetId: string; controlSeq: number; events: unknown },
    env: Envelope,
    context?: RelayRequestContext,
  ): Promise<{ accepted: AcceptedEvent[] }> {
    return await this.runtime.runAsyncWithAudit(
      "pushEvents",
      roomId,
      env,
      context,
      {
        targetId:
          typeof request.targetId === "string" ? request.targetId : undefined,
      },
      async () => {
        this.runtime.checkEnvelope(env);
        const targetId = requireString(request.targetId, "targetId");
        const { controlSeq, events } = this.runtime.parseIncomingEvents(request);
        const { key, state } = await this.prepareRoom(
          "pushEvents",
          roomId,
          context,
          { targetId },
        );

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

        const result = await this.store.appendEvents({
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
  async connect(
    roomId: string,
    request: { targetId: string },
    listener: NotificationListener,
    env: Envelope,
    context?: RelayRequestContext,
  ): Promise<() => void> {
    return await this.runtime.runAsyncWithAudit(
      "connect",
      roomId,
      env,
      context,
      {
        targetId:
          typeof request.targetId === "string" ? request.targetId : undefined,
      },
      async () => {
        this.runtime.checkEnvelope(env);
        const targetId = requireString(request.targetId, "targetId");
        const { key } = await this.prepareRoom("connect", roomId, context, {
          targetId,
        });
        return this.runtime.addConnection(key, targetId, listener);
      },
    );
  }

  /** IF-004: presence heartbeat。更新通知の接続がなくても、受け付ける。 */
  async presence(
    roomId: string,
    request: { targetId: string },
    env: Envelope,
    context?: RelayRequestContext,
  ): Promise<void> {
    await this.runtime.runAsyncWithAudit(
      "presence",
      roomId,
      env,
      context,
      {
        targetId:
          typeof request.targetId === "string" ? request.targetId : undefined,
      },
      async () => {
        this.runtime.checkEnvelope(env);
        const targetId = requireString(request.targetId, "targetId");
        const { key } = await this.prepareRoom("presence", roomId, context, {
          targetId,
        });
        this.runtime.recordPresence(key, targetId, this.runtime.now());
      },
    );
  }

  /** IF-005: lease の取得・更新・解放。 */
  async lease(
    roomId: string,
    request: { operatorId: string; action: string },
    env: Envelope,
    context?: RelayRequestContext,
  ): Promise<LeaseResult> {
    return await this.runtime.runAsyncWithAudit(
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
      async () => {
        this.runtime.checkEnvelope(env);
        const operatorId = requireString(request.operatorId, "operatorId");
        const action = parseLeaseAction(request.action);
        const { key, state: initialState } = await this.prepareRoom(
          "lease",
          roomId,
          context,
          { operatorId, action },
        );

        let state = initialState;
        for (let attempt = 0; attempt < MAX_CAS_ATTEMPTS; attempt += 1) {
          const now = this.runtime.now();
          state = await this.expireLease(key, state, now);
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

          const commit = await this.store.commitControl({
            room: key,
            expectedControlSeq: state.controlSeq,
            expectedHolderId: state.control.holderId,
            expectedLeaseExpiresAt: state.leaseExpiresAt,
            nextControlSeq: plan.nextControlSeq,
            nextControl: plan.nextControl,
            nextLeaseExpiresAt: plan.nextLeaseExpiresAt,
            now,
          });
          if (commit.ok) {
            if (plan.seqBumped) {
              this.runtime.notify(key, "CONTROL_UPDATED", plan.nextControlSeq);
            }
            return {
              holderId: plan.nextControl.holderId,
              controlSeq: plan.nextControlSeq,
            };
          }
          if (commit.reason === "ROOM_NOT_FOUND") {
            throw new RelayError("ROOM_NOT_FOUND", "the room does not exist");
          }
          const refreshed = await this.store.getRoom(key);
          if (refreshed === undefined) {
            throw new RelayError("ROOM_NOT_FOUND", "the room does not exist");
          }
          state = refreshed;
        }
        throw new Error("lease concurrent modification retry limit exceeded");
      },
    );
  }

  /** IF-006: 送信対象フィルタの変更。 */
  async changeControl(
    roomId: string,
    request: { operatorId: string; targetId: string; sendFilter: unknown },
    env: Envelope,
    context?: RelayRequestContext,
  ): Promise<{ controlSeq: number }> {
    return await this.runtime.runAsyncWithAudit(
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
      async () => {
        this.runtime.checkEnvelope(env);
        const requestId = requireString(env.requestId, "requestId");
        const operatorId = requireString(request.operatorId, "operatorId");
        const targetId = requireString(request.targetId, "targetId");
        const sendFilter = parseSendFilter(request.sendFilter);

        const { key, state: initialState } = await this.prepareRoom(
          "changeControl",
          roomId,
          context,
          { operatorId, targetId },
        );

        let state = initialState;
        for (let attempt = 0; attempt < MAX_CAS_ATTEMPTS; attempt += 1) {
          const now = this.runtime.now();
          state = await this.expireLease(key, state, now);

          const cached = await this.store.getControlResponse({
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
          const commit = await this.store.commitControl({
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
          if (commit.ok) {
            this.runtime.notify(key, "CONTROL_UPDATED", nextControlSeq);
            return { controlSeq: nextControlSeq };
          }
          if (commit.reason === "ROOM_NOT_FOUND") {
            throw new RelayError("ROOM_NOT_FOUND", "the room does not exist");
          }
          const refreshed = await this.store.getRoom(key);
          if (refreshed === undefined) {
            throw new RelayError("ROOM_NOT_FOUND", "the room does not exist");
          }
          state = refreshed;
        }
        throw new Error("changeControl concurrent modification retry limit exceeded");
      },
    );
  }

  private async prepareRoom(
    operation: RelayOperation,
    roomId: unknown,
    context: RelayRequestContext | undefined,
    actors: {
      readonly targetId?: string;
      readonly operatorId?: string;
      readonly action?: LeaseAction;
    } = {},
  ): Promise<{ readonly key: RoomKey; readonly state: PersistedRoomState }> {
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
    const rawState = await this.store.getRoom(key);
    if (rawState === undefined) {
      throw new RelayError("ROOM_NOT_FOUND", "the room does not exist");
    }
    const state = await this.expireLease(key, rawState, this.runtime.now());
    return { key, state };
  }

  private async expireLease(
    key: RoomKey,
    initialState: PersistedRoomState,
    initialNow: number,
  ): Promise<PersistedRoomState> {
    let state = initialState;
    for (let attempt = 0; attempt < MAX_CAS_ATTEMPTS; attempt += 1) {
      const now = attempt === 0 ? initialNow : this.runtime.now();
      if (
        state.control.holderId === null ||
        state.leaseExpiresAt === null ||
        now < state.leaseExpiresAt
      ) {
        return state;
      }
      const nextControlSeq = state.controlSeq + 1;
      const nextControl = { ...state.control, holderId: null };
      const commit = await this.store.commitControl({
        room: key,
        expectedControlSeq: state.controlSeq,
        expectedHolderId: state.control.holderId,
        expectedLeaseExpiresAt: state.leaseExpiresAt,
        nextControlSeq,
        nextControl,
        nextLeaseExpiresAt: null,
        now,
      });
      if (commit.ok) {
        this.runtime.notify(key, "CONTROL_UPDATED", nextControlSeq);
        return {
          controlSeq: nextControlSeq,
          control: nextControl,
          leaseExpiresAt: null,
          eventSeq: state.eventSeq,
        };
      }
      if (commit.reason === "ROOM_NOT_FOUND") {
        throw new RelayError("ROOM_NOT_FOUND", "the room does not exist");
      }
      const refreshed = await this.store.getRoom(key);
      if (refreshed === undefined) {
        throw new RelayError("ROOM_NOT_FOUND", "the room does not exist");
      }
      state = refreshed;
    }
    return state;
  }
}
