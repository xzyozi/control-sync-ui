import {
  DomainStore,
  DuplicateEventError,
  type DomainEventInput,
  type Reducer,
  type StoredEvent,
} from "@xzyozi/csu-core";
import { describe, expect, it, vi } from "vitest";
import {
  createCompressionPayloadCodec,
  identityPayloadCodec,
  OpfsStoragePort,
  type PayloadCodec,
  PayloadCodecMismatchError,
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
  options: {
    dirName?: string;
    now?: () => string;
    payloadCodec?: PayloadCodec;
  } = {},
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

/** 圧縮しにくい（同じ並びが繰り返さない）文字列を作る。base64 の分割変換を確かめるため。 */
function noisyText(length: number): string {
  const chars: string[] = [];
  let seed = 12345;
  for (let i = 0; i < length; i++) {
    // Park–Miller の線形合同法（積が 2^53 未満に収まる）。
    seed = (seed * 48271) % 2147483647;
    chars.push(String.fromCharCode(0x21 + (seed % 94)));
  }
  return chars.join("");
}

async function writeSample(port: OpfsStoragePort): Promise<void> {
  await port.append(makeEvent("e1", "room-a", "add", 1));
  await port.append({
    eventId: "e2",
    roomId: "room-a",
    payload: { type: "memo", text: "設定を変更しました😀", nested: { list: [1, 2] } },
    createdAt: "2026-01-01T00:00:01.000Z",
  });
  await port.append(makeEvent("e3", "room-b", "add", 3));
  await port.markSent("e1", 7);
}

function existingDir(root: FakeDirectory): FakeDirectory {
  const dir = new FakeDirectory();
  root.directories.set("csu-sync", dir);
  return dir;
}

describe("PayloadCodec", () => {
  const now = () => "2026-01-01T00:00:00.000Z";

  it("既定（identity）は、従来と同一の形式で保存する", async () => {
    const byDefault = new FakeDirectory();
    const byIdentity = new FakeDirectory();
    await writeSample(await openPort(byDefault, { now }));
    await writeSample(
      await openPort(byIdentity, { now, payloadCodec: identityPayloadCodec }),
    );

    const dir = dataDir(byDefault);
    expect(dir.file("meta.json").text).toBe('{"storageVersion":"1"}\n');
    const firstLine = dir.file("events.jsonl").text.split("\n")[0];
    expect(firstLine).toBe(
      JSON.stringify({
        localSeq: 1,
        eventId: "e1",
        roomId: "room-a",
        payload: { type: "add", amount: 1 },
        createdAt: "2026-01-01T00:00:00.000Z",
      }),
    );
    for (const name of ["meta.json", "events.jsonl", "delivery.jsonl"]) {
      expect(dataDir(byIdentity).file(name).text).toBe(dir.file(name).text);
    }
  });

  it("gzip で保存したデータを開き直すと、readAll と readPending が保存前と一致する", async () => {
    const root = new FakeDirectory();
    const plainRoot = new FakeDirectory();
    const codec = createCompressionPayloadCodec();
    const port = await openPort(root, { now, payloadCodec: codec });
    const plain = await openPort(plainRoot, { now });
    await writeSample(port);
    await writeSample(plain);

    const reopened = await openPort(root, {
      now,
      payloadCodec: createCompressionPayloadCodec("gzip"),
    });
    for (const roomId of ["room-a", "room-b"]) {
      expect(await reopened.readAll(roomId)).toEqual(await plain.readAll(roomId));
      expect(await reopened.readAll(roomId)).toEqual(await port.readAll(roomId));
      expect(await reopened.readPending(roomId)).toEqual(
        await plain.readPending(roomId),
      );
    }
    expect((await reopened.append(makeEvent("e4"))).localSeq).toBe(4);
    await expect(reopened.append(makeEvent("e1"))).rejects.toBeInstanceOf(
      DuplicateEventError,
    );
  });

  it("gzip では、events.jsonl に payload の平文を含まず、meta.json にコーデック名を書く", async () => {
    const root = new FakeDirectory();
    const codec = createCompressionPayloadCodec();
    expect(codec.name).toBe("gzip+base64");
    const port = await openPort(root, { payloadCodec: codec });
    await port.append({
      eventId: "e1",
      roomId: "room-a",
      payload: { type: "memo", text: "plain-text-marker" },
      createdAt: "2026-01-01T00:00:00.000Z",
    });

    const dir = dataDir(root);
    expect(JSON.parse(dir.file("meta.json").text)).toEqual({
      storageVersion: "1",
      payloadCodec: "gzip+base64",
    });
    const text = dir.file("events.jsonl").text;
    expect(text).not.toContain("plain-text-marker");
    expect(text).not.toContain("memo");
    const record = JSON.parse(text.trimEnd()) as Record<string, unknown>;
    expect(Object.keys(record)).toEqual([
      "localSeq",
      "eventId",
      "roomId",
      "payloadEncoded",
      "createdAt",
    ]);
    expect(typeof record.payloadEncoded).toBe("string");
  });

  it("deflate でも、保存して開き直したデータを読み戻せる", async () => {
    const root = new FakeDirectory();
    const codec = createCompressionPayloadCodec("deflate");
    expect(codec.name).toBe("deflate+base64");
    await writeSample(await openPort(root, { now, payloadCodec: codec }));
    expect(JSON.parse(dataDir(root).file("meta.json").text)).toEqual({
      storageVersion: "1",
      payloadCodec: "deflate+base64",
    });

    const reopened = await openPort(root, {
      now,
      payloadCodec: createCompressionPayloadCodec("deflate"),
    });
    const events = await reopened.readAll("room-a");
    expect(events.map((e) => e.payload)).toEqual([
      { type: "add", amount: 1 },
      { type: "memo", text: "設定を変更しました😀", nested: { list: [1, 2] } },
    ]);
    expect((await reopened.readPending("room-a")).map((e) => e.eventId)).toEqual([
      "e2",
    ]);
  });

  it("圧縮後のバイト列が大きい payload も、往復できる", async () => {
    const codec = createCompressionPayloadCodec();
    const json = JSON.stringify({ type: "blob", text: noisyText(200_000) });
    const encoded = await codec.encode(json);
    expect(encoded.length).toBeGreaterThan(0x8000);
    expect(await codec.decode(encoded)).toBe(json);
  });

  it("payloadCodec の無い既存のデータ（従来の形式）は、identity で読める", async () => {
    const root = new FakeDirectory();
    const dir = existingDir(root);
    const meta = '{"storageVersion":"1"}\n';
    const line = `${JSON.stringify({
      localSeq: 1,
      eventId: "e1",
      roomId: "room-a",
      payload: { type: "add", amount: 2 },
      createdAt: "2026-01-01T00:00:00.000Z",
    })}\n`;
    dir.put("meta.json", meta);
    dir.put("events.jsonl", line);

    const port = await openPort(root);
    expect((await port.readAll("room-a")).map((e) => e.payload)).toEqual([
      { type: "add", amount: 2 },
    ]);
    expect(dir.file("meta.json").text).toBe(meta);
    expect(dir.file("events.jsonl").text).toBe(line);
  });

  it("保存済みのコーデックと指定が異なる場合は、PayloadCodecMismatchError でデータを変更せず停止する", async () => {
    const plainRoot = new FakeDirectory();
    await writeSample(await openPort(plainRoot, { now }));
    const plainDir = dataDir(plainRoot);
    const before = ["meta.json", "events.jsonl", "delivery.jsonl"].map(
      (name) => plainDir.file(name).text,
    );

    const error = await openPort(plainRoot, {
      payloadCodec: createCompressionPayloadCodec(),
    }).catch((e: unknown) => e);
    expect(error).toBeInstanceOf(PayloadCodecMismatchError);
    expect(error).toMatchObject({
      storedCodec: "identity",
      expectedCodec: "gzip+base64",
    });
    expect(
      ["meta.json", "events.jsonl", "delivery.jsonl"].map(
        (name) => plainDir.file(name).text,
      ),
    ).toEqual(before);

    const gzipRoot = new FakeDirectory();
    await writeSample(
      await openPort(gzipRoot, { now, payloadCodec: createCompressionPayloadCodec() }),
    );
    const gzipEvents = dataDir(gzipRoot).file("events.jsonl").text;
    await expect(openPort(gzipRoot)).rejects.toBeInstanceOf(
      PayloadCodecMismatchError,
    );
    await expect(
      openPort(gzipRoot, {
        payloadCodec: createCompressionPayloadCodec("deflate"),
      }),
    ).rejects.toBeInstanceOf(PayloadCodecMismatchError);
    expect(dataDir(gzipRoot).file("events.jsonl").text).toBe(gzipEvents);
  });

  it("payloadEncoded が復号できない、または無い場合は、破損として停止する", async () => {
    const codec = createCompressionPayloadCodec();
    const meta = '{"storageVersion":"1","payloadCodec":"gzip+base64"}\n';
    const recordWith = (fields: Record<string, unknown>) =>
      `${JSON.stringify({
        localSeq: 1,
        eventId: "e1",
        roomId: "room-a",
        ...fields,
        createdAt: "2026-01-01T00:00:00.000Z",
      })}\n`;
    const cases = [
      // base64 として読めない。
      recordWith({ payloadEncoded: "@@not base64@@" }),
      // 復号できるが、JSON ではない。
      recordWith({ payloadEncoded: await codec.encode("{not json") }),
      // 復号した JSON に type が無い。
      recordWith({ payloadEncoded: await codec.encode('{"amount":1}') }),
      // payloadEncoded が無い（従来の形式の行）。
      recordWith({ payload: { type: "add" } }),
    ];
    for (const line of cases) {
      const root = new FakeDirectory();
      const dir = existingDir(root);
      dir.put("meta.json", meta);
      dir.put("events.jsonl", line);
      await expect(
        openPort(root, { payloadCodec: codec }),
      ).rejects.toBeInstanceOf(StorageCorruptionError);
      expect(dir.file("events.jsonl").text).toBe(line);
    }
  });

  it("従来の実装（identity）で圧縮形式の行を読むと、payload が無いので破損として停止する", async () => {
    const root = new FakeDirectory();
    await writeSample(
      await openPort(root, { now, payloadCodec: createCompressionPayloadCodec() }),
    );
    // meta.json の payloadCodec を知らない旧実装を、meta.json から項目を除いて再現する。
    dataDir(root).put("meta.json", '{"storageVersion":"1"}\n');
    await expect(openPort(root)).rejects.toBeInstanceOf(StorageCorruptionError);
  });

  it("CompressionStream が無い環境では、コーデックの生成時にエラーになる", () => {
    vi.stubGlobal("CompressionStream", undefined);
    try {
      expect(() => createCompressionPayloadCodec()).toThrow("not available");
    } finally {
      vi.unstubAllGlobals();
    }
  });
});
