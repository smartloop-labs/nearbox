/**
 * A Luxor session is paused 30 min after creation/resume, and activity does
 * not extend it — `nearbox up` (box + Docent + model downloads) and any long
 * Docent session over the tunnel outlive that. Push the deadline out.
 * One extend() adds at most 24 h; the shim re-extends whenever it reopens
 * the tunnel.
 */
import type { LuxorSandbox } from "@luxorai/sandbox";

type Session = Awaited<ReturnType<LuxorSandbox["get"]>>;

export async function keepSandboxAlive(session: Session): Promise<void> {
  const hours = Math.min(24, Math.max(1, Number(process.env.NEARBOX_SANDBOX_HOURS ?? 12)));
  await session.extend(hours * 3_600_000);
  console.log(`    sandbox kept running ${hours}h more (NEARBOX_SANDBOX_HOURS; 'nearbox down' pauses it)`);
}
