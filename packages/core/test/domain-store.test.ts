import { describe, expect, it } from "vitest";
import { DomainStore, InMemoryStoragePort } from "../src/index";
import type { ApplyInput, StoragePort, StoredEvent } from "../src/index";
import { makeEvent, sumReducer } from "./helpers";

/** 追記が必ず失敗する StoragePort（TC-102 用）。StoragePort を直接実装する。 */
class FailingStoragePort implements StoragePort {
  async append(): Promise<StoredEvent> {
    throw new Error("disk full");
  }

  async readAll(): Promise<readonly StoredEvent[]> {
    return [];
  }

  async readPending(): Promise<readonly StoredEvent[]> {
    return [];
  }

  async markSent(): Promise<void> { }
}

/** apply に渡す入力（roomId は DomainStore が付ける）。 */
function input(eventId: string, amount: number): ApplyInput {
  return {
    eventId,
    payload: { type: "add", amount },
    createdAt: "2026-01-01T00:00:00.000Z",
  };
}

describe("DomainStore", () => {
  it("TC-101: 同じイベント列から同じ状態が得られ、開き直しても復元できる", async () => {
    const storage = new InMemoryStoragePort();
    const live = new DomainStore(storage, "room-a", sumReducer, 0);
    await live.apply(input("e1", 2));
    await live.apply(input("e2", 3));
    expect(live.state).toBe(5);

    // 同じ StoragePort を、新しい DomainStore で開き直して復元する。
    const reopened = new DomainStore(storage, "room-a", sumReducer, 0);
    expect(await reopened.restore()).toBe(5);

    // 復元を繰り返しても、同じ状態になる（決定論性）。
    expect(await reopened.restore()).toBe(5);
  });

  it("TC-102: 追記に失敗した場合、状態は更新されない", async () => {
    const store = new DomainStore(
      new FailingStoragePort(),
      "room-a",
      sumReducer,
      10,
    );
    await expect(store.apply(input("e1", 5))).rejects.toThrow("disk full");
    expect(store.state).toBe(10);
  });

  it("TC-121: 同じ eventId の再追記は、追記済みとして扱い、状態を更新せずに現在の状態を返す", async () => {
    const storage = new InMemoryStoragePort();
    const store = new DomainStore(storage, "room-a", sumReducer, 0);
    await store.apply(input("e1", 4));

    // エラーにならず、状態は二重に加算されない。
    expect(await store.apply(input("e1", 4))).toBe(4);
    expect(store.state).toBe(4);
    expect(await storage.readAll("room-a")).toHaveLength(1);
  });

  it("別の Room のイベントは、復元に含まれない", async () => {
    const storage = new InMemoryStoragePort();
    await storage.append(makeEvent("e1", "room-a", "add", 1));
    await storage.append(makeEvent("e2", "room-b", "add", 100));
    const store = new DomainStore(storage, "room-a", sumReducer, 0);
    expect(await store.restore()).toBe(1);
  });

  it("TC-122: createdAt を省略した場合は、追記時の時刻（注入した now）が使われる", async () => {
    const storage = new InMemoryStoragePort();
    const store = new DomainStore(
      storage,
      "room-a",
      sumReducer,
      0,
      () => "2026-12-31T23:59:59.000Z",
    );
    await store.apply({ eventId: "e1", payload: { type: "add", amount: 1 } });

    const [saved] = await storage.readAll("room-a");
    expect(saved?.createdAt).toBe("2026-12-31T23:59:59.000Z");
  });

  it("TC-122: createdAt を指定した場合は、その値が使われる", async () => {
    const storage = new InMemoryStoragePort();
    const store = new DomainStore(storage, "room-a", sumReducer, 0);
    await store.apply({
      eventId: "e1",
      payload: { type: "add", amount: 1 },
      createdAt: "2026-01-02T03:04:05.000Z",
    });

    const [saved] = await storage.readAll("room-a");
    expect(saved?.createdAt).toBe("2026-01-02T03:04:05.000Z");
  });
});

/** 状態をオブジェクトで持つ Reducer（参照の同一性を確かめるため）。 */
interface Total {
  readonly total: number;
}
const totalReducer = (state: Total, event: StoredEvent): Total => {
  const amount = event.payload.amount;
  return { total: state.total + (typeof amount === "number" ? amount : 0) };
};

describe("DomainStore の購読（subscribe / getSnapshot）", () => {
  it("TC-126: 状態が変わったときだけ通知し、変わらない限り getSnapshot は同じ参照を返す", async () => {
    const storage = new InMemoryStoragePort();
    const store = new DomainStore(storage, "room-a", totalReducer, { total: 0 });
    let calls = 0;
    store.subscribe(() => {
      calls += 1;
    });

    const initial = store.getSnapshot();
    expect(store.getSnapshot()).toBe(initial);
    expect(store.getSnapshot()).toBe(store.state);

    await store.apply(input("e1", 2));
    expect(calls).toBe(1);
    const afterApply = store.getSnapshot();
    expect(afterApply).not.toBe(initial);
    expect(afterApply).toEqual({ total: 2 });
    expect(store.getSnapshot()).toBe(afterApply);

    // 二重追記（状態は変わらない）では通知しない。
    await store.apply(input("e1", 2));
    expect(calls).toBe(1);
    expect(store.getSnapshot()).toBe(afterApply);
  });

  it("TC-126: 追記に失敗した場合は通知しない", async () => {
    const store = new DomainStore(
      new FailingStoragePort(),
      "room-a",
      sumReducer,
      10,
    );
    let calls = 0;
    store.subscribe(() => {
      calls += 1;
    });
    await expect(store.apply(input("e1", 5))).rejects.toThrow("disk full");
    expect(calls).toBe(0);
  });

  it("TC-126: restore は、状態が変わった場合だけ通知する", async () => {
    const storage = new InMemoryStoragePort();
    await storage.append(makeEvent("e1", "room-a", "add", 3));
    const store = new DomainStore(storage, "room-a", sumReducer, 0);
    let calls = 0;
    store.subscribe(() => {
      calls += 1;
    });

    await store.restore();
    expect(calls).toBe(1);
    expect(store.getSnapshot()).toBe(3);

    // 同じイベント列からの復元（同じ値）では通知しない。
    await store.restore();
    expect(calls).toBe(1);
  });

  it("TC-126: 解除した通知先は呼ばれず、解除を2回呼んでもよい", async () => {
    const store = new DomainStore(
      new InMemoryStoragePort(),
      "room-a",
      sumReducer,
      0,
    );
    let first = 0;
    let second = 0;
    const unsubscribe = store.subscribe(() => {
      first += 1;
    });
    store.subscribe(() => {
      second += 1;
    });

    unsubscribe();
    unsubscribe();
    await store.apply(input("e1", 1));
    expect(first).toBe(0);
    expect(second).toBe(1);
  });

  it("TC-126: 通知先が例外を投げても、状態は更新され、他の通知先へ通知し、例外は onListenerError に渡る", async () => {
    const errors: unknown[] = [];
    const store = new DomainStore(
      new InMemoryStoragePort(),
      "room-a",
      sumReducer,
      0,
      () => "2026-01-01T00:00:00.000Z",
      (error) => errors.push(error),
    );
    const failure = new Error("listener failed");
    let after = 0;
    store.subscribe(() => {
      throw failure;
    });
    store.subscribe(() => {
      after += 1;
    });

    expect(await store.apply(input("e1", 4))).toBe(4);
    expect(store.state).toBe(4);
    expect(after).toBe(1);
    expect(errors).toEqual([failure]);
  });

  it("TC-126: onListenerError を省略した場合、通知先の例外は apply に伝わらない", async () => {
    const store = new DomainStore(
      new InMemoryStoragePort(),
      "room-a",
      sumReducer,
      0,
    );
    store.subscribe(() => {
      throw new Error("listener failed");
    });
    expect(await store.apply(input("e1", 4))).toBe(4);
  });

  it("TC-126: 通知中に解除された通知先は呼ばれず、通知中に追加された通知先は次の変更から呼ばれる", async () => {
    const store = new DomainStore(
      new InMemoryStoragePort(),
      "room-a",
      sumReducer,
      0,
    );
    const calls: string[] = [];
    let unsubscribeB: () => void = () => { };
    store.subscribe(() => {
      calls.push("a");
      unsubscribeB();
      store.subscribe(() => {
        calls.push("c");
      });
    });
    unsubscribeB = store.subscribe(() => {
      calls.push("b");
    });

    await store.apply(input("e1", 1));
    expect(calls).toEqual(["a"]);

    calls.length = 0;
    await store.apply(input("e2", 1));
    // a は再び c を追加する。今回追加した c は、今回は呼ばれない。
    expect(calls).toEqual(["a", "c"]);
  });

  it("TC-126: subscribe と getSnapshot は、メソッドを取り出して呼んでも動く", async () => {
    const store = new DomainStore(
      new InMemoryStoragePort(),
      "room-a",
      sumReducer,
      0,
    );
    const { subscribe, getSnapshot } = store;
    let calls = 0;
    const unsubscribe = subscribe(() => {
      calls += 1;
    });

    await store.apply(input("e1", 5));
    expect(getSnapshot()).toBe(5);
    expect(calls).toBe(1);
    unsubscribe();
  });
});
