export interface GenUiWidgetStateRecord {
  readonly modelContentJson?: string;
  readonly privateContentJson?: string;
  readonly updatedAt: number;
}

export interface GenUiPublishRecord {
  readonly nodeId: string;
  readonly url: string;
  readonly publishedAt: number;
  readonly contentSha256?: string;
}

export interface GenUiWidgetStoreOptions {
  readonly dataDir: string;
  readonly now?: () => number;
}
