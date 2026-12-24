Adds `jcode` to the audit event's `harness` value (`inf:work:browser-event`'s `audit` kind) for a Jcode session's failed turns and shell commands (docs/audit-stream.md, docs/usage-report.md).
A computer that runs work crosses an audit event whose harness is `jcode` only to a home that lists this change, so an older home's strict schema never receives that value, while its own managed collector still receives it.
A collector that reads `infinitary.harness` receives the new harness value on records from Jcode sessions.
