# A database server for the setup lab: systemd, PostgreSQL, what the line to paste uses, nothing of ExponetDB.
FROM mirror.gcr.io/library/ubuntu@sha256:541f4bc68ba6724c7bbf055e3f8e9fd1be134f690a5521a22e7904249ed82f09
ARG PG=16
RUN apt-get update && apt-get install -y --no-install-recommends systemd systemd-sysv dbus sudo ca-certificates curl wget postgresql-$PG && apt-get clean
RUN systemctl mask systemd-udevd.service systemd-udev-trigger.service systemd-modules-load.service systemd-sysctl.service
CMD ["/lib/systemd/systemd"]
