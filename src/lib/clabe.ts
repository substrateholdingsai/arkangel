export function isValidClabe(clabe: string): boolean {
  const clean = clabe.replace(/[\s-]/g, '').trim();
  if (!/^\d{18}$/.test(clean)) return false;
  const weights = [3, 7, 1];
  let sum = 0;
  for (let i = 0; i < 17; i++) {
    const digit = Number(clean[i]);
    const w = weights[i % 3]!;
    sum += (digit * w) % 10;
  }
  const check = (10 - (sum % 10)) % 10;
  return check === Number(clean[17]);
}
