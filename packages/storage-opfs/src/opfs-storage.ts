import {
  DuplicateEventError,
  type DomainEventInput,
  type EventPayload,
  type StoragePort,
  type StoredEvent,
} from "@xzyozi/csu-core";
import {
  PayloadCodecMismatchError,
  StorageCorruptionError,
  UnsupportedStorageVersionError,
} from "./errors.js";
import type {
  OpfsDirectoryHandleLike,
  OpfsFileHandleLike,
} from "./opfs-types.js";
import {
  IDENTITY_PAYLOAD_CODEC_NAME,
  identityPayloadCodec,
  type PayloadCodec,
} from "./payload-codec.js";

declare const navigator:
  | {
    readonly storage?: {
      getDirectory?: () => Promise<OpfsDirectoryHandleLike>;
    };
  }
  | undefined;

export const DEFAULT_DIR_NAME = "csu-sync";
export const STORAGE_VERSION = "1";

const FILE_META = "meta.json";
const FILE_EVENTS = "events.jsonl";
const FILE_DELIVERY = "delivery.jsonl";

export interface OpfsStorageOptions {
  /** OPFS 内のディレクトリ名（既定 `"csu-sync"`）。`directory` 指定時は、その下に作る。 */
  readonly dirName?: string;
  /** テスト注入用。省略時は `navigator.storage.getDirectory()` を使う。 */
  readonly directory?: OpfsDirectoryHandleLike;
  /** `delivery.jsonl` の `updatedAt` に設定する時刻（UTC ISO 8601）の供給元。 */
  readonly now?: () => string;
  /**
   * `payload` の保存形式（DS §4.2）。省略時は `identityPayloadCodec`（`payload` をそのまま JSON で保存する従来の形式）。
   * 既存のデータを開くときは、`meta.json` の `payloadCodec`（無ければ `"identity"`）と `name` が一致しなければならない。
   */
  readonly payloadCodec?: PayloadCodec;
}

interface LoadedState {
  readonly dir: OpfsDirectoryHandleLike;
  readonly events: StoredEvent[];
  readonly eventIds: Set<string>;
  readonly sent: Set<string>;
  nextSeq: number;
}

function isNotFound(err: unknown): boolean {
  return (
    typeof err === "object" &&
    err !== null &&
    (err as { name?: unknown }).name === "NotFoundError"
  );
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

/** JSON Lines を行ごとに解析する。末尾が改行で終わらない場合は破損とみなす。 */
function parseLines(text: string, fileName: string): unknown[] {
  if (text === "") {
    return [];
  }
  if (!text.endsWith("\n")) {
    throw new StorageCorruptionError(`${fileName} ends with a partial line`);
  }
  const lines = text.slice(0, -1).split("\n");
  return lines.map((line, index) => {
    try {
      return JSON.parse(line) as unknown;
    } catch {
      throw new StorageCorruptionError(
        `${fileName} has an invalid JSON line: ${index + 1}`,
      );
    }
  });
}

function invalidEventRecord(index: number): StorageCorruptionError {
  return new StorageCorruptionError(
    `${FILE_EVENTS} has an invalid record: ${index + 1}`,
  );
}

/**
 * `events.jsonl` の 1 行から `payload` を取り出す。
 * identity 以外のコーデックでは、`payloadEncoded` を `decode` して `JSON.parse` する。失敗は破損として扱う。
 */
async function readPayload(
  record: Record<string, unknown>,
  index: number,
  codec: PayloadCodec | null,
): Promise<unknown> {
  if (codec === null) {
    return record.payload;
  }
  const { payloadEncoded } = record;
  if (typeof payloadEncoded !== "string") {
    throw invalidEventRecord(index);
  }
  let json: string;
  try {
    json = await codec.decode(payloadEncoded);
  } catch {
    throw new StorageCorruptionError(
      `${FILE_EVENTS} has an undecodable payload: ${index + 1}`,
    );
  }
  try {
    return JSON.parse(json) as unknown;
  } catch {
    throw new StorageCorruptionError(
      `${FILE_EVENTS} has an undecodable payload: ${index + 1}`,
    );
  }
}

function toStoredEvent(
  record: Record<string, unknown>,
  payload: unknown,
  index: number,
): StoredEvent {
  const { localSeq, eventId, roomId, createdAt } = record;
  if (
    typeof localSeq !== "number" ||
    !Number.isSafeInteger(localSeq) ||
    typeof eventId !== "string" ||
    typeof roomId !== "string" ||
    !isRecord(payload) ||
    typeof payload.type !== "string" ||
    typeof createdAt !== "string"
  ) {
    throw invalidEventRecord(index);
  }
  return {
    localSeq,
    eventId,
    roomId,
    payload: payload as EventPayload,
    createdAt,
  };
}

function toSentEventId(value: unknown, index: number): string {
  const record: Record<string, unknown> = isRecord(value) ? value : {};
  const { eventId, eventSeq, updatedAt } = record;
  if (
    typeof eventId !== "string" ||
    typeof eventSeq !== "number" ||
    typeof updatedAt !== "string"
  ) {
    throw new StorageCorruptionError(
      `${FILE_DELIVERY} has an invalid record: ${index + 1}`,
    );
  }
  return eventId;
}

/**
 * `StoragePort` の OPFS 実装（DS §5）。
 *
 * - 保存形式: `meta.json`（`storageVersion`、identity 以外のときは `payloadCodec`）、`events.jsonl`（追記専用）、
 *   `delivery.jsonl`（`SENT` への遷移だけを追記。記録のないイベントは `PENDING`）。
 * - identity 以外の `PayloadCodec` では、`events.jsonl` の各行は `payload` の代わりに `payloadEncoded` を持つ。
 * - 追記はファイル 1 つへの 1 回の書き込みで、`close()` が成功したときだけ確定する。
 *   `events` と `delivery`（`PENDING`）を同時に作る原子性（DS §3.1）は、`PENDING` を暗黙にして満たす。
 * - 呼び出し元への成功の通知は、書き込みの確定後に行う（DS §3.1 の 3）。
 * - 1 つの `targetId` につき 1 つのタブだけを前提とする（OP-09）。他タブの書き込みは読み込み済みの状態へ反映しない。
 * - 追記のたびにファイルを書き換える（OPFS のメインスレッドの書き込みの制約）。
 *   ログの肥大化には、スナップショットと圧縮（#6）で対処する。
 */
export class OpfsStoragePort implements StoragePort {
  private readonly dirName: string;
  private readonly injectedDirectory: OpfsDirectoryHandleLike | undefined;
  private readonly now: () => string;
  private readonly payloadCodec: PayloadCodec;

  private state: LoadedState | null = null;
  private queue: Promise<unknown> = Promise.resolve();

  constructor(options: OpfsStorageOptions = {}) {
    this.dirName = options.dirName ?? DEFAULT_DIR_NAME;
    this.injectedDirectory = options.directory;
    this.now = options.now ?? (() => new Date().toISOString());
    this.payloadCodec = options.payloadCodec ?? identityPayloadCodec;
  }

  /** ディレクトリを開き、`meta.json` を検証してデータを読み込んだインスタンスを返す。 */
  static async open(options: OpfsStorageOptions = {}): Promise<OpfsStoragePort> {
    const port = new OpfsStoragePort(options);
    await port.open();
    return port;
  }

  /** ディレクトリを開き、`meta.json` を検証してデータを読み込む。既に開いている場合は何もしない。 */
  open(): Promise<void> {
    return this.exclusive(async () => {
      await this.ensureLoaded();
    });
  }

  append(event: DomainEventInput): Promise<StoredEvent> {
    return this.exclusive(async () => {
      const state = await this.ensureLoaded();
      if (state.eventIds.has(event.eventId)) {
        throw new DuplicateEventError(event.eventId);
      }
      const stored: StoredEvent = {
        localSeq: state.nextSeq,
        eventId: event.eventId,
        roomId: event.roomId,
        payload: event.payload,
        createdAt: event.createdAt,
      };
      const codec = this.encodingCodec();
      const line =
        codec === null
          ? JSON.stringify(stored)
          : JSON.stringify({
            localSeq: stored.localSeq,
            eventId: stored.eventId,
            roomId: stored.roomId,
            payloadEncoded: await codec.encode(JSON.stringify(stored.payload)),
            createdAt: stored.createdAt,
          });
      // 書き込みの確定後にだけ、メモリ上の状態を更新する。
      await this.appendLine(state.dir, FILE_EVENTS, line);
      state.events.push(stored);
      state.eventIds.add(stored.eventId);
      state.nextSeq = stored.localSeq + 1;
      return stored;
    });
  }

  readAll(roomId: string): Promise<readonly StoredEvent[]> {
    return this.exclusive(async () => {
      const state = await this.ensureLoaded();
      return state.events.filter((e) => e.roomId === roomId);
    });
  }

  readPending(roomId: string): Promise<readonly StoredEvent[]> {
    return this.exclusive(async () => {
      const state = await this.ensureLoaded();
      return state.events.filter(
        (e) => e.roomId === roomId && !state.sent.has(e.eventId),
      );
    });
  }

  /** `PENDING` → `SENT` の一方向更新。既に `SENT` の場合は何もしない（冪等）。未知の `eventId` はエラー。 */
  markSent(eventId: string, eventSeq: number): Promise<void> {
    return this.exclusive(async () => {
      const state = await this.ensureLoaded();
      if (!state.eventIds.has(eventId)) {
        throw new Error(`unknown event: ${eventId}`);
      }
      if (state.sent.has(eventId)) {
        return;
      }
      await this.appendLine(
        state.dir,
        FILE_DELIVERY,
        JSON.stringify({ eventId, eventSeq, updatedAt: this.now() }),
      );
      state.sent.add(eventId);
    });
  }

  // ---- 内部 ----

  /** すべての操作を直列化する（読み込み、追記、`markSent` の競合を防ぐ）。 */
  private exclusive<T>(fn: () => Promise<T>): Promise<T> {
    const result = this.queue.then(fn);
    this.queue = result.catch(() => undefined);
    return result;
  }

  /** `payload` を `payloadEncoded` に変換するコーデック。identity（従来の形式）のときは `null`。 */
  private encodingCodec(): PayloadCodec | null {
    return this.payloadCodec.name === IDENTITY_PAYLOAD_CODEC_NAME
      ? null
      : this.payloadCodec;
  }

  private async ensureLoaded(): Promise<LoadedState> {
    if (this.state !== null) {
      return this.state;
    }
    const dir = await this.resolveDirectory();
    await this.verifyMeta(dir);

    const codec = this.encodingCodec();
    const eventsText = (await this.readText(dir, FILE_EVENTS)) ?? "";
    const events: StoredEvent[] = [];
    const eventIds = new Set<string>();
    let lastSeq = 0;
    for (const [index, value] of parseLines(eventsText, FILE_EVENTS).entries()) {
      const record: Record<string, unknown> = isRecord(value) ? value : {};
      const payload = await readPayload(record, index, codec);
      const event = toStoredEvent(record, payload, index);
      if (event.localSeq <= lastSeq) {
        throw new StorageCorruptionError(
          `${FILE_EVENTS} has a non-increasing localSeq: ${index + 1}`,
        );
      }
      if (eventIds.has(event.eventId)) {
        throw new StorageCorruptionError(
          `${FILE_EVENTS} has a duplicate eventId: ${event.eventId}`,
        );
      }
      lastSeq = event.localSeq;
      eventIds.add(event.eventId);
      events.push(event);
    }

    const deliveryText = (await this.readText(dir, FILE_DELIVERY)) ?? "";
    const sent = new Set<string>();
    for (const [index, value] of parseLines(deliveryText, FILE_DELIVERY).entries()) {
      const eventId = toSentEventId(value, index);
      if (!eventIds.has(eventId)) {
        throw new StorageCorruptionError(
          `missing event record for delivery: ${eventId}`,
        );
      }
      if (sent.has(eventId)) {
        throw new StorageCorruptionError(
          `${FILE_DELIVERY} has a duplicate eventId: ${eventId}`,
        );
      }
      sent.add(eventId);
    }

    this.state = { dir, events, eventIds, sent, nextSeq: lastSeq + 1 };
    return this.state;
  }

  private async resolveDirectory(): Promise<OpfsDirectoryHandleLike> {
    if (this.injectedDirectory !== undefined) {
      return this.injectedDirectory.getDirectoryHandle(this.dirName, {
        create: true,
      });
    }
    const getDirectory =
      typeof navigator !== "undefined"
        ? navigator.storage?.getDirectory?.bind(navigator.storage)
        : undefined;
    if (getDirectory === undefined) {
      throw new Error("OPFS is not available in this environment");
    }
    const root = await getDirectory();
    return root.getDirectoryHandle(this.dirName, { create: true });
  }

  /**
   * `meta.json` を検証する。無い場合は、`events.jsonl` と `delivery.jsonl` も無いときだけ新規作成する。
   * 版が `"1"` 以外ならデータを変更せず停止する（DS §4.1）。
   * `payloadCodec`（無ければ `"identity"`）が指定のコーデックと異なる場合も、データを変更せず停止する（DS §4.2）。
   */
  private async verifyMeta(dir: OpfsDirectoryHandleLike): Promise<void> {
    const text = await this.readText(dir, FILE_META);
    if (text === null) {
      const hasData =
        (await this.readText(dir, FILE_EVENTS)) !== null ||
        (await this.readText(dir, FILE_DELIVERY)) !== null;
      if (hasData) {
        throw new StorageCorruptionError("meta.json is missing");
      }
      // identity のときは `payloadCodec` を書かず、従来と同じ形式にする。
      const codecName = this.payloadCodec.name;
      const newMeta =
        codecName === IDENTITY_PAYLOAD_CODEC_NAME
          ? { storageVersion: STORAGE_VERSION }
          : { storageVersion: STORAGE_VERSION, payloadCodec: codecName };
      await this.writeWhole(dir, FILE_META, `${JSON.stringify(newMeta)}\n`);
      return;
    }
    let meta: unknown;
    try {
      meta = JSON.parse(text) as unknown;
    } catch {
      throw new StorageCorruptionError("meta.json is not valid JSON");
    }
    const version: unknown = isRecord(meta) ? meta.storageVersion : undefined;
    if (typeof version !== "string") {
      throw new StorageCorruptionError("meta.storageVersion is missing");
    }
    if (version !== STORAGE_VERSION) {
      throw new UnsupportedStorageVersionError(version, STORAGE_VERSION);
    }
    // `payloadCodec` が無い既存のデータ（従来の形式）は、identity とみなす。
    const storedCodec: unknown = isRecord(meta)
      ? (meta.payloadCodec ?? IDENTITY_PAYLOAD_CODEC_NAME)
      : IDENTITY_PAYLOAD_CODEC_NAME;
    if (typeof storedCodec !== "string") {
      throw new StorageCorruptionError("meta.payloadCodec is not a string");
    }
    if (storedCodec !== this.payloadCodec.name) {
      throw new PayloadCodecMismatchError(storedCodec, this.payloadCodec.name);
    }
  }

  private async readText(
    dir: OpfsDirectoryHandleLike,
    name: string,
  ): Promise<string | null> {
    let handle: OpfsFileHandleLike;
    try {
      handle = await dir.getFileHandle(name);
    } catch (error) {
      if (isNotFound(error)) {
        return null;
      }
      throw error;
    }
    return (await handle.getFile()).text();
  }

  /** 1 行を末尾に追記する。`close()` が成功したときだけ確定し、失敗時は書き込み前の内容のまま残る。 */
  private async appendLine(
    dir: OpfsDirectoryHandleLike,
    name: string,
    line: string,
  ): Promise<void> {
    const handle = await dir.getFileHandle(name, { create: true });
    const file = await handle.getFile();
    const writable = await handle.createWritable({ keepExistingData: true });
    try {
      await writable.seek(file.size);
      await writable.write(`${line}\n`);
      await writable.close();
    } catch (error) {
      await writable.abort?.().catch(() => undefined);
      throw error;
    }
  }

  private async writeWhole(
    dir: OpfsDirectoryHandleLike,
    name: string,
    content: string,
  ): Promise<void> {
    const handle = await dir.getFileHandle(name, { create: true });
    const writable = await handle.createWritable({ keepExistingData: false });
    try {
      await writable.write(content);
      await writable.close();
    } catch (error) {
      await writable.abort?.().catch(() => undefined);
      throw error;
    }
  }
}
