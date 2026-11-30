/**
 * 変更の通知先の集合（DD F-001、F-002 の購読 API）。core の内部だけで使う。
 * 同じ関数を2回登録した場合も、登録ごとに別の通知先として扱う
 * （解除関数は、自分の登録だけを解除する）。
 */
export class ListenerSet {
  private readonly entries = new Set<{ readonly listener: () => void }>();

  /** 通知先を登録し、解除する関数を返す。解除は何回呼んでもよい（冪等）。 */
  subscribe(listener: () => void): () => void {
    const entry = { listener };
    this.entries.add(entry);
    return () => {
      this.entries.delete(entry);
    };
  }

  /**
   * 登録済みの通知先を呼ぶ。通知中の登録・解除で壊れないよう、集合の写しを走査する。
   * 通知中に追加された通知先は、今回は呼ばない。通知中に解除された通知先は、呼ばない。
   * 通知先の例外は `onError` に渡し、他の通知先への通知を続ける（DD F-001、F-002）。
   */
  notify(onError?: (error: unknown) => void): void {
    for (const entry of [...this.entries]) {
      if (!this.entries.has(entry)) {
        continue;
      }
      try {
        entry.listener();
      } catch (error) {
        try {
          onError?.(error);
        } catch {
          // 例外の受け取り先の例外で、状態の更新や他の通知先への通知を止めない。
        }
      }
    }
  }
}
