# NOTE: the old "patch sftp-server for chroot confinement" stage is GONE.
# It patchelf'd OpenSSH's sftp-server to find its interpreter at /.platform/lib
# so it could be exec'd INSIDE the jail — which is exactly why the jail had to
# carry a binary, a loader and libs that the tenant could read and write.
# sftp-serve chroots and serves in-process, so none of that exists any more.

# Stage 2: Build sftp-serve (static Go binary: chroot + drop privs + serve SFTP).
# CGO_ENABLED=0 is LOAD-BEARING, not a size optimisation: sftp-serve drops
# privileges with syscall.AllThreadsSyscall, which returns ENOTSUP in any binary
# linked with cgo (capabilities are per-thread and the Go runtime is
# multi-threaded). With cgo the privilege drop fails closed and the process
# refuses to serve — see images/file-manager/cmd/sftp-serve/main.go.
FROM golang:1.26-alpine@sha256:a2012b4a1d1f9f7e9f44e0d39b805a901e856b1dd80b4e6ee4338db547050308 AS chroot-builder
WORKDIR /build
COPY go.mod go.sum ./
RUN go mod download
COPY cmd ./cmd
RUN CGO_ENABLED=0 go build -ldflags='-s -w' -o sftp-serve ./cmd/sftp-serve

# Stage 3: Runtime
FROM node:22-alpine@sha256:fe4f6d74e20370acb04ad889077d14d0f64a9c8ea6a42bc60cddf1e844699914
# Package fixes published after the base image was built (an image is only
# rebuilt when its sources change): take them at build time.
# setpriv runs unzip/tar/zip/cp/git as www-data so what they create is
# www-data's (server.mjs, "Ownership of what the file manager creates").
# findutils replaces busybox find: GNU find matches -type/-name on the file
# type the directory listing carries, where busybox lstat()s every entry and
# the inode cache it fills is charged to this container's memory limit. The
# backup's SQLite discovery walks the whole volume; on a tenant with 481k files
# that cache filled 239 MB of the 256 MiB limit, and a dump write to the
# volume, which cannot reclaim it, got the file manager OOM-killed.
RUN apk upgrade --no-cache \
 && apk add --no-cache git tar zip unzip sqlite openssh-sftp-server openssh-client rsync setpriv findutils \
 && find --version | grep -q 'GNU findutils'
# npm, npx, corepack and yarn come with the Node base image, but nothing here
# runs them: the sidecar is `node server.mjs` with no dependencies. Removing
# them removes the packages they bundle, and the scanner findings that come
# with them (cross-spawn CVE-2026-137199 blocked this image's build).
RUN rm -rf /usr/local/lib/node_modules/npm /usr/local/lib/node_modules/corepack /opt/yarn-v* \
      /usr/local/bin/npm /usr/local/bin/npx /usr/local/bin/corepack /usr/local/bin/yarn /usr/local/bin/yarnpkg \
 && node --version
COPY --from=chroot-builder /build/sftp-serve /usr/local/bin/sftp-serve
COPY entrypoint.sh /usr/local/bin/entrypoint.sh
RUN chmod +x /usr/local/bin/entrypoint.sh /usr/local/bin/sftp-serve
WORKDIR /app
COPY server.mjs trash.mjs dirty-governor.mjs ./
EXPOSE 8111
# Run as root to read all PVC data (database dirs owned by mysql/postgres)
ENTRYPOINT ["/usr/local/bin/entrypoint.sh"]
CMD ["node", "server.mjs"]
