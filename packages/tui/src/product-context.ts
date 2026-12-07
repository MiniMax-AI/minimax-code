export const MINIMAX_CODE_DEFAULT_AGENT_NAME = 'mavis';
/** Bunny 产品 Agent；交互式 TUI 通过 --bunny 或 MCODE_TUI_DEFAULT_AGENT=bunny 显式 opt-in。 */
export const BUNNY_TUI_AGENT_NAME = 'bunny';

export interface TuiProductContext {
  surface: 'cli' | 'tui' | 'headless';
  defaultAgentName: string;
}

export function createTuiProductContext(
  surface: TuiProductContext['surface'],
  overrides: Partial<Pick<TuiProductContext, 'defaultAgentName'>> = {},
): TuiProductContext {
  return {
    surface,
    defaultAgentName:
      overrides.defaultAgentName ??
      (surface === 'tui' ? readTuiDefaultAgentName() : MINIMAX_CODE_DEFAULT_AGENT_NAME),
  };
}

function readTuiDefaultAgentName(): string {
  const value = process.env.MCODE_TUI_DEFAULT_AGENT;
  if (value === undefined) return MINIMAX_CODE_DEFAULT_AGENT_NAME;
  const agentName = value.trim();
  if (agentName !== MINIMAX_CODE_DEFAULT_AGENT_NAME && agentName !== BUNNY_TUI_AGENT_NAME) {
    throw new Error('MCODE_TUI_DEFAULT_AGENT must be mavis or bunny. Unset it to use the default.');
  }
  return agentName;
}
