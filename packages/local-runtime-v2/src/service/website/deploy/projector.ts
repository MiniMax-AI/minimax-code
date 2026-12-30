import type { PiAfterLlmCallHook } from '@mavis/agent-core/pi-turn-runner';
import { mapMarkdownOutsideProtected } from '@mavis/shared/asset-markup';

import { logger } from '../../../infra/logging/logger.js';
import { WebsiteDeployTurnState } from './turn-state.js';

const ATTRIBUTE_RE = /([A-Za-z_][\w.-]*)\s*=\s*"([^"]*)"/gu;
const RUNTIME_OWNED_ATTRIBUTE_RE = /(?:^|\s+)(?:node_id|cover)\s*=\s*(?:"[^"]*"|'[^']*')/giu;

interface WebsiteDeployProjectionStats {
  matchedCount: number;
  candidateNodeIdMatch: boolean;
  trustedNodeIdPresent: boolean;
  coverPresent: boolean;
  candidateAttributesRemoved: number;
}

export function createWebsiteDeployAfterLlmHook(state: WebsiteDeployTurnState): PiAfterLlmCallHook {
  return ({ message }) => {
    if (!state.isProjectionActive()) return { type: 'continue' };
    const text = message.content
      .filter((block) => block.type === 'text')
      .map((block) => block.text)
      .join('');
    if (!text) return { type: 'continue' };

    const projected = projectWebsiteDeployText(text, state);
    logger.info(
      {
        stage: 'website_deploy_projection',
        matched_count: projected.stats.matchedCount,
        candidate_node_id_match: projected.stats.candidateNodeIdMatch,
        trusted_node_id_present: projected.stats.trustedNodeIdPresent,
        cover_present: projected.stats.coverPresent,
        candidate_attributes_removed: projected.stats.candidateAttributesRemoved,
        stream_suppression_enabled: true,
      },
      'website deploy result projected',
    );
    // Replace even when the visible text is otherwise unchanged: the raw stream was held back
    // after a successful Tool result, so every completed assistant message with text, including
    // text+toolCall, uses projected text in UI/history.
    return { type: 'replaceText', text: projected.text };
  };
}

function projectWebsiteDeployText(
  text: string,
  state: WebsiteDeployTurnState,
): { text: string; stats: WebsiteDeployProjectionStats } {
  const stats: WebsiteDeployProjectionStats = {
    matchedCount: 0,
    candidateNodeIdMatch: false,
    trustedNodeIdPresent: false,
    coverPresent: false,
    candidateAttributesRemoved: 0,
  };
  const projected = mapMarkdownOutsideProtected(text, (unprotected) =>
    mapDelimitedBlocks(unprotected, '<deliver-assets>', '</deliver-assets>', (wrapper, body) => {
      const projectedBody = mapSelfClosingMediaTags(body, (mediaTag, rawAttributes) => {
          const attributes = parseXmlAttributes(rawAttributes);
          if (attributes.type !== 'website') return mediaTag;

          const ownedAttributes = rawAttributes.match(RUNTIME_OWNED_ATTRIBUTE_RE) ?? [];
          const cleanAttributes = rawAttributes.replace(RUNTIME_OWNED_ATTRIBUTE_RE, '').trim();
          const trusted = attributes.src ? state.resolveWebsite(attributes.src) : undefined;
          if (!trusted && ownedAttributes.length === 0) return mediaTag;

          stats.candidateAttributesRemoved += ownedAttributes.length;
          const runtimeAttributes = projectTrustedAttributes(trusted, attributes, stats);
          return `<media${cleanAttributes ? ` ${cleanAttributes}` : ''}${runtimeAttributes} />`;
      });
      return projectedBody === body ? wrapper : `<deliver-assets>${projectedBody}</deliver-assets>`;
    }),
  );
  return { text: projected, stats };
}

function projectTrustedAttributes(
  trusted: ReturnType<WebsiteDeployTurnState['resolveWebsite']>,
  attributes: Record<string, string>,
  stats: WebsiteDeployProjectionStats,
): string {
  if (!trusted) return '';
  stats.matchedCount += 1;
  if (trusted.nodeId) {
    stats.trustedNodeIdPresent = true;
    if (attributes.node_id === trusted.nodeId) stats.candidateNodeIdMatch = true;
  }
  if (trusted.coverPath) stats.coverPresent = true;
  return [
    trusted.nodeId ? ` node_id="${escapeXmlAttribute(trusted.nodeId)}"` : '',
    trusted.coverPath ? ` cover="${escapeXmlAttribute(trusted.coverPath)}"` : '',
  ].join('');
}

function parseXmlAttributes(raw: string): Record<string, string> {
  const attributes: Record<string, string> = {};
  for (const match of raw.matchAll(ATTRIBUTE_RE)) {
    const name = match[1];
    const value = match[2];
    if (name !== undefined && value !== undefined) attributes[name] = decodeXmlAttribute(value);
  }
  return attributes;
}

function decodeXmlAttribute(value: string): string {
  return value.replace(/&(quot|apos|#39|lt|gt|amp);/gu, (entity) => {
    switch (entity) {
      case '&quot;':
        return '"';
      case '&apos;':
      case '&#39;':
        return "'";
      case '&lt;':
        return '<';
      case '&gt;':
        return '>';
      case '&amp;':
        return '&';
      default:
        return entity;
    }
  });
}

function escapeXmlAttribute(value: string): string {
  return value
    .replaceAll('&', '&amp;')
    .replaceAll('"', '&quot;')
    .replaceAll("'", '&apos;')
    .replaceAll('<', '&lt;')
    .replaceAll('>', '&gt;');
}

function mapDelimitedBlocks(
  source: string,
  openTag: string,
  closeTag: string,
  transform: (wrapper: string, body: string) => string,
): string {
  let out = '';
  let pos = 0;
  while (pos < source.length) {
    const openIdx = source.indexOf(openTag, pos);
    if (openIdx === -1) break;
    const bodyStart = openIdx + openTag.length;
    const closeIdx = source.indexOf(closeTag, bodyStart);
    if (closeIdx === -1) break;
    const wrapperEnd = closeIdx + closeTag.length;
    out += source.slice(pos, openIdx);
    out += transform(source.slice(openIdx, wrapperEnd), source.slice(bodyStart, closeIdx));
    pos = wrapperEnd;
  }
  return pos === 0 ? source : out + source.slice(pos);
}

function mapSelfClosingMediaTags(
  source: string,
  transform: (mediaTag: string, rawAttributes: string) => string,
): string {
  let out = '';
  let pos = 0;
  while (pos < source.length) {
    const openIdx = source.indexOf('<media', pos);
    if (openIdx === -1) break;
    const afterName = source[openIdx + 6];
    if (afterName === undefined || !/\s/u.test(afterName)) {
      out += source.slice(pos, openIdx + 6);
      pos = openIdx + 6;
      continue;
    }
    const closeIdx = source.indexOf('/>', openIdx + 7);
    const gtIdx = source.indexOf('>', openIdx + 7);
    if (gtIdx === -1) break;
    if (closeIdx === -1 || gtIdx < closeIdx) {
      out += source.slice(pos, gtIdx + 1);
      pos = gtIdx + 1;
      continue;
    }
    out += source.slice(pos, openIdx);
    const rawAttributes = source.slice(openIdx + 6, closeIdx).trim();
    out += transform(source.slice(openIdx, closeIdx + 2), rawAttributes);
    pos = closeIdx + 2;
  }
  return pos === 0 ? source : out + source.slice(pos);
}
