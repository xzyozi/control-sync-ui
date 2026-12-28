---
title: "サブモジュール統合手順書（親プロジェクトへの組み込みと初期化）"
document_type: "operation_procedure"
document_role: "procedure"
ssot_scope: "operation"
status: "approved"
version: "1.5"
created_at: "2026-11-28"
updated_at: "2026-12-29"
author: "xzyozi"
owner: "xzyozi"
purpose: "親プロジェクトが control-sync-ui を GitHub Packages または Git サブモジュールとして取り込み、初期化および Port 差し替えを行う手順を定義するため"
related_documents:
  - "ドキュメントガバナンス（相対パス: ../README.md）"
  - "最小要件定義書（相対パス: ../features/CSU-REQ-001_最小要件定義書.md）"
  - "CSU-BD-001 基本設計書（相対パス: ../design/CSU-BD-001_基本設計書.md）"
  - "CSU-ENV-001 環境・開発基盤仕様書（相対パス: ../setup/CSU-ENV-001_環境・開発基盤仕様書.md）"
  - "ADR-008 サブモジュールとしての消費方式（相対パス: ../adr/ADR-008_サブモジュールとしての消費方式.md）"
  - "ADR-009 GitHub Packages（npm レジストリ）による配布方式への移行（相対パス: ../adr/ADR-009_GitHubPackages配布への移行.md）"
---

# サブモジュール統合手順書

**親プロジェクトへの Git サブモジュール組み込み・ビルド・初期化・Port 差し替え手順**

> **注（v0.3.0 以降 / [ADR-009](../adr/ADR-009_GitHubPackages配布への移行.md)）**: 標準の配布方式は **GitHub Packages（`@xzyozi/csu-*`）** へ移行しています。`@xzyozi:registry=https://npm.pkg.github.com` を設定したうえで `npm install @xzyozi/csu-core ...` で取り込めます（GitHub Packages は読み取りにも `read:packages` 認証が必要です）。本書の手順は Git サブモジュール併用時（および `Port` 差し替え・初期化コード例）の参照として利用してください。

---

## 1. 目的・対象範囲

- **目的**: 親プロジェクト（Vite・Webpack・esbuild 等のバンドラ環境、および Node.js サーバー環境）が、`control-sync-ui` を Git サブモジュールとして取り込み、`dist/` 成果物を安定して消費できるようにする。
- **対象**: サブモジュールの追加、ビルド、親プロジェクトの `package.json` 設定（npm workspaces 併用 / `file:` 依存）、初期化、`StoragePort` / `TransportPort` の差し替え。
- **前提**: Node.js 20.x 以上（[CSU-ENV-001](../setup/CSU-ENV-001_環境・開発基盤仕様書.md) §4.1）、[ADR-008](../adr/ADR-008_サブモジュールとしての消費方式.md)（案 A: 親がサブモジュール内でビルドし `dist/` を参照）。

### 1.1 適用判定チェックリスト（#57 / #52）

導入前に次を確認してください：

- [ ] **ブラウザ側に状態の正本を持つ**（オフライン追記・ローカル復元が必要）
- [ ] **外部操作者による動的な送信制御（`lease` 排他ロック / `sendFilter`）が必要**
- [ ] サーバー側 DB が正本の管理画面・CRUD アプリである場合、または複数端末の確定済みイベントを双方向 Pull / Rebase して共同編集したい場合は、本ライブラリの適用対象外です（[#52](https://github.com/xzyozi/control-sync-ui/issues/52) の検討経緯を参照）。

---

## 2. サブモジュールの追加とビルド

親プロジェクトのルート（例として `libs/control-sync-ui` に配置する場合）で以下を実行します。

```bash
git submodule add <repository-url> libs/control-sync-ui
git -C libs/control-sync-ui checkout v0.1.0   # リリース済みタグに固定する場合
git submodule update --init --recursive

# サブモジュール内でロックファイル固定インストールとビルドを実行する
npm --prefix libs/control-sync-ui ci
npm --prefix libs/control-sync-ui run build
```

親プロジェクトの CI でも、ソースチェックアウト後に同じ手順（`submodules: true` → `npm --prefix libs/control-sync-ui ci` → `npm --prefix libs/control-sync-ui run build`）を親のビルド／テストの前に実行してください。

---

## 3. 親プロジェクトからの参照方法

環境に応じて、次のいずれかの方法で参照します（どちらも動作します）。

### 方法 A: npm workspaces 併用（推奨）

親プロジェクト側で npm workspaces を利用している場合、親のルート `package.json` にサブモジュールの `packages/*` を加えます。

```json
{
  "name": "parent-app",
  "private": true,
  "type": "module",
  "workspaces": [
    "apps/*",
    "libs/control-sync-ui/packages/*"
  ],
  "dependencies": {
    "@csu/core": "*",
    "@csu/storage-indexeddb": "*",
    "@csu/transport-http": "*"
  }
}
```

### 方法 B: `file:` 依存（workspaces 未使用の親プロジェクト）

親プロジェクトが workspaces を使わない単一パッケージの場合は、`file:` で各パッケージのディレクトリを直接指定します。サブモジュール内の `@csu/core` への内部依存も `file:../core` で定義されているため、公開レジストリへの問い合わせは発生しません。

```json
{
  "name": "parent-app",
  "private": true,
  "type": "module",
  "dependencies": {
    "@csu/core": "file:libs/control-sync-ui/packages/core",
    "@csu/storage-indexeddb": "file:libs/control-sync-ui/packages/storage-indexeddb",
    "@csu/transport-http": "file:libs/control-sync-ui/packages/transport-http",
    "@csu/relay": "file:libs/control-sync-ui/packages/relay"
  }
}
```

参照設定後、親プロジェクト側で `npm install` を実行してください（`dist/` は `.gitignore` 対象のため、親プロジェクトでも上記の `npm --prefix libs/control-sync-ui run build` が済んでいる必要があります）。

---

## 4. 親プロジェクトでの初期化例

### 4.1 対象端末（ブラウザ）側

```ts
import {
  ControlStore,
  DomainStore,
  SyncEngine,
  type Reducer,
  type StoredEvent,
} from "@csu/core";
import { IndexedDbStoragePort } from "@csu/storage-indexeddb";
import { HttpTransport } from "@csu/transport-http";

interface AppState {
  readonly count: number;
}

const reducer: Reducer<AppState> = (state, event: StoredEvent) => {
  const delta = typeof event.payload.delta === "number" ? event.payload.delta : 0;
  return { count: state.count + delta };
};

export async function startSyncClient(params: {
  baseUrl: string;
  roomId: string;
  targetId: string;
}) {
  const storage = await IndexedDbStoragePort.open({ dbName: "parent-sync" });
  const domainStore = new DomainStore(storage, params.roomId, reducer, {
    count: 0,
  });
  await domainStore.restore();

  const controlStore = new ControlStore();
  const transport = new HttpTransport({
    baseUrl: params.baseUrl,
    schemaVersion: "1",
    // 外部公開時は authToken: () => getAccessToken() 等で Bearer / SSE token を注入する（#8）
  });

  let seq = 0;
  const engine = new SyncEngine({
    roomId: params.roomId,
    targetId: params.targetId,
    storage,
    controlStore,
    transport,
    scheduler: {
      setTimeout: (cb, ms) => {
        const id = window.setTimeout(cb, ms);
        return () => window.clearTimeout(id);
      },
      setInterval: (cb, ms) => {
        const id = window.setInterval(cb, ms);
        return () => window.clearInterval(id);
      },
    },
    newRequestId: () => `req-${++seq}-${crypto.randomUUID()}`,
  });

  engine.connect();
  return { domainStore, controlStore, engine, storage };
}
```

### 4.2 サーバー側（単体検証や組み込みリレーを使う場合）

インメモリ完結でよい場合は `RelayCore`、外部 DB（SQLite / PostgreSQL）や別プロセスのデータ基盤（例: `db-foundation-`）と連携して永続ストアを切り替えたい場合は `AsyncRelayCore` と `RelayStorePort` を使用します。

```ts
import {
  AsyncRelayCore,
  InMemoryRelayStore,
  RelayCore,
  type RelayStorePort,
  startRelayServer,
} from "@csu/relay";

// A. インメモリ同期版（単体検証向け）
const syncRelay = new RelayCore({ schemaVersion: "1" });
syncRelay.createRoom("room-1");

// B. ストア差し替え可能な非同期版（外部 DB / DAO ブリッジ接続向け）
// 前提:
// 1. presence と SSE connections はプロセス内メモリ保持のため単一リレープロセス運用を前提とする。
// 2. RelayStorePort.commitControl（expectedControlSeq / expectedHolderId / expectedLeaseExpiresAt 検査）
//    および appendEvents はストア側で原子的に実行すること。
const customStore: RelayStorePort = new InMemoryRelayStore(); // 任意の非同期ストアに差し替え可能
const relay = new AsyncRelayCore({
  store: customStore,
  schemaVersion: "1",
  // 外部公開時はテナント分離・不変条件検証フックを追加する（#8）
  requireTenant: true,
  // 不変条件フックは同期関数で書く（Promise を返すと 422 INVARIANT_VIOLATION で拒否される）
  onValidatePushEvents: ({ events }) => {
    // 例: payload 構造の不変条件をチェック
    if (events.some((e) => typeof e.payload.type !== "string")) {
      return { valid: false, message: "payload.type is required" };
    }
  },
});
await relay.createRoom("room-1", { tenantId: "tenant-1" });
const server = await startRelayServer(relay, {
  port: 4173,
  // requireTenant: true の場合、HTTP 経由では authenticate が返す principal の
  // tenantId が必須（未設定だと全リクエストが 403 FORBIDDEN になる）。
  authenticate: async ({ token }) => {
    const claims = await verifyToken(token); // 自前の検証処理に置き換える
    return claims === null
      ? null
      : { subject: claims.sub, tenantId: claims.tenantId };
  },
});
```

### 4.3 UI フレームワークとの接続（React の例）

`@csu/core` は React 等に依存しないため、フレームワーク固有のラッパーは提供しません。`DomainStore` と `ControlStore` の `subscribe` と `getSnapshot`（[CSU-DD-001](../design/CSU-DD-001_詳細設計書.md) F-001、F-002）は、React の `useSyncExternalStore` にそのまま渡せます。次のフックは、親プロジェクト側に書きます。

```tsx
import { useSyncExternalStore } from "react";
import type { ControlState, ControlStore, DomainStore } from "@csu/core";

/** Domain Store の状態。apply / restore で状態の参照が変わったときだけ再描画する。 */
export function useDomainState<S>(store: DomainStore<S>): S {
  return useSyncExternalStore(store.subscribe, store.getSnapshot);
}

/** Control Store の制御状態（sendFilter、holderId）。 */
export function useControlState(store: ControlStore): ControlState {
  return useSyncExternalStore(store.subscribe, store.getSnapshot);
}

/** controlSeq だけが変わった場合も再描画したいときは、数値をスナップショットにする。 */
export function useControlSeq(store: ControlStore): number {
  return useSyncExternalStore(store.subscribe, () => store.getControlSeq());
}
```

- `subscribe` と `getSnapshot` は `this` を束縛しているので、`store.subscribe` のように取り出して渡せます。
- Reducer は、状態を変更せずに新しいオブジェクトを返してください。同じ参照を変更して返すと、通知されず、再描画されません。
- 通知先（React が登録する関数）の例外は、`apply` や `applyControl` に伝わりません。記録したい場合は、`new DomainStore(storage, roomId, reducer, initial, undefined, (error) => console.error(error))`、`new ControlStore((error) => console.error(error))` のように `onListenerError` を渡します。
- `SyncEngine` の接続状態（`SyncState`）には `subscribe` がありません。表示に使う場合は、`onStateChange` から通知する小さな仕組みを親側に書き、スナップショットには `engine.state`（文字列）を使います。

```ts
const listeners = new Set<() => void>();
const engine = new SyncEngine({
  // ...4.1 と同じ設定...
  onStateChange: () => {
    for (const listener of [...listeners]) listener();
  },
});
const subscribeSyncState = (listener: () => void) => {
  listeners.add(listener);
  return () => {
    listeners.delete(listener);
  };
};
// React: useSyncExternalStore(subscribeSyncState, () => engine.state)
```

---

## 5. `StoragePort` と `TransportPort` の差し替え方

`@csu/core` はブラウザ API や通信実装に依存せず、インターフェースのみを定義しています。テストや独自基盤への組み込み時は、各ポートを実装して `DomainStore` / `SyncEngine` に注入します。

- **`StoragePort` の差し替え**:
  - テストやメモリ完結環境では `@csu/core` 同梱の `InMemoryStoragePort` を利用できます。
  - 独自ストレージ（SQLite・OPFS 等）を使う場合は `StoragePort`（`append`・`readAll`・`readPending`・`markSent`）を実装して `new DomainStore(customStorage, ...)` と `new SyncEngine({ storage: customStorage, ... })` に渡します。
- **`TransportPort` の差し替え**:
  - WebSocket・独自の認証付き HTTP クライアント・モック通信を使う場合は `TransportPort`（`fetchControl`・`pushEvents`・`sendPresence`・`connect`）を実装して `new SyncEngine({ transport: customTransport, ... })` に渡します。

---

## 6. 版の更新と互換性確認

- 版の方針の正本は [CSU-ENV-001](../setup/CSU-ENV-001_環境・開発基盤仕様書.md) §4.3 です。
- サブモジュールを更新する際は、`vX.Y.Z` タグを切り替えたうえで `npm --prefix libs/control-sync-ui ci && npm --prefix libs/control-sync-ui run build` を再実行してください。
- `schemaVersion`（通信契約）および `storageVersion`（IndexedDB 保存形式）は v0.1 で `"1"` 固定です。破壊的変更やバージョン更新時はリリースノートの移行手順を確認してください。

---

## 7. 改訂履歴 (Change Log)

| 版数    | 改訂日     | 変更者 | 変更内容・変更理由 (Why)                                                                                                                                                         |
| :------ | :--------- | :----- | :------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Rev.1.0 | 2026-11-28 | xzyozi | ADR-008（`accepted`）に基づき新規作成。                                                                                                                                          |
| Rev.1.1 | 2026-11-28 | xzyozi | §2 にタグ固定例、§6 に版の更新・互換性確認（CSU-ENV-001 §4.3）を追加。                                                                                                           |
| Rev.1.2 | 2026-11-28 | xzyozi | §4.1・§4.2 に #8（`authToken`、`requireTenant`、`onValidatePushEvents`、`authenticate`）の組み込み例を追記。                                                                     |
| Rev.1.3 | 2026-11-29 | xzyozi | §4.2 に `AsyncRelayCore` と `RelayStorePort` による外部ストア切り替え例を追記。                                                                                                  |
| Rev.1.4 | 2026-11-30 | xzyozi | #10 対応として §4.3 に、React の `useSyncExternalStore` で `DomainStore`・`ControlStore` の購読 API を使う例と、`SyncEngine` の接続状態を `onStateChange` から購読する例を追加。 |
| Rev.1.5 | 2026-12-29 | xzyozi | #57 および PR #58（ADR-009）追従。冒頭に GitHub Packages（`@xzyozi/csu-*`）標準配布の案内を追記し、§1.1 に適用判定チェックリスト（向く用途／向かない用途）を追加。 |
