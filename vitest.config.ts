import { defineConfig } from 'vitest/config';

export default defineConfig({
  // Igual que la regla "Text" de wrangler.jsonc: los .md se importan como texto.
  plugins: [
    {
      name: 'md-como-texto',
      transform(codigo: string, id: string) {
        return id.endsWith('.md') ? { code: `export default ${JSON.stringify(codigo)};`, map: null } : null;
      },
    },
  ],
  test: {
    environment: 'node',
    include: ['tests/**/*.test.ts'],
    coverage: {
      provider: 'v8',
      reporter: ['text', 'json', 'html'],
      exclude: ['node_modules/', 'tests/', '*.config.*', 'frontend/'],
    },
    globals: true,
  },
});
