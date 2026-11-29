import { afterEach, describe, expect, it } from "vitest";
import {
  AsyncRelayCore,
  InMemoryRelayStore,
  RelayError,
  type RelayServer,
  type RelayStorePort,
  type RoomKey,
  startRelayServer,
} from "../src/index";
import { ALL_FILTER, FakeClock, env } from "./helpers";

declare function fetch(
  url: string,
  init?: { method?: string; headers?: Record<string, string>; body?: string },
): Promise<{
  readonly status: number;
  text(): Promise<string>;
  json(): Promise<unknown>;
}>;
declare function setTimeout(callback: () => void, ms: number): unknown;

const servers: RelayServer[] = [];

afterEach(async () => {
  while (servers.length > 0) {
    const server = servers.pop();
    if (server !== undefined) {
      await server.close();
    }
  }
});

/** 外部 DB / Python `db-foundation-` ブリッジを模擬する非同期 `RelayStorePort` アダプター。 */
class SimulatedExternalAsyncStore implements RelayStorePort {
  private readonly inner = new InMemoryRelayStore();
  readonly persistedPayloads: {
    readonly room: RoomKey;
    readonly targetId: string;
    readonly eventId: string;
    readonly eventSeq: number;
    readonly payload: Record<string, unknown>;
  }[] = [];

  private async tickIo(): Promise<void> {
    await Promise.resolve();
  }

  async createRoom(room: RoomKey): Promise<void> {
    await this.tickIo();
    this.inner.createRoom(room);
  }

  async getRoom(room: RoomKey) {
    await this.tickIo();
    return this.inner.getRoom(room);
  }

  async getControlResponse(params: {
    readonly room: RoomKey;
    readonly requestId: string;
    readonly now: number;
  }): Promise<number | undefined> {
    await this.tickIo();
    return this.inner.getControlResponse(params);
  }

  async commitControl(
    input: Parameters<RelayStorePort["commitControl"]>[0],
  ) {
    await this.tickIo();
    return this.inner.commitControl(input);
  }

  async appendEvents(
    input: Parameters<RelayStorePort["appendEvents"]>[0],
  ) {
    await this.tickIo();
    const res = this.inner.appendEvents(input);
    if (res.ok && res.appended) {
      const payloadById = new Map(
        input.events.map((e) => [e.eventId, e.payload]),
      );
      for (const acc of res.accepted) {
        const already = this.persistedPayloads.some(
          (p) =>
            p.room.tenantId === input.room.tenantId &&
            p.room.roomId === input.room.roomId &&
            p.targetId === input.targetId &&
            p.eventId === acc.eventId,
        );
        if (!already) {
          this.persistedPayloads.push({
            room: input.room,
            targetId: input.targetId,
            eventId: acc.eventId,
            eventSeq: acc.eventSeq,
            payload: payloadById.get(acc.eventId) ?? {},
          });
        }
      }
    }
    return res;
  }

  async listExpiredLeaseRooms(now: number): Promise<readonly RoomKey[]> {
    await this.tickIo();
    return this.inner.listExpiredLeaseRooms(now);
  }

  async nextLeaseExpiry(): Promise<number | null> {
    await this.tickIo();
    return this.inner.nextLeaseExpiry();
  }
}

async function expectRelayErrorCode(
  fn: () => Promise<unknown>,
  expectedCode: string,
): Promise<RelayError> {
  try {
    await fn();
  } catch (err) {
    expect(err).toBeInstanceOf(RelayError);
    const relayErr = err as RelayError;
    expect(relayErr.code).toBe(expectedCode);
    return relayErr;
  }
  throw new Error(`expected RelayError(${expectedCode})`);
}

describe("RelayStorePort と AsyncRelayCore（外部ストア切り替え）", () => {
  it("TR-125 / TC-125: 非同期外部ストアへ切り替えて状態・payload 永続化・再起動後復元が動作する", async () => {
    const externalStore = new SimulatedExternalAsyncStore();
    const clock = new FakeClock();
    const relay1 = new AsyncRelayCore({
      store: externalStore,
      now: clock.now,
      requireTenant: true,
    });
    await relay1.createRoom("room-a", { tenantId: "tenant-1" });

    const principalTarget = {
      subject: "u-t",
      tenantId: "tenant-1",
      targetIds: ["t1"],
    };
    const principalOp = {
      subject: "u-op",
      tenantId: "tenant-1",
      operatorIds: ["op-1"],
    };

    const received: unknown[] = [];
    await relay1.connect(
      "room-a",
      { targetId: "t1" },
      (n) => received.push(n),
      env(),
      { principal: principalTarget },
    );
    await relay1.presence("room-a", { targetId: "t1" }, env(), {
      principal: principalTarget,
    });
    await relay1.lease(
      "room-a",
      { operatorId: "op-1", action: "ACQUIRE" },
      env(),
      { principal: principalOp },
    );
    const ctrl = await relay1.changeControl(
      "room-a",
      { operatorId: "op-1", targetId: "t1", sendFilter: ALL_FILTER },
      env({ requestId: "ctrl-1" }),
      { principal: principalOp },
    );
    expect(ctrl.controlSeq).toBe(2);

    const push1 = await relay1.pushEvents(
      "room-a",
      {
        targetId: "t1",
        controlSeq: 2,
        events: [{ eventId: "e1", payload: { type: "item", value: 42 } }],
      },
      env(),
      { principal: principalTarget },
    );
    expect(push1.accepted).toEqual([{ eventId: "e1", eventSeq: 1 }]);
    expect(externalStore.persistedPayloads).toEqual([
      {
        room: { tenantId: "tenant-1", roomId: "room-a" },
        targetId: "t1",
        eventId: "e1",
        eventSeq: 1,
        payload: { type: "item", value: 42 },
      },
    ]);

    // リレーインスタンスを作り直しても（再起動相当）、外部ストアの制御状態・冪等履歴を引き継ぐ。
    const relay2 = new AsyncRelayCore({
      store: externalStore,
      now: clock.now,
      requireTenant: true,
    });
    const snap = await relay2.getControl("room-a", { targetId: "t1" }, env(), {
      principal: principalTarget,
    });
    expect(snap).toEqual({
      controlSeq: 2,
      control: { sendFilter: ALL_FILTER, holderId: "op-1" },
    });

    // IF-006 冪等性と IF-002 重複排除も引き継がれる。
    const dupCtrl = await relay2.changeControl(
      "room-a",
      { operatorId: "op-1", targetId: "t1", sendFilter: { mode: "NONE" } },
      env({ requestId: "ctrl-1" }),
      { principal: principalOp },
    );
    expect(dupCtrl.controlSeq).toBe(2);

    const dupPush = await relay2.pushEvents(
      "room-a",
      {
        targetId: "t1",
        controlSeq: 2,
        events: [{ eventId: "e1", payload: { type: "item", value: 42 } }],
      },
      env(),
      { principal: principalTarget },
    );
    expect(dupPush.accepted).toEqual([{ eventId: "e1", eventSeq: 1 }]);
  });

  it("AsyncRelayCore でも lease 期限切れタイマーと HTTP / SSE サーバー連携が動作する", async () => {
    const store = new SimulatedExternalAsyncStore();
    const relay = new AsyncRelayCore({ store, leaseTtlMs: 50 });
    await relay.createRoom("room-a");

    const server = await startRelayServer(relay);
    servers.push(server);

    const acq = await fetch(`${server.baseUrl}/rooms/room-a/lease`, {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        "X-Schema-Version": "1",
        "X-Request-Id": "req-acq",
      },
      body: JSON.stringify({ operatorId: "op-1", action: "ACQUIRE" }),
    });
    expect(acq.status).toBe(200);
    expect(await acq.json()).toEqual({ holderId: "op-1", controlSeq: 1 });

    // 期限切れ後に別操作者が再取得できる。
    await new Promise<void>((r) => setTimeout(r, 90));

    const acq2 = await fetch(`${server.baseUrl}/rooms/room-a/lease`, {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        "X-Schema-Version": "1",
        "X-Request-Id": "req-acq-2",
      },
      body: JSON.stringify({ operatorId: "op-2", action: "ACQUIRE" }),
    });
    expect(acq2.status).toBe(200);
    expect(await acq2.json()).toEqual({ holderId: "op-2", controlSeq: 3 });
  });

  it("commitControl の CAS 競合（CONFLICT）時に正確なエラーへマッピングされる", async () => {
    const inner = new InMemoryRelayStore();
    const conflictOnceStore: RelayStorePort = {
      createRoom: (r) => inner.createRoom(r),
      getRoom: (r) => inner.getRoom(r),
      getControlResponse: (p) => inner.getControlResponse(p),
      appendEvents: (i) => inner.appendEvents(i),
      listExpiredLeaseRooms: (n) => inner.listExpiredLeaseRooms(n),
      nextLeaseExpiry: () => inner.nextLeaseExpiry(),
      commitControl: (input) => {
        // 別の並行操作が先に lease を解放したと仮定して競合を模擬する。
        inner.commitControl({
          room: input.room,
          expectedControlSeq: 1,
          expectedHolderId: "op-1",
          nextControlSeq: 2,
          nextControl: { sendFilter: { mode: "NONE" }, holderId: null },
          nextLeaseExpiresAt: null,
          now: input.now,
        });
        return { ok: false, reason: "CONFLICT" };
      },
    };

    const relay = new AsyncRelayCore({ store: conflictOnceStore });
    await relay.createRoom("room-a");
    // 初期 lease を inner に直接設定する（op-1 保持、controlSeq=1）。
    inner.commitControl({
      room: { tenantId: undefined, roomId: "room-a" },
      expectedControlSeq: 0,
      expectedHolderId: null,
      nextControlSeq: 1,
      nextControl: { sendFilter: { mode: "NONE" }, holderId: "op-1" },
      nextLeaseExpiresAt: Date.now() + 30_000,
      now: Date.now(),
    });
    await relay.connect("room-a", { targetId: "t1" }, () => undefined, env());
    await relay.presence("room-a", { targetId: "t1" }, env());

    await expectRelayErrorCode(
      () =>
        relay.changeControl(
          "room-a",
          { operatorId: "op-1", targetId: "t1", sendFilter: ALL_FILTER },
          env(),
        ),
      "LOCK_NOT_HELD",
    );
  });
});
