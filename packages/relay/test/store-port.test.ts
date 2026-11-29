import { afterEach, describe, expect, it } from "vitest";
import {
  AsyncRelayCore,
  type IncomingRequest,
  InMemoryRelayStore,
  type RelayAuditEvent,
  RelayError,
  type RelayServer,
  type RelayStorePort,
  type RoomKey,
  type ServerResponseLike,
  createRelayHandler,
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

async function waitUntil(
  predicate: () => Promise<boolean> | boolean,
  timeoutMs = 2000,
): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (await predicate()) {
      return;
    }
    await new Promise<void>((resolve) => setTimeout(resolve, 15));
  }
  throw new Error(`waitUntil timed out after ${timeoutMs}ms`);
}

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
    expect(received).toEqual([
      { schemaVersion: "1", type: "CONTROL_UPDATED", controlSeq: 1 },
      { schemaVersion: "1", type: "CONTROL_UPDATED", controlSeq: 2 },
      {
        schemaVersion: "1",
        type: "EVENTS_APPENDED",
        controlSeq: 2,
        eventSeq: 1,
      },
    ]);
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

    // 期限切れ後に別操作者が再取得できる（高負荷でもフレークしないようポーリングで待機）。
    await waitUntil(async () => {
      const snap = await relay.getControl("room-a", { targetId: "t1" }, env());
      return snap.control.holderId === null;
    });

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
    let injectedConflict = false;
    const conflictOnceStore: RelayStorePort = {
      createRoom: (r) => inner.createRoom(r),
      getRoom: (r) => inner.getRoom(r),
      getControlResponse: (p) => inner.getControlResponse(p),
      appendEvents: (i) => inner.appendEvents(i),
      listExpiredLeaseRooms: (n) => inner.listExpiredLeaseRooms(n),
      nextLeaseExpiry: () => inner.nextLeaseExpiry(),
      commitControl: (input) => {
        if (!injectedConflict) {
          injectedConflict = true;
          // 別の並行操作が先に lease を解放したと仮定して競合を模擬する。
          inner.commitControl({
            room: input.room,
            expectedControlSeq: 1,
            expectedHolderId: "op-1",
            expectedLeaseExpiresAt: input.expectedLeaseExpiresAt,
            nextControlSeq: 2,
            nextControl: { sendFilter: { mode: "NONE" }, holderId: null },
            nextLeaseExpiresAt: null,
            now: input.now,
          });
          return { ok: false, reason: "CONFLICT" };
        }
        return inner.commitControl(input);
      },
    };

    const relay = new AsyncRelayCore({ store: conflictOnceStore });
    await relay.createRoom("room-a");
    // 初期 lease を inner に直接設定する（op-1 保持、controlSeq=1）。
    inner.commitControl({
      room: { tenantId: undefined, roomId: "room-a" },
      expectedControlSeq: 0,
      expectedHolderId: null,
      expectedLeaseExpiresAt: null,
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

  it("lease(RENEW) と tick() の競合でも有効な lease を誤解放しない（expectedLeaseExpiresAt CAS）", async () => {
    const clock = new FakeClock();
    const inner = new InMemoryRelayStore();
    let hookGetRoomOnce = false;
    const raceStore: RelayStorePort = {
      createRoom: (r) => inner.createRoom(r),
      getControlResponse: (p) => inner.getControlResponse(p),
      appendEvents: (i) => inner.appendEvents(i),
      listExpiredLeaseRooms: (n) => inner.listExpiredLeaseRooms(n),
      nextLeaseExpiry: () => inner.nextLeaseExpiry(),
      commitControl: (i) => inner.commitControl(i),
      getRoom: async (r) => {
        const snap = inner.getRoom(r);
        if (hookGetRoomOnce && snap !== undefined) {
          hookGetRoomOnce = false;
          // tick() が期限切れ state を読んだ直後、commitControl の前に RENEW が成功した状態を模擬する。
          inner.commitControl({
            room: r,
            expectedControlSeq: snap.controlSeq,
            expectedHolderId: snap.control.holderId,
            expectedLeaseExpiresAt: snap.leaseExpiresAt,
            nextControlSeq: snap.controlSeq,
            nextControl: snap.control,
            nextLeaseExpiresAt: clock.now() + 30_000,
            now: clock.now(),
          });
        }
        return snap;
      },
    };

    const relay = new AsyncRelayCore({
      store: raceStore,
      now: clock.now,
      leaseTtlMs: 30_000,
    });
    await relay.createRoom("room-a");
    await relay.lease(
      "room-a",
      { operatorId: "op-1", action: "ACQUIRE" },
      env(),
    );

    clock.advance(30_000);
    hookGetRoomOnce = true;
    await relay.tick();

    const snap = await relay.getControl("room-a", { targetId: "t1" }, env());
    expect(snap.control.holderId).toBe("op-1");
    expect(snap.controlSeq).toBe(1);
    expect(await relay.nextExpiry()).toBe(clock.now() + 30_000);
  });

  it("lease(RENEW) と changeControl が競合しても TTL 延長が巻き戻らず再試行で成功する", async () => {
    const clock = new FakeClock();
    const inner = new InMemoryRelayStore();
    let injectRenewOnFirstCommit = true;
    const raceStore: RelayStorePort = {
      createRoom: (r) => inner.createRoom(r),
      getRoom: (r) => inner.getRoom(r),
      getControlResponse: (p) => inner.getControlResponse(p),
      appendEvents: (i) => inner.appendEvents(i),
      listExpiredLeaseRooms: (n) => inner.listExpiredLeaseRooms(n),
      nextLeaseExpiry: () => inner.nextLeaseExpiry(),
      commitControl: (input) => {
        if (injectRenewOnFirstCommit && input.idempotency !== undefined) {
          injectRenewOnFirstCommit = false;
          // changeControl が読んだ後・commit 前に RENEW が走った状態を模擬する。
          inner.commitControl({
            room: input.room,
            expectedControlSeq: 1,
            expectedHolderId: "op-1",
            expectedLeaseExpiresAt: input.expectedLeaseExpiresAt,
            nextControlSeq: 1,
            nextControl: { sendFilter: { mode: "NONE" }, holderId: "op-1" },
            nextLeaseExpiresAt: clock.now() + 30_000,
            now: clock.now(),
          });
        }
        return inner.commitControl(input);
      },
    };

    const relay = new AsyncRelayCore({
      store: raceStore,
      now: clock.now,
      leaseTtlMs: 30_000,
    });
    await relay.createRoom("room-a");
    await relay.connect("room-a", { targetId: "t1" }, () => undefined, env());
    await relay.presence("room-a", { targetId: "t1" }, env());
    await relay.lease(
      "room-a",
      { operatorId: "op-1", action: "ACQUIRE" },
      env(),
    );

    clock.advance(10_000);
    const res = await relay.changeControl(
      "room-a",
      { operatorId: "op-1", targetId: "t1", sendFilter: ALL_FILTER },
      env({ requestId: "req-lost-update" }),
    );
    expect(res.controlSeq).toBe(2);
    // RENEW で延長された期限（clock.now() + 30_000）が保持されている。
    expect(await relay.nextExpiry()).toBe(clock.now() + 30_000);
  });

  it("並行重複 requestId の changeControl は冪等応答を返し、競合中期限切れなら LOCK_NOT_HELD を返す", async () => {
    const clock = new FakeClock();
    const inner = new InMemoryRelayStore();
    let releaseGate!: () => void;
    let waitingCommits = 0;
    const barrierStore: RelayStorePort = {
      createRoom: (r) => inner.createRoom(r),
      getRoom: (r) => inner.getRoom(r),
      getControlResponse: (p) => inner.getControlResponse(p),
      appendEvents: (i) => inner.appendEvents(i),
      listExpiredLeaseRooms: (n) => inner.listExpiredLeaseRooms(n),
      nextLeaseExpiry: () => inner.nextLeaseExpiry(),
      commitControl: async (input) => {
        if (input.idempotency?.requestId === "dup-req" && waitingCommits < 2) {
          waitingCommits += 1;
          if (waitingCommits === 1) {
            await new Promise<void>((resolve) => {
              releaseGate = resolve;
            });
          } else {
            releaseGate();
          }
        }
        return inner.commitControl(input);
      },
    };

    const relay = new AsyncRelayCore({
      store: barrierStore,
      now: clock.now,
      leaseTtlMs: 30_000,
    });
    await relay.createRoom("room-a");
    await relay.connect("room-a", { targetId: "t1" }, () => undefined, env());
    await relay.presence("room-a", { targetId: "t1" }, env());
    await relay.lease(
      "room-a",
      { operatorId: "op-1", action: "ACQUIRE" },
      env(),
    );

    const [r1, r2] = await Promise.all([
      relay.changeControl(
        "room-a",
        { operatorId: "op-1", targetId: "t1", sendFilter: ALL_FILTER },
        env({ requestId: "dup-req" }),
      ),
      relay.changeControl(
        "room-a",
        { operatorId: "op-1", targetId: "t1", sendFilter: ALL_FILTER },
        env({ requestId: "dup-req" }),
      ),
    ]);
    expect(r1.controlSeq).toBe(2);
    expect(r2.controlSeq).toBe(2);

    // 競合中に lease が期限切れしていた場合は STALE_CONTROL_SEQ ではなく LOCK_NOT_HELD を返す。
    const inner2 = new InMemoryRelayStore();
    let expireDuringCommit = true;
    const expireRaceStore: RelayStorePort = {
      createRoom: (r) => inner2.createRoom(r),
      getRoom: (r) => inner2.getRoom(r),
      getControlResponse: (p) => inner2.getControlResponse(p),
      appendEvents: (i) => inner2.appendEvents(i),
      listExpiredLeaseRooms: (n) => inner2.listExpiredLeaseRooms(n),
      nextLeaseExpiry: () => inner2.nextLeaseExpiry(),
      commitControl: (input) => {
        if (expireDuringCommit && input.idempotency !== undefined) {
          expireDuringCommit = false;
          clock.advance(30_000);
          return { ok: false, reason: "CONFLICT" };
        }
        return inner2.commitControl(input);
      },
    };
    const relay2 = new AsyncRelayCore({
      store: expireRaceStore,
      now: clock.now,
      leaseTtlMs: 30_000,
    });
    await relay2.createRoom("room-a");
    await relay2.connect("room-a", { targetId: "t1" }, () => undefined, env());
    await relay2.presence("room-a", { targetId: "t1" }, env());
    await relay2.lease(
      "room-a",
      { operatorId: "op-1", action: "ACQUIRE" },
      env(),
    );
    await expectRelayErrorCode(
      () =>
        relay2.changeControl(
          "room-a",
          { operatorId: "op-1", targetId: "t1", sendFilter: ALL_FILTER },
          env({ requestId: "req-expired" }),
        ),
      "LOCK_NOT_HELD",
    );
  });

  it("AsyncRelayCore.lease の CAS 再試行・pushEvents の STALE_CONTROL_SEQ・onAudit が動作する", async () => {
    const clock = new FakeClock();
    const inner = new InMemoryRelayStore();
    const audits: RelayAuditEvent[] = [];
    let expireBeforeAcquireCommit = true;
    const store: RelayStorePort = {
      createRoom: (r) => inner.createRoom(r),
      getRoom: (r) => inner.getRoom(r),
      getControlResponse: (p) => inner.getControlResponse(p),
      appendEvents: (i) => inner.appendEvents(i),
      listExpiredLeaseRooms: (n) => inner.listExpiredLeaseRooms(n),
      nextLeaseExpiry: () => inner.nextLeaseExpiry(),
      commitControl: (input) => {
        if (
          expireBeforeAcquireCommit &&
          input.nextControl.holderId === "op-2"
        ) {
          expireBeforeAcquireCommit = false;
          clock.advance(30_000);
          return { ok: false, reason: "CONFLICT" };
        }
        return inner.commitControl(input);
      },
    };

    const relay = new AsyncRelayCore({
      store,
      now: clock.now,
      leaseTtlMs: 30_000,
      onAudit: (ev) => audits.push(ev),
    });
    await relay.createRoom("room-a");
    await relay.lease(
      "room-a",
      { operatorId: "op-1", action: "ACQUIRE" },
      env(),
    );
    // 競合で期限切れが起きても CAS 再試行で op-2 が ACQUIRE を完了できる（controlSeq: 1 -> 2(解放) -> 3(取得)）。
    // テストでは op-1 の期限切れ時刻ちょうどまで進めた直後に op-2 が呼ばれる前提にするため、先に 30_000ms の境界にいない初回呼び出しで CONFLICT させる。
    // ただし初回 prepareRoom の時点で期限未到来なので op-2 は一旦 LOCK_HELD_BY_OTHER になるのを避けるため、op-1 解放後の並行取得を模擬する。
    await relay.lease(
      "room-a",
      { operatorId: "op-1", action: "RELEASE" },
      env(),
    );
    const acq2 = await relay.lease(
      "room-a",
      { operatorId: "op-2", action: "ACQUIRE" },
      env(),
    );
    expect(acq2).toEqual({ holderId: "op-2", controlSeq: 3 });

    // pushEvents で古い controlSeq を送ると STALE_CONTROL_SEQ(3) になり監査に DENIED が記録される。
    const staleErr = await expectRelayErrorCode(
      () =>
        relay.pushEvents(
          "room-a",
          {
            targetId: "t1",
            controlSeq: 1,
            events: [{ eventId: "e1", payload: { type: "x" } }],
          },
          env({ requestId: "req-stale" }),
        ),
      "STALE_CONTROL_SEQ",
    );
    expect(staleErr.controlSeq).toBe(3);
    expect(audits.at(-1)).toMatchObject({
      operation: "pushEvents",
      requestId: "req-stale",
      outcome: "DENIED",
      errorCode: "STALE_CONTROL_SEQ",
    });
  });

  it("openSseStream の非同期 connect() 中に切断されてもリスナーがリークせず、タイマー障害からも復旧する", async () => {
    const inner = new InMemoryRelayStore();
    const relay = new AsyncRelayCore({ store: inner, leaseTtlMs: 40 });
    await relay.createRoom("room-a");

    let releaseConnect!: () => void;
    const origConnect = relay.connect.bind(relay);
    let blockConnect = true;
    relay.connect = async (...args) => {
      if (blockConnect) {
        blockConnect = false;
        await new Promise<void>((resolve) => {
          releaseConnect = resolve;
        });
      }
      return origConnect(...args);
    };

    let failNextExpiryOnce = true;
    const origNextExpiry = relay.nextExpiry.bind(relay);
    relay.nextExpiry = async () => {
      if (failNextExpiryOnce) {
        failNextExpiryOnce = false;
        throw new Error("transient store outage");
      }
      return origNextExpiry();
    };

    const internalErrors: unknown[] = [];
    const controller = createRelayHandler(relay, {
      expiryRetryDelayMs: 15,
      onInternalError: (e) => internalErrors.push(e),
    });

    const resListeners = new Map<string, ((...args: unknown[]) => void)[]>();
    const res: ServerResponseLike = {
      statusCode: 200,
      writableEnded: false,
      setHeader: () => undefined,
      write: () => true,
      end: () => undefined,
      on: (event, listener) => {
        const list = resListeners.get(event) ?? [];
        list.push(listener);
        resListeners.set(event, list);
        return res;
      },
      removeListener: (event, listener) => {
        const list = resListeners.get(event);
        if (list !== undefined) {
          resListeners.set(
            event,
            list.filter((l) => l !== listener),
          );
        }
        return res;
      },
    };
    const sseReq: IncomingRequest = {
      method: "GET",
      url: "/rooms/room-a/notifications?targetId=t1&schemaVersion=1&requestId=sse-abort",
      headers: {},
      on: () => sseReq,
    };

    controller.handler(sseReq, res);
    await waitUntil(() => typeof releaseConnect === "function");
    // await connect() 中にクライアントが切断する。
    for (const fn of [...(resListeners.get("close") ?? [])]) {
      fn();
    }
    releaseConnect();
    await new Promise<void>((r) => setTimeout(r, 20));

    expect(controller.activeStreamCount()).toBe(0);
    // 接続がリークしていないため、presence があっても TARGET_OFFLINE になる。
    await relay.presence("room-a", { targetId: "t1" }, env());
    await relay.lease(
      "room-a",
      { operatorId: "op-1", action: "ACQUIRE" },
      env(),
    );
    await expectRelayErrorCode(
      () =>
        relay.changeControl(
          "room-a",
          { operatorId: "op-1", targetId: "t1", sendFilter: ALL_FILTER },
          env(),
        ),
      "TARGET_OFFLINE",
    );

    // nextExpiry() が 1 回失敗してもバックオフ後に復旧し、lease 期限切れが自動解放される。
    controller.scheduleLeaseExpiry();
    await waitUntil(async () => {
      const snap = await relay.getControl("room-a", { targetId: "t1" }, env());
      return snap.control.holderId === null;
    });
    expect(internalErrors).toHaveLength(1);
    controller.close();
  });
});
