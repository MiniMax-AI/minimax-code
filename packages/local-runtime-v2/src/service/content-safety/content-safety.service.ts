import { reviewBlocks } from '@mavis/shared/local-runtime-safety';

import {
  type ContentSafetyReviewPort,
  type SafetyCheckResult,
  type SafetyScene,
} from './contracts.js';

export interface ContentSafetyServiceOptions {
  readonly review: ContentSafetyReviewPort;
  /** 服务端审核开关，见 `transport/review-mode.ts`；不给就一直在本地送审。 */
  readonly serverReviewEnabled?: () => boolean;
  readonly close?: () => Promise<void>;
}

/**
 * Shared safety policy service. Business owners decide when a review is
 * required; the v2 initializer owns the transport and borrowed legacy ports.
 */
export class ContentSafetyService {
  private closed = false;
  private closePromise?: Promise<void>;
  close(): Promise<void> {
    this.closed = true;
    this.closePromise ??= this.options.close?.() ?? Promise.resolve();
    return this.closePromise;
  }
  constructor(private readonly options: ContentSafetyServiceOptions) {}

  readonly review = async (content: string, scene: SafetyScene): Promise<SafetyCheckResult> => {
    if (this.closed) return { pass: false, errorKind: 'local_error' };
    try {
      return await this.options.review(content, scene);
    } catch {
      return { pass: false, errorKind: 'local_error' };
    }
  };

  /** 这一轮托管模型的审核是否交给网关；服务关闭后、开关实现抛错时按本地送审处理，开关取值的默认见 `transport/review-mode.ts`。 */
  readonly serverReviewEnabled = (): boolean => {
    if (this.closed) return false;
    try {
      return this.options.serverReviewEnabled?.() === true;
    } catch {
      return false;
    }
  };

  async blocks(content: string, scene: SafetyScene): Promise<boolean> {
    if (!content.trim()) return false;
    return reviewBlocks(await this.review(content, scene));
  }
}

export { reviewBlocks } from '@mavis/shared/local-runtime-safety';
export { digestSafetyInput, isInputSafetyDecision } from '@mavis/harness';
