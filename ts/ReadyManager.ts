export class ReadyManager {
  isReady = false;
  private readyQueue: (() => void)[] = [];
  wait(signal?: AbortSignal) {
    if (this.isReady || signal?.aborted) return;
    return new Promise<void>((resolve) => {
      const ready = () => {
        signal?.removeEventListener("abort", abort);
        resolve();
      };
      const abort = () => {
        this.readyQueue = this.readyQueue.filter((callback) => callback !== ready);
        resolve();
      };
      this.readyQueue.push(ready);
      signal?.addEventListener("abort", abort, { once: true });
    });
  }
  unready() {
    this.isReady = false;
  }
  ready() {
    this.isReady = true;
    if (!this.readyQueue.length) return; // check len for performance
    this.readyQueue.splice(0).map((resolve) => resolve());
  }
}
