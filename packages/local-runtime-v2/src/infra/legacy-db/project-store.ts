export interface LocalProjectUserState {
  pinned?: boolean;
  hidden?: boolean;
  orderIndex?: number;
  recentAt?: number;
}

export interface LocalProjectStateStore {
  readAll(): Promise<Record<string, LocalProjectUserState>>;
  patch(projectKey: string, patch: LocalProjectUserState): Promise<LocalProjectUserState>;
  replaceAll(states: Record<string, LocalProjectUserState>): Promise<void>;
}
