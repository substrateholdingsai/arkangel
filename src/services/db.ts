// Utilidades comunes de la capa de datos.

export function nowIso(): string {
  return new Date().toISOString();
}

export function todayIso(timeZone = 'America/Mexico_City'): string {
  const formatter = new Intl.DateTimeFormat('en-CA', {
    timeZone,
    year: 'numeric',
    month: '2-digit',
    day: '2-digit',
  });
  return formatter.format(new Date());
}

export function newId(prefix: string): string {
  const random = crypto.randomUUID().replace(/-/g, '').slice(0, 12);
  return `${prefix}_${Date.now().toString(36)}_${random}`;
}

export function parseJson<T>(raw: string | null | undefined, fallback: T): T {
  if (!raw) return fallback;
  try {
    return JSON.parse(raw) as T;
  } catch {
    return fallback;
  }
}

export function toNumber(value: unknown, fallback = 0): number {
  const n = typeof value === 'number' ? value : Number(value);
  return Number.isFinite(n) ? n : fallback;
}

export function dayBoundsUtc(timeZone: string, date: string): { start: string; end: string } {
  const probe = new Date(`${date}T12:00:00Z`);
  const parts = new Intl.DateTimeFormat('en-US', { timeZone, timeZoneName: 'shortOffset' }).formatToParts(probe);
  const tzPart = parts.find((p) => p.type === 'timeZoneName')?.value ?? 'GMT+0';
  const m = tzPart.match(/GMT([+-])(\d{1,2})(?::(\d{2}))?/);
  let offsetMinutes = 0;
  if (m) {
    const sign = m[1] === '-' ? -1 : 1;
    offsetMinutes = sign * (Number(m[2]) * 60 + (m[3] ? Number(m[3]) : 0));
  }
  const startMs = Date.parse(`${date}T00:00:00Z`) - offsetMinutes * 60_000;
  const endMs = startMs + 86_400_000;
  return { start: new Date(startMs).toISOString(), end: new Date(endMs).toISOString() };
}
