import type {
  InitializeWorkspaceLocalActionsServiceOptions,
  WorkspaceIdeApp,
  WorkspaceLocalActionInput,
  WorkspaceLocalActionResult,
  WorkspaceLocalActionsService,
  WorkspaceLocalFileInput,
  WorkspaceOpenInIdeInput,
} from '../contracts.js';
import { WorkspaceLocalActionsUnavailableError } from '../errors.js';

/**
 * V2 owner for effects that target the host UI.  The interface is deliberately
 * the same small domain surface consumed by DesktopService; the concrete OS
 * launcher remains an injected adapter so headless CLI hosts cannot execute it.
 */
export class WorkspaceLocalActionsServiceImpl implements WorkspaceLocalActionsService {
  constructor(private readonly options: InitializeWorkspaceLocalActionsServiceOptions = {}) {}

  async openApp(input: WorkspaceLocalActionInput): Promise<void> {
    await this.requirePort('openWorkspaceApp').openApp(input);
  }

  async listIdeApps(): Promise<readonly WorkspaceIdeApp[]> {
    return this.requirePort('listIdeApps').listIdeApps();
  }

  async openFile(input: WorkspaceLocalFileInput): Promise<WorkspaceLocalActionResult> {
    return this.requirePort('openWorkspaceFile').openFile(input);
  }

  async revealFile(input: WorkspaceLocalFileInput): Promise<WorkspaceLocalActionResult> {
    return this.requirePort('revealWorkspaceFile').revealFile(input);
  }

  async openFileInIde(input: WorkspaceOpenInIdeInput): Promise<WorkspaceLocalActionResult> {
    return this.requirePort('openWorkspaceFileInIde').openFileInIde(input);
  }

  private requirePort(operation: string) {
    if (this.options.port) return this.options.port;
    throw new WorkspaceLocalActionsUnavailableError(operation);
  }
}
