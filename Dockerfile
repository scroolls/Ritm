FROM golang:1.27.4-alpine3.24 AS build
WORKDIR /src
COPY go.mod ./
COPY *.go ./
COPY dist ./dist
RUN CGO_ENABLED=0 go build -trimpath -buildvcs=false -o /ritm .

FROM alpine:3.24.2
RUN addgroup -S pulse && adduser -S -H pulse -G pulse \
    && mkdir -m 0700 /data && chown pulse:pulse /data
COPY --from=build /ritm /usr/local/bin/ritm
USER pulse
ENV ADDR=0.0.0.0:8080 DATA_FILE=/data/state.json
EXPOSE 8080
HEALTHCHECK --interval=10s --timeout=3s --start-period=5s --retries=3 \
    CMD wget -q -O /dev/null http://127.0.0.1:8080/healthz
ENTRYPOINT ["/usr/local/bin/ritm"]
