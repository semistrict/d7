interface NamedTool {
  readonly name: string;
  readonly description: string;
}

export const searchTerms = (query: string): Array<string> =>
  query
    .toLowerCase()
    .split(/[^a-z0-9_]+/u)
    .filter(Boolean);

const matchesNameSegment = (name: string, term: string): boolean => {
  let start = 0;
  while (start <= name.length - term.length) {
    const index = name.indexOf(term, start);
    if (index === -1) return false;
    const beforeOk = index === 0 || name[index - 1] === "_";
    const afterIndex = index + term.length;
    const afterOk = afterIndex === name.length || name[afterIndex] === "_";
    if (beforeOk && afterOk) return true;
    start = index + 1;
  }
  return false;
};

/** Whether a word starts with the term, so that "review" finds "code reviews" but not "preview". */
const startsWord = (text: string, term: string): boolean => {
  for (let at = text.indexOf(term); at !== -1; at = text.indexOf(term, at + 1)) {
    if (at === 0 || !/[a-z0-9]/u.test(text[at - 1]!)) return true;
  }
  return false;
};

const score = (tool: NamedTool, terms: ReadonlyArray<string>) => {
  const name = tool.name.toLowerCase();
  const description = tool.description.toLowerCase();
  let total = 0;
  for (const term of terms) {
    if (term === name) total += 100;
    else if (matchesNameSegment(name, term)) total += 10;
    else if (startsWord(name, term)) total += 3;
    else if (startsWord(description, term)) total += 2;
    else if (name.includes(term) || description.includes(term)) total += 1;
  }
  return total;
};

const startsWithTerm = (tool: NamedTool, terms: ReadonlyArray<string>) =>
  terms.some((term) => tool.name.toLowerCase().startsWith(term));

/** The tools any term matches, best first; a name that starts with a term wins a tie. */
export const matchTools = <T extends NamedTool>(
  tools: ReadonlyArray<T>,
  terms: ReadonlyArray<string>,
): Array<T> =>
  tools
    .map((tool) => ({ tool, score: score(tool, terms), prefixed: startsWithTerm(tool, terms) }))
    .filter((match) => match.score > 0)
    .sort((a, b) => b.score - a.score || Number(b.prefixed) - Number(a.prefixed))
    .map((match) => match.tool);
