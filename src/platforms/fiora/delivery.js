// 主站按账号计算额度。文本、图片、HTTP 回退均通过同一滑动窗口。
export function requestError(message, status, retryAfter) {
  const seconds = Number(retryAfter);
  const ms = Number.isFinite(seconds) && seconds > 0 ? seconds * 1000
    : Date.parse(retryAfter) - Date.now();
  return Object.assign(new Error(message), { status, retryMs: ms > 0 ? ms : 60000 });
}

export class DeliveryWindow {
  #times = [];
  #blockedUntil = 0;
  #controller = new AbortController();

  cancel() {
    this.#controller.abort();
    this.#controller = new AbortController();
  }

  async #take(signal) {
    for (;;) {
      signal.throwIfAborted();
      const now = Date.now();
      this.#times = this.#times.filter(t => now - t < 60000);
      const until = Math.max(this.#blockedUntil, this.#times.length >= 30 ? this.#times[0] + 60000 : 0);
      if (until <= now) {
        this.#times.push(now);
        return;
      }
      if (until - now > 65000) throw requestError('Fiora 限流，请稍后重试', 429, (until - now) / 1000);
      await new Promise((resolve, reject) => {
        const abort = () => { clearTimeout(timer); reject(signal.reason); };
        const timer = setTimeout(() => {
          signal.removeEventListener('abort', abort);
          resolve();
        }, until - now);
        signal.addEventListener('abort', abort, { once: true });
      });
    }
  }

  async send(attempt) {
    const signal = this.#controller.signal;
    for (let retry = 0; ; retry++) {
      await this.#take(signal);
      signal.throwIfAborted();
      try { return await attempt(signal); }
      catch (error) {
        if (error.status !== 429) throw error;
        this.#blockedUntil = Math.max(this.#blockedUntil, Date.now() + (error.retryMs || 60000));
        if (retry || error.retryMs > 65000) throw error;
      }
    }
  }
}
