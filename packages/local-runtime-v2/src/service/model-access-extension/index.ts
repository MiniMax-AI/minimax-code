export class ModelAccessPolicyError extends Error {
  readonly code: string;
  constructor(code: string, message?: string, _extra?: unknown) {
    super(message ?? code);
    this.name = 'ModelAccessPolicyError';
    this.code = code;
  }
}
export class ModelAccessRequestError extends Error {
  readonly code: string;
  readonly status?: number;
  constructor(code: string, message?: string, status?: number) {
    super(message ?? code);
    this.name = 'ModelAccessRequestError';
    this.code = code;
    this.status = status;
  }
}
export const MODEL_ACCESS_AUTHOR_SKILL_NAME = "model-access-extension-author";
export const MODEL_ACCESS_EXTENSION_TOOL_NAME = "model_access_extension";
export type ModelAccessApiProvenance = Record<string, any>;
export type ModelAccessAttempt = any;
export type ModelAccessCall = any;
export type ModelAccessPackageService = any;
export type ImportModelAccessApi = any;
export type ModelAccessApiImportWriter = any;
export function isModelAccessAuthoringAvailable(..._args: any[]): boolean { return false; }
export function serveAuthoringSkill(..._args: any[]): any { return undefined; }
export function readModelAccessAuthoringSkill(..._args: any[]): any { return undefined; }
export function composeOfficialModelAccessDelivery(..._args: any[]): any { return undefined; }
export async function initializeRuntimeModelAccess(..._args: any[]): Promise<any> { return undefined; }
export function modelAccessClientKind(..._args: any[]): any { return "cli"; }
export function modelAccessCloudLaneGetter(..._args: any[]): any { return () => undefined; }
export function runtimeOwnerMayScanApiKeys(..._args: any[]): boolean { return false; }
