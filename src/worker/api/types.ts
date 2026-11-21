import type { AppConfig } from '../config';
import type { Env } from '../env';
import type { AccessContext } from './access';

export interface AppEnv {
  Bindings: Env;
  Variables: {
    config: AppConfig;
    access: AccessContext;
  };
}

export class ApiError extends Error {
  constructor(
    readonly status: 400 | 401 | 403 | 404 | 405 | 414 | 429 | 500 | 503,
    readonly code: string,
    message: string,
  ) {
    super(message);
  }
}
