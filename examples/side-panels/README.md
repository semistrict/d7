# Example side panels

Each folder is a [Flamingo](https://flamingo.semistrict.com) page to show beside a thread. See [Side panels](../../docs/user/side-panels.md) for what they can do.

To use one, ask the agent in a thread that has the Flamingo MCP server:

> Publish examples/side-panels/launch-checklist with Flamingo and open it as a side panel.

- **[launch-checklist](launch-checklist/index.html)**: a list you and the agent work through together. It shows live data, three tools for the agent, and a prompt the page suggests.

By default only the owners of a page's database can change its data, and the rest of the organization can look. To let teammates check items off, add this to the database's rules:

```
match /items/{itemId} {
  allow create, update: if request.auth != null && request.auth.token.flamingo.org_member == true;
}
```

Flamingo stamps each record with who created and last changed it (`createdBy`, `updatedBy`).
