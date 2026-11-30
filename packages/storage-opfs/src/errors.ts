/** 保存形式の版がサポート対象外。データを変更せず停止する（`storage-indexeddb` と同じ契約）。 */
export class UnsupportedStorageVersionError extends Error {
  readonly foundVersion: string | null;
  readonly expectedVersion: string;
  constructor(foundVersion: string | null, expectedVersion = "1") {
    super(
      `unsupported storageVersion: expected "${expectedVersion}", got ${foundVersion === null ? "null" : `"${foundVersion}"`}`,
    );
    this.name = "UnsupportedStorageVersionError";
    this.foundVersion = foundVersion;
    this.expectedVersion = expectedVersion;
  }
}

/** `events.jsonl` と `delivery.jsonl` の不整合など、永続化データの破損を検出した。 */
export class StorageCorruptionError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "StorageCorruptionError";
  }
}
