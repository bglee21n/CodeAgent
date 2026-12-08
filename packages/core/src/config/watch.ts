/**
 * 설정 파일 감시(PRD 7.6 "재시작 없이 다음 도구 호출부터", 2단계 계획 M10).
 * 파일이 없다가 생기거나 지워지는 경우도 잡도록 fs.watchFile(주기 확인)을 쓴다. 파일 몇 개라 부담이 없다.
 */
import { unwatchFile, watchFile, type Stats } from "node:fs";

export class SettingsWatcher {
  private readonly listeners = new Map<string, (curr: Stats, prev: Stats) => void>();
  private timer: NodeJS.Timeout | undefined;

  /**
   * @param onChange 파일 중 하나라도 바뀌면(짧은 시간의 여러 변경은 하나로 모아) 부른다
   */
  constructor(
    files: readonly string[],
    private readonly onChange: () => void,
    options: { intervalMs?: number; debounceMs?: number } = {},
  ) {
    const interval = options.intervalMs ?? 500;
    const debounce = options.debounceMs ?? 200;
    for (const file of new Set(files)) {
      const listener = (curr: Stats, prev: Stats): void => {
        if (curr.mtimeMs === prev.mtimeMs && curr.size === prev.size && curr.ino === prev.ino) return;
        if (this.timer !== undefined) clearTimeout(this.timer);
        this.timer = setTimeout(() => {
          this.timer = undefined;
          this.onChange();
        }, debounce);
      };
      watchFile(file, { interval, persistent: false }, listener);
      this.listeners.set(file, listener);
    }
  }

  close(): void {
    if (this.timer !== undefined) clearTimeout(this.timer);
    for (const [file, listener] of this.listeners) unwatchFile(file, listener);
    this.listeners.clear();
  }
}
