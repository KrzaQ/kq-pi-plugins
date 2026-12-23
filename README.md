# kq-pi-plugins

Plugins for the pi coding agent (https://pi.dev). Each directory is one
plugin.

- `censor/`: a permission gate. It checks every tool call with fixed rules
  and a classifier model, and asks the user about the rest.
- `web/`: the tools `web_search` and `web_fetch`.
- `tasks/`: background tasks for `bash`.
- `statusline/`: a footer with the directory, the model and the context use.
- `rules/`: loads `rules/*.md` from pi's agent directory into the system
  prompt.
- `subagent/`: pi's example subagent extension, copied unchanged.

`censor/` and `web/` come from the repositories `pi-censor` and `pi-web`,
with their history.
