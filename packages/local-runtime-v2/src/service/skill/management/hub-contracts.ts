import type { SkillSourceType } from '@mavis/protocol/local';

export interface LocalSkillHubItem {
  id: number;
  name: string;
  display_name?: string;
  description: string;
  content: string;
  source_url: string;
  source_type: number;
  /** Marketplace publisher class, separate from the editable local file source type. */
  publisher_source_type?: SkillSourceType;
  use_count?: number;
  creator_info?: LocalSkillHubCreatorInfo;
  added: boolean;
  created_at: number;
  updated_at: number;
}

export type LocalSkillHubListItem = Omit<LocalSkillHubItem, 'source_type'> & {
  /** Marketplace publisher class. Missing for legacy local copies with unknown provenance. */
  source_type?: SkillSourceType;
};

export interface InstalledSkillHubIdentities {
  readonly names: ReadonlySet<string>;
  readonly sourceUrls: ReadonlySet<string>;
}

export interface LocalSkillHubCreatorInfo {
  user_id?: string;
  user_name?: string;
  avatar_url?: string;
}
