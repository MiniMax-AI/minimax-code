interface LocalSkillPreviewCandidate {
  sub_path: string;
  name?: string;
  description?: string;
  files?: string[];
  size_bytes?: number;
}

export interface LocalSkillPreviewRepoInfo {
  repo_url?: string;
  source_url?: string;
  branch?: string;
  sha?: string;
  hint_sub_path?: string;
}

export interface LocalSkillPreviewResp {
  candidates: LocalSkillPreviewCandidate[];
  repo_info: LocalSkillPreviewRepoInfo;
}

export interface LocalSkillArchiveInstallFile {
  path: string;
  content: Buffer;
}

export interface LocalSkillArchiveInstall {
  content: string;
  files: LocalSkillArchiveInstallFile[];
}

export interface LocalSkillArchiveScan {
  candidates: ScannedSkillCandidate[];
  repoInfo: LocalSkillPreviewRepoInfo;
}

export type ScannedSkillCandidate = LocalSkillPreviewCandidate & {
  content: string;
  installFiles: LocalSkillArchiveInstallFile[];
};

export type SkillArchiveFile = {
  path: string;
  sizeBytes?: number;
  readBuffer: () => Promise<Buffer>;
  readString: () => Promise<string>;
};
