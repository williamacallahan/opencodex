/** File names of the config-mutation lock database; a leaf so ownership code can name them without importing the lock. */
export const CONFIG_MUTATION_DB_FILENAME = "config-mutation.sqlite";
export const CONFIG_MUTATION_DB_SIDECARS = ["-journal", "-wal", "-shm"] as const;
