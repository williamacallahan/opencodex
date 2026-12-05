import { join } from "node:path";

/** Scratch Git commands must not inherit the operator's hooks, signer, or repository selection. */
export function fixtureGitEnv(root: string): NodeJS.ProcessEnv {
  const env = Object.fromEntries(Object.entries(process.env).filter(([name]) => !/^GIT_/i.test(name)));
  return { ...env, GIT_CONFIG_NOSYSTEM: "1", GIT_CONFIG_GLOBAL: join(root, "fixture.gitconfig") };
}
