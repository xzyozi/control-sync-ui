import { DuplicateEventError } from "./errors.js";
import type { StoragePort } from "./ports.js";
import type { DomainEventInput } from "./types.js";

/** 同期・非同期のどちらのストア生成関数も受け入れる型。 */
export type StoragePortFactory = () => StoragePort | Promise<StoragePort>;

export interface StoragePortContractCase {
  readonly name: string;
  readonly run: (createStorage: StoragePortFactory) => Promise<void>;
}

export interface ContractTestSummary {
  readonly passed: number;
  readonly names: readonly string[];
}

function assertCondition(condition: boolean, message: string): void {
  if (!condition) {
    throw new Error(`StoragePort contract violation: ${message}`);
  }
}

function assertEqualArray<T>(
  actual: readonly T[],
  expected: readonly T[],
  label: string,
): void {
  const same =
    actual.length === expected.length &&
    actual.every((value, idx) => value === expected[idx]);
  if (!same) {
    throw new Error(
      `StoragePort contract violation: ${label} expected ${JSON.stringify(expected)}, got ${JSON.stringify(actual)}`,
    );
  }
}

function makeContractEvent(
  eventId: string,
  roomId: string,
  type = "contract",
): DomainEventInput {
  return {
    eventId,
    roomId,
    payload: { type },
    createdAt: "2026-12-29T00:00:00.000Z",
  };
}

/**
 * `StoragePort` の実装が満たすべき契約テストケース一覧（#53）。
 * テストフレームワーク非依存のため、Vitest / Jest / `node:test` 等からそのまま登録できる。
 */
export const STORAGE_PORT_CONTRACT_CASES: readonly StoragePortContractCase[] = [
  {
    name: "localSeq は追記ごとに 1 から単調増加する",
    run: async (createStorage) => {
      const storage = await createStorage();
      const first = await storage.append(makeContractEvent("e1", "room-a"));
      const second = await storage.append(makeContractEvent("e2", "room-b"));
      assertEqualArray([first.localSeq, second.localSeq], [1, 2], "localSeq");
    },
  },
  {
    name: "同一 eventId の追記は DuplicateEventError で拒否される（Room をまたいでも）",
    run: async (createStorage) => {
      const storage = await createStorage();
      await storage.append(makeContractEvent("e1", "room-a"));
      let caught: unknown;
      try {
        await storage.append(makeContractEvent("e1", "room-b"));
      } catch (err) {
        caught = err;
      }
      assertCondition(
        caught instanceof DuplicateEventError,
        `expected DuplicateEventError, got ${String(caught)}`,
      );
    },
  },
  {
    name: "append 直後は readPending と readAll の両方に含まれる",
    run: async (createStorage) => {
      const storage = await createStorage();
      await storage.append(makeContractEvent("e1", "room-a"));
      const pending = await storage.readPending("room-a");
      const all = await storage.readAll("room-a");
      assertEqualArray(
        pending.map((e) => e.eventId),
        ["e1"],
        "pending eventIds",
      );
      assertEqualArray(
        all.map((e) => e.eventId),
        ["e1"],
        "all eventIds",
      );
    },
  },
  {
    name: "markSent は冪等で、一度 SENT になったイベントは PENDING に戻らない",
    run: async (createStorage) => {
      const storage = await createStorage();
      await storage.append(makeContractEvent("e1", "room-a"));
      await storage.markSent("e1", 10);
      await storage.markSent("e1", 11);
      const pending = await storage.readPending("room-a");
      const all = await storage.readAll("room-a");
      assertCondition(
        pending.length === 0,
        `expected 0 pending events, got ${pending.length}`,
      );
      assertCondition(
        all.length === 1,
        `expected 1 stored event, got ${all.length}`,
      );
    },
  },
  {
    name: "複数 Room が混在しても各 Room の読み出しは localSeq 昇順になる",
    run: async (createStorage) => {
      const storage = await createStorage();
      await storage.append(makeContractEvent("a1", "room-a"));
      await storage.append(makeContractEvent("b1", "room-b"));
      await storage.append(makeContractEvent("a2", "room-a"));
      await storage.append(makeContractEvent("b2", "room-b"));

      const roomA = await storage.readAll("room-a");
      assertEqualArray(
        roomA.map((e) => e.eventId),
        ["a1", "a2"],
        "room-a eventIds",
      );
      assertEqualArray(
        roomA.map((e) => e.localSeq),
        [1, 3],
        "room-a localSeq",
      );

      const pendingB = await storage.readPending("room-b");
      assertEqualArray(
        pendingB.map((e) => e.eventId),
        ["b1", "b2"],
        "room-b pending eventIds",
      );
    },
  },
  {
    name: "未知の eventId に対する markSent はエラーになる",
    run: async (createStorage) => {
      const storage = await createStorage();
      let threw = false;
      try {
        await storage.markSent("unknown-event-id", 1);
      } catch {
        threw = true;
      }
      assertCondition(threw, "expected markSent on unknown eventId to throw");
    },
  },
];

/**
 * `STORAGE_PORT_CONTRACT_CASES` をすべて実行し、違反があればまとめて例外を投げる。
 */
export async function runStoragePortContractTests(
  createStorage: StoragePortFactory,
): Promise<ContractTestSummary> {
  const failures: string[] = [];
  const names: string[] = [];
  for (const testCase of STORAGE_PORT_CONTRACT_CASES) {
    names.push(testCase.name);
    try {
      await testCase.run(createStorage);
    } catch (err) {
      const detail = err instanceof Error ? err.message : String(err);
      failures.push(`- ${testCase.name}: ${detail}`);
    }
  }
  if (failures.length > 0) {
    throw new Error(
      `StoragePort contract tests failed (${failures.length}/${STORAGE_PORT_CONTRACT_CASES.length}):\n${failures.join("\n")}`,
    );
  }
  return { passed: names.length, names };
}
