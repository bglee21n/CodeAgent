/**
 * 요청 큐(M14, PRD 6장): 전역 FIFO + 동시 처리 상한 + 사용자당 동시 요청 1건.
 * 같은 사용자의 두 번째 요청은 거절하지 않고 뒤에 선다. 다른 사용자의 요청은 그 사용자를 건너뛰어 먼저 들어갈 수 있다
 * (앞 사람이 기다리는 동안 처리 칸을 비워 두지 않는다).
 */

export class QueueFullError extends Error {
  constructor(readonly retryAfterSeconds: number) {
    super("게이트웨이 대기열이 가득 찼습니다");
    this.name = "QueueFullError";
  }
}

export class QueueCancelledError extends Error {
  constructor() {
    super("대기 중에 취소됐습니다");
    this.name = "QueueCancelledError";
  }
}

export interface QueuePosition {
  /** 대기 중이면 1부터, 처리 중이면 0 */
  position: number;
  /** 앞에 기다리는 요청 수 */
  ahead: number;
}

export interface Ticket {
  readonly id: number;
  readonly user: string;
  readonly enqueuedAt: number;
  /** 처리 칸을 받으면 풀린다. 취소되면 QueueCancelledError */
  readonly ready: Promise<void>;
  position(): QueuePosition;
  /** 처리를 마쳤거나 대기를 그만둔다(여러 번 불러도 된다) */
  release(): void;
}

interface Entry {
  id: number;
  user: string;
  enqueuedAt: number;
  state: "waiting" | "running" | "done";
  resolve: () => void;
  reject: (error: Error) => void;
}

export interface QueueOptions {
  concurrency: number;
  maxQueue: number;
  retryAfterSeconds: number;
  now?: () => number;
}

export interface QueueSnapshot {
  waiting: number;
  running: number;
  concurrency: number;
}

export class RequestQueue {
  private readonly waiting: Entry[] = [];
  private readonly running = new Set<Entry>();
  private nextId = 1;

  constructor(private readonly options: QueueOptions) {}

  enqueue(user: string): Ticket {
    if (this.waiting.length >= this.options.maxQueue && !this.canStart(user)) {
      throw new QueueFullError(this.options.retryAfterSeconds);
    }
    let resolve!: () => void;
    let reject!: (error: Error) => void;
    const ready = new Promise<void>((res, rej) => {
      resolve = res;
      reject = rej;
    });
    // 대기 중 취소가 처리되지 않은 거부로 남지 않게
    ready.catch(() => undefined);
    const entry: Entry = { id: this.nextId++, user, enqueuedAt: (this.options.now ?? Date.now)(), state: "waiting", resolve, reject };
    this.waiting.push(entry);
    this.pump();
    return {
      id: entry.id,
      user,
      enqueuedAt: entry.enqueuedAt,
      ready,
      position: () => this.positionOf(entry),
      release: () => this.release(entry),
    };
  }

  snapshot(): QueueSnapshot {
    return { waiting: this.waiting.length, running: this.running.size, concurrency: this.options.concurrency };
  }

  /** 사용자의 요청들의 순번(대기·처리 중) */
  userPositions(user: string): QueuePosition[] {
    return [...[...this.running].filter((e) => e.user === user), ...this.waiting.filter((e) => e.user === user)].map((e) =>
      this.positionOf(e),
    );
  }

  private canStart(user: string): boolean {
    return this.running.size < this.options.concurrency && ![...this.running].some((e) => e.user === user);
  }

  private positionOf(entry: Entry): QueuePosition {
    if (entry.state !== "waiting") return { position: 0, ahead: 0 };
    const index = this.waiting.indexOf(entry);
    return { position: index + 1, ahead: index };
  }

  private release(entry: Entry): void {
    if (entry.state === "done") return;
    if (entry.state === "waiting") {
      const i = this.waiting.indexOf(entry);
      if (i >= 0) this.waiting.splice(i, 1);
      entry.reject(new QueueCancelledError());
    } else {
      this.running.delete(entry);
    }
    entry.state = "done";
    this.pump();
  }

  /** 빈 칸이 있으면 앞에서부터, 이미 처리 중인 사용자는 건너뛰고 채운다 */
  private pump(): void {
    for (let i = 0; i < this.waiting.length && this.running.size < this.options.concurrency; ) {
      const entry = this.waiting[i];
      if (entry === undefined) break;
      if ([...this.running].some((e) => e.user === entry.user)) {
        i++;
        continue;
      }
      this.waiting.splice(i, 1);
      entry.state = "running";
      this.running.add(entry);
      entry.resolve();
    }
  }
}
