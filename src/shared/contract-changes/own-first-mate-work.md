# A computer with its own first mate can run work

A computer that joined to control only, beside a first mate of its own, says with the new request `inf:devices:runs-work`, and the user it runs as, that it can run work too.
The home lists it as a computer that controls and runs work, with Can take work on, and answers `runs: true`; it answers `runs: false` for any other computer and changes nothing.
A window sends `inf:devices:runs-work` only to a home that lists this change; a home from before never hears it, and the computer stays one that only controls.
`inf:devices:first-mates` gains the optional `joinRunsWork`: a join here keeps the other first mates and runs the new one's work.
