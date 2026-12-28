# control-sync-ui

ブラウザ側に状態の正本と決定論的な計算ロジックを持たせ、外部PCの画面操作（制御状態）に応じてデータ送信を動的に制御する、UI非依存のTypeScript同期基盤です。親プロジェクトからは **GitHub Packages（`@xzyozi/csu-*`）** でのバージョン固定取り込みを標準とします（[ADR-009](docs/adr/ADR-009_GitHubPackages配布への移行.md)。従来の Git サブモジュール運用は [ADR-008](docs/adr/ADR-008_サブモジュールとしての消費方式.md) を参照）。

## 適用範囲（導入判定チェックリスト）

- **向く用途**
  - ブラウザ側に状態の正本（オフライン耐性のあるイベントログ / Outbox）を置くアプリ
  - 外部 PC / 操作者の制御状態（`lease` 排他ロック・`sendFilter`）に応じて対象端末の送信を動的に制御したい構成
- **向かない用途**
  - サーバー側 DB が業務データの正本である通常の管理画面・CRUD アプリ（二重正本になるため、サーバー変更通知 + REST 再取得の方が単純です。経緯: [#52](https://github.com/xzyozi/control-sync-ui/issues/52)）
  - 複数端末が同じ Room の確定済みイベントを双方向 Pull / Rebase して共同編集するアプリ（`#52` / `#3` 未実装）

## パッケージ構成

| パッケージ                                                      | 役割                                                                                                                                                                             |
| :-------------------------------------------------------------- | :------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `@xzyozi/csu-core` (`packages/core`)                            | 純粋 TypeScript コア（Domain Store / Control Store / Reactive Outbox / Sync Engine / `StoragePort` / `TransportPort`）。ブラウザ API・外部依存なし                               |
| `@xzyozi/csu-storage-indexeddb` (`packages/storage-indexeddb`)  | `StoragePort` の IndexedDB 実装（原子的追記・`storageVersion` 検証）                                                                                                             |
| `@xzyozi/csu-storage-opfs` (`packages/storage-opfs`)            | `StoragePort` の OPFS 実装（JSON Lines の追記・`storageVersion` 検証・破損検出）                                                                                                 |
| `@xzyozi/csu-transport-http` (`packages/transport-http`)        | `TransportPort` の HTTP / SSE（`fetch` / `EventSource`）実装                                                                                                                     |
| `@xzyozi/csu-relay` (`packages/relay`)                          | 検証・参照用リレーサーバー（Room / テナント分離・`controlSeq` 発行・lease / presence 判定・認証認可 / 不変条件検証フック・`RelayStorePort` による永続層差し替え・HTTP / SSE 層） |
| `@xzyozi/csu-demo` (`packages/demo`, private)                   | 2画面（対象端末・外部PC）動作確認用デモアプリ・4パッケージ結合テスト・Chromium E2E                                                                                               |

## 検証・ビルド

```bash
npm ci
npm run check:deps
npm run lint
npm run typecheck
npm test
npm run build
```

2画面デモの起動:

```bash
npm --workspace=@xzyozi/csu-demo start
```

## ドキュメント

- [最小要件定義書（v0.1 MVP）](docs/features/CSU-REQ-001_最小要件定義書.md)
- [基本設計書](docs/design/CSU-BD-001_基本設計書.md) / [IF仕様書](docs/design/CSU-IF-001_IF仕様書.md) / [詳細設計書](docs/design/CSU-DD-001_詳細設計書.md) / [データ構造仕様書](docs/design/CSU-DS-001_データ構造仕様書.md)
- [環境・開発基盤仕様書](docs/setup/CSU-ENV-001_環境・開発基盤仕様書.md)（品質ゲート・版の方針）
- [統合手順書](docs/how-to/submodule_integration.md)（[ADR-009](docs/adr/ADR-009_GitHubPackages配布への移行.md) GitHub Packages / [ADR-008](docs/adr/ADR-008_サブモジュールとしての消費方式.md) サブモジュール）
- [ドキュメントガバナンス](docs/README.md) / [用語集](CONTEXT.md) / [Git Flow 運用規約](docs/setup/git_flow_and_branch_policy.md)

## 後続課題

ロードマップは [#20](https://github.com/xzyozi/control-sync-ui/issues/20)、後続課題は [GitHub Issues](https://github.com/xzyozi/control-sync-ui/issues) で管理しています。
