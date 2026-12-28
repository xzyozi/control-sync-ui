import type { MaybePromise, RelayStorePort, RoomKey } from "./store.js";
import type { ControlState } from "./types.js";

/** 同期・非同期のどちらのストア生成関数も受け入れる型。 */
export type RelayStoreFactory = () => MaybePromise<RelayStorePort>;

export interface RelayStoreContractCase {
  readonly name: string;
  readonly run: (createStore: RelayStoreFactory) => Promise<void>;
}

export interface RelayStoreContractSummary {
  readonly passed: number;
  readonly names: readonly string[];
}

const INITIAL_CONTROL: ControlState = {
  sendFilter: { mode: "NONE" },
  holderId: null,
};

function assertCondition(condition: boolean, message: string): void {
  if (!condition) {
    throw new Error(`RelayStorePort contract violation: ${message}`);
  }
}

function assertEqual(actual: unknown, expected: unknown, label: string): void {
  if (actual !== expected) {
    throw new Error(
      `RelayStorePort contract violation: ${label} expected ${String(expected)}, got ${String(actual)}`,
    );
  }
}

/**
 * `RelayStorePort` の実装が満たすべき契約テストケース一覧（#53）。
 * テストフレームワーク非依存のため、Vitest / Jest / `node:test` 等からそのまま実行できる。
 */
export const RELAY_STORE_CONTRACT_CASES: readonly RelayStoreContractCase[] = [
  {
    name: "createRoom 後に初期スナップショットを返し、未知 Room は undefined を返す",
    run: async (createStore) => {
      const store = await createStore();
      const room: RoomKey = { tenantId: "tenant-a", roomId: "room-1" };
      const missing = await store.getRoom(room);
      assertEqual(missing, undefined, "missing room");

      await store.createRoom(room);
      const state = await store.getRoom(room);
      assertCondition(state !== undefined, "created room should exist");
      if (state === undefined) return;
      assertEqual(state.controlSeq, 0, "initial controlSeq");
      assertEqual(state.eventSeq, 0, "initial eventSeq");
      assertEqual(state.control.holderId, null, "initial holderId");
      assertEqual(state.leaseExpiresAt, null, "initial leaseExpiresAt");
      assertEqual(state.control.sendFilter.mode, "NONE", "initial sendFilter");
    },
  },
  {
    name: "同一 roomId でも tenantId が異なれば物理分離される",
    run: async (createStore) => {
      const store = await createStore();
      const roomA: RoomKey = { tenantId: "tenant-a", roomId: "shared" };
      const roomB: RoomKey = { tenantId: "tenant-b", roomId: "shared" };
      await store.createRoom(roomA);
      await store.createRoom(roomB);

      const commitA = await store.commitControl({
        room: roomA,
        expectedControlSeq: 0,
        expectedHolderId: null,
        expectedLeaseExpiresAt: null,
        nextControlSeq: 1,
        nextControl: { sendFilter: { mode: "ALL" }, holderId: "op-a" },
        nextLeaseExpiresAt: 10_000,
        now: 1_000,
      });
      assertEqual(commitA.ok, true, "commitA.ok");

      const stateA = await store.getRoom(roomA);
      const stateB = await store.getRoom(roomB);
      assertEqual(stateA?.controlSeq, 1, "tenant-a controlSeq");
      assertEqual(stateB?.controlSeq, 0, "tenant-b controlSeq");
      assertEqual(stateB?.control.holderId, null, "tenant-b holderId");
    },
  },
  {
    name: "commitControl は expectedControlSeq / expectedHolderId / expectedLeaseExpiresAt の CAS 検証を行う",
    run: async (createStore) => {
      const store = await createStore();
      const room: RoomKey = { tenantId: undefined, roomId: "room-cas" };

      const notFound = await store.commitControl({
        room,
        expectedControlSeq: 0,
        expectedHolderId: null,
        expectedLeaseExpiresAt: null,
        nextControlSeq: 1,
        nextControl: { sendFilter: { mode: "NONE" }, holderId: "op-1" },
        nextLeaseExpiresAt: 5_000,
        now: 1_000,
      });
      assertEqual(notFound.ok, false, "unknown room commit.ok");
      if (!notFound.ok) {
        assertEqual(notFound.reason, "ROOM_NOT_FOUND", "unknown room reason");
      }

      await store.createRoom(room);
      const badSeq = await store.commitControl({
        room,
        expectedControlSeq: 99,
        expectedHolderId: null,
        expectedLeaseExpiresAt: null,
        nextControlSeq: 100,
        nextControl: INITIAL_CONTROL,
        nextLeaseExpiresAt: null,
        now: 1_000,
      });
      assertEqual(badSeq.ok, false, "bad expectedControlSeq");
      if (!badSeq.ok) {
        assertEqual(badSeq.reason, "CONFLICT", "badSeq reason");
      }

      const badHolder = await store.commitControl({
        room,
        expectedControlSeq: 0,
        expectedHolderId: "other-op",
        expectedLeaseExpiresAt: null,
        nextControlSeq: 1,
        nextControl: INITIAL_CONTROL,
        nextLeaseExpiresAt: null,
        now: 1_000,
      });
      assertEqual(badHolder.ok, false, "bad expectedHolderId");
      if (!badHolder.ok) {
        assertEqual(badHolder.reason, "CONFLICT", "badHolder reason");
      }

      const acquired = await store.commitControl({
        room,
        expectedControlSeq: 0,
        expectedHolderId: null,
        expectedLeaseExpiresAt: null,
        nextControlSeq: 1,
        nextControl: { sendFilter: { mode: "NONE" }, holderId: "op-1" },
        nextLeaseExpiresAt: 5_000,
        now: 1_000,
      });
      assertEqual(acquired.ok, true, "acquire");

      // RENEW で leaseExpiresAt のみ延長
      const renewed = await store.commitControl({
        room,
        expectedControlSeq: 1,
        expectedHolderId: "op-1",
        expectedLeaseExpiresAt: 5_000,
        nextControlSeq: 1,
        nextControl: { sendFilter: { mode: "NONE" }, holderId: "op-1" },
        nextLeaseExpiresAt: 9_000,
        now: 2_000,
      });
      assertEqual(renewed.ok, true, "renew");

      // 古い leaseExpiresAt を期待する更新は CONFLICT になること
      const staleExpiry = await store.commitControl({
        room,
        expectedControlSeq: 1,
        expectedHolderId: "op-1",
        expectedLeaseExpiresAt: 5_000,
        nextControlSeq: 2,
        nextControl: INITIAL_CONTROL,
        nextLeaseExpiresAt: null,
        now: 5_000,
      });
      assertEqual(staleExpiry.ok, false, "stale expectedLeaseExpiresAt");
      if (!staleExpiry.ok) {
        assertEqual(staleExpiry.reason, "CONFLICT", "staleExpiry reason");
      }

      const after = await store.getRoom(room);
      assertEqual(after?.controlSeq, 1, "controlSeq preserved");
      assertEqual(after?.control.holderId, "op-1", "holderId preserved");
      assertEqual(after?.leaseExpiresAt, 9_000, "leaseExpiresAt preserved");
    },
  },
  {
    name: "commitControl の冪等性キャッシュ（getControlResponse）は TTL 内のみ有効",
    run: async (createStore) => {
      const store = await createStore();
      const room: RoomKey = { tenantId: undefined, roomId: "room-idem" };
      await store.createRoom(room);

      const committed = await store.commitControl({
        room,
        expectedControlSeq: 0,
        expectedHolderId: null,
        expectedLeaseExpiresAt: null,
        nextControlSeq: 1,
        nextControl: { sendFilter: { mode: "ALL" }, holderId: "op-1" },
        nextLeaseExpiresAt: 10_000,
        idempotency: { requestId: "req-1", expiresAt: 5_000 },
        now: 1_000,
      });
      assertEqual(committed.ok, true, "commit with idempotency");

      const hit = await store.getControlResponse({
        room,
        requestId: "req-1",
        now: 4_999,
      });
      assertEqual(hit, 1, "idempotency hit before expiry");

      const miss = await store.getControlResponse({
        room,
        requestId: "req-1",
        now: 5_000,
      });
      assertEqual(miss, undefined, "idempotency miss at expiry");
    },
  },
  {
    name: "appendEvents は順序付き追記と (targetId, eventId) 重複排除および controlSeq 検証を行う",
    run: async (createStore) => {
      const store = await createStore();
      const room: RoomKey = { tenantId: undefined, roomId: "room-ev" };

      const notFound = await store.appendEvents({
        room,
        expectedControlSeq: 0,
        targetId: "t1",
        events: [{ eventId: "e1", payload: { type: "ping" } }],
      });
      assertEqual(notFound.ok, false, "unknown room append");
      if (!notFound.ok) {
        assertEqual(notFound.reason, "ROOM_NOT_FOUND", "unknown room reason");
      }

      await store.createRoom(room);
      const invalidSeq = await store.appendEvents({
        room,
        expectedControlSeq: 1,
        targetId: "t1",
        events: [{ eventId: "e1", payload: { type: "ping" } }],
      });
      assertEqual(invalidSeq.ok, false, "invalid future controlSeq");
      if (!invalidSeq.ok) {
        assertEqual(
          invalidSeq.reason,
          "INVALID_CONTROL_SEQ",
          "invalidSeq reason",
        );
      }

      const first = await store.appendEvents({
        room,
        expectedControlSeq: 0,
        targetId: "t1",
        events: [
          { eventId: "e1", payload: { type: "a" } },
          { eventId: "e2", payload: { type: "b" } },
        ],
      });
      assertEqual(first.ok, true, "first append");
      if (first.ok) {
        assertEqual(first.appended, true, "first.appended");
        assertEqual(first.latestEventSeq, 2, "first.latestEventSeq");
        assertEqual(first.accepted.length, 2, "first.accepted.length");
      }

      const dup = await store.appendEvents({
        room,
        expectedControlSeq: 0,
        targetId: "t1",
        events: [{ eventId: "e1", payload: { type: "a" } }],
      });
      assertEqual(dup.ok, true, "duplicate append");
      if (dup.ok) {
        assertEqual(dup.appended, false, "dup.appended");
        assertEqual(dup.accepted[0]?.eventSeq, 1, "dup eventSeq");
      }

      await store.commitControl({
        room,
        expectedControlSeq: 0,
        expectedHolderId: null,
        expectedLeaseExpiresAt: null,
        nextControlSeq: 1,
        nextControl: { sendFilter: { mode: "ALL" }, holderId: "op-1" },
        nextLeaseExpiresAt: 10_000,
        now: 1_000,
      });

      const stale = await store.appendEvents({
        room,
        expectedControlSeq: 0,
        targetId: "t1",
        events: [{ eventId: "e3", payload: { type: "c" } }],
      });
      assertEqual(stale.ok, false, "stale append");
      if (!stale.ok) {
        assertEqual(stale.reason, "STALE_CONTROL_SEQ", "stale reason");
        assertEqual(stale.currentControlSeq, 1, "stale.currentControlSeq");
      }
    },
  },
  {
    name: "listExpiredLeaseRooms と nextLeaseExpiry が期限切れ・最短有効期限を正しく返す",
    run: async (createStore) => {
      const store = await createStore();
      const room1: RoomKey = { tenantId: undefined, roomId: "r1" };
      const room2: RoomKey = { tenantId: undefined, roomId: "r2" };
      await store.createRoom(room1);
      await store.createRoom(room2);

      assertEqual(await store.nextLeaseExpiry(), null, "empty nextLeaseExpiry");

      await store.commitControl({
        room: room1,
        expectedControlSeq: 0,
        expectedHolderId: null,
        expectedLeaseExpiresAt: null,
        nextControlSeq: 1,
        nextControl: { sendFilter: { mode: "NONE" }, holderId: "op-1" },
        nextLeaseExpiresAt: 5_000,
        now: 1_000,
      });
      await store.commitControl({
        room: room2,
        expectedControlSeq: 0,
        expectedHolderId: null,
        expectedLeaseExpiresAt: null,
        nextControlSeq: 1,
        nextControl: { sendFilter: { mode: "NONE" }, holderId: "op-2" },
        nextLeaseExpiresAt: 3_000,
        now: 1_000,
      });

      assertEqual(await store.nextLeaseExpiry(), 3_000, "earliest expiry");
      const noneExpired = await store.listExpiredLeaseRooms(2_999);
      assertEqual(noneExpired.length, 0, "none expired");
      const oneExpired = await store.listExpiredLeaseRooms(3_000);
      assertEqual(oneExpired.length, 1, "one expired");
      assertEqual(oneExpired[0]?.roomId, "r2", "expired roomId");
      const twoExpired = await store.listExpiredLeaseRooms(5_000);
      assertEqual(twoExpired.length, 2, "two expired");
    },
  },
];

/**
 * `RELAY_STORE_CONTRACT_CASES` をすべて実行し、違反があればまとめて例外を投げる。
 */
export async function runRelayStoreContractTests(
  createStore: RelayStoreFactory,
): Promise<RelayStoreContractSummary> {
  const failures: string[] = [];
  const names: string[] = [];
  for (const testCase of RELAY_STORE_CONTRACT_CASES) {
    names.push(testCase.name);
    try {
      await testCase.run(createStore);
    } catch (err) {
      const detail = err instanceof Error ? err.message : String(err);
      failures.push(`- ${testCase.name}: ${detail}`);
    }
  }
  if (failures.length > 0) {
    throw new Error(
      `RelayStorePort contract tests failed (${failures.length}/${RELAY_STORE_CONTRACT_CASES.length}):\n${failures.join("\n")}`,
    );
  }
  return { passed: names.length, names };
}
