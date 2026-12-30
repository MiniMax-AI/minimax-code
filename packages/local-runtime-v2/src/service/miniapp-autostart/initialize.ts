import type { AppDb } from '../../infra/db/client.js';
import { MiniAppAutostartStore, type MiniAppAutostartService } from './autostart.service.js';
import type { MiniAppAutostartPorts } from './contracts.js';

export function initializeMiniAppAutostart(input: {
  readonly db: AppDb;
  readonly ports: MiniAppAutostartPorts;
}): MiniAppAutostartService {
  return new MiniAppAutostartStore(input.db, input.ports);
}
