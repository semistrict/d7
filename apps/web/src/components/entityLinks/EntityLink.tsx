import { IssueLink, type IssueLinkProps } from "./IssueLink";
import { PullRequestLink, type PullRequestLinkProps } from "./PullRequestLink";
import { ThreadLink, type ThreadLinkProps } from "./ThreadLink";
import { WorkstreamItemLink, type WorkstreamItemLinkProps } from "./WorkstreamItemLink";
import { WorkstreamLink, type WorkstreamLinkProps } from "./WorkstreamLink";

export type EntityLinkProps =
  | ({ readonly kind: "pull-request" } & PullRequestLinkProps)
  | ({ readonly kind: "issue" } & IssueLinkProps)
  | ({ readonly kind: "thread" } & ThreadLinkProps)
  | ({ readonly kind: "workstream" } & WorkstreamLinkProps)
  | ({ readonly kind: "workstream-item" } & WorkstreamItemLinkProps);

/**
 * Unified link & hover-preview framework for all special entity types across every UI surface:
 * pull requests, issues, threads, workstreams, and workstream items (tasks/checks/notes).
 *
 * Every call site gets the entity's canonical hover preview card, panel preloading, and navigation
 * behavior automatically. Use `<EntityLink kind="..." ... />` or the typed facades exported below.
 */
export function EntityLink(props: EntityLinkProps) {
  switch (props.kind) {
    case "pull-request": {
      const { kind: _kind, ...rest } = props;
      return <PullRequestLink {...rest} />;
    }
    case "issue": {
      const { kind: _kind, ...rest } = props;
      return <IssueLink {...rest} />;
    }
    case "thread": {
      const { kind: _kind, ...rest } = props;
      return <ThreadLink {...rest} />;
    }
    case "workstream": {
      const { kind: _kind, ...rest } = props;
      return <WorkstreamLink {...rest} />;
    }
    case "workstream-item": {
      const { kind: _kind, ...rest } = props;
      return <WorkstreamItemLink {...rest} />;
    }
  }
}

export {
  IssueLink,
  PullRequestLink,
  ThreadLink,
  WorkstreamItemLink,
  WorkstreamLink,
  type IssueLinkProps,
  type PullRequestLinkProps,
  type ThreadLinkProps,
  type WorkstreamItemLinkProps,
  type WorkstreamLinkProps,
};
