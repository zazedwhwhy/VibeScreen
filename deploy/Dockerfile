FROM alpine:3.22
WORKDIR /opt/vibescreen
COPY vibescreen-relay .
COPY web/ web/
RUN chmod 755 vibescreen-relay && mkdir /usage && chown 65534:65534 /usage
USER 65534:65534
ENTRYPOINT ["/opt/vibescreen/vibescreen-relay","-relay","-listen","127.0.0.1:8787","-assets","/opt/vibescreen/web"]
