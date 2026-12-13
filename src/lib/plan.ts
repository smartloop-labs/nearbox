/**
 * Pure planning logic for the sandbox smoke run.
 * No network, no SDK imports — fully unit-testable offline.
 */

export interface SmokeStep {
  name: string;
  command: string;
}

export interface SmokePlan {
  repoUrl: string;
  branch: string | undefined;
  workdir: string;
  steps: SmokeStep[];
}

/** Quote a value for safe interpolation into a bash -lc command. */
export function shellQuote(value: string): string {
  return `'${value.replaceAll("'", `'\\''`)}'`;
}

export function buildSmokePlan(
  repoUrl: string,
  branch?: string,
  workdir = "tapetum",
): SmokePlan {
  if (!/^https:\/\/[^\s]+$/.test(repoUrl)) {
    throw new Error(
      `TAPETUM_REPO_URL must be an https:// git URL, got: ${repoUrl}`,
    );
  }
  if (!/^[A-Za-z0-9._/-]+$/.test(workdir)) {
    throw new Error(`workdir must be a simple relative path, got: ${workdir}`);
  }
  if (
    workdir.startsWith("/") ||
    workdir.split("/").some((seg) => seg === ".." || seg === ".")
  ) {
    throw new Error(
      `workdir must stay inside the checkout (no absolute paths or traversal), got: ${workdir}`,
    );
  }

  const steps: SmokeStep[] = [];
  if (branch !== undefined && branch !== "") {
    steps.push({
      name: "checkout branch",
      command: `git checkout ${shellQuote(branch)}`,
    });
  }
  steps.push(
    { name: "toolchain", command: "node --version && npm --version" },
    { name: "install", command: "npm ci" },
    { name: "build", command: "npm run build --if-present" },
    { name: "test", command: "npm test --if-present" },
  );

  return { repoUrl, branch, workdir, steps };
}

/** Wrap a step's command so it runs inside the cloned repo. */
export function commandIn(plan: SmokePlan, step: SmokeStep): string {
  return `cd ${shellQuote(plan.workdir)} && ${step.command}`;
}
