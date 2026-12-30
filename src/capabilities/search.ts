import type {
  CapabilityCatalogView,
  CapabilityEntryView,
  CapabilitySearchFilter,
  CapabilitySearchMatch,
} from "../shared/types.js";

function normalizeText(value: string): string {
  return value.trim().toLowerCase().replace(/\s+/g, " ");
}

function tokenizeQuery(query: string): string[] {
  const normalized = normalizeText(query);
  if (!normalized) {
    return [];
  }
  return normalized.split(" ").filter((t) => t.length > 0);
}

function scoreField(haystack: string, token: string, exactBonus: number, containsBonus: number): number {
  const norm = normalizeText(haystack);
  if (!norm) return 0;
  if (norm === token) return exactBonus;
  if (norm.includes(token)) return containsBonus;
  return 0;
}

function matchEntryAgainstTokens(
  entry: CapabilityEntryView,
  fullQuery: string,
  tokens: string[],
): { score: number; matchedFields: string[] } | null {
  const matchedFieldSet = new Set<string>();
  let totalScore = 0;

  // Phrase bonus for exact multi-word model aliases such as "Nano Banana" or "Gemini Decision"
  if (tokens.length > 1) {
    if (entry.modelAliases.some((a) => normalizeText(a) === fullQuery)) {
      totalScore += 120;
      matchedFieldSet.add("modelAliases");
    } else if (entry.modelAliases.some((a) => normalizeText(a).includes(fullQuery))) {
      totalScore += 80;
      matchedFieldSet.add("modelAliases");
    }
    if (normalizeText(entry.title).includes(fullQuery)) {
      totalScore += 90;
      matchedFieldSet.add("title");
    }
  }

  for (const token of tokens) {
    let tokenScore = 0;

    const idScore = scoreField(entry.id, token, 75, 40);
    if (idScore > 0) {
      tokenScore += idScore;
      matchedFieldSet.add("id");
    }

    const titleScore = scoreField(entry.title, token, 100, 60);
    if (titleScore > 0) {
      tokenScore += titleScore;
      matchedFieldSet.add("title");
    }

    let aliasScore = 0;
    for (const alias of entry.modelAliases) {
      aliasScore = Math.max(aliasScore, scoreField(alias, token, 95, 58));
    }
    if (aliasScore > 0) {
      tokenScore += aliasScore;
      matchedFieldSet.add("modelAliases");
    }

    let modelScore = 0;
    for (const model of entry.models) {
      modelScore = Math.max(modelScore, scoreField(model, token, 80, 48));
    }
    if (modelScore > 0) {
      tokenScore += modelScore;
      matchedFieldSet.add("models");
    }

    let tagScore = 0;
    for (const tag of entry.purposeTags) {
      tagScore = Math.max(tagScore, scoreField(tag, token, 90, 50));
    }
    if (tagScore > 0) {
      tokenScore += tagScore;
      matchedFieldSet.add("purposeTags");
    }

    const subtitleScore = scoreField(entry.subtitle, token, 45, 30);
    if (subtitleScore > 0) {
      tokenScore += subtitleScore;
      matchedFieldSet.add("subtitle");
    }

    const platformScore = scoreField(entry.platformLabel, token, 65, 35);
    if (platformScore > 0) {
      tokenScore += platformScore;
      matchedFieldSet.add("platform");
    }

    const ioText = [...entry.inputs, ...entry.outputs].join(" ");
    const ioScore = scoreField(ioText, token, 35, 18);
    if (ioScore > 0) {
      tokenScore += ioScore;
      matchedFieldSet.add("io");
    }

    if (entry.channelDisclaimer) {
      const disclaimerScore = scoreField(entry.channelDisclaimer, token, 25, 12);
      if (disclaimerScore > 0) {
        tokenScore += disclaimerScore;
        matchedFieldSet.add("channelDisclaimer");
      }
    }

    // Every token must match at least one field (AND semantics for precision)
    if (tokenScore === 0) {
      return null;
    }
    totalScore += tokenScore;
  }

  return {
    score: totalScore,
    matchedFields: Array.from(matchedFieldSet),
  };
}

/**
 * Searches capabilities across all 3 platforms by purpose, Chinese/English keywords,
 * or model aliases. Same-name models (e.g. Nano Banana on AI Studio & Flow) are
 * ALWAYS returned side-by-side unless the caller explicitly filters by `platform`.
 */
export function searchCapabilities(
  catalogOrEntries: CapabilityCatalogView | readonly CapabilityEntryView[],
  query?: string | null,
  filters?: CapabilitySearchFilter,
): CapabilitySearchMatch[] {
  const entries = Array.isArray(catalogOrEntries)
    ? catalogOrEntries
    : (catalogOrEntries as CapabilityCatalogView).entries;

  const filtered = entries.filter((entry) => {
    if (filters?.platform && entry.platform !== filters.platform) {
      return false;
    }
    if (filters?.actionKind && entry.actionKind !== filters.actionKind) {
      return false;
    }
    if (filters?.onlyDirect && !entry.canRunDirect) {
      return false;
    }
    if (filters?.readinessState && entry.readinessState !== filters.readinessState) {
      return false;
    }
    return true;
  });

  const normalizedQuery = normalizeText(query ?? "");
  const tokens = tokenizeQuery(query ?? "");
  if (tokens.length === 0) {
    return filtered.map((entry) => ({
      entry,
      score: 1,
      matchedFields: [],
    }));
  }

  const matches: Array<CapabilitySearchMatch & { originalIndex: number }> = [];
  for (let i = 0; i < filtered.length; i += 1) {
    const entry = filtered[i]!;
    const result = matchEntryAgainstTokens(entry, normalizedQuery, tokens);
    if (result) {
      matches.push({
        entry,
        score: result.score,
        matchedFields: result.matchedFields,
        originalIndex: i,
      });
    }
  }

  matches.sort((a, b) => {
    if (b.score !== a.score) {
      return b.score - a.score;
    }
    return a.originalIndex - b.originalIndex;
  });

  return matches.map(({ entry, score, matchedFields }) => ({
    entry,
    score,
    matchedFields,
  }));
}

export function findSameNameConflicts(
  catalog: CapabilityCatalogView,
  entries: readonly CapabilityEntryView[],
): Array<{ alias: string; matchedIds: string[]; note: string }> {
  const ids = new Set(entries.map((e) => e.id));
  const conflicts: Array<{ alias: string; matchedIds: string[]; note: string }> = [];
  for (const group of catalog.sameNameGroups) {
    const matchedIds = group.entryIds.filter((id) => ids.has(id));
    if (matchedIds.length >= 2) {
      conflicts.push({
        alias: group.alias,
        matchedIds,
        note: group.note,
      });
    }
  }
  return conflicts;
}
