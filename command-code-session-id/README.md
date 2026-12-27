# Command Code session header

A Host-only DSH bundle that sends `CommandCode-Session-Id` on Command Code
model calls.

The Command Code Provider API rejects a proxy request that carries no session
identifier, answering with `session_id_required`. It accepts any stable
printable-ASCII value up to 256 characters, so a conversation-stable id is what
it wants — and DSH already has one: the session id it hands the LLM runtime for
every agent request. This plugin puts that id on the request.

## How it works

The Host entry listens on the `llm-pi-ai/request-headers` waterfall, which runs
for every pi-ai inference call just before the request leaves the harness. For
the `command-code` provider route it sets the header to the current session id,
then returns `next()`. Other provider routes are left untouched.

A request with no harness session id (a call made outside an agent session)
falls back to a UUID generated once per plugin activation, so a conversation
never flaps between values.

If a `CommandCode-Session-Id` header is already present — from the provider
profile's static `headers`, or another listener that ran first — this plugin
leaves it alone. The harness's own attribution headers are applied afterwards
and still win.

## Configuration

The patch row carries optional `config.providers`, a list of DSH provider keys
that need the header. When omitted it defaults to `['command-code']`.

```yaml
- insert:
    - id: command-code-session-id
      name: dsh-command-code-session-id
      config:
        providers: ['command-code']
```

## Install

Install the directory as a bundle (it needs no dependencies and no build step).

```sh
dsh plugin --profile web add "github:ExcitedHumvee/Harness-Plugins#path:/command-code-session-id"
```

Or, for the local checkout, from the repository root:

```sh
node install.mjs
```

You can also install the directory itself as a bundle — in the GUI open the
Plugin Manager and install the local directory, or use `plugin_manager`
`install_bundle` with the directory path.

Bundles are composed at boot, so restart DSH afterwards; the patch reload does
not cover them.

## Limits

- The header is keyed to the harness session, not to a Command Code account or
  billing scope. Changing the harness session id changes the header.
- The fallback UUID belongs to one plugin activation; a DSH restart produces a
  new one for calls made without a session.
- The plugin only adds a header. It cannot add the session id to `/models`
  discovery calls or to `/systemone`, which are not pi-ai inference calls.
