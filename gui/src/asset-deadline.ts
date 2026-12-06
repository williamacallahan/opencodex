export function withAssetDeadline<T>(asset: Promise<T>, timeoutMs = 30_000): Promise<T> {
  let timer: ReturnType<typeof setTimeout>;
  const deadline = new Promise<never>((_, reject) => {
    timer = setTimeout(() => reject(new Error(`Page module load timed out after ${timeoutMs} ms`)), timeoutMs);
  });
  return Promise.race([asset, deadline]).finally(() => clearTimeout(timer));
}
