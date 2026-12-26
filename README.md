# QuakeJS Rootless Gold

Multiplayer Quake III Arena in the browser, for LAN parties: one container
serves the game, and everybody at the party plays by opening a web page. No
install on the players' computers, no accounts, one port. Bring your own copy
of the full game, or play the demo that comes with it.

![Quake III Arena in the browser: the full game, on q3dm7](docs/screenshots/full-game.jpg)

A fork of [JackBrenn/quakejs-rootless](https://github.com/JackBrenn/quakejs-rootless),
which started from [treyyoder/quakejs-docker](https://github.com/treyyoder/quakejs-docker).
The engine is [ioquake3](https://ioquake3.org), built from source: the browser
client as WebAssembly, the game server as a native Linux program.

| | |
|---|---|
| ![The join page with your own copy: graphics checkboxes, an optional texture pack, and playing now or downloading for later](docs/screenshots/join-page.jpg) | ![Bid For Power, the Dragon Ball mod, in the browser](docs/screenshots/bid-for-power.jpg) |
| The join page, with graphics choices for each device | Mods: Bid For Power in the browser |
| ![The Goliath mode that comes with the image](docs/screenshots/goliath.jpg) | |
| Goliath, a game mode that comes with the image | |

## Contents

- [Compared with the others](#compared-with-the-others)
- [Requirements](#requirements)
- [Quick start: the demo](#quick-start-the-demo)
- [Installation with your own game data](#installation-with-your-own-game-data)
- [Mods](#mods)
- [Graphics on the join page](#graphics-on-the-join-page)
- [Admin page](#admin-page)
- [Party page](#party-page)
- [Configuration reference](#configuration-reference)
- [Troubleshooting](#troubleshooting)
- [Security](#security)
- [Build](#build)
- [Kubernetes (Helm)](#kubernetes-helm)
- [Upgrading from upstream v2](#upgrading-from-upstream-v2)
- [Licensing](#licensing)
- [Credits](#credits)

## Compared with the others

Browser Quake III has been done before. This is what Gold does differently
from the original [QuakeJS](https://github.com/inolen/quakejs) (also what
[quakejs-docker](https://github.com/treyyoder/quakejs-docker) packages) and
from [quakejs-rootless](https://github.com/JackBrenn/quakejs-rootless) v3,
which Gold is forked from:

| | QuakeJS / quakejs-docker | quakejs-rootless v3 | **Gold** |
|---|---|---|---|
| Engine | the old QuakeJS engine, no longer maintained | current ioquake3, built from source | current ioquake3, built from source |
| Game server memory | about 2 GB (it crashed with 1 GB) | small | **about 60 MB**, measured |
| Game data | the demo; the full game only with manual work | the demo | the demo, or **your own full game** mounted at `/data` |
| Mods | – | none (CPMA was removed) | **any mod** built for Quake III 1.32, chosen with `FS_GAME`, each with its own server settings; Team Arena and Bid For Power tested |
| Player settings | one set for everything | one set for everything | **one set per mod**, with defaults for each mod |
| Built-in game mode | – | – | **[Goliath](https://github.com/jjochum-code/q3-goliath)**: one player is a giant, everybody else hunts him; works with the demo too |
| Graphics | fixed | fixed | **checkboxes on the join page**, kept per device: detail, sun shadows, HDR, relief, ambient occlusion, texture upscaling, FPS counter |
| Party page | – | – | **`/party/`** for a big screen: a QR code to join, scores, the latest frags, time left, the next map and messages from the admin |
| Admin page | – | – | **`/admin/`**: players and bots with kick, map change, add bots, game type and limits, a map rotation editor, filling up with bots, messages to everybody, switch the mod without restarting the container |
| Game data in the browser | – | – | **kept between visits**: the full game downloads once, then starts in seconds; it can be fetched ahead, to play later |
| Texture packs | – | – | each `.pk3` in `/data/optional/` becomes a checkbox with its download size |
| Browser memory | fixed | fixed 256 MB | grows up to 2 GB, for large maps and texture packs |
| Building | npm packages it needs are gone; needs patching | needs a dhi.io login (Docker Hardened Images) | official Debian 13 and Node.js 24 images, pinned by digest, **no login**; the hardened images still work as build arguments |
| Security | runs as root, old dependencies | non-root, one port | non-root, one port; LAN-only advice, no game data in the repository |
| Documentation | out of date | good | requirements, installation with your own data, mods that do and don't work, troubleshooting |

What it keeps from upstream: everything runs as a non-root user, one port
(8080) carries the web page, the game data and the game traffic (WebSocket),
and the game server needs about 60 MB of memory.

## Requirements

### The server

| | |
|---|---|
| Host | Linux on x86-64 with Docker or Podman. Tested: Debian 13 in a Proxmox LXC container, Docker 29. |
| CPU and memory | Running: 1 core and 256 MB are plenty (the game server uses about 60 MB). Building: 4 cores and 4 GB of memory recommended; the first build compiles ioquake3 three times (browser client, server, Goliath) and takes several minutes. |
| Disk | About 700 MB for the image, plus your game data (the full game is about 480 MB, an optional texture pack a few hundred MB more). The first build needs several GB for its build cache. |
| Network | One TCP port (27960 by default, the classic Quake III port) on your LAN. Building needs internet access (base images, the ioquake3 and Goliath sources); running does not. |

### The players

| | |
|---|---|
| Browser | Firefox or a Chromium-based browser (Chrome, Edge, Brave …) with WebGL 2. Other browsers with WebGL 2 may work, but are untested. |
| Computer | Anything from the last ten years with working graphics drivers. Keyboard and mouse. |
| First visit | Downloads the game data from your server: about 95 MB for the demo, about 480 MB for the full game, more with texture packs and mods. |
| Name | The join page asks for the player's name before playing (Quake's colour codes `^1` to `^7` work, with a preview) and remembers it, also when it is changed in the game. |
| Later visits | The browser keeps the game data (in IndexedDB) and only downloads again what changed on the server. **I agree — only download, play later** fetches it ahead, so that guests can load at home rather than all at once on the party's Wi-Fi. The join page shows how much is kept and can delete it. Private windows keep nothing. |

### The game data

The demo comes with the image. For the full game you need your own copy of
Quake III Arena, patched to **1.32**: `baseq3/pak0.pk3` from the CD (or
Steam, GOG), and `pak1.pk3` to `pak8.pk3` from the 1.32 point release (the
Steam and GOG versions already have them). The game data is id Software's and
is not part of this project.

## Quick start: the demo

```bash
git clone https://github.com/jjochum-code/quakejs-rootless-gold.git
cd quakejs-rootless-gold
docker compose up -d --build
```

When the build is done, open `http://<server>:27960`, read and accept the
licence, and play. Everybody on your network can join the same way.

To play Goliath instead, with the demo maps:

```bash
FS_GAME=goliath docker compose up -d
```

## Installation with your own game data

1. **Copy your game data** to the server, in this layout:

   ```
   quake3/
   ├── baseq3/      pak0.pk3 … pak8.pk3
   ├── missionpack/ (optional) Team Arena: pak0.pk3 … pak3.pk3
   ├── optional/    (optional) texture packs and other .pk3 files players may tick
   ├── <mod>/       (optional) a mod's .pk3 files, see Mods
   └── eula.txt     (optional) the licence that came with your copy
   ```

   The container only reads it; it may stay read-only.

2. **Write your server settings** into a `config/` folder: `config/server.cfg`
   for the plain game, and `config/<mod>.cfg` for each mod. Start from the
   image's [`server.cfg`](server.cfg) and [`goliath.cfg`](goliath.cfg).
   Set a long `rconpassword` if you want to control the server remotely.

3. **Mount both** in [`docker-compose.yml`](docker-compose.yml): uncomment the
   `volumes:` lines and fill in your paths.

   ```yaml
       volumes:
         - /srv/quake3:/data:ro
         - ./config:/etc/quakejs:ro
   ```

4. **Pick the port and the game** in a `.env` file next to `docker-compose.yml`:

   ```bash
   QUAKE_PORT=27960     # the port players open in the browser
   FS_GAME=baseq3       # baseq3, goliath, or one of your mod folders
   ```

5. **Start it** and check the log:

   ```bash
   docker compose up -d --build
   docker logs quakejs | head
   ```

   It should say `Mode: full, game: baseq3, settings: /etc/quakejs/server.cfg`.

6. **Play**: open `http://<server>:<QUAKE_PORT>`. To switch to another game,
   change `FS_GAME` in `.env` and run `docker compose up -d` again.

Without compose:

```bash
docker run -d --name quakejs -p 27960:8080 \
  -v /srv/quake3:/data:ro -v "$PWD/config":/etc/quakejs:ro \
  -e FS_GAME=baseq3 quakejs-rootless-gold
```

## Mods

A mod is a folder of `.pk3` files next to `baseq3`, started with
`FS_GAME=<folder>`. Gold offers its paks to the browser and the server, and
links any `.cfg` files in the folder for the server only (some mods read their
own settings from there).

| Mod | Status |
|---|---|
| [Goliath](https://github.com/jjochum-code/q3-goliath) | comes with the image, works with the demo and the full game; your own `/data/goliath` replaces it |
| Team Arena (`missionpack`) | works, with its own game types (One flag CTF, Overload, Harvester) and its own maps. Its paks come with the Quake III Gold edition. |
| [Bid For Power](https://www.moddb.com/mods/bid-for-power) | works, with bots. It kicks players who join with a Quake model, so put a `q3config-default.cfg` with a BFP model in its folder (below). |
| Mods for Quake III 1.17 and older (Reactive's Hulk mod, for one) | do not work: they crash the server's bots or end with "Client/Server game mismatch" |

**Player settings for a mod**: a `q3config-default.cfg` in the mod's folder
holds the settings a player starts with on their first visit, for example:

```
seta model "bfp1-kyah/default"
seta headmodel "bfp1-kyah/default"
seta team_model "bfp1-kyah/default"
seta team_headmodel "bfp1-kyah/default"
```

Each game keeps its own player settings in the browser.

**A mod's licence**: an `eula.txt` in the mod's folder (Team Arena's, say)
shows on the join page below the game's own while that mod runs.

**Optional packs**: each `.pk3` in `/data/optional/` shows up on the join page
as a checkbox with its download size. Ticked packs load on top of `baseq3`;
the server has them too, so pure servers accept them. A good choice is
[xcsv's high-resolution textures](https://files.ioquake3.org/xcsv_hires.zip)
(CC BY-NC-ND 3.0: pass the pack on unchanged, with its readme).

## Graphics on the join page

Each player chooses for their own device; the choice is kept in the browser.

| Checkbox | Default | What it sets |
|---|---|---|
| Full texture and model detail | on | full-size textures, highest model detail, rounder curves, 8× anisotropic filtering |
| HDR lighting and tone mapping | **off** | the renderer's HDR pipeline. In WebGL it often draws skies black, hence off. |
| Sun shadows | on | shadows cast by the sun on maps that have one |
| Surface relief | off | normal maps made from the textures |
| Ambient occlusion (SSAO) | off | darker corners and creases; costs speed |
| Smoother low-resolution textures | off | upscales small textures when they load |
| Show frames per second | off | an FPS counter in the top right corner (`cg_drawFPS`) |

Slow computers: untick detail and shadows.

## Admin page

`http://<server>:27960/admin/` shows who is playing and lets you run the
server from a browser, without the game:

| | |
|---|---|
| Players | everyone on the server, bots marked, with score and ping; **Kick** drops a player or a bot |
| Map | every map in the running game's paks; **Change map** loads it at once. The rotation goes on afterwards where it was (Quake III itself would start the same map again). |
| Message | **Send** says a line to everybody: in the game's chat, and for a minute on the party page |
| Rules and rotation | the game type, frag, time and capture limits, how many players bots fill up to (in team games, for each team) and their skill, and the map rotation: add, move and remove maps. The list offers the maps made for the game type first; flag games take only maps with flags. **Save** takes effect with the next map, **Save and start now** loads the rotation's first map. The rules are kept for each mod in `/var/lib/quakejs/<game>.cfg` and run after its server settings whenever the game server starts; **Back to server.cfg** forgets them. |
| Bots | **Add bot** with a name (the list suggests Quake III's own) and a skill from 1 to 5 |
| Mod | every game the server has, except those in `HIDE_GAMES`; **Switch mod** starts the game server again with it. Everybody playing is dropped and reloads the game page. The container keeps running; when it starts again, it plays `FS_GAME`. |
| Password | **Change password** replaces the first password; everybody else logged in has to log in again. A yellow note at the top asks for it while the first password is easy to guess (`admin`, or shorter than 10 characters). |

![The admin page: six bots playing Team Arena capture the flag, with the message box, the rules and the map rotation editor](docs/screenshots/admin.jpg)

The page is off until you give it a password. Put it in a file next to the
server settings, readable by the container's user (65532):

```sh
openssl rand -base64 18 > config/admin-password
chmod 600 config/admin-password && sudo chown 65532 config/admin-password
```

or set `ADMIN_PASSWORD` in the container's environment (a file is better:
`docker inspect` shows the environment to anyone who may use Docker).

That is the first password. A simple one such as `admin` is fine for
setting up, as long as you change it on the page before others join. The
changed password is kept as a salted hash in `/var/lib/quakejs/admin-password`
inside the container. That lasts until the container is made anew, so mount a
directory there to keep it for good:

```yaml
    volumes:
      - ./state:/var/lib/quakejs
```

(`mkdir state && sudo chown 65532 state` first.) Forgot it? Delete
`state/admin-password` and restart the container: the first password works
again.

The page sends its commands by rcon. If the game's settings set an
`rconpassword`, it uses that one; otherwise the container makes one up at
every start that only the page knows. An `rconpassword` must not contain
spaces or quotes: the game server cannot read those.

## Party page

`http://<server>:27960/party/` is made for a projector or a TV across the
room. It needs no login and shows nothing the game does not show its players:

| | |
|---|---|
| Join | a QR code and the address of the game page, taken from the address the party page was opened at: open it with the address your guests should use |
| Scores | the players, best first, and the frag limit |
| Frags | the latest eight, with the weapon |
| Clock | the map and the game type, the time left on it, and the next map in the rotation |
| Message | what the admin page last said to everybody, for a minute, in yellow at the top |

![The party page: a message from the admin at the top, the game type, a QR code to join, the scores and the latest frags](docs/screenshots/party.jpg)

The admin page links to it. Frags and the clock come from the game's log,
which the container keeps in `games.log` in the game's directory; a mod that
writes no log of its own shows the scores only.

## Configuration reference

| | |
|---|---|
| `FS_GAME` | the game to run: `baseq3` (default), `goliath`, or a folder under `/data` |
| `QUAKE_PORT` | (compose only) the host port, default 27960 |
| `/data` | your game data, read-only; without `baseq3/pak0.pk3` the container runs the demo |
| `/data/eula.txt` | the licence that came with your copy, as text; the join page shows it and players agree to it. Without it the page says whose game data it is and shows no licence. |
| `/etc/quakejs/server.cfg` | server settings for `baseq3` |
| `/etc/quakejs/<game>.cfg` | server settings for that game, used instead of `server.cfg` |
| `/etc/quakejs/admin-password` | turns on the admin page: its password, on the first line |
| `ADMIN_PASSWORD` | the same, as an environment variable; the file is better |
| `/var/lib/quakejs/` | (writable, optional) keeps what the admin page changes: its password, and the rules and rotation of each game |
| `/data/<mod>/eula.txt` | a mod's own licence, shown below the game's |
| `HIDE_GAMES` | game folders under `/data` the admin page does not offer, separated by spaces: a mod that does not run, say |
| Port 8080 | the only port inside the container: web page, game data, and the game's WebSocket at `/ws`. It is above 1024 because the server runs without root; the host port in front of it is `QUAKE_PORT`. |

Notes on the server settings:

- Set `sv_pure` before the line that starts the first map (`vstr d1`).
- `sv_allowDownload 1` lets the server send players maps and mods they lack.
- Bots: `bot_minplayers 4` fills the game up to four players.

## Troubleshooting

| Problem | Fix |
|---|---|
| Black sky | Untick HDR on the join page (it is off unless a player ticked it). Some maps really do have a dark sky: q3dm17 is mostly black space with one red nebula. |
| Stuck at "Awaiting gamestate" with Bid For Power | The mod kicks players with Quake models: add a `q3config-default.cfg` with a BFP model (see Mods). Players who joined before keep their old model; they pick a BFP model in the game's player settings. |
| "Client/Server game mismatch" | The mod is too old for Quake III 1.32. |
| The container stops at once | `docker logs quakejs`: `FS_GAME=… needs your own game data` means the mod needs `/data/baseq3`; `… does not exist` means its folder is missing. |
| The game data downloads at every visit | The browser cannot keep it: a private window, a browser set to clear site data, or a full disk. |
| The admin page says it is off | No admin password: see [Admin page](#admin-page). If the file is there, the container's user cannot read it (`chown 65532`). |
| The page loads, the game does not | The browser lacks WebGL 2, or its graphics driver is blocked: try Firefox or Chromium, and update the graphics driver. |

## Security

- **Keep it on your LAN.** The server sends every `.pk3` it uses to anyone who
  opens the page: your copy of the game. Do not expose the port to the
  internet; reach it over a VPN if you must.
- Set a long, random `rconpassword`, or none: anyone who can reach the game can
  try it.
- The game server sees every connection at a loopback address of its own, so
  its bans by address do nothing, and a single client can take all 256
  connections. Behind a TLS reverse proxy, limit connections per client there;
  the WebSocket path is `/ws`.
- The admin page is only as safe as your LAN: it runs over plain HTTP, so
  someone listening on the network sees its password and session. Use a long
  password (change a simple first one on the page before others join), and a
  TLS reverse proxy if the network is not yours. Five wrong
  passwords make each further try wait longer, up to a minute; every login
  and command is in `docker logs`.
- Everything in the container runs as a non-root user.

## Build

The build uses the official Debian and Node.js images and needs no login. It
compiles ioquake3 from the commit pinned at the top of the
[`Dockerfile`](Dockerfile), and the Goliath mode from its pinned commit; to
move to newer ones, change a commit and its checksum together.

```bash
docker build -t quakejs-rootless-gold .
```

To build on the hardened dhi.io images instead (free login with a Docker Hub
account), pass them as `BUILD_IMAGE`, `NODE_IMAGE` and `RUNTIME_IMAGE`; the
top of the `Dockerfile` shows how.

The join page shows the image's version: `dev` in your own build unless you
pass one with `--build-arg VERSION=…`. `test/smoke.sh` builds the image, runs
it and checks that it serves the game.

## Kubernetes (Helm)

The chart in [`.helm/`](.helm) comes from upstream and runs upstream's
published image with the demo. It has no setting for your own game data or
`FS_GAME` yet.

## Upgrading from upstream v2

v3 replaced the QuakeJS engine with ioquake3 built from source:

- **CPMA mode is gone.** Remove `FS_GAME` and the Helm value `quake.fsGame`,
  unless you run a mod from your own game data.
- **The WebSocket path is `/ws`**, not `/`. A reverse proxy that upgrades
  connections only on `/` needs adjusting.
- **`server.cfg` belongs at `/etc/quakejs/server.cfg`.** One mounted at
  `/quakejs/base/baseq3/server.cfg` stops the container.
- **Game data file names** in `include/assets/` lost their checksum prefixes,
  and `manifest.json` is gone.
- **Console commands in the page's address** (`?name%20Player`) are no longer
  run.

## Licensing

The project as distributed, images included, is a combined work under the GNU
GPL, version 2 or later ([`COPYING`](COPYING)). The packaging in this
repository is also available under MIT; [`LICENSE.MIT`](LICENSE.MIT) lists the
files it covers. The engine in the image is ioquake3, compiled from the commit
pinned in the [`Dockerfile`](Dockerfile) with the five small changes made
there; the Goliath mode is
[q3-goliath](https://github.com/jjochum-code/q3-goliath) at its pinned commit.
Every image carries both source archives and the `Dockerfile`, and serves them
under `/source/`.

The game data in `include/assets/` is not free software and not under the GPL:
the Quake III Arena demo, under id Software's demo licence (non-commercial
redistribution only, and running this container means accepting it); the 1.32b
point release; and third-party maps under their authors' terms. Do not add
retail `.pk3` files to an image you publish. The screenshots show id
Software's game and the Bid For Power mod.

## Credits

- The [ioquake3](https://github.com/ioquake/ioq3) project: the engine, including its web port
- [@JackBrenn](https://github.com/JackBrenn): [quakejs-rootless](https://github.com/JackBrenn/quakejs-rootless), which Gold is a fork of
- [@treyyoder](https://github.com/treyyoder): [quakejs-docker](https://github.com/treyyoder/quakejs-docker), which that project started from
- [@jonasbg](https://github.com/jonasbg): Helm chart and OCI publishing

Versions before v3 were built on [QuakeJS](https://github.com/inolen/quakejs)
by [@inolen](https://github.com/inolen), its
[fork](https://github.com/nerosketch/quakejs) by
[@nerosketch](https://github.com/nerosketch) with local server support, and
single-port nginx WebSocket routing by [@mescanne](https://github.com/mescanne).
