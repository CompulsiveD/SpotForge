export class HttpError extends Error {
  constructor(public readonly status: number, message: string) { super(message); }
}
export function statusOf(error: unknown): number {
  const e = error as { statusCode?: unknown; code?: unknown; status?: unknown } | null;
  return Number(e?.statusCode ?? e?.status ?? e?.code);
}
export const notFound = (error: unknown) => statusOf(error) === 404;
export const ignoreMissing = async <T>(promise: Promise<T>) => {
  try { return await promise; } catch (error) { if (!notFound(error)) throw error; }
};
