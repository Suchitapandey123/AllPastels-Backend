export function parseQueryInt(raw: unknown): number | null {
  if (typeof raw !== "string") return null;
  if (raw.trim() === "") return null;
  const n = Number(raw);
  if (!Number.isInteger(n)) return null;
  return n;
}
