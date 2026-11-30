import { describe, expect, it } from "vitest";
import {
  ControlStore,
  DomainStore,
  INITIAL_CONTROL,
  InMemoryStoragePort,
} from "../src/index";
import type { ControlState } from "../src/index";
import { makeEvent, sumReducer } from "./helpers";

const ALL: ControlState = { sendFilter: { mode: "ALL" }, holderId: "op-1" };
const TYPES: ControlState = {
  sendFilter: { mode: "TYPES", types: ["add"] },
  holderId: "op-1",
};

describe("ControlStore", () => {
  it("初期状態は何も送らず（NONE）、controlSeq は 0", () => {
    const store = new ControlStore();
    expect(store.getControl()).toEqual(INITIAL_CONTROL);
    expect(store.getControlSeq()).toBe(0);
  });

  it("TC-116: 新しい controlSeq を反映し、小さい値は反映しない", () => {
    const store = new ControlStore();
    expect(store.applyControl(3, ALL)).toBe(true);
    expect(store.getControlSeq()).toBe(3);
    expect(store.getControl()).toEqual(ALL);

    // 保持している値より小さい値（古い応答）は、反映されない。
    expect(store.applyControl(2, TYPES)).toBe(false);
    expect(store.getControlSeq()).toBe(3);
    expect(store.getControl()).toEqual(ALL);

    // 同じ値は反映される（同じ状態の再取得）。
    expect(store.applyControl(3, TYPES)).toBe(true);
    expect(store.getControl()).toEqual(TYPES);
  });

  it("TC-116: 制御状態を反映しても、Domain Store の状態は変化しない", async () => {
    const domain = new DomainStore(
      new InMemoryStoragePort(),
      "room-a",
      sumReducer,
      0,
    );
    await domain.apply(makeEvent("e1", "room-a", "add", 7));

    const control = new ControlStore();
    control.applyControl(1, ALL);
    control.applyControl(2, TYPES);

    expect(domain.state).toBe(7);
  });

  it("TC-123: controlSeq が NaN、負の値、小数、無限大の場合は RangeError で、状態は変わらない", () => {
    const store = new ControlStore();
    store.applyControl(2, ALL);

    for (const invalid of [Number.NaN, -1, 1.5, Number.POSITIVE_INFINITY]) {
      expect(() => store.applyControl(invalid, TYPES)).toThrow(RangeError);
    }
    expect(store.getControlSeq()).toBe(2);
    expect(store.getControl()).toEqual(ALL);

    // NaN を拒否するので、その後も古い応答は反映されない。
    expect(store.applyControl(1, TYPES)).toBe(false);
  });
});

describe("ControlStore の購読（subscribe / getSnapshot）", () => {
  it("TC-127: 制御状態または controlSeq が変わったときだけ通知し、変わらない限り getSnapshot は同じ参照を返す", () => {
    const store = new ControlStore();
    let calls = 0;
    store.subscribe(() => {
      calls += 1;
    });
    expect(store.getSnapshot()).toBe(INITIAL_CONTROL);
    expect(store.getSnapshot()).toBe(store.getControl());

    expect(store.applyControl(3, ALL)).toBe(true);
    expect(calls).toBe(1);
    expect(store.getSnapshot()).toBe(ALL);
    expect(store.getSnapshot()).toBe(store.getSnapshot());

    // 古い controlSeq（反映しない）では通知しない。
    expect(store.applyControl(2, TYPES)).toBe(false);
    expect(calls).toBe(1);
    expect(store.getSnapshot()).toBe(ALL);

    // 同じ controlSeq と同じ制御状態（変化なし）では通知しない。
    expect(store.applyControl(3, ALL)).toBe(true);
    expect(calls).toBe(1);

    // 同じ controlSeq で制御状態が変わった場合は通知する。
    expect(store.applyControl(3, TYPES)).toBe(true);
    expect(calls).toBe(2);
    expect(store.getSnapshot()).toBe(TYPES);

    // 制御状態が同じでも、controlSeq が変わった場合は通知する。
    expect(store.applyControl(4, TYPES)).toBe(true);
    expect(calls).toBe(3);
    expect(store.getSnapshot()).toBe(TYPES);
  });

  it("TC-127: 不正な controlSeq（RangeError）では通知しない", () => {
    const store = new ControlStore();
    let calls = 0;
    store.subscribe(() => {
      calls += 1;
    });
    expect(() => store.applyControl(Number.NaN, ALL)).toThrow(RangeError);
    expect(calls).toBe(0);
  });

  it("TC-127: 解除した通知先は呼ばれず、解除を2回呼んでもよい", () => {
    const store = new ControlStore();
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
    store.applyControl(1, ALL);
    expect(first).toBe(0);
    expect(second).toBe(1);
  });

  it("TC-127: 通知先が例外を投げても、状態は更新され、他の通知先へ通知し、例外は onListenerError に渡る", () => {
    const errors: unknown[] = [];
    const store = new ControlStore((error) => errors.push(error));
    const failure = new Error("listener failed");
    let after = 0;
    store.subscribe(() => {
      throw failure;
    });
    store.subscribe(() => {
      after += 1;
    });

    expect(store.applyControl(1, ALL)).toBe(true);
    expect(store.getControlSeq()).toBe(1);
    expect(store.getControl()).toBe(ALL);
    expect(after).toBe(1);
    expect(errors).toEqual([failure]);
  });

  it("TC-127: onListenerError を省略した場合や、onListenerError が例外を投げた場合も、applyControl に伝わらない", () => {
    const silent = new ControlStore();
    silent.subscribe(() => {
      throw new Error("listener failed");
    });
    expect(silent.applyControl(1, ALL)).toBe(true);

    const throwing = new ControlStore(() => {
      throw new Error("handler failed");
    });
    let after = 0;
    throwing.subscribe(() => {
      throw new Error("listener failed");
    });
    throwing.subscribe(() => {
      after += 1;
    });
    expect(throwing.applyControl(1, ALL)).toBe(true);
    expect(after).toBe(1);
  });

  it("TC-127: 通知中に解除された通知先は呼ばれず、通知中に追加された通知先は今回は呼ばれない", () => {
    const store = new ControlStore();
    const calls: string[] = [];
    let unsubscribeB: () => void = () => { };
    const unsubscribeA = store.subscribe(() => {
      calls.push("a");
      unsubscribeB();
      unsubscribeA();
      store.subscribe(() => {
        calls.push("c");
      });
    });
    unsubscribeB = store.subscribe(() => {
      calls.push("b");
    });

    store.applyControl(1, ALL);
    expect(calls).toEqual(["a"]);

    calls.length = 0;
    store.applyControl(2, ALL);
    expect(calls).toEqual(["c"]);
  });

  it("TC-127: subscribe と getSnapshot は、メソッドを取り出して呼んでも動く", () => {
    const store = new ControlStore();
    const { subscribe, getSnapshot } = store;
    let calls = 0;
    const unsubscribe = subscribe(() => {
      calls += 1;
    });

    store.applyControl(1, TYPES);
    expect(getSnapshot()).toBe(TYPES);
    expect(calls).toBe(1);
    unsubscribe();
  });
});
