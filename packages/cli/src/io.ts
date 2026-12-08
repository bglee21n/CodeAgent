export interface CliIo {
  out: (line: string) => void;
  err: (line: string) => void;
  /** Ctrl+C 로 취소 */
  signal?: AbortSignal;
}
