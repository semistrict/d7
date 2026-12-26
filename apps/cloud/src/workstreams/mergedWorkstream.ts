interface MergedPart {
  readonly title: string;
  readonly goal: string;
  readonly projectRepos: ReadonlyArray<string>;
  readonly participantUserIds: ReadonlyArray<string>;
  readonly participantTeamIds: ReadonlyArray<string>;
}

/** What the first workstream has once the others are merged into it. */
export function mergedWorkstream(parts: ReadonlyArray<MergedPart>) {
  const union = (pick: (part: MergedPart) => ReadonlyArray<string>) => [
    ...new Set(parts.flatMap(pick)),
  ];
  const goals = parts.filter(
    ({ goal }, index) =>
      goal.trim() !== "" && parts.findIndex((other) => other.goal.trim() === goal.trim()) === index,
  );
  return {
    goal: goals[0]?.goal ?? "",
    /** Kept as notes, so that no goal is lost. */
    otherGoals: goals.slice(1).map(({ title, goal }) => ({ title, goal })),
    projectRepos: union(({ projectRepos }) => projectRepos),
    participantUserIds: union(({ participantUserIds }) => participantUserIds),
    participantTeamIds: union(({ participantTeamIds }) => participantTeamIds),
  };
}
