export interface FrameSourceHandlers {
  onFrame(jpeg: Buffer): void;
  /** Non-fatal: the source keeps retrying with backoff. Used for status/logging. */
  onError?(error: Error): void;
}

export interface FrameSourceStatus {
  connected: boolean;
  lastError?: string;
  framesReceived: number;
}

/** A printer camera that yields JPEG frames while started. */
export interface FrameSource {
  start(handlers: FrameSourceHandlers): void;
  stop(): void;
  status(): FrameSourceStatus;
}

/** Exponential backoff helper shared by sources. */
export class Backoff {
  private attempt = 0;

  constructor(
    private readonly minMs = 2000,
    private readonly maxMs = 30000,
  ) {}

  next(): number {
    const delay = Math.min(this.maxMs, this.minMs * 2 ** this.attempt);
    this.attempt++;
    return delay;
  }

  reset() {
    this.attempt = 0;
  }
}
