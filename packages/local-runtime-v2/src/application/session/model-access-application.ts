export type ModelAccessApplicationDeps = Record<string, unknown>;
export type ModelAccessLoginResult = Record<string, unknown>;
export interface ModelAccessApplication {
  [key: string]: (...args: any[]) => any;
}
export class ModelAccessApplication {
  hasModelAccess(): boolean { return false; }
  async getModelAccess(): Promise<any> { return { providers: [], packages: [] }; }
}
