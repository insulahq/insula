#!/usr/bin/env bash
# docker-ports.sh — where a published container port answers (source me).
#
# `docker run -p` publishes on the DAEMON's host. For a local daemon that is
# 127.0.0.1. For a remote one, or one in a sibling container (DinD), it is
# another host — and a DinD may pass on only a few ports, shared by everyone
# who uses it.
#
#   docker_published_host          the host to connect to
#   docker_publish_port <default>  the host port to publish: <default>, or a
#                                  free port of the range where there is one
#
# A daemon may hide other projects' containers. A port one of them holds then
# looks free here, and `docker run` refuses it ("port is already allocated"):
# narrow DOCKER_PORT_RANGE to step around it.
#
# Overrides: DOCKER_PUBLISHED_HOST, DOCKER_PORT_RANGE (for example 2000-2030).

docker_published_host() {
  local host
  if [ -n "${DOCKER_PUBLISHED_HOST:-}" ]; then
    printf '%s\n' "${DOCKER_PUBLISHED_HOST}"
    return 0
  fi
  case "${DOCKER_HOST:-}" in
    tcp://*|ssh://*)
      host="${DOCKER_HOST#*://}"; host="${host#*@}"; host="${host%%/*}"
      case "${host}" in *']') ;; *) host="${host%:*}" ;; esac
      printf '%s\n' "${host}" ;;
    unix:///run/dind/*|unix:///run/docker-room/*) printf 'dind\n' ;;
    *) printf '127.0.0.1\n' ;;
  esac
}

docker_publish_port() {
  local default="$1" range="${DOCKER_PORT_RANGE:-}" ids taken port
  if [ -z "${range}" ]; then
    case "${DOCKER_HOST:-}" in
      unix:///run/dind/*|unix:///run/docker-room/*) range=2000-2030 ;;
      *) printf '%s\n' "${default}"; return 0 ;;
    esac
  fi
  # Stopped containers count as well: their owner will want the port back.
  ids="$(docker ps -aq)" || return 1
  taken=""
  if [ -n "${ids}" ]; then
    # A container can vanish between the two calls; the rest still count.
    # shellcheck disable=SC2086 # one argument per container id
    taken="$(docker inspect --format \
      '{{range .HostConfig.PortBindings}}{{range .}}{{.HostPort}} {{end}}{{end}}' ${ids} 2>/dev/null | tr '\n' ' ')" || true
  fi
  for ((port = ${range#*-}; port >= ${range%-*}; port--)); do
    case " ${taken} " in *" ${port} "*) ;; *) printf '%s\n' "${port}"; return 0 ;; esac
  done
  echo "docker-ports: no free port in ${range}; stop a container or set DOCKER_PORT_RANGE" >&2
  return 1
}
