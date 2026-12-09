/** Pretty-printed JSON with a trailing newline, the shape of a saved `.json` file. */
export function jsonFileText(value: unknown): string {
  return `${JSON.stringify(value, null, 2)}\n`;
}
