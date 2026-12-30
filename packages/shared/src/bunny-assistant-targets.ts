// 草稿中只有名称。让选择器和 Bunny 的目标名单使用同一个名称，完整 ref 仍由名单提供。
export function labelAssistantTargets<T extends { ref: string; name: string }>(targets: T[]): T[] {
  const names = new Set<string>();
  const duplicates = new Set<string>();
  for (const { name } of targets) {
    if (names.has(name)) duplicates.add(name);
    names.add(name);
  }
  if (!duplicates.size) return targets;

  return targets.map((target) => {
    const { name, ref } = target;
    if (!duplicates.has(name)) return target;
    for (let length = 6; length < ref.length; length++) {
      const prefix = ref.slice(0, length);
      const label = `${name} · ${prefix}`;
      if (names.has(label)) continue;
      const ambiguous = targets.some(
        (other) => other.name === name && other.ref !== ref && other.ref.startsWith(prefix),
      );
      if (!ambiguous) return { ...target, name: label };
    }
    return { ...target, name: `${name} · ${ref}` };
  });
}
