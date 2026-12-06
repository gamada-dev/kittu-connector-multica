# multica plugin (kittu-connector-multica, RETIRED): a Kittu job becomes an issue in a Multica project, assigned to the workspace's squad (by name, default Dev); only the squad leader's comments count.
# The Multica workspace and project are per route (the `route` line's workspace= and project=), not settings here. The values below are set by the Kittu instance in its
# connector/instance/<connector-name>.conf (in this template they are REPLACE_ placeholders; the render refuses one left). Token or URL unset on a machine = the kind is not offered there.
# The Multica server's public origin (https, no path), e.g. https://multica.example.com
MULTICA_URL=REPLACE_MULTICA_URL
# The squad each new issue is assigned to, looked up by name in each route's workspace (optional; Dev when unset).
# MULTICA_SQUAD_NAME=Dev
# The personal access token of the Multica member the connector acts as (a secret): never its value, only a 1Password reference to it (op://<vault>/<item>/<field>; Kittu requires vault Kittu).
MULTICA_TOKEN=op://REPLACE_VAULT/REPLACE_ITEM/REPLACE_FIELD
