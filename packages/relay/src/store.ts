import type {
  AcceptedEvent,
  ControlState,
  IncomingEventRecord,
} from "./types.js";

/** 同期・非同期どちらの実装も受け入れる戻り値型。 */
export type MaybePromise<T> = T | Promise<T>;

/** テナント物理分離を含む Room 識別子。 */
export interface RoomKey {
  readonly tenantId: string | undefined;
  readonly roomId: string;
}

/** 永続化対象となる Room 状態の最小スナップショット。 */
export interface PersistedRoomState {
  readonly controlSeq: number;
  readonly control: ControlState;
  readonly leaseExpiresAt: number | null;
  readonly eventSeq: number;
}

/** 制御状態・lease 更新の原子的 CAS コミット入力。 */
export interface CommitControlInput {
  readonly room: RoomKey;
  readonly expectedControlSeq: number;
  readonly expectedHolderId: string | null;
  readonly expectedLeaseExpiresAt: number | null;
  readonly nextControlSeq: number;
  readonly nextControl: ControlState;
  readonly nextLeaseExpiresAt: number | null;
  readonly idempotency?: {
    readonly requestId: string;
    readonly expiresAt: number;
  };
  readonly now: number;
}

export type CommitControlResult =
  | { readonly ok: true }
  | { readonly ok: false; readonly reason: "ROOM_NOT_FOUND" | "CONFLICT" };

/** IF-002 イベント追記の原子的コミット入力。 */
export interface AppendEventsStoreInput {
  readonly room: RoomKey;
  readonly expectedControlSeq: number;
  readonly targetId: string;
  readonly events: readonly IncomingEventRecord[];
}

export type AppendEventsStoreResult =
  | {
      readonly ok: true;
      readonly accepted: readonly AcceptedEvent[];
      readonly latestEventSeq: number;
      readonly appended: boolean;
    }
  | {
      readonly ok: false;
      readonly reason:
        | "ROOM_NOT_FOUND"
        | "STALE_CONTROL_SEQ"
        | "INVALID_CONTROL_SEQ";
      readonly currentControlSeq?: number;
    };

/**
 * `@xzyozi/csu-relay` の永続化差し替えポート（#6 / 外部 DB・DAO 接続用）。
 * SQLite / PostgreSQL / 外部 Python（`db-foundation-`）ブリッジ等の
 * 同期・非同期ストアをこのインターフェース経由で切り替えられる。
 *
 * 前提条件:
 * - `presence` と SSE `connections` は `RelayRuntime` のプロセス内メモリで保持するため、
 *   `AsyncRelayCore` + `RelayStorePort` は単一リレープロセス運用を前提とする。
 * - `commitControl`（`expectedControlSeq`・`expectedHolderId`・`expectedLeaseExpiresAt` の CAS 検査）
 *   および `appendEvents` は、ストア側で原子的に（単一トランザクション等で）実行すること。
 */
export interface RelayStorePort {
  createRoom(room: RoomKey): MaybePromise<void>;
  getRoom(room: RoomKey): MaybePromise<PersistedRoomState | undefined>;
  getControlResponse(params: {
    readonly room: RoomKey;
    readonly requestId: string;
    readonly now: number;
  }): MaybePromise<number | undefined>;
  commitControl(input: CommitControlInput): MaybePromise<CommitControlResult>;
  appendEvents(
    input: AppendEventsStoreInput,
  ): MaybePromise<AppendEventsStoreResult>;
  listExpiredLeaseRooms(now: number): MaybePromise<readonly RoomKey[]>;
  nextLeaseExpiry(): MaybePromise<number | null>;
}

/** RoomKey を Map キー文字列へ変換する。 */
export function roomKeyString(room: RoomKey): string {
  return `${room.tenantId ?? ""}\u0000${room.roomId}`;
}

function eventKey(targetId: string, eventId: string): string {
  return `${targetId}\u0000${eventId}`;
}

interface InMemoryRoomRecord {
  readonly key: RoomKey;
  controlSeq: number;
  control: ControlState;
  leaseExpiresAt: number | null;
  eventSeq: number;
  readonly events: Map<string, number>;
  readonly responses: Map<string, { controlSeq: number; expiresAt: number }>;
}

/**
 * 既定のインメモリ `RelayStorePort` 実装（同期完結・外部依存なし）。
 */
export class InMemoryRelayStore implements RelayStorePort {
  private readonly rooms = new Map<string, InMemoryRoomRecord>();

  createRoom(room: RoomKey): void {
    const key = roomKeyString(room);
    if (this.rooms.has(key)) {
      return;
    }
    this.rooms.set(key, {
      key: { tenantId: room.tenantId, roomId: room.roomId },
      controlSeq: 0,
      control: { sendFilter: { mode: "NONE" }, holderId: null },
      leaseExpiresAt: null,
      eventSeq: 0,
      events: new Map(),
      responses: new Map(),
    });
  }

  getRoom(room: RoomKey): PersistedRoomState | undefined {
    const record = this.rooms.get(roomKeyString(room));
    if (record === undefined) {
      return undefined;
    }
    return {
      controlSeq: record.controlSeq,
      control: record.control,
      leaseExpiresAt: record.leaseExpiresAt,
      eventSeq: record.eventSeq,
    };
  }

  getControlResponse(params: {
    readonly room: RoomKey;
    readonly requestId: string;
    readonly now: number;
  }): number | undefined {
    const record = this.rooms.get(roomKeyString(params.room));
    if (record === undefined) {
      return undefined;
    }
    this.purgeResponses(record, params.now);
    return record.responses.get(params.requestId)?.controlSeq;
  }

  commitControl(input: CommitControlInput): CommitControlResult {
    const record = this.rooms.get(roomKeyString(input.room));
    if (record === undefined) {
      return { ok: false, reason: "ROOM_NOT_FOUND" };
    }
    if (
      record.controlSeq !== input.expectedControlSeq ||
      record.control.holderId !== input.expectedHolderId ||
      record.leaseExpiresAt !== input.expectedLeaseExpiresAt
    ) {
      return { ok: false, reason: "CONFLICT" };
    }
    record.controlSeq = input.nextControlSeq;
    record.control = input.nextControl;
    record.leaseExpiresAt = input.nextLeaseExpiresAt;
    this.purgeResponses(record, input.now);
    if (input.idempotency !== undefined) {
      record.responses.set(input.idempotency.requestId, {
        controlSeq: input.nextControlSeq,
        expiresAt: input.idempotency.expiresAt,
      });
    }
    return { ok: true };
  }

  appendEvents(input: AppendEventsStoreInput): AppendEventsStoreResult {
    const record = this.rooms.get(roomKeyString(input.room));
    if (record === undefined) {
      return { ok: false, reason: "ROOM_NOT_FOUND" };
    }
    if (input.expectedControlSeq > record.controlSeq) {
      return { ok: false, reason: "INVALID_CONTROL_SEQ" };
    }
    if (input.expectedControlSeq < record.controlSeq) {
      return {
        ok: false,
        reason: "STALE_CONTROL_SEQ",
        currentControlSeq: record.controlSeq,
      };
    }
    const accepted: AcceptedEvent[] = [];
    let appended = false;
    for (const item of input.events) {
      const key = eventKey(input.targetId, item.eventId);
      const known = record.events.get(key);
      if (known !== undefined) {
        accepted.push({ eventId: item.eventId, eventSeq: known });
        continue;
      }
      record.eventSeq += 1;
      record.events.set(key, record.eventSeq);
      accepted.push({ eventId: item.eventId, eventSeq: record.eventSeq });
      appended = true;
    }
    return {
      ok: true,
      accepted,
      latestEventSeq: record.eventSeq,
      appended,
    };
  }

  listExpiredLeaseRooms(now: number): readonly RoomKey[] {
    const expired: RoomKey[] = [];
    for (const record of this.rooms.values()) {
      if (
        record.control.holderId !== null &&
        record.leaseExpiresAt !== null &&
        now >= record.leaseExpiresAt
      ) {
        expired.push(record.key);
      }
    }
    return expired;
  }

  nextLeaseExpiry(): number | null {
    let next: number | null = null;
    for (const record of this.rooms.values()) {
      const at = record.leaseExpiresAt;
      if (at !== null && (next === null || at < next)) {
        next = at;
      }
    }
    return next;
  }

  private purgeResponses(record: InMemoryRoomRecord, now: number): void {
    for (const [requestId, entry] of record.responses) {
      if (entry.expiresAt <= now) {
        record.responses.delete(requestId);
      }
    }
  }
}
