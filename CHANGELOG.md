# リリースノート

`control-sync-ui` の Git タグごとの変更内容です。版の付け方と破壊的変更の扱いは [環境・開発基盤仕様書 §4.3](docs/setup/CSU-ENV-001_環境・開発基盤仕様書.md) を正本とします。ワークスペース内の `@csu/*` 各パッケージは、タグと同じ `version` に揃えています。

## [v0.2.0] - 2026-11-29

外部公開向けの認証・認可（[#8](https://github.com/xzyozi/control-sync-ui/issues/8)）、テナント分離、サーバー側不変条件検証と、リレーの永続ストアを差し替える `RelayStorePort` を追加しました。`authenticate` を指定しない場合、リレーは v0.1 と同じ認証なしで動作します。

### 追加

- **認証・認可（#8, PR #38）**
  - `@csu/relay`: `startRelayServer` / `createRelayHandler` に `authenticate` フックを追加しました。HTTP は `Authorization: Bearer <token>`、SSE は `token` クエリまたは Cookie から主体（`RelayPrincipal`）を解決します。
  - `@csu/relay`: `RelayOptions` に `requireTenant`（`tenantId` 単位の Room 物理分離）、`authorize`（任意の認可判定）、`onAudit`（監査イベント）を追加しました。`RelayPrincipal` の `allowedRoomIds` / `targetIds` / `operatorIds` で Room へのアクセスとアクターのなりすましを制限します。
  - `@csu/relay`: `createRoom(roomId, { tenantId })` でテナントを指定できます。
  - `@csu/transport-http`: `HttpTransportOptions` に `authToken`（トークン供給関数）と `withCredentials` を追加しました。
- **不変条件検証（#8, PR #38）**: `onValidatePushEvents` / `onValidateChangeControl` / `onValidateLease` フックを追加しました。違反時は状態を変更せず `INVARIANT_VIOLATION`（422）で拒否します。
- **エラーコード**: `UNAUTHORIZED`（401）、`FORBIDDEN`（403）、`INVARIANT_VIOLATION`（422）を追加しました（[IF仕様書 §2.2、§3](docs/design/CSU-IF-001_IF仕様書.md)）。
- **`@csu/core`**: `SyncEngine` は上記 3 コードを受けると停止します。`StopReason` に同じ 3 値を追加しました。
- **永続ストアの差し替え（PR #39）**: `@csu/relay` に `RelayStorePort`、`InMemoryRelayStore`、`AsyncRelayCore` を追加しました。外部 DB や DAO ブリッジへ切り替えられます。
  - 前提: presence と SSE 接続はプロセス内メモリに保持するため、単一リレープロセスでの運用に限ります。`commitControl` と `appendEvents` はストア側で原子的に実行する必要があります。
- **依存方向の検査（OP-12, PR #40）**: `npm run check:deps` を追加し、CI（`ci-typescript.yml`）で必須にしました。パッケージ間の依存方向、宣言済み依存の整合、`@csu/core`・`@csu/relay` の Zero-Dependency / `node:*` 非依存を検査します。
- **テスト（PR #38〜#40）**: #8 の 4 パッケージ結合 E2E と Chromium のブラウザ E2E、`RelayStorePort` の回帰テストを追加しました。

### 変更

- HTTP / SSE の応答に `Cache-Control: no-store` と `X-Content-Type-Options: nosniff` を付けます。
- `startRelayServer` の第 1 引数の型を `RelayCore` から `RelayHandlerTarget` に広げました。`RelayCore` と `AsyncRelayCore` のどちらも渡せます。
- 要件定義書・基本設計書・IF仕様書・詳細設計書・環境仕様書・テスト報告書・サブモジュール統合手順書を、上記の変更に合わせて更新しました。

### 修正（PR #39 のレビュー指摘）

- `commitControl` での lease 期限の CAS 検証、並行リクエスト時の冪等性、SSE 切断時の後始末、lease タイマーの復旧を修正しました。

### 互換性・移行

- 通信契約の `schemaVersion` と IndexedDB 保存形式の `storageVersion` は、どちらも `"1"` のままです。
- `@csu/core` の型 `ServerErrorCode` と `StopReason` に値が増えました。これらを網羅的な `switch` で扱っている親プロジェクトは、`UNAUTHORIZED`、`FORBIDDEN`、`INVARIANT_VIOLATION` の分岐を追加してください。
- 外部へ公開する場合は、[サブモジュール統合手順書 §4](docs/how-to/submodule_integration.md) に従い、クライアントへ `authToken`、リレーへ `authenticate`・`requireTenant`・不変条件フックを設定してください。トークンの発行・検証と署名鍵は親プロジェクト側で管理します。

サブモジュールの更新手順:

```bash
cd <サブモジュールのパス>
git fetch --tags
git checkout v0.2.0
npm ci
npm run build
```

## [v0.1.0] - 2026-11-28

v0.1 MVP の初回リリースです。ブラウザ側に状態の正本を持ち、外部PCの制御状態に応じてイベント送信を制御する同期基盤の最小核を実装しました。

### 追加

- **`@csu/core`**: Domain Store、Control Store、Reactive Outbox、Sync Engine と、`StoragePort` / `TransportPort` の契約を実装しました。ブラウザ API と外部依存はありません（PR #18、#21、#28）。
- **`@csu/relay`**: 検証・参照用リレーを実装しました。Room 単位の分離、`controlSeq` の発行、lease と presence の判定、HTTP / SSE サーバー層（IF-001〜IF-006）を含みます（PR #19、#29）。
- **`@csu/transport-http`**: `fetch` / `EventSource` による `TransportPort` 実装 `HttpTransport` を追加しました（PR #23、#28）。
- **`@csu/storage-indexeddb`**: `StoragePort` の IndexedDB 実装を追加しました。原子的な追記と `storageVersion` の検証を行います（PR #30）。
- **`@csu/demo`**: 対象端末と外部PCの 2 画面デモ、4 パッケージ結合テスト、Chromium E2E を追加しました（PR #31）。
- **サブモジュールとしての消費**: [ADR-008](docs/adr/ADR-008_サブモジュールとしての消費方式.md) を確定し、各パッケージの `exports`、[サブモジュール統合手順書](docs/how-to/submodule_integration.md)、統合テストを整備しました（PR #22、#27、#33）。
- **開発基盤**: npm ワークスペース、Biome、Vitest、`package-lock.json` を整備しました（PR #18、#32）。
- **ドキュメント**: 要件定義書、基本設計書、IF仕様書、詳細設計書、データ構造仕様書、環境・開発基盤仕様書、版の方針、テスト計画・結果報告書（TC-001〜TC-307 の実績と CI 証跡）を追加しました（PR #12〜#17、#34、#35）。

### 既知の制約

- 認証・認可は行いません。信頼できるネットワークでの単体検証だけを想定しています（v0.2.0 で #8 として対応）。
- 1 つの `targetId` につき 1 つのタブだけを前提とします（要件定義書 OP-09）。
- 次の項目は対象外です: 複数操作者の競合ポリシー（[#2](https://github.com/xzyozi/control-sync-ui/issues/2)）、タブ閉鎖中の要求の滞留（[#4](https://github.com/xzyozi/control-sync-ui/issues/4)）、OPFS と PayloadCodec（[#5](https://github.com/xzyozi/control-sync-ui/issues/5)）、Compaction（[#6](https://github.com/xzyozi/control-sync-ui/issues/6)）、Upcaster（[#7](https://github.com/xzyozi/control-sync-ui/issues/7)）、デバウンスとプロジェクション（[#9](https://github.com/xzyozi/control-sync-ui/issues/9)）、UI フレームワークバインディング（[#10](https://github.com/xzyozi/control-sync-ui/issues/10)）。

[v0.2.0]: https://github.com/xzyozi/control-sync-ui/compare/v0.1.0...v0.2.0
[v0.1.0]: https://github.com/xzyozi/control-sync-ui/releases/tag/v0.1.0
