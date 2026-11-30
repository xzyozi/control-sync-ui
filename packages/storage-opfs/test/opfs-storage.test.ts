import {
  DomainStore,
  DuplicateEventError,
  type DomainEventInput,
  type Reducer,
  type StoredEvent,
} from "@csu/core";
import { describe, expect, it } from "vitest";
import {
  OpfsStoragePort,
  StorageCorruptionError,
  UnsupportedStorageVersionError,
} from "../src/index";
import { FakeDirectory } from "./fake-opfs";

function makeEvent(
  eventId: string,
  roomId = "room-a",
  type = "add",
  amount = 1,
): DomainEventInput {
  return {
    eventId,
    roomId,
    payload: { type, amount },
    createdAt: "2026-01-01T00:00:00.000Z",
  };
}

const sumReducer: Reducer<number> = (state, event: StoredEvent) => {
  const amount = event.payload.amount;
  return state + (typeof amount === "number" ? amount : 0);
};

function openPort(
  root: FakeDirectory,
  options: { dirName?: string; now?: () => string } = {},
): Promise<OpfsStoragePort> {
  return OpfsStoragePort.open({ directory: root, ...options });
}

function dataDir(root: FakeDirectory, dirName = "csu-sync"): FakeDirectory {
  const dir = root.directories.get(dirName);
  if (dir === undefined) {
    throw new Error("data directory was not created");
  }
  return dir;
}

describe("OpfsStoragePort", () => {
  it("localSeq は、追記のたびに 1 から増える", async () => {
    const port = await openPort(new FakeDirectory());
    const first = await port.append(makeEvent("e1", "room-a"));
    const second = await port.append(makeEvent("e2", "room-b"));
    expect([first.localSeq, second.localSeq]).toEqual([1, 2]);
  });

  it("Room が混在していても、各 Room の読み出しは localSeq の順になる", async () => {
    const port = await openPort(new FakeDirectory());
    await port.append(makeEvent("a1", "room-a"));
    await port.append(makeEvent("b1", "room-b"));
    await port.append(makeEvent("a2", "room-a"));
    const roomA = await port.readAll("room-a");
    expect(roomA.map((e) => e.eventId)).toEqual(["a1", "a2"]);
    expect(roomA.map((e) => e.localSeq)).toEqual([1, 3]);
    const pendingB = await port.readPending("room-b");
    expect(pendingB.map((e) => e.eventId)).toEqual(["b1"]);
  });

  it("同じ eventId の追記は DuplicateEventError で拒否され、何も保存されない", async () => {
    const root = new FakeDirectory();
    const port = await openPort(root);
    await port.append(makeEvent("e1", "room-a"));
    const before = dataDir(root).file("events.jsonl").text;
    await expect(port.append(makeEvent("e1", "room-b"))).rejects.toBeInstanceOf(
      DuplicateEventError,
    );
    expect(dataDir(root).file("events.jsonl").text).toBe(before);
    expect(await port.readAll("room-b")).toHaveLength(0);
  });

  it("markSent は冪等で、PENDING に戻らない。未知の eventId はエラーになる", async () => {
    const times = ["t1", "t2"];
    const port = await openPort(new FakeDirectory(), {
      now: () => times.shift() ?? "t-end",
    });
    await port.append(makeEvent("e1"));
    await port.markSent("e1", 10);
    await port.markSent("e1", 11);
    expect(await port.readPending("room-a")).toHaveLength(0);
    expect(await port.readAll("room-a")).toHaveLength(1);
    await expect(port.markSent("unknown", 1)).rejects.toThrow("unknown event");
  });

  it("2 回目の markSent は、delivery.jsonl に追記しない（最初の eventSeq を保つ）", async () => {
    const root = new FakeDirectory();
    const port = await openPort(root, { now: () => "2026-01-01T00:00:00.000Z" });
    await port.append(makeEvent("e1"));
    await port.markSent("e1", 10);
    await port.markSent("e1", 11);
    const lines = dataDir(root).file("delivery.jsonl").text.trimEnd().split("\n");
    expect(lines.map((l) => JSON.parse(l))).toEqual([
      { eventId: "e1", eventSeq: 10, updatedAt: "2026-01-01T00:00:00.000Z" },
    ]);
  });

  it("開き直しても、イベント・送信状態・localSeq の続きが保たれる", async () => {
    const root = new FakeDirectory();
    const first = await openPort(root);
    await first.append(makeEvent("e1"));
    await first.append(makeEvent("e2"));
    await first.markSent("e1", 5);

    const reopened = await openPort(root);
    expect((await reopened.readAll("room-a")).map((e) => e.eventId)).toEqual([
      "e1",
      "e2",
    ]);
    expect((await reopened.readPending("room-a")).map((e) => e.eventId)).toEqual([
      "e2",
    ]);
    const next = await reopened.append(makeEvent("e3"));
    expect(next.localSeq).toBe(3);
  });

  it("日本語などの多バイト文字を含むイベントを、追記を重ねても正しく読み戻せる", async () => {
    const root = new FakeDirectory();
    const port = await openPort(root);
    await port.append({
      eventId: "e1",
      roomId: "room-a",
      payload: { type: "memo", text: "設定を変更しました" },
      createdAt: "2026-01-01T00:00:00.000Z",
    });
    await port.append({
      eventId: "e2",
      roomId: "room-a",
      payload: { type: "memo", text: "絵文字😀とかな" },
      createdAt: "2026-01-01T00:00:00.000Z",
    });
    const reopened = await openPort(root);
    const events = await reopened.readAll("room-a");
    expect(events.map((e) => e.payload.text)).toEqual([
      "設定を変更しました",
      "絵文字😀とかな",
    ]);
  });

  it("同時に追記しても、localSeq は重複せず、すべて保存される", async () => {
    const root = new FakeDirectory();
    const port = await openPort(root);
    const stored = await Promise.all(
      Array.from({ length: 10 }, (_, i) => port.append(makeEvent(`e${i}`))),
    );
    expect(stored.map((e) => e.localSeq)).toEqual([1, 2, 3, 4, 5, 6, 7, 8, 9, 10]);
    const reopened = await openPort(root);
    expect(await reopened.readAll("room-a")).toHaveLength(10);
  });

  it("書き込みの確定に失敗した追記は、何も保存されず、次の追記は同じ localSeq を使える", async () => {
    const root = new FakeDirectory();
    const port = await openPort(root);
    await port.append(makeEvent("e1"));
    dataDir(root).file("events.jsonl").failNextClose = new Error("disk full");

    await expect(port.append(makeEvent("e2"))).rejects.toThrow("disk full");
    expect(await port.readAll("room-a")).toHaveLength(1);
    expect(await port.readPending("room-a")).toHaveLength(1);

    const retried = await port.append(makeEvent("e2"));
    expect(retried.localSeq).toBe(2);
    const reopened = await openPort(root);
    expect((await reopened.readAll("room-a")).map((e) => e.eventId)).toEqual([
      "e1",
      "e2",
    ]);
  });

  it("書き込みの確定に失敗した markSent は、PENDING のまま残る", async () => {
    const root = new FakeDirectory();
    const port = await openPort(root);
    await port.append(makeEvent("e1"));
    dataDir(root).file("delivery.jsonl", true).failNextClose = new Error("io");

    await expect(port.markSent("e1", 3)).rejects.toThrow("io");
    expect(await port.readPending("room-a")).toHaveLength(1);
    expect(await (await openPort(root)).readPending("room-a")).toHaveLength(1);
  });

  it("dirName ごとに、データが分かれる", async () => {
    const root = new FakeDirectory();
    const a = await openPort(root, { dirName: "app-a" });
    const b = await openPort(root, { dirName: "app-b" });
    await a.append(makeEvent("e1"));
    expect(await b.readAll("room-a")).toHaveLength(0);
  });

  describe("storageVersion と破損の検出", () => {
    it("新規作成時に、meta.json へ storageVersion を書く", async () => {
      const root = new FakeDirectory();
      await openPort(root);
      expect(JSON.parse(dataDir(root).file("meta.json").text)).toEqual({
        storageVersion: "1",
      });
    });

    it('storageVersion が "1" 以外なら、データを変更せず停止する', async () => {
      const root = new FakeDirectory();
      const dir = (await root.getDirectoryHandle("csu-sync", {
        create: true,
      })) as FakeDirectory;
      dir.put("meta.json", '{"storageVersion":"2"}\n');
      dir.put("events.jsonl", "");
      await expect(openPort(root)).rejects.toBeInstanceOf(
        UnsupportedStorageVersionError,
      );
      expect(dir.file("meta.json").text).toBe('{"storageVersion":"2"}\n');
    });

    it("meta.json が無いのにデータがある場合は、破損として停止する", async () => {
      const root = new FakeDirectory();
      const dir = (await root.getDirectoryHandle("csu-sync", {
        create: true,
      })) as FakeDirectory;
      dir.put("events.jsonl", "");
      await expect(openPort(root)).rejects.toBeInstanceOf(StorageCorruptionError);
      expect(() => dir.file("meta.json")).toThrow();
    });

    it("JSON として読めない行は、破損として停止する", async () => {
      const root = new FakeDirectory();
      const port = await openPort(root);
      await port.append(makeEvent("e1"));
      dataDir(root).put("events.jsonl", "{not json}\n");
      await expect(openPort(root)).rejects.toBeInstanceOf(StorageCorruptionError);
    });

    it("末尾が改行で終わらない（途中の行がある）場合は、破損として停止する", async () => {
      const root = new FakeDirectory();
      const port = await openPort(root);
      await port.append(makeEvent("e1"));
      const text = dataDir(root).file("events.jsonl").text;
      dataDir(root).put("events.jsonl", text.slice(0, -1));
      await expect(openPort(root)).rejects.toBeInstanceOf(StorageCorruptionError);
    });

    it("delivery.jsonl が、存在しない eventId を指す場合は、破損として停止する", async () => {
      const root = new FakeDirectory();
      const port = await openPort(root);
      await port.append(makeEvent("e1"));
      dataDir(root).put(
        "delivery.jsonl",
        `${JSON.stringify({ eventId: "ghost", eventSeq: 1, updatedAt: "t" })}\n`,
      );
      await expect(openPort(root)).rejects.toThrow("missing event record");
    });

    it("events.jsonl に同じ eventId が 2 回ある場合は、破損として停止する", async () => {
      const root = new FakeDirectory();
      const port = await openPort(root);
      await port.append(makeEvent("e1"));
      const line = dataDir(root).file("events.jsonl").text;
      const second = line.replace('"localSeq":1', '"localSeq":2');
      dataDir(root).put("events.jsonl", line + second);
      await expect(openPort(root)).rejects.toThrow("duplicate eventId");
    });
  });

  it("OPFS が使えない環境では、open が失敗する", async () => {
    await expect(OpfsStoragePort.open()).rejects.toThrow(
      "OPFS is not available",
    );
  });

  it("DomainStore と組み合わせても、再起動後に同じ状態へ復元できる", async () => {
    const root = new FakeDirectory();
    const port = await openPort(root);
    const store = new DomainStore(port, "room-a", sumReducer, 0);
    await store.apply({ eventId: "e1", payload: { type: "add", amount: 2 } });
    await store.apply({ eventId: "e2", payload: { type: "add", amount: 3 } });
    // 再送（既に追記済み）は、状態を変えずに冪等に扱われる。
    await store.apply({ eventId: "e2", payload: { type: "add", amount: 3 } });
    expect(store.state).toBe(5);

    const reopened = await openPort(root);
    const restored = new DomainStore(reopened, "room-a", sumReducer, 0);
    expect(await restored.restore()).toBe(5);
  });
});
