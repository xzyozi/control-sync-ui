---
title: "ADR-009: GitHub Packages（npm レジストリ）による配布方式への移行"
document_type: "architecture_decision_record"
document_number: "ADR-009"
document_role: "rationale"
ssot_scope: "decision_rationale"
status: "accepted"
version: "1.0"
created_at: "2026-12-27"
updated_at: "2026-12-27"
author: "xzyozi"
owner: "xzyozi"
purpose: "親プロジェクトが Git サブモジュール（ADR-008）ではなく GitHub Packages 上のバージョン固定 npm パッケージとして本リポジトリを消費する方式の判断と理由を記録するため"
related_documents:
  - "ドキュメントガバナンス（相対パス: ../README.md）"
  - "ADR-008 サブモジュールとしての消費方式（相対パス: ./ADR-008_サブモジュールとしての消費方式.md）"
  - "CSU-ENV-001 環境・開発基盤仕様書（相対パス: ../setup/CSU-ENV-001_環境・開発基盤仕様書.md）"
---

# ADR-009: GitHub Packages（npm レジストリ）による配布方式への移行

| 項目           | 内容                                           |
| :------------- | :--------------------------------------------- |
| ステータス     | accepted                                       |
| 決定日         | 2026-12-27                                     |
| 決定者・承認者 | xzyozi                                         |
| 置換元ADR      | [ADR-008](./ADR-008_サブモジュールとしての消費方式.md)（サブモジュール消費からパッケージ配布へ移行） |

## 1. 背景・課題

- **背景**: [ADR-008](./ADR-008_サブモジュールとしての消費方式.md) では暫定方針（案 A）として Git サブモジュール経由で取り込み、親プロジェクト側で `npm ci` + `npm run build` を都度実行していた。しかし、`web_cheacker_mainditect` 側の運用・CI において以下の負担が生じていた。
  - サブモジュール初期化（`submodules: true`）と事前ビルド工程が親側の CI / ローカル手順に毎回必要となる。
  - Python の `pyproject.toml` + `uv.lock` のように、`web/package.json` と `web/package-lock.json` のバージョン・ロックファイルだけで完結して依存管理したい要求が生じた（ADR-008 §3 の案 D 再評価条件に該当）。

## 2. 決定

1. **公開パッケージ名（GitHub Packages スコープ準拠）**: リポジトリオーナー `xzyozi` に合わせ、公開対象 5 パッケージを `@xzyozi/csu-core`・`@xzyozi/csu-relay`・`@xzyozi/csu-storage-indexeddb`・`@xzyozi/csu-storage-opfs`・`@xzyozi/csu-transport-http` とし、各 `package.json` に `"publishConfig": { "registry": "https://npm.pkg.github.com" }` を設定する。`packages/demo`（`@xzyozi/csu-demo`）は引き続き `"private": true` とする。
2. **内部依存の宣言**: モノレポ内の `"file:../core"` 依存を `"^<version>"` 形式のバージョン範囲へ変更し、ワークスペース内ではローカル解決、公開パッケージでは npm レジストリ解決を行えるようにする。
3. **リリース公開フロー**: `.github/workflows/publish-packages.yml` により、リリース済みタグ（`v*`）または手動トリガーで全検査・ビルドを実行した上で GitHub Packages へ公開する。
4. **親プロジェクトの参照方法**: 親リポジトリは Git サブモジュールを持たず、`@xzyozi:registry=https://npm.pkg.github.com` を設定した上で `package.json` / `package-lock.json` のみでバージョン固定取り込みを行う。

## 3. 影響・運用上の注意

- GitHub Packages は公開パッケージであっても読み取り認証（`read:packages` を持つトークン、または CI 上の `secrets.GITHUB_TOKEN` + 該当リポジトリへの Packages アクセス許可）を要求するため、親リポジトリ側の CI には `packages: read` 権限と `NODE_AUTH_TOKEN` を設定する。
- ローカル開発環境で未公開の変更を試験する場合は、`npm pack` による tarball 検証または `npm link` を利用する。
