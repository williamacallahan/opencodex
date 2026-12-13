import { startServer as startServerUntracked } from "../../src/server";
import { runListenerShutdown } from "../../src/server/lifecycle";

type StoppableServer = Pick<ReturnType<typeof startServerUntracked>, "stop">;

/**
 * `startServer` for a file whose cases stop their own server in `finally`. Bun abandons a case
 * that times out without running that `finally`, so its listener and spend-ledger owner stay live
 * and every later `startServer` in the file fails with SPEND_LEDGER_OWNER_HOME_CONFLICT. Await
 * `stopLeftoverServers()` from `afterEach` to stop whatever a case left running; a case's own
 * later `stop()` shares the same settlement instead of tearing the server down twice.
 */
export function createServerTracker() {
  const live = new Set<StoppableServer>();
  function track<T extends StoppableServer>(server: T): T {
    const stop = server.stop.bind(server);
    let stopping: Promise<void> | undefined;
    const stopTracked = async (closeActiveConnections?: boolean) => {
      try { await stop(closeActiveConnections); } finally { live.delete(server); }
    };
    live.add(server);
    Object.defineProperty(server, "stop", {
      configurable: true,
      value: (closeActiveConnections?: boolean) => stopping ??= stopTracked(closeActiveConnections),
    });
    return server;
  }
  const startServer: typeof startServerUntracked = (...args) => track(startServerUntracked(...args));
  const stopLeftoverServers = () => runListenerShutdown([...live].map(server => () => server.stop(true)), async () => {});
  return { track, startServer, stopLeftoverServers };
}
