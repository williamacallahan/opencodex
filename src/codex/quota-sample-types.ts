// Dependency-free so browser code (the GUI reaches quota-history through quota-window-conflict) can import it.
export interface SampleKey { accountId: string; historyIdentity: string; observedAt: number; seq: number }
export interface SampleRow extends SampleKey { source: string; credentialGeneration: number; windowsJson: string }
