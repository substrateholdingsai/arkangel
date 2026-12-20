/**
 * OpenAPI 3.1 de Arkangel Cobranza (Orden 4, Parte E).
 *
 * Documenta las rutas registradas en src/index.ts. El test
 * `tests/openapiCoverage.test.ts` verifica que cada ruta registrada esté
 * documentada y que cada ruta documentada exista en el router.
 */

import { Hono } from 'hono';
import type { Env } from '../types/env';

export const openapi = new Hono<{ Bindings: Env }>();

const SECURITY_SCHEMES = {
  BearerAuth: {
    type: 'http',
    scheme: 'bearer',
    bearerFormat: 'JWT',
    description:
      'Token de acceso OAuth 2.1 (Authorization: Bearer) o llave de API de tenant (X-API-Key / Authorization: Bearer).',
  },
} as const;

const ERROR_RESPONSE = {
  description: 'Error (formato común)',
  content: {
    'application/json': {
      schema: {
        type: 'object',
        required: ['error'],
        properties: {
          error: {
            type: 'object',
            required: ['code', 'message'],
            properties: {
              code: { description: 'Código estable de error (string o número)' },
              message: { type: 'string', description: 'Mensaje legible' },
              regla: {
                type: 'string',
                description: 'Regla del motor legal cuando el código es legal_blocked',
              },
            },
          },
        },
      },
      example: { error: { code: 'legal_blocked', message: 'bloqueado por el motor legal', regla: '4.1' } },
    },
  },
} as const;

const OPENAPI = {
  openapi: '3.1.0',
  jsonSchemaDialect: 'https://json-schema.org/draft/2020-12/schema',
  info: {
    title: 'Arkangel Cobranza API',
    version: '1.0.0',
    description:
      'API de la plataforma Arkangel (cobranza cumplimiento CONDUSEF). Sistema de falla cerrada: ' +
      'sin datos legales del tenant no se envía nada; sin credencial válida todo es 401.',
  },
  servers: [{ url: 'https://arkangel.arksystems.site' }],
  paths: {
    '/health': {
      get: {
        summary: 'Health check público',
        tags: ['health'],
        responses: { '200': { description: 'ok', content: { 'application/json': { schema: { type: 'object' } } } } },
      },
    },
    '/api/v1/health': {
      get: {
        summary: 'Health check del Worker',
        tags: ['health'],
        responses: { '200': { description: 'ok' } },
      },
    },
    '/api/v1/a2a/auth': {
      post: {
        summary: 'Autentica al deudor para el canal A2A y emite sesión de ≤ 30 min',
        tags: ['a2a'],
        security: [],
        requestBody: {
          required: true,
          content: {
            'application/json': {
              schema: {
                type: 'object',
                required: ['caseId'],
                properties: {
                  caseId: { type: 'string' },
                  rfcLast4: { type: 'string' },
                  pin: { type: 'string' },
                  phone: { type: 'string' },
                },
              },
            },
          },
        },
        responses: {
          '200': { description: 'Sesión emitida' },
          '401': ERROR_RESPONSE,
          '404': ERROR_RESPONSE,
          '429': ERROR_RESPONSE,
        },
      },
    },
    '/api/v1/a2a/terms/{caseId}': {
      get: {
        summary: 'Términos de deuda del caso (exige sesión de deudor)',
        tags: ['a2a'],
        security: [{ BearerAuth: [] }],
        parameters: [
          { name: 'caseId', in: 'path', required: true, schema: { type: 'string' } },
        ],
        responses: { '200': { description: 'Términos' }, '401': ERROR_RESPONSE, '403': ERROR_RESPONSE, '404': ERROR_RESPONSE },
      },
    },
    '/api/v1/a2a/negotiate': {
      post: {
        summary: 'Evalúa una oferta de liquidación (exige sesión de deudor)',
        tags: ['a2a'],
        security: [{ BearerAuth: [] }],
        requestBody: {
          required: true,
          content: {
            'application/json': {
              schema: {
                type: 'object',
                required: ['caseId', 'proposedAmountCents'],
                properties: {
                  caseId: { type: 'string' },
                  proposedAmountCents: { type: 'number' },
                  installments: { type: 'number' },
                  agentId: { type: 'string' },
                },
              },
            },
          },
        },
        responses: { '200': { description: 'Resultado de la oferta' }, '401': ERROR_RESPONSE, '403': ERROR_RESPONSE },
      },
    },
    '/api/v1/a2a/agreement/{agreementId}': {
      get: {
        summary: 'Convenio pactado y su CLABE SPEI (exige sesión de deudor)',
        tags: ['a2a'],
        security: [{ BearerAuth: [] }],
        parameters: [{ name: 'agreementId', in: 'path', required: true, schema: { type: 'string' } }],
        responses: { '200': { description: 'Convenio' }, '401': ERROR_RESPONSE, '403': ERROR_RESPONSE, '404': ERROR_RESPONSE },
      },
    },
    '/api/v1/a2a/mcp': {
      post: {
        summary: 'MCP del deudor (JSON-RPC 2.0, HTTP 200 en errores)',
        tags: ['a2a', 'mcp'],
        security: [],
        requestBody: {
          required: true,
          content: { 'application/json': { schema: { type: 'object' } } },
        },
        responses: { '200': { description: 'Respuesta JSON-RPC 2.0' } },
      },
    },
    '/api/v1/keys': {
      get: {
        summary: 'Lista llaves de API del tenant (sin la llave en texto plano)',
        tags: ['keys'],
        security: [{ BearerAuth: [] }],
        responses: { '200': { description: 'Listado' }, '401': ERROR_RESPONSE, '403': ERROR_RESPONSE },
      },
      post: {
        summary: 'Crea una llave de API (se muestra una sola vez)',
        tags: ['keys'],
        security: [{ BearerAuth: [] }],
        requestBody: {
          required: true,
          content: {
            'application/json': {
              schema: {
                type: 'object',
                required: ['nombre'],
                properties: {
                  nombre: { type: 'string' },
                  scopes: { type: 'array', items: { type: 'string' } },
                  expiresAt: { type: 'string' },
                  prefixo: { type: 'string' },
                },
              },
            },
          },
        },
        responses: { '201': { description: 'Llave creada' }, '400': ERROR_RESPONSE, '401': ERROR_RESPONSE, '403': ERROR_RESPONSE },
      },
    },
    '/api/v1/keys/{id}': {
      delete: {
        summary: 'Revoca una llave de API del tenant',
        tags: ['keys'],
        security: [{ BearerAuth: [] }],
        parameters: [{ name: 'id', in: 'path', required: true, schema: { type: 'string' } }],
        responses: { '200': { description: 'Revocada' }, '401': ERROR_RESPONSE, '403': ERROR_RESPONSE, '404': ERROR_RESPONSE },
      },
    },
    '/api/v1/nom151/{folio}': {
      get: {
        summary: 'Verificador público NOM-151 (solo si NOM151_PUBLIC_VERIFY=true)',
        tags: ['nom151'],
        security: [],
        parameters: [{ name: 'folio', in: 'path', required: true, schema: { type: 'string' } }],
        responses: {
          '200': { description: 'Constancia mínima' },
          '404': ERROR_RESPONSE,
        },
      },
    },
    '/api/v1/nom151/{folio}/document': {
      get: {
        summary: 'Documento imprimible NOM-151 (solo si NOM151_PUBLIC_VERIFY=true)',
        tags: ['nom151'],
        security: [],
        parameters: [{ name: 'folio', in: 'path', required: true, schema: { type: 'string' } }],
        responses: { '200': { description: 'Documento' }, '404': ERROR_RESPONSE },
      },
    },
    '/api/v1/mcp': {
      post: {
        summary: 'MCP de operador (Streamable HTTP, solo lectura)',
        tags: ['mcp'],
        security: [{ BearerAuth: [] }],
        requestBody: {
          required: true,
          content: { 'application/json': { schema: { type: 'object' } } },
        },
        responses: { '200': { description: 'Respuesta JSON-RPC 2.0' }, '401': ERROR_RESPONSE },
      },
    },
    '/api/v1/webhooks/endpoints': {
      get: {
        summary: 'Lista endpoints de webhooks salientes del tenant',
        tags: ['webhooks'],
        security: [{ BearerAuth: [] }],
        responses: { '200': { description: 'Listado' }, '401': ERROR_RESPONSE, '403': ERROR_RESPONSE },
      },
      post: {
        summary: 'Registra un endpoint de webhook saliente (secreto cifrado)',
        tags: ['webhooks'],
        security: [{ BearerAuth: [] }],
        requestBody: {
          required: true,
          content: {
            'application/json': {
              schema: {
                type: 'object',
                required: ['url', 'eventos', 'secreto'],
                properties: {
                  url: { type: 'string' },
                  eventos: { type: 'array', items: { type: 'string' } },
                  secreto: { type: 'string' },
                },
              },
            },
          },
        },
        responses: { '201': { description: 'Creado' }, '400': ERROR_RESPONSE, '401': ERROR_RESPONSE, '403': ERROR_RESPONSE },
      },
    },
    '/api/v1/webhooks/endpoints/{id}': {
      delete: {
        summary: 'Desactiva un endpoint de webhook saliente',
        tags: ['webhooks'],
        security: [{ BearerAuth: [] }],
        parameters: [{ name: 'id', in: 'path', required: true, schema: { type: 'string' } }],
        responses: { '200': { description: 'Desactivado' }, '401': ERROR_RESPONSE, '403': ERROR_RESPONSE, '404': ERROR_RESPONSE },
      },
    },
    '/api/v1/webhooks/endpoints/{evento}': {
      post: {
        summary: 'Dispara un evento a los endpoints del tenant que lo escuchan',
        tags: ['webhooks'],
        security: [{ BearerAuth: [] }],
        parameters: [{ name: 'evento', in: 'path', required: true, schema: { type: 'string' } }],
        responses: { '200': { description: 'Entregas' }, '400': ERROR_RESPONSE, '401': ERROR_RESPONSE, '403': ERROR_RESPONSE },
      },
    },
    '/oauth/authorize': {
      get: {
        summary: 'Pantalla de consentimiento OAuth 2.1 (requiere sesión de usuario)',
        tags: ['oauth'],
        security: [],
        responses: { '200': { description: 'Formulario de consentimiento' }, '302': { description: 'Redirección post-consentimiento' } },
      },
      post: {
        summary: 'Concede autorización y emite código de autorización (PKCE)',
        tags: ['oauth'],
        security: [],
        responses: { '302': { description: 'Redirección con código' }, '400': ERROR_RESPONSE, '403': ERROR_RESPONSE },
      },
    },
    '/oauth/token': {
      post: {
        summary: 'Intercambia código por access + refresh token (o renueva)',
        tags: ['oauth'],
        security: [],
        responses: {
          '200': {
            description: 'Tokens',
            content: {
              'application/json': {
                schema: {
                  type: 'object',
                  properties: {
                    access_token: { type: 'string' },
                    token_type: { type: 'string' },
                    expires_in: { type: 'number' },
                    refresh_token: { type: 'string' },
                    scope: { type: 'string' },
                  },
                },
              },
            },
          },
          '400': ERROR_RESPONSE,
          '401': ERROR_RESPONSE,
        },
      },
    },
    '/oauth/revoke': {
      post: {
        summary: 'Revoca un access o refresh token (RFC 7009)',
        tags: ['oauth'],
        security: [],
        responses: { '200': { description: 'Revocado' }, '400': ERROR_RESPONSE },
      },
    },
    '/.well-known/oauth-protected-resource/metadata': {
      get: {
        summary: 'Metadatos del recurso protegido (RFC 9728 / MCP Authorization)',
        tags: ['oauth'],
        security: [],
        responses: { '200': { description: 'Metadatos' } },
      },
    },
    '/.well-known/oauth-authorization-server': {
      get: {
        summary: 'Metadatos del servidor de autorización (RFC 8414)',
        tags: ['oauth'],
        security: [],
        responses: { '200': { description: 'Metadatos' } },
      },
    },
    '/llms.txt': {
      get: {
        summary: 'Puntero de documentación para máquinas',
        tags: ['docs'],
        security: [],
        responses: { '200': { description: 'Texto llms.txt', content: { 'text/plain': { schema: { type: 'string' } } } } },
      },
    },
  },
  components: {
    securitySchemes: SECURITY_SCHEMES,
  },
  tags: [
    { name: 'health' },
    { name: 'a2a' },
    { name: 'mcp' },
    { name: 'keys' },
    { name: 'nom151' },
    { name: 'webhooks' },
    { name: 'oauth' },
    { name: 'docs' },
  ],
} as const;

openapi.get('/api/v1/openapi.json', (c) => c.json(OPENAPI));

