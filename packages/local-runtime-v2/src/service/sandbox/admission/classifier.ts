const HEAVY_BUILD_OR_TEST_PATTERN =
  /(?:^|[;&|()\s"'`/\\])(?:tsc|tsgo|vitest|jest|webpack|rspack|turbopack|msbuild|gradlew?)(?:\.exe|\.cmd|\.ps1)?(?=$|[\s;&|)"'`])|(?:^|[;&|()\s"'`/\\])(?:vite|next)\s+build\b|(?:^|[;&|()\s"'`/\\])cargo\s+(?:build|check|test|clippy)\b|(?:^|[;&|()\s"'`/\\])(?:mvn|go)\s+(?:compile|package|test|build)\b|(?:^|[;&|()\s"'`/\\])(?:pnpm|npm|yarn|bun)\s+(?:(?:--[\w-]+(?:=[^\s]+|\s+[^\s-]+)?\s+)*)(?:run\s+)?(?:build|typecheck|typecheck:ci|test|check)(?=$|[\s;&|)"'`])/iu;

export function isHeavyCompileOrTestCommand(command: string): boolean {
  if (!command || command.length > 16_384) return false;
  return HEAVY_BUILD_OR_TEST_PATTERN.test(command);
}
