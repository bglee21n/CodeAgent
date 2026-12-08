/**
 * 코어 프로세스 감독(3단계 계획 M18): 폴더마다 코어 하나, 필요할 때 띄우고, 비정상 종료면 다시 띄운다
 * (연속 3회까지 자동, 그 뒤에는 묻는다). VS Code API 를 쓰지 않는다.
 */
import type { InitializeResult, TaskFinishedParams } from "@codeagent/protocol";
import { CoreClient, type CoreClientOptions, type CoreListeners } from "./core-client.js";

export const AUTO_RESTARTS = 3;

export interface SupervisorOptions {
  /** listeners 를 뺀 연결 옵션(감독이 listeners 를 감싼다) */
  client: Omit<CoreClientOptions, "listeners">;
  listeners?: CoreListeners;
  /** 자동 재시작 한도를 넘었을 때 다시 띄울지 묻는다 */
  askRestart?: (reason: string) => Promise<boolean>;
  /** 시험용: CoreClient 대신 */
  create?: (options: CoreClientOptions) => CoreClient;
}

export class CoreSupervisor {
  private client: CoreClient | undefined;
  private starting: Promise<CoreClient> | undefined;
  private crashes = 0;
  private disposed = false;
  /** 진행 중 작업(코어가 죽으면 끝난 것으로 알린다) */
  private runningTask: string | undefined;

  constructor(private readonly options: SupervisorOptions) {}

  get info(): InitializeResult | undefined {
    return this.client?.info;
  }

  get projectRoot(): string {
    return this.options.client.projectRoot;
  }

  /** 코어를 (필요하면 띄워서) 돌려준다 */
  get(): Promise<CoreClient> {
    if (this.disposed) return Promise.reject(new Error("닫힌 세션입니다"));
    if (this.client?.running === true) return Promise.resolve(this.client);
    this.starting ??= this.spawn().finally(() => (this.starting = undefined));
    return this.starting;
  }

  /** 지금 떠 있는 코어(없으면 undefined, 띄우지 않는다) */
  current(): CoreClient | undefined {
    return this.client?.running === true ? this.client : undefined;
  }

  markTask(taskId: string | undefined): void {
    this.runningTask = taskId;
  }

  private async spawn(): Promise<CoreClient> {
    const outer = this.options.listeners ?? {};
    const listeners: CoreListeners = {
      ...outer,
      onTaskFinished: (p) => {
        if (p.taskId === this.runningTask) this.runningTask = undefined;
        this.crashes = 0;
        outer.onTaskFinished?.(p);
      },
      onExit: (info) => {
        outer.onExit?.(info);
        if (info.expected || this.disposed) return;
        // 진행 중 작업은 실패로 끝낸다(코어가 task/finished 를 보내지 못했다)
        if (this.runningTask !== undefined) {
          const finished: TaskFinishedParams = { taskId: this.runningTask, error: `코어가 비정상 종료했습니다(종료 코드 ${String(info.code ?? info.signal)})` };
          this.runningTask = undefined;
          outer.onTaskFinished?.(finished);
        }
        this.crashes++;
        void this.recover(`코어가 비정상 종료했습니다(${this.crashes}회)`);
      },
    };
    const options: CoreClientOptions = { ...this.options.client, listeners };
    const client = (this.options.create ?? ((o) => new CoreClient(o)))(options);
    this.client = client;
    await client.start();
    return client;
  }

  private async recover(reason: string): Promise<void> {
    if (this.disposed) return;
    if (this.crashes > AUTO_RESTARTS) {
      const again = (await this.options.askRestart?.(reason)) ?? false;
      if (!again) return;
      this.crashes = 0;
    }
    try {
      await this.get();
    } catch (error) {
      this.options.listeners?.onLog?.(`코어 재시작 실패: ${error instanceof Error ? error.message : String(error)}`);
    }
  }

  /** 끝내고 다시 띄운다(설정·신뢰가 바뀌었을 때, 사용자 명령) */
  async restart(trusted?: boolean): Promise<CoreClient> {
    const old = this.client;
    this.client = undefined;
    await old?.stop();
    if (trusted !== undefined) this.options.client.trusted = trusted;
    this.crashes = 0;
    return this.get();
  }

  async dispose(): Promise<void> {
    this.disposed = true;
    await this.client?.stop();
    this.client = undefined;
  }
}
