# Our PostgreSQL image: the official one (PG_IMAGE in scripts/ci.sh, pinned by digest) with two changes.
# 1. BusyBox from Alpine's own repository, at least the fixed version.
# 2. No gosu. The entrypoint calls it only when started as root; everything here runs as user 70.
# No default for PG_BASE on purpose: the pin is written in scripts/ci.sh, not twice.
ARG PG_BASE
FROM ${PG_BASE}
RUN apk add --no-cache --upgrade 'busybox>=1.38.0-r12' 'busybox-binsh>=1.38.0-r12' 'ssl_client>=1.38.0-r12' \
    && rm /usr/local/bin/gosu
USER 70:70
LABEL org.opencontainers.image.source="https://github.com/DipeshPansuriya/portfolio-app" \
      org.opencontainers.image.base.name="${PG_BASE}"
