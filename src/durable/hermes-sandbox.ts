import type { Env } from '../types/env';

export class HermesSandboxDO {
  private env: Env;
  private state: DurableObjectState;

  constructor(state: DurableObjectState, env: Env) {
    this.state = state;
    this.env = env;
  }

  async fetch(request: Request): Promise<Response> {
    return new Response(JSON.stringify({ ok: false, code: 'hermes_desactivado', error: 'Hermes desactivado' }), {
      status: 410,
      headers: { 'Content-Type': 'application/json' },
    });
  }
}