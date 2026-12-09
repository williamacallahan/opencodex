import { useCallback, useEffect, useRef, useState } from "react";

/** The page's real refresh tickets: only the captured report epoch and account read can settle them. */
export function useQuotaRefreshCoordinator(apiBase: string) {
  const [quotaRefresh, setQuotaRefresh] = useState({ epoch: 0, force: false });
  const epochRef = useRef(0);
  const mountedRef = useRef(true);
  const ticketsRef = useRef(new Map<number, {
    resolve: (ok: boolean) => void;
    accounts?: boolean;
    report?: boolean;
  }>());
  const cancelTickets = useCallback(() => {
    for (const ticket of ticketsRef.current.values()) ticket.resolve(false);
    ticketsRef.current.clear();
  }, []);
  useEffect(() => {
    mountedRef.current = true;
    return () => { mountedRef.current = false; cancelTickets(); };
  }, [apiBase, cancelTickets]);
  const invalidateProviderQuotas = useCallback((force = false) => {
    cancelTickets();
    const epoch = ++epochRef.current;
    if (mountedRef.current) setQuotaRefresh({ epoch, force });
    return epoch;
  }, [cancelTickets]);
  const finish = useCallback((epoch: number, part: "accounts" | "report", ok: boolean) => {
    const ticket = ticketsRef.current.get(epoch);
    if (!ticket || !mountedRef.current) return;
    ticket[part] = ok;
    if (ticket.accounts !== undefined && ticket.report !== undefined) {
      ticketsRef.current.delete(epoch);
      ticket.resolve(ticket.accounts && ticket.report);
    }
  }, []);
  const settleQuotaRefresh = useCallback((ok: boolean, epoch: number) => finish(epoch, "report", ok), [finish]);
  const beginQuotaRefresh = useCallback((readAccounts?: () => Promise<boolean>): Promise<boolean> => {
    if (!mountedRef.current) return Promise.resolve(false);
    const epoch = invalidateProviderQuotas(true);
    const settled = new Promise<boolean>(resolve => {
      ticketsRef.current.set(epoch, { resolve, accounts: readAccounts ? undefined : true });
    });
    if (readAccounts) {
      void Promise.resolve().then(readAccounts).then(
        ok => finish(epoch, "accounts", ok),
        () => finish(epoch, "accounts", false),
      );
    }
    return settled;
  }, [finish, invalidateProviderQuotas]);
  return { quotaRefresh, invalidateProviderQuotas, settleQuotaRefresh, beginQuotaRefresh };
}
