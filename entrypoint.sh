#!/bin/bash
# Runs nginx (web client, game data and WebSocket proxy on port 8080), the
# WebSocket-to-UDP bridge, the admin page's service and the game server side
# by side. If any of them exits, the container exits with it; the game server
# alone is started again when the admin page switches the game.
#
# Two modes, chosen by what is mounted at /data:
#   demo  nothing there: the Quake III demo and point release the image carries.
#   full  your own game data, as /data/baseq3/pak0.pk3 to pak8.pk3, optionally
#         with Team Arena (/data/missionpack) and mods (/data/<mod>).
# FS_GAME picks the mod to run. Mods that come with the image (goliath) run in
# both modes; others need full mode. A mod in /data replaces the image's own.
set -euo pipefail

# Until the servers run, a stop request simply ends this script. Without a
# handler the signal would be dropped, as this is the container's first process.
trap 'exit 143' TERM INT

DATA=/data
GAME=${FS_GAME:-baseq3}
# What the web server offers under /assets/, rebuilt at every start.
WWW=/quakejs/base/.www
# Mods the image carries, next to the demo's game data.
BUILTIN=/srv/www/assets
BUILTIN_MODS=(goliath)

builtin() {
    local mod
    for mod in "${BUILTIN_MODS[@]}"; do [ "$mod" = "$1" ] && return 0; done
    return 1
}

if [ -f "$DATA/baseq3/pak0.pk3" ]; then
    MODE=full
else
    MODE=demo
fi

# Whether a game can be played: a plain directory name, and either one the
# image carries or, with your own game data, a directory in /data.
playable() {
    case "$1" in
        */* | .* | '') echo "FS_GAME must be a plain directory name, not \"$1\"" >&2; return 1 ;;
    esac
    if [ "$1" != baseq3 ] && ! builtin "$1"; then
        [ "$MODE" = full ] || { echo "FS_GAME=$1 needs your own game data at $DATA/baseq3" >&2; return 1; }
        [ -d "$DATA/$1" ] || { echo "FS_GAME=$1, but $DATA/$1 does not exist" >&2; return 1; }
    fi
}
playable "$GAME" || exit 1

# Gather all game data in one directory tree, as the web client does: links to
# the paks, and in demo mode the paks out of id's installers, which the image
# carries intact. The server also keeps its own files here.
cd /quakejs/base
rm -rf "$WWW"
mkdir -p "$WWW"
if [ "$MODE" = demo ]; then
    cp -rsf /srv/www/assets/*/ .
    tail -n +165 /srv/www/assets/linuxq3ademo-1.11-6.x86.gz.sh |
        tar -xzf - --warning=no-alone-zero-block demoq3/pak0.pk3
    tail -n +356 /srv/www/assets/linuxq3apoint-1.32b-3.x86.run | tar -xzf - --wildcards 'baseq3/pak?.pk3'
    ln -s /srv/www/assets "$WWW/assets"
else
    # Every directory under /data with paks in it is a game directory: offer
    # its paks, and nothing else from it, to the web client and the server.
    # /data/optional is not a game directory: its paks add to baseq3 (high-
    # resolution textures, say), and each player chooses whether to load them.
    # The server has them too, so that pure servers let players use them.
    mkdir "$WWW/assets"
    for dir in "$DATA"/*/; do
        name=$(basename "$dir")
        case "$name" in .*) continue ;; esac
        if [ "$name" = optional ]; then
            mkdir -p baseq3 "$WWW/assets/optional"
            find "$dir" -maxdepth 1 -type f -iname '*.pk3' -exec ln -sf {} baseq3/ \; \
                -exec ln -sf {} "$WWW/assets/optional/" \;
            continue
        fi
        paks=$(find "$dir" -maxdepth 1 -type f -iname '*.pk3' | sort)
        [ -n "$paks" ] || continue
        mkdir -p "$name" "$WWW/assets/$name"
        while IFS= read -r pak; do
            ln -sf "$pak" "$name/"
            ln -sf "$pak" "$WWW/assets/$name/"
        done <<< "$paks"
        # Some mods read settings files of their own from their directory
        # (Bid For Power's bfp_server.cfg, say). Only the server gets those.
        find "$dir" -maxdepth 1 -type f -iname '*.cfg' ! -name q3config-default.cfg -exec ln -sf {} "$name/" \;
        # The settings new players of this game start with: a mod may kick
        # players who do not use one of its own player models, for one.
        if [ -f "$dir/q3config-default.cfg" ]; then
            ln -sf "$dir/q3config-default.cfg" "$WWW/assets/$name/"
        fi
        # A licence of its own (Team Arena's, say), shown below the game's.
        [ -f "$dir/eula.txt" ] && ln -sf "$dir/eula.txt" "$WWW/assets/$name/eula.txt"
    done
    # The image's own mods, unless /data has its own of the same name.
    for mod in "${BUILTIN_MODS[@]}"; do
        [ -d "$DATA/$mod" ] && continue
        mkdir -p "$mod" "$WWW/assets/$mod"
        for pak in "$BUILTIN/$mod"/*.pk3; do
            ln -sf "$pak" "$mod/"
            ln -sf "$pak" "$WWW/assets/$mod/"
        done
    done
    # The licence that came with the owner's copy, if they put it next to the
    # game data; the join page shows it instead of the demo's.
    [ -f "$DATA/eula.txt" ] && ln -sf "$DATA/eula.txt" "$WWW/assets/eula.txt"
    echo "Full game data from $DATA: $(cd "$WWW/assets" && echo */ | tr -d /)"
fi

# What the admin page and this script tell each other: the games there are,
# the game being played, and the one to play next.
STATE=/tmp/quakejs
rm -rf "$STATE"
mkdir -p "$STATE"
games=(baseq3)
if [ "$MODE" = full ]; then
    for dir in "$WWW"/assets/*/; do
        name=$(basename "$dir")
        [ "$name" = baseq3 ] || [ "$name" = optional ] || games+=("$name")
    done
    # Game directories the admin page does not offer, such as a mod too old
    # to run: HIDE_GAMES, separated by spaces.
    shown=()
    for name in "${games[@]}"; do
        [[ " ${HIDE_GAMES:-} " == *" $name "* && $name != "$GAME" ]] || shown+=("$name")
    done
    games=("${shown[@]}")
else
    games+=("${BUILTIN_MODS[@]}")
fi
echo "${games[*]}" > "$STATE/games"

# The admin page sends its commands by rcon. If the game's settings set no
# rcon password, the game server gets one only the admin page knows.
RCON_PASSWORD=$(head -c 24 /dev/urandom | od -An -tx1 | tr -d ' \n')
export RCON_PASSWORD

# The game server, started again when the admin page switches the game.
server() {
    local game=$1 cfg pid='' status next
    trap '[ -z "$pid" ] || kill -TERM "$pid" 2>/dev/null; wait 2>/dev/null; exit 143' TERM INT
    while :; do
        # The server looks for its settings among the game data: the image's
        # server.cfg, or one mounted over it. A mod can have its own, named after it.
        cfg=/etc/quakejs/server.cfg
        [ -f "/etc/quakejs/$game.cfg" ] && cfg=/etc/quakejs/$game.cfg
        mkdir -p "$game"
        ln -sf "$cfg" "$game/server.cfg"
        # Rules set on the admin page, kept for this game: run after server.cfg.
        local rules=()
        rm -f "$game/admin.cfg" "$game/admin-now.cfg" "$game/admin-reset.cfg"
        if [ -f "/var/lib/quakejs/$game.cfg" ]; then
            ln -s "/var/lib/quakejs/$game.cfg" "$game/admin.cfg"
            rules=(+exec admin.cfg)
            echo "Rules from the admin page: /var/lib/quakejs/$game.cfg"
        fi
        echo "$game" > "$STATE/game"
        echo "Mode: $MODE, game: $game, settings: $cfg"

        local game_args=()
        if [ "$MODE" = demo ]; then
            # The demo's pak0.pk3 is only accepted from a demoq3 directory (fs_basegame).
            game_args=(+set fs_basegame demoq3)
        fi
        if [ "$game" != baseq3 ]; then
            game_args+=(+set fs_game "$game")
        fi
        # The game's log, which goes to standard output too, is also kept in a
        # file for the party page: kills, and when each map began.
        ioq3ded +set dedicated 1 +set net_ip 127.0.0.1 +set g_log games.log +set g_logsync 1 \
            +set fs_basepath /quakejs/base +set fs_homepath /quakejs/base \
            +set rconpassword "$RCON_PASSWORD" "${game_args[@]}" +exec server.cfg "${rules[@]}" &
        pid=$!
        status=0
        wait "$pid" || status=$?
        [ -f "$STATE/next-game" ] || return "$status"
        next=$(cat "$STATE/next-game")
        rm -f "$STATE/next-game"
        if playable "$next"; then
            game=$next
        fi
        echo "The admin page switched the game to $game"
    done
}

trap 'kill -TERM $(jobs -p) 2>/dev/null || true' TERM INT

nginx -g 'daemon off;' &
node /quakejs/bridge.js &
node /quakejs/admin.js &
server "$GAME" &

status=0
wait -n || status=$?
# shellcheck disable=SC2046 # one argument per job PID is intended
kill -TERM $(jobs -p) 2>/dev/null || true
wait || true
exit "$status"
