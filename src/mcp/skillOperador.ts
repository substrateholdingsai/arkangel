/**
 * Skill del operador servida por el mecanismo de Skills sobre MCP
 * (extensión `io.modelcontextprotocol/skills`, SEP-2640, sobre la revisión
 * 2026-07-28 del protocolo).
 *
 * · El servidor declara la extensión en `server/discover` (y, para clientes
 *   que solo llaman `initialize`, también en sus capabilities).
 * · `skills/list` y `skills/get` devuelven la entrada con `frontmatter` (el
 *   YAML de SKILL.md como objeto, idéntico al archivo) y el manifiesto de
 *   archivos con `digest` (`sha256:<hex>` de los bytes crudos) y `size` en bytes.
 * · El contenido se lee con `resources/read` en `skill://arkangel-operador/SKILL.md`.
 *
 * Respaldo para clientes sin soporte de skills: el recurso
 * `skill://arkangel/operador` y el prompt `operador-skill` (mismo texto).
 *
 * El SKILL.md se empaqueta como texto (regla "Text" de wrangler.jsonc): el
 * Worker no tiene sistema de archivos del repo en tiempo de ejecución.
 */

import SKILL_MD from './skill-operador/SKILL.md';

export const SKILLS_EXTENSION = 'io.modelcontextprotocol/skills';
export const SKILL_NOMBRE = 'arkangel-operador';
export const SKILL_URI = `skill://${SKILL_NOMBRE}/SKILL.md`;
/** URI y prompt de respaldo (Orden 4b), para clientes MCP sin skills. */
export const SKILL_URI_RESPALDO = 'skill://arkangel/operador';
export const SKILL_PROMPT_NAME = 'operador-skill';

/** Vigencia sugerida de la entrada (la skill solo cambia con un despliegue). */
export const SKILL_TTL_MS = 3_600_000;

export function skillTexto(): string {
  return SKILL_MD;
}

/**
 * Frontmatter YAML de SKILL.md como objeto. Solo admite pares `clave: valor`
 * de una línea (escalares planos), que es lo que usa nuestro SKILL.md; si el
 * archivo trae otra cosa, falla en vez de entregar un frontmatter distinto al
 * del archivo (el host rechazaría la skill).
 */
export function frontmatterDe(texto: string): Record<string, string> {
  const m = /^---\n([\s\S]*?)\n---\n/.exec(texto.replace(/\r\n/g, '\n'));
  if (!m) throw new Error('SKILL.md sin frontmatter YAML');
  const fm: Record<string, string> = {};
  for (const linea of m[1]!.split('\n')) {
    if (!linea.trim()) continue;
    const par = /^([A-Za-z0-9_-]+):\s+(.+)$/.exec(linea);
    if (!par || /^["'[{>|&*!%@`#]/.test(par[2]!) || /:\s|\s#/.test(par[2]!)) {
      throw new Error(`Frontmatter de SKILL.md no soportado: ${linea}`);
    }
    fm[par[1]!] = par[2]!.trim();
  }
  if (!fm.name || !fm.description) throw new Error('SKILL.md sin name o description');
  return fm;
}

export interface SkillEntrada {
  uri: string;
  frontmatter: Record<string, string>;
  resources: Array<{ uri: string; digest: string; size: number }>;
}

let entradaCache: SkillEntrada | null = null;

export async function skillEntrada(): Promise<SkillEntrada> {
  if (entradaCache) return entradaCache;
  const bytes = new TextEncoder().encode(SKILL_MD);
  const hash = await crypto.subtle.digest('SHA-256', bytes);
  const hex = Array.from(new Uint8Array(hash))
    .map((b) => b.toString(16).padStart(2, '0'))
    .join('');
  const frontmatter = frontmatterDe(SKILL_MD);
  if (frontmatter.name !== SKILL_NOMBRE) {
    throw new Error(`El name de SKILL.md (${frontmatter.name}) debe ser ${SKILL_NOMBRE}`);
  }
  entradaCache = {
    uri: SKILL_URI,
    frontmatter,
    resources: [{ uri: SKILL_URI, digest: `sha256:${hex}`, size: bytes.byteLength }],
  };
  return entradaCache;
}
