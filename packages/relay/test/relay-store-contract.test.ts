import { describe, expect, it } from "vitest";
import { InMemoryRelayStore } from "../src/index";
import {
  RELAY_STORE_CONTRACT_CASES,
  runRelayStoreContractTests,
} from "../src/testing";

function createAsyncWrappedStore() {
  const inner = new InMemoryRelayStore();
  return {
    createRoom: async (room: Parameters<InMemoryRelayStore["createRoom"]>[0]) => {
      await Promise.resolve();
      inner.createRoom(room);
    },
    getRoom: async (room: Parameters<InMemoryRelayStore["getRoom"]>[0]) => {
      await Promise.resolve();
      return inner.getRoom(room);
    },
    getControlResponse: async (
      params: Parameters<InMemoryRelayStore["getControlResponse"]>[0],
    ) => {
      await Promise.resolve();
      return inner.getControlResponse(params);
    },
    commitControl: async (
      input: Parameters<InMemoryRelayStore["commitControl"]>[0],
    ) => {
      await Promise.resolve();
      return inner.commitControl(input);
    },
    appendEvents: async (
      input: Parameters<InMemoryRelayStore["appendEvents"]>[0],
    ) => {
      await Promise.resolve();
      return inner.appendEvents(input);
    },
    listExpiredLeaseRooms: async (now: number) => {
      await Promise.resolve();
      return inner.listExpiredLeaseRooms(now);
    },
    nextLeaseExpiry: async () => {
      await Promise.resolve();
      return inner.nextLeaseExpiry();
    },
  };
}

describe("RelayStorePort contract suite (InMemoryRelayStore)", () => {
  for (const testCase of RELAY_STORE_CONTRACT_CASES) {
    it(testCase.name, async () => {
      await testCase.run(() => new InMemoryRelayStore());
    });
  }

  it("runRelayStoreContractTests が非同期ラッパー実装でも全件通過する", async () => {
    const summary = await runRelayStoreContractTests(createAsyncWrappedStore);
    expect(summary.passed).toBe(RELAY_STORE_CONTRACT_CASES.length);
  });
});
