import { getRuntimeRegion, type MavisRegion } from '@mavis/config';
import {
  SigninDayStatus,
  getCurrentSigninStreak,
  type SigninPanel,
} from '@mavis/shared/daily-signin';
import { formatTuiActionFailure, redactTuiSensitiveText } from '../user-facing-failure.js';
import { WEB_ORIGINS } from '../web-origins.js';
import {
  SIGNIN_CREDITS_UNAVAILABLE_MESSAGE,
  TuiDailyCheckinError,
  type TuiDailyCheckinOutcome,
} from './application.js';

const GENERIC_CHECKIN_FAILURE =
  "Couldn't complete daily check-in. Check the connection, then retry /checkin.";

export function resolveTuiDailyCheckinWebUrl(region?: unknown): string {
  const resolvedRegion = resolveTuiDailyCheckinRegion(region);
  return resolvedRegion === 'cn' ? WEB_ORIGINS.cn.prod : WEB_ORIGINS.en.prod;
}

export function formatTuiDailyCheckinGuidance(region?: unknown): string {
  const webUrl = resolveTuiDailyCheckinWebUrl(region);
  return `Daily check-in Credits are claimed in MiniMax Code Desktop or on the web at ${webUrl}.`;
}

export function formatTuiDailyCheckinOutcome(outcome: TuiDailyCheckinOutcome): string {
  const progress = formatProgress(outcome.panel);
  if (outcome.status === 'claimed') {
    return `Checked in: Cycle day ${outcome.dayNo}, +${outcome.points} Credits\n${progress}`;
  }
  if (outcome.status === 'already-claimed') {
    return `Already checked in today.\n${progress}`;
  }
  return `Daily check-in is unavailable right now.\n${progress}`;
}

export function formatTuiDailyCheckinFailure(error: unknown): string {
  if (!(error instanceof TuiDailyCheckinError)) {
    return GENERIC_CHECKIN_FAILURE;
  }
  if (error.kind === 'auth-required' || error.kind === 'account-changed') {
    return redactTuiSensitiveText(error.message).trim() || GENERIC_CHECKIN_FAILURE;
  }
  if (error.kind === 'credits-unavailable') {
    return `Couldn't complete daily check-in: ${SIGNIN_CREDITS_UNAVAILABLE_MESSAGE}`;
  }
  return formatTuiActionFailure(error, {
    summary: "Couldn't complete daily check-in.",
    nextStep: 'Check the connection, then retry /checkin.',
  });
}

function resolveTuiDailyCheckinRegion(region?: unknown): MavisRegion {
  try {
    const candidate = typeof region === 'function' ? (region as () => unknown)() : region;
    if (candidate === 'cn' || candidate === 'en') {
      return candidate;
    }
  } catch {
    // Degrade gracefully when a caller-supplied region getter fails.
  }
  try {
    const runtimeRegion = getRuntimeRegion();
    if (runtimeRegion === 'cn' || runtimeRegion === 'en') {
      return runtimeRegion;
    }
  } catch {
    // Degrade gracefully to Global web origin if config resolution fails.
  }
  return 'en';
}

function formatProgress(panel: SigninPanel): string {
  const streak = getCurrentSigninStreak(panel.days);
  const days = [...panel.days]
    .sort((left, right) => left.day_no - right.day_no)
    .map((day) => (day.status === SigninDayStatus.Claimed ? '✓' : '·'))
    .join(' ');
  return [streak > 0 ? `${streak}-day streak this cycle` : undefined, `This cycle: ${days}`]
    .filter((line): line is string => Boolean(line))
    .join('\n');
}
