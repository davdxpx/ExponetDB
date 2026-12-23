# A host for the update lab: systemd and nothing of ExponetDB.
FROM mirror.gcr.io/library/ubuntu@sha256:541f4bc68ba6724c7bbf055e3f8e9fd1be134f690a5521a22e7904249ed82f09
RUN apt-get update && apt-get install -y --no-install-recommends systemd systemd-sysv dbus && apt-get clean
CMD ["/lib/systemd/systemd"]
