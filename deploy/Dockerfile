ARG BUN_VERSION
FROM oven/bun:${BUN_VERSION}-distroless
WORKDIR /app
COPY gainz.js gainz.js.map ./
USER 65532:65532
ENV GAINZ_DB=/data/gainz.sqlite
EXPOSE 3000
ENTRYPOINT ["bun", "/app/gainz.js"]
