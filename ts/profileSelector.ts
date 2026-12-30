export function matchProfile<T extends { alias: string; email?: string }>(
  registry: { selected: string | null; profiles: T[] },
  query: string | undefined,
  provider: "Claude" | "Codex",
) {
  if (query === undefined && registry.selected === null) return;
  const part = query?.trim().toLowerCase();
  if (part === "") throw new Error("Empty " + provider + " profile selector");
  const matches = registry.profiles.filter((a) =>
    part === undefined
      ? a.alias === registry.selected
      : a.alias.toLowerCase().includes(part) || a.email?.toLowerCase().includes(part),
  );
  if (!matches.length)
    throw new Error(
      "No matching " +
        provider +
        " profile. Run ay auth profiles " +
        provider.toLowerCase() +
        " list",
    );
  if (matches.length !== 1)
    throw new Error("Ambiguous " + provider + " profile. Use a more specific email or alias");
  return matches[0]!;
}
