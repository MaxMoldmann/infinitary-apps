Adds an optional `workingBranch` to what a repository's own settings file sets (`RepoView.fileSettings.settings` and its `pending` change), and an optional `workingBranch` to the app's own saved values beneath it (`fileSettings.saved`).
A project's `workingBranch` already reads the value in effect, so a home with the change sends the file's branch there while the file sets one.
A home without the change reads a settings file naming `workingBranch` as faulty and keeps the settings it last applied, so a view shows the project's own Working branch as before.
A view without the change lists only the settings it knows, so it shows the file's branch in the Working branch field, and the home refuses a save of it, naming the file.
