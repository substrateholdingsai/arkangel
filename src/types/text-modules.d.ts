// Archivos .md importados como texto: Wrangler los empaqueta con la regla
// "Text" de wrangler.jsonc y Vitest con el plugin md-como-texto.
declare module '*.md' {
  const texto: string;
  export default texto;
}
