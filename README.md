# dsh-op-feishu

A [DeepSeek Harness](https://www.npmjs.com/package/@deepseek-ai/dsh) plugin for Feishu / Lark. It installs the
official `lark-cli`, signs it in as **your own** Feishu account, and gives the agent read-only tools for
reconstructing an event timeline out of a group chat — an incident, a release, a customer escalation.

```text
你：帮我梳理「XX 故障应急」群里 12 月 1 日那次现网事故的时间线
DSH：feishu_chats → feishu_messages → 带时间与发言人的时间线
```

Because it authorizes as the signed-in user instead of a bot, it reads exactly the groups you can already read,
and it does not need an administrator to approve a bot scope first.

## Install

Requires Node.js >= 20.3 and DSH `^0.2.2-rc.3` (verified on `0.2.2-rc.3` and `0.2.3-alpha.3`).

```text
Settings > Plugins > Add plugin > dsh-op-feishu
```

or from a terminal:

```bash
dsh plugin --profile <profile> add dsh-op-feishu
```

then enable **Feishu CLI** on the Plugins page.

## Setup

Where the profile provides the CLI account panel, everything runs from this plugin's row in
**Settings > Plugins > Feishu CLI**:

1. **Install CLI** downloads `lark-cli` for the current platform into `~/.dsh-feishu-cli` and verifies the
   vendor's published SHA-256 checksum. It is a one-time step of a few minutes; the page stays on
   *installing* until it finishes, and only one account action runs at a time, so wait for it instead of
   clicking again.
2. **Initialize** opens a Feishu page in the browser to set up app credentials — by default it creates a new
   app; run `lark-cli config init --app-id <id> --app-secret-stdin` first to reuse an existing one, and this
   step is then skipped. Device authorization needs no callback URL and no public endpoint.
3. **Sign in** authorizes the scopes as your own account.

The check the page runs on its own never downloads anything: it only reports which of these steps is next.

**Sign in never fabricates success.** The row reports *Signed in* only when `lark-cli auth status` actually
returns a signed-in account. A failed or cancelled step leaves the account in its previous state and prints
the CLI's own reason under the status line, so *Sign in* before *Initialize* tells you to initialize app
credentials instead of pretending to be signed in.

On a DSH release without that panel, the `feishu_setup` tool does the same work: `action: status` reports what is
missing, `install` downloads the CLI, `configure` and `login` each return a Feishu URL to open, and the same
action called again reports the outcome.

If `lark-cli` is already installed and signed in on the machine, the plugin **reuses that account** — `lark-cli`
keeps its configuration in `~/.lark-cli`, which this plugin deliberately does not isolate.

## Tools

Read-only, no confirmation needed:

| Tool | Purpose |
|---|---|
| `feishu_chats` | Resolve a group name to its `chat_id`, or list the groups you are in |
| `feishu_messages` | Read one group in chronological order as compact Markdown, with sender and time |
| `feishu_message_search` | Search messages across groups by keyword and time range |
| `feishu_setup` | Install, configure, and sign in when the Plugins page has no account panel |
| `feishu_app_list` | List the configured apps, the active one, and whether it has a signed-in user |

Writes, each confirmed by the user before it runs:

| Tool | Purpose |
|---|---|
| `feishu_doc_write` | Create a Feishu document from Markdown, or append Markdown to one |
| `feishu_base_append` | Append rows to a Base table, such as one row per timeline event |
| `feishu_task_create` | Create a task per follow-up, with an optional assignee and due date |
| `feishu_app_use` | Switch lark-cli, and therefore this plugin, to another configured app |
| `feishu_app_add` | Add an existing app by App ID and secret, so a company-issued app can be reused |

Every write call goes through the platform approval flow first: the prompt names the exact
target and size, such as *create a document titled "…" with 1 842 characters in your own space*.
Denying it cancels the call, and a deployment without an approval answerer denies writes
instead of running them silently.

## Limitations

- Reading a group's history needs Feishu's group-message scope. The device flow authorizes your own account, but
  your organization may still have to approve that scope for the app.
- The CLI keeps its configuration and tokens in `~/.lark-cli`; removing the plugin leaves them in place.
- The installer pins a CLI version. Changing `DSH_FEISHU_CLI_VERSION` only takes effect after the existing binary
  at `~/.dsh-feishu-cli/bin/lark-cli` is deleted, because the plugin only checks that it exists.
- `lark-cli` supports named profiles; the plugin uses the machine's active profile and never switches it.
- Disabling or removing the plugin stops any browser step it still has running, so no `lark-cli`
  process is left behind waiting for a page you closed.
- Downloads go through `curl` when available and through `fetch` otherwise. A network that allows neither leaves
  the plugin without a binary, and `feishu_setup` reports the download failure.
- Writing back to Feishu (sending a message, creating a doc) is left to the agent running `lark-cli` in a shell,
  not exposed as a tool.

## Environment variables

| Variable | Default | Meaning |
|---|---|---|
| `DSH_FEISHU_CLI_VERSION` | `1.0.100` | lark-cli release to install |
| `DSH_FEISHU_CLI_DIR` | `~/.dsh-feishu-cli` | Where the binary lives |
| `DSH_FEISHU_SCOPES` | the five read scopes below | Comma-separated scopes requested when signing in |
| `DSH_FEISHU_DOMAINS` | unset | Ask for whole domains instead, e.g. `im,docs`; the CLI expands each to every scope it knows |

## Permissions

Signing in requests only the scopes this plugin's tools call, because **every requested scope must also be
enabled for the app in the Feishu developer console** — asking for more than the app has produces
*insufficient permission* at sign-in:

| Scope | Why |
|---|---|
| `im:chat:read` | List and search the chats you belong to |
| `im:message:readonly` | Read one chat's messages |
| `im:message.group_msg:get_as_user` | Read group messages as you, which is how a group is read |
| `search:message` | `feishu_message_search` |
| `offline_access` | Refresh tokens, so a restart does not need a new sign-in |
| `docx:document:create` | `feishu_doc_write`, creating a document |
| `docx:document:readonly` | Locating the insertion point when appending |
| `docx:document:write_only` | `feishu_doc_write`, appending to a document |

Sender names arrive inside each message, so no contact scope is needed. The Base and task tools need
`base:record:create` and `task:task:write`, which are **not** requested by default; add them with
`DSH_FEISHU_SCOPES` once the app has them enabled, for example:

```powershell
$env:DSH_FEISHU_SCOPES = (@('offline_access','im:chat:read','im:message:readonly',
  'im:message.group_msg:get_as_user','search:message','docx:document:create',
  'docx:document:readonly','docx:document:write_only','base:record:create',
  'task:task:write') -join ',')
```

## Switching apps

`lark-cli` keeps every configured app in `~/.lark-cli/config.json` (an `apps` array) with that app's own
sign-in state, so several can coexist and switching costs no re-authorization. The plugin runs whatever app
is active and never passes `--profile`, so a switch applies on the next check whether it came from a tool or
from the terminal.

Ask the agent to *list my Feishu apps* and *switch to the work app*, or do it directly:

```bash
exe="$HOME/.dsh-feishu-cli/bin/lark-cli"     # Windows: %USERPROFILE%\.dsh-feishu-cli\bin\lark-cli.exe

# add a second app and switch to it
echo "SECRET" | & $exe profile add --name work --app-id cli_xxxxxxxx --app-secret-stdin --use

$exe profile list        # which apps exist, which is active
$exe profile use work    # switch
$exe profile use -       # toggle back to the previous one
```

To overwrite the current app instead of adding one, run `config init --app-id <id> --app-secret-stdin`.

## License

MIT
