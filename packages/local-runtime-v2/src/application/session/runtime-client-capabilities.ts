/**
 * Desktop protocol consumers: the local Electron host and the SSH app-server.
 * Application policy is shared by tool composition and questionnaire delivery;
 * it does not depend on infrastructure mode or HTTP route discovery.
 */
export function servesDesktopClients(runtimeOwnerKind: string | undefined): boolean {
  return runtimeOwnerKind === 'electron' || runtimeOwnerKind === 'app-server';
}
