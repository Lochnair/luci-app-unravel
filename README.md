# luci-app-unravel

LuCI pages for [unRAVEL](https://github.com/Lochnair/unravel) status and
configuration. Add and edit named instances in a LuCI dialog with General,
Control law, Reflectors, Output and Observability tabs. Save stages the
instance and its reflector edits together. Each instance has its own
reflector pool files and inline reflectors. Optional settings
sections show their defaults when absent. Saving a changed setting creates
its section. Removing an instance also removes its owned sections.

Requires an unRAVEL build with the OpenWrt converter
(`/usr/libexec/unravel-uci.uc`) and `unravel --config-schema`, from after
unravel PRs 122–124. The status page uses `unravel.<name>` on ubus. Graphs
and the reflector table also depend on the `history` and `reflectors`
methods. Both pages warn about sections and options from earlier formats,
which stop every instance from starting, and link to unravel's migration
notes.

## Script laws

The Control law tab reads a script's options from the script itself,
through `unravel --config-schema --script`, and shows a field for each with
its title, unit, description and default. Values are checked against the
script's bounds and choices before saving. Options left empty stay unset,
so they follow the script's defaults, including when the script changes
them. Enter lists one item per line. Order and repeated values are
preserved. Use a JSON-quoted string for an item containing a line break.
Choosing another script replaces its fields. Options the new script
doesn't declare are listed and removed on save, since unravel won't start
an instance with them. Use **Reload options** after editing a script.

A table option is shown under its title, and stored as one UCI option per
field: `download.delay_ms` is `option download_delay_ms`, as the converter
reads it. Lists of tables, lists of lists, names UCI can't spell and names
that would stand for two options can only be set in a JSON or TOML
configuration. The page lists fields it cannot edit and preserves their
stored values. Rules between options, a script's
`validate` hook, are only checked by unravel when the service is applied.

Only root-owned scripts that only root can write, in
`/usr/share/unravel/laws` or `/etc/unravel`, are read, through the
`luci.unravel` rpcd object (`root/usr/share/rpcd/ucode/luci.unravel`). It
checks the path and runs unravel with a fixed command and an empty
environment; reading the options needs write access to the configuration,
since loading a script runs it. A script elsewhere still works for the
service, but its options are edited as `name = value` lines. A script that
never finishes loading blocks rpcd, as it would block applying the service.

## Layout

```
htdocs/luci-static/resources/
  unravel/common.js        shared law fields, section ownership, legacy checks
  unravel/script.js        script law options from the script's schema
  view/unravel/status.js   service control, graphs and reflectors
  view/unravel/instances.js
root/usr/share/
  luci/menu.d/luci-app-unravel.json   Network → unRAVEL
  rpcd/acl.d/luci-app-unravel.json
  rpcd/ucode/luci.unravel             lists scripts and reads their options
```

## Status

Each running instance publishes `status`, `history` and `reflectors` on
ubus at `unravel.<name>`. The page calls them directly every 2 seconds. An instance without an object is shown as not running.

`status` is fetched for every instance, since the service controls need it.
`history` and `reflectors` are fetched only for the tab on screen. The
graphs come from unravel's ten-minute history, so they survive a reload.
Each direction has three plots on one time axis: the shaper rate with its
base and minimum, the traffic on its own scale, and the delay the law
reports with its threshold. An unravel without `history` gets the current
figures and a note instead of graphs.

## Trying it on a router

```sh
scp -r htdocs/luci-static/resources/* root@router:/www/luci-static/resources/
scp -r root/* root@router:/
ssh root@router 'rm -rf /tmp/luci-*; service rpcd restart'
```

Then reload LuCI and log in again so the new ACL applies. The rpcd plugin
needs `rpcd-mod-ucode` and `ucode-mod-fs`.

## Building

As part of a feed, next to the `unravel` package, with the LuCI feed
installed: `make package/luci-app-unravel/compile`.
