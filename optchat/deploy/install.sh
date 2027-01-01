#!/usr/bin/env bash
# Sets up Optchat's OpenAI endpoint in a fresh Debian or Ubuntu container (a Proxmox LXC, for example), as root.
# The agent gets the whole container: it runs as root and can install what it needs.
#
#   bash install.sh            # again later to update: pulls the repository and restarts the service
set -euo pipefail

REPO=${OPTCHAT_REPO:-https://github.com/mrexodia/toilet-pi}
APP=/opt/toilet-pi
HOME_DIR=/root/helper
ENV_FILE=/etc/optchat/openai.env

[ "$(id -u)" = 0 ] || { echo "run as root" >&2; exit 1; }

apt-get update
apt-get install -y --no-install-recommends ca-certificates curl git jq openssl
if ! command -v node >/dev/null || [ "$(node -p 'process.versions.node.split(".").map(Number).reduce((a, b, i) => a + b * [1e6, 1e3, 1][i], 0) >= 22019000')" != true ]; then
	curl -fsSL https://deb.nodesource.com/setup_22.x | bash -
	apt-get install -y nodejs
fi
command -v wrangler >/dev/null || npm install -g wrangler

if [ -d "$APP/.git" ]; then git -C "$APP" pull --ff-only; else git clone "$REPO" "$APP"; fi
(cd "$APP" && npm ci --omit=dev --omit=peer --ignore-scripts)
(cd "$APP/optchat" && npm ci --omit=dev --ignore-scripts)
# pi itself, the same version as optchat's, for `/login` and pi's model settings.
ln -sf "$APP/optchat/node_modules/.bin/pi" /usr/local/bin/pi

if [ ! -d "$HOME_DIR" ]; then
	mkdir -p "$HOME_DIR"
	cp -r "$APP/optchat/examples/helper-home/." "$HOME_DIR/"
	install -m 600 /dev/null "$HOME_DIR/.env"   # the keys the user pastes into the chat, saved by the agent
	mkdir -p "$HOME_DIR/projects"
fi

if [ ! -f "$ENV_FILE" ]; then
	mkdir -p "$(dirname "$ENV_FILE")"
	umask 077
	cat > "$ENV_FILE" <<CONF
# The endpoint's bearer key: give the same one to Open WebUI.
OPTCHAT_OPENAI_KEY=$(openssl rand -hex 24)
# OPTCHAT_OPENAI_PORT=8080
CONF
	umask 022
fi

cp "$APP/optchat/deploy/optchat-openai.service" /etc/systemd/system/
systemctl daemon-reload
systemctl enable optchat-openai >/dev/null
if [ -f "$HOME_DIR/optchat.json" ]; then
	systemctl restart optchat-openai
	echo "Restarted. Logs: journalctl -u optchat-openai -f"
else
	cat <<NEXT

Installed. Before the first start:
  1. Log in to the agent's model provider: run pi, then /login, and pick the provider (DeepSeek, Z.ai, ...).
     It is saved in /root/.pi/agent/auth.json. For a browser login on this headless container, open the link
     elsewhere and paste the final redirect URL back into pi.
  2. Pick the models:
       node $APP/optchat/main.ts --home $HOME_DIR setup
     (no hub: answer 'none' for the session name, leave the connect URL empty, and say no to the hub login)
  3. systemctl start optchat-openai; journalctl -u optchat-openai -f
  4. In Open WebUI: Admin > Connections > OpenAI: http://<this container>:8080/v1 with OPTCHAT_OPENAI_KEY from $ENV_FILE
NEXT
fi
