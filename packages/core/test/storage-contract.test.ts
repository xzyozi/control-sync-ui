import { describe, expect, it } from "vitest";
import { InMemoryStoragePort } from "../src/index";
import {
  STORAGE_PORT_CONTRACT_CASES,
  runStoragePortContractTests,
} from "../src/testing";

describe("StoragePort contract suite (InMemoryStoragePort)", () => {
  for (const testCase of STORAGE_PORT_CONTRACT_CASES) {
    it(testCase.name, async () => {
      await testCase.run(() => new InMemoryStoragePort());
    });
  }

  it("runStoragePortContractTests が全件通過のサマリを返す", async () => {
    const summary = await runStoragePortContractTests(
      () => new InMemoryStoragePort(),
    );
    expect(summary.passed).toBe(STORAGE_PORT_CONTRACT_CASES.length);
  });
});
