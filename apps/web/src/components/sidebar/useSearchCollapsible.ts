import { useState } from "react";

/**
 * Tracks a collapsible sidebar section's expanded state.
 * Auto-expands when a search begins so matching results are visible, while still
 * allowing the user to collapse/expand during search without mutating their
 * non-search preference.
 */
export function useSearchCollapsible(defaultExpanded: boolean, isSearching: boolean) {
  const [expanded, setExpanded] = useState(defaultExpanded);
  const [searchExpanded, setSearchExpanded] = useState(true);
  const [wasSearching, setWasSearching] = useState(isSearching);

  if (isSearching !== wasSearching) {
    setWasSearching(isSearching);
    if (isSearching) {
      setSearchExpanded(true);
    }
  }

  const isExpanded = isSearching ? searchExpanded : expanded;
  const toggleExpanded = () => {
    if (isSearching) {
      setSearchExpanded((value) => !value);
    } else {
      setExpanded((value) => !value);
    }
  };

  return { isExpanded, toggleExpanded } as const;
}
