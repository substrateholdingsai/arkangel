/**
 * Test de arquitectura: un solo punto de salida legal.
 *
 * Ningún archivo fuera de `src/channels/` y `src/legal/despacho.ts` puede importar
 * `adapters`, `sendWhatsApp`, `sendTelnyxSms`, `sendResendEmail`, `dialCall`,
 * `speakCall` ni `startAIAssistant`. Eso garantiza que todo mensaje hacia un
 * deudor pase por `enviarConCumplimiento` en `src/legal/despacho.ts`.
 *
 * Las excepciones solo se permiten con comentario y lista explícita aquí abajo.
 */

import { describe, expect, it } from 'vitest';
import fs from 'node:fs';
import path from 'node:path';

const RAIZ_SRC = path.join(__dirname, '..', 'src');

const SIMBOLOS_PROHIBIDOS = [
  'adapters',
  'sendWhatsApp',
  'sendTelnyxSms',
  'sendResendEmail',
  'dialCall',
  'speakCall',
  'startAIAssistant',
];

/**
 * Excepciones: únicamente estos archivos pueden importar los símbolos listados,
 * y cada entrada lleva su comentario de justificación. Cualquier otro archivo
 * fuera de src/channels/ y src/legal/despacho.ts que importe estos símbolos
 * rompe el candado.
 */
const EXCEPCIONES: Record<string, string[]> = {
  // Softphone del operador: la voz se marca directamente (dialCall) y no pasa
  // por el despacho legal; el saludo y el asistente de voz sí pasan por el motor.
  'src/routes/api.ts': ['dialCall'],
};

function listarTs(dir: string): string[] {
  const out: string[] = [];
  for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
    const full = path.join(dir, entry.name);
    if (entry.isDirectory()) out.push(...listarTs(full));
    else if (entry.isFile() && /\.(ts|tsx)$/.test(entry.name)) out.push(full);
  }
  return out;
}

function tieneImport(nombre: string, contenido: string): boolean {
  // import { ..., X, ... } from '...'
  const nombreImport = new RegExp(
    `import\\s*\\{[\\s\\S]*?\\b${nombre}\\b[\\s\\S]*?\\}\\s*from\\s*['"][^'"]*['"]`,
    's'
  );
  // import X from '...'   import X, { ... } from '...'
  const nombreDefault = new RegExp(
    `import\\s+(?:[\\s\\S]*?,\\s*)?\\b${nombre}\\b\\s*(?:,|\\s)*from\\s*['"][^'"]*['"]`,
    's'
  );
  return nombreImport.test(contenido) || nombreDefault.test(contenido);
}

function nombreRelativo(archivo: string): string {
  return path.relative(process.cwd(), archivo).replace(/\\/g, '/');
}

describe('Arquitectura: un solo punto de salida legal', () => {
  it('no permite imports de envío/voz fuera de src/channels y despacho.ts', () => {
    const archivos = listarTs(RAIZ_SRC);
    const infringentes: Array<{ archivo: string; simbolo: string }> = [];

    for (const archivo of archivos) {
      const rel = nombreRelativo(archivo);

      // El propio despacho es el punto único permitido fuera de channels.
      if (rel === 'src/legal/despacho.ts') continue;
      if (rel.startsWith('src/channels/')) continue;

      const contenido = fs.readFileSync(archivo, 'utf8');
      for (const simbolo of SIMBOLOS_PROHIBIDOS) {
        if (!tieneImport(simbolo, contenido)) continue;
        const permitidos = EXCEPCIONES[rel] ?? [];
        if (permitidos.includes(simbolo)) continue;
        infringentes.push({ archivo: rel, simbolo });
      }
    }

    expect(infringentes).toEqual([]);
  });

  it('detecta una infracción si se agrega un import prohibido', () => {
    const archivoPrueba = path.join(RAIZ_SRC, 'legal', '_tmp_architecture_probe.ts');
    fs.writeFileSync(
      archivoPrueba,
      `import { sendWhatsApp } from '../channels/whatsapp';\n`
    );
    try {
      const infringente = tieneImport('sendWhatsApp', fs.readFileSync(archivoPrueba, 'utf8'));
      expect(infringente).toBe(true);
    } finally {
      fs.unlinkSync(archivoPrueba);
    }
  });

  it('documenta las excepciones con comentario y lista explícita', () => {
    for (const [, simbolos] of Object.entries(EXCEPCIONES)) {
      expect(simbolos.length).toBeGreaterThan(0);
      expect(simbolos.every((s) => SIMBOLOS_PROHIBIDOS.includes(s))).toBe(true);
    }
  });
});
