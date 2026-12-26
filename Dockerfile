# Base images. The defaults are the official Debian and Node.js images, which
# need no login. To build on Docker Hardened Images instead, log in to dhi.io
# and pass all three, for example:
#   --build-arg BUILD_IMAGE=dhi.io/debian-base:trixie-debian13-dev
#   --build-arg NODE_IMAGE=dhi.io/node:24-debian13-dev
#   --build-arg RUNTIME_IMAGE=dhi.io/debian-base:trixie-debian13
ARG BUILD_IMAGE=docker.io/library/debian:trixie@sha256:db311a288aef4e4e0a3c2c1de9a948150774c7a16ac449fc117c899faff8902c
ARG NODE_IMAGE=docker.io/library/node:24-trixie-slim@sha256:fc3d17e5f2086c620cceb5410af6a7b1e44e6e3079865fbd991101784c896fe6
ARG RUNTIME_IMAGE=docker.io/library/debian:trixie-slim@sha256:faa19aad47c2bab02ff384beff2e98af8a452d6a089015a639b502e123d48979

# The engine is built from this ioquake3 commit, with the five small changes
# made in the web and native stages below. To update, change the commit and
# the checksum of its source archive together.
ARG IOQ3_COMMIT=52088b9eae247d8e321c8dc1fb49a879652854f9

# The Goliath mode that comes with the image, from this commit of
# github.com/jjochum-code/q3-goliath. Change commit and checksum together.
ARG GOLIATH_COMMIT=2e3700985976240235a4f8b19342c12b6be03978

FROM scratch AS source
ARG IOQ3_COMMIT
ADD --checksum=sha256:865d50e632a4d30366c465da96cfcf9067fe2d2abca6496f51b000197378bf85 \
    https://github.com/ioquake/ioq3/archive/${IOQ3_COMMIT}.tar.gz /ioq3.tar.gz

FROM scratch AS goliath-source
ARG GOLIATH_COMMIT
ADD --checksum=sha256:55ee301e09c22cbd27a81ad55852529555573d76821dc0b26a6fcbc5e17d119e \
    https://github.com/jjochum-code/q3-goliath/archive/${GOLIATH_COMMIT}.tar.gz /q3-goliath.tar.gz

# The Goliath mode: its patch to ioquake3's game code, compiled to QVMs, which
# run on every platform, and packed with its shader into goliath.pk3.
FROM ${BUILD_IMAGE} AS goliath
ARG DEBIAN_FRONTEND=noninteractive
RUN apt-get update && \
    apt-get install -y --no-install-recommends gcc libc6-dev cmake make patch python3 && \
    rm -rf /var/lib/apt/lists/*
COPY --from=source /ioq3.tar.gz /tmp/
COPY --from=goliath-source /q3-goliath.tar.gz /tmp/
RUN mkdir /ioq3 /goliath && \
    tar -xzf /tmp/ioq3.tar.gz -C /ioq3 --strip-components=1 && \
    tar -xzf /tmp/q3-goliath.tar.gz -C /goliath --strip-components=1 && \
    patch -d /ioq3 -p1 --forward < /goliath/goliath.patch && \
    cmake -S /ioq3 -B /build -DCMAKE_BUILD_TYPE=Release \
        -DBUILD_SERVER=OFF -DBUILD_CLIENT=OFF -DBUILD_GAME_LIBRARIES=OFF \
        -DBUILD_RENDERER_GL1=OFF -DBUILD_RENDERER_GL2=OFF && \
    cmake --build /build -j "$(nproc)" && \
    mkdir -p /pk3/vm && cp -r /goliath/pk3/scripts /pk3/ && \
    cp /build/Release/baseq3/vm/qagame.qvm /build/Release/baseq3/vm/cgame.qvm /pk3/vm/ && \
    cd /pk3 && python3 -m zipfile -c /goliath.pk3 vm scripts

# The browser client, as WebAssembly, and the game code (QVMs) that client and
# server both run. The QVMs go in a pk3 named to outrank the incompatible ones
# inside the demo's pak0.pk3. Nothing else from this image ships.
FROM docker.io/emscripten/emsdk:7.0.5@sha256:a6f0feee5de8397aeec44ca9c01010e04b51dab9e78ac913db5f7a58750e99da AS web

# Three changes to the client. The build fails if any no longer applies.
# The first two are for Chromium-based browsers.
# 1. It compiles its WebGL shaders at medium float precision, which those
#    browsers pass on to the graphics driver. Distant surfaces then flicker
#    through each other, and per-pixel lighting turns surfaces white. High
#    precision is what desktop OpenGL always uses.
# 2. It re-allocates its dynamic vertex and index buffers before every draw.
#    In those browsers some draws then come out missing or garbled for a
#    frame: walls, models and HUD elements flicker.
# 3. Its memory is fixed at 256 MB, enough for the demo but not for the full
#    game with high-resolution textures. It may now grow up to 2 GB.
COPY --from=source /ioq3.tar.gz /tmp/
RUN mkdir /ioq3 && tar -xzf /tmp/ioq3.tar.gz -C /ioq3 --strip-components=1 && \
    [ "$(grep -c -- '-sTOTAL_MEMORY=256MB' /ioq3/cmake/platforms/emscripten.cmake)" = 1 ] && \
    sed -i 's/-sTOTAL_MEMORY=256MB/-sINITIAL_MEMORY=256MB -sALLOW_MEMORY_GROWTH=1 -sMAXIMUM_MEMORY=2GB/' \
        /ioq3/cmake/platforms/emscripten.cmake && \
    cd /ioq3/code/renderergl2 && \
    [ "$(grep -c 'precision mediump float;' tr_glsl.c)" = 2 ] && \
    sed -i 's/precision mediump float;/precision highp float;/' tr_glsl.c && \
    [ "$(grep -c 'tess\.vao->.*Size, NULL, GL_DYNAMIC_DRAW' tr_vbo.c)" = 2 ] && \
    sed -i '/tess\.vao->.*Size, NULL, GL_DYNAMIC_DRAW/d' tr_vbo.c && \
    emcmake cmake -S /ioq3 -B /build -DCMAKE_BUILD_TYPE=Release && \
    cmake --build /build -j "$(nproc)" && \
    cd /build/Release/baseq3 && python3 -m zipfile -c /build/vm.pk3 vm/

# nginx-light, and the game server compiled for Linux. Some base images (DHI)
# lack the adm and www-data accounts and the update-rc.d tool that the nginx
# packages' install scripts expect.
FROM ${BUILD_IMAGE} AS native

ARG DEBIAN_FRONTEND=noninteractive
RUN { grep -q '^adm:' /etc/group || echo 'adm:x:4:' >> /etc/group; } && \
    { grep -q '^www-data:' /etc/group || echo 'www-data:x:33:' >> /etc/group; } && \
    { grep -q '^www-data:' /etc/passwd || echo 'www-data:x:33:33:www-data:/var/www:/usr/sbin/nologin' >> /etc/passwd; } && \
    apt-get update && \
    apt-get upgrade -y -o Dpkg::Options::="--force-confnew" && \
    apt-get install -y --no-install-recommends init-system-helpers nginx-light gcc libc6-dev cmake make && \
    apt-get clean && \
    rm -rf /var/lib/apt/lists/*

# The server parses packets from the network, so build it with the usual
# hardening. Two changes to it; the build fails if either no longer applies.
# 1. A client that kept asking for the game state made the server queue a copy
#    of it per request, without limit, until it ran out of memory and exited.
#    It now sends the game state only when nothing is waiting to go out; the
#    client's next packet asks again.
# 2. It refuses to let clients download id's paks, but did not count the
#    demo's pak0 among them. The demo may only be passed on whole, with its
#    licence, which is how the web server offers it.
COPY --from=source /ioq3.tar.gz /tmp/
RUN mkdir /ioq3 && tar -xzf /tmp/ioq3.tar.gz -C /ioq3 --strip-components=1 && \
    cd /ioq3/code/server && \
    [ "$(grep -c 'SV_SendClientGameState() for %s' sv_client.c)" = 1 ] && \
    sed -i '/SV_SendClientGameState() for %s/i if ( client->netchan.unsentFragments || client->netchan_start_queue ) return;' sv_client.c && \
    [ "$(grep -c 'FS_idPak(pakbuf, BASEGAME, NUM_ID_PAKS);' sv_client.c)" = 1 ] && \
    sed -i 's/FS_idPak(pakbuf, BASEGAME, NUM_ID_PAKS);/FS_idPak(pakbuf, BASEGAME, NUM_ID_PAKS) || FS_idPak(pakbuf, "demoq3", 1);/' sv_client.c && \
    CFLAGS='-fstack-protector-strong -D_FORTIFY_SOURCE=2 -fPIE' LDFLAGS='-pie -s -Wl,-z,relro,-z,now' \
    cmake -S /ioq3 -B /build -DCMAKE_BUILD_TYPE=Release -DBUILD_CLIENT=OFF -DBUILD_RENDERER_GL1=OFF \
        -DBUILD_RENDERER_GL2=OFF -DBUILD_GAME_LIBRARIES=OFF -DBUILD_GAME_QVMS=OFF && \
    cmake --build /build -j "$(nproc)"

# The shared libraries nginx and the game server need beyond the C library,
# whichever base image built them: the final image may not have them.
RUN mkdir /libs && ldd /usr/sbin/nginx /build/Release/ioq3ded | \
    awk '$3 ~ /^\// { print $3 }' | grep -Ev '/(libc\.so|libm\.so|ld-linux)' | sort -u | \
    xargs -r cp -L -t /libs/ && ls /libs

# The licence the web client shows comes out of the demo installer itself.
COPY include/assets/linuxq3ademo-1.11-6.x86.gz.sh /tmp/
RUN tail -n +165 /tmp/linuxq3ademo-1.11-6.x86.gz.sh | tar -xzO Help/Q3A_EULA.txt | \
    iconv -f latin1 -t utf-8 > /eula.txt && [ -s /eula.txt ]

# Node.js and the bridge's npm dependency. This stage also gathers the files
# the servers read, readable by all and writable by root alone whatever the
# build host's umask. (COPY --chmod is not used for these: Docker's
# BuildKit applies its mode to directories it creates.) nginx tells browsers
# whether a file changed by its time and size, so each served file gets a time
# taken from its content: a new image then only makes players download again
# what really changed.
FROM ${NODE_IMAGE} AS node

# Node.js itself and the libraries it needs beyond the C library, wherever the
# base image keeps them.
RUN cp "$(command -v node)" /node && mkdir /node-libs && ldd /node | \
    awk '$3 ~ /^\// { print $3 }' | grep -Ev '/(libc\.so|libm\.so|ld-linux)' | sort -u | \
    xargs -r cp -L -t /node-libs/

WORKDIR /quakejs
COPY quakejs/package.json quakejs/package-lock.json ./
RUN npm ci --omit=dev
COPY quakejs/bridge.js quakejs/admin.js ./
COPY quakejs/html/ /srv/www/
COPY include/assets/ /srv/www/assets/
COPY --from=web /build/Release/ioquake3.js /build/Release/ioquake3.wasm /srv/www/
COPY --from=web /build/vm.pk3 /srv/www/assets/demoq3/
COPY --from=goliath /goliath.pk3 /srv/www/assets/goliath/
COPY --from=native /eula.txt /srv/www/
# The GPL asks that the engine's source accompany it: every copy of this image
# serves the source it was built from, and this file, which holds the changes.
COPY --from=source /ioq3.tar.gz /srv/www/source/
COPY --from=goliath-source /q3-goliath.tar.gz /srv/www/source/
COPY Dockerfile /srv/www/source/
COPY server.cfg goliath.cfg /etc/quakejs/
COPY COPYING LICENSE.MIT /usr/share/doc/quakejs-rootless/
# The page that asks players to accept the licence shows which release it is.
# The release workflow passes the version; any other build shows "dev". The
# build fails if the version is not one, or the page has no place for it.
ARG VERSION=dev
RUN printf '%s\n' "$VERSION" | grep -Eqx '[0-9A-Za-z.+-]+' && \
    [ "$(grep -c '@VERSION@' /srv/www/index.html)" = 1 ] && \
    sed -i "s/@VERSION@/$VERSION/" /srv/www/index.html
RUN mkdir base /var/lib/quakejs && \
    chmod -R u=rwX,go=rX /quakejs /srv/www /etc/quakejs /usr/share/doc/quakejs-rootless && \
    find /srv/www -type f -exec sh -c 'touch -d "@$((0x$(sha256sum "$1" | cut -c1-7)))" "$1"' _ {} \;

FROM ${RUNTIME_IMAGE}

COPY --from=node /node /usr/bin/node
COPY --from=node /node-libs/ /usr/lib/x86_64-linux-gnu/
COPY --from=native /usr/sbin/nginx /usr/sbin/nginx
COPY --from=native /libs/ /usr/lib/x86_64-linux-gnu/
COPY --from=native /etc/nginx/mime.types /etc/nginx/mime.types
COPY --from=native /build/Release/ioq3ded /usr/bin/ioq3ded

# Everything is owned by root and read-only to the server user, except the
# game data directory, which the entrypoint fills at startup, and the place
# for a changed admin password.
COPY --chmod=644 nginx.conf /etc/nginx/nginx.conf
COPY --chmod=755 entrypoint.sh /entrypoint.sh
COPY --from=node /etc/quakejs /etc/quakejs
COPY --from=node /usr/share/doc/quakejs-rootless /usr/share/doc/quakejs-rootless
COPY --from=node /srv/www /srv/www
COPY --from=node /quakejs/bridge.js /quakejs/admin.js /quakejs/
COPY --from=node /quakejs/node_modules /quakejs/node_modules
COPY --from=node --chown=65532:65532 /quakejs/base /quakejs/base
# A changed admin password; mount a volume here to keep it when the container is made anew.
COPY --from=node --chown=65532:65532 /var/lib/quakejs /var/lib/quakejs

LABEL org.opencontainers.image.licenses="GPL-2.0-or-later"
EXPOSE 8080

HEALTHCHECK --interval=30s --timeout=5s --start-period=15s --retries=3 \
  CMD node -e "require('http').get('http://127.0.0.1:8080/',r=>process.exit(r.statusCode===200?0:1)).on('error',()=>process.exit(1))"

USER 65532:65532

ENTRYPOINT ["/entrypoint.sh"]
