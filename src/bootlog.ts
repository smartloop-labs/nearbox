// Boot-style progress, as Ubuntu shows it while starting up:
//
//   [  OK  ] Starting the sandbox (4s)
//   [  OK  ] Installing slp (38s)
//   [ ***  ] GPU box: booting your VM in us-central1-a (21s)
//
// One line per step. In a terminal the current step animates and counts its
// seconds, then turns into [  OK  ] (green) or [FAILED] (red). Piped, only
// the finished lines are printed. NO_COLOR turns the colours off.

const FRAMES = ["*     ", "**    ", "***   ", " ***  ", "  *** ", "   ***", "    **", "     *", "    **", "   ***", "  *** ", " ***  ", "***   ", "**    "];

export interface Out {
  isTTY?: boolean;
  write(s: string): unknown;
}

export class BootLog {
  private current: string | null = null;
  private started = 0;
  private frame = 0;
  private timer: ReturnType<typeof setInterval> | null = null;
  private readonly tty: boolean;
  private readonly color: boolean;

  constructor(
    private readonly out: Out = process.stdout,
    private readonly now: () => number = Date.now,
    env: Record<string, string | undefined> = process.env,
  ) {
    this.tty = Boolean(out.isTTY);
    this.color = this.tty && !("NO_COLOR" in env);
  }

  /** Start a step; the one before it is done. The same text again changes nothing. */
  step(text: string): void {
    if (text === this.current) return;
    if (this.current !== null) this.ok();
    this.current = text;
    this.started = this.now();
    this.frame = 0;
    if (this.tty) {
      this.draw();
      this.timer ??= setInterval(() => this.draw(), 150);
      (this.timer as { unref?: () => void }).unref?.();
    }
  }

  /** The current step finished (or a step that took no time, when given text). */
  ok(text?: string): void {
    if (text !== undefined && text !== this.current) {
      if (this.current !== null) this.ok();
      this.line(this.paint("  OK  ", 32), text);
      return;
    }
    if (this.current === null) return;
    const done = `${this.current}${this.took()}`;
    this.current = null;
    this.line(this.paint("  OK  ", 32), done);
  }

  /** The current step failed: [FAILED], then why, indented under it. */
  fail(reason: string): void {
    const what = `${this.current ?? "tapetum up"}${this.current ? this.took() : ""}`;
    this.current = null;
    this.line(this.paint("FAILED", 31), what);
    for (const part of reason.split(/\s*\|+\s*|\n/).filter(Boolean)) {
      this.out.write(`         ${part}\n`);
    }
  }

  /** Stop animating (also call it when leaving early). */
  stop(): void {
    if (this.timer) clearInterval(this.timer);
    this.timer = null;
  }

  private took(): string {
    const s = Math.round((this.now() - this.started) / 1000);
    return s > 0 ? this.dim(` (${s}s)`) : "";
  }

  private draw(): void {
    if (this.current === null) return;
    const stars = this.paint(FRAMES[this.frame++ % FRAMES.length], 31);
    this.out.write(`\r\x1b[2K[${stars}] ${this.current}${this.took()}`);
  }

  private line(tag: string, text: string): void {
    if (this.tty) this.out.write("\r\x1b[2K");
    this.out.write(`[${tag}] ${text}\n`);
    if (this.current === null) this.stop();
  }

  private paint(s: string, code: number): string {
    return this.color ? `\x1b[1;${code}m${s}\x1b[0m` : s;
  }

  private dim(s: string): string {
    return this.color ? `\x1b[2m${s}\x1b[0m` : s;
  }
}

/** A setup progress line as a step: "GPU box: pending booting X" → "GPU box: booting X". */
export function stepText(progress: string | null, status: string): string | null {
  if (progress) return progress.replace(/^GPU box: (pending|starting|provisioning) /, "GPU box: ");
  if (status === "pending") return "Waiting for the sandbox";
  if (status === "resuming") return "Waking the sandbox";
  return null;
}
